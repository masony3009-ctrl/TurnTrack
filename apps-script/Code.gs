/**
 * TurnTrack automation — Turno email -> Firestore cleanings.
 *
 * Runs on a 15-minute trigger. Reads Turno project emails, matches each to a
 * known property, and creates a cleaning in the app. Cancellation emails mark
 * the matching cleaning cancelled instead of deleting it. Projects at houses
 * the registry doesn't know are reported to the owner, not scheduled. The
 * laptop's Turno calendar sync (AirbnbSync/turno.js) is the other half.
 *
 * This file is the source of truth. Paste it into the TurnTrackAutomation
 * Apps Script project (script.google.com) after editing it here.
 *
 * Airbnb scanning was removed 2026-09-10: the account no longer hosts, its
 * last host email was June, and the only recent Airbnb mail was personal
 * travel — which the old parser turned into phantom cleanings. Since Nov 2026
 * it reads Airbnb and Vrbo mail a host forwards, and only from the address
 * their house names (see "Airbnb and Vrbo emails a host forwards").
 */

var PROJECT_ID = "cleanerapp-3f196";
var FS = "https://firestore.googleapis.com/v1/projects/" + PROJECT_ID + "/databases/(default)/documents";
var SEARCH_WINDOW = "newer_than:120d";
var MAX_THREADS = 25;

// Turno moved its mail from info@turno.com to donotreply@e.turno.com in fall
// 2026, and Gmail files some of the forwarded copies under Spam. Searching only
// the inbox for the old sender found nothing for a month, so: both senders,
// every folder but the bin.
var TURNO_MAIL = "(from:info@turno.com OR from:donotreply@e.turno.com OR from:e.turno.com) in:anywhere -in:trash";

// "Start time: Sunday, October 25, 2026 11:00 AM" (Turno's casing changed too).
// Group 1 is the date; group 2 the time, when the email gives one.
var START_TIME = /Start Time:\s*([A-Za-z]{3,9},?\s*[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})(?:,?\s*(?:at\s+)?(\d{1,2}(?::\d{2})?\s*[ap]\.?\s*m\.?|\d{1,2}:\d{2}))?/i;

// The Firestore rules require request.auth, so every call carries an anonymous
// ID token. WEB_API_KEY is the same public key the app ships with - not a
// secret, it only identifies the Firebase project.
var WEB_API_KEY = "AIzaSyBpSJEixry1qJBWrsvS_Azlf40GWnOGCcE";
var cachedIdToken = null;


// ---- entry point ---------------------------------------------------------

function scanAllEmails() {
  // Throws, ending the run before anything is written, if any read fails.
  var ctx = loadContext();
  // Everything this run adds or cancels, so one notification can list it.
  ctx.changes = { created: [], cancelled: [] };
  // Offers at houses TurnTrack doesn't know: reported to the owner, not scheduled.
  ctx.offers = [];
  scanCancellationEmails(ctx); // first, so a cancellation is never read as a booking
  scanTurnoEmails(ctx);
  sendDigest(ctx);
  reportOffers(ctx);
  scanForwardedAirbnb(ctx);    // hosts who forward us their Airbnb and Vrbo emails
  scanIcalFeeds(ctx);          // houses whose hosts gave us Airbnb/Vrbo calendar links
  checkAirbnbSync(); // notices if the PC-side Airbnb sync has gone quiet
}

// ---- Firestore value helpers ---------------------------------------------

function str(v) { return { stringValue: String(v) }; }
function bool(v) { return { booleanValue: !!v }; }
function int(v) { return { integerValue: String(v) }; }
function nul() { return { nullValue: null }; }

// 404 means the document isn't there, which some callers expect: null. Any
// other failure - a 429 rate limit, a 5xx, a refused token - throws. It used to
// come back as null too, and an empty-looking read made the run create
// duplicate iCal cleanings and file real Turno emails as offers.
function fsGet(path) {
  var res = UrlFetchApp.fetch(FS + path, { headers: authHeaders(), muteHttpExceptions: true });
  var code = res.getResponseCode();
  if (code === 404) return null;
  if (code < 200 || code >= 300) {
    throw new Error("Firestore read " + path.split("?")[0] + " failed: " + code + " " + String(res.getContentText()).slice(0, 200));
  }
  return JSON.parse(res.getContentText());
}

// Every document in a collection, across pages. Listing a collection that has
// no documents answers 200, so a 404 here is a failure like any other.
function fsList(collection) {
  var out = [], token = "";
  do {
    var doc = fsGet("/" + collection + "?pageSize=300" + (token ? "&pageToken=" + encodeURIComponent(token) : ""));
    if (!doc) throw new Error("Firestore listing /" + collection + " answered 404");
    out = out.concat(doc.documents || []);
    token = doc.nextPageToken || "";
  } while (token);
  return out;
}

function docId(name) { return String(name || "").split("/").pop(); }

// ---- context: registry, existing jobs and push recipients, once per run ---
//
// All read before anything is written. A read that fails throws and ends the
// run here: a job list that only looks empty makes the iCal feeds create every
// cleaning again, and a registry that only looks empty files real Turno emails
// as offers and marks them read. The next run, 15 minutes on, tries again.

function loadContext() {
  var ctx = { properties: loadProperties(), jobs: loadJobs() };
  recipientsCache = loadRecipients();
  return ctx;
}

// Counts are stored as whole numbers or decimals (2 vs 2.5); read either.
function numberField(v) {
  if (!v) return 0;
  var n = Number(v.integerValue !== undefined ? v.integerValue : v.doubleValue);
  return isFinite(n) ? n : 0;
}

function loadProperties() {
  var doc = fsGet("/settings/properties");
  // Never deleted on purpose (it holds every house's codes), and running
  // without it would turn every Turno email into an "unknown house" offer.
  if (!doc) throw new Error("settings/properties is missing - not running without the house registry");
  if (!doc.fields || !doc.fields.items) return [];
  return (doc.fields.items.arrayValue.values || []).map(function (v) {
    var f = v.mapValue.fields;
    return {
      name: f.name.stringValue,
      address: f.address.stringValue,
      aliases: ((f.aliases && f.aliases.arrayValue.values) || []).map(function (a) { return a.stringValue; }),
      bedrooms: numberField(f.bedrooms),
      bathrooms: numberField(f.bathrooms),
      short: f.short ? f.short.stringValue : "",
      // A host's calendar export links (Airbnb, Vrbo, ...), for houses we
      // aren't co-hosts on. One field, links separated by spaces or new lines.
      icalUrls: icalLinks(f.icalUrl ? f.icalUrl.stringValue : ""),
      // Where the host forwards their Airbnb emails from, for houses whose
      // host does that instead of sharing a calendar link.
      forwardsFrom: forwardAddresses(f.forwardsFrom ? f.forwardsFrom.stringValue : "")
    };
  });
}

// Jobs dated from two weeks back on, never the whole collection. Every
// document read counts against Firestore's free 50,000 a day; reading all
// 300+ jobs on every 15-minute run, on top of the app and the laptop syncs,
// ran the project out of reads on Oct 29 2026 and stopped the app loading for
// everyone until midnight Pacific. Everything this script does is about today
// onward, so two weeks back is margin. Jobs with no dateKey (unconfirmed
// website requests) aren't returned; nothing here acts on those.
var JOB_LOOKBACK_DAYS = 14;

function jobsSinceKey() {
  return Utilities.formatDate(new Date(Date.now() - JOB_LOOKBACK_DAYS * 86400000), "America/Phoenix", "yyyy-MM-dd");
}

function jobsQuery(since) {
  return {
    structuredQuery: {
      from: [{ collectionId: "jobs" }],
      where: { fieldFilter: { field: { fieldPath: "dateKey" }, op: "GREATER_THAN_OR_EQUAL", value: { stringValue: since } } }
    }
  };
}

// Throws on any failure, like fsGet: a job list that only looks empty makes
// the iCal feeds create every cleaning again.
function loadJobs() {
  var since = jobsSinceKey();
  var res = UrlFetchApp.fetch(FS + ":runQuery", {
    method: "post",
    contentType: "application/json",
    headers: authHeaders(),
    payload: JSON.stringify(jobsQuery(since)),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error("Firestore jobs query since " + since + " failed: " + code + " " + String(res.getContentText()).slice(0, 200));
  }
  return jobsFromRows(JSON.parse(res.getContentText()));
}

// The query's answer -> jobs. An empty result is one row with only a readTime.
function jobsFromRows(rows) {
  if (!Array.isArray(rows)) throw new Error("Firestore jobs query: unexpected answer");
  return rows.filter(function (r) { return r && r.document; }).map(function (r) {
    var d = r.document;
    var f = d.fields || {};
    return {
      name: d.name,
      dateKey: f.dateKey ? f.dateKey.stringValue : "",
      date: f.date ? f.date.stringValue : "",
      address: f.address ? f.address.stringValue : "",
      property: f.property ? f.property.stringValue : "",
      turnoProjectId: f.turnoProjectId ? String(f.turnoProjectId.stringValue || f.turnoProjectId.integerValue || "") : "",
      source: f.source ? f.source.stringValue : "",
      icalUid: f.icalUid ? f.icalUid.stringValue : "",
      airbnbCode: f.airbnbCode ? f.airbnbCode.stringValue : "",
      vrboCode: f.vrboCode ? f.vrboCode.stringValue : "",
      checkIn: f.checkIn ? f.checkIn.stringValue : "",
      sameDayTurnover: !!(f.sameDayTurnover && f.sameDayTurnover.booleanValue),
      done: !!(f.done && f.done.booleanValue),
      cancelled: !!(f.cancelled && f.cancelled.booleanValue)
    };
  });
}

// ---- property matching ---------------------------------------------------

function matchProperty(props, text) {
  var t = String(text || "").toLowerCase();
  if (!t) return null;
  for (var i = 0; i < props.length; i++) {
    var p = props[i];
    if (t.indexOf(p.name.toLowerCase()) !== -1) return p;
    for (var j = 0; j < p.aliases.length; j++) {
      if (p.aliases[j] && t.indexOf(String(p.aliases[j]).toLowerCase()) !== -1) return p;
    }
  }
  return null;
}

// ---- dates ---------------------------------------------------------------

var MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
var DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
var MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function pad2(n) { return n < 10 ? "0" + n : "" + n; }

// Today where the houses are. Mail about a day that has already passed is
// history, not news: widening the search on Oct 18 2026 surfaced a month of
// unread Turno mail, and none of it may turn into cleanings or alerts now.
// (Kept below scanAllEmails: the editor's Run button runs the first function.)
function todayKey() {
  return Utilities.formatDate(new Date(), "America/Phoenix", "yyyy-MM-dd");
}

// "Sun, Oct 18 2026" / "Oct 18, 2026" / "Oct 18" -> "2026-10-18"
function toDateKey(text) {
  var m = String(text || "").match(/([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?(?:\s+(\d{4}))?/);
  if (!m) return "";
  var mi = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  if (mi < 0) return "";
  var day = parseInt(m[2], 10);
  if (day < 1 || day > 31) return "";
  var year = m[3] ? parseInt(m[3], 10) : inferYear(mi, day);
  return year + "-" + pad2(mi + 1) + "-" + pad2(day);
}

// A date written without a year means the next occurrence: more than about
// six weeks in the past rolls forward a year.
function inferYear(monthIndex, day) {
  var now = new Date();
  var thisYear = new Date(now.getFullYear(), monthIndex, day);
  var cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 45);
  return thisYear < cutoff ? now.getFullYear() + 1 : now.getFullYear();
}

// "11:00 AM" / "2:30pm" / "9 a.m." / "14:00" -> "HH:MM", 24-hour: the app's
// job.time (jobTime.ts isTime). Anything else -> "", since no time beats a
// wrong one.
function toTime(text) {
  var m = String(text || "").match(/^\s*(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?\s*$/i);
  if (!m) return "";
  var h = parseInt(m[1], 10);
  var min = m[2] ? parseInt(m[2], 10) : 0;
  if (min > 59) return "";
  if (m[3]) {
    if (h < 1 || h > 12) return "";
    h = (h % 12) + (m[3].toLowerCase() === "p" ? 12 : 0);
  } else if (!m[2] || h > 23) {
    return "";
  }
  return pad2(h) + ":" + pad2(min);
}

function labelFromKey(key) {
  var p = String(key).split("-");
  var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  return DAY_LABELS[d.getDay()] + ", " + MONTH_LABELS[d.getMonth()] + " " + d.getDate() + " " + d.getFullYear();
}

// The inverse of labelFromKey. Jobs created before dateKey existed carry only
// the label, and the duplicate guard has to be able to see them - otherwise a
// re-scan writes a second copy of a cleaning that is already on the schedule.
function keyFromLabel(label) {
  var m = String(label || "").match(/[A-Za-z]{3}, ([A-Za-z]{3}) (\d{1,2}) (\d{4})/);
  if (!m) return "";
  var mi = MONTHS.indexOf(m[1].toLowerCase());
  if (mi < 0) return "";
  return m[3] + "-" + pad2(mi + 1) + "-" + pad2(Number(m[2]));
}

function cleanBody(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
}

// ---- Turno ---------------------------------------------------------------

// Turno reuses one subject line per property, so Gmail threads every project
// at that property into a single conversation. Walk EVERY message: the old
// version read only the first, which silently skipped every later cleaning at
// a repeat property.
function scanTurnoEmails(ctx) {
  var threads = GmailApp.search(TURNO_MAIL + ' subject:"New Cleaning project" ' + SEARCH_WINDOW, 0, MAX_THREADS);
  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    for (var j = 0; j < msgs.length; j++) {
      var id = msgs[j].getId();
      if (isAlreadyProcessed(id)) continue;
      // Marked read only once it is dealt with. A failed write throws and
      // leaves the email for the next run; an offer is marked once the owner
      // has been told (reportOffers).
      try {
        if (handleTurnoMessage(ctx, msgs[j])) markAsProcessed(id);
      } catch (e) {
        Logger.log("turno message left for the next run: " + e);
      }
    }
  }
}

// True when the message is finished with; false while it waits on the offer
// report. Throws when the cleaning couldn't be saved.
function handleTurnoMessage(ctx, msg) {
  var subject = msg.getSubject() || "";
  // "Cleaning projects available" (plural) is the marketplace digest - open
  // offers nobody assigned to us. Only "New Cleaning project available at X"
  // is real work.
  if (subject.indexOf("New Cleaning project") === -1) return true;

  var text = cleanBody(msg.getBody());
  var nameMatch = subject.match(/available at\s+(.+?)\s*$/i);
  var propertyName = nameMatch ? nameMatch[1].replace(/[.\s]+$/, "") : "";
  var property = matchProperty(ctx.properties, propertyName) || matchProperty(ctx.properties, text);

  var startMatch = text.match(START_TIME);
  if (!startMatch) {
    Logger.log("no Start Time found: " + subject);
    return true;
  }
  var dateKey = toDateKey(startMatch[1]);
  if (!dateKey) {
    Logger.log("unreadable Start Time: " + startMatch[1]);
    return true;
  }
  if (dateKey < todayKey()) return true;
  var time = toTime(startMatch[2]);
  var idMatch = text.match(/Project\s*#\s*(\d{5,})/i);
  var projectId = idMatch ? idMatch[1] : "";

  // "New Cleaning project available" is worded the same whether a customer
  // assigned the project to us or only offered it. Every current customer
  // assigns directly, so a project at a house we know is ours; one at a house
  // we don't know may be an offer someone else takes (Oct 18 2026: nine at a
  // new house, none of them on our Turno calendar). Ask instead of guessing -
  // the Turno calendar sync adds it once it really is ours.
  if (!property) {
    Logger.log("offer at unknown house, not scheduled: " + propertyName + " " + dateKey);
    ctx.offers.push({ dateKey: dateKey, place: propertyName || "a new house", projectId: projectId, msgId: msg.getId() });
    return false;
  }

  createJob(ctx, {
    dateKey: dateKey,
    time: time,
    // The Turno time this job was given, so the calendar sync can tell a time
    // Turno changed from one the owner set in the app.
    turnoTime: time,
    address: property.address,
    property: property.name,
    type: "Turno Cleaning",
    source: "turno-email",
    turnoProjectId: projectId,
    bedrooms: property.bedrooms,
    bathrooms: property.bathrooms
  });
  return true;
}

// One message per run listing every offer, owner only.
function reportOffers(ctx) {
  if (!ctx.offers || !ctx.offers.length) return;
  ctx.offers.sort(function (a, b) { return a.dateKey < b.dateKey ? -1 : 1; });
  var places = {};
  ctx.offers.forEach(function (o) { places[o.place] = true; });
  var lines = ctx.offers.map(function (o) { return "- " + labelFromKey(o.dateKey) + " · " + o.place; });
  var told = alertOwnerTelegram(
    "Turno offered " + ctx.offers.length + " project" + (ctx.offers.length === 1 ? "" : "s") + " at a house TurnTrack doesn't know",
    lines.join("\n") + "\n\nNot added to the app: Turno hasn't put them on your calendar. " +
    "If they're yours, accept them in Turno and add the house to the property list (" + Object.keys(places).join(", ") + ")."
  );
  // The report is the only thing an offer email turns into, so it is marked
  // read only once the owner has it; otherwise the next run tries again.
  if (!told) {
    Logger.log("offer report not delivered; " + ctx.offers.length + " email(s) left for the next run");
    return;
  }
  ctx.offers.forEach(function (o) { markAsProcessed(o.msgId); });
}

// ---- job creation --------------------------------------------------------

// One cleaning per property per day. Turno re-sends the same notification and
// the copies can land in different threads, so the guard has to be the job
// itself, not the message id. True when it made one, false for a duplicate;
// throws when Firestore refuses the write, so nothing reports a cleaning that
// isn't there.
function createJob(ctx, opts) {
  var key = dedupeKey(opts.property, opts.address);
  for (var i = 0; i < ctx.jobs.length; i++) {
    var j = ctx.jobs[i];
    // Already known by project number - including one Turno cancelled, which
    // must not come back from an older "new project" email.
    if (opts.turnoProjectId && j.turnoProjectId === opts.turnoProjectId) return false;
    var jobKey = j.dateKey || keyFromLabel(j.date);
    if (j.cancelled || jobKey !== opts.dateKey) continue;
    if (dedupeKey(j.property, j.address) === key) return false;
  }

  var fields = {
    date: str(labelFromKey(opts.dateKey)),
    dateKey: str(opts.dateKey),
    // "HH:MM", 24-hour, or null for no set time - the same as the app writes.
    time: opts.time ? str(opts.time) : nul(),
    address: str(opts.address),
    property: str(opts.property || ""),
    type: str(opts.type),
    done: bool(false),
    completedAt: nul(),
    sameDayTurnover: bool(!!opts.sameDay),
    assignedTo: nul(),
    assignedToName: nul(),
    startedAt: nul(),
    cancelled: bool(false),
    cancelledAt: nul(),
    cancelReason: nul(),
    source: str(opts.source),
    createdAt: int(Date.now())
  };
  // Lets the Turno calendar sync track this job when Turno moves or cancels it.
  if (opts.turnoProjectId) fields.turnoProjectId = str(opts.turnoProjectId);
  if (opts.turnoTime) fields.turnoTime = str(opts.turnoTime);
  // The booking's iCal UID: how a date change or cancellation finds this job.
  if (opts.icalUid) fields.icalUid = str(opts.icalUid);
  // A forwarded booking's Airbnb or Vrbo code and check-in day: how its
  // cancellation finds it, and how the stay before it learns it turns over
  // the same day.
  if (opts.airbnbCode) fields.airbnbCode = str(opts.airbnbCode);
  if (opts.vrboCode) fields.vrboCode = str(opts.vrboCode);
  if (opts.checkIn) fields.checkIn = str(opts.checkIn);
  if (opts.bedrooms) fields.bedrooms = int(opts.bedrooms);
  if (opts.bathrooms) fields.bathrooms = { doubleValue: opts.bathrooms };

  var res = UrlFetchApp.fetch(FS + "/jobs", {
    method: "post",
    contentType: "application/json",
    headers: authHeaders(),
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error("create failed for " + opts.dateKey + " at " + (opts.property || opts.address) + ": " +
      code + " " + String(res.getContentText()).slice(0, 200));
  }
  var created = JSON.parse(res.getContentText());
  ctx.jobs.push({
    name: created.name, dateKey: opts.dateKey, address: opts.address, property: opts.property || "",
    turnoProjectId: opts.turnoProjectId || "", source: opts.source, icalUid: opts.icalUid || "",
    airbnbCode: opts.airbnbCode || "", vrboCode: opts.vrboCode || "", checkIn: opts.checkIn || "",
    sameDayTurnover: !!opts.sameDay, done: false, cancelled: false
  });
  Logger.log("created " + opts.dateKey + " - " + opts.address);
  // Each source reports in its own notification (Turno's, or the iCal one).
  var report = opts.changes || ctx.changes;
  if (report) {
    report.created.push({
      dateKey: opts.dateKey,
      property: opts.property || opts.address,
      jobId: String(created.name || "").split("/").pop()
    });
  }
  return true;
}

function dedupeKey(property, address) {
  return String(property || address || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// ---- cancellations -------------------------------------------------------

function scanCancellationEmails(ctx) {
  var threads = GmailApp.search(TURNO_MAIL + ' (subject:cancel OR subject:canceled OR subject:cancelled) ' + SEARCH_WINDOW, 0, MAX_THREADS);
  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    for (var j = 0; j < msgs.length; j++) {
      var id = msgs[j].getId();
      if (isAlreadyProcessed(id)) continue;
      // A cancellation that couldn't be written, or a notice that didn't reach
      // the owner, throws and stays unread for the next run.
      try {
        handleCancellation(ctx, msgs[j]);
        markAsProcessed(id);
      } catch (e) {
        Logger.log("cancellation left for the next run: " + e);
      }
    }
  }
}

function handleCancellation(ctx, msg) {
  var subject = msg.getSubject() || "";
  var text = cleanBody(msg.getBody());
  var nameMatch = subject.match(/at\s+(.+?)\s*$/i);
  var propertyName = nameMatch ? nameMatch[1].replace(/[.\s]+$/, "") : "";
  var property = matchProperty(ctx.properties, propertyName) || matchProperty(ctx.properties, text);

  var startMatch = text.match(START_TIME);
  var dateKey = toDateKey(startMatch ? startMatch[1] : subject);
  if (!dateKey) {
    ownerNotice("Cancellation received", "Couldn't read the date from a Turno cancellation - check the app and your inbox.");
    return;
  }
  if (dateKey < todayKey()) return;
  var idMatch = text.match(/Project\s*#\s*(\d{5,})/i);
  var projectId = idMatch ? idMatch[1] : "";

  var matches = [];
  var alreadyCancelled = false;
  for (var i = 0; i < ctx.jobs.length; i++) {
    var j = ctx.jobs[i];
    if (!j.name || j.dateKey !== dateKey) continue;
    // Project numbers on both sides settle it outright, either way: a
    // different number is a different project, even at the same house on the
    // same day. Only when one side has none does the house decide - and a
    // house this email can't be matched to matches nothing.
    if (projectId && j.turnoProjectId) {
      if (j.turnoProjectId !== projectId) continue;
    } else if (!property || dedupeKey(j.property, j.address) !== dedupeKey(property.name, property.address)) {
      continue;
    }
    if (j.cancelled) { alreadyCancelled = true; continue; }
    if (j.done) continue;
    matches.push(j);
  }
  // The Turno calendar sync (or someone in the app) got there first.
  if (!matches.length && alreadyCancelled) return;

  // Only ever act on an unambiguous match: cancelling the wrong cleaning is
  // worse than asking a human to look.
  if (matches.length === 1) {
    if (!cancelJob(matches[0])) throw new Error("couldn't cancel job " + jobIdOf(matches[0]));
    matches[0].cancelled = true;
    // Reported in the run's single notification alongside any new cleanings.
    if (ctx.changes) {
      ctx.changes.cancelled.push({
        dateKey: dateKey,
        property: matches[0].property || matches[0].address,
        jobId: String(matches[0].name || "").split("/").pop()
      });
    }
    return;
  }
  ownerNotice("Cancellation received",
    "A Turno cancellation for " + labelFromKey(dateKey) + " came in but " +
    (matches.length === 0 ? "no matching cleaning was found" : "more than one cleaning matches") +
    " - take it off in the app yourself.");
}

// True once Firestore has taken it.
function cancelJob(job) {
  return patchDoc(job.name, {
    cancelled: bool(true),
    cancelledAt: int(Date.now()),
    cancelReason: str("Cancelled by host (Turno email)"),
    startedAt: nul()
  });
}

// ---- Airbnb iCal links -----------------------------------------------------

// Some hosts give us their Airbnb calendar's export link (Calendar >
// Availability > Export calendar) instead of making us co-hosts. A house in the
// registry with an icalUrl is read here every run. The feed lists each booking
// as an all-day event from check-in to checkout and a stable UID, so: a booking
// becomes a cleaning on its checkout day, a date change moves it, a booking that
// disappears cancels it - with the same guards as the laptop Airbnb sync. The
// link is private to the host; it lives in the registry, never in this file.

var ICAL_SOURCE = "airbnb-ical";
var ICAL_JOB_TYPE = "Airbnb Turnover";
var ICAL_ALERT_HOURS = 24;
// After a good read a house's feeds are left alone this long. Bookings come
// in days ahead, so hourly is plenty, and it asks Airbnb and Vrbo 4x less.
var ICAL_REFRESH_MINUTES = 60;
// Airbnb refuses Google's servers now and then (429 "too many requests"),
// and any site can have a 5xx or a timeout. None of that means the link is
// bad - the same link answers fine from anywhere else - so it is only
// reported once a house has gone this long without a single good read.
var ICAL_BUSY_ALERT_HOURS = 12;
var ICAL_RETRY_WAIT_MS = 3000;

// "link1 link2" or one per line -> ["link1", "link2"]. A host listed on both
// Airbnb and Vrbo gives us one export link from each.
function icalLinks(raw) {
  return String(raw || "").split(/\s+/).filter(function (s) { return /^https?:\/\//i.test(s); });
}

// Which site a link belongs to, for the owner alert when one stops working.
function icalSite(url) {
  var m = String(url).match(/^https?:\/\/(?:www\.)?([^\/.]+)/i);
  return m ? m[1].charAt(0).toUpperCase() + m[1].slice(1) : "calendar";
}

// Every stay across a house's feeds, one per booking. The plan for the house
// is made from all of them at once: planned one feed at a time, each feed's
// bookings would look missing from the other and get cancelled.
function mergeStays(feeds) {
  var seen = {}, out = [];
  feeds.forEach(function (stays) {
    stays.forEach(function (s) {
      if (seen[s.uid]) return;
      seen[s.uid] = true;
      out.push(s);
    });
  });
  return out;
}

// 429 or a 5xx: the site is busy or limiting Google's servers, not a bad link.
function icalBusyCode(code) {
  return code === 429 || code >= 500;
}

// One calendar link, tried twice when the site is busy (Google may send the
// second try from a different server). Returns { body } on success, or
// { busy, why } - busy means try again later, not busy means the link is bad.
function fetchFeed(url) {
  var last = null;
  for (var attempt = 0; attempt < 2; attempt++) {
    if (attempt) Utilities.sleep(ICAL_RETRY_WAIT_MS);
    var res;
    try {
      res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    } catch (e) {
      last = { busy: true, why: "couldn't be reached: " + String(e).slice(0, 120) };
      continue;
    }
    var code = res.getResponseCode(), body = res.getContentText();
    if (code === 200 && body.indexOf("BEGIN:VCALENDAR") !== -1) return { body: body };
    last = { busy: icalBusyCode(code), why: "answered " + code };
    if (!last.busy) return last;
  }
  return last;
}

// Reads every link for a house. Any link that fails means the whole house is
// skipped this run (null), since a missing feed would look like cancellations.
function readHouseFeeds(house) {
  var feeds = [];
  for (var i = 0; i < house.icalUrls.length; i++) {
    var site = icalSite(house.icalUrls[i]), got = fetchFeed(house.icalUrls[i]);
    if (got.body) {
      feeds.push(parseIcal(got.body));
      continue;
    }
    if (got.busy) icalBusy(house, site, got.why);
    else icalProblem(house, "The " + site + " calendar link " + got.why + ". The host may have reset it - ask them for the new export link.");
    return null;
  }
  return feeds;
}

// True while the last good read of this house is under ICAL_REFRESH_MINUTES old.
function icalReadRecently(house) {
  var okAt = Number(PropertiesService.getScriptProperties().getProperty("icalOkAt:" + house.name) || 0);
  return Date.now() - okAt < ICAL_REFRESH_MINUTES * 60 * 1000;
}

function scanIcalFeeds(ctx) {
  ctx.icalChanges = { created: [], cancelled: [], moved: [], restored: [] };
  var today = todayKey();
  ctx.properties.forEach(function (house) {
    if (!house.icalUrls || !house.icalUrls.length) return;
    if (icalReadRecently(house)) return;
    var feeds = readHouseFeeds(house);
    if (!feeds) return;
    var plan = planIcalHouse(mergeStays(feeds), ctx.jobs, house, today);
    // A half-loaded feed would look exactly like a wave of cancellations.
    if (plan.badRead) {
      icalProblem(house, "The calendar would have cancelled " + plan.cancel.length + " cleanings at once, which looks like a bad read, so nothing was changed.");
      return;
    }
    clearIcalProblem(house);
    try {
      applyIcalPlan(ctx, house, plan, today);
    } catch (e) {
      // Whatever was written before this still goes in the notification.
      Logger.log("ical changes at " + house.name + " stopped part way: " + e);
    }
  });
  var d = buildDigest(ctx, "Bookings", ctx.icalChanges);
  if (d) notifyPhones(d.title, d.body, d.data);
}

// "20261016" (VALUE=DATE) or "20261016T110000Z" -> "2026-10-16". Airbnb writes
// all-day dates, so the first eight digits are the day itself.
function icalDate(value) {
  var m = String(value || "").match(/^(\d{4})(\d{2})(\d{2})/);
  return m ? m[1] + "-" + m[2] + "-" + m[3] : "";
}

// Bookings only: Airbnb also lists dates the host blocked ("Airbnb (Not
// available)"), which are not stays and need no cleaning.
function parseIcal(text) {
  var lines = String(text || "").replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  var out = [], ev = null;
  lines.forEach(function (line) {
    if (line === "BEGIN:VEVENT") { ev = {}; return; }
    if (line === "END:VEVENT") { if (ev) out.push(ev); ev = null; return; }
    if (!ev) return;
    var colon = line.indexOf(":");
    if (colon < 0) return;
    var key = line.slice(0, colon).split(";")[0].toUpperCase();
    var value = line.slice(colon + 1).trim();
    if (key === "DTSTART") ev.checkIn = icalDate(value);
    else if (key === "DTEND") ev.checkOut = icalDate(value);
    else if (key === "UID") ev.uid = value;
    else if (key === "SUMMARY") ev.summary = value;
  });
  return out.filter(function (e) {
    return e.uid && e.checkIn && e.checkOut && e.checkOut > e.checkIn &&
      !/not available|blocked|unavailable/i.test(e.summary || "");
  });
}

// Works out every change for one house before anything is written.
function planIcalHouse(stays, jobs, house, today) {
  var plan = { create: [], move: [], restore: [], cancel: [], flag: [], badRead: false };
  var checkIns = {};
  stays.forEach(function (s) { checkIns[s.checkIn] = true; });

  // One job per booking; a live one beats a cancelled one.
  var byUid = {};
  jobs.forEach(function (j) {
    if (!j.icalUid) return;
    var cur = byUid[j.icalUid];
    if (!cur || (cur.cancelled && !j.cancelled)) byUid[j.icalUid] = j;
  });

  var listed = {};
  stays.forEach(function (s) {
    listed[s.uid] = true;
    if (s.checkOut < today) return;
    var sameDay = !!checkIns[s.checkOut];
    var mine = byUid[s.uid];
    if (!mine) { plan.create.push({ stay: s, sameDay: sameDay }); return; }
    if (mine.cancelled) plan.restore.push({ job: mine, stay: s, sameDay: sameDay });
    else if (mine.dateKey !== s.checkOut) plan.move.push({ job: mine, stay: s, sameDay: sameDay, from: mine.dateKey });
    // Already on the right day, but another stay's check-in can land on or
    // leave this checkout, which flips the Same-day pill and the reminder.
    else if (!mine.done && !!mine.sameDayTurnover !== sameDay) plan.flag.push({ job: mine, sameDay: sameDay });
  });

  // Never cancel a cleaning dated today or earlier: a booking is never
  // cancelled on its own checkout day, so a missing one then is a read gap.
  var upcoming = 0;
  jobs.forEach(function (j) {
    if (j.source !== ICAL_SOURCE || !j.icalUid || j.cancelled || j.done || j.property !== house.name) return;
    if (!(j.dateKey > today)) return;
    upcoming++;
    if (!listed[j.icalUid]) plan.cancel.push(j);
  });
  plan.badRead = plan.cancel.length > 3 && plan.cancel.length >= upcoming / 2;
  return plan;
}

// Every write is checked: a change is reported (and remembered for the rest
// of the run) only once Firestore has taken it. Anything that failed is simply
// planned again on the next run.
function applyIcalPlan(ctx, house, plan, today) {
  var report = ctx.icalChanges;
  plan.create.forEach(function (c) {
    // A cleaning someone already put in for that house and day is tagged
    // with the booking instead of doubled.
    var existing = liveJobAt(ctx, house, c.stay.checkOut);
    if (existing) {
      if (!existing.icalUid && existing.name) {
        var tag = { icalUid: str(c.stay.uid) };
        if (!!existing.sameDayTurnover !== c.sameDay) tag.sameDayTurnover = bool(c.sameDay);
        if (patchDoc(existing.name, tag)) {
          existing.icalUid = c.stay.uid;
          existing.sameDayTurnover = c.sameDay;
        }
      }
      return;
    }
    try {
      createJob(ctx, {
        dateKey: c.stay.checkOut, address: house.address, property: house.name, type: ICAL_JOB_TYPE,
        source: ICAL_SOURCE, icalUid: c.stay.uid, sameDay: c.sameDay,
        bedrooms: house.bedrooms, bathrooms: house.bathrooms, changes: report
      });
    } catch (e) {
      Logger.log("ical " + e);
    }
  });
  plan.move.forEach(function (m) {
    if (!patchDoc(m.job.name, { dateKey: str(m.stay.checkOut), date: str(labelFromKey(m.stay.checkOut)), sameDayTurnover: bool(m.sameDay) })) return;
    report.moved.push({ from: m.from, to: m.stay.checkOut, property: house.name, jobId: jobIdOf(m.job) });
    m.job.dateKey = m.stay.checkOut;
    m.job.sameDayTurnover = m.sameDay;
  });
  plan.restore.forEach(function (r) {
    var restored = patchDoc(r.job.name, {
      cancelled: bool(false), cancelledAt: nul(), cancelReason: nul(),
      dateKey: str(r.stay.checkOut), date: str(labelFromKey(r.stay.checkOut)), sameDayTurnover: bool(r.sameDay)
    });
    if (!restored) return;
    report.restored.push({ dateKey: r.stay.checkOut, property: house.name, jobId: jobIdOf(r.job) });
    r.job.cancelled = false;
    r.job.dateKey = r.stay.checkOut;
    r.job.sameDayTurnover = r.sameDay;
  });
  plan.cancel.forEach(function (j) {
    if (!patchDoc(j.name, { cancelled: bool(true), cancelledAt: int(Date.now()), cancelReason: str("Booking no longer on the host's calendar") })) return;
    report.cancelled.push({ dateKey: j.dateKey, property: house.name, jobId: jobIdOf(j) });
    j.cancelled = true;
  });
  // Only the same-day flag changed: nothing anyone needs a push about.
  plan.flag.forEach(function (f) {
    if (patchDoc(f.job.name, { sameDayTurnover: bool(f.sameDay) })) f.job.sameDayTurnover = f.sameDay;
  });
}

function liveJobAt(ctx, house, dateKey) {
  var key = dedupeKey(house.name, house.address);
  for (var i = 0; i < ctx.jobs.length; i++) {
    var j = ctx.jobs[i];
    if (j.cancelled || (j.dateKey || keyFromLabel(j.date)) !== dateKey) continue;
    if (dedupeKey(j.property, j.address) === key) return j;
  }
  return null;
}

function jobIdOf(job) { return docId(job.name); }

// Partial update of one document, by its full resource name; fields not named
// are left alone. Returns whether Firestore took it. `precondition` is an
// extra query parameter such as currentDocument.updateTime=...
function patchDoc(docName, fields, precondition) {
  var mask = Object.keys(fields).map(function (k) { return "updateMask.fieldPaths=" + k; }).join("&");
  var res = UrlFetchApp.fetch("https://firestore.googleapis.com/v1/" + docName + "?" + mask + (precondition ? "&" + precondition : ""), {
    method: "patch",
    contentType: "application/json",
    headers: authHeaders(),
    payload: JSON.stringify({ fields: fields }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code >= 200 && code < 300) return true;
  Logger.log("patch " + docId(docName) + " failed: " + code + " " + String(res.getContentText()).slice(0, 200));
  return false;
}

// One owner alert per house per day while a feed is broken, so a revoked
// link is noticed without nagging.
function icalProblem(house, message) {
  Logger.log("ical problem at " + house.name + ": " + message);
  var props = PropertiesService.getScriptProperties();
  var key = "icalAlertAt:" + house.name;
  var last = Number(props.getProperty(key) || 0);
  if (Date.now() - last < ICAL_ALERT_HOURS * 3600 * 1000) return;
  if (alertOwnerTelegram("Booking calendar for " + (house.short || house.name) + " isn't working", message + "\n\nNothing changed for that house this time.")) {
    props.setProperty(key, String(Date.now()));
  }
}

// A busy site is only logged until the house has gone ICAL_BUSY_ALERT_HOURS
// without a good read; after that the owner hears once a day.
function icalBusy(house, site, why) {
  Logger.log("ical busy at " + house.name + ": " + site + " " + why);
  var props = PropertiesService.getScriptProperties();
  var key = "icalBusySince:" + house.name;
  var since = Number(props.getProperty(key) || 0);
  if (!since) {
    props.setProperty(key, String(Date.now()));
    return;
  }
  var hours = Math.floor((Date.now() - since) / 3600000);
  if (hours < ICAL_BUSY_ALERT_HOURS) return;
  icalProblem(house, site + " has been turning the calendar check away for " + hours + " hours (it " + why + "). " +
    "The link itself is probably fine and this usually clears up on its own, but new bookings won't show up until it does.");
}

// A good read: clears any alert and busy streak, and starts the refresh wait.
function clearIcalProblem(house) {
  var props = PropertiesService.getScriptProperties();
  ["icalAlertAt:", "icalBusySince:"].forEach(function (prefix) {
    if (props.getProperty(prefix + house.name)) props.deleteProperty(prefix + house.name);
  });
  props.setProperty("icalOkAt:" + house.name, String(Date.now()));
}

// ---- Airbnb and Vrbo emails a host forwards ---------------------------------

// A host who doesn't share an Airbnb calendar link can forward Airbnb's emails
// here instead. Their house in the registry names the address they forward
// from (`forwardsFrom`, set in the app's Houses tab - never in this file, which
// is mirrored into a public repo). Only mail tied to that address counts: a
// forward by hand comes from the host, and a Gmail auto-forward keeps Airbnb
// as the sender but stays addressed to the host. Airbnb mail sent to this
// inbox itself is the owner's own travel and is never read.
//
//   Reservation confirmed - Pat arrives Nov 5   a cleaning on the checkout day
//   Canceled: Reservation HMABCDEF12 for ...     that cleaning cancelled
//   Reservation updated / wants to change        the owner is asked to check:
//                                                these emails carry no dates
//
// Vrbo bookings come the same way (see "Vrbo" below), and every booking or
// cancellation that lands gets the host a short "Got it" email back.

var FORWARD_WINDOW = "newer_than:60d";
// A change notice older than this is history by the time it's read.
var FORWARD_NOTICE_DAYS = 3;

// What differs between the two sites a host can forward from. The booking's
// code goes in its own field, which is how a cancellation finds the cleaning.
var AIRBNB = {
  label: "Airbnb", source: "airbnb-email", type: ICAL_JOB_TYPE, codeField: "airbnbCode",
  codeName: "confirmation code", nickname: "its Airbnb listing name", changes: "forwardChanges"
};
var VRBO = {
  label: "Vrbo", source: "vrbo-email", type: "Vrbo Turnover", codeField: "vrboCode",
  codeName: "reservation ID", nickname: "its Vrbo property number (like #1234567)", changes: "vrboChanges"
};

// Airbnb writes "Check-in Sun, May 31 3:00 PM Checkout Thu, Jun 4 11:00 AM"
// and "Confirmation code HMABCDEF12". The labels are capitalised; the
// lowercase "check-in details" in the greeting must not match.
var CHECK_IN = /Check[-‐‑ ]?in\s*:?\s*((?:[A-Za-z]{3,9},?\s+)?[A-Za-z]{3,9}\.?\s+\d{1,2}(?:,?\s+\d{4})?)/;
var CHECK_OUT = /Check[-‐‑ ]?out\s*:?\s*((?:[A-Za-z]{3,9},?\s+)?[A-Za-z]{3,9}\.?\s+\d{1,2}(?:,?\s+\d{4})?)/;
var CONFIRMATION_CODE = /Confirmation code\s*:?\s*(HM[A-Z0-9]{6,10})\b/;
// "Reservation HMZYXWVU98 for May 24 – 31, 2026" or "... for May 30 – Jun 2, 2026"
var CANCELLED_STAY = /[Rr]eservation\s+(HM[A-Z0-9]{6,10})\s+for\s+([A-Za-z]{3,9})\.?\s+(\d{1,2})\s*[-–—]\s*(?:([A-Za-z]{3,9})\.?\s+)?(\d{1,2})(?:,?\s*(\d{4}))?/;

// Mail a host forwarded before receipts existed - Vrbo bookings most of all,
// which were dropped unread until Nov 2026 - was marked done without one. The
// first run after this key is missing reads every forwarded email again:
// bookings and cancellations already in are recognised by their code, and
// each gets its receipt.
var FORWARD_RECHECK_KEY = "forwardRecheckAt";

function scanForwardedAirbnb(ctx) {
  ctx.forwardChanges = { created: [], cancelled: [] };
  ctx.vrboChanges = { created: [], cancelled: [] };
  var houses = ctx.properties.filter(function (h) { return h.forwardsFrom && h.forwardsFrom.length > 0; });
  if (!houses.length) return;
  var who = [];
  houses.forEach(function (h) {
    h.forwardsFrom.forEach(function (a) { if (who.indexOf(a) === -1) who.push(a); });
  });
  ctx.forwardHosts = who;
  var props = PropertiesService.getScriptProperties();
  var recheck = !props.getProperty(FORWARD_RECHECK_KEY);
  var failed = false;
  var list = who.join(" OR ");
  var threads = GmailApp.search("(from:(" + list + ") OR to:(" + list + ")) -from:me in:anywhere -in:trash " + FORWARD_WINDOW, 0, MAX_THREADS);
  for (var i = 0; i < threads.length; i++) {
    var msgs = threads[i].getMessages();
    for (var j = 0; j < msgs.length; j++) {
      var id = msgs[j].getId();
      if (!recheck && isAlreadyProcessed(id)) continue;
      try {
        if (handleForwardedAirbnb(ctx, houses, msgs[j])) markAsProcessed(id);
      } catch (e) {
        failed = true;
        Logger.log("forwarded email left for the next run: " + e);
      }
    }
  }
  if (recheck && !failed) props.setProperty(FORWARD_RECHECK_KEY, String(Date.now()));
  [AIRBNB, VRBO].forEach(function (p) {
    var d = buildDigest(ctx, p.label, ctx[p.changes]);
    if (d) notifyPhones(d.title, d.body, d.data);
  });
}

// True when the message is finished with; false to try it again next run (an
// owner alert that didn't go out). Throws when a write fails, which also
// leaves it for the next run.
function handleForwardedAirbnb(ctx, houses, msg) {
  var mine = forwardedFor(houses, msg.getFrom(), msg.getTo() + "," + (msg.getCc() || ""));
  if (!mine.length) return true;
  var plain = String(msg.getPlainBody() || "");
  var text = cleanBody(msg.getBody()) + " " + plain.replace(/\s+/g, " ");
  var subject = stripForward(msg.getSubject());
  if (isVrboMail(subject, text)) return handleForwardedVrbo(ctx, mine, msg, subject, text, plain);
  var kind = /airbnb/i.test(text) ? airbnbKind(subject, text) : "";
  if (!kind) return unreadForward(mine, msg, subject, plain);
  var house = pickHouse(mine, listingTitle(plain), text);
  if (kind === "booking") return forwardedBooking(ctx, house, msg, parseAirbnbBooking(text), AIRBNB);
  if (kind === "cancel") return forwardedCancel(ctx, house, msg, parseAirbnbCancel(subject, text), AIRBNB);
  return forwardedChange(house, msg, subject, AIRBNB);
}

// Something the host wrote that isn't a booking email the code can read: an
// owner stay, a date change in their own words, a question. A missed one is a
// missed cleaning, so the owner is told to read it. Airbnb's and Vrbo's own
// mail (reminders, payouts, reviews) that reaches us by auto-forward isn't the
// host writing, and stays quiet.
function unreadForward(houses, msg, subject, plain) {
  var hosts = [];
  houses.forEach(function (h) { h.forwardsFrom.forEach(function (a) { if (hosts.indexOf(a) === -1) hosts.push(a); }); });
  var fromHost = forwardAddresses(msg.getFrom()).some(function (a) { return hosts.indexOf(a) !== -1; });
  if (!fromHost) return true;
  var where = houses.length === 1 ? houses[0].name : houses[0].name + " and " + (houses.length - 1) + " more house" + (houses.length === 2 ? "" : "s");
  // The host's own words come first in what they send.
  var said = String(plain || "").replace(/\s+/g, " ").trim().slice(0, 160);
  return alertOwnerTelegram("Email from a host to read",
    "\"" + (subject || "(no subject)") + "\" came from the host of " + where + ". It isn't a booking email the app can read. " +
    "If it's about a cleaning, add it in the app and reply to them." + (said ? "\n\n" + said : ""));
}

// "Pat <pat@example.com>, lee@example.com" -> ["pat@example.com", "lee@example.com"]
function forwardAddresses(raw) {
  return String(raw || "").toLowerCase().match(/[^\s,;<>"']+@[^\s,;<>"']+/g) || [];
}

// The houses whose host this message came through: sent by them (a forward by
// hand), or sent by Airbnb or Vrbo to them (an auto-forward keeps both headers).
function forwardedFor(houses, from, to) {
  var sender = forwardAddresses(from), recipients = forwardAddresses(to);
  var fromSite = sender.some(function (a) { return /[@.](?:airbnb\.com|vrbo\.com|homeaway\.com)$/.test(a); });
  return houses.filter(function (h) {
    return h.forwardsFrom.some(function (a) {
      return sender.indexOf(a) !== -1 || (fromSite && recipients.indexOf(a) !== -1);
    });
  });
}

// "Fwd: FW: Reservation confirmed - ..." -> "Reservation confirmed - ..."
function stripForward(subject) {
  return String(subject || "").replace(/^(?:\s*fwd?\s*:\s*)+/i, "").trim();
}

// "booking", "cancel", "change", or "" for the rest (reminders, payouts,
// reviews). Booking emails mention "canceling this reservation" in their
// policy text, so a cancellation needs Airbnb's own wording with a code.
function airbnbKind(subject, text) {
  if (/^Cancell?ed\b/i.test(subject) || /(?:had to|has) cancel(?:l?ed)?\s+(?:the\s+)?reservation\s+HM[A-Z0-9]{6,10}/i.test(text)) return "cancel";
  if (/^Reservation confirmed/i.test(subject) || /New booking confirmed/i.test(text)) return "booking";
  if (/^Reservation (?:updated|altered|changed)|wants to change (?:their|the) reservation/i.test(subject) ||
      /reservation with .{1,40}? has been updated|wants to change (?:their|the) reservation/i.test(text)) return "change";
  return "";
}

// The dates and code of a "Reservation confirmed" email, or null when any of
// them is missing. Airbnb leaves the year off ("Sun, May 31").
function parseAirbnbBooking(text) {
  var t = String(text || "");
  var inM = t.match(CHECK_IN), outM = t.match(CHECK_OUT), codeM = t.match(CONFIRMATION_CODE);
  if (!inM || !outM || !codeM) return null;
  var checkIn = toDateKey(inM[1]), checkOut = toDateKey(outM[1]);
  if (!checkIn || !checkOut) return null;
  // A stay over New Year checks out in the year after it checks in.
  if (checkOut <= checkIn && !/\d{4}/.test(outM[1])) checkOut = (Number(checkOut.slice(0, 4)) + 1) + checkOut.slice(4);
  if (checkOut <= checkIn) return null;
  return { code: codeM[1], checkIn: checkIn, checkOut: checkOut };
}

// The code and stay of a cancellation, from the subject or else the body
// ("your guest had to cancel reservation HM... for May 24 – 31"). Dates are
// "" when only the code could be read.
function parseAirbnbCancel(subject, text) {
  var m = String(subject || "").match(CANCELLED_STAY) || String(text || "").match(CANCELLED_STAY);
  if (!m) {
    var c = String(text || "").match(/[Rr]eservation\s+(HM[A-Z0-9]{6,10})\b/);
    return c ? { code: c[1], checkIn: "", checkOut: "" } : null;
  }
  var year = m[6] ? ", " + m[6] : "";
  var checkIn = toDateKey(m[2] + " " + m[3] + year);
  var checkOut = toDateKey((m[4] || m[2]) + " " + m[5] + year);
  // "Dec 30 – Jan 2, 2027": the year written is the checkout's.
  if (checkIn && checkOut && checkIn > checkOut) checkIn = (Number(checkIn.slice(0, 4)) - 1) + checkIn.slice(4);
  return { code: m[1], checkIn: checkIn, checkOut: checkOut };
}

// The listing's name: the line above the room type ("Entire home/apt") in the
// plain-text email, or "" when that layout isn't there.
function listingTitle(plain) {
  var lines = String(plain || "").split(/\r?\n/)
    .map(function (l) { return l.replace(/^>+\s*/, "").trim(); })
    .filter(function (l) { return l; });
  for (var i = 1; i < lines.length; i++) {
    if (/^(?:Entire\b|Private room|Shared room|Room in\b|Hotel room)/i.test(lines[i])) return lines[i - 1];
  }
  return "";
}

// Which of the host's houses an email is about: by name or nickname, in the
// listing's name first and then anywhere in it. A host with one house needs
// no match - their listing title is often not what we call the house.
function pickHouse(houses, title, text) {
  return matchProperty(houses, title) || matchProperty(houses, text) || (houses.length === 1 ? houses[0] : null);
}

function jobWithCode(ctx, code) {
  var found = null;
  for (var i = 0; i < ctx.jobs.length; i++) {
    var j = ctx.jobs[i];
    if (j.airbnbCode !== code && j.vrboCode !== code) continue;
    if (!found || (found.cancelled && !j.cancelled)) found = j;
  }
  return found;
}

function forwardedBooking(ctx, house, msg, b, p) {
  var subject = stripForward(msg.getSubject());
  if (!b) {
    return alertOwnerTelegram("Couldn't read a forwarded " + p.label + " booking",
      "\"" + subject + "\" came in, but its dates or " + p.codeName + " weren't there. Add the cleaning in the app yourself.");
  }
  if (b.checkOut < todayKey()) return true;
  if (!house) {
    return alertOwnerTelegram("Forwarded " + p.label + " booking for an unknown house",
      "A booking checking out " + labelFromKey(b.checkOut) + " came in, but it isn't clear which of the host's houses it's for. " +
      "Add the cleaning in the app, and give the house " + p.nickname + " as a nickname.");
  }
  // Already scheduled - or cancelled since, which an older email mustn't undo.
  var known = jobWithCode(ctx, b.code);
  if (known) return confirmReceipt(ctx, msg, known);

  var key = dedupeKey(house.name, house.address);
  var sameDay = ctx.jobs.some(function (j) {
    return !j.cancelled && j.checkIn === b.checkOut && dedupeKey(j.property, j.address) === key;
  });
  // A cleaning someone already put in for that house and day is tagged with
  // the booking instead of doubled.
  var existing = liveJobAt(ctx, house, b.checkOut);
  if (existing) {
    if (!existing.airbnbCode && !existing.vrboCode && existing.name) {
      var tag = { checkIn: str(b.checkIn) };
      tag[p.codeField] = str(b.code);
      if (!patchDoc(existing.name, tag)) throw new Error("couldn't tag job " + jobIdOf(existing));
      existing[p.codeField] = b.code;
      existing.checkIn = b.checkIn;
    }
  } else {
    var opts = {
      dateKey: b.checkOut, address: house.address, property: house.name, type: p.type, source: p.source,
      checkIn: b.checkIn, sameDay: sameDay, bedrooms: house.bedrooms, bathrooms: house.bathrooms, changes: ctx[p.changes]
    };
    opts[p.codeField] = b.code;
    createJob(ctx, opts);
  }
  // The guest before this one now leaves the day this one arrives.
  var before = liveJobAt(ctx, house, b.checkIn);
  if (before && before.name && !before.done && !before.sameDayTurnover && patchDoc(before.name, { sameDayTurnover: bool(true) })) {
    before.sameDayTurnover = true;
  }
  return confirmReceipt(ctx, msg, { property: house.name, address: house.address, dateKey: b.checkOut });
}

function forwardedCancel(ctx, house, msg, c, p) {
  var subject = stripForward(msg.getSubject());
  if (!c) {
    return alertOwnerTelegram(p.label + " cancellation forwarded",
      "\"" + subject + "\" came in, but which booking it cancels couldn't be read. Take the cleaning off in the app yourself.");
  }
  if (c.checkOut && c.checkOut < todayKey()) return true;
  var job = jobWithCode(ctx, c.code);
  // A booking from before the host started forwarding has no code on its
  // cleaning; then the house and checkout day find it.
  if (!job && house && c.checkOut) {
    var at = liveJobAt(ctx, house, c.checkOut);
    if (at && !at.airbnbCode && !at.vrboCode) job = at;
  }
  if (!job) {
    return alertOwnerTelegram(p.label + " cancellation forwarded",
      "Reservation " + c.code + (c.checkOut ? " (checkout " + labelFromKey(c.checkOut) + ")" : "") +
      " was cancelled, but no matching cleaning was found, so nothing changed. Check the app.");
  }
  if (job.cancelled || job.done) return confirmReceipt(ctx, msg, job);
  var fields = {
    cancelled: bool(true), cancelledAt: int(Date.now()), cancelReason: str("Guest cancelled on " + p.label + " (forwarded email)"), startedAt: nul()
  };
  if (!patchDoc(job.name, fields)) throw new Error("couldn't cancel job " + jobIdOf(job));
  job.cancelled = true;
  ctx[p.changes].cancelled.push({ dateKey: job.dateKey, property: job.property || job.address, jobId: jobIdOf(job) });
  clearSameDayBefore(ctx, job, job.checkIn || c.checkIn);
  return confirmReceipt(ctx, msg, job);
}

// The stay before a cancelled one no longer turns over the same day, unless
// another booking still arrives then. Only a flag this code set is undone.
function clearSameDayBefore(ctx, job, arrival) {
  if (!arrival) return;
  var where = { name: job.property, address: job.address };
  var key = dedupeKey(where.name, where.address);
  var stillArriving = ctx.jobs.some(function (j) {
    return !j.cancelled && j.checkIn === arrival && dedupeKey(j.property, j.address) === key;
  });
  var before = liveJobAt(ctx, where, arrival);
  var forwarded = before && (before.source === AIRBNB.source || before.source === VRBO.source);
  if (forwarded && !stillArriving && before.sameDayTurnover && !before.done && patchDoc(before.name, { sameDayTurnover: bool(false) })) {
    before.sameDayTurnover = false;
  }
}

// Airbnb's change emails ("Reservation updated", "Pat wants to change their
// reservation") don't say the new dates, so a person has to look. Vrbo's
// haven't been seen yet, so they go to a person too.
function forwardedChange(house, msg, subject, p) {
  if (Date.now() - msg.getDate().getTime() > FORWARD_NOTICE_DAYS * 86400000) return true;
  var where = house ? house.short || house.name : "a forwarding host's house";
  var why = p === AIRBNB ? "Airbnb doesn't put the new dates in that email, so nothing was moved. " : "Nothing was moved automatically. ";
  return alertOwnerTelegram(p.label + " booking changed at " + where,
    "\"" + subject + "\" came in. " + why + "Check the cleanings for " + where + " in the app.");
}

// ---- Vrbo -----------------------------------------------------------------

// Vrbo's confirmation, as a host forwards it (Nov 2026):
//   Instant Booking from Pat Example: Feb 22 - Mar 5, 2027 - Vrbo #1234567
//   Your booking is confirmed ... Property #1234567 ... Reservation ID
//   HA-ABC123 ... Dates Feb 22 - Mar 5, 2027, 11 nights
// The property number (#1234567) works as a house nickname. No Vrbo
// cancellation or change had been seen when this was written, so a
// cancellation is anything with "cancel" in its subject, found by its
// reservation ID; whatever doesn't fit goes to the owner rather than guessed at.

var VRBO_CODE = /\b(HA-[A-Z0-9]{5,10})\b/;
// "Feb 22 - Mar 5, 2027", "Feb 4 - 8, 2027", "Dec 28, 2026 - Jan 3, 2027",
// with Vrbo's ", 11 nights" when it follows.
var VRBO_STAY = /([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?\s*[-–—]\s*(?:([A-Za-z]{3,9})\.?\s+)?(\d{1,2}),?\s+(\d{4})(?:,?\s*(\d{1,3})\s+nights?)?/;

// A Vrbo email, not an Airbnb one that happens to mention Vrbo.
function isVrboMail(subject, text) {
  var all = subject + " " + text;
  if (!/\bvrbo\b|homeaway/i.test(all)) return false;
  return !/airbnb/i.test(all) || VRBO_CODE.test(all);
}

// "booking", "cancel", "change", or "" for the rest (guest messages, payment
// reminders, reviews). A booking request isn't a booking until it's accepted.
function vrboKind(subject, text) {
  if (/cancel/i.test(subject)) return "cancel";
  if (/Your booking is confirmed/i.test(text) || /^(?:Instant Booking|Booking|Reservation) (?:from|confirmed)\b/i.test(subject)) return "booking";
  if (/\b(?:chang|alter|modif|updat)/i.test(subject)) return "change";
  return "";
}

function handleForwardedVrbo(ctx, mine, msg, subject, text, plain) {
  var kind = vrboKind(subject, text);
  if (!kind) return unreadForward(mine, msg, subject, plain || text);
  var house = pickHouse(mine, "", subject + " " + text);
  if (kind === "booking") return forwardedBooking(ctx, house, msg, parseVrboBooking(subject, text), VRBO);
  if (kind === "cancel") return forwardedCancel(ctx, house, msg, parseVrboCancel(subject, text), VRBO);
  return forwardedChange(house, msg, subject, VRBO);
}

// The stay in `text`: the "Dates" line first, since the body has other dates
// in it (payment due dates). Null when nothing reads.
function vrboStay(subject, text) {
  var t = String(text || "");
  var at = t.search(/\bDates\b/);
  var m = (at !== -1 ? t.slice(at, at + 80).match(VRBO_STAY) : null) || String(subject || "").match(VRBO_STAY);
  if (!m) return null;
  var checkOut = toDateKey((m[4] || m[1]) + " " + m[5] + ", " + m[6]);
  var checkIn = toDateKey(m[1] + " " + m[2] + ", " + (m[3] || m[6]));
  if (!checkIn || !checkOut) return null;
  // "Dec 28 - Jan 3, 2027": the year written is the checkout's.
  if (checkIn > checkOut && !m[3]) checkIn = (Number(checkIn.slice(0, 4)) - 1) + checkIn.slice(4);
  if (checkIn >= checkOut) return null;
  // The night count, when it's there, has to agree: a misread is worse than none.
  if (m[7] && nightsBetween(checkIn, checkOut) !== Number(m[7])) return null;
  return { checkIn: checkIn, checkOut: checkOut };
}

function nightsBetween(fromKey, toKey) {
  var a = fromKey.split("-"), b = toKey.split("-");
  return Math.round((Date.UTC(+b[0], +b[1] - 1, +b[2]) - Date.UTC(+a[0], +a[1] - 1, +a[2])) / 86400000);
}

function parseVrboBooking(subject, text) {
  var codeM = String(text || "").match(/Reservation ID\s*:?\s*(HA-[A-Z0-9]{5,10})\b/i) || (subject + " " + text).match(VRBO_CODE);
  var stay = vrboStay(subject, text);
  if (!codeM || !stay) return null;
  return { code: codeM[1], checkIn: stay.checkIn, checkOut: stay.checkOut };
}

function parseVrboCancel(subject, text) {
  var codeM = (subject + " " + text).match(VRBO_CODE);
  if (!codeM) return null;
  var stay = vrboStay(subject, text);
  return { code: codeM[1], checkIn: stay ? stay.checkIn : "", checkOut: stay ? stay.checkOut : "" };
}

// ---- receipts ---------------------------------------------------------------

// The first forwarding host asked on Nov 11 2026 for an email back for every
// booking they send. Each booking or cancellation gets one once the app
// has it: a forward by hand is answered in its own thread; an auto-forward came
// from Airbnb or Vrbo, so the host is written to directly. Sent once per email,
// remembered beside the processed ids.
var RECEIPT_TEXT = "Got it, thanks!";

function confirmReceipt(ctx, msg, job) {
  var key = "receipt:" + msg.getId();
  if (isAlreadyProcessed(key)) return true;
  var hosts = ctx.forwardHosts || [];
  var sender = forwardAddresses(msg.getFrom()).filter(function (a) { return hosts.indexOf(a) !== -1; });
  var recipient = forwardAddresses(msg.getTo() + "," + (msg.getCc() || "")).filter(function (a) { return hosts.indexOf(a) !== -1; });
  var text = receiptText(job);
  try {
    if (sender.length) msg.reply(text);
    else if (recipient.length) GmailApp.sendEmail(recipient[0], "Re: " + stripForward(msg.getSubject()), text);
    else return true;
  } catch (e) {
    Logger.log("receipt not sent: " + e);
    return alertOwnerTelegram("Couldn't email the host back",
      "\"" + stripForward(msg.getSubject()) + "\" is handled in the app, but the confirmation email to the host didn't send. Reply to them yourself.");
  }
  markAsProcessed(key);
  return true;
}

// Seven identical replies landing at once couldn't be told apart (Nov 11 2026),
// so each one names the house and the cleaning day it's about.
function receiptText(job) {
  var house = job && (job.property || job.address);
  var day = job && (job.dateKey || keyFromLabel(job.date));
  if (!house || !day || job.done) return RECEIPT_TEXT;
  var label = labelFromKey(day).replace(/ (\d{4})$/, ", $1");
  if (job.cancelled) return RECEIPT_TEXT + " The " + house + " cleaning on " + label + " is cancelled.";
  return RECEIPT_TEXT + " The " + house + " cleaning is on the schedule for " + label + ".";
}

// ---- processed message ids ----------------------------------------------

// Script Properties has a hard total size cap. The old version stored one
// property per message id and would eventually fill it and start failing
// silently, so keep a rolling window in a single key instead.
var PROCESSED_KEY = "processedIds";
var PROCESSED_MAX = 500;
var processedCache = null;

function processedIds() {
  if (processedCache) return processedCache;
  var raw = PropertiesService.getScriptProperties().getProperty(PROCESSED_KEY);
  processedCache = raw ? raw.split(",") : [];
  return processedCache;
}

function isAlreadyProcessed(id) {
  return processedIds().indexOf(id) !== -1;
}

function markAsProcessed(id) {
  var ids = processedIds();
  // A forwarded email read again (FORWARD_RECHECK_KEY) is already listed.
  if (ids.indexOf(id) !== -1) return;
  ids.push(id);
  if (ids.length > PROCESSED_MAX) ids = ids.slice(ids.length - PROCESSED_MAX);
  processedCache = ids;
  PropertiesService.getScriptProperties().setProperty(PROCESSED_KEY, ids.join(","));
}

// Run once by hand after pasting this file: clears the old per-message keys so
// the fixed parser re-reads recent Turno mail and picks up every cleaning the
// thread bug skipped. Existing cleanings are protected by createJob's
// duplicate check.
function resetProcessed() {
  // Script Properties also hold the Telegram credentials and the watchdog's
  // last-alert stamp, so this clears the processed-id keys ONLY. It used to
  // call deleteAllProperties(), which would silently kill alerting.
  var props = PropertiesService.getScriptProperties();
  var keep = { TELEGRAM_BOT_TOKEN: 1, TELEGRAM_CHAT_ID: 1, airbnbStaleAlertAt: 1 };
  var all = props.getProperties();
  var removed = 0;
  for (var k in all) {
    if (keep[k]) continue;
    props.deleteProperty(k);
    removed++;
  }
  processedCache = null;
  Logger.log("cleared " + removed + " processed-id keys - next scan re-reads " + SEARCH_WINDOW);
}

// ---- Firestore auth --------------------------------------------------------
function idToken() {
  if (cachedIdToken) return cachedIdToken; // one run is far shorter than the hour a token lasts
  var res = UrlFetchApp.fetch(
    "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=" + WEB_API_KEY,
    { method: "post", contentType: "application/json", payload: JSON.stringify({ returnSecureToken: true }), muteHttpExceptions: true }
  );
  if (res.getResponseCode() >= 300) throw new Error("anonymous sign-in failed: " + res.getContentText());
  cachedIdToken = JSON.parse(res.getContentText()).idToken;
  return cachedIdToken;
}

function authHeaders() {
  return { Authorization: "Bearer " + idToken() };
}

// ---- the "what changed" notification -------------------------------------
//
// Same format as the Airbnb sync's notification (AirbnbSync/lib/digest.js).
// Keep the two in step:
//
//   Turno: 2 new, 1 cancelled
//   New · Tue, Dec 8 · Camina Plata
//   Cancelled · Fri, Oct 30 · Castle Rock

var DIGEST_MAX_LINES = 6;

function shortDate(key) {
  var p = String(key).split("-");
  var d = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  return DAY_LABELS[d.getDay()] + ", " + MONTH_LABELS[d.getMonth()] + " " + d.getDate();
}

// The registry's `short` wins; otherwise the part after "·", cut at ":".
function shortName(ctx, name) {
  for (var i = 0; i < ctx.properties.length; i++) {
    if (ctx.properties[i].name === name && ctx.properties[i].short) return ctx.properties[i].short;
  }
  var s = String(name || "");
  if (s.indexOf("·") !== -1) s = s.split("·").pop();
  if (s.indexOf(":") !== -1) s = s.split(":")[0];
  s = s.replace(/^\s+|\s+$/g, "");
  if (s.length > 24) s = s.slice(0, 23).replace(/\s+$/, "") + "…";
  return s || "Cleaning";
}

function buildDigest(ctx, source, changes) {
  var rows = [];
  changes.created.forEach(function (c) {
    rows.push({ when: c.dateKey, jobId: c.jobId, text: "New · " + shortDate(c.dateKey) + " · " + shortName(ctx, c.property) });
  });
  changes.cancelled.forEach(function (c) {
    rows.push({ when: c.dateKey, jobId: c.jobId, text: "Cancelled · " + shortDate(c.dateKey) + " · " + shortName(ctx, c.property) });
  });
  // Only the iCal feeds move or restore cleanings; Turno passes neither list.
  var moved = changes.moved || [], restored = changes.restored || [];
  moved.forEach(function (c) {
    rows.push({ when: c.to, jobId: c.jobId, text: "Moved · " + shortName(ctx, c.property) + " · " + shortDate(c.from) + " → " + shortDate(c.to) });
  });
  restored.forEach(function (c) {
    rows.push({ when: c.dateKey, jobId: c.jobId, text: "Back on · " + shortDate(c.dateKey) + " · " + shortName(ctx, c.property) });
  });
  if (!rows.length) return null;
  rows.sort(function (a, b) { return a.when < b.when ? -1 : a.when > b.when ? 1 : 0; });

  var parts = [];
  if (changes.created.length) parts.push(changes.created.length + " new");
  if (restored.length) parts.push(restored.length + " back on");
  if (moved.length) parts.push(moved.length + " moved");
  if (changes.cancelled.length) parts.push(changes.cancelled.length + " cancelled");
  var title = rows.length === 1 && changes.created.length === 1
    ? source + ": new cleaning"
    : source + ": " + parts.join(", ");

  var lines = rows.slice(0, DIGEST_MAX_LINES).map(function (r) { return r.text; });
  var extra = rows.length - DIGEST_MAX_LINES;
  if (extra > 0) lines.push("+" + extra + " more change" + (extra === 1 ? "" : "s") + " in the app");

  // A single change opens straight to that job when tapped.
  var data = rows.length === 1 && rows[0].jobId ? { jobId: rows[0].jobId } : {};
  return { title: title, body: lines.join("\n"), data: data };
}

function sendDigest(ctx) {
  var d = buildDigest(ctx, "Turno", ctx.changes);
  if (d) notifyPhones(d.title, d.body, d.data);
}

// ---- push ----------------------------------------------------------------
//
// Who hears about cleanings: phones signed in as the owner, and phones signed
// in as a cleaner who is still on the team (an /employees record whose active
// isn't false). Every other device record - an old phone, a former cleaner -
// is skipped. The legacy /pushTokens list is not read at all: it can't say
// whose phone a token belongs to.

var EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
var recipientsCache = null; // loaded with the run's context (loadContext)

function loadRecipients() {
  var active = {};
  fsList("employees").forEach(function (d) {
    var f = d.fields || {};
    if (!(f.active && f.active.booleanValue === false)) active[docId(d.name)] = true;
  });
  var out = [];
  fsList("devices").forEach(function (d) {
    var f = d.fields || {};
    var token = f.pushToken && f.pushToken.stringValue;
    var owner = !!(f.role && f.role.stringValue === "owner");
    var employeeId = f.employeeId && f.employeeId.stringValue;
    if (!token || !(owner || (employeeId && active[employeeId]))) return;
    out.push({ device: d.name, updateTime: d.updateTime || "", token: token, owner: owner });
  });
  return out;
}

function pushRecipients() {
  if (!recipientsCache) recipientsCache = loadRecipients();
  return recipientsCache;
}

// `data` rides along with the push; { jobId } makes tapping it open that job.
// Returns how many phones Expo accepted it for.
function notifyPhones(title, body, data) {
  return sendPush(pushRecipients(), title, body, data);
}

// Owner phones only: anything the crew can't act on.
function pushToOwnerDevices(title, body) {
  var owners = pushRecipients().filter(function (r) { return r.owner; });
  if (!owners.length) {
    Logger.log("no owner device has a push token; not delivered: " + title);
    return false;
  }
  var sent = sendPush(owners, title, body);
  if (sent) Logger.log("alerted " + sent + " owner device(s)");
  return sent > 0;
}

// For an email that only turns into a notice: throwing keeps it unread, so the
// next run tries again rather than the owner never hearing.
function ownerNotice(title, body) {
  if (!pushToOwnerDevices(title, body)) throw new Error("owner notice not delivered: " + title);
}

function sendPush(recipients, title, body, data) {
  var byToken = {}, tokens = [];
  recipients.forEach(function (r) {
    if (!r.token) return; // cleared earlier this run (DeviceNotRegistered)
    if (!byToken[r.token]) { byToken[r.token] = []; tokens.push(r.token); }
    byToken[r.token].push(r);
  });
  if (!tokens.length) return 0;
  var messages = tokens.map(function (t) {
    // "default" is the Android channel the app creates; Android holds
    // normal-priority pushes while the phone dozes.
    return { to: t, title: title, body: body, sound: "default", channelId: "default", priority: "high", data: data || {} };
  });
  var res = UrlFetchApp.fetch(EXPO_PUSH_URL, {
    method: "post",
    contentType: "application/json",
    headers: { Accept: "application/json" },
    payload: JSON.stringify(messages),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    Logger.log("push failed: " + code + " " + String(res.getContentText()).slice(0, 200));
    return 0;
  }
  // Expo answers 200 even when single messages fail; its tickets, in message
  // order, say which.
  var tickets = expoTickets(res.getContentText());
  if (!tickets) {
    Logger.log("push answer had no tickets; counting all " + tokens.length + " as sent");
    return tokens.length;
  }
  var accepted = 0;
  tokens.forEach(function (t, i) {
    var ticket = tickets[i] || {};
    if (ticket.status === "ok") { accepted++; return; }
    var error = (ticket.details && ticket.details.error) || "";
    var devices = byToken[t].map(function (r) { return docId(r.device); }).join(", ");
    Logger.log("push not accepted for " + devices + ": " + error + " " + (ticket.message || ""));
    if (error === "DeviceNotRegistered") byToken[t].forEach(forgetPushToken);
  });
  return accepted;
}

function expoTickets(text) {
  try {
    var data = JSON.parse(text).data;
    return Array.isArray(data) ? data : null;
  } catch (e) {
    return null;
  }
}

// Expo says this phone's token is dead (the app was removed, or the token was
// replaced). Clearing it stops every later push trying it; the app saves a new
// one when it next registers. The precondition skips a device record that has
// changed since it was read - it may already hold a new, working token.
function forgetPushToken(r) {
  var when = r.updateTime ? "currentDocument.updateTime=" + encodeURIComponent(r.updateTime) : "currentDocument.exists=true";
  var cleared = patchDoc(r.device, {
    pushToken: nul(),
    pushError: str("Expo no longer accepts this phone's push token (DeviceNotRegistered)."),
    pushErrorAt: int(Date.now())
  }, when);
  if (cleared) Logger.log("cleared the dead push token on " + docId(r.device));
  r.token = "";
}

function testPush() {
  Logger.log("accepted by " + notifyPhones("TurnTrack test", "Push notifications are working.") + " phone(s)");
}

// ---- Airbnb sync watchdog ------------------------------------------------
//
// The Airbnb calendar sync runs on Mason's PC (C:\Users\mason\AirbnbSync),
// every 3 hours, and alerts on its own when a run fails. It cannot alert when
// it never runs at all - PC off, task deleted, Windows logged out. This runs
// in Google's cloud instead, so it notices exactly that case.
//
// The sync stamps settings/airbnbSync on every run; silence here means the
// Airbnb cleanings have quietly stopped arriving.

var AIRBNB_STALE_HOURS = 4;    // sync runs every 3h, so this is one missed run
var AIRBNB_REALERT_HOURS = 24; // do not nag daily forever

function checkAirbnbSync() {
  var doc = fsGet("/settings/airbnbSync");
  var f = (doc && doc.fields) || {};
  var lastSuccess = f.lastSuccessAt ? Number(f.lastSuccessAt.integerValue) : 0;
  var lastRun = f.lastRunAt ? Number(f.lastRunAt.integerValue) : 0;
  var ageHours = lastSuccess ? (Date.now() - lastSuccess) / 3600000 : null;

  if (ageHours !== null && ageHours < AIRBNB_STALE_HOURS) return;
  // Still running on schedule but every run fails: the laptop is fine, the
  // sync itself is broken (signed out of Airbnb, Airbnb changed something).
  var failing = lastRun > lastSuccess && (Date.now() - lastRun) / 3600000 < AIRBNB_STALE_HOURS;

  var props = PropertiesService.getScriptProperties();
  var lastAlert = Number(props.getProperty("airbnbStaleAlertAt") || 0);
  if (Date.now() - lastAlert < AIRBNB_REALERT_HOURS * 3600000) return;

  // Written for someone reading it on a phone, not at a terminal. The sync runs
  // on a laptop, and the usual cause is "the laptop was not able to run it" -
  // so say that (or that it runs but fails), and say what it costs: missed
  // cancellations mean a cleaner can drive to a house that no longer needs one.
  var age = ageHours === null ? "" : Math.floor(ageHours / 24 >= 2 ? ageHours / 24 : ageHours) +
    (ageHours / 24 >= 2 ? " days" : " hours");
  var msg = ageHours === null
    ? "The Airbnb calendar sync has never reported a successful run."
    : failing
      ? "The Airbnb calendar sync has been failing for " + age + "."
      : "The Airbnb calendar sync has not run in " + age + ".";
  msg += " New Airbnb bookings are not being added, and cancellations are not being removed.";
  if (f.lastError && f.lastError.stringValue) msg += "\n\nLast error: " + f.lastError.stringValue;
  msg += failing
    ? "\n\nThe laptop is on and trying every 3 hours, but each try fails - the error says why (details in logs\\sync.log on the laptop)."
    : "\n\nMost likely the laptop is asleep, shut, or was unplugged. Open it and plug it in - it catches up by itself within a few minutes.";

  // Only start the 24h quiet period once the alert actually reached someone.
  // Stamping on a failed send would silence the retry for a full day.
  if (alertOwnerTelegram(failing ? "Airbnb sync is failing" : "Airbnb sync has gone quiet", msg)) {
    props.setProperty("airbnbStaleAlertAt", String(Date.now()));
  }
}

// Same bot the website Worker uses. Token and chat id are Script Properties
// (File > Project Settings > Script Properties), never literals in this file -
// this code is mirrored into a git repo.
function alertOwnerTelegram(title, body) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty("TELEGRAM_BOT_TOKEN");
  var chatId = props.getProperty("TELEGRAM_CHAT_ID");
  if (!token || !chatId) {
    Logger.log("telegram not configured; pushing to the owner instead");
    return pushToOwnerDevices(title, body);
  }
  var res = UrlFetchApp.fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ chat_id: chatId, text: title + "\n\n" + body, disable_web_page_preview: true }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) {
    Logger.log("telegram failed: " + res.getContentText());
    return pushToOwnerDevices(title, body);
  }
  return true;
}

// The fallback channel, and the default until a Telegram bot token is stored,
// is pushToOwnerDevices (in the push section above): only devices whose role
// is "owner" - the crew does not need to hear that a scraper fell over. It
// runs in Google's cloud, so it still fires when the PC that hosts the Airbnb
// sync is off, which is the whole point of this watchdog.

function testAirbnbWatchdog() {
  var doc = fsGet("/settings/airbnbSync");
  Logger.log(doc ? JSON.stringify(doc.fields) : "no heartbeat doc yet");
  Logger.log("telegram configured: " + !!PropertiesService.getScriptProperties().getProperty("TELEGRAM_BOT_TOKEN"));
}
