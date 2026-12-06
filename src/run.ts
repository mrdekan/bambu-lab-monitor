/**
 * One cron tick: pull fresh status from Bambu Cloud, decide what is wrong,
 * and send / repeat / resolve Telegram alerts.
 */

import { collectReports, mergePrint } from "./bambu";
import { loadConfig, type Config, type Env } from "./config";
import { clock, duration, esc } from "./format";
import {
  detectEvents,
  evaluatePrinter,
  planAlerts,
  trackProgress,
  type AlertAction,
  type AlertRow,
  type Condition,
  type PrintEvent,
} from "./monitor";
import type { SocketFactory } from "./mqtt";
import { Store } from "./store";
import { Telegram, type FetchLike, type InlineKeyboard } from "./telegram";

export interface Deps {
  socketFactory: SocketFactory;
  fetch: FetchLike;
  now: () => number;
}

export interface TickSummary {
  mqttOk: boolean;
  error?: string;
  conditions: string[];
  actions: string[];
  events: string[];
}

const KV_FAIL_STREAK = "mqtt_fail_streak";

export function ackKeyboard(alertId: number): InlineKeyboard {
  return [[{ text: "👀 Я побачив", callback_data: `ack:${alertId}` }]];
}

export function printerName(cfg: Config, sn: string | null): string | null {
  if (sn === null) return null;
  return cfg.printers.find((p) => p.sn === sn)?.name ?? sn;
}

export function renderAlert(
  a: Pick<Condition, "title" | "body" | "kind">,
  name: string | null,
  opts: { reminder?: number; escalated?: boolean; ackedAt?: number; timezone?: string } = {},
): string {
  const lines: string[] = [];
  if (opts.reminder) lines.push(`🔁 <i>Нагадування #${opts.reminder}</i>`);
  if (opts.escalated) lines.push(`🆕 <i>Нові деталі</i>`);
  const icon = a.kind === "system" ? "⚠️" : "🚨";
  lines.push(`${icon} <b>${esc(name ?? "Монітор")}</b>: ${esc(a.title)}`);
  lines.push(a.body);
  if (opts.ackedAt) {
    lines.push(
      "",
      `👀 Побачено о ${clock(opts.ackedAt, opts.timezone ?? "UTC")}. Нагадувань не буде, поки проблема не зникне.`,
    );
  }
  return lines.join("\n");
}

function systemCondition(key: string, title: string, body: string): Condition {
  return { key: `system:${key}`, sn: null, kind: "system", sig: key, title, body };
}

export async function runTick(env: Env, deps: Deps): Promise<TickSummary> {
  const cfg = loadConfig(env);
  const s = cfg.settings;
  const store = new Store(env.DB);
  const tg = new Telegram(cfg.telegram.token, deps.fetch);
  const chatId = cfg.telegram.chatId;
  const now = deps.now();
  const serials = cfg.printers.map((p) => p.sn);

  const records = await store.loadPrinters(serials, now);
  const pushallFor = serials.filter((sn) => {
    const r = records.get(sn)!;
    return r.lastFullSync === null || now - r.lastFullSync >= cfg.pushallMs;
  });

  const res = await collectReports({
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    token: cfg.token,
    serials,
    pushallFor,
    maxListenMs: cfg.maxListenMs,
    minListenMs: cfg.minListenMs,
    socketFactory: deps.socketFactory,
  });

  const conditions: Condition[] = [];
  const events: PrintEvent[] = [];

  if (res.ok) {
    for (const p of cfg.printers) {
      const rec = records.get(p.sn)!;
      const rep = res.reports.get(p.sn)!;
      if (rep.messages > 0) {
        const prevState = rec.print.gcode_state;
        mergePrint(rec.print, rep.print);
        rec.lastSeen = now;
        if (rep.gotFull) rec.lastFullSync = now;
        trackProgress(rec, now);
        if (s.notifyPrintEvents) events.push(...detectEvents(p, prevState, rec.print));
      }
      if (res.deniedSerials.includes(p.sn)) {
        conditions.push({
          key: `${p.sn}:denied`,
          sn: p.sn,
          kind: "system",
          sig: "denied",
          title: "Немає доступу до принтера",
          body: `Bambu Cloud не дозволив підписатися на <code>${esc(p.sn)}</code>. Перевірте серійний номер у PRINTERS і що принтер прив'язаний до цього акаунта.`,
        });
        continue;
      }
      conditions.push(...evaluatePrinter(p, rec, now, s));
    }
    await store.setKv(KV_FAIL_STREAK, "0");
  } else {
    const streak = Number((await store.getKv(KV_FAIL_STREAK)) ?? "0") + 1;
    await store.setKv(KV_FAIL_STREAK, String(streak));
    console.warn(`MQTT failed (${streak} in a row): ${res.error}`);
    if (res.authError) {
      conditions.push(
        systemCondition(
          "auth",
          "Bambu Cloud не приймає токен",
          `Помилка входу: <code>${esc(res.error)}</code>\n` +
            `Токен, найімовірніше, прострочений (живе приблизно 3 місяці). ` +
            `Отримайте новий командою <code>npm run login</code> і оновіть секрет <code>BAMBU_TOKEN</code>.`,
        ),
      );
    } else if (streak >= s.mqttDownAfterFailures) {
      conditions.push(
        systemCondition(
          "mqtt",
          "Не вдається підключитися до Bambu Cloud",
          `Невдалих спроб поспіль: ${streak}.\nОстання помилка: <code>${esc(res.error)}</code>\n` +
            `Поки зв'язку немає, стан принтерів невідомий.`,
        ),
      );
    }
  }

  const existing = await store.listAlerts();
  // Without fresh data we can't tell whether a printer problem went away, so keep those alerts as they are.
  const actions = planAlerts(existing, conditions, now, s, (a) => !res.ok && a.sn !== null);

  for (const act of actions) {
    try {
      await applyAction(act, { cfg, store, tg, chatId, now });
    } catch (e) {
      console.error(`alert action ${act.type} failed`, e);
    }
  }

  for (const ev of events) {
    try {
      await tg.send(chatId, ev.text);
    } catch (e) {
      console.error("event notification failed", e);
    }
  }

  await store.savePrinters(records.values());

  return {
    mqttOk: res.ok,
    error: res.ok ? undefined : res.error,
    conditions: conditions.map((c) => c.key),
    actions: actions.map((a) => `${a.type}:${"cond" in a ? a.cond.key : a.alert.key}`),
    events: events.map((e) => `${e.sn}:${e.kind}`),
  };
}

interface Ctx {
  cfg: Config;
  store: Store;
  tg: Telegram;
  chatId: string;
  now: number;
}

async function applyAction(act: AlertAction, ctx: Ctx): Promise<void> {
  const { cfg, store, tg, chatId, now } = ctx;

  const sendWithButton = async (alertId: number, html: string): Promise<number | null> => {
    try {
      return await tg.send(chatId, html, { keyboard: ackKeyboard(alertId) });
    } catch (e) {
      console.error("telegram send failed, will retry next tick", e);
      return null;
    }
  };
  const dropOldButton = async (a: AlertRow) => {
    if (a.messageId) await tg.removeKeyboard(chatId, a.messageId).catch(() => {});
  };

  switch (act.type) {
    case "create": {
      const id = await store.insertAlert(act.cond, now, false, null);
      const msgId = await sendWithButton(id, renderAlert(act.cond, printerName(cfg, act.cond.sn)));
      if (msgId !== null) await store.setAlertMessage(id, msgId, now, true);
      return;
    }
    case "renotify":
    case "remind": {
      const a = act.alert;
      await store.updateAlertContent(a.id, act.cond);
      if (act.type === "renotify" && a.ackedAt !== null) await store.resetAck(a.id);
      const html = renderAlert(act.cond, printerName(cfg, act.cond.sn), {
        reminder: act.type === "remind" && a.notifyCount > 0 ? a.notifyCount : undefined,
        escalated: act.type === "renotify",
      });
      const msgId = await sendWithButton(a.id, html);
      if (msgId !== null) {
        await dropOldButton(a);
        await store.setAlertMessage(a.id, msgId, now, true);
      }
      return;
    }
    case "update":
      await store.updateAlertContent(act.alert.id, act.cond);
      return;
    case "missing":
      await store.setMissing(act.alert.id, act.alert.missingCount + 1);
      return;
    case "resolve": {
      const a = act.alert;
      await store.deleteAlert(a.id);
      await dropOldButton(a);
      if (a.notifyCount > 0) {
        const name = printerName(cfg, a.sn) ?? "Монітор";
        await tg.send(
          chatId,
          `✅ <b>${esc(name)}</b>: вирішено — ${esc(a.title)} (тривало ${duration(now - a.createdAt)})`,
          { replyTo: a.messageId },
        );
      }
      return;
    }
  }
}
