// Hover that feels like an object: frames tilt a couple of degrees and catch a light that follows
// the pointer; buttons lean toward the cursor. Only for a real mouse and with motion allowed.
const mouse = matchMedia("(hover: hover) and (pointer: fine)");
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const TILT = 4; // degrees across the whole width, so at most 2 either way
const PULL = 3; // px a button leans toward the cursor

export function physical() {
  let raf = 0, last = null;

  const apply = () => {
    raf = 0;
    const { t, x, y } = last;
    const r = t.getBoundingClientRect();
    const px = (x - r.left) / r.width, py = (y - r.top) / r.height;
    if (t.classList.contains("frame")) {
      t.style.setProperty("--mx", `${px * 100}%`);
      t.style.setProperty("--my", `${py * 100}%`);
      t.style.setProperty("--ry", `${(px - 0.5) * TILT}deg`);
      t.style.setProperty("--rx", `${(0.5 - py) * TILT}deg`);
    } else {
      t.style.setProperty("--bx", `${(px - 0.5) * 2 * PULL}px`);
      t.style.setProperty("--by", `${(py - 0.5) * 2 * PULL}px`);
    }
  };

  document.addEventListener("pointermove", (e) => {
    if (!mouse.matches || calm.matches || e.pointerType !== "mouse") return;
    const t = e.target.closest(".frame:not(.ghost), .btn:not(:disabled), .icon-btn, .totop");
    if (!t) return;
    last = { t, x: e.clientX, y: e.clientY };
    if (!raf) raf = requestAnimationFrame(apply);
  }, { passive: true });

  // On leave the vars go back to rest and the CSS spring carries it home.
  document.addEventListener("pointerout", (e) => {
    const t = e.target.closest?.(".frame, .btn, .icon-btn, .totop");
    if (!t || t.contains(e.relatedTarget)) return;
    for (const v of ["--mx", "--my", "--rx", "--ry", "--bx", "--by"]) t.style.removeProperty(v);
  }, { passive: true });
}
