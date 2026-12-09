// ATM Cash Tracker. Everything is saved on this device only (localStorage); nothing is sent anywhere.
// Money is kept in whole cents so totals never drift.
"use strict";
const KEY = "atm-tracker-v1";
const $ = s => document.querySelector(s);
const main = $("#main");
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = c => (c < 0 ? "-$" : "$") + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const toCents = v => { const n = parseFloat(String(v).replace(/[$,\s]/g, "")); return isFinite(n) ? Math.round(n * 100) : null; };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const pad = n => String(n).padStart(2, "0");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// ---------- data ----------
function fresh() {
  return { v: 1, locations: Array.from({ length: 21 }, (_, i) => ({ id: "L" + (i + 1), name: "Location " + (i + 1) })), months: {}, lastBackup: null, rent: freshRent() };
}
function freshRent() {
  return { props: Array.from({ length: 3 }, (_, i) => ({ id: "P" + (i + 1), name: "Property " + (i + 1), rent: null })), months: {} };
}
let db;
try { db = JSON.parse(localStorage.getItem(KEY)) || fresh(); } catch (e) { db = fresh(); }
if (!db.rent) db.rent = freshRent();
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); }
  catch (e) { toast("Could not save! Phone storage may be full. Save a backup now."); }
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

const now = new Date();
let ym = now.getFullYear() + "-" + pad(now.getMonth() + 1);
const monthName = k => { const [y, m] = k.split("-"); return MONTHS[m - 1] + " " + y; };
const daysIn = k => { const [y, m] = k.split("-").map(Number); return new Date(y, m, 0).getDate(); };
function rec(k, id, create) {
  const m = db.months[k] || (create ? (db.months[k] = {}) : null);
  if (!m) return { start: null, entries: [] };
  return m[id] || (create ? (m[id] = { start: null, entries: [] }) : { start: null, entries: [] });
}
function sums(k, id) {
  const r = rec(k, id);
  let add = 0, out = 0;
  for (const e of r.entries) e.type === "in" ? (add += e.cents) : (out += e.cents);
  return { start: r.start, add, out, end: (r.start || 0) + add - out };
}
const locName = id => (db.locations.find(l => l.id === id) || {}).name || id;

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
$("#toast-undo").onclick = () => { if (undoFn) { undoFn(); undoFn = null; save(); render(); } $("#toast").classList.remove("on"); };

// ---------- month switcher ----------
function shiftMonth(d) {
  let [y, m] = ym.split("-").map(Number);
  m += d; if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; }
  ym = y + "-" + pad(m);
  render();
}
$("#prev").onclick = () => shiftMonth(-1);
$("#next").onclick = () => shiftMonth(1);

// ---------- screens ----------
function backupNag() {
  const hasData = Object.keys(db.months).length > 0 || Object.keys(db.rent.months).length > 0;
  if (!hasData) return "";
  const days = db.lastBackup ? Math.floor((Date.now() - new Date(db.lastBackup)) / 864e5) : null;
  if (days !== null && days < 7) return "";
  return `<p class="warn">${days === null ? "You haven't saved a backup yet." : `Last backup was ${days} days ago.`} <a href="#backup">Save one now</a> so nothing is lost if the phone breaks.</p>`;
}

function atmHome() {
  let T = { start: 0, add: 0, out: 0, end: 0 }, missing = 0;
  const items = db.locations.map(l => {
    const s = sums(ym, l.id);
    if (s.start === null) missing++;
    T.start += s.start || 0; T.add += s.add; T.out += s.out; T.end += s.end;
    return `<li><a class="loc" href="#atm/${esc(l.id)}">
      <span class="n"><span>${esc(l.name)}</span><span class="bal">${s.start === null && !s.add && !s.out ? "" : money(s.end)}</span></span>
      <span class="s">${s.start === null ? `<span class="miss">1st balance not entered</span>` : `<span>1st: ${money(s.start)}</span>`}
      <span class="in">Added ${money(s.add)}</span><span class="out">Withdrawn ${money(s.out)}</span></span></a></li>`;
  }).join("");
  main.innerHTML = `${backupNag()}<span class="tag atm">ATM machines</span>
    <div class="board" aria-label="All locations, ${monthName(ym)}">
      <div><div class="k">Balance on the 1st</div><div class="v">${money(T.start)}</div></div>
      <div><div class="k">Balance now</div><div class="v y">${money(T.end)}</div></div>
      <div><div class="k">Cash added</div><div class="v">${money(T.add)}</div></div>
      <div><div class="k">Withdrawn</div><div class="v">${money(T.out)}</div></div>
    </div>
    <p class="note">All ${db.locations.length} locations. ${missing ? `${missing} still need the 1st-of-month balance.` : "Every 1st-of-month balance is in."} Tap a location to add money in or out.</p>
    <ul class="locs">${items}</ul>
    <button class="btn ghost" id="addloc" type="button">+ Add another location</button>`;
  $("#addloc").onclick = () => {
    const id = "L" + uid();
    db.locations.push({ id, name: "Location " + (db.locations.length + 1) });
    save(); location.hash = "#atm/" + id;
  };
}

let entryType = "in";
function locPage(id) {
  const l = db.locations.find(x => x.id === id);
  if (!l) { location.hash = "#atm"; return; }
  const r = rec(ym, id), s = sums(ym, id);
  const today = now.getFullYear() + "-" + pad(now.getMonth() + 1) === ym ? now.getDate() : 1;
  const list = [...r.entries].sort((a, b) => a.day - b.day || a.at - b.at).map(e =>
    `<li><span class="d">${MONTHS[ym.slice(5) - 1].slice(0, 3)} ${e.day}</span>
      <span class="a ${e.type}">${e.type === "in" ? "+" : "−"}${money(e.cents)}</span>
      <button type="button" data-del="${esc(e.id)}" aria-label="Delete ${money(e.cents)} on day ${e.day}">Delete</button></li>`).join("");
  main.innerHTML = `<a class="back" href="#atm">‹ All ATM locations</a>
    <span class="tag atm">ATM</span><h2>${esc(l.name)}</h2>
    <div class="board">
      <div><div class="k">Balance on the 1st</div><div class="v">${s.start === null ? "—" : money(s.start)}</div></div>
      <div><div class="k">Balance now</div><div class="v y">${money(s.end)}</div></div>
      <div><div class="k">Cash added</div><div class="v">${money(s.add)}</div></div>
      <div><div class="k">Withdrawn</div><div class="v">${money(s.out)}</div></div>
    </div>

    <h3>Balance on ${MONTHS[ym.slice(5) - 1]} 1st</h3>
    <form id="fstart"><div class="money"><input id="start" inputmode="decimal" autocomplete="off" placeholder="0.00" aria-label="Balance on the 1st" value="${s.start === null ? "" : (s.start / 100).toFixed(2)}"></div>
    <button class="btn navy" type="submit">Save 1st-of-month balance</button></form>

    <h3>Add money in or out</h3>
    <form id="fentry">
      <div class="seg" role="group" aria-label="Type">
        <button type="button" class="i" data-type="in" aria-pressed="${entryType === "in"}">Cash added</button>
        <button type="button" class="o" data-type="out" aria-pressed="${entryType === "out"}">Withdrawal</button>
      </div>
      <div class="two">
        <div><label for="amt">Amount</label><div class="money"><input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" required></div></div>
        <div><label for="day">Day of month</label><input id="day" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${today}" required></div>
      </div>
      <button class="btn" type="submit">Save</button>
    </form>

    <h3>This month's entries</h3>
    ${list ? `<ul class="entries">${list}</ul>` : `<p class="note">Nothing added yet for ${monthName(ym)}.</p>`}

    <h3>Location name</h3>
    <form id="fname"><input id="name" value="${esc(l.name)}" aria-label="Location name" autocomplete="off">
    <button class="btn ghost" type="submit">Save name</button></form>`;

  $("#fstart").onsubmit = ev => {
    ev.preventDefault();
    const v = $("#start").value.trim(), c = v === "" ? null : toCents(v);
    if (v !== "" && (c === null || c < 0)) { toast("Type a number, like 5000"); return; }
    rec(ym, id, true).start = c; save(); render(); toast(c === null ? "1st balance cleared" : "1st balance saved: " + money(c));
  };
  main.querySelectorAll("[data-type]").forEach(b => b.onclick = () => {
    entryType = b.dataset.type;
    main.querySelectorAll("[data-type]").forEach(x => x.setAttribute("aria-pressed", x === b));
  });
  $("#fentry").onsubmit = ev => {
    ev.preventDefault();
    const c = toCents($("#amt").value), day = parseInt($("#day").value, 10);
    if (!c || c <= 0) { toast("Type an amount, like 2000"); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); return; }
    const e = { id: uid(), type: entryType, cents: c, day, at: Date.now() };
    const R = rec(ym, id, true); R.entries.push(e); save(); render();
    toast((e.type === "in" ? "Added " : "Withdrawal ") + money(c) + " saved", () => { R.entries = R.entries.filter(x => x.id !== e.id); });
  };
  main.querySelectorAll("[data-del]").forEach(b => b.onclick = () => {
    const R = rec(ym, id, true), i = R.entries.findIndex(x => x.id === b.dataset.del);
    if (i < 0) return;
    const [gone] = R.entries.splice(i, 1); save(); render();
    toast("Deleted " + money(gone.cents), () => { R.entries.push(gone); });
  });
  $("#fname").onsubmit = ev => {
    ev.preventDefault();
    const n = $("#name").value.trim();
    if (!n) return;
    l.name = n; save(); render(); toast("Name saved");
  };
}

// ---------- rent ----------
const pays = (k, id) => ((db.rent.months[k] || {})[id] || []);
function rentSums(k, p) {
  const got = pays(k, p.id).reduce((a, e) => a + e.cents, 0);
  const due = p.rent;
  const status = due ? (got >= due ? "paid" : got > 0 ? "part" : "none") : (got > 0 ? "paid" : "none");
  return { got, due, status, left: due ? Math.max(0, due - got) : 0 };
}
const stLabel = s => s.status === "paid" ? "Paid" : s.status === "part" ? "Owes " + money(s.left) : "Not paid";

function rentHome() {
  let due = 0, got = 0, paid = 0;
  const items = db.rent.props.map(p => {
    const s = rentSums(ym, p);
    due += s.due || 0; got += s.got; if (s.status === "paid") paid++;
    return `<li><a class="loc" href="#rent/${esc(p.id)}">
      <span class="n"><span>${esc(p.name)}</span><span class="st ${s.status}">${stLabel(s)}</span></span>
      <span class="s"><span>Rent ${s.due ? money(s.due) : "not set"}</span><span class="in">Received ${money(s.got)}</span></span></a></li>`;
  }).join("");
  main.innerHTML = `<div class="rentpage">${backupNag()}<span class="tag rent">Rent</span>
    <div class="board rent" aria-label="All properties, ${monthName(ym)}">
      <div><div class="k">Rent due this month</div><div class="v">${money(due)}</div></div>
      <div><div class="k">Received</div><div class="v y">${money(got)}</div></div>
      <div><div class="k">Still owed</div><div class="v">${money(Math.max(0, due - got))}</div></div>
      <div><div class="k">Paid in full</div><div class="v">${paid} of ${db.rent.props.length}</div></div>
    </div>
    <p class="note">Tap a property to record a rent payment, set its monthly rent, or rename it.</p>
    <ul class="locs">${items}</ul>
    <button class="btn ghost" id="addprop" type="button">+ Add a property</button></div>`;
  $("#addprop").onclick = () => {
    const id = "P" + uid();
    db.rent.props.push({ id, name: "Property " + (db.rent.props.length + 1), rent: null });
    save(); location.hash = "#rent/" + id;
  };
}

function propPage(id) {
  const p = db.rent.props.find(x => x.id === id);
  if (!p) { location.hash = "#rent"; return; }
  const s = rentSums(ym, p);
  const today = now.getFullYear() + "-" + pad(now.getMonth() + 1) === ym ? now.getDate() : 1;
  const mon = MONTHS[ym.slice(5) - 1];
  const list = [...pays(ym, id)].sort((a, b) => a.day - b.day || a.at - b.at).map(e =>
    `<li><span class="d">${mon.slice(0, 3)} ${e.day}</span><span class="a in">+${money(e.cents)}</span>
      <button type="button" data-del="${esc(e.id)}" aria-label="Delete ${money(e.cents)} on day ${e.day}">Delete</button></li>`).join("");
  main.innerHTML = `<div class="rentpage"><a class="back" href="#rent">‹ All properties</a>
    <span class="tag rent">Rent</span><h2>${esc(p.name)}</h2>
    <div class="board rent">
      <div><div class="k">Monthly rent</div><div class="v">${s.due ? money(s.due) : "—"}</div></div>
      <div><div class="k">Received in ${mon}</div><div class="v y">${money(s.got)}</div></div>
      <div><div class="k">Status</div><div class="v">${stLabel(s)}</div></div>
    </div>

    <h3>Record a rent payment</h3>
    <form id="fpay">
      <div class="two">
        <div><label for="amt">Amount</label><div class="money"><input id="amt" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${s.left ? (s.left / 100).toFixed(2) : ""}" required></div></div>
        <div><label for="day">Day paid</label><input id="day" type="number" inputmode="numeric" min="1" max="${daysIn(ym)}" value="${today}" required></div>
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

  $("#fpay").onsubmit = ev => {
    ev.preventDefault();
    const c = toCents($("#amt").value), day = parseInt($("#day").value, 10);
    if (!c || c <= 0) { toast("Type an amount, like 1500"); return; }
    if (!(day >= 1 && day <= daysIn(ym))) { toast("Pick a day from 1 to " + daysIn(ym)); return; }
    const m = db.rent.months[ym] || (db.rent.months[ym] = {}), L = m[id] || (m[id] = []);
    const e = { id: uid(), cents: c, day, at: Date.now() };
    L.push(e); save(); render();
    toast("Payment of " + money(c) + " saved", () => { m[id] = m[id].filter(x => x.id !== e.id); });
  };
  main.querySelectorAll("[data-del]").forEach(b => b.onclick = () => {
    const L = db.rent.months[ym][id], i = L.findIndex(x => x.id === b.dataset.del);
    if (i < 0) return;
    const [gone] = L.splice(i, 1); save(); render();
    toast("Deleted " + money(gone.cents), () => { db.rent.months[ym][id].push(gone); });
  });
  $("#frent").onsubmit = ev => {
    ev.preventDefault();
    const v = $("#rent").value.trim(), c = v === "" ? null : toCents(v);
    if (v !== "" && (c === null || c < 0)) { toast("Type a number, like 1500"); return; }
    p.rent = c; save(); render(); toast("Rent amount saved");
  };
  $("#fname").onsubmit = ev => {
    ev.preventDefault();
    const n = $("#name").value.trim(); if (!n) return;
    p.name = n; save(); render(); toast("Name saved");
  };
  $("#rm").onclick = () => {
    const i = db.rent.props.indexOf(p);
    db.rent.props.splice(i, 1); save(); location.hash = "#rent";
    toast(p.name + " removed", () => { db.rent.props.splice(i, 0, p); });
  };
}

// ---------- backup ----------
function csvCell(v) { v = String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
function csv(rows) { return rows.map(r => r.map(csvCell).join(",")).join("\r\n"); }
const plain = c => (c / 100).toFixed(2);

function monthCsv(k) {
  const rows = [["Location", "Balance on 1st", "Cash added", "Withdrawn", "Balance now"]];
  let T = [0, 0, 0, 0];
  for (const l of db.locations) {
    const s = sums(k, l.id);
    rows.push([l.name, s.start === null ? "" : plain(s.start), plain(s.add), plain(s.out), plain(s.end)]);
    T[0] += s.start || 0; T[1] += s.add; T[2] += s.out; T[3] += s.end;
  }
  rows.push(["ALL LOCATIONS", ...T.map(plain)]);
  rows.push([]);
  rows.push(["Date", "Location", "Type", "Amount"]);
  const [y, m] = k.split("-");
  for (const l of db.locations) for (const e of [...rec(k, l.id).entries].sort((a, b) => a.day - b.day))
    rows.push([`${m}/${pad(e.day)}/${y}`, l.name, e.type === "in" ? "Cash added" : "Withdrawal", plain(e.cents)]);
  return csv(rows);
}
function rentCsv(k) {
  const rows = [["Property", "Monthly rent", "Received", "Still owed", "Status"]];
  for (const p of db.rent.props) { const s = rentSums(k, p); rows.push([p.name, s.due ? plain(s.due) : "", plain(s.got), plain(s.left), stLabel(s)]); }
  rows.push([]); rows.push(["Date", "Property", "Amount"]);
  const [y, m] = k.split("-");
  for (const p of db.rent.props) for (const e of [...pays(k, p.id)].sort((a, b) => a.day - b.day)) rows.push([`${m}/${pad(e.day)}/${y}`, p.name, plain(e.cents)]);
  return csv(rows);
}
function allCsv() {
  const rows = [["Month", "Date", "Location", "Type", "Amount"]];
  for (const k of Object.keys(db.months).sort()) {
    const [y, m] = k.split("-");
    for (const l of db.locations) {
      const r = rec(k, l.id);
      if (r.start !== null) rows.push([monthName(k), `${m}/01/${y}`, l.name, "ATM balance on 1st", plain(r.start)]);
      for (const e of [...r.entries].sort((a, b) => a.day - b.day))
        rows.push([monthName(k), `${m}/${pad(e.day)}/${y}`, l.name, e.type === "in" ? "ATM cash added" : "ATM withdrawal", plain(e.cents)]);
    }
  }
  for (const k of Object.keys(db.rent.months).sort()) {
    const [y, m] = k.split("-");
    for (const p of db.rent.props) for (const e of [...pays(k, p.id)].sort((a, b) => a.day - b.day))
      rows.push([monthName(k), `${m}/${pad(e.day)}/${y}`, p.name, "Rent payment", plain(e.cents)]);
  }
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

function backupPage() {
  const last = db.lastBackup ? new Date(db.lastBackup).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }) : "never";
  main.innerHTML = `<h2>Backup</h2>
    <p>Everything is saved on this phone only. Save a backup file every week or so and keep it somewhere safe, like email it to yourself or save it to Google Drive or iCloud.</p>
    <p class="note">Last backup: <b>${esc(last)}</b></p>
    <button class="btn" id="bk" type="button">Save backup file</button>
    <p class="note">This is the file you use to put everything back on a new phone.</p>

    <h3>Spreadsheets (open in Excel or Google Sheets)</h3>
    <button class="btn navy" id="cm" type="button">ATMs: ${monthName(ym)}</button>
    <button class="btn navy green" id="cr" type="button">Rent: ${monthName(ym)}</button>
    <button class="btn navy" id="ca" type="button">Every month, every entry</button>

    <h3>Restore from a backup</h3>
    <p class="note">Replaces what is on this phone with the backup file. Use this on a new phone.</p>
    <label class="btn ghost" for="rf">Choose backup file…</label>
    <input id="rf" type="file" accept=".json,application/json" hidden>

    <h3>Tips</h3>
    <p class="note">Always open the tracker from its home screen icon so it uses the same saved data. Works with no signal.</p>
    <p class="note">Each phone keeps its own copy. To move everything to another phone, save a backup here, send the file to that phone, and use "Choose backup file" there.</p>`;
  $("#bk").onclick = async () => {
    if (await giveFile(`atm-backup-${stamp()}.json`, JSON.stringify(db), "application/json")) {
      db.lastBackup = new Date().toISOString(); save(); render(); toast("Backup saved");
    }
  };
  $("#cm").onclick = () => giveFile(`atm-${ym}.csv`, monthCsv(ym), "text/csv");
  $("#cr").onclick = () => giveFile(`rent-${ym}.csv`, rentCsv(ym), "text/csv");
  $("#ca").onclick = () => giveFile(`atm-all-${stamp()}.csv`, allCsv(), "text/csv");
  $("#rf").onchange = async ev => {
    const f = ev.target.files[0]; if (!f) return;
    try {
      const d = JSON.parse(await f.text());
      if (!d || !Array.isArray(d.locations) || typeof d.months !== "object") throw 0;
      if (!confirm(`Replace everything on this phone with the backup "${f.name}"?`)) return;
      const before = db; db = d; if (!db.rent) db.rent = freshRent(); save(); render();
      toast("Backup restored", () => { db = before; });
    } catch (e) { toast("That file isn't an ATM tracker backup"); }
  };
}

// ---------- router ----------
function render() {
  $("#mlabel").textContent = monthName(ym);
  let h = location.hash.slice(1) || "atm";
  if (h === "home") h = "atm";
  if (h.startsWith("loc/")) h = "atm/" + h.slice(4);
  const tab = h.split("/")[0] === "rent" ? "rent" : h === "backup" ? "backup" : "atm";
  document.querySelectorAll(".tabs a").forEach(a => a.dataset.t === tab ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"));
  if (h.startsWith("atm/")) locPage(h.slice(4));
  else if (h.startsWith("rent/")) propPage(h.slice(5));
  else if (tab === "rent") rentHome();
  else if (tab === "backup") backupPage();
  else atmHome();
}
let lastHash = location.hash;
window.addEventListener("hashchange", () => { render(); if (location.hash !== lastHash) { scrollTo(0, 0); lastHash = location.hash; } });
render();

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
