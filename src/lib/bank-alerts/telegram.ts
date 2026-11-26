import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Minimal Telegram Bot API client.
 *
 * Without TELEGRAM_BOT_TOKEN it runs dry: every call is logged and
 * sendMessage returns a made-up message id, so the whole alert flow can be
 * exercised locally with no bot and nothing leaving the machine.
 */

export type InlineButton =
  | { text: string; callback_data: string }
  // Opens a Mini App (an HTTPS page) inside Telegram. Private chats only.
  | { text: string; web_app: { url: string } };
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

/**
 * Public HTTPS base the Fill-in Mini App is served from. Telegram refuses
 * web_app buttons on anything but https, so without one the button is left
 * off and replies stay text-only.
 */
export function miniAppBaseUrl(): string | null {
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const candidates = [
    process.env.TELEGRAM_MINI_APP_URL,
    process.env.APP_BASE_URL,
    process.env.AUTH_URL,
    vercel ? `https://${vercel}` : undefined,
  ];
  const hit = candidates.find((u) => u && u.startsWith("https://"));
  return hit ? hit.replace(/\/+$/, "") : null;
}

/**
 * Check Mini App launch data (Telegram.WebApp.initData) against the bot
 * token, per core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app.
 * Returns the Telegram user id, or null when the data is forged or stale.
 */
export function verifyInitData(initData: string, maxAgeSeconds = 24 * 3600): { userId: string } | null {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const check = (exclude: string[]) =>
    [...params.entries()]
      .filter(([k]) => !exclude.includes(k))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");
  const expected = Buffer.from(hash, "hex");
  // Newer clients add a `signature` field; it is part of the signed data,
  // but accept the string without it too so either client generation works.
  const ok = [["hash"], ["hash", "signature"]].some((ex) => {
    const got = createHmac("sha256", secret).update(check(ex)).digest();
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!ok) return null;
  const authDate = Number(params.get("auth_date"));
  if (!Number.isFinite(authDate) || Date.now() / 1000 - authDate > maxAgeSeconds) return null;
  try {
    const user = JSON.parse(params.get("user") ?? "null") as { id?: number } | null;
    return user?.id ? { userId: String(user.id) } : null;
  } catch {
    return null;
  }
}

/** Without a token — or with TELEGRAM_DRY_RUN=1 — messages are logged, not sent. */
function dryRun(): boolean {
  return !process.env.TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_DRY_RUN === "1";
}

async function call<T>(method: string, payload: Record<string, unknown>): Promise<T> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || dryRun()) {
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
