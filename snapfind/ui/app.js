import { createTour } from "/tour.js";
import { physical } from "/motion.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const marked = (s) => esc(s).replaceAll("\x02", "<mark>").replaceAll("\x03", "</mark>");

const HELP = {
  hybrid: "Words and meaning, fused. The default.",
  semantic: "Meaning only. Finds paraphrases.",
  keyword: "Exact words, plus month names for dates.",
};
const ANIMATED = 12; // frames that develop in; the rest just appear
const CMD = "snapfind index <folder>";

const token = (() => {
  const m = location.hash.match(/t=([\w-]+)/);
  try {
    if (m) sessionStorage.setItem("sf-token", m[1]);
    return m ? m[1] : sessionStorage.getItem("sf-token") || "";
  } catch { return m ? m[1] : ""; }
})();

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const EASE = "cubic-bezier(.16, 1, .3, 1)";

// Count a number up (or down) over ~400ms; under reduced motion it is set directly.
function tween(node, to, fmt) {
  cancelAnimationFrame(node._raf);
  clearTimeout(node._end);
  const from = node._v ?? 0;
  node._v = to;
  if (reduced() || from === to) { node.textContent = fmt(to); return; }
  node._end = setTimeout(() => { cancelAnimationFrame(node._raf); node.textContent = fmt(to); }, 450); // rAF can stall in a hidden tab
  const t0 = performance.now();
  const step = (now) => {
    const k = Math.min((now - t0) / 400, 1);
    node.textContent = fmt(Math.round(from + (to - from) * (1 - (1 - k) ** 3)));
    if (k < 1) node._raf = requestAnimationFrame(step);
  };
  node._raf = requestAnimationFrame(step);
}

// Swap the DOM inside a View Transition when the browser has them.
function swap(fn, vt) {
  if (!(vt && document.startViewTransition && !reduced())) return void fn();
  let ran = false;
  const once = () => { if (!ran) { ran = true; fn(); } };
  const t = document.startViewTransition(once);
  // a page that isn't painting never starts the transition: don't wait on it
  return Promise.race([t.updateCallbackDone.catch(() => {}), new Promise((r) => setTimeout(() => { once(); r(); }, 300))]);
}

// FLIP: frames that stay in the results slide from their old place to the new one.
function frameRects() {
  return new Map([...el.sheet.querySelectorAll(".frame[data-id]")].map((b) => [b.dataset.id, b.getBoundingClientRect()]));
}
function flip(before) {
  if (reduced() || !before.size) return;
  el.sheet.querySelectorAll(".frame[data-id]").forEach((b) => {
    const o = before.get(b.dataset.id);
    if (!o) return;
    const n = b.getBoundingClientRect();
    const dx = o.left - n.left, dy = o.top - n.top;
    if (!dx && !dy) return;
    b.style.willChange = "transform";
    b.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 220, easing: EASE })
      .finished.catch(() => {}).finally(() => (b.style.willChange = ""));
  });
}

// Fallback for browsers without scroll-driven animations: frames below the fold fade up as they arrive.
function observeReveals() {
  if (reduced() || CSS.supports("animation-timeline: view()")) return;
  const io = new IntersectionObserver((entries) => entries.forEach((e) => {
    if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); }
  }), { rootMargin: "0px 0px -40px 0px" });
  el.sheet.querySelectorAll(".cell").forEach((c) => {
    if (c.getBoundingClientRect().top > innerHeight) { c.classList.add("rv"); io.observe(c); }
  });
}

class ApiError extends Error {}

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { "X-Token": token, ...(opts.headers || {}) } });
  if (res.status === 403) throw new ApiError("auth");
  if (!res.ok) throw new ApiError((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  return res;
}

const blobs = new Map();
async function blobUrl(path) {
  if (!blobs.has(path)) blobs.set(path, api(path).then((r) => r.blob()).then((b) => URL.createObjectURL(b)));
  return blobs.get(path);
}

const st = { demo: false, typing: false, q: "", mode: "hybrid", hits: [], recent: true, sel: null, count: 0, run: 0, abort: null, cur: null };

const el = {
  q: $("q"), form: $("form"), sheet: $("sheet"), status: $("status"), notice: $("notice"),
  count: $("count"), help: $("modehelp"), panel: $("panel"),
};
const modeInputs = [...document.querySelectorAll("input[name=mode]")];

const RING = '<svg viewBox="0 0 46 32" aria-hidden="true"><path transform="translate(3 0)" d="M9 19C5 9 18 3 29 4.5c11 1.6 13.5 11 5 18.5C26 30 9 29 6.5 19c-.8-4 2.500-8 7-10.500"/></svg>';

function syncUrl() {
  const params = new URLSearchParams();
  if (st.q) params.set("q", st.q);
  if (st.mode !== "hybrid") params.set("mode", st.mode);
  if (st.sel != null) params.set("sel", st.sel);
  history.replaceState(null, "", `${location.pathname}${params.size ? "?" + params : ""}${location.hash}`);
}

/* ---- focus mode: what you are using comes forward, the rest steps back ---- */
const finderBlock = document.querySelector(".finder");
const resultsBlock = $("main");
let focusSrc = null;

function focusOn(active, { near = [], src } = {}) {
  clearFocus(true);
  focusSrc = src;
  document.body.classList.add("is-focus");
  active?.classList.add("is-active");
  near.forEach((n) => n.classList.add("is-near"));
}
function clearFocus(quiet) {
  focusSrc = null;
  document.body.classList.remove("is-focus");
  document.querySelectorAll(".is-active, .is-near").forEach((n) => n.classList.remove("is-active", "is-near"));
  return quiet;
}
function syncFocus() {
  if (tour.open) return;
  const panelOpen = !el.panel.hidden && !el.panel.classList.contains("out");
  if (panelOpen) focusOn(el.panel, { near: [resultsBlock], src: "panel" });
  else if (st.typing && document.activeElement === el.q && el.q.value.trim()) focusOn(finderBlock, { near: [resultsBlock], src: "search" });
  else clearFocus();
}
// Clicking the dimmed part of the page ends focus mode (tour steps keep it until they end).
document.addEventListener("pointerdown", (e) => {
  if (!focusSrc || focusSrc === "tour" || e.target.closest(".is-active, .is-near, .top, .demo-banner, .tour-pop, .totop")) return;
  if (focusSrc === "panel") closePanel(); else el.q.blur();
});

/* ---- tour ---- */
const SEEN = "snapfind-tour-seen";
const seen = () => { try { return localStorage.getItem(SEEN) === "1"; } catch { return true; } };
const tour = createTour({
  onFocus: (t) => focusOn(t.closest(".block"), { src: "tour" }),
  onEnd: (done) => {
    if (done) try { localStorage.setItem(SEEN, "1"); } catch { /* private mode: just show it again next time */ }
    if (tourOpenedPanel && !el.panel.hidden) closePanel();
    tourOpenedPanel = false;
    clearFocus();
    syncFocus();
  },
});
let tourOpenedPanel = false;
const wait = (ms) => new Promise((r) => setTimeout(r, reduced() ? 0 : ms));

function tourSteps() {
  const useIt = {
    target: () => $("help"), title: "Use it on your own screenshots",
    html: `Run <span class="mono">${esc(CMD)}</span> once, then <span class="mono">snapfind ui</span>. Everything stays on this machine.`,
  };
  if (!st.count) {
    return [{
      target: () => document.querySelector("#notice .btn.solid") || el.notice, title: "Start with demo data?",
      body: "It loads 24 made-up screenshots into a temporary folder, so you can try a search before indexing your own. Nothing is saved.",
      action: { label: "Load demo data", run: async () => { await startDemo(); tour.start(tourSteps()); } },
    }, useIt];
  }
  return [
    { target: () => el.q, title: "Type what you remember", body: "Words from the screenshot, or a rough idea of it. A month name such as december also matches the date." },
    { target: () => $("modes"), title: "Pick how results are ranked", body: "Hybrid mixes exact words with meaning. Semantic finds paraphrases. Keyword wants the exact words." },
    { target: () => el.sheet.querySelector(".frame[data-i]"), title: "Each result is a frame", body: "Matched words are marked in red, and frame 1 is the best match. Click a frame, or press Enter on it." },
    {
      target: () => (st.hits.length ? $("p-actions") : null), title: "Copy the path or open the folder",
      body: "Copy path puts the file's location on your clipboard. Open folder shows it in Explorer. The full text found in the screenshot is below.",
      before: async () => { if (el.panel.hidden && st.hits.length) { tourOpenedPanel = true; select(0); await wait(300); } },
    },
    { target: () => document.querySelector(".results > .block-head"), title: "Keep your hands on the keyboard", body: "/ jumps to search. Arrow keys move between frames, Enter opens one, Esc closes the panel." },
    useIt,
  ];
}
$("help").addEventListener("click", () => tour.start(tourSteps()));

function setNotice(html) {
  el.notice.hidden = !html;
  el.notice.innerHTML = html || "";
}

function commandBlock() {
  return `<div class="cmd"><code>${esc(CMD)}</code>
    <button type="button" class="btn" data-copy="${esc(CMD)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="1.5"/><path d="M5 15V5.5A1.5 1.5 0 0 1 6.5 4H15"/></svg><span>Copy</span></button></div>`;
}

const ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';

function showEmptyIndex() {
  el.sheet.replaceChildren();
  el.q.disabled = true;
  modeInputs.forEach((m) => (m.disabled = true));
  el.status.textContent = "";
  setNotice(`<h2>Nothing indexed yet</h2>
    <p>snapfind reads the text in each screenshot, offline, so you can search it here. Try it on demo data first, or index your own Screenshots folder.</p>
    <div class="empty-actions">
      <button type="button" class="btn solid" id="demo-go"><span>Try it with demo data</span><i class="spin" aria-hidden="true"></i></button>
      <button type="button" class="btn" id="index-go"><span>Index my Screenshots folder</span></button>
    </div>
    <div class="idx" id="idx" hidden>
      <p id="idx-text" role="status" aria-live="polite">Starting…</p>
      <progress id="idx-bar" max="1" value="0" aria-label="Indexing progress"></progress>
      <button type="button" class="btn" id="idx-cancel">Cancel</button>
    </div>
    <p class="idx-err" id="idx-err" role="alert" hidden></p>
    <p class="or">Or index a folder yourself, then reload:</p>
    ${commandBlock()}`);
}

const post = (path, body = {}) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function startDemo() {
  await post("/api/demo");
  await boot();
}

async function pollIndex() {
  const txt = $("idx-text"), bar = $("idx-bar");
  if (!txt) return; // the page moved on
  const s = await (await api("/api/index/status")).json();
  if (s.state === "running") {
    txt.textContent = s.total ? `${s.done} of ${s.total}` : "Looking for screenshots…";
    bar.max = s.total || 1;
    bar.value = s.done;
    return setTimeout(() => pollIndex().catch(showError), 600);
  }
  if (s.state === "error") {
    $("idx").hidden = true;
    $("index-go").disabled = false;
    $("idx-err").hidden = false;
    $("idx-err").textContent = `Indexing stopped: ${s.error}`;
    return;
  }
  await boot(); // done or cancelled: show whatever was indexed
}

async function startIndex() {
  const btn = $("index-go");
  $("idx-err").hidden = true;
  btn.disabled = true;
  try {
    await post("/api/index");
  } catch (e) {
    btn.disabled = false;
    $("idx-err").hidden = false;
    $("idx-err").textContent = e.message === "auth" ? "The access token is out of date." : e.message;
    return;
  }
  $("idx").hidden = false;
  pollIndex().catch(showError);
}

function showError(e) {
  el.sheet.replaceChildren();
  el.status.textContent = "";
  if (e instanceof ApiError && e.message === "auth") {
    setNotice(`<h2>This page can't talk to snapfind</h2>
      <p>The access token is missing or out of date. Stop <span class="mono">snapfind ui</span>, start it again and open the address it prints.</p>`);
  } else if (e instanceof ApiError) {
    setNotice(`<h2>The search failed</h2><p>${esc(e.message)}. Try again, or restart <span class="mono">snapfind ui</span> if it keeps happening.</p>`);
  } else {
    setNotice(`<h2>snapfind isn't running</h2>
      <p>The server stopped answering. Start it again with <span class="mono">snapfind ui</span> and open the address it prints.</p>`);
  }
}

function ghosts() {
  el.sheet.innerHTML = Array.from({ length: 8 }, () =>
    `<div class="cell"><div class="frame ghost"><div class="mat"></div><div class="bar"></div><div class="bar"></div></div></div>`).join("");
}

function frameHtml(h, i) {
  const ring = i === 0 && !st.recent ? RING : "";
  return `<div class="cell" role="listitem"><button type="button" class="frame" data-i="${i}" data-id="${h.id}" tabindex="${i === 0 ? 0 : -1}" aria-pressed="false">
    <div class="mat"><img alt="" decoding="async"></div>
    <div class="meta"><span class="no">${i + 1}${ring}</span><span class="fname mono" title="${esc(h.path)}">${esc(h.name)}</span><span class="fdate mono">${h.date}</span></div>
    <p class="snip">${marked(h.snippet)}</p></button></div>`;
}

async function reveal(img, url, i) {
  img.src = url;
  try { await img.decode(); } catch { /* broken image: leave the mat empty */ }
  img.classList.add("on");
  if (i < ANIMATED) { img.style.setProperty("--i", i); img.classList.add("dev"); }
}

async function render(hits, run, vt) {
  const before = frameRects();
  await swap(() => {
    st.hits = hits;
    el.sheet.classList.remove("busy");
    el.sheet.innerHTML = hits.map(frameHtml).join("");
  }, vt);
  if (!vt) flip(before);
  observeReveals();
  const imgs = [...el.sheet.querySelectorAll("img")];
  const urls = hits.map((h) => blobUrl(`/api/thumb?id=${h.id}`).catch(() => null));
  // Wait briefly for the first frames so they develop together, in order.
  await Promise.race([Promise.allSettled(urls.slice(0, ANIMATED)), new Promise((r) => setTimeout(r, 1200))]);
  if (run !== st.run) return;
  urls.forEach((p, i) => p.then((u) => { if (u && run === st.run) reveal(imgs[i], u, i); }));
  if (st.sel != null) {
    const i = hits.findIndex((h) => h.id === st.sel);
    if (i >= 0 && el.panel.hidden) select(i); // reload keeps the open frame
    else markSelected();
  }
}

function markSelected() {
  el.sheet.querySelectorAll(".frame").forEach((b) => {
    b.setAttribute("aria-pressed", String(st.hits[b.dataset.i]?.id === st.sel));
  });
}

let viaTransition = false;
async function search() {
  const q = el.q.value.trim();
  st.q = q;
  const run = ++st.run;
  st.abort?.abort();
  st.abort = new AbortController();
  syncUrl();
  setNotice("");
  const vt = viaTransition || !el.notice.hidden;
  viaTransition = false;
  el.status.textContent = "Searching…";
  if (el.sheet.querySelector(".frame[data-i]")) el.sheet.classList.add("busy");
  else ghosts();
  try {
    const res = await api(q ? `/api/search?mode=${st.mode}&q=${encodeURIComponent(q)}` : "/api/recent",
      { signal: st.abort.signal });
    const data = await res.json();
    if (run !== st.run) return;
    st.recent = !q;
    if (!data.hits.length) return noResults(q);
    tween(el.status, data.hits.length, q
      ? (n) => `${n} in ${data.ms} ms`
      : (n) => `Newest ${n} of ${st.count}`);
    await render(data.hits, run, vt);
  } catch (e) {
    if (e.name !== "AbortError") showError(e);
  }
}

function noResults(q) {
  el.sheet.classList.remove("busy");
  el.status.textContent = "0 results";
  el.status._v = 0;
  const tip = st.mode !== "semantic"
    ? `<p>Keyword matching needs the words to be in the screenshot. Semantic mode matches on meaning, so it can find a screenshot that says something similar.</p>
       <button type="button" class="btn solid" data-mode="semantic">Try semantic mode</button>`
    : `<p>Try fewer or different words. If the screenshot should be there, index its folder with <span class="mono">${esc(CMD)}</span>.</p>`;
  swap(() => {
    el.sheet.replaceChildren();
    setNotice(`<h2>Nothing matches “${esc(q)}”</h2>${tip}`);
  }, true);
}

/* ---- side panel ---- */
async function select(i) {
  const h = st.hits[i];
  if (!h) return;
  st.sel = h.id;
  st.cur = h;
  syncUrl();
  markSelected();
  clearTimeout(panelTimer);
  el.panel.classList.remove("out");
  el.panel.hidden = false;
  syncFocus();
  $("p-name").textContent = h.name;
  $("p-path").textContent = h.path;
  $("p-date").textContent = h.date;
  $("p-copies-row").hidden = !h.copies.length;
  $("p-copies").textContent = h.copies.join("\n");
  $("p-text").textContent = "";
  $("p-flash").textContent = "";
  $("p-flash").className = "flash";
  $("p-viewer").innerHTML = '<span class="wait">Loading…</span>';
  const id = h.id;
  try {
    const [item, url] = await Promise.all([
      api(`/api/item?id=${id}&q=${encodeURIComponent(st.q)}`).then((r) => r.json()),
      blobUrl(`/api/image?id=${id}`),
    ]);
    if (st.sel !== id) return;
    $("p-viewer").innerHTML = `<img class="fresh" alt="Screenshot ${esc(h.name)}" src="${url}">`;
    $("p-text").innerHTML = item.text.trim() ? marked(item.text) : "No text was found in this screenshot.";
  } catch (e) {
    if (st.sel !== id) return;
    $("p-viewer").innerHTML = `<span class="wait">${e instanceof ApiError && e.message === "auth" ? "The access token is out of date." : "Couldn't load this image. It may have been moved or deleted."}</span>`;
  }
}

let panelTimer;
function closePanel() {
  const b = el.sheet.querySelector('[aria-pressed="true"]');
  st.sel = null;
  syncUrl();
  if (reduced()) el.panel.hidden = true;
  else { // leaves faster than it arrives
    el.panel.classList.add("out");
    panelTimer = setTimeout(() => { el.panel.hidden = true; el.panel.classList.remove("out"); }, 120);
  }
  markSelected();
  syncFocus();
  b?.focus();
}

let flashTimer, flashTimer2;
function flash(msg, err = false) {
  const f = $("p-flash");
  f.textContent = msg;
  f.className = "flash";
  f.classList.toggle("err", err);
  void f.offsetWidth; // restart the rise-in
  f.classList.add("show");
  clearTimeout(flashTimer);
  clearTimeout(flashTimer2);
  flashTimer = setTimeout(() => f.classList.add("fade"), 3000);
  flashTimer2 = setTimeout(() => { f.textContent = ""; f.className = "flash"; }, 3300);
}

async function copyText(text, setLabel) {
  try {
    await navigator.clipboard.writeText(text);
    setLabel("Copied");
  } catch { setLabel("Copy failed"); }
}

$("p-copy").addEventListener("click", () => {
  const h = st.cur;
  if (h) copyText(h.path, (m) => flash(m === "Copied" ? "Path copied" : "Couldn't copy. Select the path and copy it by hand.", m !== "Copied"));
});

$("p-open").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.classList.add("loading");
  try {
    await api("/api/open", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: st.sel }) });
    flash("Opened in Explorer");
  } catch (err) {
    flash(err.message === "auth" ? "The access token is out of date." : `Couldn't open the folder: ${err.message}`, true);
  } finally { btn.disabled = false; btn.classList.remove("loading"); }
});
$("p-close").addEventListener("click", closePanel);

/* ---- events ---- */
el.sheet.addEventListener("click", (e) => {
  const b = e.target.closest(".frame[data-i]");
  if (b) select(Number(b.dataset.i));
});

el.sheet.addEventListener("keydown", (e) => {
  const b = e.target.closest(".frame[data-i]");
  if (!b) return;
  const all = [...el.sheet.querySelectorAll(".frame[data-i]")];
  const top = all[0].offsetTop;
  const cols = all.filter((x) => x.offsetTop === top).length || 1;
  const i = all.indexOf(b);
  const to = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + cols, ArrowUp: i - cols, Home: 0, End: all.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  if (to < 0 && e.key === "ArrowUp") return el.q.focus();
  const next = all[Math.min(Math.max(to, 0), all.length - 1)];
  all.forEach((x) => (x.tabIndex = -1));
  next.tabIndex = 0;
  next.focus();
});

el.notice.addEventListener("click", async (e) => {
  const go = e.target.closest("#demo-go, #index-go, #idx-cancel");
  if (go?.id === "demo-go") {
    go.disabled = true;
    go.classList.add("loading");
    try { await startDemo(); } catch (err) { showError(err); }
    return;
  }
  if (go?.id === "index-go") return startIndex();
  if (go?.id === "idx-cancel") { go.disabled = true; return void post("/api/index/cancel"); }
  const c = e.target.closest("[data-copy]");
  if (c) copyText(c.dataset.copy, (m) => (c.querySelector("span").textContent = m));
  const m = e.target.closest("[data-mode]");
  if (m) setMode(m.dataset.mode, true);
});

function setMode(mode, run) {
  st.mode = mode;
  viaTransition = run;
  modeInputs.forEach((i) => (i.checked = i.value === mode));
  el.help.textContent = HELP[mode];
  if (run) search();
}
modeInputs.forEach((i) => i.addEventListener("change", () => setMode(i.value, true)));

el.form.addEventListener("submit", (e) => { e.preventDefault(); clearTimeout(debounce); search(); });
let debounce;
el.q.addEventListener("input", () => { st.typing = true; syncFocus(); clearTimeout(debounce); debounce = setTimeout(search, 350); });
el.q.addEventListener("blur", () => { st.typing = false; syncFocus(); });

document.addEventListener("keydown", (e) => {
  const typing = e.target.matches("input[type=search]");
  if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    el.q.focus();
    el.q.select();
  } else if (e.key === "Escape") {
    if (!el.panel.hidden) closePanel();
    else if (typing && el.q.value) { el.q.value = ""; search(); }
  } else if (e.key === "ArrowDown" && typing) {
    const first = el.sheet.querySelector(".frame[data-i]");
    if (first) { e.preventDefault(); first.focus(); }
  }
});

/* ---- scroll: header hairline and back-to-top (passive, one rAF per frame) ---- */
const header = document.querySelector(".top");
const toTop = $("totop");
let ticking = false;
addEventListener("scroll", () => {
  if (ticking) return;
  ticking = true;
  requestAnimationFrame(() => {
    header.classList.toggle("scrolled", scrollY > 8);
    toTop.classList.toggle("show", scrollY > 600);
    ticking = false;
  });
}, { passive: true });
toTop.addEventListener("click", () => {
  scrollTo({ top: 0, behavior: reduced() ? "auto" : "smooth" });
  el.q.focus({ preventScroll: true });
});

/* ---- welcome hero: only before there is real data, or in demo ---- */
function hero(s) {
  const h = $("hero"), a = $("hero-a"), b = $("hero-b");
  h.hidden = !!s.count && !s.demo;
  a.disabled = false;
  a.classList.remove("loading");
  a.querySelector("span").textContent = s.demo ? "Search the demo" : "Try it with demo data";
  b.querySelector("span").textContent = s.demo ? "Use my data" : "Index my Screenshots folder";
  $("hero-line").textContent = s.demo
    ? "24 sample screenshots are loaded. Search them the way you would search your own."
    : "Find any screenshot by the words in it. Offline, on your own PC.";
}
$("hero-a").addEventListener("click", async (e) => {
  const a = e.currentTarget;
  if (st.demo) {
    if (!el.q.value) el.q.value = "train ticket december";
    el.q.focus();
    return search();
  }
  a.disabled = true;
  a.classList.add("loading");
  try { await startDemo(); } catch (err) { showError(err); }
});
$("hero-b").addEventListener("click", () => {
  if (st.demo) return $("use-mine").click();
  startIndex();
  $("idx")?.scrollIntoView({ behavior: reduced() ? "auto" : "smooth", block: "center" });
});

/* ---- start ---- */
async function boot() {
  const s = await (await api("/api/state")).json();
  st.count = s.count;
  st.demo = s.demo;
  $("demo-banner").hidden = !s.demo;
  hero(s);
  if (s.count) tween(el.count, s.count, (n) => `${n} screenshot${n === 1 ? "" : "s"} indexed`);
  else el.count.textContent = "";
  el.q.disabled = false;
  modeInputs.forEach((m) => (m.disabled = false));
  if (!s.count) return showEmptyIndex();
  setNotice("");
  search();
}

$("use-mine").addEventListener("click", () => {
  const list = tourSteps();
  tour.start(list, list.length - 1);
});

async function init() {
  const p = new URLSearchParams(location.search);
  setMode(["hybrid", "semantic", "keyword"].includes(p.get("mode")) ? p.get("mode") : "hybrid", false);
  el.q.value = p.get("q") || "";
  st.sel = /^\d+$/.test(p.get("sel") || "") ? Number(p.get("sel")) : null;
  if (!token) return showError(new ApiError("auth"));
  try {
    await boot();
    if (p.get("tour") !== "off" && !seen()) setTimeout(() => tour.start(tourSteps()), 900);
  } catch (e) { showError(e); }
}
physical();
init();
