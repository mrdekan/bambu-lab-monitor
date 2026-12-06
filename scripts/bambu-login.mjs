#!/usr/bin/env node
/**
 * Gets what the monitor needs from your Bambu Lab account:
 *   - access token (BAMBU_TOKEN secret, valid ~3 months)
 *   - numeric user id (BAMBU_USER_ID)
 *   - serial numbers of your printers (PRINTERS)
 *
 * Usage:
 *   npm run login                      # asks for email, password and the e-mail / 2FA code
 *   npm run login -- --region china    # for accounts on bambulab.cn
 *   npm run login -- --token <TOKEN>   # skip login, just look up uid and printers
 *
 * Runs on your computer only. Credentials go straight to Bambu Lab, nothing is stored.
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

const REGIONS = {
  global: { api: "https://api.bambulab.com", web: "https://bambulab.com" },
  china: { api: "https://api.bambulab.cn", web: "https://bambulab.cn" },
};

// Bambu's API is friendlier to requests that look like they come from a slicer.
const HEADERS = {
  "content-type": "application/json",
  "user-agent": "bambu_network_agent/01.09.05.01",
  "x-bbl-client-name": "OrcaSlicer",
  "x-bbl-client-type": "slicer",
  "x-bbl-client-version": "01.09.05.51",
  "x-bbl-language": "en-US",
  "x-bbl-os-type": "linux",
  "x-bbl-os-version": "6.0",
  "x-bbl-agent-version": "01.09.05.01",
  "x-bbl-agent-os-type": "linux",
  "x-bbl-executable-info": "{}",
};

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const rl = createInterface({ input: stdin, output: stdout });

async function ask(q) {
  return (await rl.question(q)).trim();
}

/** Reads a line without echoing it (for the password). */
async function askHidden(q) {
  if (!stdin.isTTY) return ask(q);
  rl.pause();
  stdout.write(q);
  return new Promise((resolve) => {
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (buf) => {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.off("data", onData);
          stdout.write("\n");
          rl.resume();
          resolve(value);
          return;
        }
        if (ch === "\u0003") process.exit(130); // Ctrl+C
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function post(url, body) {
  const res = await fetch(url, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { res, json };
}

async function get(url, token) {
  const res = await fetch(url, { headers: { ...HEADERS, authorization: `Bearer ${token}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  return json;
}

async function login(r) {
  const account = await ask("Email акаунта Bambu Lab: ");
  const password = await askHidden("Пароль: ");

  const { res, json } = await post(`${r.api}/v1/user-service/user/login`, { account, password, apiError: "" });
  if (json.accessToken) return json.accessToken;

  if (json.loginType === "verifyCode") {
    await post(`${r.api}/v1/user-service/user/sendemail/code`, { email: account, type: "codeLogin" });
    const code = await ask("Bambu надіслав код на пошту. Введіть його: ");
    const second = await post(`${r.api}/v1/user-service/user/login`, { account, code });
    if (second.json.accessToken) return second.json.accessToken;
    throw new Error(`Вхід за кодом не вдався: ${JSON.stringify(second.json)}`);
  }

  if (json.loginType === "tfa") {
    const tfaCode = await ask("Код двофакторної автентифікації: ");
    const tfa = await post(`${r.web}/api/sign-in/tfa`, { tfaKey: json.tfaKey, tfaCode });
    const cookie = tfa.res.headers.get("set-cookie") ?? "";
    const m = /(?:^|[;,\s])token=([^;]+)/.exec(cookie);
    const token = m?.[1] ?? tfa.json.accessToken ?? tfa.json.token;
    if (token) return token;
    throw new Error(`2FA не вдалася: ${JSON.stringify(tfa.json)}`);
  }

  throw new Error(`Вхід не вдався (HTTP ${res.status}): ${JSON.stringify(json)}`);
}

function putSecret(name, value) {
  return new Promise((resolve, reject) => {
    const p = spawn("npx", ["wrangler", "secret", "put", name], {
      stdio: ["pipe", "inherit", "inherit"],
      shell: process.platform === "win32",
    });
    p.stdin.end(value);
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`wrangler exited with ${code}`))));
  });
}

async function main() {
  const regionName = arg("region") ?? "global";
  const r = REGIONS[regionName];
  if (!r) throw new Error(`--region must be "global" or "china"`);

  const token = arg("token") ?? (await login(r));

  const pref = await get(`${r.api}/v1/design-user-service/my/preference`, token);
  const uid = pref.uid ?? pref.uidStr;
  const bind = await get(`${r.api}/v1/iot-service/api/user/bind`, token);
  const devices = bind.devices ?? [];

  console.log("\n✅ Готово.\n");
  console.log(`BAMBU_USER_ID = "${uid}"`);
  if (devices.length) {
    console.log("\nПринтери в акаунті:");
    for (const d of devices) {
      console.log(`  ${d.dev_id}  ${d.name ?? ""}  (${d.dev_product_name ?? d.dev_model_name ?? "?"}, ${d.online ? "online" : "offline"})`);
    }
    const printers = devices.map((d) => `${d.dev_id}:${(d.name ?? d.dev_id).replace(/[,;:]/g, " ")}`).join(",");
    console.log(`\nPRINTERS = "${printers}"`);
  } else {
    console.log("\nУ акаунті не знайдено принтерів.");
  }
  console.log("\nВставте BAMBU_USER_ID і PRINTERS у wrangler.toml (секція [vars]).");

  const answer = await ask("\nЗаписати токен у Cloudflare як секрет BAMBU_TOKEN зараз? [y/N] ");
  if (/^y(es)?$/i.test(answer)) {
    rl.close();
    await putSecret("BAMBU_TOKEN", token);
  } else {
    console.log("\nТокен (нікому не показуйте; для `npx wrangler secret put BAMBU_TOKEN`):\n");
    console.log(token);
    rl.close();
  }
}

main().catch((e) => {
  console.error(`\n❌ ${e.message ?? e}`);
  rl.close();
  process.exit(1);
});
