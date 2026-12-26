import { createHash, createHmac, randomBytes } from "node:crypto";

const DAY = 86_400_000;
const TRUST_WINDOW = 30 * DAY;
const COOKIE = "__Host-koma";
const digest = id => createHash("sha256").update(id).digest();

export function sameOriginWeb(req) {
  const site = req.headers["sec-fetch-site"];
  return req.headers["x-koma-web"] === "1" && (!site || site === "same-origin");
}

function sessionId(req) {
  return req.headers.cookie?.split(/; */).find(item => item.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
}

function setCookie(res, id, lifetimeMs) {
  res.setHeader("Set-Cookie", `${COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(lifetimeMs / 1000)}`);
}

// A separate SQLite file keeps login state out of activity snapshots and restores.
export function webSessions(db, readKey) {
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS web_sessions (
      id_hash BLOB PRIMARY KEY,
      key_tag BLOB NOT NULL,
      expires_ms INTEGER NOT NULL,
      deadline_ms INTEGER NOT NULL CHECK (expires_ms <= deadline_ms)
    ) WITHOUT ROWID`);
  const enabled = readKey?.length >= 24;
  const tag = enabled ? createHmac("sha256", readKey).update("koma/web-sessions/v1").digest() : null;
  // Remove revoked sessions even if the operator later switches back to the old key.
  db.prepare("DELETE FROM web_sessions WHERE key_tag IS NOT ? OR expires_ms <= ?").run(tag, Date.now());
  const find = db.prepare("SELECT expires_ms, deadline_ms FROM web_sessions WHERE id_hash=? AND key_tag=?");
  const renew = db.prepare("UPDATE web_sessions SET expires_ms=? WHERE id_hash=? AND expires_ms=?");
  const revoke = db.prepare("DELETE FROM web_sessions WHERE id_hash=?");
  const purge = db.prepare("DELETE FROM web_sessions WHERE expires_ms<=?");
  const issue = db.prepare(`INSERT INTO web_sessions (id_hash,key_tag,expires_ms,deadline_ms)
    SELECT ?,?,?,? WHERE (SELECT count(*) FROM web_sessions)<64`);

  return {
    login(req, res, trusted) {
      if (!enabled) return false;
      const now = Date.now();
      const previous = sessionId(req);
      if (previous) revoke.run(digest(previous));
      purge.run(now);
      const id = randomBytes(32).toString("base64url");
      const lifetime = trusted ? TRUST_WINDOW : DAY / 2;
      const deadline = now + (trusted ? 180 * DAY : lifetime);
      if (!issue.run(digest(id), tag, now + lifetime, deadline).changes) return false;
      setCookie(res, id, lifetime);
      return true;
    },
    logout(req, res) {
      const id = sessionId(req);
      if (id) revoke.run(digest(id));
      setCookie(res, "", 0);
    },
    allowRead(req, res) {
      if (!enabled || !sameOriginWeb(req)) return false;
      const id = sessionId(req);
      if (!id) return false;
      const hash = digest(id);
      const row = find.get(hash, tag);
      const now = Date.now();
      if (!row || row.expires_ms <= now) return false;
      // Ordinary sessions and the final trusted window already end at the hard deadline.
      if (row.expires_ms < row.deadline_ms && now >= row.expires_ms - TRUST_WINDOW + DAY) {
        const until = Math.min(now + TRUST_WINDOW, row.deadline_ms);
        if (renew.run(until, hash, row.expires_ms).changes) setCookie(res, id, until - now);
      }
      return true;
    },
  };
}
