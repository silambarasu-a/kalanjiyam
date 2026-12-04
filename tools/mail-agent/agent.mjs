#!/usr/bin/env node
/**
 * Kalanjiyam mail agent — reads bank alert emails from Apple Mail and posts
 * them to Kalanjiyam, which sends each one to Telegram for a reply.
 *
 * Runs every two minutes under launchd (see install.sh). Each run re-reads a
 * sliding 48-hour window, because Mail stamps a message with the time the
 * server received it, not when it was downloaded: mail that lands while the
 * Mac sleeps shows up "in the past" once it wakes. Messages already posted
 * are remembered by Message-ID (and the server dedupes too).
 *
 * Only messages from the configured bank sender domains ever leave the Mac.
 *
 * Usage:
 *   node agent.mjs                 one run (what launchd does)
 *   node agent.mjs --dry-run       list what would be posted; post nothing
 *   node agent.mjs --since 2d      also look back further on this run
 *   node agent.mjs --verbose       name every message with what the server made of it
 *   node agent.mjs --repost        post the window again, remembered or not:
 *                                  the server answers "already seen" for what
 *                                  it has and re-reads an alert it had set
 *                                  aside or couldn't read whose email now
 *                                  parses (after a parser fix, or a message
 *                                  posted under the wrong Message-ID)
 *
 * Files:
 *   ~/Library/Application Support/kalanjiyam-mail-agent/config.json
 *   ~/Library/Application Support/kalanjiyam-mail-agent/state.json
 *   token: Keychain item "kalanjiyam-mail-agent" (or KALANJIYAM_INGEST_TOKEN)
 */
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
// KALANJIYAM_AGENT_DIR points a test run at a scratch config/state.
const DIR =
  process.env.KALANJIYAM_AGENT_DIR ||
  join(homedir(), "Library", "Application Support", "kalanjiyam-mail-agent");
const CONFIG = join(DIR, "config.json");
const STATE = join(DIR, "state.json");
const KEYCHAIN_SERVICE = "kalanjiyam-mail-agent";

const WINDOW_HOURS = 48;
const REMEMBER_DAYS = 4;
const BATCH = 20;

export const DEFAULT_SENDER_DOMAINS = [
  "hdfcbank.bank.in",
  "hdfcbank.net",
  "icici.bank.in",
  "idfcfirstbank.com",
  "canarabank.com",
  "rbl.bank.in",
  "cityunionbank.in",
  // Investments: Zerodha (Coin, Kite), the depositories, exchanges and fund
  // registrars. The server records Coin allotments and sets the rest aside.
  "zerodha.net",
  "zerodha.com",
  "cdslindia.co.in",
  "cdslstatement.com",
  "nse.co.in",
  "bseindia.in",
  "camsonline.com",
  "kfintech.com",
];

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function parseArgs(argv) {
  const out = { dryRun: false, since: null, repost: false, verbose: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") out.dryRun = true;
    else if (argv[i] === "--since") out.since = argv[++i];
    else if (argv[i] === "--repost") out.repost = true;
    else if (argv[i] === "--verbose") out.verbose = true;
  }
  return out;
}

/** "2d", "6h", or an ISO timestamp → Date. */
function sinceArg(v) {
  const m = /^(\d+)([dh])$/.exec(v ?? "");
  if (m) return new Date(Date.now() - Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000));
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new Error(`--since: can't read "${v}" (use 2d, 6h or an ISO date)`);
  return d;
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2));
  await rename(tmp, path);
}

async function readToken() {
  if (process.env.KALANJIYAM_INGEST_TOKEN) return process.env.KALANJIYAM_INGEST_TOKEN;
  try {
    const { stdout } = await run("/usr/bin/security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      "ingest-token",
      "-w",
    ]);
    return stdout.trim();
  } catch {
    throw new Error(`No token in the Keychain (service "${KEYCHAIN_SERVICE}"). Run install.sh with --token.`);
  }
}

async function readMail(cfg, since) {
  const input = JSON.stringify({
    since: since.toISOString(),
    limit: 500,
    mailboxes: cfg.mailboxes,
    senderDomains: cfg.senderDomains ?? DEFAULT_SENDER_DOMAINS,
  });
  try {
    const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", join(HERE, "fetch-mail.js"), input], {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 5 * 60_000,
    });
    return JSON.parse(stdout);
  } catch (e) {
    const text = String(e.stderr || e.message);
    if (/-1743|not allowed|Not authori[sz]ed/i.test(text)) {
      throw new Error(
        "macOS blocked access to Mail. Open System Settings → Privacy & Security → Automation and allow it to control Mail.",
      );
    }
    throw new Error(`Reading Mail failed: ${text.trim().slice(0, 300)}`);
  }
}

async function post(cfg, token, messages) {
  const res = await fetch(new URL("/api/bank-alerts/ingest", cfg.apiUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Ingest failed (${res.status}): ${body.error ?? res.statusText}`);
    err.fatal = res.status === 401 || res.status === 403;
    throw err;
  }
  return body.results ?? [];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = await readJson(CONFIG, null);
  if (!cfg?.apiUrl || !Array.isArray(cfg.mailboxes)) {
    throw new Error(`Missing or incomplete ${CONFIG} — run install.sh first.`);
  }
  let state = await readJson(STATE, null);
  if (!state) {
    // First run: this moment becomes the floor, so persist it now — a run
    // that finds nothing to post would otherwise never save it.
    state = { startedAt: new Date().toISOString(), sent: {} };
    if (!args.dryRun) await writeJson(STATE, state);
  }

  // Never before the agent was installed (no surprise backfill of old mail)
  // unless --since asks for it; never more than the sliding window otherwise.
  const windowStart = new Date(Date.now() - WINDOW_HOURS * 3_600_000);
  const floor = new Date(state.startedAt);
  let since = floor > windowStart ? floor : windowStart;
  if (args.since) since = sinceArg(args.since);

  const { messages, errors, stats } = await readMail(cfg, since);
  for (const e of errors ?? []) log("mail warning:", e);
  if (stats && (stats.retried || stats.perMessage)) log("mail read:", JSON.stringify(stats));
  const unnamed = messages.filter((m) => !m.messageId).length;
  if (unnamed) log(`mail warning: ${unnamed} message(s) without a Message-ID left out`);
  // The same email can sit in two of the mailboxes (a rule moving it, say):
  // one copy is enough, the server dedupes by Message-ID anyway.
  const seen = new Set();
  const fresh = messages.filter((m) => {
    if (!m.messageId || seen.has(m.messageId)) return false;
    seen.add(m.messageId);
    return args.repost || !state.sent[m.messageId];
  });

  if (args.dryRun) {
    log(`dry run: ${messages.length} bank emails since ${since.toISOString()}, ${fresh.length} ${args.repost ? "to post again" : "not yet posted"}`);
    for (const m of fresh) log(`  ${m.receivedAt}  ${m.sender}  ${m.subject}`);
    return;
  }
  if (fresh.length === 0) return;

  const token = await readToken();
  const counts = {};
  for (let i = 0; i < fresh.length; i += BATCH) {
    const batch = fresh.slice(i, i + BATCH).map(({ messageId, sender, subject, receivedAt, body }) => ({
      messageId,
      sender,
      subject,
      receivedAt,
      body,
    }));
    const results = await post(cfg, token, batch);
    const now = new Date().toISOString();
    const subjects = new Map(batch.map((m) => [m.messageId, m.subject]));
    for (const r of results) {
      state.sent[r.messageId] = now;
      const key = r.reread ? `RE-READ→${r.status}` : r.status;
      counts[key] = (counts[key] ?? 0) + 1;
      // Name what changed on the server, so a repair can be checked in Telegram.
      if (args.verbose || r.reread || r.status === "UNPARSED") log(`  ${key}: ${subjects.get(r.messageId) ?? r.messageId}`);
    }
    // Save after every batch so a later failure doesn't re-post this one.
    await writeJson(STATE, state);
  }

  const cutoff = Date.now() - REMEMBER_DAYS * 86_400_000;
  for (const [id, at] of Object.entries(state.sent)) {
    if (new Date(at).getTime() < cutoff) delete state.sent[id];
  }
  await writeJson(STATE, state);
  log(`${args.repost ? "re-posted" : "posted"} ${fresh.length}:`, JSON.stringify(counts));
}

main().catch((e) => {
  log("error:", e.message);
  process.exitCode = e.fatal ? 2 : 1;
});
