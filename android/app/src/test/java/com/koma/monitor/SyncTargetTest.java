package com.koma.monitor;

public final class SyncTargetTest {
    private static void reject(Runnable action) {
        try {
            action.run();
            throw new AssertionError("Invalid destination accepted");
        } catch (IllegalArgumentException expected) {
            // Invalid addresses and missing credentials must fail before upload.
        }
    }

    public static void main(String[] args) {
        String a = "https://a.example/tenant";
        String b = "https://a.example/second";
        long now = 100 * SyncTarget.DAY;
        SyncTarget first = new SyncTarget(a, "phone", "My phone", "first", true, 1, 0);
        SyncTarget unchanged = first.configure("HTTPS://A.EXAMPLE:443/tenant/", "phone", "New label", "", true, now);
        if (!unchanged.token.equals("first") || !first.key.equals(unchanged.key)) throw new AssertionError("alias");
        reject(() -> first.configure(b, "phone", "phone", "", true, now));
        reject(() -> first.configure(a, "other", "phone", "", true, now));
        for (String url : new String[]{"http://example.org", "http://localhost.evil.org", "https://user@host",
                "https://service/path?key=test", "https://host:70000", "https://host/../private",
                "https://host/..", "https://host/path/../private", "https://host/%2e%2E/private"}) {
            reject(() -> SyncTarget.normalize(url));
        }
        for (String host : new String[]{"localhost", "127.0.0.1", "[::1]"}) {
            String url = "http://" + host + ":4823";
            if (!SyncTarget.normalize(url).equals(url)) throw new AssertionError("loopback");
        }
        SyncTarget next = first.configure(b, "phone", "phone", "second", true, now);
        SyncTarget.Scan scan = new SyncTarget.Scan(next.since, 0, now + 60000);
        if (first.key.equals(next.key) || scan.from <= now || scan.owns(now) || !scan.owns(now + 1)) {
            throw new AssertionError("pre-switch location or unlock admitted");
        }
        SyncTarget rotated = next.configure(b, "phone", "phone", "rotated", true, now + 60001);
        if (rotated.revision <= next.revision || rotated.since != next.since || !rotated.key.equals(next.key)) {
            throw new AssertionError("rotation lost pending work");
        }
        SyncTarget back = rotated.configure(a, "phone", "phone", "first", true, now + 70000);
        SyncTarget.Scan restarted = new SyncTarget.Scan(back.since, now, now + 80000);
        if (!back.key.equals(first.key) || restarted.from <= now + 70000 || restarted.owns(now + 50000)) {
            throw new AssertionError("recovered previous target's events");
        }
        if (!first.key.equals(SyncTarget.legacyKey("https://a.example/tenant/\nphone"))
                || !SyncTarget.legacyKey("unbound").isEmpty()) throw new AssertionError("legacy owner");
        System.out.println("PASS Android target ownership, HTTPS, rotation, switch and restart");
    }
}
