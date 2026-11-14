"use strict";
// Celebrations: a separate, removable layer (he asked for livelier than the design system's calm default; the design system
// can drop this file and celebrate.css). Every celebration answers something he did: a concept the tutor
// just marked mastered, a finished block, a fully mastered lecture, or a 25/50/75/100% exam milestone.
// Motion runs once (~0.8 s). Under reduced motion only the message appears. Off switch: the command palette.

const celebrationsOn = () => readLocal("celebrate", true) !== false;
const calmMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

function celebrateCheck(cal) {
  if (!cal || calPreview()) return;
  const now = {};
  for (const e of cal.exams) now[e.course] = e.field.flatMap(l => l.concepts).filter(c => c.status.startsWith("mastered")).map(c => c.id);
  const seen = readLocal("celebrateSeen", null);
  writeLocal("celebrateSeen", now);
  if (!seen || !celebrationsOn()) return;  // the first read only sets the baseline
  const fresh = [];
  for (const e of cal.exams) {
    if (!seen[e.course]) continue;
    for (const id of now[e.course]) if (!seen[e.course].includes(id)) fresh.push({exam: e, id});
  }
  if (!fresh.length) return;
  const isFresh = (course, id) => fresh.some(f => f.exam.course === course && f.id === id);

  const lines = [];
  for (const f of fresh.slice(0, 3)) {
    const c = f.exam.field.flatMap(l => l.concepts).find(x => x.id === f.id);
    lines.push(`● ${f.id} ${prepShort(c?.title || "")} mastered`);
  }
  if (fresh.length > 3) lines.push(`and ${fresh.length - 3} more`);
  for (const e of cal.exams) {
    for (const l of e.field) {
      if (l.concepts.length && l.concepts.every(c => c.status.startsWith("mastered")) && l.concepts.some(c => isFresh(e.course, c.id)))
        lines.push(`${e.course_title} ${l.lec} fully mastered`);
    }
    const before = (seen[e.course] || []).length / Math.max(e.total, 1), after = e.mastered / Math.max(e.total, 1);
    const crossed = [1, .75, .5, .25].find(t => before < t && after >= t);
    if (crossed) lines.push(crossed === 1 ? `Every ${e.name} concept mastered` : `${Math.round(crossed * 100)}% of ${e.course_title} ${e.name} mastered`);
  }
  const today = cal.days.find(d => d.date === cal.today);
  const finished = (today?.blocks || []).filter(b => b.done && b.ids.some(id => isFresh(b.course, id)));
  const next = finished.length ? calNow()?.block : null;
  celebrateShow({title: finished.length ? "Block done" : lines.shift(), lines, finished: finished[0], next,
                 big: !!finished.length || lines.some(l => /fully|%|Every/.test(l))});
  for (const f of fresh) $$(`[data-mk="${CSS.escape(f.exam.course + ":" + f.id)}"]`).forEach(el => { el.classList.remove("pop"); void el.offsetWidth; el.classList.add("pop"); });
}

function celebrateShow({title, lines, finished, next, big}) {
  let box = $("#celebrate");
  if (!box) {
    box = document.createElement("section");
    box.id = "celebrate";
    box.setAttribute("role", "status");
    box.setAttribute("aria-live", "polite");
    document.body.append(box);
  }
  const blockLine = finished ? `${finished.course_title} ${finished.title} · ${finished.ids.length} concept${finished.ids.length > 1 ? "s" : ""}` : "";
  box.className = big ? "big" : "";
  box.innerHTML = `<p class="cel-title">${esc(title)}</p>${blockLine ? `<p>${esc(blockLine)}</p>` : ""}${lines.map(l => `<p>${esc(l)}</p>`).join("")}
    ${next ? `<p class="cel-next">Next: ${esc(next.course_title)} ${esc(next.title)}${next.detail ? " · " + esc(next.detail) : ""}</p>
      <div class="cel-actions"><button class="primary" data-cel-switch>${next.course === state.course ? "Start next block" : "Switch"}</button><button class="text-button" data-cel-close>Later</button></div>`
      : `<button class="icon cel-close" data-cel-close aria-label="Dismiss">×</button>`}`;
  box.hidden = false;
  $("[data-cel-switch]", box)?.addEventListener("click", () => { box.hidden = true; safeAction(() => calStart(next))(); });
  $("[data-cel-close]", box)?.addEventListener("click", () => { box.hidden = true; });
  clearTimeout(box._t);
  if (!next) box._t = setTimeout(() => { box.hidden = true; }, 7000);
  if (big && !calmMotion()) celebrateBurst(box);
}

function celebrateBurst(box) {
  $$(".cel-burst").forEach(n => n.remove());
  const r = box.getBoundingClientRect(), layer = document.createElement("div");
  layer.className = "cel-burst";
  layer.setAttribute("aria-hidden", "true");
  layer.style.left = `${r.left + 28}px`;
  layer.style.top = `${r.top + 22}px`;
  const shapes = ["●", "◆", "○", "●", "◆"];
  for (let i = 0; i < 18; i++) {
    const s = document.createElement("span"), a = (i / 18) * Math.PI * 2, d = 46 + (i % 3) * 22;
    s.textContent = shapes[i % shapes.length];
    s.style.setProperty("--dx", `${Math.cos(a) * d}px`);
    s.style.setProperty("--dy", `${Math.sin(a) * d}px`);
    s.style.animationDelay = `${(i % 4) * 25}ms`;
    if (i % 3 === 0) s.className = "acc";
    layer.append(s);
  }
  document.body.append(layer);
  setTimeout(() => layer.remove(), 1100);
}

function toggleCelebrations() {
  const on = !celebrationsOn();
  writeLocal("celebrate", on);
  announce(on ? "Celebrations on." : "Celebrations off.");
}
