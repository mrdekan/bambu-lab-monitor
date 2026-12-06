export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface InlineButton {
  text: string;
  callback_data: string;
}

export type InlineKeyboard = InlineButton[][];

export class TelegramError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

export class Telegram {
  constructor(
    private token: string,
    private fetchFn: FetchLike,
  ) {}

  async call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
    const res = await this.fetchFn(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
    });
    let data: { ok: boolean; result?: T; description?: string };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new TelegramError(`${method}: HTTP ${res.status}`, res.status);
    }
    if (!data.ok) throw new TelegramError(`${method}: ${data.description ?? res.status}`, res.status);
    return data.result as T;
  }

  async send(
    chatId: string,
    html: string,
    opts: { keyboard?: InlineKeyboard; replyTo?: number | null; silent?: boolean } = {},
  ): Promise<number> {
    const params: Record<string, unknown> = {
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    };
    if (opts.keyboard) params.reply_markup = { inline_keyboard: opts.keyboard };
    if (opts.replyTo) params.reply_parameters = { message_id: opts.replyTo, allow_sending_without_reply: true };
    if (opts.silent) params.disable_notification = true;
    const msg = await this.call<{ message_id: number }>("sendMessage", params);
    return msg.message_id;
  }

  async editText(chatId: string, messageId: number, html: string, keyboard?: InlineKeyboard): Promise<void> {
    await this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard ?? [] },
    });
  }

  async removeKeyboard(chatId: string, messageId: number): Promise<void> {
    await this.call("editMessageReplyMarkup", {
      chat_id: chatId,
      message_id: messageId,
      reply_markup: { inline_keyboard: [] },
    });
  }

  async answerCallback(callbackQueryId: string, text?: string): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
  }
}
