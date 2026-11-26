/**
 * Minimal Telegram Bot API client.
 *
 * Without TELEGRAM_BOT_TOKEN it runs dry: every call is logged and
 * sendMessage returns a made-up message id, so the whole alert flow can be
 * exercised locally with no bot and nothing leaving the machine.
 */

export type InlineButton = { text: string; callback_data: string };
export type Keyboard = InlineButton[][];

type TgResult<T> = { ok: true; result: T } | { ok: false; description?: string; error_code?: number };

export class TelegramError extends Error {
  constructor(
    message: string,
    public code?: number,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

let dryRunMessageId = 900_000;

export function telegramConfigured(): boolean {
  return !!process.env.TELEGRAM_BOT_TOKEN;
}

async function call<T>(method: string, payload: Record<string, unknown>): Promise<T> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.info(`[telegram:dry-run] ${method}`, JSON.stringify(payload));
    if (method === "sendMessage") return { message_id: ++dryRunMessageId } as T;
    return true as T;
  }
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await res.json().catch(() => null)) as TgResult<T> | null;
  if (!data || !data.ok) {
    const description = data && !data.ok ? data.description : `HTTP ${res.status}`;
    throw new TelegramError(`Telegram ${method} failed: ${description}`, data && !data.ok ? data.error_code : res.status);
  }
  return data.result;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function sendMessage(
  chatId: string,
  html: string,
  opts: { keyboard?: Keyboard; replyTo?: number } = {},
): Promise<{ message_id: number }> {
  return call("sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(opts.keyboard ? { reply_markup: { inline_keyboard: opts.keyboard } } : {}),
    ...(opts.replyTo
      ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } }
      : {}),
  });
}

/**
 * Edit a message's text and buttons. "message is not modified" is not an
 * error worth surfacing — it means the message already reads that way.
 */
export async function editMessage(
  chatId: string,
  messageId: number,
  html: string,
  keyboard: Keyboard = [],
): Promise<void> {
  try {
    await call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard },
    });
  } catch (e) {
    if (e instanceof TelegramError && /not modified/i.test(e.message)) return;
    throw e;
  }
}

export async function answerCallback(callbackQueryId: string, text?: string): Promise<void> {
  await call("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text } : {}),
  });
}

// ── Update shapes (only the fields this bot reads) ──────────────────────

export type TgChat = { id: number; type: string; username?: string; first_name?: string };
export type TgMessage = {
  message_id: number;
  chat: TgChat;
  from?: { id: number; username?: string; first_name?: string };
  text?: string;
  reply_to_message?: { message_id: number };
};
export type TgCallbackQuery = {
  id: string;
  from: { id: number; username?: string };
  data?: string;
  message?: { message_id: number; chat: TgChat };
};
export type TgUpdate = {
  update_id: number;
  message?: TgMessage;
  callback_query?: TgCallbackQuery;
};
