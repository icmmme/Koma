use dg_core::{MonoMs, Redacted, SystemSignal, UtcMs};
use serde::Deserialize;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::debug;

const MAX_HTTP_BYTES: usize = 16 * 1024;

#[derive(Debug, Deserialize)]
struct BrowserEventPayload {
    url: Option<String>,
    title: Option<String>,
    #[serde(default)]
    incognito: bool,
    #[serde(default)]
    media_playing: bool,
    #[serde(default)]
    sync_site: bool,
    event_type: Option<String>,
    browser: Option<String>,
}

pub struct ExtServerHandle {
    addr: SocketAddr,
    task: JoinHandle<()>,
}

impl ExtServerHandle {
    #[must_use]
    pub const fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn shutdown(self) {
        self.task.abort();
    }
}

/// Start the local `127.0.0.1` HTTP server for the optional browser extension.
///
/// Enforces Bearer token authentication and strict `Origin` header validation.
pub async fn start_ext_server(
    port: u16,
    token: String,
    signal_tx: mpsc::Sender<SystemSignal>,
    clock: fn() -> (UtcMs, MonoMs),
) -> Result<ExtServerHandle, std::io::Error> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let addr = listener.local_addr()?;
    let expected_token = Arc::new(token);

    let task = tokio::spawn(async move {
        loop {
            let Ok((stream, _peer)) = listener.accept().await else {
                break;
            };
            let tok = Arc::clone(&expected_token);
            let tx = signal_tx.clone();
            tokio::spawn(async move {
                if let Ok(Err(err)) = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    handle_conn(stream, &tok, &tx, clock),
                )
                .await
                {
                    debug!(error = %err, "ext_server connection error");
                }
            });
        }
    });

    Ok(ExtServerHandle { addr, task })
}

async fn handle_conn(
    mut stream: TcpStream,
    expected_token: &str,
    signal_tx: &mpsc::Sender<SystemSignal>,
    clock: fn() -> (UtcMs, MonoMs),
) -> Result<(), std::io::Error> {
    let mut buf = vec![0_u8; MAX_HTTP_BYTES + 1];
    let mut n = 0;
    loop {
        let read = stream.read(&mut buf[n..]).await?;
        if read == 0 {
            return Ok(());
        }
        n += read;
        if n > MAX_HTTP_BYTES {
            return write_http(&mut stream, 413, "Payload Too Large").await;
        }
        let Some(end) = buf[..n].windows(4).position(|w| w == b"\r\n\r\n") else {
            continue;
        };
        let headers = String::from_utf8_lossy(&buf[..end]);
        let length = headers
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.eq_ignore_ascii_case("Content-Length"))
            .map_or(0, |(_, value)| {
                value.trim().parse::<usize>().unwrap_or(usize::MAX)
            });
        if length > MAX_HTTP_BYTES - end - 4 {
            return write_http(&mut stream, 413, "Payload Too Large").await;
        }
        if n >= end + 4 + length {
            break;
        }
    }

    let raw = String::from_utf8_lossy(&buf[..n]);
    let Some((head, body)) = raw.split_once("\r\n\r\n") else {
        return write_http(&mut stream, 400, "Bad Request").await;
    };

    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut req_parts = request_line.split_whitespace();
    let method = req_parts.next().unwrap_or("");
    let path = req_parts.next().unwrap_or("");

    if method == "OPTIONS" {
        return write_http(&mut stream, 204, "").await;
    }
    if method != "POST" || path != "/v1/browser/event" {
        return write_http(&mut stream, 404, "Not Found").await;
    }

    let mut auth_header: Option<&str> = None;
    let mut origin_header: Option<&str> = None;

    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("authorization") {
                auth_header = Some(val.trim());
            } else if name.eq_ignore_ascii_case("origin") {
                origin_header = Some(val.trim());
            }
        }
    }

    if !origin_header.is_some_and(is_allowed_extension_origin) {
        return write_http(&mut stream, 403, "Forbidden Origin").await;
    }

    let provided_token = auth_header.and_then(|h| {
        let (scheme, tok) = h.split_once(' ')?;
        if scheme.eq_ignore_ascii_case("Bearer") {
            Some(tok.trim())
        } else {
            None
        }
    });

    if !provided_token.is_some_and(|t| constant_time_eq(t.as_bytes(), expected_token.as_bytes())) {
        return write_http(&mut stream, 401, "Unauthorized").await;
    }

    let Ok(payload) = serde_json::from_str::<BrowserEventPayload>(body.trim()) else {
        return write_http(&mut stream, 400, "Invalid JSON").await;
    };

    let (utc_ms, mono_ms) = clock();
    let process_name = match payload.browser.as_deref() {
        Some("msedge.exe") => "msedge.exe",
        Some("ego.exe") => "ego.exe",
        _ => "chrome.exe",
    }
    .to_owned();

    let signal = if payload.incognito {
        // Incognito windows never retain URLs or page titles.
        SystemSignal::ForegroundChanged {
            utc_ms,
            mono_ms,
            process_name: Some(process_name),
            title: Redacted::new("[InPrivate]".to_string()),
            metadata_json: None,
        }
    } else {
        let meta = serde_json::json!({
            "url": payload.url,
            "media_playing": payload.media_playing,
            "source": "browser_ext",
            "sync_site": payload.sync_site,
            "event_type": payload.event_type,
        });
        SystemSignal::ForegroundChanged {
            utc_ms,
            mono_ms,
            process_name: Some(process_name),
            title: Redacted::new(payload.title.unwrap_or_default()),
            metadata_json: Some(Redacted::new(meta.to_string())),
        }
    };

    if signal_tx.send(signal).await.is_err() {
        return write_http(&mut stream, 503, "Runtime Unavailable").await;
    }

    write_http(&mut stream, 200, "OK").await
}

fn is_allowed_extension_origin(origin: &str) -> bool {
    let lower = origin.to_lowercase();
    lower.starts_with("chrome-extension://")
        || lower.starts_with("edge-extension://")
        || lower.starts_with("moz-extension://")
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn write_http(stream: &mut TcpStream, status: u16, body: &str) -> Result<(), std::io::Error> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(resp.as_bytes()).await?;
    stream.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn send_raw_http(addr: SocketAddr, req: &str) -> String {
        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        String::from_utf8_lossy(&resp).to_string()
    }

    #[tokio::test]
    async fn ext_server_validates_token_origin_and_incognito_privacy() {
        let (tx, mut rx) = mpsc::channel(8);
        let srv = start_ext_server(0, "secret_tok_123".to_string(), tx, || {
            (UtcMs::new(1000), MonoMs::new(77))
        })
        .await
        .unwrap();
        let addr = srv.addr();

        // 1. Bad token -> 401
        let r401 = send_raw_http(
            addr,
            "POST /v1/browser/event HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong\r\nOrigin: chrome-extension://abc\r\n\r\n{\"url\":\"https://example.com\"}",
        )
        .await;
        assert!(r401.starts_with("HTTP/1.1 401"));

        // 2. Bad origin -> 403
        let r403 = send_raw_http(
            addr,
            "POST /v1/browser/event HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret_tok_123\r\nOrigin: https://evil.com\r\n\r\n{\"url\":\"https://example.com\"}",
        )
        .await;
        assert!(r403.starts_with("HTTP/1.1 403"));

        // 3. Accept older extensions without persisting their IDs or timestamp.
        let body = serde_json::json!({
            "url": "https://docs.rs/rusqlite", "title": "rusqlite - Rust",
            "incognito": false, "event_type": "navigation",
            "tab_id": 1, "window_id": 2, "reported_at_utc_ms": 900,
        })
        .to_string();
        let r200 = send_raw_http(
            addr,
            &format!(
                "POST /v1/browser/event HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret_tok_123\r\nOrigin: chrome-extension://abc\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ),
        )
        .await;
        assert!(r200.starts_with("HTTP/1.1 200"));
        let sig = rx.recv().await.unwrap();
        match sig {
            SystemSignal::ForegroundChanged {
                utc_ms,
                title,
                metadata_json,
                ..
            } => {
                assert_eq!(utc_ms, UtcMs::new(1000));
                assert_eq!(title.expose(), "rusqlite - Rust");
                let meta: serde_json::Value =
                    serde_json::from_str(metadata_json.unwrap().expose()).unwrap();
                assert_eq!(meta["url"], "https://docs.rs/rusqlite");
                assert_eq!(meta["event_type"], "navigation");
                for key in ["tab_id", "window_id", "reported_at_utc_ms"] {
                    assert!(meta.get(key).is_none());
                }
            }
            _ => panic!("expected ForegroundChanged"),
        }

        // 4. Incognito tab -> URL and title stripped
        let r_incog = send_raw_http(
            addr,
            "POST /v1/browser/event HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer secret_tok_123\r\nOrigin: chrome-extension://abc\r\n\r\n{\"url\":\"https://bank.example/secret\",\"title\":\"My Bank\",\"incognito\":true}",
        )
        .await;
        assert!(r_incog.starts_with("HTTP/1.1 200"));
        let sig2 = rx.recv().await.unwrap();
        match sig2 {
            SystemSignal::ForegroundChanged {
                title,
                metadata_json,
                ..
            } => {
                assert_eq!(title.expose(), "[InPrivate]");
                assert!(metadata_json.is_none());
            }
            _ => panic!("expected ForegroundChanged"),
        }

        srv.shutdown();
    }
}
