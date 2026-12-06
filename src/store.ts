import type { PrintState } from "./bambu";
import type { AlertKind, AlertRow, Condition, PrinterRecord } from "./monitor";

interface PrinterDbRow {
  sn: string;
  print_json: string;
  last_seen: number | null;
  last_full_sync: number | null;
  progress_sig: string | null;
  progress_changed_at: number | null;
  created_at: number;
}

interface AlertDbRow {
  id: number;
  key: string;
  sn: string | null;
  kind: string;
  sig: string;
  title: string;
  body: string;
  created_at: number;
  last_notified_at: number;
  notify_count: number;
  acked_at: number | null;
  message_id: number | null;
  missing_count: number;
}

function toAlert(r: AlertDbRow): AlertRow {
  return {
    id: r.id,
    key: r.key,
    sn: r.sn,
    kind: r.kind as AlertKind,
    sig: r.sig,
    title: r.title,
    body: r.body,
    createdAt: r.created_at,
    lastNotifiedAt: r.last_notified_at,
    notifyCount: r.notify_count,
    ackedAt: r.acked_at,
    messageId: r.message_id,
    missingCount: r.missing_count,
  };
}

function parsePrint(json: string): PrintState {
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" ? (v as PrintState) : {};
  } catch {
    return {};
  }
}

export class Store {
  constructor(private db: D1Database) {}

  /** Loads records for the configured printers, creating rows for new ones. */
  async loadPrinters(serials: string[], now: number): Promise<Map<string, PrinterRecord>> {
    const { results } = await this.db.prepare("SELECT * FROM printers").all<PrinterDbRow>();
    const bySn = new Map((results ?? []).map((r) => [r.sn, r]));
    const out = new Map<string, PrinterRecord>();
    for (const sn of serials) {
      const r = bySn.get(sn);
      out.set(sn, {
        sn,
        print: r ? parsePrint(r.print_json) : {},
        lastSeen: r?.last_seen ?? null,
        lastFullSync: r?.last_full_sync ?? null,
        progressSig: r?.progress_sig ?? null,
        progressChangedAt: r?.progress_changed_at ?? null,
        createdAt: r?.created_at ?? now,
      });
    }
    return out;
  }

  async savePrinters(records: Iterable<PrinterRecord>): Promise<void> {
    const stmts = [...records].map((r) =>
      this.db
        .prepare(
          `INSERT INTO printers (sn, print_json, last_seen, last_full_sync, progress_sig, progress_changed_at, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
           ON CONFLICT(sn) DO UPDATE SET
             print_json = excluded.print_json,
             last_seen = excluded.last_seen,
             last_full_sync = excluded.last_full_sync,
             progress_sig = excluded.progress_sig,
             progress_changed_at = excluded.progress_changed_at`,
        )
        .bind(
          r.sn,
          JSON.stringify(r.print),
          r.lastSeen,
          r.lastFullSync,
          r.progressSig,
          r.progressChangedAt,
          r.createdAt,
        ),
    );
    if (stmts.length) await this.db.batch(stmts);
  }

  async listAlerts(): Promise<AlertRow[]> {
    const { results } = await this.db.prepare("SELECT * FROM alerts ORDER BY id").all<AlertDbRow>();
    return (results ?? []).map(toAlert);
  }

  async getAlert(id: number): Promise<AlertRow | null> {
    const r = await this.db.prepare("SELECT * FROM alerts WHERE id = ?1").bind(id).first<AlertDbRow>();
    return r ? toAlert(r) : null;
  }

  async insertAlert(c: Condition, now: number, notified: boolean, messageId: number | null): Promise<number> {
    const r = await this.db
      .prepare(
        `INSERT INTO alerts (key, sn, kind, sig, title, body, created_at, last_notified_at, notify_count, message_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         RETURNING id`,
      )
      .bind(c.key, c.sn, c.kind, c.sig, c.title, c.body, now, notified ? now : 0, notified ? 1 : 0, messageId)
      .first<{ id: number }>();
    return r!.id;
  }

  /**
   * Records the Telegram message that now carries the alert's button.
   * Alerts are inserted before sending (the button needs the id); a failed send leaves
   * last_notified_at = 0, so the next tick retries.
   */
  async setAlertMessage(id: number, messageId: number | null, now: number, notified: boolean): Promise<void> {
    await this.db
      .prepare(
        `UPDATE alerts SET message_id = ?2,
           last_notified_at = CASE WHEN ?4 THEN ?3 ELSE last_notified_at END,
           notify_count = notify_count + CASE WHEN ?4 THEN 1 ELSE 0 END
         WHERE id = ?1`,
      )
      .bind(id, messageId, now, notified ? 1 : 0)
      .run();
  }

  async updateAlertContent(id: number, c: Condition): Promise<void> {
    await this.db
      .prepare("UPDATE alerts SET sig = ?2, title = ?3, body = ?4, missing_count = 0 WHERE id = ?1")
      .bind(id, c.sig, c.title, c.body)
      .run();
  }

  async resetAck(id: number): Promise<void> {
    await this.db.prepare("UPDATE alerts SET acked_at = NULL WHERE id = ?1").bind(id).run();
  }

  async setMissing(id: number, missing: number): Promise<void> {
    await this.db.prepare("UPDATE alerts SET missing_count = ?2 WHERE id = ?1").bind(id, missing).run();
  }

  async deleteAlert(id: number): Promise<void> {
    await this.db.prepare("DELETE FROM alerts WHERE id = ?1").bind(id).run();
  }

  /** Marks an alert as seen. Returns the alert, or null if it no longer exists (already resolved). */
  async ackAlert(id: number, now: number): Promise<AlertRow | null> {
    await this.db.prepare("UPDATE alerts SET acked_at = COALESCE(acked_at, ?2) WHERE id = ?1").bind(id, now).run();
    return this.getAlert(id);
  }

  async getKv(k: string): Promise<string | null> {
    const r = await this.db.prepare("SELECT v FROM kv WHERE k = ?1").bind(k).first<{ v: string }>();
    return r?.v ?? null;
  }

  async setKv(k: string, v: string): Promise<void> {
    await this.db
      .prepare("INSERT INTO kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
      .bind(k, v)
      .run();
  }
}
