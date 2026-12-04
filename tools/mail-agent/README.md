# Bank alerts → Telegram → Kalanjiyam

Bank alert emails in Apple Mail become transactions after you answer them in
Telegram.

```
Apple Mail ──(agent.mjs, every 2 min)──▶ POST /api/bank-alerts/ingest
                                          │ parse · match account/card · dedupe
                                          ▼
                              Telegram bot message ──▶ you reply
                                          │  title | description | members
                                          ▼
                              POST /api/telegram/webhook ──▶ Transaction
```

Nothing is recorded until you reply. Unanswered alerts stay pending: `/pending`
in the bot lists them, and Settings → Bank alerts shows them too.

## Replying

Reply to the alert (swipe left on it) with `title | description | members`:

| Part | Meaning |
| --- | --- |
| title | Picks the category — `Fuel`, `Grocery`, `Vehicle › Fuel`, also everyday words like `petrol`, `swiggy`, `EB`. No match → recorded uncategorised, with the closest categories as buttons. |
| description | The transaction's text. Optional — the payee from the email is used instead. |
| members | Contacts, comma separated. `Amma` = tagged only, nothing owed. `Ravi owes` (or `Ravi*`) = their share is owed back to you. `Ravi 300`, `Amma 40%` = a set share. `me` = your own share in an equal split. |

```
Fuel | Bike full tank
Dining | Dinner at Anjappar | me, Ravi owes, Kumar owes      → ⅓ each, Ravi and Kumar owe theirs
Grocery | Weekly vegetables | Amma                           → all of it tagged to Amma
Medical | Pharmacy | Appa 300, Amma 200 owes                 → the rest stays yours, untagged
skip                                                         → transfers, card bill payments…
```

Members without `me` split the whole amount between them, like the
transaction dialog's equal split. Members only apply to debits.

The first alert from a new account asks which account or card it is (buttons);
the answer is remembered. Cards resolve on their own when their last 4 digits
are saved on the card, and bank accounts when the account name contains the
digits the bank shows (e.g. "HDFC Savings 8697").

An alert that matches a transaction already in the books (same account,
amount, ±3 days — e.g. one you entered by hand or one autopay posts) arrives
as "Already recorded?" with a **Record anyway** button.

## What it reads

`fetch-mail.js` reads the configured mailboxes (default `iCloud/Transaction`,
`iCloud/INBOX`, `iCloud/Demat` and `iCloud/Mutual Fund`) and keeps only senders
from these domains: hdfcbank.bank.in, hdfcbank.net, icici.bank.in,
idfcfirstbank.com, canarabank.com, rbl.bank.in, cityunionbank.in — and for
investments zerodha.net, zerodha.com, cdslindia.co.in, cdslstatement.com,
nse.co.in, bseindia.in, camsonline.com, kfintech.com. Nothing else leaves the
Mac. Mail is only read, never changed.

A Coin "Allotment report" becomes a mutual fund purchase to confirm (units, NAV,
stamp duty, folio — one alert per fund); the other investment emails are kept
as "ignored" with the reason (a deposit the bank alert already shows, a CDSL or
exchange confirmation, a statement). A fund with no holding yet is added as a
new one from the form — picked from AMFI's fund list, held in a brokerage
wallet or not, as a monthly SIP or not. When the wallet pays, the bank debit
for the same money is recorded as the top-up into the wallet; when the bank
pays, it closes as already recorded.

Any other debit can be recorded as an **Investment** — a stock (searched like
the transaction page's stock picker, NSE/BSE), a fund or a SIP, into a holding
or a new one. For a holding kept in a brokerage wallet (a UPI top-up to
Zerodha, say), the debit is recorded as the top-up into the wallet and the buy
comes out of the wallet for what it cost; the rest stays there.

In the form, a vehicle expense (any category under Vehicle — Toll, Fuel, …)
picks its vehicle as the transaction dialog does; Fuel also takes the litres
(or kWh / kg) and the odometer for mileage.

A **Card bill payment** shows the card's current bill (the card page's amount
due) and takes what the bank didn't pay of it as the reward points or app
cashback (CRED, PhonePe, the card's own rewards…) used on it — editable, and
set to 0 for a part payment. The bank keeps the debit the alert shows, the
card is credited the debit plus the points, and the points are booked as
Cashback / Rewards income on the card. The card page's Pay bill dialog has the
same option ("Used points or cashback?": enter what the account paid, the rest
of the bill is the points).

**Bill or recharge** records a debit against a connection on the Bills page,
as its Pay and Recharge do (the same writes, in `src/lib/utility-payments.ts`).
A postpaid connection's unpaid bill is marked paid — an estimated bill takes
the amount paid, a short payment can draw the rest from the provider's
advance, and "A new bill" adds one that isn't there yet. A prepaid
connection's validity moves on by the plan's days (onto what's left, unless
unticked) and its expiry reminder with it. The form opens on it when the payee
names a connection ("TNEB", "BILLDESK TANGEDCO", "Reliance Jio"), or reads like
a bill and the amount is a connection's unpaid bill or last recharge.

Parsed formats are in `src/lib/bank-alerts/parse.ts` and
`src/lib/bank-alerts/parse-invest.ts`; run
`npx tsx scripts/test-bank-alerts.ts` after changing them. A bank email that
mentions money but matches no rule is kept as "Couldn't read" and announced in
Telegram, so a new format is noticed rather than lost.

Posting is idempotent — the server keeps one alert per Message-ID, so a run
that overlaps the last one changes nothing. `node tools/mail-agent/agent.mjs
--since 2d --repost` posts the window again on purpose: alerts the server has
answer "already seen", and one it had set aside, couldn't read, or showed
with another email's figures is re-read from the email and sent to Telegram
afresh when it now parses — after a parser fix, say. Nothing already recorded
is touched.

## Setup

1. **Bot** — in Telegram, talk to @BotFather → `/newbot`. Keep the token and
   the bot's username.
2. **Server env** (Vercel → Settings → Environment Variables, and `.env`
   locally):
   ```
   TELEGRAM_BOT_TOKEN=123456:ABC…
   TELEGRAM_BOT_USERNAME=YourBotName
   TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 32)
   ```
   Redeploy, then apply the `20261127090000_bank_alerts` migration.
3. **Webhook** — once, from the repo:
   ```
   TELEGRAM_BOT_TOKEN=… TELEGRAM_WEBHOOK_SECRET=… \
     node scripts/telegram-webhook.mjs set https://enkalanjiyam.vercel.app
   ```
4. **Connect** — Kalanjiyam → Settings → Bank alerts → **Connect Telegram**,
   then tap Start in the bot.
5. **Agent** — same card → **Generate token**, then on the Mac:
   ```
   tools/mail-agent/install.sh --url https://enkalanjiyam.vercel.app --token kja_…
   ```
   It starts with mail arriving after the install (`--backfill 6h` to include
   a few hours before). The first run asks macOS whether node may control
   Mail — allow it. Check it with `node tools/mail-agent/agent.mjs --dry-run`.

Logs: `~/Library/Logs/kalanjiyam-mail-agent.log`. Remove with
`tools/mail-agent/install.sh --uninstall`.

The agent only runs while the Mac is awake with Mail signed in; it re-reads
the last 48 hours on every run, so alerts that arrive while it sleeps are
picked up when it wakes.
