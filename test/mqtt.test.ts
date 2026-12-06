import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { collectReports, formatHms, formatPrintError, hmsSeverity } from "../src/bambu.ts";
import { MqttClient, MqttError } from "../src/mqtt.ts";
import { FakeBroker } from "./helpers/broker.ts";

const broker = new FakeBroker();
before(() => broker.start());
after(() => broker.stop());

test("connects, subscribes, receives a large pushall split into tiny chunks", async () => {
  const big = "x".repeat(150_000);
  broker.printers.set("SN1", { online: true, chatty: false, print: { gcode_state: "RUNNING", mc_percent: 42, blob: big } });
  broker.chunkSize = 777;
  try {
    const res = await collectReports({
      host: "h",
      port: 1,
      username: "u_123",
      token: "good-token",
      serials: ["SN1"],
      pushallFor: ["SN1"],
      maxListenMs: 3000,
      minListenMs: 200,
      socketFactory: broker.socketFactory,
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    const rep = res.reports.get("SN1")!;
    assert.equal(rep.gotFull, true);
    assert.equal(rep.print.mc_percent, 42);
    assert.equal((rep.print.blob as string).length, big.length);
  } finally {
    broker.chunkSize = 0;
  }
});

test("bad token is reported as an auth error", async () => {
  const res = await collectReports({
    host: "h",
    port: 1,
    username: "u_123",
    token: "expired",
    serials: ["SN1"],
    pushallFor: ["SN1"],
    maxListenMs: 1000,
    minListenMs: 100,
    socketFactory: broker.socketFactory,
  });
  assert.equal(res.ok, false);
  assert.equal(!res.ok && res.authError, true);
});

test("unknown serial is reported as denied, others still work", async () => {
  broker.printers.set("SN1", { online: true, chatty: false, print: { gcode_state: "IDLE" } });
  const res = await collectReports({
    host: "h",
    port: 1,
    username: "u_123",
    token: "good-token",
    serials: ["SN1", "NOPE"],
    pushallFor: ["SN1", "NOPE"],
    maxListenMs: 2000,
    minListenMs: 100,
    socketFactory: broker.socketFactory,
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.deepEqual(res.deniedSerials, ["NOPE"]);
  assert.equal(res.reports.get("SN1")!.gotFull, true);
});

test("offline printer: session ends at maxListenMs without data", async () => {
  broker.printers.set("SN1", { online: false, chatty: false, print: {} });
  const t = Date.now();
  const res = await collectReports({
    host: "h",
    port: 1,
    username: "u_123",
    token: "good-token",
    serials: ["SN1"],
    pushallFor: ["SN1"],
    maxListenMs: 600,
    minListenMs: 100,
    socketFactory: broker.socketFactory,
  });
  assert.equal(res.ok, true);
  assert.equal(res.ok && res.reports.get("SN1")!.messages, 0);
  assert.ok(Date.now() - t >= 550);
});

test("connection refused by socket error surfaces as network error", async () => {
  await assert.rejects(
    MqttClient.connect(
      {
        readable: new ReadableStream({ start: (c) => c.error(new Error("boom")) }),
        writable: new WritableStream(),
        close: () => {},
      },
      { clientId: "x", timeoutMs: 500 },
    ),
    (e: unknown) => e instanceof MqttError && e.kind === "network",
  );
});

test("code formatting", () => {
  assert.equal(formatPrintError(0x0300400c), "0300_400C");
  const h = { attr: 0x07002000, code: 0x00020001 };
  assert.equal(formatHms(h), "0700_2000_0002_0001");
  assert.equal(hmsSeverity(h), 2);
});
