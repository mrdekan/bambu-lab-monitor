/**
 * Minimal MQTT 3.1.1 client that runs on top of any pair of Web Streams
 * (Cloudflare Workers `connect()` sockets, or Node sockets in tests).
 *
 * Only what the monitor needs: CONNECT, SUBSCRIBE (QoS 0), PUBLISH (QoS 0),
 * receiving PUBLISH (QoS 0/1), DISCONNECT. No reconnects, no persistence:
 * the Worker opens a short-lived connection on every cron tick.
 */

export interface DuplexSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void> | void;
}

export type SocketFactory = (host: string, port: number) => DuplexSocket;

export type MqttErrorKind = "auth" | "refused" | "protocol" | "network" | "timeout";

export class MqttError extends Error {
  constructor(
    message: string,
    readonly kind: MqttErrorKind,
    readonly returnCode?: number,
  ) {
    super(message);
    this.name = "MqttError";
  }
}

export interface MqttMessage {
  topic: string;
  payload: Uint8Array;
}

export interface ConnectOptions {
  clientId: string;
  username?: string;
  password?: string;
  keepAliveSec?: number;
  timeoutMs?: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

const CONNACK_REASONS: Record<number, string> = {
  1: "unacceptable protocol version",
  2: "client identifier rejected",
  3: "server unavailable",
  4: "bad username or password",
  5: "not authorized",
};

// ---------- encoding helpers ----------

function encodeLength(len: number): number[] {
  const out: number[] = [];
  do {
    let byte = len % 128;
    len = Math.floor(len / 128);
    if (len > 0) byte |= 0x80;
    out.push(byte);
  } while (len > 0);
  return out;
}

function str(s: string): Uint8Array {
  const b = enc.encode(s);
  const out = new Uint8Array(b.length + 2);
  out[0] = b.length >> 8;
  out[1] = b.length & 0xff;
  out.set(b, 2);
  return out;
}

function packet(header: number, ...parts: Uint8Array[]): Uint8Array {
  const bodyLen = parts.reduce((n, p) => n + p.length, 0);
  const len = encodeLength(bodyLen);
  const out = new Uint8Array(1 + len.length + bodyLen);
  out[0] = header;
  out.set(len, 1);
  let off = 1 + len.length;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u16(n: number): Uint8Array {
  return new Uint8Array([n >> 8, n & 0xff]);
}

export function encodeConnect(o: ConnectOptions): Uint8Array {
  let flags = 0x02; // clean session
  const payload = [str(o.clientId)];
  if (o.username !== undefined) {
    flags |= 0x80;
    payload.push(str(o.username));
  }
  if (o.password !== undefined) {
    flags |= 0x40;
    payload.push(str(o.password));
  }
  const varHeader = new Uint8Array([0, 4, 0x4d, 0x51, 0x54, 0x54, 4, flags, 0, 0]);
  const ka = o.keepAliveSec ?? 60;
  varHeader[8] = ka >> 8;
  varHeader[9] = ka & 0xff;
  return packet(0x10, varHeader, ...payload);
}

export function encodeSubscribe(packetId: number, topics: string[]): Uint8Array {
  const parts: Uint8Array[] = [u16(packetId)];
  for (const t of topics) parts.push(str(t), new Uint8Array([0]));
  return packet(0x82, ...parts);
}

export function encodePublish(topic: string, payload: Uint8Array): Uint8Array {
  return packet(0x30, str(topic), payload);
}

// ---------- client ----------

interface Waiter {
  match: (type: number, body: Uint8Array) => boolean;
  resolve: (body: Uint8Array) => void;
  reject: (err: Error) => void;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new MqttError(`${what}: timeout after ${ms} ms`, "timeout")), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export class MqttClient {
  onMessage: (msg: MqttMessage) => void = () => {};

  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);
  private waiters: Waiter[] = [];
  private nextId = 1;
  private closedErr: Error | null = null;
  private readLoop: Promise<void>;

  private constructor(private socket: DuplexSocket) {
    this.writer = socket.writable.getWriter();
    this.readLoop = this.read();
  }

  static async connect(socket: DuplexSocket, opts: ConnectOptions): Promise<MqttClient> {
    const c = new MqttClient(socket);
    const timeout = opts.timeoutMs ?? 10_000;
    try {
      const ack = c.waitFor((type) => type === 2);
      await c.write(encodeConnect(opts));
      const body = await withTimeout(ack, timeout, "CONNACK");
      const rc = body[1] ?? 255;
      if (rc !== 0) {
        const kind: MqttErrorKind = rc === 4 || rc === 5 ? "auth" : "refused";
        throw new MqttError(`connection refused: ${CONNACK_REASONS[rc] ?? `code ${rc}`}`, kind, rc);
      }
      return c;
    } catch (e) {
      await c.close().catch(() => {});
      throw e;
    }
  }

  /** Subscribes with QoS 0. Returns the SUBACK return code for each topic (0x80 = refused). */
  async subscribe(topics: string[], timeoutMs = 10_000): Promise<number[]> {
    const id = this.nextId++;
    const ack = this.waitFor((type, body) => type === 9 && ((body[0]! << 8) | body[1]!) === id);
    await this.write(encodeSubscribe(id, topics));
    const body = await withTimeout(ack, timeoutMs, "SUBACK");
    return Array.from(body.subarray(2));
  }

  async publish(topic: string, payload: string | Uint8Array): Promise<void> {
    await this.write(encodePublish(topic, typeof payload === "string" ? enc.encode(payload) : payload));
  }

  get isClosed(): boolean {
    return this.closedErr !== null;
  }

  async close(): Promise<void> {
    if (!this.closedErr) {
      try {
        await this.write(new Uint8Array([0xe0, 0]));
      } catch {
        /* ignore */
      }
    }
    this.fail(new MqttError("connection closed", "network"));
    try {
      await this.writer.close();
    } catch {
      /* ignore */
    }
    try {
      await this.socket.close();
    } catch {
      /* ignore */
    }
    await this.readLoop.catch(() => {});
  }

  // ----- internals -----

  private async write(data: Uint8Array): Promise<void> {
    if (this.closedErr) throw this.closedErr;
    await this.writer.write(data);
  }

  private waitFor(match: Waiter["match"]): Promise<Uint8Array> {
    if (this.closedErr) return Promise.reject(this.closedErr);
    return new Promise((resolve, reject) => this.waiters.push({ match, resolve, reject }));
  }

  private fail(err: Error) {
    if (this.closedErr) return;
    this.closedErr = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  private async read(): Promise<void> {
    const reader = this.socket.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) this.feed(value);
        if (this.closedErr) break;
      }
      this.fail(new MqttError("connection closed by broker", "network"));
    } catch (e) {
      this.fail(e instanceof MqttError ? e : new MqttError(`socket error: ${(e as Error)?.message ?? e}`, "network"));
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
  }

  private feed(chunk: Uint8Array) {
    if (this.buf.length === 0) {
      this.buf = chunk;
    } else {
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
    }
    for (;;) {
      if (this.buf.length < 2) return;
      let len = 0;
      let mul = 1;
      let i = 1;
      for (;;) {
        if (i >= this.buf.length) return; // need more bytes for the length
        const b = this.buf[i]!;
        len += (b & 0x7f) * mul;
        mul *= 128;
        i++;
        if ((b & 0x80) === 0) break;
        if (i > 4) {
          this.fail(new MqttError("malformed remaining length", "protocol"));
          return;
        }
      }
      if (this.buf.length < i + len) return;
      const header = this.buf[0]!;
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.subarray(i + len);
      this.handle(header, body);
    }
  }

  private handle(header: number, body: Uint8Array) {
    const type = header >> 4;
    if (type === 3) {
      const qos = (header >> 1) & 3;
      const tlen = (body[0]! << 8) | body[1]!;
      const topic = dec.decode(body.subarray(2, 2 + tlen));
      let off = 2 + tlen;
      if (qos > 0) {
        const id = (body[off]! << 8) | body[off + 1]!;
        off += 2;
        // PUBACK (QoS 1) / PUBREC (QoS 2) so the broker doesn't resend.
        this.write(new Uint8Array([qos === 1 ? 0x40 : 0x50, 2, id >> 8, id & 0xff])).catch(() => {});
      }
      // Copy: the underlying buffer may be reused.
      const payload = body.slice(off);
      try {
        this.onMessage({ topic, payload });
      } catch (e) {
        console.error("onMessage handler failed", e);
      }
      return;
    }
    const idx = this.waiters.findIndex((w) => w.match(type, body));
    if (idx >= 0) {
      const [w] = this.waiters.splice(idx, 1);
      w!.resolve(body.slice());
    }
    // PINGRESP and anything else is ignored.
  }
}
