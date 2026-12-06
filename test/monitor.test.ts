import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig, parsePrinters, userIdFromToken, type Settings } from "../src/config.ts";
import { detectEvents, evaluatePrinter, planAlerts, trackProgress, type AlertRow, type PrinterRecord } from "../src/monitor.ts";

const MIN = 60_000;
const s: Settings = {
  timezone: "Europe/Kyiv",
  remindMs: 5 * MIN,
  stuckMs: 30 * MIN,
  offlineMs: 10 * MIN,
  neverSeenMs: 60 * MIN,
  mqttDownAfterFailures: 5,
  resolveAfterTicks: 2,
  notifyPrintEvents: true,
};
const P = { sn: "SN1", name: "A1" };

function rec(print: PrinterRecord["print"], extra: Partial<PrinterRecord> = {}): PrinterRecord {
  return { sn: "SN1", print, lastSeen: 0, lastFullSync: 0, progressSig: null, progressChangedAt: 0, createdAt: 0, ...extra };
}

test("printing normally: no conditions", () => {
  const r = rec({ gcode_state: "RUNNING", mc_percent: 10 });
  trackProgress(r, 0);
  assert.deepEqual(evaluatePrinter(P, r, MIN, s), []);
});

test("pause with HMS -> one problem alert listing both", () => {
  const r = rec({ gcode_state: "PAUSE", hms: [{ attr: 0x07002000, code: 0x00020001 }, { attr: 1, code: 0x00040001 }] });
  const c = evaluatePrinter(P, r, MIN, s);
  assert.equal(c.length, 1);
  assert.equal(c[0]!.key, "SN1:problem");
  assert.equal(c[0]!.title, "Друк на паузі");
  assert.match(c[0]!.body, /0700_2000_0002_0001/);
  assert.doesNotMatch(c[0]!.body, /0004_0001/, "info-level HMS is skipped");
  assert.equal(c[0]!.sig, "H0700_2000_0002_0001,PAUSE");
});

test("cancelled print is not a problem, but is an event", () => {
  const r = rec({ gcode_state: "FAILED", print_error: 0x0300400c });
  assert.deepEqual(evaluatePrinter(P, r, MIN, s), []);
  assert.equal(detectEvents(P, "RUNNING", r.print)[0]!.kind, "cancelled");
});

test("failed print is a problem", () => {
  const r = rec({ gcode_state: "FAILED", print_error: 0x07008011 });
  const c = evaluatePrinter(P, r, MIN, s);
  assert.equal(c[0]!.title, "Друк зупинився з помилкою");
  assert.match(c[0]!.body, /0700_8011/);
});

test("stuck after 30 minutes without progress, not before", () => {
  const r = rec({ gcode_state: "RUNNING", mc_percent: 50, layer_num: 10 });
  trackProgress(r, 0);
  r.lastSeen = 29 * MIN;
  assert.deepEqual(evaluatePrinter(P, r, 29 * MIN, s), []);
  r.lastSeen = 31 * MIN;
  assert.equal(evaluatePrinter(P, r, 31 * MIN, s)[0]!.kind, "stuck");
  r.print.layer_num = 11;
  trackProgress(r, 31 * MIN);
  assert.deepEqual(evaluatePrinter(P, r, 32 * MIN, s), []);
});

test("offline during print -> offline alert, no stuck alert", () => {
  const r = rec({ gcode_state: "RUNNING", mc_percent: 50 });
  trackProgress(r, 0);
  const c = evaluatePrinter(P, r, 45 * MIN, s);
  assert.deepEqual(c.map((x) => x.kind), ["offline"]);
});

test("offline while idle is fine", () => {
  assert.deepEqual(evaluatePrinter(P, rec({ gcode_state: "FINISH" }), 300 * MIN, s), []);
});

test("never seen -> alert after an hour", () => {
  const r = rec({}, { lastSeen: null });
  assert.deepEqual(evaluatePrinter(P, r, 59 * MIN, s), []);
  assert.equal(evaluatePrinter(P, r, 61 * MIN, s)[0]!.sig, "never");
});

test("events: start and finish", () => {
  assert.equal(detectEvents(P, "IDLE", { gcode_state: "PREPARE" })[0]!.kind, "started");
  assert.equal(detectEvents(P, "FINISH", { gcode_state: "RUNNING" })[0]!.kind, "started");
  assert.equal(detectEvents(P, "PAUSE", { gcode_state: "RUNNING" }).length, 0, "resume is not a new start");
  assert.equal(detectEvents(P, "RUNNING", { gcode_state: "FINISH" })[0]!.kind, "finished");
  assert.equal(detectEvents(P, undefined, { gcode_state: "FINISH" }).length, 0);
});

function alert(extra: Partial<AlertRow>): AlertRow {
  return {
    id: 1, key: "SN1:problem", sn: "SN1", kind: "problem", sig: "PAUSE", title: "t", body: "b",
    createdAt: 0, lastNotifiedAt: 0, notifyCount: 1, ackedAt: null, messageId: 5, missingCount: 0, ...extra,
  };
}
const cond = { key: "SN1:problem", sn: "SN1", kind: "problem" as const, sig: "PAUSE", title: "t", body: "b" };

test("plan: create / remind / quiet when acked / renotify on new facts / resolve after 2 misses", () => {
  assert.deepEqual(planAlerts([], [cond], 0, s).map((a) => a.type), ["create"]);
  assert.deepEqual(planAlerts([alert({})], [cond], 4 * MIN, s), []);
  assert.deepEqual(planAlerts([alert({})], [cond], 5 * MIN, s).map((a) => a.type), ["remind"]);
  assert.deepEqual(planAlerts([alert({ ackedAt: 1 })], [cond], 60 * MIN, s), []);
  assert.deepEqual(
    planAlerts([alert({ ackedAt: 1 })], [{ ...cond, sig: "HXXXX,PAUSE" }], 60 * MIN, s).map((a) => a.type),
    ["renotify"],
  );
  assert.deepEqual(
    planAlerts([alert({ ackedAt: 1, sig: "HXXXX,PAUSE" })], [{ ...cond, sig: "PAUSE" }], 60 * MIN, s).map((a) => a.type),
    ["update"],
    "fewer facts is not an escalation",
  );
  assert.deepEqual(planAlerts([alert({})], [], 1, s).map((a) => a.type), ["missing"]);
  assert.deepEqual(planAlerts([alert({ missingCount: 1 })], [], 1, s).map((a) => a.type), ["resolve"]);
  assert.deepEqual(planAlerts([alert({})], [], 1, s, () => true), [], "frozen alerts are kept");
});

test("config parsing", () => {
  assert.deepEqual(parsePrinters("AAA:Kitchen A1, BBB"), [
    { sn: "AAA", name: "Kitchen A1" },
    { sn: "BBB", name: "BBB" },
  ]);
  const jwt = ["e30", Buffer.from(JSON.stringify({ preferred_username: "u_999" })).toString("base64url"), "sig"].join(".");
  assert.equal(userIdFromToken(jwt), "u_999");
  assert.equal(userIdFromToken("AAC-opaque"), undefined);
  const cfg = loadConfig({
    DB: {} as D1Database,
    BAMBU_TOKEN: "t",
    BAMBU_USER_ID: "123",
    PRINTERS: "SN1:A1",
    TELEGRAM_BOT_TOKEN: "x",
    TELEGRAM_CHAT_ID: "42",
  });
  assert.equal(cfg.username, "u_123");
  assert.equal(cfg.host, "us.mqtt.bambulab.com");
  assert.equal(cfg.settings.remindMs, 5 * MIN);
});
