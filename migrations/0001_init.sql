-- Merged printer status between cron ticks.
CREATE TABLE IF NOT EXISTS printers (
  sn                  TEXT PRIMARY KEY,
  print_json          TEXT    NOT NULL DEFAULT '{}',
  last_seen           INTEGER,
  last_full_sync      INTEGER,
  progress_sig        TEXT,
  progress_changed_at INTEGER,
  created_at          INTEGER NOT NULL
);

-- Active alerts. A row is deleted when the problem is resolved.
CREATE TABLE IF NOT EXISTS alerts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  key              TEXT    NOT NULL UNIQUE,
  sn               TEXT,
  kind             TEXT    NOT NULL,
  sig              TEXT    NOT NULL,
  title            TEXT    NOT NULL,
  body             TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  last_notified_at INTEGER NOT NULL,
  notify_count     INTEGER NOT NULL DEFAULT 0,
  acked_at         INTEGER,
  message_id       INTEGER,
  missing_count    INTEGER NOT NULL DEFAULT 0
);

-- Small key/value bag (MQTT failure streak etc).
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
