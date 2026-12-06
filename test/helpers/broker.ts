// Tiny fake of the Bambu Cloud MQTT broker (plain TCP) for tests.
import net from "node:net";
import { Duplex } from "node:stream";
import type { DuplexSocket, SocketFactory } from "../../src/mqtt.ts";

export interface FakePrinter {
  online: boolean;
  /** Full `print` object returned for pushall. */
  print: Record<string, unknown>;
  /** Send current state as a delta right after subscribe (like a printing A1 that chats constantly). */
  chatty: boolean;
}

export class FakeBroker {
  server: net.Server;
  port = 0;
  username = "u_123";
  password = "good-token";
  printers = new Map<string, FakePrinter>();
  pushalls: string[] = [];
  connections = 0;
  /** Split outgoing packets into small chunks to exercise reassembly. */
  chunkSize = 0;

  constructor() {
    this.server = net.createServer((sock) => this.onConn(sock));
  }

  async start() {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  async stop() {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  socketFactory: SocketFactory = (_host, _port) => {
    const sock = net.connect(this.port, "127.0.0.1");
    const web = Duplex.toWeb(sock) as unknown as {
      readable: ReadableStream<Uint8Array>;
      writable: WritableStream<Uint8Array>;
    };
    const ds: DuplexSocket = {
      readable: web.readable,
      writable: web.writable,
      close: () => {
        sock.destroy();
      },
    };
    return ds;
  };

  private send(sock: net.Socket, data: Buffer) {
    if (!this.chunkSize) return sock.write(data);
    for (let i = 0; i < data.length; i += this.chunkSize) sock.write(data.subarray(i, i + this.chunkSize));
  }

  private publish(sock: net.Socket, topic: string, obj: unknown) {
    const t = Buffer.from(topic);
    const payload = Buffer.from(JSON.stringify(obj));
    const body = Buffer.concat([Buffer.from([t.length >> 8, t.length & 0xff]), t, payload]);
    this.send(sock, Buffer.concat([Buffer.from([0x30]), encLen(body.length), body]));
  }

  private onConn(sock: net.Socket) {
    this.connections++;
    let buf = Buffer.alloc(0);
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        let len = 0,
          mul = 1,
          i = 1;
        for (;;) {
          if (i >= buf.length) return;
          const b = buf[i]!;
          len += (b & 0x7f) * mul;
          mul *= 128;
          i++;
          if (!(b & 0x80)) break;
        }
        if (buf.length < i + len) return;
        const type = buf[0]! >> 4;
        const body = buf.subarray(i, i + len);
        buf = buf.subarray(i + len);
        this.handle(sock, type, body);
      }
    });
  }

  private handle(sock: net.Socket, type: number, body: Buffer) {
    if (type === 1) {
      // CONNECT: skip var header (10 bytes), read client id, username, password
      let off = 10;
      const rd = () => {
        const l = body.readUInt16BE(off);
        const s = body.subarray(off + 2, off + 2 + l).toString();
        off += 2 + l;
        return s;
      };
      rd();
      const user = rd();
      const pass = rd();
      const rc = user === this.username && pass === this.password ? 0 : 5;
      this.send(sock, Buffer.from([0x20, 2, 0, rc]));
      if (rc) sock.end();
      return;
    }
    if (type === 8) {
      const id = body.readUInt16BE(0);
      let off = 2;
      const codes: number[] = [];
      const subscribed: string[] = [];
      while (off < body.length) {
        const l = body.readUInt16BE(off);
        const topic = body.subarray(off + 2, off + 2 + l).toString();
        off += 3 + l;
        const sn = /^device\/(.+)\/report$/.exec(topic)?.[1];
        const ok = sn !== undefined && this.printers.has(sn);
        codes.push(ok ? 0 : 0x80);
        if (ok) subscribed.push(sn!);
      }
      this.send(sock, Buffer.from([0x90, 2 + codes.length, id >> 8, id & 0xff, ...codes]));
      for (const sn of subscribed) {
        const p = this.printers.get(sn)!;
        if (p.online && p.chatty) {
          setTimeout(() => this.publish(sock, `device/${sn}/report`, { print: { ...p.print, command: "push_status" } }), 20);
        }
      }
      return;
    }
    if (type === 3) {
      const l = body.readUInt16BE(0);
      const topic = body.subarray(2, 2 + l).toString();
      const payload = JSON.parse(body.subarray(2 + l).toString());
      const sn = /^device\/(.+)\/request$/.exec(topic)?.[1];
      if (sn && payload?.pushing?.command === "pushall") {
        this.pushalls.push(sn);
        const p = this.printers.get(sn);
        if (p?.online) {
          setTimeout(
            () => this.publish(sock, `device/${sn}/report`, { print: { ...p.print, command: "push_status", msg: 0 } }),
            30,
          );
        }
      }
      return;
    }
    if (type === 14) sock.end();
  }
}

function encLen(n: number): Buffer {
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

/** Records Telegram Bot API calls and answers like Telegram would. */
export class FakeTelegram {
  calls: Array<{ method: string; params: any }> = [];
  private nextId = 100;
  fail = false;

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const method = input.split("/").pop()!;
    const params = JSON.parse(String(init?.body ?? "{}"));
    this.calls.push({ method, params });
    if (this.fail) return new Response(JSON.stringify({ ok: false, description: "down" }), { status: 502 });
    const result = method === "sendMessage" ? { message_id: this.nextId++ } : true;
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  };

  take(method?: string) {
    const out = this.calls.filter((c) => !method || c.method === method);
    this.calls = [];
    return out;
  }
}
