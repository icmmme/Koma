import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
import { openDatabase, transaction } from "./database.mjs";
import { ingestHealthPayload } from "./domain/health.ts";

export function replayHealth(path, source, tz) {
  const old = new DatabaseSync(source, {readOnly:true});
  try {
    // Each input is a complete window from the Python Collector. Don't copy the
    // archive into events a second time or load the entire history into memory.
    const rows = old.prepare("SELECT payload_json FROM health_payloads ORDER BY received_utc_ms, rowid");
    const db = openDatabase(path);
    try {
      return transaction(db, () => {
        let count = 0;
        for (const row of rows.iterate()) {
          const body = JSON.parse(row.payload_json);
          body.hr_bucket_snapshot = true;
          ingestHealthPayload(db, body, tz);
          count++;
        }
        return count;
      });
    } finally { db.close(); }
  } finally { old.close(); }
}

export function pruneEvents(path, days, apply) {
  const cutoff = Date.now() - Number(days) * 86_400_000;
  if (!/^[1-9]\d*$/.test(days) || !Number.isSafeInteger(cutoff) || cutoff <= 0) throw Error("Invalid retention in days");
  if (!statSync(path).isFile()) throw Error("Expected an existing Collector database");
  const db = new DatabaseSync(path, {readOnly:!apply});
  try {
    const tables = db.prepare(`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
      AND name IN ('devices','activity_segments','health_daily','location_logs','events','receipts')`).get();
    if (tables.n !== 6) throw Error("Expected a Koma Collector database");
    // Browser events are primary data. Only remove copies of structured data,
    // by receipt time so late uploads get the full retention period.
    const filter = `event_type IN ('heartbeat','activity','location','health') AND received_utc_ms < ?`;
    const count = apply ? db.prepare(`DELETE FROM events WHERE ${filter}`).run(cutoff).changes
      : db.prepare(`SELECT count(*) AS n FROM events WHERE ${filter}`).get(cutoff).n;
    return {apply, cutoff_utc_ms:cutoff, events:count};
  } finally { db.close(); }
}
