/**
 * Talking to Bambu Cloud MQTT: one short session per tick.
 *
 * Bambu Cloud broker:  us.mqtt.bambulab.com:8883 (TLS), cn.mqtt.bambulab.com for China.
 * Login:               username `u_<userId>`, password = Bambu account access token.
 * Printer reports:     device/<serial>/report
 * Commands:            device/<serial>/request  ({"pushing":{"command":"pushall"}} asks for a full status)
 *
 * P1/A1 printers only send the fields that changed ("deltas"), so we keep a merged
 * copy of the status in storage and ask for a full `pushall` only every few minutes
 * (frequent pushall requests are known to make P1/A1 printers laggy).
 */

import { MqttClient, MqttError, type SocketFactory } from "./mqtt";

export const BAMBU_MQTT_HOSTS = {
  global: "us.mqtt.bambulab.com",
  china: "cn.mqtt.bambulab.com",
} as const;

export type Region = keyof typeof BAMBU_MQTT_HOSTS;

/** The subset of the printer's `print` report we keep between ticks. */
export interface PrintState {
  gcode_state?: string; // IDLE | PREPARE | SLICING | RUNNING | PAUSE | FINISH | FAILED
  print_error?: number;
  hms?: Array<{ attr: number; code: number }>;
  mc_percent?: number;
  mc_remaining_time?: number; // minutes
  layer_num?: number;
  total_layer_num?: number;
  subtask_name?: string;
  gcode_file?: string;
  stg_cur?: number;
  mc_print_stage?: string | number;
  print_type?: string;
  nozzle_temper?: number;
  nozzle_target_temper?: number;
  bed_temper?: number;
  bed_target_temper?: number;
  task_id?: string | number;
  subtask_id?: string | number;
  gcode_start_time?: string | number;
}

const KEPT_FIELDS: Array<keyof PrintState> = [
  "gcode_state",
  "print_error",
  "hms",
  "mc_percent",
  "mc_remaining_time",
  "layer_num",
  "total_layer_num",
  "subtask_name",
  "gcode_file",
  "stg_cur",
  "mc_print_stage",
  "print_type",
  "nozzle_temper",
  "nozzle_target_temper",
  "bed_temper",
  "bed_target_temper",
  "task_id",
  "subtask_id",
  "gcode_start_time",
];

/** Merges a (possibly partial) `print` report into the stored state. Mutates and returns `into`. */
export function mergePrint(into: PrintState, report: Record<string, unknown>): PrintState {
  const target = into as Record<string, unknown>;
  for (const k of KEPT_FIELDS) {
    if (k in report && report[k] !== undefined && report[k] !== null) target[k] = report[k];
  }
  return into;
}

export interface PrinterReport {
  messages: number;
  /** A report containing `gcode_state` arrived after we asked for pushall. */
  gotFull: boolean;
  /** Merged partial `print` objects received in this session. */
  print: Record<string, unknown>;
}

export interface CollectOptions {
  host: string;
  port: number;
  username: string; // u_<userId>
  token: string;
  serials: string[];
  /** Serials that should get a `pushall` request in this session. */
  pushallFor: string[];
  /** Hard cap on how long to keep the connection open. */
  maxListenMs: number;
  /** Listen at least this long to catch deltas from printers we didn't pushall. */
  minListenMs: number;
  socketFactory: SocketFactory;
  clientId?: string;
}

export type CollectResult =
  | { ok: true; reports: Map<string, PrinterReport>; deniedSerials: string[] }
  | { ok: false; error: string; authError: boolean };

const dec = new TextDecoder();

export const PUSHALL_PAYLOAD = JSON.stringify({
  pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 },
});

function randomClientId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return "bblmon_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function collectReports(o: CollectOptions): Promise<CollectResult> {
  const reports = new Map<string, PrinterReport>();
  for (const sn of o.serials) reports.set(sn, { messages: 0, gotFull: false, print: {} });

  let client: MqttClient | undefined;
  try {
    const socket = o.socketFactory(o.host, o.port);
    client = await MqttClient.connect(socket, {
      clientId: o.clientId ?? randomClientId(),
      username: o.username,
      password: o.token,
      keepAliveSec: 60,
      timeoutMs: 10_000,
    });

    const pushallSet = new Set(o.pushallFor);
    let wake: () => void = () => {};

    client.onMessage = ({ topic, payload }) => {
      const m = /^device\/([^/]+)\/report$/.exec(topic);
      const rep = m ? reports.get(m[1]!) : undefined;
      if (!rep) return;
      let msg: unknown;
      try {
        msg = JSON.parse(dec.decode(payload));
      } catch {
        return;
      }
      const print = (msg as { print?: Record<string, unknown> })?.print;
      rep.messages++;
      if (print && typeof print === "object") {
        Object.assign(rep.print, print);
        if ("gcode_state" in print && pushallSet.has(m![1]!)) rep.gotFull = true;
      }
      wake();
    };

    const topics = o.serials.map((sn) => `device/${sn}/report`);
    const codes = await client.subscribe(topics);
    const deniedSerials = o.serials.filter((_, i) => codes[i] === 0x80);

    for (const sn of o.pushallFor) {
      if (deniedSerials.includes(sn)) continue;
      await client.publish(`device/${sn}/request`, PUSHALL_PAYLOAD);
    }

    const started = Date.now();
    const live = o.serials.filter((sn) => !deniedSerials.includes(sn));
    const done = () => {
      const elapsed = Date.now() - started;
      const fullOk = live.filter((sn) => pushallSet.has(sn)).every((sn) => reports.get(sn)!.gotFull);
      const anyOk = live.every((sn) => reports.get(sn)!.messages > 0);
      return fullOk && (anyOk || elapsed >= o.minListenMs);
    };

    while (!done() && !client.isClosed) {
      const left = o.maxListenMs - (Date.now() - started);
      if (left <= 0) break;
      const untilMin = o.minListenMs - (Date.now() - started);
      const waitMs = untilMin > 0 ? Math.min(left, untilMin) : left;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      wake = () => {};
    }

    return { ok: true, reports, deniedSerials };
  } catch (e) {
    const err = e as Error;
    return {
      ok: false,
      error: err?.message ?? String(e),
      authError: e instanceof MqttError && e.kind === "auth",
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

/** Formats a Bambu HMS entry as the familiar `XXXX_XXXX_XXXX_XXXX` code. */
export function formatHms(h: { attr: number; code: number }): string {
  const hex4 = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(4, "0");
  return `${hex4(h.attr >>> 16)}_${hex4(h.attr & 0xffff)}_${hex4(h.code >>> 16)}_${hex4(h.code & 0xffff)}`;
}

/** 1 = fatal, 2 = serious, 3 = common, 4 = info. */
export function hmsSeverity(h: { code: number }): number {
  return h.code >>> 16;
}

/** Formats `print_error` as `XXXX_XXXX` (the code shown in Bambu Handy / on the screen). */
export function formatPrintError(code: number): string {
  const hex = (code >>> 0).toString(16).toUpperCase().padStart(8, "0");
  return `${hex.slice(0, 4)}_${hex.slice(4)}`;
}

/** `print_error` the printer reports when the user cancels a print (0300_400C). */
export const PRINT_CANCELLED_ERROR = 0x0300400c;
