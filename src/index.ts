import { connect } from "cloudflare:sockets";
import type { Env } from "./config";
import type { SocketFactory } from "./mqtt";
import { runTick } from "./run";
import { handleTelegramUpdate, type TgUpdate } from "./webhook";

const socketFactory: SocketFactory = (hostname, port) =>
  connect({ hostname, port }, { secureTransport: "on", allowHalfOpen: false });

/** Constant-time string comparison for the webhook secret. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const summary = await runTick(env, {
      socketFactory,
      fetch: (input, init) => fetch(input, init),
      now: Date.now,
    });
    console.log(JSON.stringify(summary));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/telegram" && request.method === "POST") {
      const expected = env.TELEGRAM_WEBHOOK_SECRET;
      const got = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!expected) return new Response("TELEGRAM_WEBHOOK_SECRET is not set", { status: 503 });
      if (!safeEqual(got, expected)) return new Response("forbidden", { status: 403 });

      let update: TgUpdate;
      try {
        update = (await request.json()) as TgUpdate;
      } catch {
        return new Response("bad json", { status: 400 });
      }
      try {
        await handleTelegramUpdate(update, env, {
          fetch: (input, init) => fetch(input, init),
          now: Date.now,
        });
      } catch (e) {
        // Answer 200 anyway: otherwise Telegram keeps re-delivering the same update.
        console.error("telegram update failed", e);
      }
      return new Response("ok");
    }

    if (url.pathname === "/" && request.method === "GET") {
      return new Response("bambu-lab-monitor is running\n");
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
