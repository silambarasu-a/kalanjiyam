#!/usr/bin/env node
/**
 * Register / inspect / remove the Telegram bot webhook.
 *
 *   TELEGRAM_BOT_TOKEN=… TELEGRAM_WEBHOOK_SECRET=… \
 *     node scripts/telegram-webhook.mjs set https://enkalanjiyam.vercel.app
 *   TELEGRAM_BOT_TOKEN=… node scripts/telegram-webhook.mjs info
 *   TELEGRAM_BOT_TOKEN=… node scripts/telegram-webhook.mjs delete
 *
 * Use the same TELEGRAM_WEBHOOK_SECRET as the deployment: Telegram sends it
 * back on every update and /api/telegram/webhook refuses anything without it.
 */
const [cmd, base] = process.argv.slice(2);
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error("Set TELEGRAM_BOT_TOKEN");
  process.exit(64);
}

async function call(method, payload = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`${method}: ${body.description}`);
  return body.result;
}

if (cmd === "set") {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!base || !secret) {
    console.error("Usage: TELEGRAM_WEBHOOK_SECRET=… node scripts/telegram-webhook.mjs set <base url>");
    process.exit(64);
  }
  const url = new URL("/api/telegram/webhook", base).toString();
  await call("setWebhook", {
    url,
    secret_token: secret,
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: true,
  });
  await call("setMyCommands", {
    commands: [
      { command: "pending", description: "Alerts still waiting for a reply" },
      { command: "help", description: "How to reply to an alert" },
    ],
  });
  const me = await call("getMe");
  console.log(`Webhook set to ${url} for @${me.username}`);
} else if (cmd === "info") {
  const [me, info] = await Promise.all([call("getMe"), call("getWebhookInfo")]);
  console.log({ bot: `@${me.username}`, ...info });
} else if (cmd === "delete") {
  await call("deleteWebhook");
  console.log("Webhook removed");
} else {
  console.error("Usage: node scripts/telegram-webhook.mjs set <base url> | info | delete");
  process.exit(64);
}
