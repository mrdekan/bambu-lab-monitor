/** Telegram webhook: the "👀 Я побачив" button and a couple of commands. */

import { loadConfig, type Config, type Env } from "./config";
import { duration, esc, progressLine, stateLabel } from "./format";
import { printerName, renderAlert } from "./run";
import { Store } from "./store";
import { Telegram, type FetchLike } from "./telegram";

interface TgChat {
  id: number;
}
interface TgMessage {
  message_id: number;
  chat: TgChat;
  text?: string;
}
interface TgCallbackQuery {
  id: string;
  data?: string;
  message?: TgMessage;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export async function handleTelegramUpdate(
  update: TgUpdate,
  env: Env,
  deps: { fetch: FetchLike; now: () => number },
): Promise<void> {
  // /id works before the rest is configured, so you can find out TELEGRAM_CHAT_ID.
  const firstWord = update.message?.text?.trim().split(/\s+/)[0]?.toLowerCase().replace(/@.*$/, "");
  if (firstWord === "/start" || firstWord === "/id") {
    const chatId = String(update.message!.chat.id);
    await new Telegram(env.TELEGRAM_BOT_TOKEN, deps.fetch).send(chatId, `Chat ID цього чату: <code>${esc(chatId)}</code>`);
    return;
  }

  const cfg = loadConfig(env);
  const tg = new Telegram(cfg.telegram.token, deps.fetch);
  const store = new Store(env.DB);

  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message ? String(cq.message.chat.id) : "";
    if (chatId !== cfg.telegram.chatId) {
      await tg.answerCallback(cq.id, "Немає доступу");
      return;
    }
    const m = /^ack:(\d+)$/.exec(cq.data ?? "");
    if (!m) {
      await tg.answerCallback(cq.id);
      return;
    }
    const now = deps.now();
    const alert = await store.ackAlert(Number(m[1]), now);
    if (!alert) {
      await tg.answerCallback(cq.id, "Це вже вирішено ✅");
      if (cq.message) await tg.removeKeyboard(chatId, cq.message.message_id).catch(() => {});
      return;
    }
    if (cq.message) {
      const html = renderAlert(alert, printerName(cfg, alert.sn), {
        ackedAt: alert.ackedAt ?? now,
        timezone: cfg.settings.timezone,
      });
      await tg.editText(chatId, cq.message.message_id, html).catch((e) => console.warn("edit failed", e));
      // If the button was pressed on an older message, also clear the latest one.
      if (alert.messageId && alert.messageId !== cq.message.message_id) {
        await tg.removeKeyboard(chatId, alert.messageId).catch(() => {});
      }
    }
    await tg.answerCallback(cq.id, "Ок, не нагадуватиму, поки це не вирішиться");
    return;
  }

  const msg = update.message;
  if (!msg?.text) return;
  const chatId = String(msg.chat.id);
  if (chatId !== cfg.telegram.chatId) return;

  if (firstWord === "/status") {
    await tg.send(chatId, await statusText(cfg, store, deps.now()));
  }
}

export async function statusText(cfg: Config, store: Store, now: number): Promise<string> {
  const records = await store.loadPrinters(
    cfg.printers.map((p) => p.sn),
    now,
  );
  const alerts = await store.listAlerts();
  const out: string[] = [];

  for (const p of cfg.printers) {
    const r = records.get(p.sn)!;
    const pr = r.print;
    out.push(`🖨 <b>${esc(p.name)}</b> — ${stateLabel(pr.gcode_state)}`);
    const prog = progressLine(pr);
    if (prog && pr.gcode_state !== "IDLE") out.push(prog);
    if (typeof pr.nozzle_temper === "number" || typeof pr.bed_temper === "number") {
      out.push(`🌡 сопло ${Math.round(pr.nozzle_temper ?? 0)}°C, стіл ${Math.round(pr.bed_temper ?? 0)}°C`);
    }
    out.push(r.lastSeen ? `<i>оновлено ${duration(now - r.lastSeen)} тому</i>` : "<i>даних ще немає</i>");
    for (const a of alerts.filter((x) => x.sn === p.sn)) {
      out.push(`${a.ackedAt ? "👀" : "🚨"} ${esc(a.title)}`);
    }
    out.push("");
  }
  for (const a of alerts.filter((x) => x.sn === null)) {
    out.push(`${a.ackedAt ? "👀" : "⚠️"} ${esc(a.title)}`);
  }
  return out.join("\n").trim();
}
