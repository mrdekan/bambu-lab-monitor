import { BAMBU_MQTT_HOSTS, type Region } from "./bambu";

export interface Env {
  DB: D1Database;

  // Bambu
  BAMBU_REGION?: string; // "global" (default) | "china"
  BAMBU_USER_ID?: string; // numeric uid; optional if the token is a JWT that carries it
  BAMBU_TOKEN: string; // secret
  PRINTERS: string; // "SERIAL:Name, SERIAL2:Other name"

  // Telegram
  TELEGRAM_BOT_TOKEN: string; // secret
  TELEGRAM_CHAT_ID: string;
  TELEGRAM_WEBHOOK_SECRET?: string; // secret

  // Tuning (all optional)
  TIMEZONE?: string;
  REMIND_EVERY_MINUTES?: string;
  STUCK_AFTER_MINUTES?: string;
  OFFLINE_AFTER_MINUTES?: string;
  NEVER_SEEN_AFTER_MINUTES?: string;
  MQTT_DOWN_ALERT_AFTER_FAILURES?: string;
  PUSHALL_EVERY_MINUTES?: string;
  LISTEN_SECONDS?: string;
  NOTIFY_PRINT_EVENTS?: string; // "true" | "false"
}

export interface PrinterConfig {
  sn: string;
  name: string;
}

export interface Settings {
  timezone: string;
  remindMs: number;
  stuckMs: number;
  offlineMs: number;
  neverSeenMs: number;
  mqttDownAfterFailures: number;
  /** An alert is resolved once its condition has been absent this many ticks in a row. */
  resolveAfterTicks: number;
  notifyPrintEvents: boolean;
}

export interface Config {
  host: string;
  port: number;
  username: string;
  token: string;
  printers: PrinterConfig[];
  telegram: { token: string; chatId: string; webhookSecret?: string };
  pushallMs: number;
  maxListenMs: number;
  minListenMs: number;
  settings: Settings;
}

const MIN = 60_000;

function num(v: string | undefined, def: number): number {
  if (v === undefined || v.trim() === "") return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

export function parsePrinters(raw: string | undefined): PrinterConfig[] {
  if (!raw) return [];
  return raw
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const i = entry.indexOf(":");
      const sn = (i >= 0 ? entry.slice(0, i) : entry).trim();
      const name = (i >= 0 ? entry.slice(i + 1) : "").trim() || sn;
      return { sn, name };
    })
    .filter((p) => p.sn.length > 0);
}

function base64UrlDecode(s: string): string {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  return atob(b64);
}

/** Bambu access tokens are sometimes JWTs that carry the uid; use that if BAMBU_USER_ID is not set. */
export function userIdFromToken(token: string): string | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1]!)) as Record<string, unknown>;
    const v = payload.preferred_username ?? payload.username ?? payload.uid;
    return v === undefined ? undefined : String(v);
  } catch {
    return undefined;
  }
}

export function loadConfig(env: Env): Config {
  const region = ((env.BAMBU_REGION ?? "global").trim().toLowerCase() || "global") as Region;
  const host = BAMBU_MQTT_HOSTS[region];
  if (!host) throw new Error(`BAMBU_REGION must be "global" or "china", got "${env.BAMBU_REGION}"`);
  if (!env.BAMBU_TOKEN) throw new Error("BAMBU_TOKEN secret is not set");
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN secret is not set");
  if (!env.TELEGRAM_CHAT_ID) throw new Error("TELEGRAM_CHAT_ID is not set");

  const uid = env.BAMBU_USER_ID?.trim() || userIdFromToken(env.BAMBU_TOKEN);
  if (!uid) throw new Error("BAMBU_USER_ID is not set and could not be read from the token");
  const username = uid.startsWith("u_") ? uid : `u_${uid}`;

  const printers = parsePrinters(env.PRINTERS);
  if (printers.length === 0) throw new Error('PRINTERS is empty; expected "SERIAL:Name"');

  const listenSec = num(env.LISTEN_SECONDS, 15);
  return {
    host,
    port: 8883,
    username,
    token: env.BAMBU_TOKEN,
    printers,
    telegram: {
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: env.TELEGRAM_CHAT_ID.trim(),
      webhookSecret: env.TELEGRAM_WEBHOOK_SECRET?.trim() || undefined,
    },
    pushallMs: num(env.PUSHALL_EVERY_MINUTES, 5) * MIN,
    maxListenMs: listenSec * 1000,
    minListenMs: Math.min(3000, listenSec * 1000),
    settings: {
      timezone: env.TIMEZONE?.trim() || "Europe/Kyiv",
      remindMs: num(env.REMIND_EVERY_MINUTES, 5) * MIN,
      stuckMs: num(env.STUCK_AFTER_MINUTES, 30) * MIN,
      offlineMs: num(env.OFFLINE_AFTER_MINUTES, 10) * MIN,
      neverSeenMs: num(env.NEVER_SEEN_AFTER_MINUTES, 60) * MIN,
      mqttDownAfterFailures: Math.max(1, num(env.MQTT_DOWN_ALERT_AFTER_FAILURES, 5)),
      resolveAfterTicks: 2,
      notifyPrintEvents: (env.NOTIFY_PRINT_EVENTS ?? "true").trim().toLowerCase() !== "false",
    },
  };
}
