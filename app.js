// ATM & Rent Tracker.
// Every change is saved on this phone first, so it works with no signal. When syncing is set up and the family
// account is signed in, changes are copied to Supabase and to the other phone. Money is kept in whole cents.
"use strict";
const APP_VERSION = "13";
const KEY = "atm-tracker-v2", OLD_KEY = "atm-tracker-v1";
const $ = s => document.querySelector(s);
const main = $("#main");
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = c => (c < 0 ? "-$" : "$") + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const toCents = v => { const n = parseFloat(String(v).replace(/[$,\s]/g, "")); return isFinite(n) ? Math.round(n * 100) : null; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = n => String(n).padStart(2, "0");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// ---------- data: a flat list of items, each with its own "last changed" time so two phones merge cleanly ----------
// loc   {name, ord}                         ATM location
// start {ym, loc, cents}                    balance on the 1st (id "s|YYYY-MM|loc")
// atm   {ym, loc, type:in|out, cents, day}  cash added / withdrawal
// prop  {name, rent, ord}                   rental property
// pay   {ym, prop, cents, day}              rent payment
let db;
function defaults(items) {
  // Same ids on every phone and "changed at 0", so any real edit from either phone wins.
  for (let i = 1; i <= 21; i++) if (!items["L" + i]) items["L" + i] = { k: "loc", name: "Location " + i, ord: i, u: 0 };
  for (let i = 1; i <= 3; i++) if (!items["P" + i]) items["P" + i] = { k: "prop", name: "Property " + i, rent: null, ord: i, u: 0 };
  return items;
}
// Data saved by the first version of the app (before syncing existed)
function fromV1(o) {
  const items = {}, t = Date.now();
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
function load() {
  try { const d = JSON.parse(localStorage.getItem(KEY)); if (d && d.items) return d; } catch (e) {}
  let items = {};
  try { const o = JSON.parse(localStorage.getItem(OLD_KEY)); if (o && o.locations) items = fromV1(o); } catch (e) {}
  const dirty = {};
  for (const [id, it] of Object.entries(items)) if (it.u) dirty[id] = 1;
  return { items, dirty, lastPull: null, lastBackup: null };
}
db = load();
defaults(db.items);
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); }
  catch (e) { toast("Could not save! Phone storage may be full. Save a backup now."); }
}
save();
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

function put(id, obj) {
  obj.u = Math.max(Date.now(), ((db.items[id] || {}).u || 0) + 1);
  db.items[id] = obj; db.dirty[id] = 1; save(); Sync.soon();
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
const byDay = (a, b) => a.day - b.day || (a.at || 0) - (b.at || 0);
const atmEntries = (ym, loc) => live("atm").filter(e => e.ym === ym && e.loc === loc).sort(byDay);
const payments = (ym, prop) => live("pay").filter(e => e.ym === ym && e.prop === prop).sort(byDay);

const now = new Date();
let ym = now.getFullYear() + "-" + pad(now.getMonth() + 1);
const monthName = k => { const [y, m] = k.split("-"); return MONTHS[m - 1] + " " + y; };
const daysIn = k => { const [y, m] = k.split("-").map(Number); return new Date(y, m, 0).getDate(); };
const todayIn = k => now.getFullYear() + "-" + pad(now.getMonth() + 1) === k ? now.getDate() : 1;
function sums(k, loc) {
  let add = 0, out = 0;
  for (const e of atmEntries(k, loc)) e.type === "in" ? (add += e.cents) : (out += e.cents);
  const start = startOf(k, loc);
  return { start, add, out, comm: commOf(k, loc) };
}

// ---------- toast with undo ----------
let tt, undoFn;
function toast(msg, undo) {
  $("#toast-t").textContent = msg;
  undoFn = undo;
  $("#toast-undo").hidden = !undo;
  $("#toast").classList.add("on");
  clearTimeout(tt);
  tt = setTimeout(() => $("#toast").classList.remove("on"), undo ? 6000 : 3500);
}
$("#toast-undo").onclick = () => { if (undoFn) { undoFn(); undoFn = null; render(); } $("#toast").classList.remove("on"); };

// ---------- month switcher ----------
function shiftMonth(d) {
  let [y, m] = ym.split("-").map(Number);
  m += d; if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; }
  ym = y + "-" + pad(m);
  render();
}
$("#prev").onclick = () => shiftMonth(-1);
$("#next").onclick = () => shiftMonth(1);

// ---------- sync (Supabase, free plan) ----------
const Sync = (() => {
  const cfg = window.TRACKER_CONFIG || {};
  const on = !!(cfg.supabaseUrl && cfg.supabaseKey && window.supabase);
  const sb = on ? window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true, storageKey: "atm-tracker-auth" } }) : null;
  let user = null, state = on ? "starting" : "off", busy = false, again = false, timer, lastOk = null;
  const S = { on, get user() { return user; }, get state() { return state; }, get lastOk() { return lastOk; } };
  function show(s) {
    state = s;
    const el = $("#sync");
    const txt = { off: "", starting: "", signedout: "Not syncing", saving: "Syncing…", ok: "✓ Synced", offline: "Offline · saved on phone", error: "Sync problem · saved on phone" }[s];
    el.textContent = txt; el.className = "sync" + (s === "ok" || s === "saving" ? "" : " warn");
    if (location.hash.startsWith("#backup") && !typing()) render();
  }
  S.soon = () => { if (!on || !user) return; clearTimeout(timer); timer = setTimeout(S.now, 1200); };
  S.now = async () => {
    if (!on || !user) return;
    if (busy) { again = true; return; }
    if (!navigator.onLine) { show("offline"); return; }
    busy = true; show("saving");
    try {
      // 1. send this phone's changes
      const ids = Object.keys(db.dirty);
      for (let i = 0; i < ids.length; i += 400) {
        const part = ids.slice(i, i + 400).filter(id => db.items[id]);
        const sent = part.map(id => [id, db.items[id].u]);
        const rows = part.map(id => ({ id, data: db.items[id], updated_at: db.items[id].u, deleted: !!db.items[id].del }));
        const { error } = await sb.from("tracker_items").upsert(rows, { onConflict: "owner,id", returning: "minimal" });
        if (error) throw error;
        for (const [id, u] of sent) if (db.items[id] && db.items[id].u === u) delete db.dirty[id];
        save();
      }
      // 2. bring in the other phone's changes (a minute of overlap so nothing slips past)
      let since = db.lastPull ? new Date(new Date(db.lastPull).getTime() - 60000).toISOString() : "1970-01-01T00:00:00Z";
      let changed = false;
      for (;;) {
        const { data, error } = await sb.from("tracker_items").select("id,data,updated_at,server_at").gt("server_at", since).order("server_at").limit(1000);
        if (error) throw error;
        for (const r of data) {
          const mine = db.items[r.id];
          if (!mine || r.updated_at > (mine.u || 0)) { db.items[r.id] = Object.assign({}, r.data, { u: r.updated_at }); delete db.dirty[r.id]; changed = true; }
          if (!db.lastPull || r.server_at > db.lastPull) db.lastPull = r.server_at;
        }
        if (data.length < 1000) break;
        since = data[data.length - 1].server_at;
      }
      save();
      lastOk = new Date();
      show(Object.keys(db.dirty).length ? "saving" : "ok");
      if (changed && !typing()) render();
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
  S.signOut = async () => { await sb.auth.signOut(); };
  if (on) {
    sb.auth.onAuthStateChange((ev, session) => {
      const was = user; user = session ? session.user : null;
      if (user && !was) { setTimeout(S.now, 0); } else if (!user) show("signedout");
      if (!typing()) render();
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

function atmHome() {
  const L = locs();
  let T = { start: 0, add: 0, out: 0, comm: 0 }, missing = 0;
  const items = L.map(l => {
    const s = sums(ym, l.id);
    if (s.start === null) missing++;
    T.start += s.start || 0; T.add += s.add; T.out += s.out; T.comm += s.comm || 0;
    return `<li><a class="loc" href="#atm/${esc(l.id)}">
      <span class="n"><span>${esc(l.name)}</span><span class="in">${s.add ? "+" + money(s.add) : ""}</span></span>
      <span class="s">${s.start === null ? `<span class="miss">1st balance not entered</span>` : `<span>1st: ${money(s.start)}</span>`}
      ${s.out ? `<span class="out">Withdrawal from bank ${money(s.out)}</span>` : ""}</span></a></li>`;
  }).join("");
  main.innerHTML = `${banner()}<span class="tag atm">ATM machines</span>
    <div class="board" aria-label="All locations, ${monthName(ym)}">
      <div class="wide"><div class="k">Balance on the 1st, all locations</div><div class="v">${money(T.start)}</div></div>
      <div><div class="k">Cash added this month</div><div class="v y">${money(T.add)}</div></div>
      <div><div class="k">Withdrawal from bank</div><div class="v">${money(T.out)}</div></div>
      <div class="wide"><div class="k">Store commission this month</div><div class="v">${money(T.comm)}</div></div>
    </div>
    <p class="note">${missing ? `${missing} of ${L.length} locations still need the 1st-of-month balance.` : `Every 1st-of-month balance is in.`} Tap a location to enter its balance or add cash.</p>
    ${dayByDay(L)}
    <h3>Locations</h3>
    <ul class="locs">${items}</ul>
    <button class="btn ghost" id="addloc" type="button">+ Add another location</button>`;
  $("#addloc").onclick = () => {
    const id = "L" + uid();
    put(id, { k: "loc", name: "Location " + (L.length + 1), ord: nextOrd(L) });
    location.hash = "#atm/" + id;
  };
}

// Cash added (and withdrawn) each day this month, all locations together; tap a day to see which locations
function dayByDay(L) {
  const names = new Map(L.map(l => [l.id, l.name])), days = new Map();
  for (const e of live("atm")) {
    if (e.ym !== ym || !names.has(e.loc)) continue;
    const d = days.get(e.day) || { add: 0, out: 0, list: [] };
    e.type === "in" ? (d.add += e.cents) : (d.out += e.cents);
    d.list.push(e); days.set(e.day, d);
  }
  const mon = MONTHS[ym.slice(5) - 1].slice(0, 3);
  if (!days.size) return `<h3>Day by day</h3><p class="note">No cash added yet in ${monthName(ym)}.</p>`;
  return `<h3>Day by day</h3><ul class="days">${[...days.entries()].sort((a, b) => b[0] - a[0]).map(([day, d]) => `<li><details>
    <summary><span class="d">${mon} ${day}</span><span class="a in">${d.add ? "+" + money(d.add) : ""}</span>${d.out ? `<span class="a out">−${money(d.out)}</span>` : ""}</summary>
    <ul>${d.list.sort(byDay).map(e => `<li><span>${esc(names.get(e.loc))}${byTxt(e)}</span><span class="${e.type}">${e.type === "in" ? "+" : "−"}${money(e.cents)}</span></li>`).join("")}</ul>
  </details></li>`).join("")}</ul>`;
}

let entryType = "in";
const PEOPLE = ["Anu", "Shaju", "Emmanuel"];
let doneBy = localStorage.getItem("atm-by") || "";
const byTxt = e => e.by ? " · " + esc(e.by) : "";
function locPage(id) {
  const l = locs().find(x => x.id === id);
  if (!l) { location.hash = "#atm"; return; }
  const s = sums(ym, id), mon = MONTHS[ym.slice(5) - 1];
  const list = atmEntries(ym, id).map(e =>
    `<li><span class="d">${mon.slice(0, 3)} ${e.day}</span>
      <span class="a ${e.type}">${e.type === "in" ? "+" : "−"}${money(e.cents)}${e.by ? `<span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}</span>
      <button type="button" data-del="${esc(e.id)}" aria-label="Delete ${money(e.cents)} on day ${e.day}">Delete</button></li>`).join("");
  main.innerHTML = `<a class="back" href="#atm">‹ All ATM locations</a>
    <span class="tag atm">ATM</span><h2>${esc(l.name)}</h2>
    <div class="board">
      <div class="wide"><div class="k">Balance on the 1st</div><div class="v">${s.start === null ? "—" : money(s.start)}</div></div>
      <div><div class="k">Cash added</div><div class="v y">${money(s.add)}</div></div>
      <div><div class="k">Withdrawal from bank</div><div class="v">${money(s.out)}</div></div>
      <div class="wide"><div class="k">Store commission${commChk(ym, id) ? " · check #" + esc(commChk(ym, id)) : ""}</div><div class="v">${s.comm === null ? "—" : money(s.comm)}</div></div>
    </div>

    <h3>Balance on ${mon} 1st</h3>
    <form id="fstart"><div class="money"><input id="start" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Balance on the 1st" value="${s.start === null ? "" : (s.start / 100).toFixed(2)}"></div>
    <button class="btn navy" type="submit">Save 1st-of-month balance</button></form>

    <h3>Store commission for ${mon}</h3>
    <p class="note">What she paid this store in ${mon} for keeping the ATM there.</p>
    <form id="fcomm"><div class="two">
      <div><label for="comm">Amount</label><div class="money"><input id="comm" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${s.comm === null ? "" : (s.comm / 100).toFixed(2)}"></div></div>
      <div><label for="chk">Check #</label><input id="chk" inputmode="numeric" autocomplete="off" placeholder="optional" value="${esc(commChk(ym, id))}"></div></div>
    <button class="btn ghost" type="submit">Save commission</button></form>

    <h3>Add cash or a withdrawal from bank</h3>
    <form id="fentry">
      <div class="seg" role="group" aria-label="Type">
        <button type="button" class="i" data-type="in" aria-pressed="${entryType === "in"}">Cash added</button>
        <button type="button" class="o" data-type="out" aria-pressed="${entryType === "out"}">Withdrawal from bank</button>
      </div>
      <p class="lbl">Done by</p>
      <div class="people" role="group" aria-label="Done by">${PEOPLE.map(n => `<button type="button" data-by="${n}" class="p-${n.toLowerCase()}" aria-pressed="${doneBy === n}"><span class="av" aria-hidden="true">${n[0]}</span>${n}</button>`).join("")}</div>
      <div class="two">
        <div><label for="amt">Amount</label><div class="money"><input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" required></div></div>
        <div><label for="day">Day of month</label><input id="day" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${todayIn(ym)}" required></div>
      </div>
      <button class="btn" type="submit">Save</button>
    </form>

    <h3>Day by day</h3>
    ${list ? `<ul class="entries">${list}</ul>` : `<p class="note">Nothing added yet for ${monthName(ym)}.</p>`}

    <h3>Location name</h3>
    <form id="fname"><input id="name" value="${esc(l.name)}" aria-label="Location name" autocomplete="off">
    <button class="btn ghost" type="submit">Save name</button></form>`;

  $("#fstart").onsubmit = ev => {
    ev.preventDefault();
    const v = $("#start").value.trim(), c = v === "" ? null : toCents(v);
    if (v !== "" && (c === null || c < 0)) { toast("Type a number, like 5000"); return; }
    put("s|" + ym + "|" + id, { k: "start", ym, loc: id, cents: c });
    document.activeElement.blur(); render(); toast(c === null ? "1st balance cleared" : "1st balance saved: " + money(c));
  };
  $("#fcomm").onsubmit = ev => {
    ev.preventDefault();
    const v = $("#comm").value.trim(), c = v === "" ? null : toCents(v);
    if (v !== "" && (c === null || c < 0)) { toast("Type a number, like 150"); return; }
    put("c|" + ym + "|" + id, { k: "comm", ym, loc: id, cents: c, chk: $("#chk").value.trim() });
    document.activeElement.blur(); render(); toast(c === null ? "Commission cleared" : "Commission saved: " + money(c));
  };
  main.querySelectorAll("[data-by]").forEach(b => b.onclick = () => {
    doneBy = b.dataset.by; localStorage.setItem("atm-by", doneBy);
    main.querySelectorAll("[data-by]").forEach(x => x.setAttribute("aria-pressed", x === b));
  });
  main.querySelectorAll("[data-type]").forEach(b => b.onclick = () => {
    entryType = b.dataset.type;
    main.querySelectorAll("[data-type]").forEach(x => x.setAttribute("aria-pressed", x === b));
  });
  $("#fentry").onsubmit = ev => {
    ev.preventDefault();
    const c = toCents($("#amt").value), day = parseInt($("#day").value, 10);
    if (!c || c <= 0) { toast("Type an amount, like 2000"); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); return; }
    if (!doneBy) { toast("Tap who did it: " + PEOPLE.join(", ")); return; }
    const eid = uid(), type = entryType;
    put(eid, { k: "atm", ym, loc: id, type, cents: c, day, by: doneBy, at: Date.now() });
    document.activeElement.blur(); render();
    toast((type === "in" ? "Added " : "Withdrawal from bank ") + money(c) + " saved", () => remove(eid));
  };
  main.querySelectorAll("[data-del]").forEach(b => b.onclick = () => {
    const eid = b.dataset.del, gone = db.items[eid];
    remove(eid); render();
    toast("Deleted " + money(gone.cents), () => put(eid, Object.assign({}, gone, { del: false })));
  });
  $("#fname").onsubmit = ev => {
    ev.preventDefault();
    const n = $("#name").value.trim(); if (!n) return;
    const { id: _, ...it } = l; put(id, Object.assign(it, { name: n }));
    document.activeElement.blur(); render(); toast("Name saved");
  };
}

// ---------- rent ----------
const PTYPES = ["Rent", "Inventory payment", "Loan payment", "Employee tax"];
const ptypeOf = e => e.ptype || "Rent";
const isRentPay = e => ptypeOf(e) === "Rent";
let payType = "Rent";
function rentSums(k, p) {
  const all = payments(k, p.id), got = all.filter(isRentPay).reduce((a, e) => a + e.cents, 0);
  const other = all.filter(e => !isRentPay(e)).reduce((a, e) => a + e.cents, 0);
  const due = p.rent;
  const status = due ? (got >= due ? "paid" : got > 0 ? "part" : "none") : (got > 0 ? "paid" : "none");
  return { got, other, due, status, left: due ? Math.max(0, due - got) : 0 };
}
const stLabel = s => s.status === "paid" ? "Paid" : s.status === "part" ? "Owes " + money(s.left) : "Not paid";

function rentHome() {
  const P = props();
  let due = 0, got = 0, paid = 0, other = 0;
  const items = P.map(p => {
    const s = rentSums(ym, p);
    due += s.due || 0; got += s.got; other += s.other; if (s.status === "paid") paid++;
    return `<li><a class="loc" href="#rent/${esc(p.id)}">
      <span class="n"><span>${esc(p.name)}</span><span class="st ${s.status}">${stLabel(s)}</span></span>
      <span class="s"><span>Rent ${s.due ? money(s.due) : "not set"}</span><span class="in">Rent paid ${money(s.got)}</span>${s.other ? `<span>Other payments ${money(s.other)}</span>` : ""}</span></a></li>`;
  }).join("");
  main.innerHTML = `<div class="rentpage">${banner()}<span class="tag rent">Rent</span>
    <div class="board rent" aria-label="All properties, ${monthName(ym)}">
      <div><div class="k">Rent due this month</div><div class="v">${money(due)}</div></div>
      <div><div class="k">Rent received</div><div class="v y">${money(got)}</div></div>
      <div><div class="k">Rent still owed</div><div class="v">${money(Math.max(0, due - got))}</div></div>
      <div><div class="k">Other payments</div><div class="v">${money(other)}</div></div>
    </div>
    <p class="note">${paid} of ${P.length} paid rent in full. Tap a property to record a payment (rent, inventory, loan, employee tax or other), set its monthly rent, or rename it.</p>
    <ul class="locs">${items}</ul>
    <button class="btn ghost" id="addprop" type="button">+ Add a property</button></div>`;
  $("#addprop").onclick = () => {
    const id = "P" + uid();
    put(id, { k: "prop", name: "Property " + (P.length + 1), rent: null, ord: nextOrd(P) });
    location.hash = "#rent/" + id;
  };
}

function propPage(id) {
  const p = props().find(x => x.id === id);
  if (!p) { location.hash = "#rent"; return; }
  const s = rentSums(ym, p), mon = MONTHS[ym.slice(5) - 1];
  const list = payments(ym, id).map(e =>
    `<li><span class="d">${mon.slice(0, 3)} ${e.day}</span><span class="a in">+${money(e.cents)}<span class="tags"><span class="ptag">${esc(ptypeOf(e))}</span>${e.by ? `<span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}</span></span>
      <button type="button" data-del="${esc(e.id)}" aria-label="Delete ${money(e.cents)} on day ${e.day}">Delete</button></li>`).join("");
  main.innerHTML = `<div class="rentpage"><a class="back" href="#rent">‹ All properties</a>
    <span class="tag rent">Rent</span><h2>${esc(p.name)}</h2>
    <div class="board rent">
      <div><div class="k">Monthly rent</div><div class="v">${s.due ? money(s.due) : "—"}</div></div>
      <div><div class="k">Rent received in ${mon}</div><div class="v y">${money(s.got)}</div></div>
      <div><div class="k">Rent status</div><div class="v">${stLabel(s)}</div></div>
      <div><div class="k">Other payments</div><div class="v">${money(s.other)}</div></div>
    </div>

    <h3>Record a payment</h3>
    <form id="fpay">
      <p class="lbl">Payment type</p>
      <div class="ptypes" role="group" aria-label="Payment type">${[...PTYPES, "Other"].map(t => `<button type="button" data-pt="${t}" aria-pressed="${payType === t}">${t}</button>`).join("")}</div>
      <div id="otherbox"${payType === "Other" ? "" : " hidden"}><label for="otype">What kind of payment?</label><input id="otype" autocomplete="off" placeholder="e.g. Repair, Utilities"></div>
      <p class="lbl">Done by</p>
      <div class="people" role="group" aria-label="Done by">${PEOPLE.map(n => `<button type="button" data-by="${n}" class="p-${n.toLowerCase()}" aria-pressed="${doneBy === n}"><span class="av" aria-hidden="true">${n[0]}</span>${n}</button>`).join("")}</div>
      <div class="two">
        <div><label for="amt">Amount</label><div class="money"><input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${s.left && payType === "Rent" ? (s.left / 100).toFixed(2) : ""}" required></div></div>
        <div><label for="day">Day paid</label><input id="day" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${todayIn(ym)}" required></div>
      </div>
      <button class="btn navy" type="submit">Save payment for ${mon}</button>
    </form>

    <h3>Payments in ${mon}</h3>
    ${list ? `<ul class="entries">${list}</ul>` : `<p class="note">No payments yet for ${monthName(ym)}.</p>`}

    <h3>Monthly rent amount</h3>
    <form id="frent"><div class="money"><input id="rent" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Monthly rent" value="${p.rent ? (p.rent / 100).toFixed(2) : ""}"></div>
    <button class="btn ghost" type="submit">Save rent amount</button></form>

    <h3>Property name</h3>
    <form id="fname"><input id="name" value="${esc(p.name)}" aria-label="Property name" autocomplete="off">
    <button class="btn ghost" type="submit">Save name</button></form>
    <button class="danger-link" id="rm" type="button">Remove this property</button></div>`;

  const { id: _, ...base } = p;
  $("#fpay").onsubmit = ev => {
    ev.preventDefault();
    const c = toCents($("#amt").value), day = parseInt($("#day").value, 10);
    if (!c || c <= 0) { toast("Type an amount, like 1500"); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); return; }
    const ptype = payType === "Other" ? $("#otype").value.trim() : payType;
    if (!ptype) { toast("Type what kind of payment it is"); $("#otype").focus(); return; }
    if (!doneBy) { toast("Tap who did it: " + PEOPLE.join(", ")); return; }
    const eid = uid();
    put(eid, { k: "pay", ym, prop: id, cents: c, day, ptype, by: doneBy, at: Date.now() });
    document.activeElement.blur(); render();
    toast(ptype + " " + money(c) + " saved", () => remove(eid));
  };
  const prefill = s.left ? (s.left / 100).toFixed(2) : "";
  main.querySelectorAll("[data-pt]").forEach(b => b.onclick = () => {
    payType = b.dataset.pt;
    main.querySelectorAll("[data-pt]").forEach(x => x.setAttribute("aria-pressed", x === b));
    $("#otherbox").hidden = payType !== "Other";
    if (payType !== "Rent" && $("#amt").value === prefill) $("#amt").value = "";
    if (payType === "Rent" && !$("#amt").value) $("#amt").value = prefill;
    if (payType === "Other") $("#otype").focus();
  });
  main.querySelectorAll("[data-by]").forEach(b => b.onclick = () => {
    doneBy = b.dataset.by; localStorage.setItem("atm-by", doneBy);
    main.querySelectorAll("[data-by]").forEach(x => x.setAttribute("aria-pressed", x === b));
  });
  main.querySelectorAll("[data-del]").forEach(b => b.onclick = () => {
    const eid = b.dataset.del, gone = db.items[eid];
    remove(eid); render();
    toast("Deleted " + money(gone.cents), () => put(eid, Object.assign({}, gone, { del: false })));
  });
  $("#frent").onsubmit = ev => {
    ev.preventDefault();
    const v = $("#rent").value.trim(), c = v === "" ? null : toCents(v);
    if (v !== "" && (c === null || c < 0)) { toast("Type a number, like 1500"); return; }
    put(id, Object.assign({}, base, { rent: c })); document.activeElement.blur(); render(); toast("Rent amount saved");
  };
  $("#fname").onsubmit = ev => {
    ev.preventDefault();
    const n = $("#name").value.trim(); if (!n) return;
    put(id, Object.assign({}, base, { name: n })); document.activeElement.blur(); render(); toast("Name saved");
  };
  $("#rm").onclick = () => {
    remove(id); location.hash = "#rent";
    toast(p.name + " removed", () => put(id, Object.assign({}, base, { del: false })));
  };
}

// ---------- reports: any date range, all ATM locations or one ----------
const iso = d => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const parseIso = v => { const [y, m, d] = v.split("-").map(Number); return new Date(y, m - 1, d); };
const nice = v => parseIso(v).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const niceDay = v => parseIso(v).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
const rep = { view: "summary", kind: "atm", preset: "month", from: "", to: "", loc: "all", by: "all", prop: "all", ptype: "all" };
function setPreset(p, base) {
  const d = base || new Date();
  rep.preset = p;
  if (p === "day") rep.from = rep.to = iso(d);
  if (p === "week") { const s = new Date(d); s.setDate(d.getDate() - d.getDay()); const e = new Date(s); e.setDate(s.getDate() + 6); rep.from = iso(s); rep.to = iso(e); }
  if (p === "month") { rep.from = iso(new Date(d.getFullYear(), d.getMonth(), 1)); rep.to = iso(new Date(d.getFullYear(), d.getMonth() + 1, 0)); }
}
setPreset("month");
function shiftRange(dir) {
  const f = parseIso(rep.from), t = parseIso(rep.to);
  if (rep.preset === "month") { setPreset("month", new Date(f.getFullYear(), f.getMonth() + dir, 1)); return; }
  const n = Math.round((t - f) / 864e5) + 1;
  f.setDate(f.getDate() + dir * n); t.setDate(t.getDate() + dir * n);
  rep.from = iso(f); rep.to = iso(t);
}
function reportData() {
  const L = locs().filter(l => rep.loc === "all" || l.id === rep.loc), names = new Map(L.map(l => [l.id, l.name]));
  const dateOf = (k, day) => k + "-" + pad(day);
  const entries = live("atm").filter(e => names.has(e.loc) && (rep.by === "all" || e.by === rep.by)).map(e => Object.assign({ date: dateOf(e.ym, e.day) }, e))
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
  const days = new Map(), per = new Map(L.map(l => [l.id, { add: 0, out: 0, comm: firsts.reduce((a, f) => a + (commOf(f.k, l.id) || 0), 0) }]));
  const comm = firsts.reduce((a, f) => a + f.comm, 0);
  let add = 0, out = 0;
  for (const e of entries) {
    const d = days.get(e.date) || { add: 0, out: 0, list: [] };
    if (e.type === "in") { d.add += e.cents; add += e.cents; per.get(e.loc).add += e.cents; }
    else { d.out += e.cents; out += e.cents; per.get(e.loc).out += e.cents; }
    d.list.push(e); days.set(e.date, d);
  }
  return { L, names, entries, firsts, days, per, add, out, comm };
}
function rentReportData() {
  const P = props().filter(p => rep.prop === "all" || p.id === rep.prop), names = new Map(P.map(p => [p.id, p.name]));
  const inRange = live("pay").filter(e => names.has(e.prop)).map(e => Object.assign({ date: e.ym + "-" + pad(e.day) }, e))
    .filter(e => e.date >= rep.from && e.date <= rep.to).sort((a, b) => a.date.localeCompare(b.date) || (a.at || 0) - (b.at || 0));
  const entries = inRange.filter(e => (rep.by === "all" || e.by === rep.by) && (rep.ptype === "all" || (rep.ptype === "Other" ? !PTYPES.includes(ptypeOf(e)) : ptypeOf(e) === rep.ptype)));
  // rent due only makes sense for whole months: count them when the dates run from a 1st to a month's last day
  const f = parseIso(rep.from), t = parseIso(rep.to), endOfT = new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate();
  const months = f.getDate() === 1 && t.getDate() === endOfT ? (t.getFullYear() - f.getFullYear()) * 12 + t.getMonth() - f.getMonth() + 1 : 0;
  const per = new Map(P.map(p => [p.id, { got: 0, rent: 0 }])), types = new Map();
  let got = 0;
  for (const e of entries) { got += e.cents; per.get(e.prop).got += e.cents; types.set(ptypeOf(e), (types.get(ptypeOf(e)) || 0) + e.cents); }
  for (const e of inRange) if (isRentPay(e)) per.get(e.prop).rent += e.cents;   // owed uses every rent payment
  const due = months ? P.reduce((a, p) => a + (p.rent || 0) * months, 0) : 0;
  return { P, names, entries, per, types, got, months, due };
}

function reportsPage() {
  const isRent = rep.kind === "rent";
  const when = rep.from === rep.to ? nice(rep.from) : nice(rep.from) + " – " + nice(rep.to);
  const printed = new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  const tableMode = !isRent && rep.view === "table";
  if (tableMode && rep.preset !== "month") setPreset("month", parseIso(rep.from));
  const controls = `<div class="noprint">
      <div class="kind" role="group" aria-label="Report type">
        <button type="button" data-k="atm" class="atm" aria-pressed="${!isRent}">ATM report</button>
        <button type="button" data-k="rent" class="rent" aria-pressed="${isRent}">Payments report</button>
      </div>
      ${!isRent ? `<div class="view" role="group" aria-label="Report layout">
        <button type="button" data-v="summary" aria-pressed="${rep.view !== "table"}">Summary</button>
        <button type="button" data-v="table" aria-pressed="${rep.view === "table"}">Monthly table</button>
      </div>` : ""}
      ${tableMode ? `<div class="mpick"><button type="button" id="rprev" aria-label="Previous month">‹</button><span>${monthName(rep.from.slice(0, 7))}</span><button type="button" id="rnext" aria-label="Next month">›</button></div>` : `<div class="presets" role="group" aria-label="Report period">
        ${[["day", "Day"], ["week", "Week"], ["month", "Month"], ["custom", "Pick dates"]].map(([k, t]) => `<button type="button" data-p="${k}" aria-pressed="${rep.preset === k}">${t}</button>`).join("")}
      </div>
      <div class="range">
        <button type="button" id="rprev" aria-label="Earlier">‹</button>
        <div><label for="rf1">From</label><input type="date" id="rf1" value="${rep.from}"></div>
        <div><label for="rf2">To</label><input type="date" id="rf2" value="${rep.to}"></div>
        <button type="button" id="rnext" aria-label="Later">›</button>
      </div>`}
      ${isRent ? `<label for="rprop">Property</label>
      <select id="rprop"><option value="all">All properties together</option>${props().map(p => `<option value="${esc(p.id)}"${p.id === rep.prop ? " selected" : ""}>${esc(p.name)}</option>`).join("")}</select>
      <label for="rpt">Payment type</label>
      <select id="rpt"><option value="all">All payment types</option>${[...PTYPES, "Other"].map(t => `<option${rep.ptype === t ? " selected" : ""}>${t}</option>`).join("")}</select>
      <label for="rby">Done by</label>
      <select id="rby"><option value="all">Everyone</option>${PEOPLE.map(n => `<option${rep.by === n ? " selected" : ""}>${n}</option>`).join("")}</select>`
      : `<label for="rloc">Location</label>
      <select id="rloc"><option value="all">All locations together</option>${locs().map(l => `<option value="${esc(l.id)}"${l.id === rep.loc ? " selected" : ""}>${esc(l.name)}</option>`).join("")}</select>
      <label for="rby">Done by</label>
      <select id="rby"><option value="all">Everyone</option>${PEOPLE.map(n => `<option${rep.by === n ? " selected" : ""}>${n}</option>`).join("")}</select>`}
      <div class="acts2">
        <button class="btn" id="rprint" type="button">Print / Save PDF</button>
        <button class="btn ghost" id="rcsv" type="button">Spreadsheet</button>
      </div>
    </div>`;
  let body, makeCsv, file;

  if (tableMode) {
    // Her paper layout: locations across, days 1–31 down, beginning balance on top, commission (check # and amount) at the bottom
    const k = rep.from.slice(0, 7), n = daysIn(k), mon = monthName(k);
    const L = locs().filter(l => rep.loc === "all" || l.id === rep.loc);
    const cell = new Map();
    for (const e of live("atm")) {
      if (e.ym !== k || (rep.by !== "all" && e.by !== rep.by)) continue;
      const c = cell.get(e.loc + "|" + e.day) || { add: 0, out: 0 };
      e.type === "in" ? (c.add += e.cents) : (c.out += e.cents);
      cell.set(e.loc + "|" + e.day, c);
    }
    const tot = id => { let add = 0, out = 0; for (let d = 1; d <= n; d++) { const c = cell.get(id + "|" + d); if (c) { add += c.add; out += c.out; } } return { add, out }; };
    const amt = c => { const v = c / 100; return v.toLocaleString("en-US", { minimumFractionDigits: v % 1 ? 2 : 0, maximumFractionDigits: 2 }); };
    const cellHtml = c => !c ? "" : (c.add ? `<span class="in">${amt(c.add)}</span>` : "") + (c.out ? `<span class="out">wd ${amt(c.out)}</span>` : "");
    const comm = l => { const v = commOf(k, l.id), chk = commChk(k, l.id); return v === null ? "" : (chk ? `<span class="chk">#${esc(chk)}</span>` : "") + amt(v); };
    const T = L.map(l => tot(l.id));
    body = `<div class="ptitle"><span class="tag atm">ATM monthly table</span><h2>Month: ${esc(mon)}</h2>${rep.by === "all" ? "" : `<p class="rtitle">Done by ${esc(rep.by)}</p>`}<p class="note printonly">Printed ${esc(printed)}</p></div>
    <p class="note noprint">Scroll sideways to see every location. Cash added is in green, withdrawal from bank ("wd") in red.</p>
    <div class="xwrap"><table class="xt">
      <thead><tr><th>Locations</th>${L.map(l => `<th>${esc(l.name)}</th>`).join("")}</tr></thead>
      <tbody>
        <tr class="bb"><th>Beginning balance</th>${L.map(l => { const v = startOf(k, l.id); return `<td>${v === null ? "" : amt(v)}</td>`; }).join("")}</tr>
        <tr class="sec"><th>Cash added / wd</th>${L.map(() => "<td></td>").join("")}</tr>
        ${Array.from({ length: n }, (_, i) => i + 1).map(d => `<tr><th class="day">${d}</th>${L.map(l => `<td>${cellHtml(cell.get(l.id + "|" + d))}</td>`).join("")}</tr>`).join("")}
        <tr class="tot"><th>Total added</th>${T.map(t => `<td class="in">${t.add ? amt(t.add) : ""}</td>`).join("")}</tr>
        <tr class="tot"><th>Total wd</th>${T.map(t => `<td class="out">${t.out ? amt(t.out) : ""}</td>`).join("")}</tr>
        <tr class="comm"><th>Commission paid<br><small>Chk # &amp; amt</small></th>${L.map(l => `<td>${comm(l)}</td>`).join("")}</tr>
      </tbody></table></div>`;
    file = `atm-table-${k}.csv`;
    makeCsv = () => {
      const rows = [["Month: " + mon], ["Locations", ...L.map(l => l.name)], ["Beginning balance", ...L.map(l => { const v = startOf(k, l.id); return v === null ? "" : plain(v); })], ["Cash added / wd"]];
      for (let d = 1; d <= n; d++) rows.push([String(d), ...L.map(l => { const c = cell.get(l.id + "|" + d); return !c ? "" : [c.add ? plain(c.add) : "", c.out ? "wd " + plain(c.out) : ""].filter(Boolean).join(" / "); })]);
      rows.push(["Total added", ...T.map(t => plain(t.add))], ["Total wd", ...T.map(t => plain(t.out))]);
      rows.push(["Commission check #", ...L.map(l => commChk(k, l.id))], ["Commission amount", ...L.map(l => { const v = commOf(k, l.id); return v === null ? "" : plain(v); })]);
      return csv(rows);
    };
  } else if (!isRent) {
    const R = reportData(), one = rep.loc !== "all";
    const who = (one ? (R.L[0] || {}).name || "" : "All ATM locations") + (rep.by === "all" ? "" : " · done by " + rep.by);
    const firstsHtml = R.firsts.map(f => `<div class="wide"><div class="k">Balance on ${MONTHS[f.k.slice(5) - 1]} 1st${one ? "" : ` (${f.have} of ${R.L.length} entered)`}</div><div class="v">${money(f.total)}</div></div>`).join("");
    body = `<div class="ptitle"><span class="tag atm">ATM report</span><h2>${esc(who)}</h2><p class="rtitle">${esc(when)}</p><p class="note printonly">Printed ${esc(printed)}</p></div>
    <div class="board">
      ${firstsHtml}
      <div><div class="k">Cash added</div><div class="v y">${money(R.add)}</div></div>
      <div><div class="k">Withdrawal from bank</div><div class="v">${money(R.out)}</div></div>
      ${R.firsts.length ? `<div class="wide"><div class="k">Store commission (${R.firsts.map(f => MONTHS[f.k.slice(5) - 1]).join(", ")})</div><div class="v">${money(R.comm)}</div></div>` : ""}
    </div>
    <h3>Day by day</h3>
    ${R.days.size ? `<table class="t"><thead><tr><th>Day</th><th>Cash added</th><th>Withdrawal from bank</th></tr></thead><tbody>
      ${[...R.days.entries()].map(([d, x]) => `<tr><td>${niceDay(d)}<br><span class="note">${x.list.map(e => (one ? "" : esc(R.names.get(e.loc))) + (one ? esc(e.by || "") : byTxt(e))).filter((v, i, a) => v && a.indexOf(v) === i).join(", ")}</span></td><td class="in">${x.add ? money(x.add) : ""}</td><td class="out">${x.out ? money(x.out) : ""}</td></tr>`).join("")}
      </tbody><tfoot><tr><td>Total</td><td>${money(R.add)}</td><td>${money(R.out)}</td></tr></tfoot></table>`
      : `<p class="note">Nothing was added or withdrawn in these dates.</p>`}
    ${one ? "" : `<h3>By location</h3>
    <table class="t"><thead><tr><th>Location</th><th>Cash added</th><th>Withdrawal from bank</th>${R.firsts.length ? "<th>Commission</th>" : ""}</tr></thead><tbody>
      ${R.L.map(l => { const x = R.per.get(l.id); return `<tr><td>${esc(l.name)}</td><td>${x.add ? money(x.add) : "—"}</td><td>${x.out ? money(x.out) : "—"}</td>${R.firsts.length ? `<td>${x.comm ? money(x.comm) : "—"}</td>` : ""}</tr>`; }).join("")}
    </tbody><tfoot><tr><td>Total</td><td>${money(R.add)}</td><td>${money(R.out)}</td>${R.firsts.length ? `<td>${money(R.comm)}</td>` : ""}</tr></tfoot></table>`}`;
    file = `atm-report-${rep.from}_to_${rep.to}.csv`;
    makeCsv = () => {
      const rows = [["ATM report", who, when], []];
      for (const f of R.firsts) rows.push(["Balance on " + MONTHS[f.k.slice(5) - 1] + " 1st", "", plain(f.total)]);
      rows.push(["Cash added", "", plain(R.add)], ["Withdrawal from bank", "", plain(R.out)]);
      if (R.firsts.length) rows.push(["Store commission", "", plain(R.comm)]);
      rows.push([], ["Date", "Location", "Type", "Amount", "Done by"]);
      for (const e of R.entries) rows.push([mdy(e.ym, e.day), R.names.get(e.loc), e.type === "in" ? "Cash added" : "Withdrawal from bank", plain(e.cents), e.by || ""]);
      if (!one) { rows.push([], ["Location", "Cash added", "Withdrawal from bank", "Store commission"]); for (const l of R.L) { const x = R.per.get(l.id); rows.push([l.name, plain(x.add), plain(x.out), plain(x.comm)]); } }
      return csv(rows);
    };
  } else {
    const R = rentReportData(), one = rep.prop !== "all";
    const who = (one ? (R.P[0] || {}).name || "" : "All properties") + (rep.ptype === "all" ? "" : " · " + rep.ptype) + (rep.by === "all" ? "" : " · done by " + rep.by);
    const showDue = R.months && (rep.ptype === "all" || rep.ptype === "Rent");
    const owedOf = p => Math.max(0, (p.rent || 0) * R.months - R.per.get(p.id).rent);
    const owed = R.P.reduce((a, p) => a + owedOf(p), 0);
    const tags = e => `<span class="ptag">${esc(ptypeOf(e))}</span>${e.by ? ` <span class="by p-${esc(e.by.toLowerCase())}">${esc(e.by)}</span>` : ""}`;
    body = `<div class="ptitle"><span class="tag rent">Payments report</span><h2>${esc(who)}</h2><p class="rtitle">${esc(when)}</p><p class="note printonly">Printed ${esc(printed)}</p></div>
    <div class="board rent">
      <div class="wide"><div class="k">Total received${rep.ptype === "all" ? ", all payment types" : ""}</div><div class="v y">${money(R.got)}</div></div>
      ${showDue ? `<div><div class="k">Rent due</div><div class="v">${money(R.due)}</div></div><div><div class="k">Rent still owed</div><div class="v">${money(owed)}</div></div>` : ""}
    </div>
    ${R.months || !(rep.ptype === "all" || rep.ptype === "Rent") ? "" : `<p class="note">Rent due and still owed show when the dates cover whole months (tap Month).</p>`}
    ${rep.ptype === "all" && R.types.size ? `<h3>By payment type</h3>
    <table class="t"><thead><tr><th>Type</th><th>Received</th></tr></thead><tbody>
      ${[...R.types.entries()].map(([t, c]) => `<tr><td>${esc(t)}</td><td>${money(c)}</td></tr>`).join("")}
    </tbody><tfoot><tr><td>Total</td><td>${money(R.got)}</td></tr></tfoot></table>` : ""}
    <h3>Payments, day by day</h3>
    ${R.entries.length ? `<table class="t"><thead><tr><th>Day</th><th class="l">${one ? "Type" : "Property"}</th><th>Amount</th></tr></thead><tbody>
      ${R.entries.map(e => `<tr><td>${niceDay(e.date)}</td><td class="l">${one ? "" : esc(R.names.get(e.prop)) + "<br>"}${tags(e)}</td><td class="in">${money(e.cents)}</td></tr>`).join("")}
      </tbody><tfoot><tr><td>Total</td><td></td><td>${money(R.got)}</td></tr></tfoot></table>`
      : `<p class="note">No payments in these dates.</p>`}
    ${one ? "" : `<h3>By property</h3>
    <table class="t"><thead><tr><th>Property</th>${showDue ? "<th>Rent due</th>" : ""}<th>Received</th>${showDue ? "<th>Rent owed</th>" : ""}</tr></thead><tbody>
      ${R.P.map(p => `<tr><td>${esc(p.name)}</td>${showDue ? `<td>${p.rent ? money(p.rent * R.months) : "—"}</td>` : ""}<td>${R.per.get(p.id).got ? money(R.per.get(p.id).got) : "—"}</td>${showDue ? `<td class="${owedOf(p) ? "out" : ""}">${p.rent ? (owedOf(p) ? money(owedOf(p)) : "Paid") : "—"}</td>` : ""}</tr>`).join("")}
    </tbody><tfoot><tr><td>Total</td>${showDue ? `<td>${money(R.due)}</td>` : ""}<td>${money(R.got)}</td>${showDue ? `<td>${money(owed)}</td>` : ""}</tr></tfoot></table>`}`;
    file = `payments-report-${rep.from}_to_${rep.to}.csv`;
    makeCsv = () => {
      const rows = [["Payments report", who, when], [], ["Total received", "", plain(R.got)]];
      if (showDue) rows.push(["Rent due", "", plain(R.due)], ["Rent still owed", "", plain(owed)]);
      if (rep.ptype === "all") { rows.push([], ["Payment type", "Received"]); for (const [t, c] of R.types) rows.push([t, plain(c)]); }
      rows.push([], ["Date", "Property", "Payment type", "Amount", "Done by"]);
      for (const e of R.entries) rows.push([mdy(e.ym, e.day), R.names.get(e.prop), ptypeOf(e), plain(e.cents), e.by || ""]);
      rows.push([], ["Property", "Received", "Rent due", "Rent still owed"]);
      for (const p of R.P) rows.push([p.name, plain(R.per.get(p.id).got), showDue && p.rent ? plain(p.rent * R.months) : "", showDue && p.rent ? plain(owedOf(p)) : ""]);
      return csv(rows);
    };
  }

  main.innerHTML = `<div class="${isRent ? "rentpage " : ""}report"><h2 class="noprint">Reports</h2>${controls}${body}</div>`;
  main.querySelectorAll("[data-k]").forEach(b => b.onclick = () => { rep.kind = b.dataset.k; render(); });
  main.querySelectorAll("[data-v]").forEach(b => b.onclick = () => { rep.view = b.dataset.v; render(); });
  document.body.classList.toggle("wide-print", tableMode);
  main.querySelectorAll("[data-p]").forEach(b => b.onclick = () => {
    if (b.dataset.p === "custom") { rep.preset = "custom"; render(); $("#rf1").focus(); return; }
    setPreset(b.dataset.p); render();
  });
  const dates = () => {
    let f = $("#rf1").value, t = $("#rf2").value;
    if (!f || !t) return;
    if (f > t) [f, t] = [t, f];
    rep.from = f; rep.to = t; rep.preset = f === t ? "day" : "custom"; render();
  };
  if ($("#rf1")) { $("#rf1").onchange = dates; $("#rf2").onchange = dates; }
  $("#rprev").onclick = () => { shiftRange(-1); render(); };
  $("#rnext").onclick = () => { shiftRange(1); render(); };
  if ($("#rloc")) $("#rloc").onchange = ev => { rep.loc = ev.target.value; render(); };
  if ($("#rby")) $("#rby").onchange = ev => { rep.by = ev.target.value; render(); };
  if ($("#rpt")) $("#rpt").onchange = ev => { rep.ptype = ev.target.value; render(); };
  if ($("#rprop")) $("#rprop").onchange = ev => { rep.prop = ev.target.value; render(); };
  $("#rprint").onclick = () => window.print();
  $("#rcsv").onclick = () => giveFile(file, makeCsv(), "text/csv");
}

// ---------- spreadsheets and backup ----------
function csvCell(v) { v = String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function csv(rows) { return rows.map(r => r.map(csvCell).join(",")).join("\r\n"); }
const plain = c => (c / 100).toFixed(2);
const mdy = (k, d) => { const [y, m] = k.split("-"); return `${m}/${pad(d)}/${y}`; };

function monthCsv(k) {
  const rows = [["Location", "Balance on 1st", "Cash added", "Withdrawal from bank", "Store commission"]], T = [0, 0, 0, 0];
  for (const l of locs()) {
    const s = sums(k, l.id);
    rows.push([l.name, s.start === null ? "" : plain(s.start), plain(s.add), plain(s.out), s.comm === null ? "" : plain(s.comm)]);
    T[0] += s.start || 0; T[1] += s.add; T[2] += s.out; T[3] += s.comm || 0;
  }
  rows.push(["ALL LOCATIONS", ...T.map(plain)], [], ["Date", "Location", "Type", "Amount", "Done by"]);
  for (const l of locs()) for (const e of atmEntries(k, l.id)) rows.push([mdy(k, e.day), l.name, e.type === "in" ? "Cash added" : "Withdrawal from bank", plain(e.cents), e.by || ""]);
  return csv(rows);
}
function rentCsv(k) {
  const rows = [["Property", "Monthly rent", "Rent received", "Rent still owed", "Status", "Other payments"]];
  for (const p of props()) { const s = rentSums(k, p); rows.push([p.name, s.due ? plain(s.due) : "", plain(s.got), plain(s.left), stLabel(s), plain(s.other)]); }
  rows.push([], ["Date", "Property", "Payment type", "Amount", "Done by"]);
  for (const p of props()) for (const e of payments(k, p.id)) rows.push([mdy(k, e.day), p.name, ptypeOf(e), plain(e.cents), e.by || ""]);
  return csv(rows);
}
function allCsv() {
  const rows = [["Month", "Date", "Name", "Type", "Amount", "Done by"]];
  const L = new Map(locs().map(l => [l.id, l.name])), P = new Map(props().map(p => [p.id, p.name]));
  const all = [];
  for (const it of live("start")) if (L.has(it.loc) && it.cents !== null) all.push([it.ym, 1, 0, L.get(it.loc), "ATM balance on 1st", it.cents]);
  for (const it of live("comm")) if (L.has(it.loc) && it.cents !== null) all.push([it.ym, 1, 1, L.get(it.loc), "ATM store commission", it.cents]);
  for (const e of live("atm")) if (L.has(e.loc)) all.push([e.ym, e.day, e.at || 0, L.get(e.loc), e.type === "in" ? "ATM cash added" : "ATM withdrawal from bank", e.cents, e.by || ""]);
  for (const e of live("pay")) if (P.has(e.prop)) all.push([e.ym, e.day, e.at || 0, P.get(e.prop), "Payment: " + ptypeOf(e), e.cents, e.by || ""]);
  all.sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1] || a[2] - b[2]);
  for (const [k, d, , n, t, c, by] of all) rows.push([monthName(k), mdy(k, d), n, t, plain(c), by || ""]);
  return csv(rows);
}
// Share sheet on phones (save to Files, email it to yourself); plain download elsewhere.
async function giveFile(name, text, type) {
  const blob = new Blob([text], { type });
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
const stamp = () => { const d = new Date(); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); };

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

function backupPage() {
  const last = db.lastBackup ? new Date(db.lastBackup).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "never";
  main.innerHTML = `<h2>Sync &amp; backup</h2>
    ${syncSection()}
    <h3>Backup file</h3>
    <p class="note">${Sync.on && Sync.user ? "Your numbers are also kept online, but a backup file now and then is extra safety." : "Save a backup file every week or so and keep it somewhere safe, like emailing it to yourself."} Last backup: <b>${esc(last)}</b></p>
    <button class="btn" id="bk" type="button">Save backup file</button>

    <h3>Spreadsheets (open in Excel or Google Sheets)</h3>
    <button class="btn navy" id="cm" type="button">ATMs: ${monthName(ym)}</button>
    <button class="btn navy green" id="cr" type="button">Rent &amp; payments: ${monthName(ym)}</button>
    <button class="btn ghost" id="ca" type="button">Everything, every month</button>

    <h3>Restore from a backup</h3>
    <p class="note">Replaces everything with what is in the backup file${Sync.user ? ", on both phones" : ""}.</p>
    <label class="btn ghost" for="rf">Choose backup file…</label>
    <input id="rf" type="file" accept=".json,application/json" hidden>
    <p class="note">Tip: always open the tracker from its home screen icon. It works with no signal.</p>
    <p class="note">App version ${APP_VERSION}</p>`;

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
    if (await giveFile(`tracker-backup-${stamp()}.json`, JSON.stringify({ app: "atm-rent-tracker", v: 2, items: db.items }), "application/json")) {
      db.lastBackup = new Date().toISOString(); save(); render(); toast("Backup saved");
    }
  };
  $("#cm").onclick = () => giveFile(`atm-${ym}.csv`, monthCsv(ym), "text/csv");
  $("#cr").onclick = () => giveFile(`rent-${ym}.csv`, rentCsv(ym), "text/csv");
  $("#ca").onclick = () => giveFile(`tracker-all-${stamp()}.csv`, allCsv(), "text/csv");
  $("#rf").onchange = async ev => {
    const file = ev.target.files[0]; if (!file) return;
    try {
      const d = JSON.parse(await file.text());
      const items = d && d.items ? d.items : d && d.locations ? fromV1(d) : null;
      if (!items) throw 0;
      if (!confirm(`Replace everything with the backup "${file.name}"?`)) return;
      defaults(items);
      for (const id of Object.keys(db.items)) if (!items[id] && !db.items[id].del) remove(id);
      for (const [id, it] of Object.entries(items)) put(id, Object.assign({}, it));
      render(); toast("Backup restored");
    } catch (e) { toast("That file isn't a tracker backup"); }
  };
}

// ---------- router ----------
function render() {
  $("#mlabel").textContent = monthName(ym);
  let h = location.hash.slice(1) || "atm";
  if (h === "home") h = "atm";
  if (h.startsWith("loc/")) h = "atm/" + h.slice(4);
  const tab = h.split("/")[0] === "rent" ? "rent" : h === "backup" ? "backup" : h === "reports" ? "reports" : "atm";
  document.body.classList.toggle("no-month", tab === "reports");
  document.querySelectorAll(".tabs a").forEach(a => a.dataset.t === tab ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
  if (h.startsWith("atm/")) locPage(h.slice(4));
  else if (h.startsWith("rent/")) propPage(h.slice(5));
  else if (tab === "rent") rentHome();
  else if (tab === "backup") backupPage();
  else if (tab === "reports") reportsPage();
  else atmHome();
}
let lastHash = location.hash;
window.addEventListener("hashchange", () => { render(); if (location.hash !== lastHash) { scrollTo(0, 0); lastHash = location.hash; } });
render();

// Updates: check for a new version whenever the app is opened or brought back, and reload once it's installed.
if ("serviceWorker" in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
  }).catch(() => {});
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloaded) return;
    reloaded = true;
    const go = () => location.reload();
    if (typing()) document.addEventListener("focusout", go, { once: true }); else go();
  });
}
