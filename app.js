// ATM & Rent Tracker.
// Every change is saved on this phone first, so it works with no signal. When syncing is set up and the family
// account is signed in, changes are copied to Supabase and to the other phone. Money is kept in whole cents.
"use strict";
const APP_VERSION = "33";
const KEY = "atm-tracker-v2", OLD_KEY = "atm-tracker-v1";
const $ = s => document.querySelector(s);
const main = $("#main");
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = c => (c < 0 ? "-$" : "$") + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Strict money input: 1234, 1,234.56, $12, 12. and .5 are fine; 1.2.3, 12abc, 12,50, 1e3 or 3+ decimals give null
const toCents = v => {
  const s = String(v).trim().replace(/^\$\s*/, "");
  if (!/\d/.test(s) || !/^(\d{1,3}(,\d{3})+|\d+)?(\.\d{0,2})?$/.test(s)) return null;
  const [i, f = ""] = s.replace(/,/g, "").split(".");
  return Number(i || 0) * 100 + Number((f + "00").slice(0, 2));
};
const AMT_HINT = "Type an amount like 1500.00";
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = n => String(n).padStart(2, "0");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// ---------- data: a flat list of items, each with its own "last changed" time so two phones merge cleanly ----------
// loc   {name, ord}                         ATM location
// start {ym, loc, cents}                    balance on the 1st (id "s|YYYY-MM|loc")
//       loc "bank" / "hand": the month's cash in the bank and cash on hand, which belong to no store (see cashBox)
// atm   {ym, loc, type:in|out, cents, day}  cash added to one ATM (in) / cash taken from the bank for all stores (out, see withdrawals)
// prop  {name, rent, ord}                   rental property
// pay   {ym, prop, cents, day}              rent payment
// now   {ym, loc, cents, asOf, out}         cash in the machine when TransAct was last read (id "n|loc"); out: what customers took out from the 1st until then
// read  {ym, loc, list:[[time, cents, out?]]}  every TransAct reading of the month (id "r|YYYY-MM|loc"), kept by supabase/transact.sql
//       a start item TransAct filled in also has asOf (when it was read) and src "transact"
let db;
function defaults(items) {
  // Same ids on every phone and "changed at 0", so any real edit from either phone wins.
  for (let i = 1; i <= 21; i++) if (!items["L" + i]) items["L" + i] = { k: "loc", name: "Location " + i, ord: i, u: 0 };
  for (let i = 1; i <= 3; i++) if (!items["P" + i]) items["P" + i] = { k: "prop", name: "Property " + i, rent: null, ord: i, u: 0 };
  return items;
}
// Data saved by the first version of the app (before syncing existed)
function fromV1(o, t = Date.now()) {
  const items = {};
  (o.locations || []).forEach((l, i) => { items[l.id] = { k: "loc", name: l.name, ord: i + 1, u: l.name === "Location " + (i + 1) ? 0 : t }; });
  for (const [ym, m] of Object.entries(o.months || {})) for (const [loc, r] of Object.entries(m)) {
    if (r.start !== null && r.start !== undefined) items["s|" + ym + "|" + loc] = { k: "start", ym, loc, cents: r.start, u: t };
    for (const e of r.entries || []) items[e.id] = { k: "atm", ym, loc, type: e.type, cents: e.cents, day: e.day, at: e.at || t, u: t };
  }
  const R = o.rent || { props: [], months: {} };
  R.props.forEach((p, i) => { items[p.id] = { k: "prop", name: p.name, rent: p.rent, ord: i + 1, u: t }; });
  for (const [ym, m] of Object.entries(R.months || {})) for (const [prop, L] of Object.entries(m))
    for (const e of L) items[e.id] = { k: "pay", ym, prop, cents: e.cents, day: e.day, at: e.at || t, u: t };
  return items;
}
// Toast state comes first: a failed save while starting up may need it
let tt, undoFn, toastAt = 0, toastHash = "";
// blocked: the phone refuses website storage (Safari "Block All Cookies"); damaged: name of the copy kept of unreadable
// saved data; noWrite: that copy couldn't be made, so the original is never written over; saveFailed: the last save failed
let blocked = false, damaged = "", noWrite = false, saveFailed = false;
try { localStorage.getItem(KEY); } catch (e) { blocked = true; }
const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } };
// Ids and items from outside (another tab, a backup file) must look like ours
const okId = id => /^[\w|.:-]+$/.test(id) && !["__proto__", "constructor", "prototype"].includes(id);
const KINDS = ["loc", "start", "atm", "prop", "pay", "comm", "exp", "cnt", "sur", "now", "read"];   // cnt: cash counted in a machine; sur: a month's surcharge income
const isYm = v => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const isC = v => Number.isInteger(v), isCn = v => v == null || isC(v), isTxt = v => v == null || typeof v === "string";
const okShares = L => L == null || (Array.isArray(L) && L.every(x => x && isTxt(x.name) && Number.isFinite(x.pct)));
const okMap = (o, f) => o == null || (typeof o === "object" && !Array.isArray(o) && Object.entries(o).every(([m, v]) => isYm(m) && f(v)));
// Whole cents, real months and days, in/out, text where text goes (deleted items only need a kind)
function okItem(it) {
  if (!it || typeof it !== "object" || Array.isArray(it) || !KINDS.includes(it.k) || (it.u != null && !Number.isFinite(it.u))) return false;
  if (it.del) return true;
  const day = it.day == null || (Number.isInteger(it.day) && it.day >= 1 && it.day <= 31), ord = it.ord == null || Number.isFinite(it.ord);
  switch (it.k) {
    case "loc": return typeof it.name === "string" && ord;
    case "start": case "comm": case "sur": return isYm(it.ym) && typeof it.loc === "string" && isCn(it.cents) && isTxt(it.chk);
    case "atm": return isYm(it.ym) && typeof it.loc === "string" && (it.type === "in" || it.type === "out") && isC(it.cents) && day && isTxt(it.by);
    case "cnt": return isYm(it.ym) && typeof it.loc === "string" && isC(it.cents) && isCn(it.disp) && Number.isInteger(it.day) && day && isTxt(it.by);
    case "now": return isYm(it.ym) && typeof it.loc === "string" && isC(it.cents) && Number.isFinite(it.asOf) && isCn(it.out);
    case "read": return isYm(it.ym) && typeof it.loc === "string" && Array.isArray(it.list) && it.list.every(r => Array.isArray(r) && Number.isFinite(r[0]) && isC(r[1]) && isCn(r[2]));
    case "pay": case "exp": return isYm(it.ym) && typeof it.prop === "string" && isC(it.cents) && day && [it.by, it.desc, it.acct, it.ptype].every(isTxt);
    case "prop": return typeof it.name === "string" && isCn(it.rent) && isCn(it.shareBase) && isCn(it.srcAmt) && ord && [it.ptype, it.src].every(isTxt)
      && (it.dueDay == null || (Number.isInteger(it.dueDay) && it.dueDay >= 1 && it.dueDay <= 31)) && (it.leaseEnd == null || /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(it.leaseEnd))
      && (it.from == null || isYm(it.from)) && (it.end == null || isYm(it.end)) && okShares(it.shares) && okMap(it.amts, isCn)
      && okMap(it.shareHist, h => h && typeof h === "object" && okShares(h.shares) && isCn(h.base));
  }
  return false;
}
function load() {
  const raw = lsGet(KEY);
  if (raw !== null) {
    try { const d = JSON.parse(raw); if (d && d.items && typeof d.items === "object") { d.dirty = d.dirty || {}; return d; } } catch (e) {}
    // saved data that can't be read is copied aside, never silently written over
    damaged = KEY + "-damaged-" + new Date().toISOString().replace(/[:.]/g, "-");
    if (!lsSet(damaged, raw)) noWrite = true;
  }
  let items = {};
  try { const o = JSON.parse(lsGet(OLD_KEY)); if (o && o.locations) items = fromV1(o); } catch (e) {}
  const dirty = {};
  for (const [id, it] of Object.entries(items)) if (it.u) dirty[id] = 1;
  return { items, dirty, lastPull: null, lastBackup: null };
}
// v18, once per item: rent items get a start month (from) and an import key (src). From = the earliest month with a
// payment, expense or amount change on the item, and no later than December 2026, when her list was first loaded.
function migrate(items) {
  const first = {};
  for (const it of Object.values(items)) if ((it.k === "pay" || it.k === "exp") && !it.del && it.ym && (!first[it.prop] || it.ym < first[it.prop])) first[it.prop] = it.ym;
  for (const [id, p] of Object.entries(items)) {
    if (p.k !== "prop" || p.del || (p.from && p.src != null)) continue;
    const q = Object.assign({}, p);
    if (!q.from) q.from = ["2026-12", first[id], ...Object.keys(p.amts || {})].filter(Boolean).sort()[0];
    if (q.src == null) q.src = String(p.name || "").trim().toLowerCase();
    if (p.u) { q.u = Math.max(Date.now(), p.u + 1); db.dirty[id] = 1; }   // untouched defaults stay "changed at 0"
    items[id] = q;
  }
}
db = blocked ? { items: {}, dirty: {}, lastPull: null, lastBackup: null } : load();
defaults(db.items);
migrate(db.items);
// Bring in what another copy of the tracker saved (a second tab, or the home-screen app and the browser): for each item
// the newer change (higher u) wins, and its "not synced yet" mark comes with it
function mergeIn(d) {
  let changed = false;
  for (const [id, it] of Object.entries(d.items || {})) {
    if (!okId(id) || !it || typeof it !== "object") continue;
    const mine = db.items[id];
    if (!mine || (it.u || 0) > (mine.u || 0)) { db.items[id] = it; if ((d.dirty || {})[id]) db.dirty[id] = 1; else delete db.dirty[id]; changed = true; }
  }
  if (d.lastBackup && (!db.lastBackup || d.lastBackup > db.lastBackup)) db.lastBackup = d.lastBackup;
  // how far this phone has read the shared numbers only counts for the same family account
  if (d.acct === db.acct && d.lastPull && (!db.lastPull || d.lastPull > db.lastPull)) db.lastPull = d.lastPull;
  return changed;
}
// Save on this phone, after merging in anything another copy saved meanwhile. Returns false if it couldn't save.
function save() {
  let ok = false;
  if (!blocked && !noWrite) try {
    const raw = localStorage.getItem(KEY);
    let d = null; try { d = raw && JSON.parse(raw); } catch (e) {}
    if (d && d.items) mergeIn(d);
    localStorage.setItem(KEY, JSON.stringify(db));
    ok = true;
  } catch (e) {}
  if (ok === saveFailed) { saveFailed = !ok; saveBar(); }
  return ok;
}
// A red bar that stays until a save works again
function saveBar() {
  let el = $("#savebar");
  if (!el) { el = document.createElement("div"); el.id = "savebar"; el.className = "savebar"; el.setAttribute("role", "alert"); $(".top").prepend(el); }
  el.innerHTML = `NOT saved — phone storage is full. <a href="#backup">Save a backup now.</a>`;
  el.hidden = !saveFailed || blocked;
  if (saveFailed) hideToast();
  padTop();
}
save();
// another copy of the tracker saved: merge it in and redraw (unless she's typing)
window.addEventListener("storage", e => {
  if (e.key !== KEY || !e.newValue) return;
  let d = null; try { d = JSON.parse(e.newValue); } catch (x) {}
  if (d && d.items && mergeIn(d)) redraw();
});
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

// quiet: don't save yet (the caller saves once after many changes)
function put(id, obj, quiet) {
  obj.u = Math.max(Date.now(), ((db.items[id] || {}).u || 0) + 1);
  db.items[id] = obj; db.dirty[id] = 1;
  if (quiet) return true;
  const ok = save(); Sync.soon(); return ok;
}
function remove(id) { const it = db.items[id]; if (it) put(id, Object.assign({}, it, { del: true })); }
const live = k => Object.entries(db.items).filter(([, it]) => it.k === k && !it.del).map(([id, it]) => Object.assign({ id }, it));
const byOrd = (a, b) => (a.ord || 0) - (b.ord || 0) || a.name.localeCompare(b.name);
const locs = () => live("loc").sort(byOrd);
const props = () => live("prop").sort(byOrd);
const nextOrd = list => list.reduce((m, x) => Math.max(m, x.ord || 0), 0) + 1;
function commOf(ym, loc) { const it = db.items["c|" + ym + "|" + loc]; return it && !it.del && it.cents !== null ? it.cents : null; }
function commChk(ym, loc) { const it = db.items["c|" + ym + "|" + loc]; return it && !it.del && it.chk ? it.chk : ""; }
function startOf(ym, loc) { const it = db.items["s|" + ym + "|" + loc]; return it && !it.del && it.cents !== null ? it.cents : null; }
// Cash in the bank and cash on hand on the 1st, next to what the ATMs held. total: null until one of the two is typed
const BOX = [["bank", "Cash in bank"], ["hand", "Cash on hand"]];
function cashBox(k) {
  const V = BOX.map(([id, name]) => ({ id, name, cents: startOf(k, id) })), S = locs().map(l => startOf(k, l.id)).filter(v => v !== null);
  const atms = S.reduce((a, v) => a + v, 0), any = V.some(v => v.cents !== null);
  return { V, atms, any, all: any && S.length === locs().length && V.every(v => v.cents !== null), total: any ? atms + V.reduce((a, v) => a + (v.cents || 0), 0) : null };
}
const byDay = (a, b) => a.day - b.day || (a.at || 0) - (b.at || 0);
const atmEntries = (ym, loc) => live("atm").filter(e => e.type === "in" && e.ym === ym && e.loc === loc).sort(byDay);
// Money taken out of the bank is shared: one withdrawal fills several ATMs. It never belongs to a store, even one typed on a
// store's page before version 27 (those keep that store's id; new ones get BANK).
const BANK = "bank";
const withdrawals = ym => live("atm").filter(e => e.type === "out" && e.ym === ym).sort(byDay);
const total = list => list.reduce((a, e) => a + e.cents, 0);
const expenses = (ym, prop) => live("exp").filter(e => e.ym === ym && e.prop === prop).sort(byDay);
const payments = (ym, prop) => live("pay").filter(e => e.ym === ym && e.prop === prop).sort(byDay);

// "Today" is always read fresh: the app can stay open in the background for days
const curYm = () => { const d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1); };
let ym = curYm();   // the month on screen
const monthName = k => { const [y, m] = k.split("-"); return MONTHS[m - 1] + " " + y; };
const daysIn = k => { const [y, m] = k.split("-").map(Number); return new Date(y, m, 0).getDate(); };
const todayIn = k => curYm() === k ? new Date().getDate() : 1;
// "for November 2026 — not this month" on forms when the month on screen isn't the current one
const notNow = k => k === curYm() ? "" : ` for ${monthName(k)} — not this month`;
// "Nov 1" (with the year when it isn't this year), for save messages
const dayName = (k, d) => MONTHS[k.slice(5) - 1].slice(0, 3) + " " + d + (k.slice(0, 4) === curYm().slice(0, 4) ? "" : ", " + k.slice(0, 4));
const surOf = (ym, loc) => { const it = db.items["u|" + ym + "|" + loc]; return it && !it.del && it.cents !== null ? it.cents : null; };
// Cash counts at one machine, oldest first. The machine is counted before new cash goes in, so what should be there is
// the last count, plus the cash added since then (that same day's too), less what customers took out since then (disp, off
// the machine's or the processor's report). off: counted less expected (- short, + over); null for the first count.
function cashCounts(loc) {
  const at = e => e.ym + "-" + pad(e.day), C = live("cnt").filter(e => e.loc === loc).sort((a, b) => at(a).localeCompare(at(b)) || (a.at || 0) - (b.at || 0));
  const A = live("atm").filter(e => e.loc === loc && e.type === "in");
  // two counts on one day: cash saved between them belongs to the second
  const before = (e, c) => at(e) < at(c), sameDay = (e, c) => at(e) === at(c);
  return C.map((c, i) => {
    if (!i) return Object.assign({}, c, { first: true, added: 0, want: null, off: null });
    const p = C[i - 1];
    const added = A.filter(e => at(p) === at(c) ? sameDay(e, c) && (e.at || 0) > (p.at || 0) && (e.at || 0) <= (c.at || 0)
      : before(e, c) && (at(e) > at(p) || (sameDay(e, p) && !(C[i - 2] && at(C[i - 2]) === at(p) && (e.at || 0) <= (p.at || 0))))).reduce((a, e) => a + e.cents, 0);
    const want = p.cents + added - (c.disp || 0);
    return Object.assign({}, c, { prev: p, added, want, off: c.cents - want });
  });
}
const offLabel = c => c.first ? "First count" : c.off ? (c.off < 0 ? "Short " : "Over ") + money(Math.abs(c.off)) : "Matches";
const offCls = c => c.first ? "part" : c.off < 0 ? "none" : c.off ? "part" : "paid";
function sums(k, loc) {
  return { start: startOf(k, loc), add: total(atmEntries(k, loc)), comm: commOf(k, loc), sur: surOf(k, loc) };
}

// ---------- cash in the ATM now (from TransAct) ----------
const LOW = 300000;   // $3,000: time to refill, the same level the text alerts use
const nowOf = loc => { const it = db.items["n|" + loc]; return it && it.k === "now" && !it.del ? it : null; };
const asOfTxt = t => new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const isOld = n => Date.now() - n.asOf > 36 * 36e5;
// The month's TransAct readings for one ATM, oldest first
function readsOf(loc, k) {
  const it = db.items["r|" + k + "|" + loc], n = nowOf(loc), m = new Map();
  for (const [t, c, o] of (it && !it.del && it.list) || []) m.set(t, { t, c, out: o == null ? null : o });
  if (n && n.ym === k && !m.has(n.asOf)) m.set(n.asOf, { t: n.asOf, c: n.cents, out: n.out == null ? null : n.out });
  return [...m.values()].sort((a, b) => a.t - b.t);
}
// How the 1st-of-month balance becomes the cash in the ATM now, one TransAct reading at a time. Cash can only go UP when
// it is loaded, so a rise that no listed load explains is a load still missing from the list (miss). It is never hidden
// inside "customers took out". Where a load falls on the day of a reading, it counts before that reading only if the
// cash shows it was already in.
// fix: what TransAct's own numbers were off by. steps: false when the 1st isn't tied to the readings, so no sum is shown.
function ledger(loc, k) {
  const R = readsOf(loc, k); if (!R.length) return null;
  const dayOf = t => { const d = new Date(t), m = d.getFullYear() + "-" + pad(d.getMonth() + 1); return m === k ? d.getDate() : m < k ? 0 : 99; };
  const start = startOf(k, loc), left = atmEntries(k, loc);
  let add = 0, out = 0, fix = 0, steps = false, i = 0;
  const take = e => { left.splice(left.indexOf(e), 1); add += e.cents; };
  // begin at the last reading that came with TransAct's own total, or at the reading on the 1st
  const b = R.map(r => r.out !== null).lastIndexOf(true);
  if (b >= 0) {
    i = b; out = R[b].out; steps = start !== null;
    const d = dayOf(R[b].t), off = () => R[b].c - ((start || 0) + add - out);
    left.filter(e => e.day < d).forEach(take);
    for (const e of left.filter(e => e.day === d)) if (Math.abs(off() - e.cents) < Math.abs(off())) take(e);
    fix = steps ? off() : 0;
  } else if (dayOf(R[0].t) === 1) { steps = start !== null; fix = steps ? R[0].c - start : 0; }
  else left.filter(e => e.day < dayOf(R[0].t)).forEach(take);
  const miss = [];
  for (i++; i < R.length; i++) {
    const p = R[i - 1], r = R[i], d = dayOf(r.t), was = add;
    left.filter(e => e.day < d).forEach(take);
    for (const e of left.filter(e => e.day <= d + 1)) if (r.c > p.c + add - was) take(e);
    const o = p.c + add - was - r.c;
    if (o >= 0) out += o; else miss.push({ cents: -o, from: p.t, to: r.t });
  }
  return { n: R[R.length - 1], start, add, out, fix, steps, miss, missing: miss.reduce((a, m) => a + m.cents, 0), later: left.reduce((a, e) => a + e.cents, 0) };
}
const missTxt = m => `Cash went up by ${money(m.cents)} between ${asOfTxt(m.from)} and ${asOfTxt(m.to)}, but no load is listed for it yet.`;
// Loads at one ATM a day or less apart: usually one load entered twice
function closeLoads(loc, k) {
  const A = atmEntries(k, loc);
  return A.slice(1).map((e, i) => [A[i], e]).filter(([a, b]) => b.day - a.day <= 1);
}
function stepsHtml(loc, k) {
  const x = ledger(loc, k); if (!x) return "";
  const mon = MONTHS[k.slice(5) - 1].slice(0, 3), row = (a, b, c = "") => `<li class="${c}"><span>${a}</span><span>${b}</span></li>`;
  const later = x.later ? `<p class="note">${money(x.later)} was added after this update. It isn't in the number above yet.</p>` : "";
  const miss = x.miss.map(m => `<p class="warn"><b>A load is missing from the list.</b> ${missTxt(m)} It will show here when TransAct's load report comes in. The load was at least this much, because customers may have taken some out in between.</p>`).join("");
  if (!x.steps) return miss + later;
  return `${miss}<h3>How we got this number</h3>
    <ul class="steps">${row(`In the ATM on ${mon} 1`, money(x.start))}${row("Cash loaded", "+ " + money(x.add), "in")}${x.missing ? row("Loaded, not on TransAct's list yet — at least", "+ " + money(x.missing), "in") : ""}${row("Customers took out", "− " + money(x.out), "out")}
    ${x.fix ? row("TransAct correction", (x.fix < 0 ? "− " : "+ ") + money(Math.abs(x.fix))) : ""}${row(`In the ATM on ${asOfTxt(x.n.t)}`, money(x.n.c), "sum")}</ul>
    ${x.fix ? `<p class="note">TransAct's load list and its cash balance are off by this much, so this line makes them agree. If it's big, check that every load was typed in right.</p>` : ""}${later}`;
}

// ---------- toast with undo ----------
// While the "NOT saved" bar is up, success messages (and their Undo) stay away
function toast(msg, undo) {
  if (saveFailed && undo) return;
  $("#toast-t").textContent = msg;
  undoFn = undo; toastAt = Date.now(); toastHash = location.hash;
  $("#toast-undo").hidden = !undo;
  $("#toast").classList.add("on");
  clearTimeout(tt);
  tt = setTimeout(hideToast, undo ? 6000 : 3500);
}
const done = msg => { if (!saveFailed) toast(msg); };   // a success message without Undo
function hideToast() { $("#toast").classList.remove("on"); undoFn = null; clearTimeout(tt); }
$("#toast-undo").onclick = () => {
  if (Date.now() - toastAt < 600) return;   // too soon to be meant: a second tap on the Save button under it
  const f = undoFn; hideToast();
  if (f) { f(); renderKeep(); }   // keeps what she has started typing for the next entry
};

// ---------- month switcher ----------
function shiftMonth(d) {
  let [y, m] = ym.split("-").map(Number);
  m += d; if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; }
  ym = y + "-" + pad(m);
  render();
}
$("#prev").onclick = () => shiftMonth(-1);
$("#next").onclick = () => shiftMonth(1);

// ---------- "money added" news from the other phones and from TransAct ----------
// Shown at the top until she taps OK. Kept on this phone only, apart from the shared numbers.
const News = {
  ids() { try { const a = JSON.parse(lsGet("atm-news")); return Array.isArray(a) ? a : []; } catch (e) { return []; } },
  add(list) { lsSet("atm-news", JSON.stringify([...new Set([...News.ids(), ...list])].slice(-20))); },
  clear() { lsSet("atm-news", "[]"); },
  list() { return News.ids().map(id => db.items[id]).filter(it => it && it.k === "atm" && !it.del); }
};
const isNewLoad = d => !!d && d.k === "atm" && d.type === "in" && !d.del && d.dev !== Sync.dev && Date.now() - new Date(+d.ym.slice(0, 4), d.ym.slice(5) - 1, d.day) < 8 * 864e5;
function newsHtml() {
  const N = News.list(); if (!N.length) return "";
  const names = new Map(locs().map(l => [l.id, l.name]));
  return `<div class="warn news" role="status"><b>Money added</b><ul class="late">${N.map(e => `<li>${esc(names.get(e.loc) || "ATM")}: <b>${money(e.cents)}</b>, ${dayName(e.ym, e.day)}${byTxt(e)}</li>`).join("")}</ul><button type="button" class="linkbtn" id="newsok">OK, got it</button></div>`;
}

// ---------- sync (Supabase, free plan) ----------
const Sync = (() => {
  const cfg = window.TRACKER_CONFIG || {};
  const on = !!(cfg.supabaseUrl && cfg.supabaseKey && window.supabase);
  const sb = on ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true, storageKey: "atm-tracker-auth" } }) : null;
  const dev = lsGet("atm-dev") || uid(); lsSet("atm-dev", dev);   // this phone, so it isn't told about its own entries
  let user = null, state = on ? "starting" : "off", busy = false, again = false, timer, lastOk = null;
  const S = { on, dev, sb, get user() { return user; }, get state() { return state; }, get lastOk() { return lastOk; } };
  function show(s) {
    state = s;
    const el = $("#sync");
    const txt = { off: "", starting: "", signedout: "Not syncing", saving: "Syncing…", ok: "✓ Synced", offline: "Offline · saved on phone", error: "Sync problem · saved on phone" }[s];
    el.textContent = txt; el.className = "sync" + (s === "ok" || s === "saving" ? "" : " warn");
    if (location.hash.startsWith("#backup")) redraw();
  }
  // signed in with another family account than last time: read everything it has, and send it everything on this phone.
  // Without this only changes made from now on would go across, and the two phones would never show the same numbers.
  function sameAccount() {
    if (db.acct === user.id) return;
    if (db.acct) { db.lastPull = null; for (const [id, it] of Object.entries(db.items)) if (it.u) db.dirty[id] = 1; }
    db.acct = user.id; save();
  }
  S.soon = () => { if (!on || !user) return; clearTimeout(timer); timer = setTimeout(S.now, 1200); };
  S.now = async () => {
    if (!on || !user) return;
    if (busy) { again = true; return; }
    if (!navigator.onLine) { show("offline"); return; }
    busy = true; show("saving");
    const who = user.id, left = () => !user || user.id !== who;   // signed out (or into another account) while this was running
    try {
      sameAccount();
      // 1. send this phone's changes
      const ids = Object.keys(db.dirty);
      for (let i = 0; i < ids.length; i += 400) {
        const part = ids.slice(i, i + 400).filter(id => db.items[id]);
        const sent = part.map(id => [id, db.items[id].u]);
        const rows = part.map(id => ({ id, data: db.items[id], updated_at: db.items[id].u, deleted: !!db.items[id].del }));
        const { error } = await sb.from("tracker_items").upsert(rows, { onConflict: "owner,id", returning: "minimal" });
        if (error) throw error;
        if (left()) return;
        for (const [id, u] of sent) if (db.items[id] && db.items[id].u === u) delete db.dirty[id];
        save();
      }
      // 2. bring in the other phone's changes (a minute of overlap so nothing slips past)
      let since = db.lastPull ? new Date(new Date(db.lastPull).getTime() - 60000).toISOString() : "1970-01-01T00:00:00Z";
      let changed = false;
      const known = !!db.lastPull, fresh = [];   // the first read of an account is not news
      for (;;) {
        const { data, error } = await sb.from("tracker_items").select("id,data,updated_at,server_at").gt("server_at", since).order("server_at").limit(1000);
        if (error) throw error;
        if (left()) return;
        for (const r of data) {
          const mine = db.items[r.id];
          if (!mine && known && isNewLoad(r.data)) fresh.push(r.id);
          if (!mine || r.updated_at > (mine.u || 0)) { db.items[r.id] = Object.assign({}, r.data, { u: r.updated_at }); delete db.dirty[r.id]; changed = true; }
          if (!db.lastPull || r.server_at > db.lastPull) db.lastPull = r.server_at;
        }
        if (data.length < 1000) break;
        since = data[data.length - 1].server_at;
      }
      if (fresh.length) News.add(fresh);
      save();
      lastOk = new Date();
      show(Object.keys(db.dirty).length ? "saving" : "ok");
      if (changed || stale) redraw();
    } catch (e) {
      console.warn("sync", e);
      show(navigator.onLine ? "error" : "offline");
    } finally {
      busy = false;
      if (again) { again = false; S.soon(); }
    }
  };
  S.signIn = async (email, pw, create) => {
    const r = create ? await sb.auth.signUp({ email, password: pw }) : await sb.auth.signInWithPassword({ email, password: pw });
    if (r.error) return r.error.message;
    if (!r.data.session) return "Account made. Check that email inbox for a confirmation link, then sign in here.";
    return null;
  };
  // Alerts on this phone, even when the app is closed (supabase/transact.sql and the "notify" function send them)
  S.canPush = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  S.pushSub = async () => { if (!S.canPush()) return null; const reg = await navigator.serviceWorker.getRegistration(); return reg ? reg.pushManager.getSubscription() : null; };
  S.pushOn = async () => {
    if (await Notification.requestPermission() !== "granted") return "Notifications are blocked. Allow them for this app in the phone's Settings.";
    const { data, error } = await sb.functions.invoke("notify", { body: { action: "key" } });
    if (error || !data || !data.key) return "Alerts aren't set up on the server yet.";
    const reg = await navigator.serviceWorker.ready;
    const old = await reg.pushManager.getSubscription(); if (old) await old.unsubscribe();
    const raw = atob(data.key.replace(/-/g, "+").replace(/_/g, "/"));
    const j = (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)) })).toJSON();
    const r = await sb.from("push_subs").upsert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, dev });
    return r.error ? "Couldn't save it. Try again when there's signal." : null;
  };
  S.pushOff = async () => { const sub = await S.pushSub(); if (!sub) return; await sb.from("push_subs").delete().eq("endpoint", sub.endpoint); await sub.unsubscribe(); };
  S.signOut = async () => { try { await S.pushOff(); } catch (e) {} await sb.auth.signOut(); };
  if (on) {
    sb.auth.onAuthStateChange((ev, session) => {
      const was = user ? user.id : null, first = state === "starting"; user = session ? session.user : null;
      if (user && user.id !== was) { setTimeout(S.now, 0); } else if (!user) show("signedout");
      if (first || (user ? user.id : null) !== was) redraw();   // this also fires every time the app is reopened, with nothing new
    });
    window.addEventListener("online", () => S.now());
    window.addEventListener("offline", () => user && show("offline"));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") S.now(); });
    setInterval(() => { if (document.visibilityState === "visible") S.now(); }, 30000);
  }
  return S;
})();
// Don't redraw the screen under someone who is typing
const typing = () => { const a = document.activeElement; return a && a.tagName === "INPUT" && main.contains(a); };
// A form with something typed or picked in it that isn't saved yet. The next redraw she asks for (Save, another page) clears it
let touched = false, stale = false;
["input", "change"].forEach(t => main.addEventListener(t, ev => { if (ev.target.isConnected && ev.target.type !== "file") touched = true; }));
main.addEventListener("click", ev => { const b = ev.target.closest("button"); if (b && b.isConnected && (b.hasAttribute("aria-pressed") || b.closest("#shares") || b.id === "shadd")) touched = true; });
// A redraw nobody on this phone asked for (news from the other phone) waits while she is in the middle of something
const redraw = () => { if (busy() || touched) stale = true; else render(); };
// One guard for every save form: a second tap within 1.5 s of a save on the same form is ignored (no double entries)
const lastSave = {};
const tooSoon = form => Date.now() - (lastSave[form] || 0) < 1500;
const justSaved = form => { lastSave[form] = Date.now(); };
// A pre-filled amount is selected when its box gets focus, so typing replaces it instead of adding to it
main.addEventListener("focusin", ev => {
  const el = ev.target;
  if (el.tagName !== "INPUT" || !el.closest(".money") || !el.value) return;
  el.select();
  const keep = e => e.preventDefault();   // stop the tap's mouseup from dropping the selection
  el.addEventListener("mouseup", keep, { once: true });
  setTimeout(() => el.removeEventListener("mouseup", keep), 700);
});
// Scroll a box to the middle of the screen before focusing it, so the sticky header can't hide it
const focusField = el => { if (!el) return; el.scrollIntoView({ block: "center" }); el.focus({ preventScroll: true }); };
// Busy = typing, or a quick edit / rename box is open: background redraws wait
const busy = () => typing() || !!main.querySelector(".qe, .qe2");
// Redraw without losing what she has typed: boxes whose value she changed get it back after the redraw
function renderKeep() {
  const keep = [...main.querySelectorAll("input[id]")].filter(i => i.type !== "file" && i.value !== i.defaultValue).map(i => [i.id, i.value]);
  render();
  for (const [id, v] of keep) { const el = document.getElementById(id); if (el && main.contains(el)) { el.value = v; touched = true; } }
}
// When the app comes back (or every minute while open), notice a new day: on the old current month, move to the new one
let seenDay = { ym: curYm(), day: new Date().getDate() };
function checkToday() {
  const k = curYm(), d = new Date().getDate(), old = seenDay;
  if (k === old.ym && d === old.day) return;
  // a new month while she's typing: her open form still says the old month and saves there; move on the next check
  if (k !== old.ym && busy()) return;
  seenDay = { ym: k, day: d };
  // a report left on Day, Week or Month that still shows the old day's dates moves to today's (not while she's picking dates)
  if (rep.preset !== "custom" && !(location.hash === "#reports" && busy())) {
    const [f, t] = [rep.from, rep.to];
    setPreset(rep.preset, new Date(+old.ym.slice(0, 4), old.ym.slice(5) - 1, old.day));
    if (rep.from === f && rep.to === t) setPreset(rep.preset); else [rep.from, rep.to] = [f, t];
  }
  if (k !== old.ym) {
    if (ym === old.ym) ym = k;
    if (rep.tm === old.ym) rep.tm = k;
  }
  if (!busy()) { renderKeep(); return; }
  // she's typing: leave the screen alone, but day boxes she hasn't touched move to today
  main.querySelectorAll("#day, #xday").forEach(el => { if (el !== document.activeElement && el.value === el.defaultValue) { el.max = daysIn(ym); el.value = el.defaultValue = todayIn(ym); } });
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkToday(); });
window.addEventListener("focus", checkToday);
setInterval(() => { if (document.visibilityState === "visible") checkToday(); }, 60000);

// ---------- screens ----------
function banner() {
  if (Sync.on && Sync.state === "signedout") return `<p class="warn">Sign in on the <a href="#backup">Backup</a> page so this phone and the other phone share the same numbers.</p>`;
  if (Sync.on) return "";
  const hasData = Object.values(db.items).some(it => it.u && it.k !== "loc" && it.k !== "prop");
  if (!hasData) return "";
  const days = db.lastBackup ? Math.floor((Date.now() - new Date(db.lastBackup)) / 864e5) : null;
  if (days !== null && days < 7) return "";
  return `<p class="warn">${days === null ? "You haven't saved a backup yet." : `Last backup was ${days} days ago.`} <a href="#backup">Save one now</a> so nothing is lost if the phone breaks.</p>`;
}

// When TransAct was read for the 1st-of-month balances, if it filled them in
function firstNote(k, loc) {
  const T = live("start").filter(s => s.ym === k && s.asOf && (!loc || s.loc === loc)).map(s => s.asOf);
  return T.length ? `<div class="k">TransAct, ${asOfTxt(Math.min(...T))}</div>` : "";
}
function atmHome() {
  const L = locs();
  let T = { start: 0, add: 0, comm: 0, sur: 0 }, missing = 0;
  const cur = ym === curYm(), N = cur ? L.map(l => nowOf(l.id)).filter(Boolean) : [], oldest = N.length ? Math.min(...N.map(n => n.asOf)) : 0;
  const items = L.map(l => {
    const s = sums(ym, l.id);
    if (s.start === null) missing++;
    T.start += s.start || 0; T.add += s.add; T.comm += s.comm || 0; T.sur += s.sur || 0;
    const c = cashCounts(l.id).filter(x => x.ym === ym).pop(), n = cur ? nowOf(l.id) : null;
    const x = cur ? ledger(l.id, ym) : null;
    const chk = (x && x.miss.length ? `<span class="st none">Load not listed yet</span>` : "") + (closeLoads(l.id, ym).length ? `<span class="st part">Two loads close together</span>` : "");
    const first = s.start === null ? `<span class="miss">1st balance not in yet</span>` : `<span>1st: ${money(s.start)}</span>`;
    if (n) return `<li><a class="loc" href="#atm/${esc(l.id)}">
      <span class="n"><span>${esc(l.name)}</span><span class="bal">${money(n.cents)}</span></span>
      <span class="s"><span>in the ATM now</span>${n.cents < LOW ? `<span class="st none">Low cash</span>` : ""}${isOld(n) ? `<span class="miss">from ${asOfTxt(n.asOf)}</span>` : ""}
      ${first}${chk}${s.add ? `<span class="in">Loaded this month ${money(s.add)}</span>` : ""}${c && !c.first ? `<span class="st ${offCls(c)}">${offLabel(c)}</span>` : ""}</span></a></li>`;
    return `<li><a class="loc" href="#atm/${esc(l.id)}">
      <span class="n"><span>${esc(l.name)}</span><span class="in">${s.add ? "+" + money(s.add) : ""}</span></span>
      <span class="s">${first}${chk}${c && !c.first ? `<span class="st ${offCls(c)}">${offLabel(c)}</span>` : ""}</span></a></li>`;
  }).join("");
  const W = withdrawals(ym), X = cashBox(ym), first = MONTHS[ym.slice(5) - 1] + " 1st";
  main.innerHTML = `${banner()}${newsHtml()}<span class="tag atm">ATM machines</span>
    <div class="board" aria-label="All locations, ${monthName(ym)}">
      ${N.length ? `<div class="wide"><div class="k">Cash in ${N.length === L.length ? `all ${L.length}` : `${N.length} of ${L.length}`} ATMs now</div><div class="v big">${money(N.reduce((a, n) => a + n.cents, 0))}</div><div class="k">TransAct, ${asOfTxt(oldest)}</div></div>` : ""}
      <div class="wide"><div class="k">Balance on the 1st, all locations${missing ? ` (${L.length - missing} of ${L.length} in)` : ""}</div><div class="v">${missing === L.length ? "—" : money(T.start)}</div>${firstNote(ym)}</div>
      ${X.any ? `${X.V.map(v => `<div><div class="k">${v.name} on the 1st</div><div class="v">${v.cents === null ? "—" : money(v.cents)}</div></div>`).join("")}
      <div class="wide"><div class="k">ATMs + bank + on hand, on the 1st${X.all ? "" : " (not all in yet)"}</div><div class="v y">${money(X.total)}</div></div>` : ""}
      <div><div class="k">Cash added this month</div><div class="v y">${money(T.add)}</div></div>
      <div><div class="k">Taken from the bank</div><div class="v">${money(total(W))}</div></div>
      ${T.comm ? `<div><div class="k">Store commission this month</div><div class="v">${money(T.comm)}</div></div>` : ""}
      ${T.sur ? `<div><div class="k">Surcharge income</div><div class="v y">${money(T.sur)}</div></div>` : ""}
      ${T.sur && T.comm ? `<div class="wide"><div class="k">Left after store commission</div><div class="v">${money(T.sur - T.comm)}</div></div>` : ""}
    </div>
    <p class="note">${missing ? `${missing} of ${L.length} locations don't have the 1st-of-month balance yet. TransAct sends it early on the 1st.` : `Every 1st-of-month balance is in.`} Tap a location to see its numbers or add cash.</p>
    <h3>Cash in bank and on hand, ${first}</h3>
    <p class="note">Type what you had on the 1st. It is added to the ATM balances above. You can change it any time.</p>
    <form id="fbox">
      <div class="two">${X.V.map(v => `<div><label for="box-${v.id}">${v.name}</label><div class="money"><input id="box-${v.id}" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${v.cents === null ? "" : (v.cents / 100).toFixed(2)}"></div></div>`).join("")}</div>
      <button class="btn ghost" type="submit">Save cash in bank and on hand</button>
    </form>
    <h3>Bank withdrawals, all stores</h3>
    <p class="note">Cash taken out of the bank to fill the ATMs. It is for all the stores together, so it isn't part of any one store.</p>
    ${W.length ? `<ul class="entries bank">${W.map(e => wdRow(e)).join("")}</ul>` : ""}
    <a class="btn ghost" href="#atm/${BANK}">${W.length ? "Add or change a bank withdrawal" : "+ Add a bank withdrawal"}</a>
    ${N.length ? "" : dayByDay(L)}
    <h3>Locations</h3>
    <ul class="locs">${items}</ul>
    ${N.length ? dayByDay(L) + `<h3>Why TransAct can look different</h3>
    <p class="note">TransAct changes with every withdrawal. This page shows the cash at the time written at the top. TransAct's total can also be higher, because it still counts ATMs that are closed.</p>` : ""}
    <button class="btn ghost" id="addloc" type="button">+ Add another location</button>`;
  if ($("#newsok")) $("#newsok").onclick = () => { News.clear(); render(); };
  $("#fbox").onsubmit = ev => {
    ev.preventDefault();
    const k = ym, N = X.V.map(v => { const el = $("#box-" + v.id), t = el.value.trim(); return { v, el, t, c: t === "" ? null : toCents(t) }; });
    const bad = N.find(n => n.t !== "" && n.c === null);
    if (bad) { toast(AMT_HINT); focusField(bad.el); return; }
    const ch = N.filter(n => n.c !== n.v.cents);   // only what changed, so the other phone's newer number isn't written over
    ch.forEach(n => put("s|" + k + "|" + n.v.id, { k: "start", ym: k, loc: n.v.id, cents: n.c }));
    document.activeElement.blur(); render(); done(ch.length ? "Saved for " + first : "Nothing changed");
  };
  $("#addloc").onclick = () => {
    const id = "L" + uid();
    put(id, { k: "loc", name: "Location " + (L.length + 1), ord: nextOrd(L) });
    location.hash = "#atm/" + id;
    toast("Location added", () => { remove(id); location.hash = "#atm"; });
  };
}

// One bank withdrawal in a list; `acts` adds its Edit and Delete buttons
const wdRow = (e, acts) => `<li><span class="d">${MONTHS[e.ym.slice(5) - 1].slice(0, 3)} ${e.day}</span>
  <span class="a out">${money(e.cents)}${e.by ? `<span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}</span>
  ${acts ? `<span class="acts3"><button type="button" data-edit="${esc(e.id)}">Edit</button><button type="button" data-del="${esc(e.id)}" aria-label="Delete ${money(e.cents)} on day ${e.day}">Delete</button></span>` : ""}</li>`;

// Cash added each day this month, with each location's own amount under the day's total
function dayByDay(L) {
  const names = new Map(L.map(l => [l.id, l.name])), days = new Map();
  for (const e of live("atm")) {
    if (e.type !== "in" || e.ym !== ym || !names.has(e.loc)) continue;
    const d = days.get(e.day) || { add: 0, list: [] };
    d.add += e.cents; d.list.push(e); days.set(e.day, d);
  }
  const mon = MONTHS[ym.slice(5) - 1].slice(0, 3);
  if (!days.size) return `<h3>Cash added, day by day</h3><p class="note">No cash added yet in ${monthName(ym)}.</p>`;
  return `<h3>Cash added, day by day</h3><ul class="days">${[...days.entries()].sort((a, b) => b[0] - a[0]).map(([day, d]) => `<li><details open>
    <summary><span class="d">${mon} ${day}</span><span class="a in">+${money(d.add)}</span></summary>
    <ul>${d.list.sort(byDay).map(e => `<li><span>${esc(names.get(e.loc))}${byTxt(e)}</span><span class="in">+${money(e.cents)}</span></li>`).join("")}</ul>
  </details></li>`).join("")}</ul>`;
}

const PEOPLE = ["Anu", "Shaju", "Emmanuel"];
let doneBy = lsGet("atm-by") || "";
const byTxt = e => e.by ? " · " + esc(e.by) : "";
function locPage(id) {
  const all = locs(), pos = all.findIndex(x => x.id === id), l = all[pos];
  if (!l) { location.hash = "#atm"; return; }
  // a location can be removed only while it has nothing entered in any month
  const used = live("atm").some(e => e.type === "in" && e.loc === id) || live("start").some(e => e.loc === id && e.cents != null) || live("comm").some(e => e.loc === id && (e.cents != null || e.chk))
    || live("cnt").some(e => e.loc === id) || live("sur").some(e => e.loc === id && e.cents != null);
  const s = sums(ym, id), mon = MONTHS[ym.slice(5) - 1], now = ym === curYm() ? nowOf(id) : null;
  const list = atmEntries(ym, id).map(e =>
    `<li><span class="d">${mon.slice(0, 3)} ${e.day}</span>
      <span class="a in">+${money(e.cents)}${e.by ? `<span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}</span>
      <span class="acts3"><button type="button" data-edit="${esc(e.id)}">Edit</button><button type="button" data-del="${esc(e.id)}" aria-label="Delete ${money(e.cents)} on day ${e.day}">Delete</button></span></li>`).join("");
  const C = cashCounts(id), last = C[C.length - 1], CM = C.filter(c => c.ym === ym).reverse();
  main.innerHTML = `<a class="back" href="#atm">‹ All ATM locations</a>
    <span class="tag atm">ATM</span>${titleHtml(l.name)}
    <div class="board">
      ${now ? `<div class="wide"><div class="k">Cash in ATM now${now.cents < LOW ? ` <span class="st none">Low cash</span>` : ""}</div><div class="v big">${money(now.cents)}</div><div class="k">TransAct, ${asOfTxt(now.asOf)}${isOld(now) ? ". This may be out of date." : ""}</div></div>` : ""}
      <div class="wide"><div class="k">Balance on the 1st</div><div class="v">${s.start === null ? "—" : money(s.start)}</div>${firstNote(ym, id)}</div>
      <div class="wide"><div class="k">Cash added</div><div class="v y">${money(s.add)}</div></div>
      ${s.comm === null ? "" : `<div class="wide"><div class="k">Store commission${commChk(ym, id) ? " · check #" + esc(commChk(ym, id)) : ""}</div><div class="v">${money(s.comm)}</div></div>`}
      ${s.sur === null ? "" : `<div><div class="k">Surcharge income</div><div class="v y">${money(s.sur)}</div></div>
      ${s.comm === null ? "" : `<div><div class="k">Left after commission</div><div class="v">${money(s.sur - s.comm)}</div></div>`}`}
    </div>
    ${now ? stepsHtml(id, ym) : ""}
    ${closeLoads(id, ym).map(([a, b]) => `<p class="warn"><b>Two loads close together:</b> ${money(a.cents)} on ${dayName(ym, a.day)} and ${money(b.cents)} on ${dayName(ym, b.day)}. If it was really one load, delete the wrong one below.</p>`).join("")}

    <h3>Add cash${esc(notNow(ym))}</h3>
    <p class="note">Took money out of the bank? Put it in <a href="#atm/${BANK}">Bank withdrawals</a>, because it is for all the stores.</p>
    <form id="fentry">
      <p class="lbl">Done by</p>
      <div class="people" role="group" aria-label="Done by">${peopleHtml()}</div>
      <div class="two">
        <div><label for="amt">Amount</label><div class="money"><input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" required></div></div>
        <div><label for="day">Day of month</label><input id="day" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${todayIn(ym)}" required></div>
      </div>
      <button class="btn" type="submit">Save</button>
    </form>

    <h3>Day by day</h3>
    ${list ? `<ul class="entries">${list}</ul>` : `<p class="note">Nothing added yet for ${monthName(ym)}.</p>`}

    <h3>Cash check${esc(notNow(ym))}</h3>
    <p class="note">${last ? `Last count: ${money(last.cents)} on ${dayName(last.ym, last.day)}.` : "Count the machine once to start. From the next count on, this shows if any cash is missing."} Count it before you put new cash in.</p>
    ${CM.length ? `<ul class="entries counts">${CM.map(c => `<li><span class="d">${mon.slice(0, 3)} ${c.day}</span><span class="a">${money(c.cents)} <span class="st ${offCls(c)}">${offLabel(c)}</span>${c.first ? "" : `<span class="desc">Should be ${money(c.want)}: ${money(c.prev.cents)} on ${dayName(c.prev.ym, c.prev.day)}${c.added ? ` + ${money(c.added)} added` : ""} − ${money(c.disp || 0)} taken out by customers</span>`}${c.by ? `<span class="by p-${esc(c.by.toLowerCase())}">${esc(c.by)}</span>` : ""}</span>
      <span class="acts3"><button type="button" data-del="${esc(c.id)}" aria-label="Delete the count of ${money(c.cents)} on day ${c.day}">Delete</button></span></li>`).join("")}</ul>` : ""}
    <form id="fcnt">
      <div class="two">
        <div><label for="cnt">Cash counted</label><div class="money"><input id="cnt" inputmode="decimal" autocomplete="off" placeholder="0.00"></div></div>
        <div><label for="cday">Day of month</label><input id="cday" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${todayIn(ym)}"></div>
      </div>
      <label for="disp">Taken out by customers since the last count</label><div class="money"><input id="disp" inputmode="decimal" autocomplete="off" placeholder="0.00"></div>
      <p class="note">It's on the machine's report, or the ATM company's website.${C.length ? "" : " Leave it empty for the first count."}</p>
      <p class="lbl">Done by</p>
      <div class="people" role="group" aria-label="Done by">${peopleHtml()}</div>
      <button class="btn navy" type="submit">Save count</button>
    </form>

    <h3>Balance on ${mon} 1st</h3>
    <p class="note">TransAct fills this in early on the 1st. Only type here if it's missing or wrong.</p>
    <form id="fstart"><div class="money"><input id="start" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Balance on the 1st" value="${s.start === null ? "" : (s.start / 100).toFixed(2)}"></div>
    <button class="btn ghost" type="submit">Save 1st-of-month balance</button></form>

    <h3>Location name</h3>
    <form id="fname"><input id="name" value="${esc(l.name)}" aria-label="Location name" autocomplete="off">
    <button class="btn ghost" type="submit">Save name</button></form>
    <div class="two moves">${pos > 0 ? `<button class="btn ghost" id="mvup" type="button">Move up</button>` : "<span></span>"}${pos < all.length - 1 ? `<button class="btn ghost" id="mvdn" type="button">Move down</button>` : ""}</div>
    ${used ? "" : `<button class="danger-link" id="rmloc" type="button">Remove this location</button>`}`;

  // order on the ATM list: swap with the one above or below (numbers them 1, 2, 3… so the swap always shows)
  const move = d => {
    const L = locs(), i = L.findIndex(x => x.id === id);
    [L[i], L[i + d]] = [L[i + d], L[i]];
    L.forEach((x, j) => { if (x.ord !== j + 1) { const { id: lid, ...it } = x; put(lid, Object.assign(it, { ord: j + 1 }), true); } });
    save(); Sync.soon(); render(); done(`Moved ${d < 0 ? "up" : "down"}: now ${i + d + 1} of ${L.length}`);
  };
  if ($("#mvup")) $("#mvup").onclick = () => move(-1);
  if ($("#mvdn")) $("#mvdn").onclick = () => move(1);
  if ($("#rmloc")) $("#rmloc").onclick = () => {
    if (!confirm(`Remove ${l.name}? It has no entries in any month.`)) return;
    const before = Object.assign({}, db.items[id]);
    remove(id); location.hash = "#atm";
    toast(l.name + " removed", () => put(id, Object.assign({}, before, { del: false })));
  };

  $("#fstart").onsubmit = ev => {
    ev.preventDefault();
    const v = $("#start").value.trim(), c = v === "" ? null : toCents(v);
    if (v !== "" && c === null) { toast(AMT_HINT); focusField($("#start")); return; }
    put("s|" + ym + "|" + id, { k: "start", ym, loc: id, cents: c });
    document.activeElement.blur(); render(); done(c === null ? "1st balance cleared" : "1st balance saved: " + money(c));
  };
  bindPeople();
  $("#fcnt").onsubmit = ev => {
    ev.preventDefault();
    if (tooSoon("cnt")) return;
    const c = toCents($("#cnt").value), dv = $("#disp").value.trim(), disp = dv === "" ? null : toCents(dv), day = parseInt($("#cday").value, 10);
    if (c === null) { toast(AMT_HINT); focusField($("#cnt")); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); focusField($("#cday")); return; }
    if (ym + "-" + pad(day) > iso(new Date())) { toast("That day hasn't come yet. Check the month and day."); focusField($("#cday")); return; }
    if (dv !== "" && disp === null) { toast(AMT_HINT); focusField($("#disp")); return; }
    // only the very first count can go without it: later ones are compared with the one before
    if (disp === null && C.some(x => x.ym + "-" + pad(x.day) <= ym + "-" + pad(day))) { toast("Type how much customers took out. Type 0 if none."); focusField($("#disp")); return; }
    if (!doneBy) { toast("Tap who did it: " + PEOPLE.join(", ")); return; }
    const eid = uid();
    put(eid, { k: "cnt", ym, loc: id, cents: c, disp, day, by: doneBy, at: Date.now() }); justSaved("cnt");
    document.activeElement.blur(); render();
    toast("Count saved: " + offLabel(cashCounts(id).find(x => x.id === eid)), () => remove(eid));
  };
  $("#fentry").onsubmit = ev => {
    ev.preventDefault();
    if (tooSoon("entry")) return;
    const c = toCents($("#amt").value), day = parseInt($("#day").value, 10);
    if (!c) { toast(AMT_HINT); focusField($("#amt")); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); focusField($("#day")); return; }
    if (!doneBy) { toast("Tap who did it: " + PEOPLE.join(", ")); return; }
    const eid = uid();
    // the same amount within 3 days, or nearly the same within a day: TransAct can be a little off from what was typed
    const twin = atmEntries(ym, id).find(e => Math.abs(e.day - day) <= (e.cents === c ? 3 : 1) && Math.abs(e.cents - c) <= (e.cents === c ? 0 : Math.max(e.cents, c) * 0.05));
    // TransAct's load is its new total less what it thought was inside, so it can be a little short: the typed amount wins
    if (twin && twin.cents !== c && twin.id.startsWith("tr-") && confirm(`TransAct has ${money(twin.cents)} on ${dayName(ym, twin.day)} for ${l.name}.\n\nIs this the same load? OK changes it to your ${money(c)}.`)) {
      const { id: _, ...was } = twin;
      put(twin.id, Object.assign({}, was, { cents: c, by: doneBy })); justSaved("entry");
      document.activeElement.blur(); render();
      toast("Changed to " + money(c), () => put(twin.id, was));
      return;
    }
    if (twin && !confirm(`${money(twin.cents)} on ${dayName(ym, twin.day)} is already in for ${l.name}. TransAct adds loads by itself.\n\nAdd ${money(c)} as a second load?`)) return;
    put(eid, { k: "atm", ym, loc: id, type: "in", cents: c, day, by: doneBy, at: Date.now(), dev: Sync.dev }); justSaved("entry");
    document.activeElement.blur(); render();
    toast("Added " + money(c) + " on " + dayName(ym, day), () => remove(eid));
  };
  bindQuickEdits(id, l);
  bindDeletes();
  $("#fname").onsubmit = ev => {
    ev.preventDefault();
    const n = $("#name").value.trim();
    if (!nameOk(locs(), id, n)) { focusField($("#name")); return; }
    const { id: _, ...it } = l; put(id, Object.assign(it, { name: n }));
    document.activeElement.blur(); render(); done("Name saved");
  };
}

// Bank withdrawals: one list for all the stores
function bankPage() {
  const W = withdrawals(ym);
  main.innerHTML = `<a class="back" href="#atm">‹ All ATM locations</a>
    <span class="tag atm">ATM</span><h2>Bank withdrawals</h2>
    <p class="note">Cash taken out of the bank to fill the ATMs. It is for all the stores together, so it isn't part of any one store and doesn't change the cash in any ATM.</p>
    <div class="board"><div class="wide"><div class="k">Taken from the bank in ${monthName(ym)}</div><div class="v big">${money(total(W))}</div></div></div>
    <h3>Add a bank withdrawal${esc(notNow(ym))}</h3>
    <form id="fbank">
      <p class="lbl">Done by</p>
      <div class="people" role="group" aria-label="Done by">${peopleHtml()}</div>
      <div class="two">
        <div><label for="amt">Amount</label><div class="money"><input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" required></div></div>
        <div><label for="day">Day of month</label><input id="day" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${todayIn(ym)}" required></div>
      </div>
      <button class="btn" type="submit">Save</button>
    </form>
    <h3>Day by day</h3>
    ${W.length ? `<ul class="entries">${W.map(e => wdRow(e, true)).join("")}</ul>` : `<p class="note">No bank withdrawals yet for ${monthName(ym)}.</p>`}`;
  bindPeople();
  $("#fbank").onsubmit = ev => {
    ev.preventDefault();
    if (tooSoon("entry")) return;
    const c = toCents($("#amt").value), day = parseInt($("#day").value, 10);
    if (!c) { toast(AMT_HINT); focusField($("#amt")); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); focusField($("#day")); return; }
    if (!doneBy) { toast("Tap who did it: " + PEOPLE.join(", ")); return; }
    const eid = uid();
    put(eid, { k: "atm", ym, loc: BANK, type: "out", cents: c, day, by: doneBy, at: Date.now(), dev: Sync.dev }); justSaved("entry");
    document.activeElement.blur(); render();
    toast("Bank withdrawal " + money(c) + " on " + dayName(ym, day), () => remove(eid));
  };
  bindQuickEdits();
  bindDeletes();
}
function bindPeople() {
  main.querySelectorAll("[data-by]").forEach(b => b.onclick = () => {
    doneBy = b.dataset.by; lsSet("atm-by", doneBy);
    main.querySelectorAll("[data-by]").forEach(x => x.setAttribute("aria-pressed", x.dataset.by === doneBy));
  });
}
function bindDeletes() {
  main.querySelectorAll("[data-del]").forEach(b => b.onclick = () => {
    const eid = b.dataset.del, gone = db.items[eid];
    remove(eid); render();
    toast("Deleted " + money(gone.cents), () => put(eid, Object.assign({}, gone, { del: false })));
  });
}

// ---------- rent ----------
// Each line on her monthly sheet is its own item: a name, what it's for, and the amount due every month.
// Paid Y/N is worked out from the payments logged on it that month.
const PTYPES = ["Rent", "Inventory payment", "Loan payment", "Property tax", "Insurance", "Employee tax", "Accounting fee", "Internet"];
// Types and bank accounts match whatever the capitals or spaces: "rent " is Rent, "wells fargo" is the account she has
const canonType = t => { const s = String(t || "").trim(); return PTYPES.find(x => x.toLowerCase() === s.toLowerCase()) || s; };
const ptypeOf = e => canonType(e.ptype) || "Rent";
const itemType = p => canonType(p.ptype) || "Rent";
const uniqCI = list => { const m = new Map(); for (const v of list) { const s = String(v || "").trim(), key = s.toLowerCase(); if (s && !m.has(key)) m.set(key, s); } return [...m.values()]; };
let payType = "Rent", payFor = null, payPage = null;   // payPage: "item|month" whose payment form is on screen
// A rent item counts from its start month (from) up to, not including, its end month (end): "YYYY-MM", both optional
const activeIn = (p, k) => (!p.from || k >= p.from) && (!p.end || k < p.end);
// Amount due in a month: the latest amount set on or before that month, so changing it never rewrites past months.
// Months the item isn't tracked in have nothing due (null).
function dueOf(p, k) {
  if (!activeIn(p, k)) return null;
  let v = p.rent;
  for (const m of Object.keys(p.amts || {}).sort()) if (m <= k) v = p.amts[m];
  return v;
}
// The items listed for month k: the ones tracked that month, plus any with payments or expenses logged in it
function propsIn(k, P = props()) {
  const used = new Set();
  for (const e of live("pay")) if (e.ym === k) used.add(e.prop);
  for (const e of live("exp")) if (e.ym === k) used.add(e.prop);
  return P.filter(p => activeIn(p, k) || used.has(p.id));
}
function rentSums(k, p) {
  const all = payments(k, p.id), got = all.reduce((a, e) => a + e.cents, 0);
  const due = dueOf(p, k);
  // due 0 is "Nothing due" and counts as paid; null is "not set"
  const status = due === null ? (got > 0 ? "paid" : "none") : got >= due ? "paid" : got > 0 ? "part" : "none";
  const dep = !all.length ? "" : all.every(e => e.dep) ? "yes" : all.some(e => e.dep) ? "part" : "no";
  const accts = uniqCI(all.map(e => e.acct));
  return { got, due, status, left: due ? Math.max(0, due - got) : 0, dep, accts, count: all.length, off: !activeIn(p, k) };
}
const stLabel = s => s.status === "paid" ? (s.due === 0 && !s.got ? "Nothing due" : "Paid") : s.status === "part" ? "Owes " + money(s.left) : "Not paid";
const depLabel = s => s.dep === "yes" ? "Deposited" : s.dep === "part" ? "Partly deposited" : s.dep === "no" ? "Not deposited" : "";
const accounts = () => uniqCI(live("pay").sort((a, b) => (a.at || 0) - (b.at || 0)).map(e => e.acct)).sort();
const canonAcct = a => { const s = String(a || "").trim(); return accounts().find(x => x.toLowerCase() === s.toLowerCase()) || s; };
const peopleHtml = () => PEOPLE.map(n => `<button type="button" data-by="${n}" class="p-${n.toLowerCase()}" aria-pressed="${doneBy === n}"><span class="av" aria-hidden="true">${n[0]}</span>${n}</button>`).join("");

// Reminders on the Rent page, for today whatever month is on screen: rent past its due day, and leases ending within 60 days
const LEASE_DAYS = 60;
function lateRent() {
  const k = curYm(), d = new Date().getDate();
  return propsIn(k).filter(p => p.dueDay && d > Math.min(p.dueDay, daysIn(k))).map(p => ({ p, s: rentSums(k, p) })).filter(x => x.s.left > 0);
}
function endingLeases() {
  const t = iso(new Date()), n = new Date(), soon = iso(new Date(n.getFullYear(), n.getMonth(), n.getDate() + LEASE_DAYS));
  return props().filter(p => p.leaseEnd && p.leaseEnd <= soon && activeIn(p, curYm())).sort((a, b) => a.leaseEnd.localeCompare(b.leaseEnd)).map(p => ({ p, past: p.leaseEnd < t }));
}
function rentNotices() {
  const L = lateRent(), E = endingLeases();
  return (L.length ? `<div class="warn"><b>Late for ${MONTHS[new Date().getMonth()]}</b><ul class="late">${L.map(({ p, s }) => `<li><a href="#rent/${esc(p.id)}">${esc(p.name)}</a> owes ${money(s.left)}, was due ${dayName(curYm(), Math.min(p.dueDay, daysIn(curYm())))}</li>`).join("")}</ul></div>` : "")
    + (E.length ? `<div class="warn"><b>Leases to renew</b><ul class="late">${E.map(({ p, past }) => `<li><a href="#rent/${esc(p.id)}">${esc(p.name)}</a> ${past ? "ended" : "ends"} ${esc(nice(p.leaseEnd))}</li>`).join("")}</ul></div>` : "");
}
function rentHome() {
  const P = propsIn(ym);
  let due = 0, got = 0, paid = 0, undep = 0, owed = 0;
  const items = P.map(p => {
    const s = rentSums(ym, p);
    due += s.due || 0; got += s.got; owed += s.left; if (s.status === "paid") paid++; if (s.dep === "no" || s.dep === "part") undep++;
    return `<li><a class="loc" href="#rent/${esc(p.id)}">
      <span class="n"><span>${esc(p.name)}</span><span class="st ${s.status}">${stLabel(s)}</span></span>
      <span class="s"><span class="ptag">${esc(itemType(p))}</span><span>${s.off ? "Not tracked this month" : "Due " + (s.due === null ? "not set" : money(s.due))}</span>${s.got ? `<span class="in">Paid ${money(s.got)}</span>` : ""}${s.dep ? `<span class="dep ${s.dep}">${depLabel(s)}</span>` : ""}</span></a></li>`;
  }).join("");
  main.innerHTML = `<div class="rentpage">${banner()}${rentNotices()}<span class="tag rent">Rent &amp; payments</span>
    <div class="board rent" aria-label="${monthName(ym)}">
      <div><div class="k">Due this month</div><div class="v">${money(due)}</div></div>
      <div><div class="k">Received</div><div class="v y">${money(got)}</div></div>
      <div><div class="k">Still owed</div><div class="v">${money(owed)}</div></div>
      <div><div class="k">Paid in full</div><div class="v">${paid} of ${P.length}</div></div>
    </div>
    <p class="note">${undep ? `${undep} paid ${undep === 1 ? "item hasn't" : "items haven't"} been marked deposited. ` : ""}Tap an item to record a payment. The Monthly table in Reports shows this month like her paper sheet.</p>
    <ul class="locs">${items}</ul>
    <button class="btn ghost" id="addprop" type="button">+ Add an item</button></div>`;
  $("#addprop").onclick = () => {
    const id = "P" + uid(), all = props();
    put(id, { k: "prop", name: "New item " + (all.length + 1), rent: null, ptype: "Rent", ord: nextOrd(all), from: curYm() });
    blankItem = { id, u: db.items[id].u };
    location.hash = "#rent/" + id;
  };
}

function propPage(id) {
  const p = props().find(x => x.id === id);
  if (!p) { location.hash = "#rent"; return; }
  if (payFor !== id) { payFor = id; payType = PTYPES.includes(itemType(p)) ? itemType(p) : "Other"; }
  const s = rentSums(ym, p), mon = MONTHS[ym.slice(5) - 1], A = accounts(), X = expenses(ym, id);
  // pre-fill the amount owed only when the page opens, never on the redraw after a save (a double tap can't pay it twice)
  const opened = payPage !== id + "|" + ym; payPage = id + "|" + ym;
  const used = live("pay").some(e => e.prop === id) || live("exp").some(e => e.prop === id);
  const list = payments(ym, id).map(e =>
    `<li><span class="d">${mon.slice(0, 3)} ${e.day}</span><span class="a in">+${money(e.cents)}<span class="tags"><span class="ptag">${esc(ptypeOf(e))}</span>${e.by ? `<span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}${e.acct ? `<span class="acct">${esc(e.acct)}</span>` : ""}<span class="dep ${e.dep ? "yes" : "no"}">${e.dep ? "Deposited" : "Not deposited"}</span></span></span>
      <span class="acts3">${e.dep ? "" : `<button type="button" data-dep="${esc(e.id)}">Mark deposited</button>`}<button type="button" data-edit="${esc(e.id)}">Edit</button><button type="button" data-del="${esc(e.id)}" aria-label="Delete ${money(e.cents)} on day ${e.day}">Delete</button></span></li>`).join("");
  const otherType = PTYPES.includes(itemType(p)) ? "" : p.ptype;
  main.innerHTML = `<div class="rentpage"><a class="back" href="#rent">‹ All items</a>
    <span class="tag rent">${esc(itemType(p))}</span>${titleHtml(p.name)}
    ${s.off ? `<p class="warn">Not tracked in ${esc(monthName(ym))}: ${p.from && ym < p.from ? `it starts in ${esc(monthName(p.from))}` : `stopped from ${esc(monthName(p.end))} on`}. <button type="button" class="linkbtn" id="track">Track it in ${mon} too</button></p>` : ""}
    <div class="board rent">
      <div><div class="k">Due each month</div><div class="v">${s.due === null ? "—" : money(s.due)}</div></div>
      <div><div class="k">Paid in ${mon}</div><div class="v y">${money(s.got)}</div></div>
      <div><div class="k">Paid?</div><div class="v">${stLabel(s)}</div></div>
      <div><div class="k">Deposited?</div><div class="v">${s.dep ? depLabel(s).replace(" deposited", "") .replace("Deposited", "Yes").replace("Not", "No") : "—"}</div></div>
    </div>

    <h3>Amount due each month</h3>
    ${s.due === null && !s.off ? `<p class="warn"><b>Due not set.</b> Type how much this is each month, then tap Save amount due.</p>` : ""}
    <form id="fdue"><div class="money"><input id="rent" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Amount due each month" value="${s.due === null ? "" : (s.due / 100).toFixed(2)}"></div>
      <p class="note">A new amount counts from ${mon} on. Earlier months keep their old amount.</p>
      <button class="btn ghost" type="submit">Save amount due</button></form>

    <h3>Record a payment for ${ym === curYm() ? mon : esc(monthName(ym)) + " — not this month"}</h3>
    <form id="fpay">
      <p class="lbl">Payment type</p>
      <div class="ptypes" role="group" aria-label="Payment type">${[...PTYPES, "Other"].map(t => `<button type="button" data-pt="${t}" aria-pressed="${payType === t}">${t}</button>`).join("")}</div>
      <div id="otherbox"${payType === "Other" ? "" : " hidden"}><label for="otype">What kind of payment?</label><input id="otype" autocomplete="off" placeholder="e.g. Repair, Utilities" value="${esc(otherType)}"></div>
      <p class="lbl">Done by</p>
      <div class="people" role="group" aria-label="Done by">${peopleHtml()}</div>
      <div class="two">
        <div><label for="amt">Amount</label><div class="money"><input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${opened && s.left ? (s.left / 100).toFixed(2) : ""}" required></div></div>
        <div><label for="day">Day paid</label><input id="day" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${todayIn(ym)}" required></div>
      </div>
      <p class="lbl">Deposited?</p>
      <div class="yn" role="group" aria-label="Deposited"><button type="button" data-yn="yes" aria-pressed="false">Yes</button><button type="button" data-yn="no" aria-pressed="true">Not yet</button></div>
      <p class="lbl">Cash or which bank account? <span class="opt">(optional)</span></p>
      <div class="ptypes" role="group" aria-label="Cash or bank account">${["Cash", ...A.filter(a => a.toLowerCase() !== "cash")].map(a => `<button type="button" data-ac="${esc(a)}" aria-pressed="false">${esc(a)}</button>`).join("")}<button type="button" data-ac="" id="newac" aria-pressed="false">+ Bank account</button></div>
      <div id="acctbox" hidden><label for="acct">Bank account name</label><input id="acct" autocomplete="off" placeholder="e.g. Wells Fargo checking"></div>
      <button class="btn navy" type="submit">Save payment for ${mon}</button>
    </form>

    <h3>Payments in ${mon}</h3>
    ${list ? `<ul class="entries">${list}</ul>` : `<p class="note">No payments yet for ${monthName(ym)}.</p>`}

    <h3>Additional expenses in ${mon}</h3>
    <p class="note">Money paid out for this place or its tenant, like repairs or supplies.</p>
    ${X.length ? `<ul class="entries">${X.map(e => `<li><span class="d">${mon.slice(0, 3)} ${e.day}</span><span class="a out">−${money(e.cents)}<span class="desc">${esc(e.desc || "")}</span>${e.by ? `<span class="tags"><span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span></span>` : ""}</span>
      <span class="acts3"><button type="button" data-edit="${esc(e.id)}">Edit</button><button type="button" data-del="${esc(e.id)}" aria-label="Delete expense ${money(e.cents)}">Delete</button></span></li>`).join("")}</ul>
      <p class="note">Total: <b>${money(X.reduce((a, e) => a + e.cents, 0))}</b></p>` : ""}
    <form id="fexp">
      <div class="two">
        <div><label for="xamt">Amount</label><div class="money"><input id="xamt" inputmode="decimal" autocomplete="off" placeholder="0.00"></div></div>
        <div><label for="xday">Day</label><input id="xday" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${todayIn(ym)}"></div>
      </div>
      <label for="xdesc">Description</label><input id="xdesc" autocomplete="off" placeholder="e.g. Fixed the AC unit">
      <p class="lbl">Done by</p>
      <div class="people" role="group" aria-label="Done by">${peopleHtml()}</div>
      <button class="btn ghost" type="submit">Add expense</button>
    </form>

    <h3>Shareholders <span class="opt">(optional)</span></h3>
    ${sharesHtml(p, s)}

    <h3>Item details</h3>
    <form id="fitem">
      <label for="name">Name</label><input id="name" value="${esc(p.name)}" autocomplete="off">
      <label for="itype">What it's for</label><input id="itype" list="itypes" autocomplete="off" value="${esc(itemType(p))}">
      <datalist id="itypes">${PTYPES.map(t => `<option value="${t}">`).join("")}</datalist>
      <div class="two">
        <div><label for="dueday">Due day <span class="opt">(optional)</span></label><input id="dueday" type="number" inputmode="numeric" min="1" max="31" placeholder="e.g. 5" value="${p.dueDay || ""}"></div>
        <div><label for="lease">Lease ends <span class="opt">(optional)</span></label><input id="lease" type="date" value="${esc(p.leaseEnd || "")}"></div>
      </div>
      <p class="note">The Rent page shows a reminder when it's late, and ${LEASE_DAYS} days before the lease ends.</p>
      <button class="btn ghost" type="submit">Save item details</button>
    </form>
    ${s.off && used ? "" : `<button class="danger-link" id="rm" type="button">Remove this item</button>`}</div>`;

  const { id: _, ...base } = p;
  let dep = false, acctPick = "";
  main.querySelectorAll("[data-yn]").forEach(b => b.onclick = () => {
    dep = b.dataset.yn === "yes";
    main.querySelectorAll("[data-yn]").forEach(x => x.setAttribute("aria-pressed", x === b));
  });
  main.querySelectorAll("[data-ac]").forEach(b => b.onclick = () => {
    const on = b.getAttribute("aria-pressed") !== "true";   // tap again to clear
    main.querySelectorAll("[data-ac]").forEach(x => x.setAttribute("aria-pressed", on && x === b));
    acctPick = on ? b.dataset.ac : "";
    $("#acctbox").hidden = !(on && b.id === "newac");
    if (on && b.id === "newac") $("#acct").focus();
  });
  $("#fpay").onsubmit = ev => {
    ev.preventDefault();
    if (tooSoon("pay")) return;
    const c = toCents($("#amt").value), day = parseInt($("#day").value, 10);
    if (!c) { toast(AMT_HINT); focusField($("#amt")); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); focusField($("#day")); return; }
    const ptype = payType === "Other" ? canonType($("#otype").value) : payType;
    if (!ptype) { toast("Type what kind of payment it is"); focusField($("#otype")); return; }
    if (!doneBy) { toast("Tap who did it: " + PEOPLE.join(", ")); return; }
    const acct = canonAcct(!$("#acctbox").hidden ? $("#acct").value : acctPick);
    if (s.due > 0 && c > 2 * s.due && !confirm(`${money(c)} is more than twice the ${money(s.due)} due for ${monthName(ym)}. Save it anyway?`)) return;
    const eid = uid();
    put(eid, { k: "pay", ym, prop: id, cents: c, day, ptype, by: doneBy, dep, acct, at: Date.now() }); justSaved("pay");
    document.activeElement.blur(); render();
    toast(ptype + " " + money(c) + " saved on " + dayName(ym, day), () => remove(eid));
  };
  main.querySelectorAll("[data-pt]").forEach(b => b.onclick = () => {
    payType = b.dataset.pt;
    main.querySelectorAll("[data-pt]").forEach(x => x.setAttribute("aria-pressed", x === b));
    $("#otherbox").hidden = payType !== "Other";
    if (payType === "Other") $("#otype").focus();
  });
  // both Done by pickers on this page (payment and expense) show the same person
  main.querySelectorAll("[data-by]").forEach(b => b.onclick = () => {
    doneBy = b.dataset.by; lsSet("atm-by", doneBy);
    main.querySelectorAll("[data-by]").forEach(x => x.setAttribute("aria-pressed", x.dataset.by === doneBy));
  });
  main.querySelectorAll("[data-dep]").forEach(b => b.onclick = () => {
    const eid = b.dataset.dep, it = db.items[eid];
    const ans = prompt("Which bank account? (optional, leave blank to skip)", it.acct && it.acct !== "Cash" ? it.acct : "");
    if (ans === null) return;
    const acct = canonAcct(ans) || it.acct || "";
    put(eid, Object.assign({}, it, { dep: true, acct })); render(); toast("Marked deposited" + (acct ? " · " + acct : ""), () => put(eid, Object.assign({}, it)));
  });
  main.querySelectorAll("[data-del]").forEach(b => b.onclick = () => {
    const eid = b.dataset.del, gone = db.items[eid];
    remove(eid); render();
    toast("Deleted " + money(gone.cents), () => put(eid, Object.assign({}, gone, { del: false })));
  });
  bindQuickEdits(id, p);
  bindShares(id, p);
  $("#fexp").onsubmit = ev => {
    ev.preventDefault();
    if (tooSoon("exp")) return;
    const c = toCents($("#xamt").value), day = parseInt($("#xday").value, 10), desc = $("#xdesc").value.trim();
    if (!c) { toast(AMT_HINT); focusField($("#xamt")); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); focusField($("#xday")); return; }
    if (!desc) { toast("Add a short description"); focusField($("#xdesc")); return; }
    if (!doneBy) { toast("Tap who did it: " + PEOPLE.join(", ")); return; }
    const eid = uid();
    put(eid, { k: "exp", ym, prop: id, cents: c, day, desc, by: doneBy, at: Date.now() }); justSaved("exp");
    document.activeElement.blur(); render(); toast("Expense " + money(c) + " saved on " + dayName(ym, day), () => remove(eid));
  };
  // What the amount-due box changes on the item; null when it isn't an amount
  const dueChange = () => {
    const v = $("#rent").value.trim(), c = v === "" ? null : toCents(v), upd = {};
    if (v !== "" && c === null) { toast(AMT_HINT); focusField($("#rent")); return null; }
    if (c !== dueOf(p, ym)) {
      upd.amts = Object.assign({}, p.amts || {}, { [ym]: c });
      // an amount set in a month the item isn't tracked in starts tracking it there
      if (p.from && ym < p.from) upd.from = ym;
      if (p.end && ym >= p.end) upd.end = null;
    }
    return upd;
  };
  $("#fdue").onsubmit = ev => {
    ev.preventDefault();
    const upd = dueChange(); if (!upd) return;
    if (!upd.amts) { done("Nothing changed"); return; }
    const before = Object.assign({}, db.items[id]), c = upd.amts[ym];
    payPage = null;   // the payment box below fills in the new amount owed
    put(id, Object.assign({}, base, upd)); document.activeElement.blur(); render();
    toast(c === null ? "Amount due cleared" : "Due each month: " + money(c), () => put(id, before));
  };
  $("#fitem").onsubmit = ev => {
    ev.preventDefault();
    const n = $("#name").value.trim(), t = canonType($("#itype").value) || "Rent", due = dueChange();   // an amount typed above is saved too
    if (!due) return;
    if (!nameOk(props(), id, n)) { focusField($("#name")); return; }
    const dd = $("#dueday").value.trim(), dueDay = dd === "" ? null : Number(dd), le = $("#lease");
    if ($("#dueday").validity.badInput || (dueDay !== null && !(Number.isInteger(dueDay) && dueDay >= 1 && dueDay <= 31))) { toast("The due day is a day from 1 to 31"); focusField($("#dueday")); return; }
    if (le.validity.badInput || (le.value && !/^20\d\d-/.test(le.value))) { toast("Check the date the lease ends"); focusField(le); return; }
    payFor = null;
    const upd = Object.assign({ name: n, ptype: t }, due);
    if (dueDay !== (p.dueDay || null)) upd.dueDay = dueDay;
    if ((le.value || null) !== (p.leaseEnd || null)) upd.leaseEnd = le.value || null;
    put(id, Object.assign({}, base, upd)); document.activeElement.blur(); render(); done("Saved");
  };
  if ($("#track")) $("#track").onclick = () => {
    const before = Object.assign({}, db.items[id]), upd = {};
    if (p.from && ym < p.from) upd.from = ym;
    if (p.end && ym >= p.end) upd.end = null;
    put(id, Object.assign({}, base, upd)); render(); toast(`${p.name} is tracked in ${monthName(ym)}`, () => put(id, before));
  };
  // Remove: an item with no payments or expenses is deleted; otherwise it stops being tracked from this month on,
  // and stays in earlier months and reports
  if ($("#rm")) $("#rm").onclick = () => {
    const before = Object.assign({}, db.items[id]);
    if (!used) {
      if (!confirm(`Remove ${p.name}? It has no payments or expenses.`)) return;
      remove(id); location.hash = "#rent";
      toast(p.name + " removed", () => put(id, Object.assign({}, before, { del: false })));
      return;
    }
    if (!confirm(`Stop tracking ${p.name} from ${monthName(ym)}? It stays in earlier months and reports.`)) return;
    put(id, Object.assign({}, base, { end: ym })); location.hash = "#rent";
    toast(`${p.name} isn't tracked from ${monthName(ym)} on`, () => put(id, before));
  };
}

// ---------- quick edits: rename in place, fix any entry right in the list ----------
function titleHtml(name) {
  return `<div class="ttl"><h2>${esc(name)}</h2><button type="button" class="pen" id="ren" aria-label="Rename">✎ Rename</button></div>`;
}
// A name is required; a name another location or item already has needs a yes
function nameOk(list, id, n) {
  if (!n) { toast("Type a name"); return false; }
  const dup = list.find(x => x.id !== id && x.name.trim().toLowerCase() === n.toLowerCase());
  return !dup || confirm(`There is already one called "${dup.name}". Use this name anyway?`);
}
function bindQuickEdits(id, obj) {
  const ren = $("#ren");
  if (ren) ren.onclick = () => {
    if (main.querySelector(".qe2")) { render(); $("#ren").click(); return; }   // one edit box at a time
    const box = ren.parentElement;
    box.innerHTML = `<form class="qe"><input id="qname" value="${esc(obj.name)}" aria-label="Name" autocomplete="off"><button class="btn sm" type="submit">Save</button><button class="btn ghost sm" type="button" id="qcancel">Cancel</button></form>`;
    $("#qname").focus(); $("#qname").select();
    $("#qcancel").onclick = () => render();
    box.querySelector("form").onsubmit = ev => {
      ev.preventDefault();
      const n = $("#qname").value.trim();
      if (!nameOk(obj.k === "loc" ? locs() : props(), id, n)) { focusField($("#qname")); return; }
      const { id: _, ...base } = obj; const before = Object.assign({}, db.items[id]);
      put(id, Object.assign(base, { name: n })); document.activeElement.blur(); render(); toast("Renamed", () => put(id, before));
    };
  };
  main.querySelectorAll("[data-edit]").forEach(b => b.onclick = () => {
    const eid = b.dataset.edit;
    // one edit box at a time: close any other first
    if (main.querySelector(".qe, .qe2")) { render(); const again = main.querySelector(`[data-edit="${CSS.escape(eid)}"]`); if (again) again.click(); return; }
    const e = db.items[eid], li = b.closest("li"), isPay = e.k === "pay", isExp = e.k === "exp";
    const A = ["Cash", ...accounts().filter(a => a.toLowerCase() !== "cash")];
    li.classList.add("editing");
    li.innerHTML = `<form class="qe2">
      <div class="two"><div><label for="qamt">Amount</label><div class="money"><input name="amt" id="qamt" inputmode="decimal" value="${(e.cents / 100).toFixed(2)}"></div></div>
      <div><label for="qday">Day</label><input name="day" id="qday" type="number" inputmode="numeric" min="1" max="${daysIn(e.ym)}" value="${e.day}"></div></div>
      ${isExp ? `<label for="qdesc">Description</label><input name="desc" id="qdesc" value="${esc(e.desc || "")}">` : isPay ? `<label for="qptype">Payment type</label><input name="ptype" id="qptype" list="qtypes" value="${esc(ptypeOf(e))}"><datalist id="qtypes">${PTYPES.map(t => `<option value="${t}">`).join("")}</datalist>` : ""}
      <label for="qby">Done by</label><select name="by" id="qby"><option value="">—</option>${PEOPLE.map(n => `<option${e.by === n ? " selected" : ""}>${n}</option>`).join("")}</select>
      ${isPay ? `<div class="two"><div><label for="qdep">Deposited?</label><select name="dep" id="qdep"><option value="1"${e.dep ? " selected" : ""}>Yes</option><option value=""${e.dep ? "" : " selected"}>Not yet</option></select></div>
        <div><label for="qacct">Cash / bank account</label><input name="acct" id="qacct" list="qaccts" value="${esc(e.acct || "")}" placeholder="optional"><datalist id="qaccts">${A.map(a => `<option value="${esc(a)}">`).join("")}</datalist></div></div>` : ""}
      <div class="two"><button class="btn" type="submit">Save changes</button><button class="btn ghost" type="button" data-cancel>Cancel</button></div>
    </form>`;
    const f = li.querySelector("form");
    f.querySelector("[data-cancel]").onclick = () => render();
    f.amt.focus(); f.amt.select();
    f.onsubmit = ev => {
      ev.preventDefault();
      if (tooSoon("edit")) return;
      const c = toCents(f.amt.value), day = parseInt(f.day.value, 10);
      if (!c) { toast(AMT_HINT); focusField(f.amt); return; }
      if (!(day >= 1 && day <= daysIn(e.ym))) { toast("Pick a day from 1 to " + daysIn(e.ym)); focusField(f.day); return; }
      if (isExp && !f.desc.value.trim()) { toast("Add a short description"); focusField(f.desc); return; }
      const { id: _, ...base } = Object.assign({}, e), before = Object.assign({}, e);
      const upd = { cents: c, day, by: f.by.value };
      if (isExp) upd.desc = f.desc.value.trim();
      else if (isPay) Object.assign(upd, { ptype: canonType(f.ptype.value) || "Rent", dep: !!f.dep.value, acct: canonAcct(f.acct.value) });
      put(eid, Object.assign(base, upd)); justSaved("edit"); document.activeElement.blur(); render(); toast("Changed to " + money(c), () => put(eid, before));
    };
  });
}

// ---------- shareholders on a rent item (name and %) ----------
// Shareholders and the amount they split, as of month k: the latest set on or before k, like amounts due.
// The split amount is blank (null) to follow the amount due.
function sharesOf(p, k) {
  let v = { shares: p.shares || [], base: p.shareBase || null };
  for (const m of Object.keys(p.shareHist || {}).sort()) if (m <= k) v = { shares: p.shareHist[m].shares || [], base: p.shareHist[m].base || null };
  return v;
}
// Each part of `cents` by percent, rounded so the parts add up exactly to the total (largest remainder)
function splitCents(cents, pcts) {
  const tot = pcts.reduce((a, x) => a + x, 0), target = Math.abs(tot - 100) < 1e-6 ? cents : Math.round(cents * tot / 100);
  const raw = pcts.map(x => cents * x / 100), out = raw.map(Math.floor);
  let left = target - out.reduce((a, x) => a + x, 0);
  raw.map((v, i) => [v - Math.floor(v), i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { out[i]++; left--; } });
  return out;
}
function shareList(p, k, due) {
  const { shares, base } = sharesOf(p, k), amts = splitCents(base || due || 0, shares.map(x => x.pct));
  return shares.map((x, i) => ({ name: x.name, pct: x.pct, amt: amts[i] }));
}
const sum = list => list.reduce((a, x) => a + x, 0);
function sharesHtml(p, s) {
  const h = sharesOf(p, ym), L = shareList(p, ym, s.due), pcts = L.map(x => x.pct), mon = MONTHS[ym.slice(5) - 1];
  const tot = sum(pcts), ok = Math.abs(tot - 100) < 1e-6, base = h.base || s.due || 0, ofPaid = splitCents(Math.min(s.got, base), pcts);
  return `<p class="note">For places with owners who share the money. Each person's share is worked out from the amount below. Changes count from ${mon} on; earlier months keep theirs.</p>
    <label for="shbase">Amount the shares split</label><div class="money"><input id="shbase" inputmode="decimal" autocomplete="off" value="${h.base ? (h.base / 100).toFixed(2) : ""}" placeholder="${s.due ? (s.due / 100).toFixed(2) : "0.00"}"></div>
    <p class="note">Leave it blank to split the amount due.${h.base && s.due && h.base > s.due ? ` <b class="out">This is more than the ${money(s.due)} due.</b>` : ""}</p>
    <div id="shares">${L.map((x, i) => `<div class="shrow"><input aria-label="Shareholder name" value="${esc(x.name)}" data-sn="${i}" placeholder="Name"><div class="pct"><input aria-label="Percent" inputmode="decimal" value="${esc(x.pct)}" data-sp="${i}"><span>%</span></div><button type="button" class="x" data-sx="${i}" aria-label="Remove ${esc(x.name)}">×</button></div>`).join("")}</div>
    <button type="button" class="btn ghost sm" id="shadd">+ Add shareholder</button>
    ${L.length ? `<div class="xwrap shtab"><table class="t"><thead><tr><th>Shareholder</th><th>%</th><th>Share of ${money(base)}</th><th>Share of paid</th></tr></thead><tbody>
      ${L.map((x, i) => `<tr><td>${esc(x.name)}</td><td>${esc(x.pct)}%</td><td>${money(x.amt)}</td><td>${money(ofPaid[i])}</td></tr>`).join("")}
      </tbody><tfoot><tr><td>Total</td><td class="${ok ? "" : "out"}">${+tot.toFixed(2)}%</td><td>${money(sum(L.map(x => x.amt)))}</td><td>${money(sum(ofPaid))}</td></tr></tfoot></table></div>
      ${ok ? "" : `<p class="note out">The percentages add up to ${+tot.toFixed(2)}%, not 100%.</p>`}` : ""}
    <button type="button" class="btn ghost" id="shsave"${L.length ? "" : " hidden"}>Save shareholders</button>`;
}
function bindShares(id, p) {
  const read = () => [...main.querySelectorAll(".shrow")].map(r => ({ name: r.querySelector("[data-sn]").value.trim(), raw: r.querySelector("[data-sp]").value.trim().replace(/\s*%$/, ""), row: r }));
  // saved for the month on screen and the months after it; blank split amount = follow the amount due
  const save = rows => {
    const list = [];
    for (const x of rows) {
      if (!x.name && !x.raw) continue;   // a row left empty
      if (!x.name) { toast("Type a name for every shareholder, or tap × to remove the row"); focusField(x.row.querySelector("[data-sn]")); return; }
      const pct = x.raw === "" ? 0 : /^(\d+\.?\d*|\.\d+)$/.test(x.raw) ? parseFloat(x.raw) : NaN;
      if (!(pct >= 0 && pct <= 100)) { toast(`${x.name}'s percent needs to be a number from 0 to 100, like 33.33`); focusField(x.row.querySelector("[data-sp]")); return; }
      list.push({ name: x.name, pct });
    }
    const raw = $("#shbase").value.trim(), v = raw === "" ? null : toCents(raw), due = dueOf(p, ym);
    if (raw !== "" && !v) { toast("Type an amount like 1500.00, or leave it blank to split the amount due"); focusField($("#shbase")); return; }
    const { id: _, ...base } = p, before = Object.assign({}, db.items[id]);
    put(id, Object.assign(base, { shareHist: Object.assign({}, p.shareHist || {}, { [ym]: { shares: list, base: v } }) }));
    render();
    toast(v && due && v > due ? `Shareholders saved. The split amount ${money(v)} is more than the ${money(due)} due.` : "Shareholders saved", () => put(id, before));
  };
  $("#shadd").onclick = () => {
    const box = $("#shares"), i = box.children.length;
    box.insertAdjacentHTML("beforeend", `<div class="shrow"><input aria-label="Shareholder name" data-sn="${i}" placeholder="Name"><div class="pct"><input aria-label="Percent" inputmode="decimal" data-sp="${i}" placeholder="0"><span>%</span></div><button type="button" class="x" data-sx="${i}" aria-label="Remove">×</button></div>`);
    box.lastElementChild.querySelector("input").focus();
    $("#shsave").hidden = false;
    box.lastElementChild.querySelector(".x").onclick = ev => ev.target.closest(".shrow").remove();
  };
  main.querySelectorAll("[data-sx]").forEach(b => b.onclick = () => { b.closest(".shrow").remove(); $("#shsave").hidden = false; });
  $("#shbase").oninput = () => { $("#shsave").hidden = false; };
  $("#shsave").onclick = () => save(read());
}

// Her list of monthly items comes from a CSV file; the real list is kept out of this public code.
function parseCsv(text, delim = ",") {
  const rows = []; let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim()));
}
// Shareholders in a list cell: "Ann 15; Bo 15", "Ann 15%, Bo 15%", "15% Ann", "Cy=25", "Cy: 25"
function parseShares(txt) {
  const list = [], bad = [];
  for (const part of txt.split(/[;,]/).map(x => x.trim()).filter(Boolean)) {
    let m = part.match(/^(.*?[^\d\s.:=%-].*?)\s*[:=-]?\s*(\d+(?:\.\d+)?)\s*%?$/), name = "", pct = 0;
    if (m) { name = m[1].trim(); pct = +m[2]; }
    else if ((m = part.match(/^(\d+(?:\.\d+)?)\s*%?\s*[:=-]?\s*(.*[^\d\s.].*)$/))) { pct = +m[1]; name = m[2].trim(); }
    if (name && pct > 0 && pct <= 100) list.push({ name, pct }); else bad.push(part);
  }
  return { list, bad };
}
// Import, step 1: read the file and work out what would change, without changing anything. Columns are found by their
// titles: Name (or Item) and Monthly amount (or Amount) are needed; Type, Shareholders and Shares split are optional.
function planImport(text) {
  text = text.replace(/^﻿/, "");
  const line = text.split(/\r\n|\n|\r/, 1)[0], n = ch => line.split(ch).length - 1;
  const rows = parseCsv(text, n("\t") > n(",") ? "\t" : n(";") > n(",") ? ";" : ",");
  const head = (rows[0] || []).map(h => h.trim().toLowerCase().replace(/[’`]/g, "'").replace(/\s+/g, " "));
  const col = (...names) => { for (const x of names) { const i = head.indexOf(x); if (i >= 0) return i; } return -1; };
  const C = { name: col("name", "item"), type: col("type", "what it's for", "what its for"), amt: col("monthly amount", "amount due", "amount"), sh: col("shareholders"), base: col("shares split", "amount the shares split") };
  if (head.includes("date") || head.includes("month")) return { error: "That file is a report from this app, not the item list. The list needs Name and Monthly amount columns." };
  if (C.name < 0 || C.amt < 0) return { error: "Couldn't read that list. Its first row needs the column titles Name and Monthly amount." };
  const cur = curYm(), all = props(), bySrc = new Map(), byName = new Map(), work = new Map(), fresh = new Set(), kept = new Set(), touched = new Set();
  for (const p of all) { if (p.src) bySrc.set(p.src, p.id); byName.set(p.name.trim().toLowerCase(), p.id); }
  const skipped = [], warn = [], stopped = [];
  let ord = nextOrd(all);
  rows.slice(1).forEach((r, i) => {
    const cell = j => j < 0 ? "" : String(r[j] || "").trim(), name = cell(C.name);
    if (!name) return;
    const key = name.toLowerCase(), raw = cell(C.amt), c = raw === "" ? null : toCents(raw);
    if (r.slice(head.length).some(x => x.trim())) { skipped.push(`row ${i + 2} (${name}: more cells than column titles; put amounts with commas in quotes)`); return; }
    if (raw !== "" && c === null) { skipped.push(`row ${i + 2} (${name}: amount "${raw}")`); return; }
    if (/^\$?\d{1,3}$/.test(raw) && /^\d{3}(\.\d{1,2})?$/.test(String(r[C.amt + 1] || "").trim())) { skipped.push(`row ${i + 2} (${name}: amount split by its comma; put amounts with commas in quotes)`); return; }
    const t = canonType(cell(C.type)), shTxt = cell(C.sh), bTxt = cell(C.base);
    let sh = null;
    if (shTxt) {
      const { list, bad } = parseShares(shTxt), tot = sum(list.map(x => x.pct));
      bad.forEach(b => warn.push(`${name}: couldn't read "${b}"`));
      if (list.length && Math.abs(tot - 100) > 1e-6) warn.push(`${name}: shares add up to ${+tot.toFixed(2)}%`);
      let b = bTxt ? toCents(bTxt) : null;
      if (bTxt && !b) { warn.push(`${name}: couldn't read the shares split "${bTxt}"`); b = null; }
      if (list.length) sh = { shares: list, base: b };
    }
    const id = bySrc.get(key) || byName.get(key);
    if (!id) {   // a new item, tracked from this month on
      const nid = "P" + uid(), p = { k: "prop", name, src: key, rent: c, srcAmt: c, ptype: t || "Rent", ord: ord++, from: cur };
      if (sh) { p.shares = sh.shares; p.shareBase = sh.base; }
      work.set(nid, p); fresh.add(nid); bySrc.set(key, nid); byName.set(key, nid);
      return;
    }
    if (fresh.has(id)) {   // the same name twice in the file: one item, the later row wins
      const p = work.get(id); p.rent = c; p.srcAmt = c; if (t) p.ptype = t; if (sh) { p.shares = sh.shares; p.shareBase = sh.base; }
      return;
    }
    const p = work.get(id) || (({ id: _, ...b }) => b)(all.find(x => x.id === id));
    if (p.end && p.end <= cur) { if (!stopped.includes(p.name)) stopped.push(p.name); return; }
    p.src = key;
    // a changed amount in the file counts from this month on (earlier months keep theirs). If the file's amount is the
    // same as at the last import, an amount she changed in the app stays. (Before v18 the last imported amount is rent.)
    const last = p.srcAmt !== undefined ? p.srcAmt : p.rent;
    if (c !== null && c !== last) { if (c !== dueOf(p, cur)) p.amts = Object.assign({}, p.amts || {}, { [cur]: c }); p.srcAmt = c; }
    // type and shareholders are filled in only when the item has none: her own changes in the app stay
    if (t && !p.ptype) p.ptype = t; else if (t && itemType(p) !== t) kept.add(id);
    if (sh) {
      const has = (p.shares || []).length || Object.values(p.shareHist || {}).some(x => (x.shares || []).length);
      if (!has) p.shareHist = Object.assign({}, p.shareHist || {}, { [cur]: sh });
      else if (JSON.stringify(sharesOf(p, cur)) !== JSON.stringify(sh)) kept.add(id);
    }
    work.set(id, p); touched.add(id);
  });
  // matched items that wouldn't change are left alone
  let same = 0;
  for (const id of touched) { const { u, ...o } = db.items[id], { u: _, ...w } = work.get(id); if (JSON.stringify(o) === JSON.stringify(w)) { work.delete(id); same++; } }
  const added = fresh.size, updated = touched.size - same, s = x => x === 1 ? "" : "s";
  if (!added && !updated) return { error: same ? `Everything in that list already matches (${same} item${s(same)}).` : "Nothing was imported." + (skipped.length ? " Skipped: " + skipped.join("; ") : stopped.length ? " Not tracked any more: " + stopped.join(", ") : "") };
  // the untouched "Property 1-3" placeholders go once something real comes in
  const drop = all.filter(p => /^Property \d+$/.test(p.name) && !work.has(p.id) && !p.rent && !Object.values(p.amts || {}).some(Boolean) && !live("pay").some(e => e.prop === p.id) && !live("exp").some(e => e.prop === p.id)).map(p => p.id);
  const q = [`This will add ${added} new item${s(added)} and update ${updated}.` + (same ? ` ${same} already match.` : "")];
  if (kept.size) q.push(`Types or shareholders you changed in the app stay as they are on ${kept.size} item${s(kept.size)}.`);
  if (skipped.length) q.push(`Skipped rows: ${skipped.join("; ")}.`);
  if (warn.length) q.push(`Check the shareholders: ${warn.join("; ")}.`);
  if (stopped.length) q.push(`Not tracked any more, left as they are: ${stopped.join(", ")}.`);
  q.push("Continue?");
  return { work, drop, question: q.join("\n\n"), result: `Imported: ${added} new, ${updated} updated` + (kept.size ? ` · kept your changes on ${kept.size} item${s(kept.size)}` : "") };
}
// Import, step 2: save everything at once; the returned function undoes it
function applyImport(plan) {
  const before = [];
  for (const [id, it] of plan.work) { before.push([id, db.items[id] ? Object.assign({}, db.items[id]) : null]); put(id, it, true); }
  for (const id of plan.drop) { before.push([id, Object.assign({}, db.items[id])]); put(id, Object.assign({}, db.items[id], { del: true }), true); }
  save(); Sync.soon();
  return () => { for (const [id, b] of before) put(id, b ? Object.assign({}, b) : Object.assign({}, db.items[id], { del: true }), true); save(); Sync.soon(); };
}

// ---------- reports: any date range, all ATM locations or one ----------
const iso = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const parseIso = v => { const [y, m, d] = v.split("-").map(Number); return new Date(y, m - 1, d); };
const nice = v => parseIso(v).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const niceDay = (v, yr) => parseIso(v).toLocaleDateString("en-US", yr ? { weekday: "short", month: "short", day: "numeric", year: "numeric" } : { weekday: "short", month: "short", day: "numeric" });
// tm: the month of the Monthly table / Monthly sheet, kept apart from the Summary dates
const rep = { view: "summary", kind: "atm", preset: "month", from: "", to: "", tm: "", loc: "all", by: "all", prop: "all", ptype: "all" };
function setPreset(p, base) {
  const d = base || new Date();
  rep.preset = p;
  if (p === "day") rep.from = rep.to = iso(d);
  if (p === "week") { const s = new Date(d); s.setDate(d.getDate() - d.getDay()); const e = new Date(s); e.setDate(s.getDate() + 6); rep.from = iso(s); rep.to = iso(e); }
  if (p === "month") { rep.from = iso(new Date(d.getFullYear(), d.getMonth(), 1)); rep.to = iso(new Date(d.getFullYear(), d.getMonth() + 1, 0)); }
}
setPreset("month"); rep.tm = rep.from.slice(0, 7);
const addMonths = (k, n) => { const [y, m] = k.split("-").map(Number), d = new Date(y, m - 1 + n, 1); return d.getFullYear() + "-" + pad(d.getMonth() + 1); };
function shiftRange(dir) {
  const f = parseIso(rep.from), t = parseIso(rep.to);
  // whole months (a 1st to a month's last day) move by whole months
  if (f.getDate() === 1 && t.getDate() === daysIn(rep.to.slice(0, 7))) {
    const n = (t.getFullYear() - f.getFullYear()) * 12 + t.getMonth() - f.getMonth() + 1, k = addMonths(rep.from.slice(0, 7), dir * n);
    rep.from = k + "-01"; rep.to = addMonths(k, n - 1) + "-" + pad(daysIn(addMonths(k, n - 1)));
    return;
  }
  const n = Math.round((t - f) / 864e5) + 1;
  f.setDate(f.getDate() + dir * n); t.setDate(t.getDate() + dir * n);
  rep.from = iso(f); rep.to = iso(t);
}
function reportData() {
  const L = locs().filter(l => rep.loc === "all" || l.id === rep.loc), names = new Map(L.map(l => [l.id, l.name]));
  const dateOf = (k, day) => k + "-" + pad(day);
  const entries = live("atm").filter(e => (e.type === "in" ? names.has(e.loc) : rep.loc === "all") && (rep.by === "all" || e.by === rep.by)).map(e => Object.assign({ date: dateOf(e.ym, e.day) }, e))
    .filter(e => e.date >= rep.from && e.date <= rep.to).sort((a, b) => a.date.localeCompare(b.date) || (a.at || 0) - (b.at || 0));
  // balance on the 1st for each month whose 1st falls inside the range
  const firsts = [];
  for (let d = parseIso(rep.from); iso(d) <= rep.to; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
    if (d.getDate() !== 1) continue;
    const k = d.getFullYear() + "-" + pad(d.getMonth() + 1);
    let total = 0, have = 0, comm = 0;
    for (const l of L) { const v = startOf(k, l.id); if (v !== null) { total += v; have++; } comm += commOf(k, l.id) || 0; }
    firsts.push({ k, total, have, comm });
  }
  const days = new Map(), per = new Map(L.map(l => [l.id, { add: 0, comm: firsts.reduce((a, f) => a + (commOf(f.k, l.id) || 0), 0) }]));
  const comm = firsts.reduce((a, f) => a + f.comm, 0);
  // money taken from the bank is for all the stores, so it is listed on its own and only when all of them are shown
  const loads = entries.filter(e => e.type === "in"), wds = entries.filter(e => e.type === "out"), add = total(loads);
  for (const e of loads) {
    const d = days.get(e.date) || { add: 0, list: [] };
    d.add += e.cents; per.get(e.loc).add += e.cents;
    d.list.push(e); days.set(e.date, d);
  }
  return { L, names, loads, wds, firsts, days, per, add, comm };
}
// Loads that TransAct's cash shows but its list doesn't have yet, told quietly under the report's days
function notListed(R) {
  if (rep.by !== "all") return "";
  const M = [];
  for (let d = parseIso(rep.from.slice(0, 7) + "-01"); iso(d) <= rep.to; d = new Date(d.getFullYear(), d.getMonth() + 1, 1))
    for (const l of R.L) for (const m of (ledger(l.id, iso(d).slice(0, 7)) || { miss: [] }).miss) { const t = iso(new Date(m.to)); if (t >= rep.from && t <= rep.to) M.push({ l, m }); }
  return M.length ? `<p class="note">Not in the totals yet, because TransAct hasn't listed the load:</p>${M.map(({ l, m }) => `<p class="note"><b>${esc(l.name)}</b>, at least ${money(m.cents)}, between ${asOfTxt(m.from)} and ${asOfTxt(m.to)}</p>`).join("")}` : "";
}
// Bank withdrawals as a table of their own (report and monthly table), and as spreadsheet rows
const boxLines = k => { const X = cashBox(k); return X.any ? [["ATM balances", X.atms], ...X.V.map(v => [v.name, v.cents])] : []; };
const boxTable = k => { const B = boxLines(k); return B.length ? `<h3>Cash on ${MONTHS[k.slice(5) - 1]} 1st, ${k.slice(0, 4)}</h3>
    <table class="t"><thead><tr><th>Where</th><th>Amount</th></tr></thead><tbody>${B.map(([n, c]) => `<tr><td>${n}</td><td>${c === null ? "not entered" : money(c)}</td></tr>`).join("")}</tbody><tfoot><tr><td>Total</td><td>${money(cashBox(k).total)}</td></tr></tfoot></table>` : ""; };
const boxRows = k => { const B = boxLines(k); return B.length ? [[], [`Cash on ${MONTHS[k.slice(5) - 1]} 1st, ${k.slice(0, 4)}`], ...B.map(([n, c]) => [n, c === null ? "" : plain(c)]), ["Total", plain(cashBox(k).total)]] : []; };
const wdTable = (W, day) => `<h3>Bank withdrawals, all stores</h3>
  ${W.length ? `<div class="xwrap"><table class="t"><thead><tr><th>Day</th><th>Taken from the bank</th></tr></thead><tbody>
    ${W.map(e => `<tr><td>${day(e)}${byTxt(e)}</td><td>${money(e.cents)}</td></tr>`).join("")}
  </tbody><tfoot><tr><td>Total</td><td>${money(total(W))}</td></tr></tfoot></table></div>` : `<p class="note">Nothing was taken from the bank in these dates.</p>`}`;
const wdRows = W => [[], ["Bank withdrawals, all stores"], ["Date", "Amount", "Done by"], ...W.map(e => [mdy(e.ym, e.day), plain(e.cents), e.by || ""]), ["Total", plain(total(W))]];
function rentReportData() {
  const f = parseIso(rep.from), t = parseIso(rep.to);
  // amounts due only make sense for whole months: count them when the dates run from a 1st to a month's last day
  const months = f.getDate() === 1 && t.getDate() === daysIn(rep.to.slice(0, 7)) ? (t.getFullYear() - f.getFullYear()) * 12 + t.getMonth() - f.getMonth() + 1 : 0;
  // every month the dates touch, so the report can be split by month
  const mlist = [];
  for (let d = new Date(f.getFullYear(), f.getMonth(), 1); iso(d) <= rep.to; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) mlist.push(d.getFullYear() + "-" + pad(d.getMonth() + 1));
  const dated = e => Object.assign({ date: e.ym + "-" + pad(e.day) }, e), inR = e => e.date >= rep.from && e.date <= rep.to;
  // one pass over payments and expenses; paid per item and month counts every payment (any type, whoever logged it)
  const pays = live("pay").map(dated), exps0 = live("exp").map(dated), paidM = new Map(), used = new Set();
  for (const e of pays) { paidM.set(e.ym + "|" + e.prop, (paidM.get(e.ym + "|" + e.prop) || 0) + e.cents); if (inR(e)) used.add(e.prop); }
  for (const e of exps0) if (inR(e)) used.add(e.prop);
  // Type filter: payments by their own type; items of that type stay listed (with what they owe), so do items with such payments
  const typeOk = x => rep.ptype === "all" || (rep.ptype === "Other" ? !PTYPES.includes(x) : x === rep.ptype);
  const typed = pays.filter(e => inR(e) && typeOk(ptypeOf(e))), withTyped = new Set(typed.map(e => e.prop));
  const P = props().filter(p => (rep.prop === "all" || p.id === rep.prop) &&
    ((typeOk(itemType(p)) && (mlist.some(k => activeIn(p, k)) || used.has(p.id))) || withTyped.has(p.id)));
  const names = new Map(P.map(p => [p.id, p.name]));
  const byDate = (a, b) => a.date.localeCompare(b.date) || (a.at || 0) - (b.at || 0);
  const entries = typed.filter(e => names.has(e.prop) && (rep.by === "all" || e.by === rep.by)).sort(byDate);
  const per = new Map(P.map(p => [p.id, { got: 0 }])), types = new Map(), byMonth = new Map();
  let got = 0;
  for (const e of entries) {
    got += e.cents; per.get(e.prop).got += e.cents;
    types.set(ptypeOf(e), (types.get(ptypeOf(e)) || 0) + e.cents);
    const m = byMonth.get(e.ym) || { got: 0, undep: 0 }; m.got += e.cents; if (!e.dep) m.undep += e.cents; byMonth.set(e.ym, m);
  }
  // Still owed, the same everywhere: for each month, what was due minus what came in that month (never below 0)
  const dueK = (p, k) => months && typeOk(itemType(p)) ? dueOf(p, k) || 0 : 0;
  const owedM = (p, k) => Math.max(0, dueK(p, k) - (paidM.get(k + "|" + p.id) || 0));
  const dueR = p => mlist.reduce((a, k) => a + dueK(p, k), 0);
  const owedOf = p => months ? mlist.reduce((a, k) => a + owedM(p, k), 0) : 0;
  const due = P.reduce((a, p) => a + dueR(p), 0), owed = P.reduce((a, p) => a + owedOf(p), 0);
  const monthRows = mlist.map(k => { const m = byMonth.get(k) || { got: 0, undep: 0 }; return { k, due: P.reduce((a, p) => a + dueK(p, k), 0), got: m.got, left: P.reduce((a, p) => a + owedM(p, k), 0), undep: m.undep }; });
  const exps = exps0.filter(e => names.has(e.prop) && inR(e) && (rep.by === "all" || e.by === rep.by)).sort(byDate);
  return { P, names, entries, per, types, got, months, due, owed, byMonth, mlist, monthRows, dueR, owedOf, exps };
}

function reportsPage() {
  // a saved filter pointing to a removed item or location goes back to "all"
  if (rep.prop !== "all" && !props().some(p => p.id === rep.prop)) rep.prop = "all";
  if (rep.loc !== "all" && !locs().some(l => l.id === rep.loc)) rep.loc = "all";
  const isRent = rep.kind === "rent";
  const when = rep.from === rep.to ? nice(rep.from) : nice(rep.from) + " – " + nice(rep.to);
  const printed = new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  const tableMode = !isRent && rep.view === "table", rentTable = isRent && rep.view === "table";
  const yr = rep.from.slice(0, 4) !== rep.to.slice(0, 4);   // the dates cross a year end: labels get the year
  const mName = k => MONTHS[k.slice(5) - 1] + (yr ? " " + k.slice(0, 4) : "");
  const controls = `<div class="noprint">
      <div class="kind" role="group" aria-label="Report type">
        <button type="button" data-k="atm" class="atm" aria-pressed="${!isRent}">ATM report</button>
        <button type="button" data-k="rent" class="rent" aria-pressed="${isRent}">Payments report</button>
      </div>
      <div class="view" role="group" aria-label="Report layout">
        <button type="button" data-v="summary" aria-pressed="${rep.view !== "table"}">Summary</button>
        <button type="button" data-v="table" aria-pressed="${rep.view === "table"}">${isRent ? "Monthly sheet" : "Monthly table"}</button>
      </div>
      ${tableMode || rentTable ? `<div class="mpick"><button type="button" id="rprev" aria-label="Previous month">‹</button><span>${monthName(rep.tm)}</span><button type="button" id="rnext" aria-label="Next month">›</button></div>` : `<div class="presets" role="group" aria-label="Report period">
        ${[["day", "Day"], ["week", "Week"], ["month", "Month"], ["custom", "Pick dates"]].map(([k, t]) => `<button type="button" data-p="${k}" aria-pressed="${rep.preset === k}">${t}</button>`).join("")}
      </div>
      <div class="range">
        <button type="button" id="rprev" aria-label="Earlier">‹</button>
        <div><label for="rf1">From</label><input type="date" id="rf1" min="2000-01-01" max="2099-12-31" value="${rep.from}"></div>
        <div><label for="rf2">To</label><input type="date" id="rf2" min="2000-01-01" max="2099-12-31" value="${rep.to}"></div>
        <button type="button" id="rnext" aria-label="Later">›</button>
      </div>`}
      ${isRent ? `<label for="rprop">Item</label>
      <select id="rprop"><option value="all">All items together</option>${props().map(p => `<option value="${esc(p.id)}"${p.id === rep.prop ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select>
      <label for="rpt">Type</label>
      <select id="rpt"><option value="all">All types</option>${[...PTYPES, "Other"].map(t => `<option${rep.ptype === t ? " selected" : ""}>${t}</option>`).join("")}</select>
      ${rentTable ? "" : `<label for="rby">Done by</label>
      <select id="rby"><option value="all">Everyone</option>${PEOPLE.map(n => `<option${rep.by === n ? " selected" : ""}>${n}</option>`).join("")}</select>`}`
      : `<label for="rloc">Location</label>
      <select id="rloc"><option value="all">All locations together</option>${locs().map(l => `<option value="${esc(l.id)}"${l.id === rep.loc ? " selected" : ""}>${esc(l.name)}</option>`).join("")}</select>
      <label for="rby">Done by</label>
      <select id="rby"><option value="all">Everyone</option>${PEOPLE.map(n => `<option${rep.by === n ? " selected" : ""}>${n}</option>`).join("")}</select>`}
      <div class="acts2">
        <button class="btn" id="rprint" type="button">Print / Save PDF</button>
        <button class="btn" id="rshare" type="button">Share / Text</button>
        <button class="btn ghost" id="rcsv" type="button">Spreadsheet</button>
      </div>
    </div>`;
  let body, makeCsv, file;

  if (tableMode) {
    // Her paper layout: locations across, days 1–31 down, beginning balance on top, commission (check # and amount) at the bottom
    const k = rep.tm, n = daysIn(k), mon = monthName(k);
    const L = locs().filter(l => rep.loc === "all" || l.id === rep.loc);
    const cell = new Map(), by = e => rep.by === "all" || e.by === rep.by;
    for (const l of L) for (const e of atmEntries(k, l.id).filter(by)) cell.set(l.id + "|" + e.day, (cell.get(l.id + "|" + e.day) || 0) + e.cents);
    const W = rep.loc === "all" ? withdrawals(k).filter(by) : null;   // for all the stores, so not under any one of them
    const amt = c => { const v = c / 100; return v.toLocaleString("en-US", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 }); };
    const comm = l => { const v = commOf(k, l.id), chk = commChk(k, l.id); return v === null ? "" : (chk ? `<span class="chk">#${esc(chk)}</span>` : "") + amt(v); };
    const T = L.map(l => total(atmEntries(k, l.id).filter(by)));
    body = `<div class="ptitle"><span class="tag atm">ATM monthly table</span><h2>Month: ${esc(mon)}</h2>${rep.by === "all" ? "" : `<p class="rtitle">Done by ${esc(rep.by)}</p>`}<p class="note printonly">Printed ${esc(printed)}</p></div>
    <p class="note noprint">Scroll sideways to see every location. Cash added is in green.</p>
    <div class="xwrap tall"><table class="xt">
      <thead><tr><th>Locations</th>${L.map(l => `<th>${esc(l.name)}</th>`).join("")}</tr></thead>
      <tbody>
        <tr class="bb"><th>Beginning balance</th>${L.map(l => { const v = startOf(k, l.id); return `<td>${v === null ? "" : amt(v)}</td>`; }).join("")}</tr>
        <tr class="sec"><th>Cash added</th>${L.map(() => "<td></td>").join("")}</tr>
        ${Array.from({ length: n }, (_, i) => i + 1).map(d => `<tr><th class="day">${d}</th>${L.map(l => `<td>${cell.has(l.id + "|" + d) ? `<span class="in">${amt(cell.get(l.id + "|" + d))}</span>` : ""}</td>`).join("")}</tr>`).join("")}
        <tr class="tot"><th>Total added</th>${T.map(t => `<td class="in">${t ? amt(t) : ""}</td>`).join("")}</tr>
        ${L.some(l => commOf(k, l.id) !== null) ? `<tr class="comm"><th>Commission paid<br><small>Chk # &amp; amt</small></th>${L.map(l => `<td>${comm(l)}</td>`).join("")}</tr>` : ""}
      </tbody></table></div>${rep.loc === "all" ? boxTable(k) : ""}${W ? wdTable(W, e => dayName(k, e.day)) : ""}`;
    file = `atm-table-${k}.csv`;
    makeCsv = () => {
      const rows = [["Month: " + mon], ["Locations", ...L.map(l => l.name)], ["Beginning balance", ...L.map(l => { const v = startOf(k, l.id); return v === null ? "" : plain(v); })], ["Cash added"]];
      for (let d = 1; d <= n; d++) rows.push([String(d), ...L.map(l => cell.has(l.id + "|" + d) ? plain(cell.get(l.id + "|" + d)) : "")]);
      rows.push(["Total added", ...T.map(plain)]);
      rows.push(["Commission check #", ...L.map(l => chkCell(commChk(k, l.id)))], ["Commission amount", ...L.map(l => { const v = commOf(k, l.id); return v === null ? "" : plain(v); })]);
      if (rep.loc === "all") rows.push(...boxRows(k));
      if (W) rows.push(...wdRows(W));
      return csv(rows);
    };
  } else if (!isRent) {
    const R = reportData(), one = rep.loc !== "all";
    const who = (one ? (R.L[0] || {}).name || "" : "All ATM locations") + (rep.by === "all" ? "" : " · done by " + rep.by);
    // balances and commissions aren't by person: with a Done by filter they say "(everyone)"
    const all = rep.by === "all" ? "" : " (everyone)", firstK = k => `Balance on ${MONTHS[k.slice(5) - 1]} 1st${yr ? ", " + k.slice(0, 4) : ""}`;
    const firstsHtml = R.firsts.map(f => `<div class="wide"><div class="k">${firstK(f.k)}${one ? "" : ` (${f.have} of ${R.L.length} entered)`}${all}</div><div class="v">${one && !f.have ? "not entered" : money(f.total)}</div></div>`).join("");
    body = `<div class="ptitle"><span class="tag atm">ATM report</span><h2>${esc(who)}</h2><p class="rtitle">${esc(when)}</p><p class="note printonly">Printed ${esc(printed)}</p></div>
    <div class="board">
      ${firstsHtml}
      <div${one ? ` class="wide"` : ""}><div class="k">Cash added</div><div class="v y">${money(R.add)}</div></div>
      ${one ? "" : `<div><div class="k">Taken from the bank</div><div class="v">${money(total(R.wds))}</div></div>`}
      ${R.comm ? `<div class="wide"><div class="k">Store commission (${R.firsts.map(f => mName(f.k)).join(", ")})${all}</div><div class="v">${money(R.comm)}</div></div>` : ""}
    </div>
    <h3>Cash added, day by day</h3>
    ${R.days.size ? `<div class="xwrap"><table class="t"><thead><tr><th>Day</th><th>Cash added</th></tr></thead><tbody>
      ${[...R.days.entries()].map(([d, x]) => one ? `<tr><td>${niceDay(d, yr)}<br><span class="note">${x.list.map(e => esc(e.by || "")).filter((v, i, a) => v && a.indexOf(v) === i).join(", ")}</span></td><td class="in">${money(x.add)}</td></tr>`
        : `<tr class="dt"><td>${niceDay(d, yr)}</td><td class="in">${money(x.add)}</td></tr>${x.list.map(e => `<tr class="sub"><td>${esc(R.names.get(e.loc))}${byTxt(e)}</td><td class="in">${money(e.cents)}</td></tr>`).join("")}`).join("")}
      </tbody><tfoot><tr><td>Total</td><td>${money(R.add)}</td></tr></tfoot></table></div>`
      : `<p class="note">No cash was added in these dates.</p>`}
    ${notListed(R)}
    ${one ? "" : R.firsts.map(f => boxTable(f.k)).join("") + wdTable(R.wds, e => niceDay(e.date, yr))}
    ${one ? "" : `<h3>Cash added by location</h3>
    <div class="xwrap"><table class="t"><thead><tr><th>Location</th><th>Cash added</th>${R.comm ? "<th>Commission</th>" : ""}</tr></thead><tbody>
      ${R.L.map(l => { const x = R.per.get(l.id); return `<tr><td>${esc(l.name)}</td><td>${x.add ? money(x.add) : "—"}</td>${R.comm ? `<td>${x.comm ? money(x.comm) : "—"}</td>` : ""}</tr>`; }).join("")}
    </tbody><tfoot><tr><td>Total</td><td>${money(R.add)}</td>${R.comm ? `<td>${money(R.comm)}</td>` : ""}</tr></tfoot></table></div>`}`;
    file = `atm-report-${rep.from}_to_${rep.to}.csv`;
    makeCsv = () => {
      const rows = [["ATM report", who, when], []];
      for (const f of R.firsts) rows.push([firstK(f.k) + all, "", one && !f.have ? "" : plain(f.total)]);
      rows.push(["Cash added", "", plain(R.add)]);
      if (!one) rows.push(["Taken from the bank, all stores", "", plain(total(R.wds))]);
      if (R.firsts.length) rows.push(["Store commission" + all, "", plain(R.comm)]);
      rows.push([], ["Date", "Location", "Type", "Amount", "Done by"]);
      for (const e of R.loads) rows.push([mdy(e.ym, e.day), R.names.get(e.loc), "Cash added", plain(e.cents), e.by || ""]);
      if (!one) { rows.push([], ["Location", "Cash added", "Store commission"]); for (const l of R.L) { const x = R.per.get(l.id); rows.push([l.name, plain(x.add), plain(x.comm)]); } for (const f of R.firsts) rows.push(...boxRows(f.k)); rows.push(...wdRows(R.wds)); }
      return csv(rows);
    };
  } else if (rentTable) {
    // Her monthly sheet: each item, amount due, Paid Y/N (automatic), Deposited Y/N and which account
    const k = rep.tm, mon = monthName(k);
    const typeOk = p => rep.ptype === "all" || (rep.ptype === "Other" ? !PTYPES.includes(itemType(p)) : itemType(p) === rep.ptype);
    const P = propsIn(k).filter(p => (rep.prop === "all" || p.id === rep.prop) && typeOk(p));
    const rows = P.map(p => ({ p, s: rentSums(k, p), x: expenses(k, p.id) })), hasShares = true, hasExp = true;
    const xsum = r => r.x.reduce((a, e) => a + e.cents, 0);
    const yn = s => s.status === "paid" ? `<b class="yes">Y</b>` : s.status === "part" ? `<b class="part">Part</b>` : `<b class="no">N</b>`;
    const dyn = s => s.dep === "yes" ? `<b class="yes">Y</b>` : s.dep === "part" ? `<b class="part">Part</b>` : s.dep === "no" ? `<b class="no">N</b>` : "";
    const T = rows.reduce((a, r) => ({ due: a.due + (r.s.due || 0), got: a.got + r.s.got }), { due: 0, got: 0 });
    body = `<div class="ptitle"><span class="tag rent">Monthly sheet</span><h2>${esc(mon)}</h2><p class="note printonly">Printed ${esc(printed)}</p></div>
    <div class="xwrap tall"><table class="st2">
      <thead><tr><th class="l">Item</th><th>Amount due</th><th>Paid<br>Y/N</th><th>Amount paid</th><th>Deposited<br>Y/N</th><th class="l">Cash / bank account</th>${hasShares ? `<th class="l">Shareholders</th>` : ""}${hasExp ? `<th class="l">Additional expenses</th>` : ""}</tr></thead>
      <tbody>${rows.map(({ p, s, x }) => `<tr><td class="l">${esc(p.name)}<br><span class="ptag">${esc(itemType(p))}</span></td><td>${s.due === null ? "—" : money(s.due)}</td><td class="c">${yn(s)}</td><td>${s.got ? money(s.got) : ""}</td><td class="c">${dyn(s)}</td><td class="l">${esc(s.accts.join(", "))}</td>${hasShares ? `<td class="l sh">${shareList(p, k, s.due).map(x => `<span>${esc(x.name)} ${esc(x.pct)}% · ${money(x.amt)}</span>`).join("")}</td>` : ""}${hasExp ? `<td class="l sh">${x.map(e => `<span>${money(e.cents)} · ${esc(e.desc || "")}</span>`).join("")}</td>` : ""}</tr>`).join("")}</tbody>
      <tfoot><tr><td class="l">Total</td><td>${money(T.due)}</td><td></td><td>${money(T.got)}</td><td></td><td></td>${hasShares ? "<td></td>" : ""}${hasExp ? `<td class="l">${money(rows.reduce((a, r) => a + xsum(r), 0))}</td>` : ""}</tr></tfoot>
    </table></div>`;
    file = `monthly-sheet-${k}.csv`;
    makeCsv = () => {
      const out = [[mon], ["Item", "Type", "Amount due", "Paid Y/N", "Amount paid", "Deposited Y/N", "Cash / bank account", "Shareholders", "Additional expenses", "Expense details"]];
      for (const { p, s, x } of rows) out.push([p.name, itemType(p), s.due === null ? "" : plain(s.due), s.status === "paid" ? "Y" : s.status === "part" ? "Part" : "N", plain(s.got), s.dep === "yes" ? "Y" : s.dep === "part" ? "Part" : s.dep === "no" ? "N" : "", s.accts.join("; "), shareList(p, k, s.due).map(x => `${x.name} ${x.pct}% ${plain(x.amt)}`).join("; "), x.length ? plain(x.reduce((a, e) => a + e.cents, 0)) : "", x.map(e => `${plain(e.cents)} ${e.desc || ""}`).join("; ")]);
      out.push(["Total", "", plain(T.due), "", plain(T.got), "", "", "", plain(rows.reduce((a, r) => a + xsum(r), 0))]);
      return csv(out);
    };
  } else {
    const R = rentReportData(), one = rep.prop !== "all";
    const who = (one ? (R.P[0] || props().find(p => p.id === rep.prop) || {}).name || "" : "All items") + (rep.ptype === "all" ? "" : " · " + rep.ptype) + (rep.by === "all" ? "" : " · done by " + rep.by);
    const tags = e => `<span class="ptag">${esc(ptypeOf(e))}</span>${e.by ? ` <span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}${e.acct ? ` <span class="acct">${esc(e.acct)}</span>` : ""}${e.dep ? ` <span class="dep yes">Deposited</span>` : ` <span class="dep no">Not deposited</span>`}`;
    const months = R.monthRows, xsum = R.exps.reduce((a, e) => a + e.cents, 0);
    body = `<div class="ptitle"><span class="tag rent">Payments report</span><h2>${esc(who)}</h2><p class="rtitle">${esc(when)}</p><p class="note printonly">Printed ${esc(printed)}</p></div>
    <div class="board rent">
      <div class="wide"><div class="k">Total received</div><div class="v y">${money(R.got)}</div></div>
      ${R.months ? `<div><div class="k">Due</div><div class="v">${money(R.due)}</div></div><div><div class="k">Still owed</div><div class="v">${money(R.owed)}</div></div>` : ""}
    </div>
    ${R.months ? "" : `<p class="note">Amounts due and still owed show when the dates cover whole months (tap Month).</p>`}
    ${months.length > 1 || R.months ? `<h3>By month</h3>
    <div class="xwrap"><table class="t"><thead><tr><th>Month</th>${R.months ? "<th>Due</th>" : ""}<th>Received</th>${R.months ? "<th>Still owed</th>" : ""}<th>Not deposited</th></tr></thead><tbody>
      ${months.map(m => `<tr><td>${monthName(m.k)}</td>${R.months ? `<td>${money(m.due)}</td>` : ""}<td>${money(m.got)}</td>${R.months ? `<td class="${m.left ? "out" : ""}">${money(m.left)}</td>` : ""}<td>${m.undep ? money(m.undep) : "—"}</td></tr>`).join("")}
    </tbody><tfoot><tr><td>Total</td>${R.months ? `<td>${money(R.due)}</td>` : ""}<td>${money(R.got)}</td>${R.months ? `<td>${money(R.owed)}</td>` : ""}<td>${money(months.reduce((a, m) => a + m.undep, 0))}</td></tr></tfoot></table></div>` : ""}
    ${rep.ptype === "all" && R.types.size ? `<h3>By payment type</h3>
    <table class="t"><thead><tr><th>Type</th><th>Received</th></tr></thead><tbody>
      ${[...R.types.entries()].map(([t, c]) => `<tr><td>${esc(t)}</td><td>${money(c)}</td></tr>`).join("")}
    </tbody><tfoot><tr><td>Total</td><td>${money(R.got)}</td></tr></tfoot></table>` : ""}
    <h3>Payments, day by day</h3>
    ${R.entries.length ? `<div class="xwrap"><table class="t"><thead><tr><th>Day</th><th class="l">${one ? "Details" : "Item"}</th><th>Amount</th></tr></thead><tbody>
      ${R.entries.map(e => `<tr><td>${niceDay(e.date, yr)}</td><td class="l">${one ? "" : esc(R.names.get(e.prop)) + "<br>"}${tags(e)}</td><td class="in">${money(e.cents)}</td></tr>`).join("")}
      </tbody><tfoot><tr><td>Total</td><td></td><td>${money(R.got)}</td></tr></tfoot></table></div>`
      : `<p class="note">No payments in these dates.</p>`}
    ${one ? (R.exps.length ? `<h3>Additional expenses</h3>
    <table class="t"><thead><tr><th>Day</th><th class="l">Description</th><th>Amount</th></tr></thead><tbody>
      ${R.exps.map(e => `<tr><td>${niceDay(e.date, yr)}</td><td class="l">${esc(e.desc || "")}${e.by ? ` <span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}</td><td class="out">${money(e.cents)}</td></tr>`).join("")}
      </tbody><tfoot><tr><td>Total</td><td></td><td>${money(xsum)}</td></tr></tfoot></table>` : "") : `<h3>By item</h3>
    <div class="xwrap"><table class="t"><thead><tr><th>Item</th>${R.months ? "<th>Due</th>" : ""}<th>Received</th>${R.months ? "<th>Owed</th>" : ""}<th class="l">Additional expenses</th></tr></thead><tbody>
      ${R.P.map(p => `<tr><td>${esc(p.name)}</td>${R.months ? `<td>${R.dueR(p) ? money(R.dueR(p)) : "—"}</td>` : ""}<td>${R.per.get(p.id).got ? money(R.per.get(p.id).got) : "—"}</td>${R.months ? `<td class="${R.owedOf(p) ? "out" : ""}">${R.dueR(p) ? (R.owedOf(p) ? money(R.owedOf(p)) : "Paid") : "—"}</td>` : ""}<td class="l sh">${R.exps.filter(e => e.prop === p.id).map(e => `<span>${money(e.cents)} · ${esc(e.desc || "")}</span>`).join("")}</td></tr>`).join("")}
    </tbody><tfoot><tr><td>Total</td>${R.months ? `<td>${money(R.due)}</td>` : ""}<td>${money(R.got)}</td>${R.months ? `<td>${money(R.owed)}</td>` : ""}<td class="l">${money(xsum)}</td></tr></tfoot></table></div>`}`;
    file = `payments-report-${rep.from}_to_${rep.to}.csv`;
    makeCsv = () => {
      const rows = [["Payments report", who, when], [], ["Total received", "", plain(R.got)]];
      if (R.months) rows.push(["Due", "", plain(R.due)], ["Still owed", "", plain(R.owed)]);
      rows.push([], ["Month", "Due", "Received", "Still owed", "Not deposited"]);
      for (const m of months) rows.push([monthName(m.k), R.months ? plain(m.due) : "", plain(m.got), R.months ? plain(m.left) : "", plain(m.undep)]);
      if (rep.ptype === "all") { rows.push([], ["Payment type", "Received"]); for (const [t, c] of R.types) rows.push([t, plain(c)]); }
      rows.push([], ["Date", "Item", "Payment type", "Amount", "Done by", "Deposited", "Cash / bank account"]);
      for (const e of R.entries) rows.push([mdy(e.ym, e.day), R.names.get(e.prop), ptypeOf(e), plain(e.cents), e.by || "", e.dep ? "Y" : "N", e.acct || ""]);
      if (R.exps.length) { rows.push([], ["Date", "Item", "Additional expense", "Amount", "Done by"]); for (const e of R.exps) rows.push([mdy(e.ym, e.day), R.names.get(e.prop), e.desc || "", plain(e.cents), e.by || ""]); }
      rows.push([], ["Item", "Received", "Due", "Still owed"]);
      for (const p of R.P) rows.push([p.name, plain(R.per.get(p.id).got), R.dueR(p) ? plain(R.dueR(p)) : "", R.dueR(p) ? plain(R.owedOf(p)) : ""]);
      return csv(rows);
    };
  }
  main.innerHTML = `<div class="${isRent ? "rentpage " : ""}report"><h2 class="noprint">Reports</h2>${controls}${body}</div>`;
  main.querySelectorAll("[data-k]").forEach(b => b.onclick = () => { rep.kind = b.dataset.k; render(); });
  main.querySelectorAll("[data-v]").forEach(b => b.onclick = () => { if (b.dataset.v === "table" && rep.view !== "table") rep.tm = rep.from.slice(0, 7); rep.view = b.dataset.v; render(); });
  document.body.classList.toggle("wide-print", tableMode || rentTable);
  main.querySelectorAll("[data-p]").forEach(b => b.onclick = () => {
    if (b.dataset.p === "custom") { rep.preset = "custom"; render(); $("#rf1").focus(); return; }
    setPreset(b.dataset.p); render();
  });
  // From moved past To pulls To along (and the other way round); the dates are never swapped
  const useDate = which => {
    const el = $(which === "from" ? "#rf1" : "#rf2"), v = el ? el.value : "";
    if (!v || v === el.defaultValue) return false;
    if (v < "2000-01-01" || v > "2099-12-31") { el.value = el.defaultValue; toast("Check the year in that date"); return false; }
    if (which === "from") { rep.from = v; if (rep.to < v) rep.to = v; } else { rep.to = v; if (rep.from > v) rep.from = v; }
    rep.preset = rep.from === rep.to ? "day" : "custom"; return true;
  };
  // Picked from the calendar: the report follows at once. Typed on a keyboard, every digit counts as a change (typing 2026
  // passes through the years 2, 20 and 202), so the report waits for Enter, leaving the box, or a tap on something else.
  let typed = null;
  const useTyped = () => { const w = typed; typed = null; return !!w && useDate(w); };
  [["from", $("#rf1")], ["to", $("#rf2")]].forEach(([which, el]) => {
    if (!el) return;
    let keys = false;
    const again = () => { const id = (document.activeElement || {}).id; render(); if (id && $("#" + id)) $("#" + id).focus({ preventScroll: true }); };
    el.onpointerdown = () => { keys = false; };
    el.onkeydown = ev => { if (ev.key === "Enter") { keys = false; if (useTyped()) again(); } else if (ev.key !== "Tab") keys = true; };
    el.onchange = () => { if (keys) typed = which; else if (useDate(which)) render(); };
    el.onblur = () => setTimeout(() => { if (el.isConnected && typed === which && useTyped()) again(); }, 250);   // after the tap that left the box
  });
  const box = main.querySelector(".report");
  box.addEventListener("click", ev => { const b = ev.target.closest("button"); if (!b || !useTyped() || !b.id) return;
    ev.stopPropagation(); ev.preventDefault(); render(); if ($("#" + b.id)) $("#" + b.id).click(); }, true);
  box.addEventListener("change", ev => { if (ev.target.type !== "date") useTyped(); }, true);
  const step = d => { if (tableMode || rentTable) rep.tm = addMonths(rep.tm, d); else shiftRange(d); render(); };
  $("#rprev").onclick = () => step(-1);
  $("#rnext").onclick = () => step(1);
  if ($("#rloc")) $("#rloc").onchange = ev => { rep.loc = ev.target.value; render(); };
  if ($("#rby")) $("#rby").onchange = ev => { rep.by = ev.target.value; render(); };
  if ($("#rpt")) $("#rpt").onchange = ev => { rep.ptype = ev.target.value; render(); };
  if ($("#rprop")) $("#rprop").onchange = ev => { rep.prop = ev.target.value; render(); };
  $("#rprint").onclick = () => window.print();
  $("#rshare").onclick = () => { const r = main.querySelector(".report"), t = r.querySelector(".ptitle");
    shareText([t.querySelector(".tag"), t.querySelector("h2")].map(e => e ? e.textContent.trim() : "").filter(Boolean).join(": "), reportText(r), m => toast(m)); };
  $("#rcsv").onclick = () => giveFile(file, makeCsv(), "text/csv");
}

// ---------- spreadsheets and backup ----------
// Text Excel would run as a formula (starting = + - @) gets a ' in front, unless it's a plain number like -12.50
function csvCell(v) {
  if (v && v.raw) v = v.raw;   // ="000451" keeps a check number exactly as typed
  else { v = String(v); if (/^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v)) v = "'" + v; }
  return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function csv(rows) { return rows.map(r => r.map(csvCell).join(",")).join("\r\n"); }
const plain = c => (c / 100).toFixed(2);
const mdy = (k, d) => { const [y, m] = k.split("-"); return `${m}/${pad(d)}/${y}`; };
// check numbers with leading zeros or over 15 digits would be changed by Excel
const chkCell = c => { c = String(c || ""); return /^\d+$/.test(c) && (c[0] === "0" || c.length > 15) ? { raw: `="${c}"` } : c; };

function monthCsv(k) {
  const rows = [["Location", "Balance on 1st", "Cash added", "Store commission", "Check #", "Surcharge income", "Left after commission"]], T = [0, 0, 0], N = [0, 0];
  for (const l of locs()) {
    const s = sums(k, l.id);
    rows.push([l.name, s.start === null ? "" : plain(s.start), plain(s.add), s.comm === null ? "" : plain(s.comm), chkCell(commChk(k, l.id)), s.sur === null ? "" : plain(s.sur), s.sur === null ? "" : plain(s.sur - (s.comm || 0))]);
    T[0] += s.start || 0; T[1] += s.add; T[2] += s.comm || 0; N[0] += s.sur || 0; if (s.sur !== null) N[1] += s.sur - (s.comm || 0);
  }
  rows.push(["ALL LOCATIONS", ...T.map(plain), "", ...N.map(plain)], [], ["Date", "Location", "Type", "Amount", "Done by"]);
  for (const l of locs()) for (const e of atmEntries(k, l.id)) rows.push([mdy(k, e.day), l.name, "Cash added", plain(e.cents), e.by || ""]);
  rows.push(...boxRows(k), ...wdRows(withdrawals(k)));
  const cnt = locs().flatMap(l => cashCounts(l.id).filter(c => c.ym === k).map(c => [mdy(k, c.day), l.name, plain(c.cents), c.want === null ? "" : plain(c.want), c.off === null ? "" : plain(c.off), c.disp == null ? "" : plain(c.disp), c.by || ""]));
  if (cnt.length) rows.push([], ["Date", "Location", "Cash counted", "Should be", "Over / short", "Taken out by customers", "Done by"], ...cnt);
  return csv(rows);
}
function rentCsv(k) {
  const rows = [[monthName(k)], ["Item", "Type", "Amount due", "Paid Y/N", "Amount paid", "Still owed", "Deposited Y/N", "Cash / bank account", "Shareholders", "Additional expenses", "Expense details"]];
  const T = { due: 0, got: 0, left: 0, x: 0 }, P = propsIn(k);
  for (const p of P) {
    const s = rentSums(k, p), X = expenses(k, p.id), x = X.reduce((a, e) => a + e.cents, 0);
    T.due += s.due || 0; T.got += s.got; T.left += s.left; T.x += x;
    rows.push([p.name, itemType(p), s.due === null ? "" : plain(s.due), s.status === "paid" ? "Y" : s.status === "part" ? "Part" : "N", plain(s.got), plain(s.left), s.dep === "yes" ? "Y" : s.dep === "part" ? "Part" : s.dep === "no" ? "N" : "", s.accts.join("; "),
      shareList(p, k, s.due).map(h => `${h.name} ${h.pct}% ${plain(h.amt)}`).join("; "), X.length ? plain(x) : "", X.map(e => `${plain(e.cents)} ${e.desc || ""}`).join("; ")]);
  }
  rows.push(["Total", "", plain(T.due), "", plain(T.got), plain(T.left), "", "", "", plain(T.x)]);
  rows.push([], ["Date", "Item", "Payment type", "Amount", "Done by", "Deposited", "Cash / bank account"]);
  for (const p of P) for (const e of payments(k, p.id)) rows.push([mdy(k, e.day), p.name, ptypeOf(e), plain(e.cents), e.by || "", e.dep ? "Y" : "N", e.acct || ""]);
  return csv(rows);
}
function allCsv() {
  const rows = [["Month", "Date", "Name", "Type", "Amount", "Done by", "Check #"]];
  const L = new Map(locs().map(l => [l.id, l.name])), P = new Map(props().map(p => [p.id, p.name]));
  const all = [];
  for (const it of live("start")) { const b = BOX.find(x => x[0] === it.loc); if (b && it.cents !== null) all.push([it.ym, 1, 0, "All stores", b[1] + " on 1st", it.cents]); }
  for (const it of live("start")) if (L.has(it.loc) && it.cents !== null) all.push([it.ym, 1, 0, L.get(it.loc), "ATM balance on 1st", it.cents]);
  for (const it of live("comm")) if (L.has(it.loc) && it.cents !== null) all.push([it.ym, 1, 1, L.get(it.loc), "ATM store commission", it.cents, "", it.chk || ""]);
  for (const it of live("sur")) if (L.has(it.loc) && it.cents !== null) all.push([it.ym, 1, 2, L.get(it.loc), "ATM surcharge income", it.cents]);
  for (const e of live("cnt")) if (L.has(e.loc)) all.push([e.ym, e.day, e.at || 0, L.get(e.loc), "ATM cash counted", e.cents, e.by || ""]);
  for (const e of live("atm")) if (e.type === "out" || L.has(e.loc)) all.push([e.ym, e.day, e.at || 0, e.type === "out" ? "All stores" : L.get(e.loc), e.type === "in" ? "ATM cash added" : "Bank withdrawal", e.cents, e.by || ""]);
  for (const e of live("pay")) if (P.has(e.prop)) all.push([e.ym, e.day, e.at || 0, P.get(e.prop), "Payment: " + ptypeOf(e), e.cents, e.by || ""]);
  for (const e of live("exp")) if (P.has(e.prop)) all.push([e.ym, e.day, e.at || 0, P.get(e.prop), "Additional expense: " + (e.desc || ""), e.cents, e.by || ""]);
  all.sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1] || a[2] - b[2]);
  for (const [k, d, , n, t, c, by, chk] of all) rows.push([monthName(k), mdy(k, d), n, t, plain(c), by || "", chkCell(chk)]);
  return csv(rows);
}
// Share sheet on phones (save to Files, email it to yourself); plain download elsewhere.
// ---------- share: the report on screen as plain text, for a text message, email or any app ----------
// The same things Print shows (no buttons, boxes or photos). A table row reads "Row: Column value, Column value";
// empty rows are left out. Only what is on this screen goes, so nobody can send more than they can already see.
function reportText(root) {
  const SKIP = ".noprint, .printonly, .sheetphs, a[data-photo], select, input, textarea, form, datalist, dialog, script, style, img";
  const BLOCK = /^(BR|DIV|P|LI|TD|TH|SMALL)$/;
  const clean = s => s.replace(/\s+/g, " ").trim();
  const txt = el => { let s = "";
    for (const n of el.childNodes) {
      if (n.nodeType === 3) s += n.nodeValue;
      else if (n.nodeType === 1 && !n.matches(SKIP)) s += BLOCK.test(n.tagName) || n.matches(".note") ? " " + txt(n) + " " : txt(n);
    }
    return clean(s); };
  const out = [];
  const table = t => {
    const heads = [...t.querySelectorAll("thead th")].map(txt);
    for (const tr of t.querySelectorAll("tbody tr, tfoot tr")) {
      if (tr.matches(SKIP)) continue;
      const v = [...tr.children].filter(c => !c.matches(SKIP)).map(txt);
      if (!v.length || !v[0]) continue;
      const rest = v.slice(1).map((x, i) => !x || x === "—" ? "" : heads.length > 2 && heads[i + 1] ? heads[i + 1] + " " + x : x).filter(Boolean);
      if (v.length > 1 && !rest.length) continue;
      out.push(rest.length ? v[0] + ": " + rest.join(", ") : v[0]);
    }
  };
  const walk = el => {
    for (const c of el.children) {
      if (c.matches(SKIP)) continue;
      if (/^H[1-4]$/.test(c.tagName)) { out.push({ h: txt(c).toUpperCase() }); continue; }
      if (c.tagName === "TABLE") { table(c); continue; }
      if (c.matches(".item")) { out.push([...c.children].map(txt).filter(Boolean).join(" · ")); continue; }
      if (c.matches(".kpi")) { const [k, v] = c.children; if (k && v) out.push(txt(k) + ": " + txt(v)); continue; }
      const k = c.querySelector(":scope > .k"), v = c.querySelector(":scope > .v");
      if (k && v) { out.push(txt(k) + ": " + txt(v)); continue; }
      if (c.children.length && ![...c.children].every(x => /^(B|I|EM|STRONG|SPAN|A|BR|SMALL)$/.test(x.tagName))) { walk(c); continue; }
      const s = txt(c); if (s) out.push(s);
    }
  };
  walk(root);
  // a heading straight above another heading had nothing under it, so it is left out
  const res = [];
  out.forEach((l, i) => { if (!l.h) res.push(l); else if (!(out[i + 1] || {}).h) res.push("", l.h); });
  return res.join("\n").trim();
}
// Phones (and most computers) open their share sheet: Messages, Mail, WhatsApp and the rest.
// Where there's none, the report is copied so it can be pasted into an email or text.
async function shareText(title, text, say) {
  if (navigator.share) { try { await navigator.share({ title, text }); return; } catch (e) { if (e && e.name === "AbortError") return; } }
  try { await navigator.clipboard.writeText(text); say("Report copied. Paste it into an email or text."); }
  catch (e) { say("Couldn't share or copy here. Use Print instead."); }
}

async function giveFile(name, text, type) {
  const blob = new Blob([type === "text/csv" ? "\uFEFF" + text : text], { type });   // the BOM tells Excel it's UTF-8
  try {
    const f = new File([blob], name, { type });
    if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: name }); return true; }
  } catch (e) { if (e && e.name === "AbortError") return false; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  return true;
}
const stamp = time => { const d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + (time ? "-" + pad(d.getHours()) + pad(d.getMinutes()) : ""); };

function syncSection() {
  if (!Sync.on) return `<h3>Sync between phones</h3><p class="note">Syncing isn't turned on yet. Until it is, numbers stay only on this phone.</p>`;
  if (!Sync.user) return `<h3>Sync between phones</h3>
    <p>Sign in once on each phone with the <b>same</b> family email and password. After that it stays signed in, and both phones show the same numbers.</p>
    <form id="fsign">
      <label for="em">Family email</label><input id="em" type="email" autocomplete="username" required>
      <label for="pw">Password</label><input id="pw" type="password" autocomplete="current-password" minlength="6" required>
      <button class="btn navy" type="submit">Sign in</button>
      <button class="btn ghost" id="mk" type="button">First time? Create the family account</button>
      <p class="note" id="sm" aria-live="polite"></p>
    </form>`;
  const last = Sync.lastOk ? Sync.lastOk.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }) : "not yet";
  return `<h3>Sync between phones</h3>
    <p>${Sync.state === "ok" ? "✓ Synced." : Sync.state === "offline" ? "No signal right now. Changes are saved on this phone and will sync later." : Sync.state === "error" ? "Couldn't reach the sync server. Changes are saved on this phone and will sync later." : "Syncing…"} Last synced: <b>${esc(last)}</b></p>
    <p class="note">Signed in as ${esc(Sync.user.email || "")}</p>
    <button class="btn navy" id="sn" type="button">Sync now</button>
    <button class="danger-link" id="so" type="button">Sign out of this phone</button>`;
}

// "Money added" alerts for this phone
function alertSection() {
  if (!Sync.on || !Sync.user) return "";
  return `<h3>Alerts when money is added</h3>
    ${Sync.canPush() ? `<p class="note" id="pst">Get a notification on this phone when someone else adds money to an ATM, or TransAct lists a new load. Turn it on once on each phone.</p>
    <button class="btn navy" id="pon" type="button">Turn on alerts on this phone</button>
    <button class="danger-link" id="poff" type="button" hidden>Turn off alerts on this phone</button>`
    : `<p class="note">To get alerts on an iPhone, open the tracker from its home screen icon and come back to this page.</p>`}`;
}
function bindAlerts() {
  const on = $("#pon"), off = $("#poff"); if (!on) return;
  const show = yes => { if (!on.isConnected) return; on.hidden = yes; off.hidden = !yes; if (yes) $("#pst").textContent = "✓ Alerts are on for this phone."; };
  Sync.pushSub().then(s => show(!!s && Notification.permission === "granted")).catch(() => {});
  on.onclick = async () => { on.disabled = true; let err; try { err = await Sync.pushOn(); } catch (e) { err = "Couldn't turn on alerts. Try again."; } on.disabled = false; if (err) toast(err); else { show(true); done("Alerts are on"); } };
  off.onclick = async () => { try { await Sync.pushOff(); } catch (e) {} render(); };
}
function backupPage() {
  const last = db.lastBackup ? new Date(db.lastBackup).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "never";
  main.innerHTML = `<h2>Sync &amp; backup</h2>
    ${syncSection()}
    ${alertSection()}
    <h3>Backup file</h3>
    <p class="note">${Sync.on && Sync.user ? "Your numbers are also kept online, but a backup file now and then is extra safety." : "Save a backup file every week or so and keep it somewhere safe, like emailing it to yourself."} Last backup: <b>${esc(last)}</b></p>
    <button class="btn" id="bk" type="button">Save backup file</button>

    <h3>Spreadsheets (open in Excel or Google Sheets)</h3>
    <button class="btn navy" id="cm" type="button">ATMs: ${monthName(ym)}</button>
    <button class="btn navy green" id="cr" type="button">Rent &amp; payments: ${monthName(ym)}</button>
    <button class="btn ghost" id="ca" type="button">Everything, every month</button>

    <h3>Rent &amp; payments list</h3>
    <p class="note">Load the list of monthly items from a spreadsheet file (CSV) with Name and Monthly amount columns (Type, Shareholders and Shares split are optional). Items already here get the new amounts from this month on; types and shareholders you changed in the app are kept.</p>
    <label class="btn ghost" for="imp">Import list…</label>
    <input id="imp" type="file" accept=".csv,text/csv,text/plain" hidden>

    <h3>Restore from a backup</h3>
    <p class="note">Brings back what is in the backup file. Anything changed later on this phone is kept, and you can undo it right after.</p>
    <label class="btn ghost" for="rf">Choose backup file…</label>
    <input id="rf" type="file" accept=".json,application/json" hidden>
    <p class="note">Tip: always open the tracker from its home screen icon. It works with no signal.</p>
    <p class="note">App version ${APP_VERSION}</p>`;

  bindAlerts();
  const f = $("#fsign");
  if (f) {
    const go = async create => {
      if (!f.reportValidity()) return;
      $("#sm").textContent = create ? "Creating…" : "Signing in…";
      const err = await Sync.signIn($("#em").value.trim(), $("#pw").value, create);
      if ($("#sm")) $("#sm").textContent = err ? (/invalid login/i.test(err) ? "That email or password doesn't match. Try again." : err) : "";
      if (!err) { document.activeElement.blur(); render(); }
    };
    f.onsubmit = ev => { ev.preventDefault(); go(false); };
    $("#mk").onclick = () => go(true);
  }
  if ($("#sn")) $("#sn").onclick = () => Sync.now();
  if ($("#so")) $("#so").onclick = () => { if (confirm("Sign out? This phone keeps its numbers but stops syncing until you sign in again.")) Sync.signOut(); };

  $("#bk").onclick = async () => {
    if (await giveFile(`tracker-backup-${stamp(true)}.json`, JSON.stringify({ app: "atm-rent-tracker", v: 2, items: db.items }), "application/json")) {
      db.lastBackup = new Date().toISOString(); save(); render(); toast("Backup saved");
    }
  };
  $("#cm").onclick = () => giveFile(`atm-${ym}.csv`, monthCsv(ym), "text/csv");
  $("#cr").onclick = () => giveFile(`rent-${ym}.csv`, rentCsv(ym), "text/csv");
  $("#ca").onclick = () => giveFile(`tracker-all-${stamp()}.csv`, allCsv(), "text/csv");
  $("#imp").onchange = async ev => {
    const file = ev.target.files[0]; ev.target.value = ""; if (!file) return;
    let plan;
    try {
      let text = await file.text();
      if (text.includes("\uFFFD")) text = new TextDecoder("windows-1252").decode(await file.arrayBuffer());   // saved by older Excel
      plan = planImport(text);
    } catch (e) { plan = { error: "Couldn't read that file." }; }
    if (plan.error) { toast(plan.error); return; }
    if (!confirm(plan.question)) return;
    const undo = applyImport(plan);
    location.hash = "#rent";
    toast(plan.result, undo);
  };
  $("#rf").onchange = async ev => {
    const file = ev.target.files[0]; ev.target.value = ""; if (!file) return;
    let b = null;
    try { b = checkBackup(JSON.parse(await file.text())); } catch (e) {}
    if (!b) { toast("This isn't a tracker backup"); return; }
    // newer wins, item by item: what changed on this phone after the backup stays
    const take = Object.keys(b.items).filter(id => !db.items[id] || (b.items[id].u || 0) > (db.items[id].u || 0));
    if (!take.length) { toast("This phone already has everything in that backup"); return; }
    const sum = items => { const L = Object.values(items), n = L.filter(it => !it.del && ["atm", "pay", "exp"].includes(it.k)).length, u = Math.max(0, ...L.map(it => it.u || 0));
      return `${n} ${n === 1 ? "entry" : "entries"}${u > 1e12 ? ", last change " + new Date(u).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : ""}`; };
    if (!confirm(`Restore from this backup?\n\nBackup: ${sum(b.items)}.\nThis phone: ${sum(db.items)}.\n\n${take.length} ${take.length === 1 ? "item" : "items"} will be brought back. Anything changed on this phone after the backup is kept.${b.skipped ? `\n${b.skipped} damaged ${b.skipped === 1 ? "item" : "items"} in the file will be left out.` : ""}`)) return;
    const before = {};   // what this phone had, for Undo
    for (const id of take) { before[id] = db.items[id] ? Object.assign({}, db.items[id]) : null; db.items[id] = Object.assign({}, b.items[id], { u: b.items[id].u || 0 }); db.dirty[id] = 1; }
    migrate(db.items);   // rent items from an older version get their start month
    save(); Sync.soon(); render();
    toast(`Backup restored: ${take.length} ${take.length === 1 ? "item" : "items"} brought back`, () => {
      for (const [id, it] of Object.entries(before)) put(id, it ? Object.assign({}, it) : Object.assign({}, db.items[id], { del: true }), true);
      save(); Sync.soon(); render(); done("Restore undone");
    });
  };
}
// A backup file, checked before anything is restored: null if it isn't ours, else the usable items and how many were left out
function checkBackup(d) {
  if (!d || typeof d !== "object" || Array.isArray(d) || (d.app && d.app !== "atm-rent-tracker")) return null;
  const items = d.items !== undefined ? d.items : d.locations ? fromV1(d, 1) : null;   // first-version backups count as older than any change here
  if (!items || typeof items !== "object" || Array.isArray(items) || !Object.values(items).every(it => it && KINDS.includes(it.k))) return null;
  const ok = {}; let skipped = 0;
  for (const [id, it] of Object.entries(items)) if (okId(id) && okItem(it)) ok[id] = it; else skipped++;
  return Object.keys(ok).length ? { items: ok, skipped } : null;
}

// ---------- router ----------
function render() {
  touched = stale = false;
  $("#mlabel").textContent = monthName(ym);
  padTop();
  if (blocked) { main.innerHTML = `<p class="warn">This phone is blocking website storage, so the tracker can't keep any numbers. To fix it: Settings → Safari → turn off Block All Cookies. Then open the tracker again.</p>`; return; }
  let h = location.hash.slice(1) || "atm";
  if (h === "home") h = "atm";
  if (h.startsWith("loc/")) h = "atm/" + h.slice(4);
  if (!h.startsWith("rent/")) payPage = null;
  const tab = h.split("/")[0] === "rent" ? "rent" : h === "backup" ? "backup" : h === "reports" ? "reports" : "atm";
  document.body.classList.toggle("no-month", tab === "reports");
  document.querySelectorAll(".tabs a").forEach(a => a.dataset.t === tab ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
  if (h === "atm/" + BANK) bankPage();
  else if (h.startsWith("atm/")) locPage(h.slice(4));
  else if (h.startsWith("rent/")) propPage(h.slice(5));
  else if (tab === "rent") rentHome();
  else if (tab === "backup") backupPage();
  else if (tab === "reports") reportsPage();
  else atmHome();
  damagedWarn();
}
// Saved data that couldn't be read was kept aside (see load). Every screen says so until that copy is saved as a file.
function damagedWarn() {
  const keys = [];
  if (noWrite) keys.push(KEY);
  else try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(KEY + "-damaged-") && !k.startsWith(KEY + "-damaged-saved-")) keys.push(k); } } catch (e) {}
  if (!keys.length) return;
  main.insertAdjacentHTML("afterbegin", `<p class="warn">The numbers saved on this phone couldn't be read${damaged ? ", so the tracker started empty" : ""}. ${noWrite ? "They were left as they were." : "A copy of them is kept on this phone."} Restore your latest backup on the <a href="#backup">Backup</a> page, and <button class="linkbtn" id="dmg" type="button">save the unreadable copy as a file</button> so it can be looked at.</p>`);
  $("#dmg").onclick = async () => {
    for (const k of keys) {
      const raw = lsGet(k) || "";
      if (!await giveFile(`tracker-unreadable-${stamp(true)}.txt`, raw, "text/plain")) return;
      if (k !== KEY && lsSet(k.replace("-damaged-", "-damaged-saved-"), raw)) try { localStorage.removeItem(k); } catch (e) {}   // kept, just marked as saved
    }
    render();
  };
}
let lastHash = location.hash;
// "+ Add an item" left untouched (no change, payment or expense) is taken away again when she leaves its page
let blankItem = null;
function dropBlankItem() {
  const b = blankItem; if (!b || location.hash === "#rent/" + b.id) return;
  blankItem = null;
  const it = db.items[b.id];
  if (it && !it.del && it.u === b.u && !live("pay").some(e => e.prop === b.id) && !live("exp").some(e => e.prop === b.id)) remove(b.id);
}
window.addEventListener("hashchange", () => {
  dropBlankItem();
  if (location.hash !== toastHash) hideToast();   // an Undo belongs to the screen it was shown on
  render(); if (location.hash !== lastHash) { scrollTo(0, 0); lastHash = location.hash; }
});
// Boxes scrolled into view stop below the sticky header (its height changes with the safe area and text size)
function padTop() { const t = $(".top"); document.documentElement.style.scrollPaddingTop = (getComputedStyle(t).position === "sticky" ? t.offsetHeight : 0) + 8 + "px"; }
window.addEventListener("resize", padTop);
render();

// Updates: check for a new version whenever the app is opened or brought back, and reload once it's installed.
if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
    document.addEventListener("visibilitychange", () => { if (reg && document.visibilityState === "visible") reg.update().catch(() => {}); });
  }).catch(() => {});
  // A new version took over. Reload at once only if nothing is typed or open for editing; otherwise offer a bar, and
  // reload when the app is put away with nothing typed.
  const unsaved = () => typing() || touched || !!main.querySelector(".qe, .qe2") || [...main.querySelectorAll("input:not([type=file])")].some(i => i.value !== i.defaultValue);
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloaded) return;
    reloaded = true;
    if (!unsaved()) { location.reload(); return; }
    const bar = document.createElement("button");
    bar.type = "button"; bar.id = "updbar"; bar.className = "updbar"; bar.textContent = "New version ready — tap to update";
    bar.onclick = () => location.reload();
    $(".top").prepend(bar); padTop();
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden" && !unsaved()) location.reload(); });
  });
}
