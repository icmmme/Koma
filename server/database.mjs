import { DatabaseSync } from "node:sqlite";
import schema from "./migrations/0001_init.sql";
import activityIndexes from "./migrations/0002_activity_time.sql";
import events from "./migrations/0003_events.sql";

// All SQL is synchronous. No other request can enter a transaction between statements.
export function transaction(db, work) {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function openDatabase(path) {
  if (!path) throw Error("Set KOMA_DB_PATH to the Collector database");
  const db = new DatabaseSync(path);
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='health_payloads'").get()) {
      throw Error("Legacy Python database: select a separate KOMA_DB_PATH and use replay");
    }
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
    transaction(db, () => {
      db.exec(schema);
      db.exec(activityIndexes);
      db.exec(events);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
