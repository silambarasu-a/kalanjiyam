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
//   "limit": 200,
//   "perMessage": false
// }
//
// Properties are fetched in bulk (one Apple Event per property for the whole
// mailbox slice) and the body only for messages that pass the sender filter,
// because a per-message round trip over a 5,000-message mailbox takes minutes.
//
// Mail lists a mailbox newest first and answers each bulk property in its
// own Apple Event, a second or two apart. A message that lands between two
// of them shifts every index by one, so the arrays no longer line up: a
// body would go out under its neighbour's Message-ID (that one's own body
// then never posts, and the neighbour's posts twice). The ids are read
// before and after, and a slice that changed meanwhile is read again — by
// message, one object at a time, when it keeps changing or when the config
// says `perMessage`. Each body is still checked against its Message-ID.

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
  var stats = { bulk: 0, retried: 0, perMessage: 0 };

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

  function sameIds(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // Every property of every message in the window, from the message
  // objects themselves — no index to drift. Slower: five Apple Events per
  // message instead of five per mailbox.
  function readByMessage(box, label) {
    var ids = box.messages.whose({ dateReceived: { _greaterThan: since } }).id();
    var slice = { ids: [], senders: [], subjects: [], dates: [], messageIds: [] };
    for (var i = 0; i < ids.length; i++) {
      try {
        var msg = box.messages.byId(ids[i]);
        var sender = msg.sender();
        var subject = msg.subject();
        var date = msg.dateReceived();
        var messageId = msg.messageId();
      } catch (e) {
        // Moved or deleted while we read — it is picked up where it went.
        errors.push(label + ": message " + ids[i] + " vanished: " + e);
        continue;
      }
      slice.ids.push(ids[i]);
      slice.senders.push(sender);
      slice.subjects.push(subject);
      slice.dates.push(date);
      slice.messageIds.push(messageId);
    }
    stats.perMessage++;
    return slice;
  }

  // One Apple Event per property for the whole window, kept only when the
  // window's ids are the same before and after and every array matches
  // them in length — otherwise a message arrived or left meanwhile.
  function readBulk(box, label) {
    for (var attempt = 0; attempt < 3; attempt++) {
      var spec = box.messages.whose({ dateReceived: { _greaterThan: since } });
      var ids = spec.id();
      var senders = spec.sender();
      var subjects = spec.subject();
      var dates = spec.dateReceived();
      var messageIds = spec.messageId();
      var again = spec.id();
      var aligned =
        sameIds(ids, again) &&
        senders.length === ids.length &&
        subjects.length === ids.length &&
        dates.length === ids.length &&
        messageIds.length === ids.length;
      if (aligned) {
        stats.bulk++;
        if (attempt > 0) stats.retried++;
        return { ids: ids, senders: senders, subjects: subjects, dates: dates, messageIds: messageIds };
      }
    }
    errors.push(label + ": kept changing while being read; read message by message");
    return readByMessage(box, label);
  }

  for (var b = 0; b < cfg.mailboxes.length; b++) {
    var mbCfg = cfg.mailboxes[b];
    var label = mbCfg.account + "/" + mbCfg.name;
    var boxes;
    try {
      boxes = Mail.accounts.byName(mbCfg.account).mailboxes.whose({ name: mbCfg.name })();
    } catch (e) {
      errors.push(label + ": " + e);
      continue;
    }
    if (boxes.length === 0) {
      errors.push("mailbox not found: " + label);
      continue;
    }
    for (var x = 0; x < boxes.length; x++) {
      var slice;
      try {
        slice = cfg.perMessage ? readByMessage(boxes[x], label) : readBulk(boxes[x], label);
      } catch (e) {
        errors.push(label + ": " + e);
        continue;
      }
      for (var i = 0; i < slice.ids.length && out.length < limit; i++) {
        if (!senderAllowed(slice.senders[i])) continue;
        var body = "";
        try {
          var msg = boxes[x].messages.byId(slice.ids[i]);
          // The body and the Message-ID must come from the same message;
          // a mismatch means the window moved under us after all.
          var check = msg.messageId();
          if (check !== slice.messageIds[i]) {
            errors.push(label + ": " + slice.messageIds[i] + " moved while being read; left for the next run");
            continue;
          }
          body = msg.content();
        } catch (e) {
          errors.push("content " + slice.messageIds[i] + ": " + e);
          continue;
        }
        out.push({
          messageId: slice.messageIds[i],
          mailbox: label,
          sender: slice.senders[i],
          subject: slice.subjects[i],
          receivedAt: slice.dates[i].toISOString(),
          body: body,
        });
      }
    }
  }
  return JSON.stringify({ messages: out, errors: errors, stats: stats });
}
