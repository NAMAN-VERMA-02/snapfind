// A small guided tour: a spotlight on the real element and a callout anchored next to it.
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const wide = () => matchMedia("(min-width: 861px)").matches;
const GAP = 14;

export function createTour({ onFocus, onEnd }) {
  let steps = [], i = 0, isOpen = false, before = null, raf = 0;
  const veil = document.createElement("div");
  veil.className = "tour-veil";
  const spot = document.createElement("div");
  spot.className = "tour-spot";
  const pop = document.createElement("div");
  pop.className = "tour-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-modal", "true");
  pop.setAttribute("aria-labelledby", "tour-title");
  pop.setAttribute("aria-describedby", "tour-body");
  pop.innerHTML = `<p class="sr" id="tour-count"></p>
    <h2 id="tour-title"></h2><p id="tour-body"></p>
    <div class="tour-foot"><span class="tour-dots" aria-hidden="true"></span>
      <span class="tour-btns"><button type="button" class="btn" data-a="skip">Skip</button>
      <button type="button" class="btn" data-a="back">Back</button>
      <button type="button" class="btn solid" data-a="next">Next</button></span></div>`;
  const $ = (s) => pop.querySelector(s);

  const live = () => steps.map((s, n) => (s.target() ? n : -1)).filter((n) => n >= 0);

  async function show(n, dir = 1) {
    const s = steps[n];
    if (s.before) await s.before();
    // a step whose element is not on the page (no results yet, say) is skipped
    if (!s.target()) {
      const ok = live().filter((m) => (dir > 0 ? m > n : m < n));
      if (!ok.length) return end(true);
      return show(dir > 0 ? ok[0] : ok[ok.length - 1], dir);
    }
    i = n;
    const at = live();
    $("#tour-title").textContent = s.title;
    $("#tour-body").innerHTML = s.html || esc(s.body);
    $("#tour-count").textContent = `Step ${at.indexOf(n) + 1} of ${at.length}`;
    $(".tour-dots").innerHTML = at.map((m) => `<i class="${m === n ? "on" : ""}"></i>`).join("");
    const first = n === at[0], last = n === at[at.length - 1];
    $('[data-a="back"]').hidden = first || !!s.action;
    $('[data-a="skip"]').hidden = last && !s.action;
    const next = $('[data-a="next"]');
    next.querySelector("span")?.remove();
    next.textContent = s.action ? s.action.label : last ? "Done" : "Next";
    const t = s.target();
    t.scrollIntoView({ block: wide() ? "nearest" : "start", behavior: "instant" });
    // phone: leave room for the sticky header above and the docked callout below
    if (!wide() && !t.closest(".panel")) scrollBy({ top: -(document.querySelector(".top").offsetHeight + 12), behavior: "instant" });
    onFocus(t);
    pop.dataset.cat = t.closest("[data-cat]")?.dataset.cat || "control";
    place();
    next.focus({ preventScroll: true });
  }

  function place() {
    const t = steps[i]?.target();
    if (!t) return;
    const r = t.getBoundingClientRect();
    const pad = 6;
    spot.style.borderRadius = getComputedStyle(t).borderRadius; // same shape as the target
    Object.assign(spot.style, {
      left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px`,
    });
    if (!wide()) {
      pop.classList.add("docked");
      pop.style.left = pop.style.top = "";
      return;
    }
    pop.classList.remove("docked");
    const pw = pop.offsetWidth, ph = pop.offsetHeight, vw = innerWidth, vh = innerHeight;
    const clampX = (x) => Math.max(12, Math.min(x, vw - pw - 12));
    const clampY = (y) => Math.max(12, Math.min(y, vh - ph - 12));
    let x, y;
    if (r.bottom + GAP + ph <= vh - 12) { x = clampX(r.left); y = r.bottom + pad + GAP; }
    else if (r.top - GAP - ph >= 12) { x = clampX(r.left); y = r.top - pad - GAP - ph; }
    else if (r.right + GAP + pw <= vw - 12) { x = r.right + pad + GAP; y = clampY(r.top); }
    else if (r.left - GAP - pw >= 12) { x = r.left - pad - GAP - pw; y = clampY(r.top); }
    else { x = clampX(r.left); y = clampY(vh - ph - 12); } // nowhere clear: the lower edge
    pop.style.left = `${x}px`;
    pop.style.top = `${y}px`;
  }

  const again = () => { if (isOpen && !raf) raf = requestAnimationFrame(() => { raf = 0; place(); }); };

  function go(d) {
    const at = live();
    const to = at[at.indexOf(i) + d];
    if (to === undefined) return d > 0 ? end(true) : undefined;
    return show(to, d);
  }

  function key(e) {
    if (!isOpen) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); end(true); }
    else if (["ArrowRight", "ArrowDown"].includes(e.key)) { e.preventDefault(); act("next"); }
    else if (["ArrowLeft", "ArrowUp"].includes(e.key)) { e.preventDefault(); go(-1); }
    else if (e.key === "Tab") {
      const b = [...pop.querySelectorAll("button:not([hidden])")];
      const k = b.indexOf(document.activeElement);
      e.preventDefault();
      b[(k + (e.shiftKey ? -1 : 1) + b.length) % b.length].focus();
    }
  }

  async function act(a) {
    const s = steps[i];
    if (a === "skip") return end(true);
    if (a === "back") return go(-1);
    if (s.action) { // e.g. "Load demo data": do it, then the tour carries on
      const btn = $('[data-a="next"]');
      btn.disabled = true;
      try { await s.action.run(); } finally { btn.disabled = false; }
      return;
    }
    return go(1);
  }
  pop.addEventListener("click", (e) => { const b = e.target.closest("[data-a]"); if (b) act(b.dataset.a); });

  function end(seen) {
    if (!isOpen) return;
    isOpen = false;
    veil.remove(); spot.remove(); pop.remove();
    document.removeEventListener("keydown", key, true);
    removeEventListener("resize", again);
    removeEventListener("scroll", again, true);
    onEnd(seen);
    before?.focus?.({ preventScroll: true });
  }

  return {
    get open() { return isOpen; },
    end,
    async start(list, startAt = 0) {
      if (isOpen) end(false);
      steps = list;
      before = document.activeElement;
      isOpen = true;
      document.body.append(veil, spot, pop);
      document.addEventListener("keydown", key, true);
      addEventListener("resize", again);
      addEventListener("scroll", again, true);
      await show(startAt);
    },
  };
}
