package com.koma.monitor;

import java.net.URI;
import java.util.Locale;

/** One configuration snapshot, shared by a scan and every request in a drain. */
final class SyncTarget {
    static final long DAY = 86_400_000L;
    final String url, device, name, token, key, urlError;
    final boolean locationEnabled;
    final long revision, since;

    SyncTarget(String url, String device, String name, String token, boolean locationEnabled,
               long revision, long since) {
        this.url = url;
        this.device = device;
        this.name = name;
        this.token = token;
        this.locationEnabled = locationEnabled;
        this.revision = revision;
        this.since = since;
        key = url + "\n" + device;
        String error = null;
        try {
            normalize(url);
        } catch (IllegalArgumentException invalid) {
            error = invalid.getMessage();
        }
        urlError = error;
    }

    // Keep the base path in the identity. Two tenants can share an origin.
    static String normalize(String value) {
        URI uri;
        try {
            uri = URI.create(value.trim());
        } catch (IllegalArgumentException invalid) {
            throw new IllegalArgumentException("请填写有效的云端地址");
        }
        String host = uri.getHost();
        int port = uri.getPort();
        if (host == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null
                || uri.getRawFragment() != null || port == 0 || port > 65535
                || uri.getRawAuthority().endsWith(":") || host.contains("%")) {
            throw new IllegalArgumentException("请检查云端地址、端口，并移除账号、参数和片段");
        }
        host = host.toLowerCase(Locale.ROOT);
        boolean https = "https".equalsIgnoreCase(uri.getScheme());
        if (!https && !("http".equalsIgnoreCase(uri.getScheme())
                && (host.equals("localhost") || host.equals("127.0.0.1") || host.equals("[::1]")))) {
            throw new IllegalArgumentException("请使用 HTTPS，仅本机回环地址可使用 HTTP");
        }
        String path = uri.getRawPath().replaceAll("/+$", "");
        // URI.normalize() preserves a leading parent segment with no preceding directory.
        if (path.equals("/..") || path.startsWith("/../") || !uri.normalize().getRawPath().equals(uri.getRawPath())
                || path.toLowerCase(Locale.ROOT).contains("%2e")) {
            throw new IllegalArgumentException("请填写不含相对路径的云端地址");
        }
        String suffix = port < 0 || port == (https ? 443 : 80) ? "" : ":" + port;
        return (https ? "https://" : "http://") + host + suffix + path;
    }

    // Preserve unsupported legacy destinations as isolated local data, never redirect them.
    static String storedUrl(String url) {
        try {
            return normalize(url);
        } catch (IllegalArgumentException invalid) {
            return url;
        }
    }

    static String legacyKey(String key) {
        int split = key.indexOf('\n');
        if (split < 1 || split == key.length() - 1 || split != key.lastIndexOf('\n')) return "";
        return storedUrl(key.substring(0, split)) + key.substring(split);
    }

    SyncTarget configure(String address, String id, String label, String credential,
                         boolean location, long now) {
        String base = normalize(address);
        if (id.isEmpty() || id.contains("\n") || id.contains("\r")) {
            throw new IllegalArgumentException("请检查设备 ID");
        }
        boolean changed = !url.equals(base) || !device.equals(id);
        if (changed && credential.isEmpty()) {
            throw new IllegalArgumentException("切换地址或设备 ID 时，请重新填写写入 Token");
        }
        if (credential.contains("\n") || credential.contains("\r")) {
            throw new IllegalArgumentException("写入 Token 不能包含换行");
        }
        // Ownership begins after the switch, including when returning to a known target.
        long floor = changed && (!token.isEmpty() || since > 0) ? Math.max(since, now) + 1 : since;
        return new SyncTarget(base, id, label, credential.isEmpty() ? token : credential,
                location, revision + 1, floor);
    }

    static final class Scan {
        final long since, from, now;

        Scan(long since, long last, long now) {
            this.since = since;
            this.now = now;
            long overlap = last > 0 && last <= now ? Math.max(now - 3 * DAY, last - 300_000L) : now - 2 * DAY;
            from = Math.max(since, overlap);
        }

        boolean owns(long timestamp) {
            return timestamp >= since && timestamp <= now;
        }
    }
}
