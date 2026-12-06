import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Env } from "../src/config.ts";
import { runTick } from "../src/run.ts";
import { handleTelegramUpdate } from "../src/webhook.ts";
import { FakeBroker, FakeTelegram } from "./helpers/broker.ts";
import { makeD1 } from "./helpers/d1.ts";

const MIN = 60_000;
const broker = new FakeBroker();
before(() => broker.start());
after(() => broker.stop());

function setup() {
  const tg = new FakeTelegram();
  const env: Env = {
    DB: makeD1(),
    BAMBU_TOKEN: "good-token",
    BAMBU_USER_ID: "123",
    PRINTERS: "SN1:Мій A1",
    TELEGRAM_BOT_TOKEN: "bot",
    TELEGRAM_CHAT_ID: "42",
    TELEGRAM_WEBHOOK_SECRET: "s",
    LISTEN_SECONDS: "1",
  };
  let now = Date.UTC(2026, 11, 6, 9, 0);
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  const tick = () => runTick(env, { socketFactory: broker.socketFactory, fetch: tg.fetch, now: clock.now });
  const press = (data: string, messageId: number) =>
    handleTelegramUpdate(
      { update_id: 1, callback_query: { id: "cq", data, message: { message_id: messageId, chat: { id: 42 } } } },
      env,
      { fetch: tg.fetch, now: clock.now },
    );
  return { tg, env, clock, tick, press };
}

const printer = (print: Record<string, unknown>) =>
  broker.printers.set("SN1", { online: true, chatty: true, print });

test("pause -> alert with button -> reminders every 5 min -> ack stops them -> resolve", async () => {
  const { tg, clock, tick, press } = setup();

  printer({ gcode_state: "RUNNING", mc_percent: 10, layer_num: 3, total_layer_num: 100, subtask_name: "benchy" });
  let r = await tick();
  assert.equal(r.mqttOk, true);
  assert.deepEqual(tg.take(), [], "first observation sends nothing");

  // printer pauses with an HMS error
  clock.advance(MIN);
  printer({
    gcode_state: "PAUSE", mc_percent: 10, layer_num: 3, total_layer_num: 100, subtask_name: "benchy",
    hms: [{ attr: 0x07002000, code: 0x00020001 }],
  });
  r = await tick();
  let sent = tg.take("sendMessage");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.params.text, /Мій A1<\/b>: Друк на паузі/);
  assert.match(sent[0]!.params.text, /0700_2000_0002_0001/);
  assert.deepEqual(sent[0]!.params.reply_markup.inline_keyboard[0][0].callback_data, "ack:1");

  // 4 minutes later: nothing; 5 minutes after the first message: reminder #1
  for (let i = 0; i < 4; i++) {
    clock.advance(MIN);
    await tick();
  }
  assert.deepEqual(tg.take("sendMessage"), []);
  clock.advance(MIN);
  await tick();
  const calls = tg.take();
  const reminder = calls.filter((c) => c.method === "sendMessage");
  assert.equal(reminder.length, 1);
  assert.match(reminder[0]!.params.text, /Нагадування #1/);
  assert.ok(
    calls.some((c) => c.method === "editMessageReplyMarkup" && c.params.message_id === 100),
    "button removed from the previous message",
  );

  // press "I saw it" on the latest message
  await press("ack:1", 101);
  const ackCalls = tg.take();
  const edit = ackCalls.find((c) => c.method === "editMessageText")!;
  assert.match(edit.params.text, /Побачено о 11:06/);
  assert.deepEqual(edit.params.reply_markup.inline_keyboard, []);
  assert.ok(ackCalls.some((c) => c.method === "answerCallbackQuery"));

  // no more reminders while it's acknowledged
  for (let i = 0; i < 12; i++) {
    clock.advance(MIN);
    await tick();
  }
  assert.deepEqual(tg.take("sendMessage"), []);

  // a new HMS code shows up: notify again even though acknowledged
  printer({
    gcode_state: "PAUSE", mc_percent: 10, subtask_name: "benchy",
    hms: [{ attr: 0x07002000, code: 0x00020001 }, { attr: 0x05000200, code: 0x00020003 }],
  });
  clock.advance(MIN);
  await tick();
  sent = tg.take("sendMessage");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.params.text, /Нові деталі/);
  assert.match(sent[0]!.params.text, /0500_0200_0002_0003/);

  // user resumes: resolved after two clean ticks
  printer({ gcode_state: "RUNNING", mc_percent: 11, layer_num: 4, subtask_name: "benchy", hms: [] });
  clock.advance(MIN);
  await tick();
  assert.deepEqual(tg.take("sendMessage"), []);
  clock.advance(MIN);
  await tick();
  sent = tg.take("sendMessage");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.params.text, /вирішено — Друк на паузі/);

  // pressing an old button now just says it's resolved
  await press("ack:1", 100);
  const late = tg.take();
  assert.equal(late.find((c) => c.method === "answerCallbackQuery")!.params.text, "Це вже вирішено ✅");
});

test("stuck print, finish event, and pushall only every 5 minutes", async () => {
  const { tg, clock, tick } = setup();
  broker.pushalls = [];
  printer({ gcode_state: "RUNNING", mc_percent: 50, layer_num: 20, subtask_name: "vase" });
  await tick();
  for (let i = 0; i < 30; i++) {
    clock.advance(MIN);
    await tick();
  }
  const sent = tg.take("sendMessage");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.params.text, /Схоже, друк завис/);
  assert.ok(broker.pushalls.length >= 6 && broker.pushalls.length <= 8, `pushalls: ${broker.pushalls.length}`);

  printer({ gcode_state: "FINISH", mc_percent: 100, layer_num: 200, subtask_name: "vase" });
  clock.advance(MIN);
  await tick();
  const texts = tg.take("sendMessage").map((c) => c.params.text);
  assert.ok(texts.some((t) => /завершив друк: <b>vase/.test(t)), texts.join("\n"));
  clock.advance(MIN);
  await tick();
  assert.ok(tg.take("sendMessage").some((c) => /вирішено — Схоже, друк завис/.test(c.params.text)));
});

test("expired token -> system alert; printer alerts are frozen while MQTT is down", async () => {
  const { tg, env, clock, tick } = setup();
  printer({ gcode_state: "PAUSE", mc_percent: 5 });
  await tick();
  assert.equal(tg.take("sendMessage").length, 1);

  env.BAMBU_TOKEN = "expired";
  for (let i = 0; i < 3; i++) {
    clock.advance(MIN);
    await tick();
  }
  const texts = tg.take("sendMessage").map((c) => c.params.text);
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /Bambu Cloud не приймає токен/);
  assert.ok(!texts.some((t) => /вирішено/.test(t)), "pause alert is not resolved without data");

  env.BAMBU_TOKEN = "good-token";
  clock.advance(MIN);
  await tick();
  clock.advance(MIN);
  await tick();
  const after = tg.take("sendMessage").map((c) => c.params.text);
  assert.ok(after.some((t) => /вирішено — Bambu Cloud не приймає токен/.test(t)), after.join("\n"));
});

test("printer goes offline mid-print", async () => {
  const { tg, clock, tick } = setup();
  printer({ gcode_state: "RUNNING", mc_percent: 5 });
  await tick();
  broker.printers.get("SN1")!.online = false;
  for (let i = 0; i < 10; i++) {
    clock.advance(MIN);
    await tick();
  }
  const sent = tg.take("sendMessage");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.params.text, /зник зі зв'язку/);
});

test("telegram outage: alert is retried on the next tick", async () => {
  const { tg, clock, tick } = setup();
  printer({ gcode_state: "RUNNING", mc_percent: 5 });
  await tick();
  tg.fail = true;
  printer({ gcode_state: "FAILED", print_error: 0x07008011 });
  clock.advance(MIN);
  await tick();
  tg.take();
  tg.fail = false;
  clock.advance(MIN);
  await tick();
  const sent = tg.take("sendMessage");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.params.text, /Друк зупинився з помилкою/);
  assert.doesNotMatch(sent[0]!.params.text, /Нагадування/);
});

test("/status and chat filtering", async () => {
  const { tg, env, tick } = setup();
  printer({ gcode_state: "RUNNING", mc_percent: 33, layer_num: 5, total_layer_num: 50, mc_remaining_time: 95, subtask_name: "cube", nozzle_temper: 219.6, bed_temper: 65 });
  await tick();
  tg.take();
  const deps = { fetch: tg.fetch, now: () => Date.now() };
  await handleTelegramUpdate({ update_id: 2, message: { message_id: 1, chat: { id: 42 }, text: "/status" } }, env, deps);
  const text = tg.take("sendMessage")[0]!.params.text as string;
  assert.match(text, /Мій A1<\/b> — друкує/);
  assert.match(text, /33% · шар 5\/50 · лишилось 1 год 35 хв/);
  await handleTelegramUpdate({ update_id: 3, message: { message_id: 1, chat: { id: 7 }, text: "/status" } }, env, deps);
  assert.deepEqual(tg.take("sendMessage"), [], "strangers get nothing");
  await handleTelegramUpdate(
    { update_id: 4, callback_query: { id: "x", data: "ack:1", message: { message_id: 1, chat: { id: 7 } } } },
    env,
    deps,
  );
  assert.equal(tg.take()[0]!.params.text, "Немає доступу");
});

test("/id answers even before TELEGRAM_CHAT_ID is configured", async () => {
  const { tg, env } = setup();
  env.TELEGRAM_CHAT_ID = "";
  await handleTelegramUpdate({ update_id: 5, message: { message_id: 1, chat: { id: -100500 }, text: "/id@my_bot" } }, env, {
    fetch: tg.fetch,
    now: () => Date.now(),
  });
  const sent = tg.take("sendMessage");
  assert.equal(sent[0]!.params.chat_id, "-100500");
  assert.match(sent[0]!.params.text, /-100500/);
});
