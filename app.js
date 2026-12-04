"use strict";
/* The Gnome Tavern — web front-end.
 *
 * Reads live state from the realm over the Onyx testnet RPC
 * (vm/qrender + vm/qeval, the same reads gnoweb makes) and sends the
 * five realm calls through the Adena wallet (window.adena.DoContract).
 * Nothing is cached as "truth": every number on the page comes from a
 * chain read, and a failed read is shown as a failed read.
 */

const RPC_URL = "https://rpc.onyx.testnets.gno.land:443";
const CHAIN_ID = "onyx-1";
const NETWORK_NAME = "Gno.land Onyx Testnet";
const REALM = "gno.land/r/g17dvvky49vjqj6a4cjhwcvzctteqjm9stee000h/gnometavern";
const XP_PER_LEVEL = 40;
const FEAST_COST = 50;
const ITEM_EMOJI = ["🍲", "🍺", "🍖", "🥃", "🍵", "🐉"];

/* ---------------- base64 (UTF-8 safe) ---------------- */

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/* ---------------- RPC layer ---------------- */

let rpcSeq = 0;

async function rpcCall(path, data) {
  // One attempt, with a hard timeout so a hung connection cannot stall
  // the whole refresh. Errors are tagged so rpcRetry can tell transient
  // transport failures (retryable) from deterministic chain-side errors
  // (not retryable — the same call would fail identically).
  let res;
  const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 20000) : null;
  try {
    res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcSeq,
        method: "abci_query",
        params: { path: path, data: b64encode(data), height: "0", prove: false },
      }),
      signal: ctl ? ctl.signal : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res.ok) {
    const httpErr = new Error("RPC HTTP " + res.status);
    httpErr.httpStatus = res.status;
    throw httpErr;
  }
  const json = await res.json();
  if (json.error) {
    const rpcErr = new Error("RPC error: " + (json.error.data || json.error.message || "unknown"));
    rpcErr.rpcError = true;
    throw rpcErr;
  }
  const response = json.result && json.result.response;
  if (!response) throw new Error("RPC returned an empty response");
  const base = response.ResponseBase || response;
  const log = base.Log || base.log || "";
  const raw = base.Data || base.data || response.Value || response.value || "";
  if (log && !raw) {
    const logErr = new Error(log);
    logErr.rpcError = true;
    throw logErr;
  }
  return raw ? b64decode(raw) : "";
}

function isRetryableRpcError(e) {
  if (!e) return true;
  if (e.rpcError) return false; // deterministic chain-side error
  if (typeof e.httpStatus === "number") return e.httpStatus >= 500 || e.httpStatus === 429;
  return true; // fetch rejection: connection drop, DNS, abort/timeout, garbled body
}

async function rpcRetry(path, data) {
  // The public Onyx RPC intermittently drops connections (~1 in 10
  // calls), so each read gets up to 4 attempts with exponential
  // backoff + jitter before it is allowed to fail.
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try { return await rpcCall(path, data); }
    catch (e) {
      lastErr = e;
      if (!isRetryableRpcError(e) || i === 3) break;
      const backoff = 600 * Math.pow(2, i) * (0.75 + Math.random() * 0.5);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastErr;
}

/** Render one of the realm's gnoweb pages (markdown), e.g. "", "menu". */
function qrender(subPath) {
  return rpcRetry("vm/qrender", REALM + ":" + subPath);
}

/** Evaluate a read-only realm expression, e.g. CurrentDay(). */
function qeval(expr) {
  return rpcRetry("vm/qeval", REALM + "." + expr);
}

/* ---------------- qeval result parsing ---------------- */

/* qeval answers look like "(809 int64)" or '("some text" string)'. */
function parseEvalInt(raw) {
  const m = /\(\s*(-?\d+)\s+(?:int|int64|uint|uint64)\s*\)/.exec(raw || "");
  return m ? parseInt(m[1], 10) : null;
}
function parseEvalString(raw) {
  const m = /\(\s*"((?:\\.|[^"\\])*)"\s+string\s*\)/.exec(raw || "");
  if (!m) return null;
  return m[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
}

/* ---------------- markdown parsing (the realm's render format) -------- */

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function parseTable(md) {
  const rows = [];
  for (const line of md.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|")) continue;
    if (/^\|[\s|:-]+\|$/.test(t)) continue; // separator row
    const cells = t.split("|").slice(1, -1).map((c) => c.trim());
    rows.push(cells);
  }
  return rows;
}

function parseQuests(md) {
  const quests = [];
  const re = /^(\d+)\.\s+\*\*(.+?)\*\*\s+—\s+(.+?)\s+Reward:\s+(\d+) coins \+\s+(\d+) XP\./gm;
  let m;
  while ((m = re.exec(md)) !== null) {
    quests.push({
      slot: parseInt(m[1], 10),
      title: m[2],
      desc: m[3],
      coinReward: parseInt(m[4], 10),
      xpReward: parseInt(m[5], 10),
    });
  }
  return quests;
}

function parseLeaderboard(md) {
  return parseTable(md)
    .filter((r) => /^\d+$/.test(r[0] || ""))
    .map((r) => ({
      rank: parseInt(r[0], 10),
      name: r[1],
      level: parseInt(r[2], 10),
      xp: parseInt(r[3], 10),
      coins: parseInt(r[4], 10),
      serves: parseInt(r[5], 10),
    }));
}

function parseWall(md) {
  const notes = [];
  const re = /^-\s+\*\*(.+?)\*\*\s+\(day\s+(\d+)\):\s+(.*)$/gm;
  let m;
  while ((m = re.exec(md)) !== null) {
    notes.push({ author: m[1], day: parseInt(m[2], 10), text: m[3] });
  }
  return notes;
}

function parseHome(md) {
  const m = /\*\*Tavern day\s+(\d+)\*\*\s+·\s+(\d+) gnomes registered\s+·\s+(\d+) items served/.exec(md);
  return {
    day: m ? parseInt(m[1], 10) : null,
    gnomes: m ? parseInt(m[2], 10) : null,
    serves: m ? parseInt(m[3], 10) : null,
    quests: parseQuests(md),
    leaderboard: parseLeaderboard(md),
    wall: parseWall(md),
  };
}

function parseMenu(md) {
  return parseTable(md)
    .filter((r) => /^\d+$/.test(r[0] || ""))
    .map((r) => ({
      id: parseInt(r[0], 10),
      name: r[1],
      minLevel: parseInt(r[2], 10),
      coins: parseInt((r[3] || "0").replace(/[^\d]/g, ""), 10) || 0,
      xp: parseInt(r[4], 10) || 0,
      detail: r[5] || "",
    }));
}

function parseGnomeCard(md, address) {
  if (/No gnome is registered/.test(md)) return null;
  const nameM = /^#\s+(.+)$/m.exec(md);
  const lvlM = /-\s+\*\*Level:\*\*\s+(\d+)\s+\((\d+) XP;/.exec(md);
  const coinsM = /-\s+\*\*Coins:\*\*\s+(\d+)/.exec(md);
  const servesM = /-\s+\*\*Lifetime serves:\*\*\s+(\d+)/.exec(md);
  const todayM = /-\s+\*\*Serves today:\*\*\s+(\d+)/.exec(md);
  if (!nameM || !lvlM) return null;
  return {
    address: address,
    name: nameM[1],
    level: parseInt(lvlM[1], 10),
    xp: parseInt(lvlM[2], 10),
    coins: coinsM ? parseInt(coinsM[1], 10) : 0,
    totalServes: servesM ? parseInt(servesM[1], 10) : 0,
    servesToday: todayM ? parseInt(todayM[1], 10) : 0,
  };
}

/* ---------------- app state ---------------- */

const state = {
  day: null,
  home: null,
  menu: [],
  quests: [],
  leaderboard: [],
  wall: [],
  account: null,      // Adena account data
  chainId: null,      // chain Adena is currently on
  myGnome: null,      // parsed gnome card for the connected address
  myAddress: null,
  claimedLocal: {},   // "day:slot" -> true, claims confirmed from this browser
  loading: false,
  chainOk: false,
};

function $(id) { return document.getElementById(id); }

function toast(msg, kind, hash) {
  const zone = $("toast-zone");
  const el = document.createElement("div");
  el.className = "toast" + (kind ? " " + kind : "");
  const p = document.createElement("div");
  p.textContent = msg;
  el.appendChild(p);
  if (hash) {
    const h = document.createElement("div");
    h.className = "hash";
    h.textContent = "tx " + hash;
    el.appendChild(h);
  }
  zone.appendChild(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 350); }, 6500);
}

/* ---------------- floaters & scene animation ---------------- */

function playServeAnim() {
  const scene = $("scene");
  scene.classList.remove("serving");
  void scene.offsetWidth; // restart the animation
  scene.classList.add("serving");
  setTimeout(() => scene.classList.remove("serving"), 1300);
}

function spawnFloaters(items) {
  const zone = $("floaters");
  items.forEach((it, i) => {
    const el = document.createElement("span");
    el.className = "floater " + it.kind;
    el.textContent = it.text;
    el.style.left = "calc(68% + " + (i * 64 - 30) + "px)";
    el.style.top = "38%";
    el.style.animationDelay = (i * 0.18) + "s";
    zone.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  });
  if (items.some((i) => i.kind === "coins" || i.kind === "xp")) playServeAnim();
  // The same real deltas burst inside the scene, over the counter.
  const gains = [];
  items.forEach((it) => {
    if (it.kind !== "coins" && it.kind !== "xp") return;
    const m = /^\+(\d+)/.exec(it.text || "");
    if (m) gains.push({ kind: it.kind, amount: parseInt(m[1], 10) });
  });
  if (gains.length) burstScenePopups(gains, "counter");
}

function celebrateLevelUp(level) {
  const b = $("levelup-banner");
  b.textContent = "⭐ Level " + level + "! ⭐";
  b.hidden = false;
  b.style.animation = "none";
  void b.offsetWidth;
  b.style.animation = "";
  setTimeout(() => { b.hidden = true; }, 2650);
  // …and the scene itself celebrates: the crowned patron when the
  // viewer reigns, otherwise the keeper cheers them on.
  const top = state.leaderboard && state.leaderboard.length ? state.leaderboard[0] : null;
  sceneLevelUp(top && state.myGnome && top.name === state.myGnome.name ? "patronA" : "keeper");
}

/* --- in-scene pop-up bursts + the LEVEL UP moment ---
 * The energy layer: the same real deltas the HTML floaters show,
 * burst as chunky game text inside the SVG, and a radial-ray LEVEL
 * UP behind the celebrating gnome. Presentational only; every
 * number comes from a before/after chain diff, never invented. */

const SVGNS = "http://www.w3.org/2000/svg";
const POPUP_SPOTS = {
  counter: { x: 775, y: 170 }, // over the counter, by the keeper's tray
  patronA: { x: 306, y: 134 }, // over the champion's crown
  keeper: { x: 775, y: 170 },
};
const RAY_CENTERS = {
  patronA: { x: 306, y: 208 },
  keeper: { x: 695, y: 168 },
  counter: { x: 720, y: 190 },
};
const POP_STAR = "M0 -6 L1.8 -1.8 L6 0 L1.8 1.8 L0 6 L-1.8 1.8 L-6 0 L-1.8 -1.8 Z";

function scenePopupGroup(spot, delay) {
  const layer = $("scene-popups");
  if (!layer || !spot) return null;
  const outer = document.createElementNS(SVGNS, "g");
  outer.setAttribute("transform", "translate(" + spot.x + " " + spot.y + ")");
  const inner = document.createElementNS(SVGNS, "g");
  inner.setAttribute("class", "scene-popup");
  inner.style.animationDelay = (delay || 0) + "s";
  outer.appendChild(inner);
  layer.appendChild(outer);
  setTimeout(() => outer.remove(), 1650 + (delay || 0) * 1000);
  return inner;
}

function addPopupStar(parent, x, y, fill, delay) {
  const s = document.createElementNS(SVGNS, "path");
  s.setAttribute("d", POP_STAR);
  s.setAttribute("class", "pop-star");
  s.setAttribute("fill", fill);
  s.setAttribute("transform", "translate(" + x + " " + y + ")");
  s.style.animationDelay = delay + "s";
  parent.appendChild(s);
}

function addPopupText(parent, cls, text, y) {
  const t = document.createElementNS(SVGNS, "text");
  t.setAttribute("class", cls);
  t.setAttribute("x", "0");
  t.setAttribute("y", String(y || 0));
  t.textContent = text;
  parent.appendChild(t);
}

/** Burst "+N COINS" / "+N XP" pop-ups inside the scene. `gains` is a
 *  list of {kind: "coins"|"xp", amount} built from real deltas only. */
function burstScenePopups(gains, spotKey) {
  const spot = POPUP_SPOTS[spotKey] || POPUP_SPOTS.counter;
  (gains || []).filter((g) => g.amount > 0).forEach((g, i) => {
    const delay = i * 0.18;
    const inner = scenePopupGroup(spot, delay);
    if (!inner) return;
    addPopupText(inner, g.kind === "coins" ? "pop-coins" : "pop-xp",
      "+" + g.amount + (g.kind === "coins" ? " COINS" : " XP"), 0);
    addPopupStar(inner, -36, -12, "#ffe9a8", delay + 0.05);
    addPopupStar(inner, 38, -16, g.kind === "coins" ? "#ffca6a" : "#c9a7ff", delay + 0.16);
    addPopupStar(inner, 4, -27, "#fff3d6", delay + 0.24);
  });
}

/** The LEVEL UP moment: radial rays behind the celebrating gnome
 *  plus a bold in-scene "LEVEL UP!" pop-up (the confetti burst and
 *  hop come from celebrateAt, the banner from celebrateLevelUp). */
function sceneLevelUp(key) {
  const spot = POPUP_SPOTS[key] || POPUP_SPOTS.counter;
  const inner = scenePopupGroup(spot, 0);
  if (inner) {
    addPopupText(inner, "pop-levelup", "LEVEL UP!", -4);
    addPopupStar(inner, -66, -16, "#ffe9a8", 0.05);
    addPopupStar(inner, 68, -18, "#ffca6a", 0.15);
    addPopupStar(inner, 0, -32, "#fff3d6", 0.22);
  }
  if (REDUCED_MOTION) return; // rays are pure motion; the text stays
  const target = gnomeEl(key);
  const center = RAY_CENTERS[key] || RAY_CENTERS.counter;
  if (!target || !target.parentNode || !center) return;
  const outer = document.createElementNS(SVGNS, "g");
  outer.setAttribute("transform", "translate(" + center.x + " " + center.y + ")");
  const rays = document.createElementNS(SVGNS, "g");
  rays.setAttribute("class", "levelup-rays");
  for (let i = 0; i < 8; i++) {
    const a = (i * 45 - 90) * Math.PI / 180;
    const len = i % 2 ? 74 : 98;
    const hw = 0.12; // half-width of the ray wedge, radians
    const p = document.createElementNS(SVGNS, "polygon");
    p.setAttribute("points",
      "0,0 " +
      (Math.cos(a - hw) * len).toFixed(1) + "," + (Math.sin(a - hw) * len).toFixed(1) + " " +
      (Math.cos(a + hw) * len).toFixed(1) + "," + (Math.sin(a + hw) * len).toFixed(1));
    p.setAttribute("fill", "#ffca6a");
    rays.appendChild(p);
  }
  outer.appendChild(rays);
  target.parentNode.insertBefore(outer, target); // behind the gnome
  setTimeout(() => outer.remove(), 1700);
}

/* ---------------- scene life: living gnomes ----------------
 * Ambient character behaviour for the tavern scene. Purely
 * presentational: it reads the same live state as everything else
 * (the leaderboard drives the crown; refresh diffs drive the
 * celebrations) and never touches the RPC layer. All loops stand
 * down for prefers-reduced-motion — the CSS media query already
 * freezes keyframe motion, and the JS timers check the same flag. */

const REDUCED_MOTION = !!(
  window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
);

const TAVERN_LINES = [
  "First round's on the house!",
  "Mind the Dragonfire Stew — it bites back.",
  "Every coin in here is earned on-chain.",
  "New quests at every tavern dawn!",
  "The wall remembers everything.",
  "Fresh Gnomebrew, straight from the chain!",
  "Forty serves a day keeps the keeper busy.",
  "Psst — level 5 unlocks the good stew.",
];

/* Bubble anchor points in the scene, in % of the scene box
   (the SVG fills it exactly: 960x300 viewBox units / 10, / 3). */
const GNOME_SPOTS = {
  keeper: { left: "72.4%", top: "15%" },
  patronA: { left: "31.9%", top: "52%" },
  patronB: { left: "40.8%", top: "55%" },
  walker: { left: "22%", top: "60%" },
};

function gnomeEl(key) {
  return document.querySelector('[data-gnome="' + key + '"]');
}

let lastBubbleLine = -1;
let bubbleTimer = null;

function showBubble(key) {
  const b = $("speech-bubble");
  if (!b) return;
  let i = Math.floor(Math.random() * TAVERN_LINES.length);
  if (TAVERN_LINES.length > 1) {
    while (i === lastBubbleLine) i = Math.floor(Math.random() * TAVERN_LINES.length);
  }
  lastBubbleLine = i;
  const spot = GNOME_SPOTS[key] || GNOME_SPOTS.keeper;
  b.style.left = spot.left;
  b.style.top = spot.top;
  if (key === "walker") {
    // The walker moves: anchor the bubble over wherever he is now.
    const el = gnomeEl("walker");
    const scene = $("scene");
    if (el && scene) {
      const r = el.getBoundingClientRect();
      const sr = scene.getBoundingClientRect();
      if (sr.width > 0) {
        b.style.left = ((r.left + r.width / 2 - sr.left) / sr.width * 100) + "%";
      }
    }
  }
  b.textContent = TAVERN_LINES[i];
  b.hidden = false;
  b.style.animation = "none";
  void b.offsetWidth;
  b.style.animation = "";
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => { b.hidden = true; }, 2700);
}

/** Make a scene gnome hop; optionally pop a speech bubble too. */
function pokeGnome(key, withBubble) {
  const el = gnomeEl(key);
  if (!el) return;
  el.classList.remove("react");
  setTimeout(() => {
    el.classList.add("react");
    setTimeout(() => el.classList.remove("react"), 760);
  }, 25);
  if (withBubble) showBubble(key);
}

/* --- the errand gnome's stroll: fireplace -> counter -> back --- */

let walkerX = 212;

function startWalker() {
  if (REDUCED_MOTION) return;
  const w = $("walker");
  const flip = $("walker-flip");
  if (!w || !flip) return;
  const STOPS = [212, 545]; // by the fireplace / in front of the counter
  let at = 0;               // index of the stop he is standing at
  function leg() {
    if (document.hidden) { setTimeout(leg, 4000); return; }
    const target = STOPS[1 - at];
    flip.classList.toggle("flip", target < walkerX); // face the way he walks
    w.classList.add("walking");
    walkerX = target;
    w.style.transform = "translate(" + target + "px, 224px)";
    setTimeout(() => {
      w.classList.remove("walking");
      at = 1 - at;
      // a short breather at the counter, a longer one by the fire
      setTimeout(leg, at === 1 ? 4600 : 7000);
    }, 7300);
  }
  setTimeout(leg, 2600);
}

/* --- the patrons' cheers: mugs up, clink, sparkle --- */

function scheduleCheers() {
  if (REDUCED_MOTION) return;
  setTimeout(() => {
    if (!document.hidden) {
      const s = $("scene");
      if (s) {
        s.classList.remove("cheering");
        void s.offsetWidth;
        s.classList.add("cheering");
        setTimeout(() => s.classList.remove("cheering"), 1900);
      }
    }
    scheduleCheers();
  }, 13000 + Math.random() * 9000);
}

/* --- celebrations: confetti + a hop, driven by real refresh diffs --- */

const CONFETTI_COLORS = ["#ffca6a", "#ffb84d", "#9be15d", "#f6ead2", "#ff9d8a"];
const CONFETTI_SPOTS = {
  patronA: { left: "32%", top: "50%" },
  keeper: { left: "72%", top: "38%" },
};

function spawnConfetti(key) {
  if (REDUCED_MOTION) return;
  const spot = CONFETTI_SPOTS[key];
  if (!spot) return;
  const zone = $("floaters");
  for (let i = 0; i < 14; i++) {
    const el = document.createElement("span");
    el.className = "confetti";
    const size = 5 + Math.random() * 5;
    el.style.width = size + "px";
    el.style.height = size + "px";
    if (Math.random() < 0.4) el.style.borderRadius = "50%";
    el.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
    el.style.left = spot.left;
    el.style.top = spot.top;
    el.style.setProperty("--dx", Math.round(-84 + Math.random() * 168) + "px");
    el.style.setProperty("--dy", Math.round(-96 + Math.random() * 44) + "px");
    el.style.setProperty("--rot", Math.round(-260 + Math.random() * 520) + "deg");
    el.style.animationDuration = (0.95 + Math.random() * 0.4) + "s";
    zone.appendChild(el);
    setTimeout(() => el.remove(), 1600);
  }
}

function celebrateAt(key) {
  pokeGnome(key, false);
  spawnConfetti(key);
}

/* Snapshots across refreshes. A celebration fires only when a read
   that just succeeded shows the reigning No. 1 — or the viewer's own
   gnome — ahead of where the previous successful read left them.
   First reads only set the baseline; nothing fires on page load. */
let prevTop = null;
let prevMine = null;

function noteCelebrations(got) {
  const top = state.leaderboard && state.leaderboard.length ? state.leaderboard[0] : null;
  let target = null;
  let gains = [];
  let levelGain = false;
  if (got.leaderboard && prevTop && top && top.name === prevTop.name &&
      (top.xp > prevTop.xp || top.level > prevTop.level)) {
    target = "patronA"; // the crowned gnome gained ground
    if (top.xp > prevTop.xp) gains.push({ kind: "xp", amount: top.xp - prevTop.xp });
    if (typeof top.coins === "number" && typeof prevTop.coins === "number" &&
        top.coins > prevTop.coins) {
      gains.push({ kind: "coins", amount: top.coins - prevTop.coins });
    }
    if (top.level > prevTop.level) levelGain = true;
  }
  if (got.card && prevMine && state.myGnome &&
      (state.myGnome.xp > prevMine.xp || state.myGnome.level > prevMine.level)) {
    // The viewer's own gnome gained: if that gnome is also No. 1 the
    // crowned patron celebrates, otherwise the keeper cheers them on.
    target = top && state.myGnome.name === top.name ? "patronA" : "keeper";
    gains = [];
    if (state.myGnome.xp > prevMine.xp) gains.push({ kind: "xp", amount: state.myGnome.xp - prevMine.xp });
    if (typeof state.myGnome.coins === "number" && typeof prevMine.coins === "number" &&
        state.myGnome.coins > prevMine.coins) {
      gains.push({ kind: "coins", amount: state.myGnome.coins - prevMine.coins });
    }
    if (state.myGnome.level > prevMine.level) levelGain = true;
  }
  if (got.leaderboard && top) prevTop = { name: top.name, xp: top.xp, level: top.level, coins: top.coins };
  if (got.card && state.myGnome) prevMine = { xp: state.myGnome.xp, level: state.myGnome.level, coins: state.myGnome.coins };
  if (target && !document.hidden) {
    celebrateAt(target);
    if (gains.length) burstScenePopups(gains, target);
    if (levelGain) sceneLevelUp(target);
  }
}

/** Crown + name tag on the scene's champion seat, from the live board. */
function updateChamp() {
  const crown = $("champ-crown");
  const name = $("champ-name");
  if (!crown || !name) return;
  const top = state.leaderboard && state.leaderboard.length ? state.leaderboard[0] : null;
  if (top && top.name) {
    // Toggle the attribute itself, not the `hidden` IDL property:
    // reflection of that property on SVG elements is the one link in
    // this chain a stub DOM cannot prove, and where it fails the
    // [hidden] guard keeps the crown invisible forever.
    crown.removeAttribute("hidden");
    name.textContent = top.name;
  } else {
    crown.setAttribute("hidden", "");
    name.textContent = "";
  }
}

function initSceneLife() {
  document.querySelectorAll(".scene-gnome").forEach((el) => {
    const key = el.getAttribute("data-gnome");
    let last = 0;
    const poke = () => {
      const now = Date.now();
      if (now - last < 1100) return; // hover gliding across must not spam
      last = now;
      pokeGnome(key, true);
    };
    el.addEventListener("mouseenter", poke);
    el.addEventListener("click", poke);
  });
  startWalker();
  scheduleCheers();
}

/* ---------------- rendering ---------------- */

function fmtGnot(ugnot) {
  const g = ugnot / 1e6;
  return (Math.round(g * 100) / 100).toLocaleString("en-US") + " GNOT";
}

function renderStats() {
  $("stat-day").textContent = state.day == null ? "—" : String(state.day);
  $("stat-gnomes").textContent = state.home ? String(state.home.gnomes) : "—";
  $("stat-serves").textContent = state.home ? String(state.home.serves) : "—";
  const me = state.myGnome;
  const box = $("stat-me");
  if (me) {
    box.hidden = false;
    $("stat-me-name").textContent = me.name + " · Lv " + me.level;
    const into = me.xp % XP_PER_LEVEL;
    $("xpbar-fill").style.width = Math.round((into / XP_PER_LEVEL) * 100) + "%";
    $("stat-me-sub").textContent =
      "🪙 " + me.coins + " coins · " + me.xp + " XP (" + into + "/" + XP_PER_LEVEL +
      " to level " + (me.level + 1) + ") · " + me.servesToday + " serves today";
  } else {
    box.hidden = true;
  }
}

function questCardHTML(q, opts) {
  opts = opts || {};
  const claimed = state.claimedLocal[state.day + ":" + q.slot];
  let progress = "";
  if (state.myGnome) {
    const need = questNeed(q);
    if (need != null) {
      const have = Math.min(state.myGnome.servesToday, need);
      progress = '<div class="quest-progress">Your progress today: ' + have + " / " + need + " serves</div>";
    } else {
      progress = '<div class="quest-progress">Progress is tracked on-chain — serve the named item, then claim.</div>';
    }
  }
  let action = "";
  if (opts.claimable) {
    action = claimed
      ? '<button class="btn btn-primary" type="button" disabled>✓ Claimed</button>'
      : '<button class="btn btn-primary" type="button" data-claim="' + q.slot + '">Claim reward</button>';
  }
  return (
    '<article class="quest-card' + (claimed ? " claimed" : "") + '">' +
    '<span class="quest-slot">Quest ' + (q.slot + 1) + " of 3</span>" +
    '<span class="quest-title">' + esc(q.title) + "</span>" +
    '<span class="quest-desc">' + esc(q.desc) + "</span>" +
    '<span class="quest-reward">🎁 ' + q.coinReward + " coins + " + q.xpReward + " XP</span>" +
    progress + action +
    '<span class="stamp">COMPLETE</span>' +
    "</article>"
  );
}

/* For total-serve quests the description starts "Serve N items";
   item quests cannot be tracked from the realm's public views. */
function questNeed(q) {
  const m = /^Serve\s+(\d+)\s+items?\s+today/.exec(q.desc || "");
  return m ? parseInt(m[1], 10) : null;
}

function renderQuests() {
  const html = state.quests.length
    ? state.quests.map((q) => questCardHTML(q, { claimable: !!state.myGnome })).join("")
    : '<p class="empty-note">The quest board could not be read from the chain.</p>';
  $("board-quests").innerHTML = html;
  $("quest-grid").innerHTML = html;
  if (state.day != null) $("quests-day").textContent = "tavern day " + state.day;
}

function leaderboardHTML(rows, full) {
  if (!rows.length) return '<p class="empty-note">No gnomes yet — be the first to register!</p>';
  const body = rows.map((r) => {
    const me = state.myAddress && state.myGnome && r.name === state.myGnome.name;
    return (
      "<tr" + (me ? ' class="me"' : "") + ">" +
      '<td class="rank">' + r.rank + "</td>" +
      "<td>" + esc(r.name) + "</td>" +
      "<td>" + r.level + "</td><td>" + r.xp + "</td><td>" + r.coins + "</td><td>" + r.serves + "</td></tr>"
    );
  }).join("");
  return (
    '<table class="board"><thead><tr><th>#</th><th>Gnome</th><th>Level</th><th>XP</th>' +
    "<th>Coins</th><th>Lifetime serves</th></tr></thead><tbody>" + body + "</tbody></table>"
  );
}

function renderLeaderboards() {
  $("board-leaderboard").innerHTML = leaderboardHTML(state.leaderboard.slice(0, 10), false);
  $("full-leaderboard").innerHTML = leaderboardHTML(state.leaderboard, true);
  updateChamp();
}

function wallHTML(notes) {
  if (!notes.length) return '<p class="empty-note">The wall is bare. Register a gnome and pin the first note.</p>';
  return notes.slice().reverse().map((n) =>
    '<div class="wall-note"><span class="who">' + esc(n.author) + "</span>" +
    '<span class="when">day ' + n.day + "</span>" +
    '<span class="text">' + esc(n.text) + "</span></div>"
  ).join("");
}

function renderWall() {
  $("board-wall").innerHTML = wallHTML(state.wall.slice(-5));
  $("wall-list").innerHTML = wallHTML(state.wall);
}

function serveButtonHTML(item) {
  const me = state.myGnome;
  if (!me) return "";
  if (me.level < item.minLevel) {
    return '<button class="btn btn-primary btn-serve" type="button" disabled>🔒 Needs level ' + item.minLevel + "</button>";
  }
  if (me.servesToday >= 40) {
    return '<button class="btn btn-primary btn-serve" type="button" disabled>Daily limit reached (40)</button>';
  }
  return '<button class="btn btn-primary btn-serve" type="button" data-serve="' + item.id + '">Serve · +' + item.coins + " 🪙 +" + item.xp + " XP</button>";
}

function menuCardHTML(item, withServe) {
  const me = state.myGnome;
  const locked = me && me.level < item.minLevel;
  return (
    '<article class="menu-card' + (locked ? " locked" : "") + '">' +
    '<span class="menu-emoji">' + (ITEM_EMOJI[item.id] || "🍽") + "</span>" +
    '<span class="menu-name">' + esc(item.name) + "</span>" +
    '<span class="menu-detail">' + esc(item.detail) + "</span>" +
    '<span class="menu-meta">' +
    '<span class="chip coins">🪙 ' + item.coins + " coins</span>" +
    '<span class="chip xp">⭐ ' + item.xp + " XP</span>" +
    (item.minLevel > 1 ? '<span class="chip lock">Level ' + item.minLevel + "+</span>" : '<span class="chip">Level 1+</span>') +
    "</span>" +
    (withServe ? serveButtonHTML(item) : "") +
    "</article>"
  );
}

function renderMenus() {
  const ro = state.menu.length
    ? state.menu.map((i) => menuCardHTML(i, false)).join("")
    : '<p class="empty-note">The menu could not be read from the chain.</p>';
  $("menu-grid").innerHTML = ro;
  const sg = $("serve-grid");
  if (sg) {
    sg.innerHTML = state.menu.length
      ? state.menu.map((i) => menuCardHTML(i, true)).join("")
      : '<p class="empty-note">The menu could not be read from the chain.</p>';
  }
}

function renderMyGnome() {
  const card = $("my-gnome-card");
  const serveCard = $("serve-card");
  const noteCard = $("note-card");
  const g = state.myGnome;
  if (!state.account) {
    card.hidden = true; serveCard.hidden = true; noteCard.hidden = true;
    return;
  }
  if (!g) {
    card.hidden = true; serveCard.hidden = true; noteCard.hidden = true;
    return;
  }
  card.hidden = false; serveCard.hidden = false; noteCard.hidden = false;
  const into = g.xp % XP_PER_LEVEL;
  $("my-gnome-body").innerHTML =
    '<div class="gnome-facts">' +
    '<span class="chip">🧙 ' + esc(g.name) + "</span>" +
    '<span class="chip">⭐ Level ' + g.level + " · " + g.xp + " XP (" + into + "/" + XP_PER_LEVEL + " to next)</span>" +
    '<span class="chip coins">🪙 ' + g.coins + " coins</span>" +
    '<span class="chip">🍺 ' + g.servesToday + " / 40 serves today</span>" +
    '<span class="chip">📜 ' + g.totalServes + " lifetime serves</span>" +
    "</div>";
  const feastBtn = $("feast-btn");
  const feastNote = $("feast-note");
  if (g.coins < FEAST_COST) {
    feastBtn.disabled = true;
    feastNote.textContent = "You need " + FEAST_COST + " coins to feast — keep serving!";
  } else {
    feastBtn.disabled = false;
    feastNote.textContent = "Once per tavern day. The chain refuses a second feast.";
  }
}

function renderAll() {
  renderStats();
  renderQuests();
  renderLeaderboards();
  renderWall();
  renderMenus();
  renderMyGnome();
  renderPlayGate();
}

/* ---------------- chain refresh ---------------- */

async function refreshChain() {
  if (state.loading) return;
  state.loading = true;
  $("refresh-btn").disabled = true;
  try {
    // Every section settles independently: a section updates from its
    // own read when that read succeeds and keeps its last-good content
    // when it fails. One dropped read must never blank or alarm the
    // whole board — the red banner is reserved for the core home read
    // failing after all retries, i.e. the chain genuinely unreachable.
    const jobs = [
      ["home", qrender("")],
      ["menu", qrender("menu")],
      ["leaderboard", qrender("leaderboard")],
      ["wall", qrender("wall")],
      ["day", qeval("CurrentDay()")],
    ];
    if (state.myAddress) jobs.push(["card", qrender("gnome/" + state.myAddress)]);
    const settled = await Promise.allSettled(jobs.map((j) => j[1]));
    const got = {};
    settled.forEach((res, i) => {
      if (res.status === "fulfilled") got[jobs[i][0]] = res.value;
    });

    const homeOk = !!got.home;
    if (homeOk) {
      state.home = parseHome(got.home);
      state.quests = state.home.quests;
      const dayFromEval = parseEvalInt(got.day);
      state.day = dayFromEval != null ? dayFromEval : state.home.day;
      state.chainOk = true;
    }
    if (got.menu) state.menu = parseMenu(got.menu);
    if (got.leaderboard) state.leaderboard = parseLeaderboard(got.leaderboard);
    if (got.wall) state.wall = parseWall(got.wall);
    if (got.card) state.myGnome = parseGnomeCard(got.card, state.myAddress);

    noteCelebrations(got);

    const stale = ["menu", "leaderboard", "wall"].filter((n) => !got[n]);
    const now = new Date().toLocaleTimeString();
    if (!homeOk) {
      $("rpc-banner").hidden = false;
      $("last-updated").textContent = state.home
        ? "chain unreachable — showing last known state"
        : "chain unreachable — waiting for the first read";
    } else {
      $("rpc-banner").hidden = true;
      $("last-updated").textContent = stale.length
        ? "live · updated " + now + " · " + stale.join(", ") + " from the last successful read"
        : "live · updated " + now;
    }
  } catch (e) {
    // Unexpected failure outside the settled reads (e.g. a parse
    // blowup): fall back to the banner only if we have never read the
    // board; otherwise keep showing last-known state quietly.
    if (!state.chainOk) $("rpc-banner").hidden = false;
    $("last-updated").textContent = state.home
      ? "chain unreachable — showing last known state"
      : "chain unreachable — waiting for the first read";
  } finally {
    state.loading = false;
    $("refresh-btn").disabled = false;
    renderAll();
  }
}

/* ---------------- wallet (Adena) ---------------- */

function shortAddr(a) {
  return a && a.length > 14 ? a.slice(0, 8) + "…" + a.slice(-6) : a;
}

function parseCoins(coinsStr) {
  const m = /(\d+)ugnot/.exec(coinsStr || "");
  return m ? parseInt(m[1], 10) : 0;
}

function updateWalletUI() {
  const has = !!state.account;
  $("connect-btn").hidden = has;
  $("account-chip").hidden = !has;
  if (has) {
    $("account-name").textContent = state.myGnome ? state.myGnome.name : "Adena";
    $("account-addr").textContent = shortAddr(state.myAddress);
    $("account-balance").textContent = fmtGnot(parseCoins(state.account.coins));
    $("wallet-hint").textContent = state.chainId && state.chainId !== CHAIN_ID
      ? "Adena is on “" + state.chainId + "” — the tavern lives on Onyx (onyx-1)."
      : "";
  } else {
    $("wallet-hint").innerHTML = window.adena
      ? ""
      : 'No wallet detected. Install <a href="https://adena.app" target="_blank" rel="noopener">Adena</a> to play — reading the tavern works without one.';
  }
}

function adenaErrorText(res) {
  if (!res) return "Adena did not answer. Is the extension unlocked?";
  const msg = res.message || "";
  if (res.code === 2000 || /locked/i.test(msg)) return "Adena is locked — unlock the extension and try again.";
  if (/reject|denied|cancel/i.test(msg)) return "The request was rejected in Adena. Nothing was sent.";
  if (res.code === 1000) return "The site is not connected to Adena yet — approve the connection first.";
  return msg || "Adena returned an error (code " + res.code + ").";
}

async function ensureNetwork() {
  try {
    const add = await window.adena.AddNetwork({
      chainId: CHAIN_ID, chainName: NETWORK_NAME, rpcUrl: RPC_URL,
    });
    if (add && add.status === "failure" && !/exist/i.test(add.message || "")) {
      throw new Error(add.message || "Could not add the Onyx network.");
    }
  } catch (e) { /* already added is fine */ }
  const sw = await window.adena.SwitchNetwork(CHAIN_ID);
  if (sw && sw.status === "failure") throw new Error(sw.message || "Could not switch Adena to Onyx.");
  state.chainId = CHAIN_ID;
}

async function connectWallet() {
  if (!window.adena) {
    toast("Adena was not found in this browser. Install the Adena extension, then reload this page.", "error");
    window.open("https://adena.app", "_blank", "noopener");
    return;
  }
  const btn = $("connect-btn");
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>Connecting…';
  try {
    let res = await window.adena.AddEstablish("The Gnome Tavern", [CHAIN_ID]);
    if (res && res.status === "failure" && res.code !== 4001) {
      if (/UNADDED|network/i.test(res.message || "")) {
        await ensureNetwork();
        res = await window.adena.AddEstablish("The Gnome Tavern", [CHAIN_ID]);
      }
      if (res && res.status === "failure" && res.code !== 4001) {
        throw new Error(adenaErrorText(res));
      }
    }
    const acct = await window.adena.GetAccount();
    if (!acct || acct.status !== "success" || !acct.data || !acct.data.address) {
      throw new Error(adenaErrorText(acct));
    }
    state.account = acct.data;
    state.myAddress = acct.data.address;
    const net = await window.adena.GetNetwork().catch(() => null);
    state.chainId = net && net.data && net.data.chainId ? net.data.chainId : acct.data.chainId;
    try {
      window.adena.On("changedAccount", () => { connectWallet(); });
      window.adena.On("changedNetwork", () => { connectWallet(); });
    } catch (e) { /* events are a nicety, not a requirement */ }
    updateWalletUI();
    await refreshChain();
    if (state.chainId !== CHAIN_ID) {
      toast("Connected — but Adena is on “" + state.chainId + "”. Switch to Onyx (onyx-1) from the Play tab to make moves.", "error");
    } else if (state.myGnome) {
      toast("Welcome back, " + state.myGnome.name + "!", "success");
    } else {
      toast("Wallet connected. Register your gnome in the Play tab!", "success");
    }
  } catch (e) {
    toast(e.message || String(e), "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "Connect Adena wallet";
    updateWalletUI();
    renderPlayGate();
  }
}

/* ---------------- the Play gate ---------------- */

let gateKey = "";
function renderPlayGate() {
  const key = [
    !!window.adena, !!state.account, state.chainId,
    state.myGnome ? state.myGnome.name : "", state.day,
  ].join("|");
  if (key === gateKey) return;
  gateKey = key;
  const body = $("play-gate-body");
  if (!window.adena) {
    body.innerHTML =
      '<p class="lede">To play you need the <strong>Adena</strong> wallet extension — the tavern’s moves are ' +
      'real transactions that only your wallet can sign.</p>' +
      '<a class="btn btn-primary" href="https://adena.app" target="_blank" rel="noopener">Get Adena</a>' +
      '<p class="fineprint" style="margin-top:12px">No wallet? You can still browse the board, menu, quests, ' +
      'leaderboard and wall above — those are read straight from the chain.</p>';
    return;
  }
  if (!state.account) {
    body.innerHTML =
      '<p class="lede">Connect your Adena wallet to register a gnome and start working shifts. ' +
      'Reading the tavern never needs a wallet; playing does.</p>' +
      '<button class="btn btn-primary" type="button" id="gate-connect">Connect Adena wallet</button>';
    $("gate-connect").addEventListener("click", connectWallet);
    return;
  }
  if (state.chainId !== CHAIN_ID) {
    body.innerHTML =
      '<p class="lede">Your wallet is connected, but Adena is on <strong>' + esc(state.chainId || "another network") +
      '</strong>. The tavern lives on the Onyx testnet (<code>onyx-1</code>).</p>' +
      '<button class="btn btn-primary" type="button" id="gate-switch">Add &amp; switch to Onyx testnet</button>' +
      '<p class="fineprint" style="margin-top:10px">This asks Adena to add the Onyx network ' +
      '(RPC ' + RPC_URL + ') and switch to it. Nothing is signed and no funds move.</p>';
    $("gate-switch").addEventListener("click", async (ev) => {
      const b = ev.currentTarget;
      b.disabled = true; b.innerHTML = '<span class="spinner"></span>Switching…';
      try { await ensureNetwork(); toast("Adena is on Onyx now. Play on!", "success"); }
      catch (e) { toast(e.message || String(e), "error"); }
      finally { gateKey = ""; updateWalletUI(); renderPlayGate(); }
    });
    return;
  }
  if (!state.myGnome) {
    if (!state.chainOk) {
      body.innerHTML = '<p class="lede">Wallet connected — waiting for the chain to answer before checking your gnome…</p>';
      return;
    }
    body.innerHTML =
      '<p class="lede">This address has no gnome yet. Claim your name — one gnome per address, ' +
      'and names are unique across the whole tavern.</p>' +
      '<form class="register-form" id="register-form">' +
      '<input id="register-name" type="text" maxlength="16" autocomplete="off" placeholder="Your gnome name (3–16 chars)">' +
      '<button class="btn btn-primary" type="submit" id="register-btn">🧙 Register my gnome</button>' +
      "</form>" +
      '<div class="form-error" id="register-error"></div>' +
      '<p class="fineprint">Letters, digits, spaces, <code>_</code> and <code>-</code> only — the realm enforces the same rules. ' +
      'Need test GNOT for gas? <a href="https://faucet.gno.land" target="_blank" rel="noopener">Faucet Hub</a> (choose Onyx).</p>';
    $("register-form").addEventListener("submit", onRegister);
    return;
  }
  body.innerHTML =
    '<p class="lede">You are <strong>' + esc(state.myGnome.name) + '</strong>, level ' + state.myGnome.level +
    ' — the tavern is yours. Work a shift below, claim finished quests on the Quests tab, feast once a day, ' +
    'and pin a note before you leave.</p>';
}

/* ---------------- realm calls through Adena ---------------- */

async function callRealm(func, args) {
  if (!state.account) throw new Error("Connect your Adena wallet first.");
  if (!window.adena || typeof window.adena.DoContract !== "function") {
    throw new Error("Adena is unavailable — reload the page and reconnect.");
  }
  const before = state.myGnome ? Object.assign({}, state.myGnome) : null;
  const res = await window.adena.DoContract({
    messages: [{
      type: "/vm.m_call",
      value: {
        caller: state.myAddress,
        send: "",
        pkg_path: REALM,
        func: func,
        args: (args || []).map(String),
      },
    }],
    networkInfo: { chainId: CHAIN_ID, rpcUrl: RPC_URL },
  });
  if (!res || res.status !== "success") throw new Error(adenaErrorText(res));
  const hash = res.data && res.data.hash ? res.data.hash : null;
  await new Promise((r) => setTimeout(r, 2800)); // let the block land
  await refreshChain();
  return { hash: hash, before: before, after: state.myGnome };
}

function diffFloaters(before, after, opts) {
  opts = opts || {};
  if (!before || !after) return;
  const items = [];
  const dCoins = after.coins - before.coins;
  const dXp = after.xp - before.xp;
  if (dCoins > 0) items.push({ kind: "coins", text: "+" + dCoins + " 🪙" });
  if (dCoins < 0) items.push({ kind: "cost", text: dCoins + " 🪙" });
  if (dXp > 0) items.push({ kind: "xp", text: "+" + dXp + " ⭐ XP" });
  if (items.length) spawnFloaters(items);
  if (after.level > before.level) celebrateLevelUp(after.level);
}

async function withBusy(btn, busyLabel, fn) {
  if (!btn) return fn();
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spinner"></span>' + busyLabel;
  try { return await fn(); }
  finally { btn.disabled = false; btn.innerHTML = old; }
}

/* ---------------- actions ---------------- */

async function onRegister(ev) {
  ev.preventDefault();
  const input = $("register-name");
  const errBox = $("register-error");
  const name = (input.value || "").trim();
  errBox.textContent = "";
  if (!/^[A-Za-z0-9 _-]{3,16}$/.test(name)) {
    errBox.textContent = "Names are 3–16 characters: letters, digits, spaces, _ or -.";
    return;
  }
  const btn = $("register-btn");
  try {
    await withBusy(btn, "Registering…", async () => {
      const r = await callRealm("Register", [name]);
      if (state.myGnome) toast("Welcome to the Gnome Tavern, " + state.myGnome.name + "! You are on the board.", "success", r.hash);
      else toast("Registered! Refresh in a moment to see your gnome.", "success", r.hash);
    });
  } catch (e) { errBox.textContent = e.message || String(e); }
  gateKey = "";
  renderAll();
}

async function onServe(itemId, btn) {
  const item = state.menu.find((i) => i.id === itemId);
  try {
    await withBusy(btn, "Serving…", async () => {
      const r = await callRealm("Serve", [itemId]);
      playServeAnim(); // the keeper works the serve, floaters or not
      diffFloaters(r.before, r.after);
      if (r.after && item) {
        toast(r.after.name + " served " + item.name + ": +" + item.coins + " coins, +" + item.xp + " XP.", "success", r.hash);
      } else {
        toast("Serve confirmed on-chain.", "success", r.hash);
      }
    });
  } catch (e) { toast(e.message || String(e), "error"); }
}

async function onClaim(slot, btn) {
  const q = state.quests.find((x) => x.slot === slot);
  try {
    await withBusy(btn, "Claiming…", async () => {
      const r = await callRealm("ClaimQuest", [slot]);
      state.claimedLocal[state.day + ":" + slot] = true;
      try { localStorage.setItem("gt-claimed", JSON.stringify(state.claimedLocal)); } catch (e) {}
      pokeGnome("keeper", false); // the keeper hops for a claimed quest
      diffFloaters(r.before, r.after);
      toast("Quest complete: " + (q ? q.title : "quest") + "! Rewards are in.", "success", r.hash);
      renderQuests();
    });
  } catch (e) { toast(e.message || String(e), "error"); }
}

async function onFeast(btn) {
  try {
    await withBusy(btn, "Feasting…", async () => {
      const r = await callRealm("Feast", []);
      diffFloaters(r.before, r.after);
      toast("A proper gnome feast: −" + FEAST_COST + " coins, +15 XP.", "success", r.hash);
    });
  } catch (e) { toast(e.message || String(e), "error"); }
}

async function onNote(ev) {
  ev.preventDefault();
  const input = $("note-input");
  const text = (input.value || "").trim();
  if (!text) { toast("Write a note first — even “First round is on me!” will do.", "error"); return; }
  if (text.length > 140) { toast("Notes are at most 140 characters.", "error"); return; }
  const btn = $("note-btn");
  try {
    await withBusy(btn, "Pinning…", async () => {
      const r = await callRealm("PostNote", [text]);
      input.value = "";
      $("note-count").textContent = "0";
      toast("Note pinned to the tavern wall.", "success", r.hash);
      switchView("wall");
    });
  } catch (e) { toast(e.message || String(e), "error"); }
}

/* ---------------- gnome card lookup (leaderboard) ---------------- */

async function lookupGnome(address) {
  const slot = $("gnome-card-slot");
  if (!slot) return;
  slot.innerHTML = '<div class="card"><div class="skeleton"></div></div>';
  try {
    const md = await qrender("gnome/" + address);
    const g = parseGnomeCard(md, address);
    if (!g) {
      slot.innerHTML = '<div class="card"><p class="empty-note">No gnome is registered for <code>' + esc(address) + "</code>.</p></div>";
      return;
    }
    const into = g.xp % XP_PER_LEVEL;
    slot.innerHTML =
      '<div class="card"><h2>🧙 ' + esc(g.name) + "</h2>" +
      '<div class="gnome-facts">' +
      '<span class="chip">⭐ Level ' + g.level + " · " + g.xp + " XP (" + into + "/" + XP_PER_LEVEL + " to next)</span>" +
      '<span class="chip coins">🪙 ' + g.coins + " coins</span>" +
      '<span class="chip">🍺 ' + g.servesToday + " serves today</span>" +
      '<span class="chip">📜 ' + g.totalServes + " lifetime serves</span>" +
      '<span class="chip">' + esc(shortAddr(g.address)) + "</span>" +
      "</div></div>";
    slot.scrollIntoView({ behavior: "smooth", block: "nearest" });
  } catch (e) {
    slot.innerHTML = '<div class="card"><p class="empty-note">The chain did not answer that lookup — try again in a moment.</p></div>';
  }
}

/* ---------------- view switching & wiring ---------------- */

function switchView(name) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + name));
}

function init() {
  try {
    const saved = localStorage.getItem("gt-claimed");
    if (saved) state.claimedLocal = JSON.parse(saved) || {};
  } catch (e) {}

  // gnome lookup slot under the leaderboard
  const lbCard = document.querySelector("#view-leaderboard .card");
  if (lbCard) {
    const wrap = document.createElement("div");
    wrap.innerHTML =
      '<form class="register-form" id="lookup-form">' +
      '<input id="lookup-addr" type="text" autocomplete="off" spellcheck="false" placeholder="Look up a gnome card by wallet address (g1…)">' +
      '<button class="btn btn-primary" type="submit">🔎 View card</button></form>';
    lbCard.appendChild(wrap);
    const slot = document.createElement("div");
    slot.id = "gnome-card-slot";
    document.getElementById("view-leaderboard").appendChild(slot);
    wrap.querySelector("#lookup-form").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const a = document.getElementById("lookup-addr").value.trim();
      if (/^g1[0-9a-z]+$/.test(a)) lookupGnome(a);
      else toast("That does not look like a Gno address (g1…).", "error");
    });
  }

  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => switchView(t.dataset.view)));

  $("refresh-btn").addEventListener("click", refreshChain);
  $("rpc-retry").addEventListener("click", refreshChain);
  $("connect-btn").addEventListener("click", connectWallet);
  $("feast-btn").addEventListener("click", (ev) => onFeast(ev.currentTarget));
  $("note-form").addEventListener("submit", onNote);
  $("note-input").addEventListener("input", (ev) => {
    $("note-count").textContent = String(ev.target.value.length);
  });

  document.addEventListener("click", (ev) => {
    const serve = ev.target.closest("[data-serve]");
    if (serve) { onServe(parseInt(serve.dataset.serve, 10), serve); return; }
    const claim = ev.target.closest("[data-claim]");
    if (claim) { onClaim(parseInt(claim.dataset.claim, 10), claim); }
  });

  updateWalletUI();
  initSceneLife();
  refreshChain();
  setInterval(() => { if (!document.hidden) refreshChain(); }, 45000);
}

document.addEventListener("DOMContentLoaded", init);
