"use strict";
// Exam sheet panel, docked on the right while he works: whatever he'd have in this course's next exam, as Canvas
// describes it (tools/exam_aids.py → /api/aids/<course>).
// - provided: the instructor's formula sheet, page by page (zoom, enlarge, other versions)
// - own: his own sheet (courses/<c>/cheatsheet.md), side by side, with how much of the paper each side uses
// - none: says it's closed book, so practice matches the exam
// Shared globals from app.js: state, $, $$, esc, api, icon, renderMarkdown, openLightbox, readLocal, writeLocal,
// announce, showError.
(() => {
const panel = $("#sheet"), toggle = $("#btn-sheet");
if (!panel || !toggle) return;
const wide = matchMedia("(min-width: 1101px)");
const LABEL = {provided: "Formula sheet", both: "Formula sheet", own: "Your sheet", none: "No sheet", unknown: "Exam aids"};
const PAPER = {"8.5×11": [816, 1056], "A4": [794, 1123], "3×5 card": [480, 288], "4×6 card": [576, 384], "5×8 card": [768, 480],
               "index card": [480, 288]};
const MARGIN = 20, PRINT_PX = 10.5;  // about 8 pt: small, careful handwriting

let aids = null, course = null, pane = "formula", side = 0, editing = false, picked = {}, fits = [];
let zoom = readLocal("sheet-zoom", 1), saveTimer = null, fitTimer = null, busy = "", footMsg = "", needsLogin = false;

const isOpen = () => {
  const v = readLocal("sheet-open:" + course, null);
  return v === null ? wide.matches && ["provided", "own", "both"].includes(aids?.mode) : v;
};
const shown = () => !!(state.course && state.view === "session" && aids?.applies && aids.course === state.course);
const date = iso => { const d = iso ? new Date(iso.length === 10 ? iso + "T12:00:00" : iso) : null;
  return d && !isNaN(d) ? d.toLocaleDateString([], {weekday: "short", month: "short", day: "numeric"}) : ""; };
const when = iso => { const d = iso ? new Date(iso) : null;
  return d && !isNaN(d) ? d.toLocaleString([], {month: "short", day: "numeric", hour: "numeric", minute: "2-digit"}) : ""; };
const sideCount = () => { const o = aids?.own; if (!o || o.open) return 1; return Math.min(4, Math.max(1, (o.count || 1) * (o.sides || 1))); };
const sides = () => { const s = aids?.cheatsheet || []; return Array.from({length: Math.max(sideCount(), s.filter(Boolean).length)}, (_, i) => s[i] || ""); };

// ------------------------------------------------------------ data
async function sync() {
  const c = state.course && state.view === "session" ? state.course : null;
  if (c !== course) { course = c; editing = false; side = 0; footMsg = ""; needsLogin = false; aids = aids?.course === c ? aids : null; }
  if (!c) return paint();
  if (!editing) paint();
  try {
    const fresh = await api(`/api/aids/${c}`);
    if (course !== c) return;
    if (editing && aids?.cheatsheet) fresh.cheatsheet = aids.cheatsheet;  // don't clobber what he's typing
    aids = fresh;
  } catch (e) { if (course === c) aids = null; }
}

function setOpen(open, focus = false) {
  if (!course) return;
  writeLocal("sheet-open:" + course, open);
  paint();
  if (open && focus) panel.focus({preventScroll: true});
  if (!open && focus) toggle.focus({preventScroll: true});
}

// ------------------------------------------------------------ render
function paint() {
  const visible = shown(), open = visible && isOpen();
  toggle.hidden = !visible;
  panel.hidden = !open;
  document.body.classList.toggle("sheet-open", open);
  if (!visible) return;
  const mode = aids.mode;
  toggle.dataset.mode = mode;
  toggle.setAttribute("aria-expanded", String(open));
  toggle.innerHTML = `${icon("file")}<span>${LABEL[mode]}</span>`;
  toggle.title = `${open ? "Hide" : "Show"} what you'll have in the exam (Alt+S)`;
  if (!open) return;
  if (mode !== "both") pane = mode === "own" ? "own" : "formula";
  panel.style.setProperty("--sheet-w", readLocal("sheet-width", 440) + "px");
  panel.innerHTML = `<div class="sheet-resize" role="separator" aria-orientation="vertical" aria-label="Resize the sheet panel" tabindex="0"></div>
    <div class="sheet-head"><div><h2 id="sheet-title">${title()}</h2><p class="sheet-sub">${esc(subline())}</p></div>
      <button class="icon" data-sheet-close aria-label="Close the sheet panel">${icon("close")}</button></div>
    ${why()}
    ${mode === "both" ? `<div class="sheet-panes" role="tablist" aria-label="Sheets">${[["formula", "Formula sheet"], ["own", "Your sheet"]].map(([k, l]) =>
      `<button role="tab" data-pane="${k}" aria-selected="${pane === k}">${l}</button>`).join("")}</div>` : ""}
    <div class="sheet-body">${body()}</div>
    <div class="sheet-foot"><span role="status">${esc(footMsg || checkedLine())}</span>
      <span class="sheet-foot-actions">${needsLogin ? `<button class="text-button" data-sheet-login ${busy ? "disabled" : ""}>Sign in to Canvas</button>` : ""}
      <button class="text-button" data-sheet-recheck ${busy ? "disabled" : ""}>${busy === "check" ? "Checking Canvas…" : "Recheck Canvas"}</button></span></div>`;
  panel.setAttribute("aria-labelledby", "sheet-title");
  afterPaint();
}

function title() {
  const mode = aids.mode;
  if (mode === "none") return "No sheet";
  if (mode === "unknown") return "Exam aids";
  if (mode === "own" || (mode === "both" && pane === "own")) return aids.own?.open ? "Your notes" : "Your sheet";
  return "Formula sheet";
}
function subline() {
  const ex = aids.exam ? `${aids.exam.name} · ${date(aids.exam.date)}` : "All exams";
  const what = {provided: "provided at the exam", both: "provided at the exam, plus your own sheet",
                own: aids.own?.open ? "open notes" : "you bring your own", none: "closed book",
                unknown: "Canvas doesn't say"}[aids.mode];
  return `${ex} · ${what}`;
}
function why() {
  const ev = aids.evidence || [];
  if (!ev.length) return "";
  const items = ev.map(e => e.inferred
    ? `<li><p>No page says it in words, but Canvas Files has a formula sheet.</p><cite>${esc(e.source)}</cite></li>`
    : `<li><blockquote>${esc(e.quote)}</blockquote><cite>${esc(e.source)}${e.scope !== "all" ? ` · about the ${esc(e.scope)}` : ""}</cite></li>`).join("");
  const open = aids.mode === "none" || readLocal("sheet-why", false);
  return `<details class="sheet-why"${open ? " open" : ""}><summary>What Canvas says</summary><ul>${items}</ul></details>`;
}
function checkedLine() {
  if (aids.live_at) return `Checked Canvas ${when(aids.live_at)}`;
  return aids.synced_at ? `From the Canvas sync of ${date(aids.synced_at)}` : "From the synced Canvas files";
}

function body() {
  const mode = aids.mode, exam = aids.exam?.name || "the exam";
  if (mode === "none") return `<div class="sheet-note"><p>Closed book at ${esc(exam)}: no formula sheet and no notes.</p>
    <p class="subtle">Practise without one, the way the exam runs.</p></div>`;
  if (mode === "unknown") return `<div class="sheet-note"><p>Canvas doesn't say whether ${esc(exam)} comes with a formula sheet or lets you bring one.</p>
    <p class="subtle">Checked the synced Canvas pages, syllabus and files. Recheck reads the announcements too. Until Canvas says, practise without one.</p></div>`;
  return pane === "own" ? ownBody() : formulaBody();
}

function formulaBody() {
  const list = aids.sheets || [];
  if (!list.length) return `<div class="sheet-note"><p>Canvas says a formula sheet comes with ${esc(aids.exam?.name || "the exam")}, but it isn't in the synced files yet.</p>
    <p class="subtle">A Canvas sync brings it in (say “sync canvas” in a terminal session).</p></div>`;
  const id = picked[course] || aids.sheet?.id || list[0].id, cur = list.find(s => s.id === id) || list[0];
  const tag = s => s.id === aids.sheet?.id ? " (this exam)" : s.old ? " (old)" : "";
  const pick = list.length > 1 ? `<label class="sr-only" for="sheet-pick">Which sheet</label><select id="sheet-pick">${list.map(s =>
    `<option value="${esc(s.id)}"${s.id === cur.id ? " selected" : ""}>${esc(s.name)}${tag(s)}</option>`).join("")}</select>` : `<span class="sheet-name">${esc(cur.name)}</span>`;
  const other = aids.sheet && cur.id !== aids.sheet.id ? `<p class="sheet-warn">Not this exam's sheet: ${esc(aids.exam?.name || "the exam")} gives you “${esc(aids.sheet.name)}”.</p>` : "";
  return `<div class="sheet-tools">${pick}<span class="sheet-zoom"><button class="icon" data-zoom="-1" aria-label="Zoom out">−</button><output aria-live="polite">${Math.round(zoom * 100)}%</output><button class="icon" data-zoom="1" aria-label="Zoom in">+</button></span>
    <a class="text-button" href="${esc(cur.url)}" target="_blank" rel="noopener">PDF${icon("out")}</a></div>${other}
    <div class="sheet-pages" style="--zoom:${zoom}">${cur.pages_urls.map((u, i) =>
      `<button class="sheet-page" data-src="${esc(u)}" aria-label="Enlarge page ${i + 1}"><img src="${esc(u)}${cur.image ? "" : "?hi=1"}" alt="${esc(cur.name)}, page ${i + 1}" loading="lazy"></button>`).join("")}</div>`;
}

function ownBody() {
  const o = aids.own || {}, all = sides(), n = all.length, text = all[side] || "";
  const allow = o.open ? "Open notes: no page limit." : `Allowed: ${esc(aids.own_text)}.`;
  const tabs = n > 1 ? `<div class="sheet-sides" role="tablist" aria-label="Sides">${all.map((t, i) =>
    `<button role="tab" data-side="${i}" aria-selected="${i === side}">Side ${i + 1}<small>${fitLabel(i, t)}</small></button>`).join("")}</div>` : "";
  const unsure = !o.open && !o.sides ? `<p class="subtle sheet-hint">Canvas doesn't say whether the back counts, so this plans the front only.</p>` : "";
  const hand = o.handwritten ? `<p class="subtle sheet-hint">Handwritten on the day: copy it out by hand.</p>` : "";
  const editor = editing
    ? `<label class="sr-only" for="sheet-input">Side ${side + 1} of your sheet</label><textarea id="sheet-input" spellcheck="false" placeholder="What you'd write on this side: formulas, a worked step, a trap to remember. Math works: $v = L\\,di/dt$">${esc(text)}</textarea>`
    : text.trim() ? `<div class="sheet-paper md" id="sheet-view"></div>`
    : `<div class="sheet-note"><p>Nothing on ${n > 1 ? `side ${side + 1}` : "your sheet"} yet.</p><p class="subtle">Add what you'd write on it. Math works: $v = L\\,di/dt$.</p></div>`;
  return `<p class="sheet-allow">${allow}</p>
    <div class="sheet-tools">${tabs}<button class="ghost sheet-edit" data-sheet-edit aria-pressed="${editing}">${editing ? "Done" : "Edit"}</button></div>
    ${o.open ? "" : `<p class="sheet-fit" aria-live="polite">${fitSentence(side)}</p>`}
    ${editor}${unsure}${hand}`;
}

// how much of the paper each side fills, measured at small-handwriting size on the real page size
function measure() {
  if (!aids?.own || aids.own.open) { fits = []; return; }
  const [w, h] = PAPER[aids.own.size] || PAPER["8.5×11"];
  let box = $("#sheet-measure");
  if (!box) { box = document.createElement("div"); box.id = "sheet-measure"; box.className = "md"; box.setAttribute("aria-hidden", "true"); document.body.append(box); }
  box.style.width = (w - 2 * MARGIN) + "px"; box.style.fontSize = PRINT_PX + "px"; box.style.lineHeight = "1.3";
  fits = sides().map(t => { if (!t.trim()) return 0; renderMarkdown(box, t); return box.scrollHeight / (h - 2 * MARGIN); });
  box.replaceChildren();
}
function fitLabel(i, t) { if (!t.trim()) return "empty"; const f = fits[i]; return f === undefined ? "" : f > 1 ? "over" : Math.max(1, Math.round(f * 100)) + "%"; }
function fitSentence(i) {
  const f = fits[i], name = sides().length > 1 ? `Side ${i + 1}` : "Your sheet";
  if (!f) return "";
  if (f > 1) return `<span class="over">${name} runs about ${Math.round((f - 1) * 100)}% past the page. Trim it so it fits.</span>`;
  return `${name} fills about ${Math.max(1, Math.round(f * 100))}% of the page at small (8 pt) writing.`;
}

function afterPaint() {
  const view = $("#sheet-view", panel);
  if (view) renderMarkdown(view, sides()[side]);
  const input = $("#sheet-input", panel);
  if (input) { input.focus({preventScroll: true}); input.setSelectionRange(input.value.length, input.value.length); }
}

// ------------------------------------------------------------ actions
async function save() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!aids?.cheatsheet) return;
  const c = course;
  try { const r = await api(`/api/cheatsheet/${c}`, {sides: sides()}); if (course === c && !editing) aids.cheatsheet = r.sides; }
  catch (e) { showError("Your sheet didn't save: " + e.message); }
}
function edited(value) {
  const all = sides(); all[side] = value; aids.cheatsheet = all;
  clearTimeout(saveTimer); saveTimer = setTimeout(save, 700);
  clearTimeout(fitTimer); fitTimer = setTimeout(() => {
    measure();
    const fit = $(".sheet-fit", panel); if (fit) fit.innerHTML = fitSentence(side);
    $$(".sheet-sides [data-side]", panel).forEach(b => { const s = b.querySelector("small"); if (s) s.textContent = fitLabel(+b.dataset.side, sides()[+b.dataset.side]); });
  }, 300);
}
async function recheck(login) {
  if (busy || !course) return;
  const c = course;
  busy = login ? "login" : "check";
  footMsg = login ? "Sign in in the Chrome window that just opened (up to 100 s)…" : "";
  paint();
  try {
    const r = await api(`/api/aids/${c}/recheck`, {login});
    if (course !== c) return;
    if (editing && aids?.cheatsheet) r.cheatsheet = aids.cheatsheet;
    const before = aids?.mode;
    aids = r; footMsg = r.message; needsLogin = !r.signed_in;
    if (before && before !== r.mode) announce(`Canvas now says: ${LABEL[r.mode].toLowerCase()}.`);
  } catch (e) { footMsg = "Couldn't recheck: " + e.message; }
  finally { busy = ""; if (course === c) { measure(); paint(); } }
}

toggle.onclick = () => setOpen(!isOpen(), true);
panel.addEventListener("click", e => {
  const t = e.target;
  if (t.closest("[data-sheet-close]")) return setOpen(false, true);
  if (t.closest("[data-sheet-recheck]")) return recheck(false);
  if (t.closest("[data-sheet-login]")) return recheck(true);
  const p = t.closest("[data-pane]"); if (p) { pane = p.dataset.pane; editing = false; return paint(); }
  const s = t.closest("[data-side]"); if (s) { side = +s.dataset.side; return paint(); }
  if (t.closest("[data-sheet-edit]")) { if (editing) save(); editing = !editing; measure(); return paint(); }
  const z = t.closest("[data-zoom]");
  if (z) { zoom = Math.min(3, Math.max(0.75, Math.round((zoom + 0.25 * +z.dataset.zoom) * 100) / 100)); writeLocal("sheet-zoom", zoom);
    $(".sheet-pages", panel)?.style.setProperty("--zoom", zoom); const o = $(".sheet-zoom output", panel); if (o) o.textContent = Math.round(zoom * 100) + "%"; return; }
  const pg = t.closest(".sheet-page"); if (pg) return openLightbox(pg.dataset.src, pg.querySelector("img")?.alt || "Formula sheet");
});
panel.addEventListener("change", e => { if (e.target.id === "sheet-pick") { picked[course] = e.target.value; paint(); } });
panel.addEventListener("toggle", e => { if (e.target.matches?.(".sheet-why")) writeLocal("sheet-why", e.target.open); }, true);
panel.addEventListener("input", e => { if (e.target.id === "sheet-input") edited(e.target.value); });
panel.addEventListener("keydown", e => {
  if (e.key === "Escape" && !e.defaultPrevented) {
    if (editing) { e.preventDefault(); save(); editing = false; paint(); $("[data-sheet-edit]", panel)?.focus(); return; }
    if (!wide.matches) { e.preventDefault(); setOpen(false, true); }
  }
  if (e.target.matches?.(".sheet-resize") && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    e.preventDefault(); resizeTo(readLocal("sheet-width", 440) + (e.key === "ArrowLeft" ? 32 : -32));
  }
});

// drag the left edge to resize (the width is shared across courses)
function resizeTo(w) {
  w = Math.round(Math.min(Math.max(300, w), Math.max(320, Math.min(1000, innerWidth - 480))));
  writeLocal("sheet-width", w); panel.style.setProperty("--sheet-w", w + "px");
}
panel.addEventListener("pointerdown", e => {
  if (!e.target.matches(".sheet-resize")) return;
  e.preventDefault(); e.target.setPointerCapture(e.pointerId);
  const move = ev => resizeTo(innerWidth - ev.clientX);
  const up = () => { e.target.removeEventListener("pointermove", move); e.target.removeEventListener("pointerup", up); };
  e.target.addEventListener("pointermove", move); e.target.addEventListener("pointerup", up);
});

// Alt+S (Option+S on a Mac) shows or hides it; Chrome and the Linux desktop leave Alt+S alone.
document.addEventListener("keydown", e => {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
  if (e.code !== "KeyS" && e.key.toLowerCase() !== "s") return;
  if (!shown() || document.querySelector("dialog[open]")) return;
  e.preventDefault(); setOpen(!isOpen(), true);
});
wide.addEventListener("change", paint);
addEventListener("beforeunload", () => { if (saveTimer) save(); });

window.sheetSync = () => sync().then(() => { if (!editing) { measure(); paint(); } });  // mid-edit, leave the editor alone
window.sheetCommands = () => shown()
  ? [[`${isOpen() ? "Hide" : "Show"} ${LABEL[aids.mode].toLowerCase()}`, "Alt+S · what you'll have in the exam", () => setOpen(!isOpen(), true)]]
  : [];
window.sheetSync();
})();
