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

const st = { q: "", mode: "hybrid", hits: [], recent: true, sel: null, count: 0, run: 0, abort: null, cur: null };

const el = {
  q: $("q"), form: $("form"), sheet: $("sheet"), status: $("status"), notice: $("notice"),
  count: $("count"), help: $("modehelp"), panel: $("panel"),
};
const modeInputs = [...document.querySelectorAll("input[name=mode]")];

const RING = '<svg viewBox="0 0 46 32" aria-hidden="true"><path d="M9 19C5 9 18 3 29 4.5c11 1.6 13.5 11 5 18.5C26 30 9 29 6.5 19c-.8-4 2.500-8 7-10.500"/></svg>';

function syncUrl() {
  const params = new URLSearchParams();
  if (st.q) params.set("q", st.q);
  if (st.mode !== "hybrid") params.set("mode", st.mode);
  if (st.sel != null) params.set("sel", st.sel);
  history.replaceState(null, "", `${location.pathname}${params.size ? "?" + params : ""}${location.hash}`);
}

function setNotice(html) {
  el.notice.hidden = !html;
  el.notice.innerHTML = html || "";
}

function commandBlock() {
  return `<div class="cmd"><code>${esc(CMD)}</code>
    <button type="button" class="btn" data-copy="${esc(CMD)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="1.5"/><path d="M5 15V5.5A1.5 1.5 0 0 1 6.5 4H15"/></svg><span>Copy</span></button></div>`;
}

function showEmptyIndex() {
  el.sheet.replaceChildren();
  el.q.disabled = true;
  modeInputs.forEach((i) => (i.disabled = true));
  el.status.textContent = "";
  setNotice(`<h2>Nothing indexed yet</h2>
    <p>Point snapfind at a folder of screenshots. It reads the text in each one, offline, and then you can search it here.</p>
    ${commandBlock()}
    <p style="margin-top:14px">Run it in a terminal, then reload this page.</p>`);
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
      ? (n) => `${n} result${n === 1 ? "" : "s"} in ${data.ms} ms`
      : (n) => `Newest ${n} of ${st.count} indexed`);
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

el.notice.addEventListener("click", (e) => {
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
el.q.addEventListener("input", () => { clearTimeout(debounce); debounce = setTimeout(search, 350); });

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

/* ---- start ---- */
async function init() {
  const p = new URLSearchParams(location.search);
  setMode(["hybrid", "semantic", "keyword"].includes(p.get("mode")) ? p.get("mode") : "hybrid", false);
  el.q.value = p.get("q") || "";
  st.sel = /^\d+$/.test(p.get("sel") || "") ? Number(p.get("sel")) : null;
  if (!token) return showError(new ApiError("auth"));
  try {
    const s = await (await api("/api/state")).json();
    st.count = s.count;
    if (s.count) tween(el.count, s.count, (n) => `${n} screenshot${n === 1 ? "" : "s"} indexed`);
    if (!s.count) return showEmptyIndex();
    search();
  } catch (e) { showError(e); }
}
init();
