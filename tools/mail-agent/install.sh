#!/bin/zsh
# Install (or update) the Kalanjiyam mail agent as a launchd job.
#
#   tools/mail-agent/install.sh --url https://enkalanjiyam.vercel.app --token kja_…
#   tools/mail-agent/install.sh --uninstall
#
# Options:
#   --url URL           Kalanjiyam base URL (required on first install)
#   --token TOKEN       ingest token from Settings → Bank alerts (stored in the Keychain)
#   --mailbox ACCT/BOX  Mail mailbox to watch; repeatable (default iCloud/Transaction, iCloud/INBOX,
#                       iCloud/Demat and iCloud/Mutual Fund)
#   --interval SECONDS  how often to check (default 120)
#   --backfill 6h       on install, also post alerts from this far back (default: none)
set -euo pipefail

LABEL="com.kalanjiyam.mail-agent"
HERE="${0:A:h}"
SUPPORT="$HOME/Library/Application Support/kalanjiyam-mail-agent"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/kalanjiyam-mail-agent.log"

URL="" TOKEN="" INTERVAL=120 BACKFILL="" UNINSTALL=0
typeset -a MAILBOXES
while (( $# )); do
  case "$1" in
    --url) URL="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --mailbox) MAILBOXES+=("$2"); shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --backfill) BACKFILL="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 64 ;;
  esac
done

if (( UNINSTALL )); then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  security delete-generic-password -s kalanjiyam-mail-agent -a ingest-token >/dev/null 2>&1 || true
  echo "Uninstalled. Config and state are left in: $SUPPORT"
  exit 0
fi

# Node: prefer nvm's Node 26 (the repo's version), else whatever is on PATH.
NODE=""
for candidate in "$HOME"/.nvm/versions/node/v26*/bin/node(N) "$(command -v node 2>/dev/null)"; do
  if [[ -x "$candidate" ]]; then NODE="$candidate"; break; fi
done
[[ -n "$NODE" ]] || { echo "Node.js not found." >&2; exit 1; }

mkdir -p "$SUPPORT" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

if [[ -n "$URL" || ! -f "$SUPPORT/config.json" ]]; then
  [[ -n "$URL" ]] || { echo "--url is required on first install" >&2; exit 64; }
  (( ${#MAILBOXES} )) || MAILBOXES=("iCloud/Transaction" "iCloud/INBOX" "iCloud/Demat" "iCloud/Mutual Fund")
  URL="$URL" MAILBOXES="${(F)MAILBOXES}" "$NODE" -e '
    const boxes = process.env.MAILBOXES.split("\n").filter(Boolean).map((s) => {
      const i = s.indexOf("/");
      return { account: s.slice(0, i), name: s.slice(i + 1) };
    });
    const cfg = { apiUrl: process.env.URL.replace(/\/+$/, ""), mailboxes: boxes };
    require("fs").writeFileSync(process.argv[1], JSON.stringify(cfg, null, 2));
  ' "$SUPPORT/config.json"
  echo "Wrote $SUPPORT/config.json"
fi

if [[ -n "$TOKEN" ]]; then
  security add-generic-password -U -s kalanjiyam-mail-agent -a ingest-token -w "$TOKEN"
  echo "Stored the token in the Keychain"
fi

if [[ ! -f "$SUPPORT/state.json" ]]; then
  START="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if [[ -n "$BACKFILL" ]]; then
    n="${BACKFILL%[dh]}"; unit="${BACKFILL: -1}"
    [[ "$unit" == d ]] && START="$(date -u -v-"${n}"d +%Y-%m-%dT%H:%M:%SZ)" || START="$(date -u -v-"${n}"H +%Y-%m-%dT%H:%M:%SZ)"
  fi
  printf '{ "startedAt": "%s", "sent": {} }\n' "$START" > "$SUPPORT/state.json"
  echo "Watching mail received after $START"
fi

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$HERE/agent.mjs</string>
  </array>
  <key>StartInterval</key><integer>$INTERVAL</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed $LABEL (every ${INTERVAL}s). Log: $LOG"
echo "The first run asks macOS for permission to read Mail — click OK when prompted."
