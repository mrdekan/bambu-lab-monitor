import type { PrintState } from "./bambu";

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const STATE_UA: Record<string, string> = {
  IDLE: "очікує",
  PREPARE: "підготовка",
  SLICING: "слайсинг",
  RUNNING: "друкує",
  PAUSE: "пауза",
  FINISH: "завершено",
  FAILED: "помилка / зупинено",
};

export function stateLabel(state: string | undefined): string {
  if (!state) return "невідомо";
  return STATE_UA[state] ?? state.toLowerCase();
}

export function duration(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  return durationMinutes(totalMin);
}

export function durationMinutes(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m} хв`;
  if (m === 0) return `${h} год`;
  return `${h} год ${m} хв`;
}

export function clock(ts: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("uk-UA", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(11, 16) + " UTC";
  }
}

export function jobName(p: PrintState): string | undefined {
  const n = p.subtask_name || p.gcode_file;
  return n ? String(n) : undefined;
}

/** "Друк: benchy · 42% · шар 12/150 · лишилось 1 год 5 хв" */
export function progressLine(p: PrintState): string {
  const parts: string[] = [];
  const name = jobName(p);
  if (name) parts.push(`<b>${esc(name)}</b>`);
  if (typeof p.mc_percent === "number") parts.push(`${p.mc_percent}%`);
  if (typeof p.layer_num === "number" && typeof p.total_layer_num === "number" && p.total_layer_num > 0) {
    parts.push(`шар ${p.layer_num}/${p.total_layer_num}`);
  }
  if (typeof p.mc_remaining_time === "number" && p.mc_remaining_time > 0) {
    parts.push(`лишилось ${durationMinutes(p.mc_remaining_time)}`);
  }
  return parts.join(" · ");
}
