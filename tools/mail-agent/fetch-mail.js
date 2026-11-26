// JXA (JavaScript for Automation) — run with:
//   osascript -l JavaScript fetch-mail.js '<json config>'
//
// Reads Apple Mail and prints a JSON array of the messages received after
// `since` in the configured mailboxes whose sender matches one of
// `senderDomains`. Nothing is written or moved; Mail is only read.
//
// Config: {
//   "since": "2026-11-27T00:00:00.000Z",
//   "mailboxes": [{ "account": "iCloud", "name": "Transaction" }],
//   "senderDomains": ["hdfcbank.bank.in", "icici.bank.in"],
//   "limit": 200
// }
//
// Properties are fetched in bulk (one Apple Event per property for the whole
// mailbox slice) and the body only for messages that pass the sender filter,
// because a per-message round trip over a 5,000-message mailbox takes minutes.

// osascript calls run() itself — it is the JXA entry point.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
function run(argv) {
  var cfg = JSON.parse(argv[0]);
  var since = new Date(cfg.since);
  var limit = cfg.limit || 200;
  var domains = (cfg.senderDomains || []).map(function (d) {
    return String(d).toLowerCase();
  });
  var Mail = Application("Mail");
  var out = [];
  var errors = [];

  function senderAllowed(sender) {
    var s = String(sender || "").toLowerCase();
    var m = s.match(/<([^>]+)>/);
    var addr = m ? m[1] : s;
    var at = addr.lastIndexOf("@");
    if (at < 0) return false;
    var host = addr.slice(at + 1).trim();
    for (var i = 0; i < domains.length; i++) {
      var d = domains[i];
      if (host === d || host.slice(-(d.length + 1)) === "." + d) return true;
    }
    return false;
  }

  for (var b = 0; b < cfg.mailboxes.length; b++) {
    var mbCfg = cfg.mailboxes[b];
    var boxes;
    try {
      boxes = Mail.accounts.byName(mbCfg.account).mailboxes.whose({ name: mbCfg.name })();
    } catch (e) {
      errors.push(mbCfg.account + "/" + mbCfg.name + ": " + e);
      continue;
    }
    if (boxes.length === 0) {
      errors.push("mailbox not found: " + mbCfg.account + "/" + mbCfg.name);
      continue;
    }
    for (var x = 0; x < boxes.length; x++) {
      var spec = boxes[x].messages.whose({ dateReceived: { _greaterThan: since } });
      var ids, senders, subjects, dates, messageIds;
      try {
        ids = spec.id();
        senders = spec.sender();
        subjects = spec.subject();
        dates = spec.dateReceived();
        messageIds = spec.messageId();
      } catch (e) {
        errors.push(mbCfg.account + "/" + mbCfg.name + ": " + e);
        continue;
      }
      for (var i = 0; i < ids.length && out.length < limit; i++) {
        if (!senderAllowed(senders[i])) continue;
        var body = "";
        try {
          body = boxes[x].messages.byId(ids[i]).content();
        } catch (e) {
          errors.push("content " + messageIds[i] + ": " + e);
          continue;
        }
        out.push({
          messageId: messageIds[i],
          mailbox: mbCfg.account + "/" + mbCfg.name,
          sender: senders[i],
          subject: subjects[i],
          receivedAt: dates[i].toISOString(),
          body: body,
        });
      }
    }
  }
  return JSON.stringify({ messages: out, errors: errors });
}
