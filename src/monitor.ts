/**
 * Pure decision logic: what is wrong with a printer right now, which one-off
 * events happened, and what to do with the alerts we already have.
 * No I/O here, so it is easy to test.
 */

import {
  formatHms,
  formatPrintError,
  hmsSeverity,
  PRINT_CANCELLED_ERROR,
  type PrintState,
} from "./bambu";
import type { PrinterConfig, Settings } from "./config";
import { duration, esc, jobName, progressLine, stateLabel } from "./format";

export interface PrinterRecord {
  sn: string;
  print: PrintState;
  lastSeen: number | null;
  lastFullSync: number | null;
  progressSig: string | null;
  progressChangedAt: number | null;
  createdAt: number;
}

export type AlertKind = "problem" | "stuck" | "offline" | "system";

/** Something that is wrong right now and should be alerted about until it goes away. */
export interface Condition {
  key: string;
  sn: string | null;
  kind: AlertKind;
  /** Comma-separated set of "facts" (state, error codes). New facts re-arm an acknowledged alert. */
  sig: string;
  title: string;
  /** HTML body (Telegram parse_mode=HTML). */
  body: string;
}

export interface AlertRow {
  id: number;
  key: string;
  sn: string | null;
  kind: AlertKind;
  sig: string;
  title: string;
  body: string;
  createdAt: number;
  lastNotifiedAt: number;
  notifyCount: number;
  ackedAt: number | null;
  messageId: number | null;
  missingCount: number;
}

export interface PrintEvent {
  sn: string;
  kind: "started" | "finished" | "cancelled";
  text: string; // HTML
}

const ACTIVE_STATES = new Set(["PREPARE", "SLICING", "RUNNING", "PAUSE"]);
const PROGRESSING_STATES = new Set(["PREPARE", "SLICING", "RUNNING"]);

// ---------- progress tracking ----------

export function progressSignature(p: PrintState): string {
  return [p.gcode_state, p.mc_percent, p.layer_num, p.stg_cur, p.mc_print_stage, p.subtask_id ?? p.task_id]
    .map((v) => (v === undefined ? "" : String(v)))
    .join("|");
}

/** Updates progressSig/progressChangedAt after fresh data was merged in. */
export function trackProgress(rec: PrinterRecord, now: number): void {
  const sig = progressSignature(rec.print);
  if (sig !== rec.progressSig) {
    rec.progressSig = sig;
    rec.progressChangedAt = now;
  }
}

// ---------- events ----------

export function detectEvents(
  printer: PrinterConfig,
  prevState: string | undefined,
  p: PrintState,
): PrintEvent[] {
  const cur = p.gcode_state;
  if (!prevState || !cur || prevState === cur) return [];
  const name = esc(printer.name);
  const job = jobName(p);
  const jobPart = job ? `: <b>${esc(job)}</b>` : "";
  const wasActive = ACTIVE_STATES.has(prevState);

  if (PROGRESSING_STATES.has(cur) && !ACTIVE_STATES.has(prevState)) {
    return [{ sn: printer.sn, kind: "started", text: `▶️ <b>${name}</b> почав друк${jobPart}` }];
  }
  if (cur === "FINISH" && wasActive) {
    return [{ sn: printer.sn, kind: "finished", text: `✅ <b>${name}</b> завершив друк${jobPart}` }];
  }
  if (cur === "FAILED" && p.print_error === PRINT_CANCELLED_ERROR && wasActive) {
    return [{ sn: printer.sn, kind: "cancelled", text: `⏹ <b>${name}</b>: друк скасовано${jobPart}` }];
  }
  return [];
}

// ---------- conditions ----------

function isOnline(rec: PrinterRecord, now: number, s: Settings): boolean {
  return rec.lastSeen !== null && now - rec.lastSeen < s.offlineMs;
}

export function evaluatePrinter(
  printer: PrinterConfig,
  rec: PrinterRecord,
  now: number,
  s: Settings,
): Condition[] {
  const out: Condition[] = [];
  const p = rec.print;
  const state = p.gcode_state;
  const online = isOnline(rec, now, s);
  const progress = progressLine(p);

  // --- never heard from this printer
  if (rec.lastSeen === null) {
    if (now - rec.createdAt >= s.neverSeenMs) {
      out.push({
        key: `${printer.sn}:offline`,
        sn: printer.sn,
        kind: "offline",
        sig: "never",
        title: "Немає даних від принтера",
        body:
          `Від <code>${esc(printer.sn)}</code> не прийшло жодного повідомлення за ${duration(now - rec.createdAt)}.\n` +
          `Перевірте серійний номер, що принтер прив'язаний до цього акаунта Bambu і що він увімкнений.`,
      });
    }
    return out;
  }

  // --- offline in the middle of a job
  if (!online && state && ACTIVE_STATES.has(state)) {
    out.push({
      key: `${printer.sn}:offline`,
      sn: printer.sn,
      kind: "offline",
      sig: "offline",
      title: "Принтер зник зі зв'язку під час друку",
      body:
        `Немає даних уже ${duration(now - rec.lastSeen)}. Останній стан: ${stateLabel(state)}.` +
        (progress ? `\n${progress}` : ""),
    });
  }

  // --- errors, pauses, HMS
  const facts: string[] = [];
  const lines: string[] = [];
  let title = "";

  const err = typeof p.print_error === "number" ? p.print_error : 0;
  const cancelled = err === PRINT_CANCELLED_ERROR;
  if (state === "FAILED" && !cancelled) {
    title = "Друк зупинився з помилкою";
    facts.push("FAILED");
  } else if (state === "PAUSE") {
    title = "Друк на паузі";
    facts.push("PAUSE");
  }
  if (err !== 0 && !cancelled) {
    facts.push(`E${formatPrintError(err)}`);
    lines.push(`Код помилки: <code>${formatPrintError(err)}</code>`);
    title ||= "Помилка принтера";
  }
  const hms = Array.isArray(p.hms) ? p.hms.filter((h) => h && typeof h.code === "number") : [];
  const SEVERITY = ["", "критична", "серйозна", "звичайна", "інфо"];
  for (const h of hms) {
    const sev = hmsSeverity(h);
    if (sev === 4) continue; // purely informational
    const code = formatHms(h);
    facts.push(`H${code}`);
    lines.push(`HMS <code>${code}</code>${SEVERITY[sev] ? ` (${SEVERITY[sev]})` : ""}`);
    title ||= "Попередження принтера (HMS)";
  }
  if (facts.length > 0) {
    const head = `Стан: ${stateLabel(state)}` + (progress ? `\n${progress}` : "");
    out.push({
      key: `${printer.sn}:problem`,
      sn: printer.sn,
      kind: "problem",
      sig: facts.sort().join(","),
      title,
      body: [head, ...lines].join("\n") + (online ? "" : `\n<i>(дані ${duration(now - rec.lastSeen)} тому)</i>`),
    });
  }

  // --- stuck: printing, online, but nothing moves
  if (
    online &&
    state &&
    PROGRESSING_STATES.has(state) &&
    rec.progressChangedAt !== null &&
    now - rec.progressChangedAt >= s.stuckMs
  ) {
    out.push({
      key: `${printer.sn}:stuck`,
      sn: printer.sn,
      kind: "stuck",
      sig: "stuck",
      title: "Схоже, друк завис",
      body:
        `Прогрес не змінюється вже ${duration(now - rec.progressChangedAt)} (стан: ${stateLabel(state)}).` +
        (progress ? `\n${progress}` : ""),
    });
  }

  return out;
}

// ---------- alert planning ----------

export type AlertAction =
  | { type: "create"; cond: Condition }
  /** Condition got worse (new error codes): notify immediately, even if acknowledged. */
  | { type: "renotify"; alert: AlertRow; cond: Condition }
  | { type: "remind"; alert: AlertRow; cond: Condition }
  /** Still active, nothing to send; refresh stored text / reset the missing counter. */
  | { type: "update"; alert: AlertRow; cond: Condition }
  | { type: "missing"; alert: AlertRow }
  | { type: "resolve"; alert: AlertRow };

function hasNewFacts(oldSig: string, newSig: string): boolean {
  const old = new Set(oldSig.split(",").filter(Boolean));
  return newSig
    .split(",")
    .filter(Boolean)
    .some((f) => !old.has(f));
}

export function planAlerts(
  existing: AlertRow[],
  conditions: Condition[],
  now: number,
  s: Settings,
  /** Alerts for which we have no fresh information this tick (e.g. MQTT is down): keep as is. */
  isFrozen: (a: AlertRow) => boolean = () => false,
): AlertAction[] {
  const actions: AlertAction[] = [];
  const byKey = new Map(existing.map((a) => [a.key, a]));
  const seen = new Set<string>();

  for (const cond of conditions) {
    if (seen.has(cond.key)) continue;
    seen.add(cond.key);
    const a = byKey.get(cond.key);
    if (!a) {
      actions.push({ type: "create", cond });
    } else if (hasNewFacts(a.sig, cond.sig)) {
      actions.push({ type: "renotify", alert: a, cond });
    } else if (a.ackedAt === null && now - a.lastNotifiedAt >= s.remindMs) {
      actions.push({ type: "remind", alert: a, cond });
    } else if (a.body !== cond.body || a.title !== cond.title || a.sig !== cond.sig || a.missingCount > 0) {
      actions.push({ type: "update", alert: a, cond });
    }
  }

  for (const a of existing) {
    if (seen.has(a.key) || isFrozen(a)) continue;
    if (a.missingCount + 1 >= s.resolveAfterTicks) actions.push({ type: "resolve", alert: a });
    else actions.push({ type: "missing", alert: a });
  }
  return actions;
}
