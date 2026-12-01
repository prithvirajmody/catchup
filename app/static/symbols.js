"use strict";
// Math input for the composer: \name + Space/Tab shortcuts, ^2 and _0 scripts,
// and a symbol panel (Alt+M). Kept separate from app.js; it only talks to #input
// through native edits, so app.js's input listener still autosizes and saves drafts.
(() => {
const input = document.getElementById("input");
const panel = document.getElementById("symbol-panel");
const toggle = document.getElementById("btn-symbols");
const composer = document.getElementById("composer");
if (!input || !panel || !toggle) return;

// Names follow LaTeX: \phi is ϕ and \varphi is φ, \epsilon is ϵ and \varepsilon is ε.
const NAMES = {
  alpha:"α", beta:"β", gamma:"γ", delta:"δ", epsilon:"ϵ", varepsilon:"ε", zeta:"ζ", eta:"η",
  theta:"θ", vartheta:"ϑ", iota:"ι", kappa:"κ", lambda:"λ", mu:"μ", nu:"ν", xi:"ξ", omicron:"ο",
  pi:"π", varpi:"ϖ", rho:"ρ", varrho:"ϱ", sigma:"σ", varsigma:"ς", tau:"τ", upsilon:"υ",
  phi:"ϕ", varphi:"φ", chi:"χ", psi:"ψ", omega:"ω",
  Alpha:"Α", Beta:"Β", Gamma:"Γ", Delta:"Δ", Epsilon:"Ε", Zeta:"Ζ", Eta:"Η", Theta:"Θ",
  Iota:"Ι", Kappa:"Κ", Lambda:"Λ", Mu:"Μ", Nu:"Ν", Xi:"Ξ", Omicron:"Ο", Pi:"Π", Rho:"Ρ",
  Sigma:"Σ", Tau:"Τ", Upsilon:"Υ", Phi:"Φ", Chi:"Χ", Psi:"Ψ", Omega:"Ω",
  ell:"ℓ", hbar:"ħ", hslash:"ħ", AA:"Å", angstrom:"Å", Re:"ℜ", Im:"ℑ",
  int:"∫", iint:"∬", iiint:"∭", oint:"∮", sum:"∑", prod:"∏", sqrt:"√", cbrt:"∛",
  partial:"∂", nabla:"∇", inf:"∞", infty:"∞",
  pm:"±", mp:"∓", cdot:"·", times:"×", div:"÷", ast:"∗", star:"⋆", circ:"∘", bullet:"•",
  otimes:"⊗", oplus:"⊕", dagger:"†", prime:"′", deg:"°", degree:"°",
  approx:"≈", neq:"≠", ne:"≠", leq:"≤", le:"≤", geq:"≥", ge:"≥", ll:"≪", gg:"≫",
  propto:"∝", equiv:"≡", sim:"∼", simeq:"≃", cong:"≅",
  to:"→", rightarrow:"→", gets:"←", leftarrow:"←", leftrightarrow:"↔", uparrow:"↑", downarrow:"↓",
  Rightarrow:"⇒", implies:"⇒", Leftarrow:"⇐", Leftrightarrow:"⇔", iff:"⇔", mapsto:"↦",
  langle:"⟨", rangle:"⟩", in:"∈", notin:"∉", subset:"⊂", cup:"∪", cap:"∩", emptyset:"∅",
  forall:"∀", exists:"∃", neg:"¬", perp:"⊥", parallel:"∥", angle:"∠",
  ldots:"…", dots:"…", cdots:"⋯", therefore:"∴", because:"∵",
  // Plain-word aliases (\infinity, not just \infty) and circuit units.
  infinity:"∞", integral:"∫", degrees:"°", plusminus:"±", proportional:"∝", grad:"∇", del:"∇", root:"√",
  ohm:"Ω", ohms:"Ω", kohm:"kΩ", Mohm:"MΩ", micro:"µ", u:"µ", uF:"µF", uH:"µH", uA:"µA", us:"µs",
  par:"∥", ang:"∠", phasor:"∠", deltaT:"Δt",
};
// His own shortcuts (~/catchup/shortcuts.json via /api/shortcuts) win over the built-ins.
let MINE = {};
const lookup = name => Object.hasOwn(MINE, name) ? MINE[name] : Object.hasOwn(NAMES, name) ? NAMES[name] : null;
const NAME_AT_END = /(?<!\\)\\([A-Za-z][A-Za-z0-9]*)$/;
const SUP = {0:"⁰",1:"¹",2:"²",3:"³",4:"⁴",5:"⁵",6:"⁶",7:"⁷",8:"⁸",9:"⁹","+":"⁺","-":"⁻","−":"⁻",n:"ⁿ"};
const SUB = {0:"₀",1:"₁",2:"₂",3:"₃",4:"₄",5:"₅",6:"₆",7:"₇",8:"₈",9:"₉","+":"₊","-":"₋","−":"₋",n:"ₙ"};
const SCRIPT_DIGITS = new Set([...Object.values(SUP).slice(0,10), ...Object.values(SUB).slice(0,10)]);
const shortcutFor = {};
for (const [name, sym] of Object.entries(NAMES)) if (!(sym in shortcutFor)) shortcutFor[sym] = "\\" + name;
for (const [k, v] of Object.entries(SUP)) if (k !== "−") shortcutFor[v] = "^" + k;
for (const [k, v] of Object.entries(SUB)) if (k !== "−") shortcutFor[v] = "_" + k;
Object.assign(shortcutFor, {"ϕ":"\\phi", "φ":"\\varphi", "ε":"\\varepsilon", "∞":"\\infty", "≠":"\\neq", "≤":"\\leq", "≥":"\\geq", "→":"\\to", "←":"\\gets", "⇒":"\\Rightarrow", "°":"\\deg", "ħ":"\\hbar", "…":"\\dots", "⁻¹":"^-1", "⁺":"", "⁻":"", "₊":"", "₋":""}); // a lone sign waits for its digit (^-1)

// ------------------------------------------------------------ editing
let applying = false;
// execCommand keeps each conversion on the browser's own undo stack, so Ctrl/Cmd+Z
// right after a conversion brings back exactly what was typed.
function replaceRange(start, end, text, caret = start + text.length) {
  if (document.activeElement !== input) input.focus({preventScroll:true});
  input.setSelectionRange(start, end);
  let ok = false;
  applying = true;
  try { ok = document.execCommand("insertText", false, text); } catch { ok = false; }
  finally { applying = false; }
  if (!ok) { input.setRangeText(text, start, end, "end"); input.dispatchEvent(new Event("input", {bubbles:true})); }
  input.setSelectionRange(caret, caret);
}
// Leave LaTeX inside $…$ / $$…$$ and anything inside `code` exactly as typed.
function inLiteral(text, pos) {
  const before = text.slice(0, pos);
  if ((before.match(/(?<!\\)\$\$?/g) || []).length % 2) return true;
  return (before.match(/`/g) || []).length % 2 === 1;
}
function nameBefore(text, end) {
  const m = NAME_AT_END.exec(text.slice(0, end));
  const sym = m && spaceTarget(m[1], end - m[0].length, end);
  return sym ? {start: end - m[0].length, sym} : null;
}

// Script runs: ^2 → ², 2^10 → 2¹⁰, ^-1 → ⁻¹ (the sign waits for its digit, so e^-x stays),
// ^n → ⁿ but e^nx reverts to e^nx because the exponent turned out to be longer.
let run = null; // {start, end, out, original, kind}
function scripts(c, text, pos) {
  const prev = run; run = null;
  if (prev && prev.end === pos - 1 && text.slice(prev.start, prev.end) === prev.out) {
    const map = prev.kind === "^" ? SUP : SUB, tail = text[pos - 2];
    if (/[0-9]/.test(c) && SCRIPT_DIGITS.has(tail)) {
      replaceRange(pos - 1, pos, map[c]);
      run = {...prev, end: pos, out: prev.out + map[c], original: prev.original + c};
      return;
    }
    if (/[A-Za-z]/.test(c) && (tail === "ⁿ" || tail === "ₙ")) { replaceRange(prev.start, pos, prev.original + c); return; }
  }
  const m = /(^|[^\\^_])([\^_])([+\-−]?)([0-9n])$/.exec(text.slice(0, pos));
  if (!m) return;
  const map = m[2] === "^" ? SUP : SUB, original = m[2] + m[3] + m[4];
  const out = (m[3] ? map[m[3]] : "") + map[m[4]], start = pos - original.length;
  replaceRange(start, pos, out);
  run = {start, end: start + out.length, out, original, kind: m[2]};
}

input.addEventListener("input", e => {
  if (applying) return;
  if (e.inputType !== "insertText" || e.isComposing || !e.data || e.data.length !== 1) { run = null; return; }
  const pos = input.selectionStart, text = input.value;
  if (pos !== input.selectionEnd || inLiteral(text, pos - 1)) { run = null; return; }
  if (e.data === " ") {
    run = null;
    const m = nameBefore(text, pos - 1);
    if (m) { replaceRange(m.start, pos - 1, m.sym, m.start + m.sym.length + 1); hideSuggest(); return; }
    const unknown = NAME_AT_END.exec(text.slice(0, pos - 1));
    if (unknown && unknown[1].length > 1) showUnknown(unknown[1]); else hideSuggest();
    return;
  }
  scripts(e.data, text, pos);
});
input.addEventListener("input", () => { if (!applying) updateSuggest(); });
input.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== input) hideSuggest(); }, 150));

// Enter with suggestions open inserts the highlighted one instead of sending a half-typed \name. Capture phase,
// so it runs before app.js's Enter-to-send listener on the same textarea.
input.addEventListener("keydown", e => {
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  if (suggest.hidden || !sugg?.items.length) return;
  e.preventDefault(); e.stopImmediatePropagation();
  pickSuggest(sugg.i);
}, true);
input.addEventListener("keydown", e => {
  if (!suggest.hidden && sugg?.items.length && !e.isComposing) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); moveSuggest(e.key === "ArrowDown" ? 1 : -1); return; }
    if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); pickSuggest(sugg.i); return; }
  }
  if (e.key === "Escape" && !suggest.hidden) { e.preventDefault(); hideSuggest(); return; }
  if (e.key === "Escape" && !panel.hidden) { e.preventDefault(); closePanel(); return; }
  // Tab converts without adding a space (\hbar Tab /2 → ħ/2). Otherwise Tab still moves focus.
  if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  const pos = input.selectionStart;
  if (pos !== input.selectionEnd || inLiteral(input.value, pos)) return;
  const m = nameBefore(input.value, pos);
  if (!m) return;
  e.preventDefault(); run = null;
  replaceRange(m.start, pos, m.sym);
});

// ------------------------------------------------------------ live suggestions
// Typing \inf shows the matching shortcuts above the composer, the symbol he uses most first (see score()).
const suggest = document.createElement("div");
suggest.id = "sym-suggest";
suggest.hidden = true;
document.getElementById("composer-box").before(suggest);
input.setAttribute("aria-controls", "sym-suggest");
let sugg = null;  // {start, end, items, i}

// ------------------------------------------------------------ usage ranking
// "Most used" = how often he has sent the symbol (server: his own messages, recency-weighted with a 7-day
// half-life, this course counting fully and other courses at 0.35), plus what this conversation is using now:
// his messages in this session count twice more, and the last six messages and the draft add up to 6.
// So \delta offers Δ first while he writes Δx and Δk all day, and moves δ up once phase differences take over.
let USAGE = {}, usageKey = null, usageTimer = null;
const appState = () => (typeof state !== "undefined" ? state : null);
const usageKeyNow = () => { const st = appState(); return (st?.current?.id || "") + ":" + (st?.current?.messages?.length || 0); };
async function loadUsage() {
  usageKey = usageKeyNow();
  try {
    const r = await fetch("/api/symbols/usage", {method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({symbols: [...new Set([...Object.values(NAMES), ...Object.values(MINE)])]})});
    if (r.ok) USAGE = (await r.json()).usage || {};
  } catch { /* offline: match order still works */ }
}
function refreshUsageSoon() {
  if (usageKeyNow() !== usageKey && !usageTimer) usageTimer = setTimeout(() => { usageTimer = null; loadUsage(); }, 250);
}
const BUILTIN_NAMES = {};   // symbol -> its built-in names, to count LaTeX like $\Delta k$ in tutor messages
for (const [n, v] of Object.entries(NAMES)) (BUILTIN_NAMES[v] ||= []).push(n);
const occurrences = (text, sym) => { let n = 0, i = text.indexOf(sym); while (i >= 0) { n++; i = text.indexOf(sym, i + sym.length); } return n; };
function usageContext(skipStart, skipEnd) {
  const st = appState(), msgs = st?.current?.messages || [];
  const draft = skipStart == null ? input.value : input.value.slice(0, skipStart) + input.value.slice(skipEnd);
  const recent = [...msgs.slice(-6).map(m => m.text || ""), draft];
  const mine = msgs.filter(m => m.role === "user").map(m => m.text || "");
  const latex = new Map();
  for (const t of recent) for (const m of t.matchAll(/\\([A-Za-z]+)/g)) latex.set(m[1], (latex.get(m[1]) || 0) + 1);
  return {course: st?.current?.course || st?.course || "", recent, mine, latex, memo: new Map()};
}
function score(sym, ctx) {
  if (ctx.memo.has(sym)) return ctx.memo.get(sym);
  let used = 0;
  for (const [c, v] of Object.entries(USAGE[sym] || {})) used += c === ctx.course ? v : 0.35 * v;
  const session = ctx.mine.reduce((n, t) => n + occurrences(t, sym), 0);
  let recent = ctx.recent.reduce((n, t) => n + occurrences(t, sym), 0);
  for (const name of BUILTIN_NAMES[sym] || []) recent += ctx.latex.get(name) || 0;
  const v = used + 2 * session + Math.min(recent, 6);
  ctx.memo.set(sym, v);
  return v;
}
function entries() {   // his own shortcuts, then the built-ins he hasn't overridden
  return [...Object.entries(MINE).map(([n, v]) => [n, v, true]),
          ...Object.entries(NAMES).filter(([n]) => !Object.hasOwn(MINE, n)).map(([n, v]) => [n, v, false])];
}
// What Space (or Tab with no list) turns a complete \name into. Typed with a capital, it's that exact name. All
// lowercase, every name that matches ignoring case competes on use: \delta gives Δ if he uses Δ more than δ.
function spaceTarget(q, skipStart, skipEnd, ctx) {
  if (q !== q.toLowerCase()) return lookup(q);
  const opts = entries().filter(([n]) => n.toLowerCase() === q);
  if (!opts.length) return null;
  ctx ||= usageContext(skipStart, skipEnd);
  opts.sort((a, b) => score(b[1], ctx) - score(a[1], ctx) || (b[0] === q) - (a[0] === q) || b[2] - a[2]);
  return opts[0][1];
}
function candidates(q, skipStart, skipEnd) {
  const lq = q.toLowerCase(), upper = q !== lq, found = new Map();
  for (const [name, sym, mine] of entries()) {
    const ln = name.toLowerCase();
    const rank = name === q ? 0 : ln === lq ? 1 : ln.startsWith(lq) ? 2 : lq.length > 1 && ln.includes(lq) ? 3 : -1;
    if (rank < 0) continue;
    const cur = found.get(sym);
    if (!cur) found.set(sym, {sym, names: [name], mine, rank, len: name.length, cased: name.startsWith(q)});
    else {
      if (!cur.names.includes(name)) cur.names.push(name);
      cur.rank = Math.min(cur.rank, rank); cur.len = Math.min(cur.len, name.length); cur.mine ||= mine; cur.cased ||= name.startsWith(q);
    }
  }
  const ctx = usageContext(skipStart, skipEnd);
  const items = [...found.values()];
  items.forEach(it => { it.score = score(it.sym, ctx); it.names.sort((a, b) => (b.toLowerCase().startsWith(lq)) - (a.toLowerCase().startsWith(lq)) || a.length - b.length); });
  // Names that start with what he typed come first; a capital he typed is respected; then most used; then the
  // closest name (exact, then shortest), his own shortcuts breaking ties.
  items.sort((a, b) => (a.rank === 3) - (b.rank === 3) || (upper ? b.cased - a.cased : 0) || b.score - a.score ||
                       a.rank - b.rank || b.mine - a.mine || a.len - b.len);
  const top = items.slice(0, 6);
  const target = spaceTarget(q, skipStart, skipEnd, ctx);
  if (target && !top.some(it => it.sym === target)) { const t = items.find(it => it.sym === target); if (t) top[top.length - 1] = t; }
  top.forEach(it => { it.space = it.sym === target; });
  return top;
}
function hideSuggest() {
  suggest.hidden = true; suggest.replaceChildren(); sugg = null;
  input.removeAttribute("aria-activedescendant"); input.setAttribute("aria-expanded", "false");
}
function renderSuggest() {
  suggest.setAttribute("role", "listbox");
  suggest.setAttribute("aria-label", "Matching shortcuts");
  const keys = it => [sugg.items.indexOf(it) === sugg.i ? "Tab" : "", it.space ? "Space" : ""].filter(Boolean).join(" · ");
  suggest.innerHTML = sugg.items.map((it, i) => `<div class="sug${i === sugg.i ? " on" : ""}" role="option" id="sug-${i}" aria-selected="${i === sugg.i}" data-i="${i}">
    <span class="sug-sym">${escHtml(it.sym)}</span><span class="sug-names">${it.names.slice(0, 3).map(n => "\\" + escHtml(n)).join("  ")}</span>${it.mine ? '<span class="sug-mine">yours</span>' : ""}${keys(it) ? `<span class="sug-keys">${keys(it)}</span>` : ""}</div>`).join("") +
    `<p class="sug-help">Most used first · Tab or Enter inserts the highlighted one · ↑↓ choose</p>`;
  suggest.hidden = false;
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-activedescendant", "sug-" + sugg.i);
}
function updateSuggest() {
  const pos = input.selectionStart;
  if (pos !== input.selectionEnd || inLiteral(input.value, pos)) { if (sugg) hideSuggest(); return; }
  const m = NAME_AT_END.exec(input.value.slice(0, pos));
  if (!m) { if (sugg) hideSuggest(); return; }
  refreshUsageSoon();
  const items = candidates(m[1], pos - m[0].length, pos);
  if (!items.length) { hideSuggest(); return; }
  sugg = {start: pos - m[0].length, end: pos, items, i: 0};
  renderSuggest();
}
function moveSuggest(d) { sugg.i = (sugg.i + d + sugg.items.length) % sugg.items.length; renderSuggest(); }
function pickSuggest(i) {
  const it = sugg?.items[i];
  if (!it) return;
  const {start, end} = sugg;
  run = null; hideSuggest();
  replaceRange(start, end, it.sym);
}
suggest.addEventListener("mousedown", e => e.preventDefault());  // keep the caret in the textarea
suggest.addEventListener("click", e => {
  const row = e.target.closest(".sug");
  if (row) pickSuggest(+row.dataset.i);
  const add = e.target.closest("[data-add]");
  if (add) { hideSuggest(); openEditor(add.dataset.add); }
});
function showUnknown(name) {
  sugg = null;
  suggest.removeAttribute("role");
  suggest.innerHTML = `<p class="sug-unknown">No shortcut <kbd>\\${escHtml(name)}</kbd>. <button type="button" class="text-button" data-add="${escHtml(name)}">Add it as a shortcut</button></p>`;
  suggest.hidden = false;
}

// ------------------------------------------------------------ his own shortcuts
async function loadMine() {
  try { const r = await fetch("/api/shortcuts"); if (r.ok) MINE = await r.json(); } catch { /* offline: built-ins still work */ }
  renderMine();
}
async function saveMine(name, text) {
  const r = await fetch("/api/shortcuts", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name, text})});
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || "Couldn’t save the shortcut.");
  MINE = body; renderMine();
}
function renderMine() {
  const list = panel.querySelector(".sym-mine-list");
  if (!list) return;
  const entries = Object.entries(MINE);
  list.innerHTML = entries.length ? entries.map(([n, v]) => `<li><button type="button" class="sym-mine-use" data-sym="${escHtml(v)}" title="Insert ${escHtml(v)}">${escHtml(v)}</button>
      <kbd>\\${escHtml(n)}</kbd>${Object.hasOwn(NAMES, n) && NAMES[n] !== v ? `<small>replaces ${escHtml(NAMES[n])}</small>` : ""}
      <button type="button" class="icon sym-mine-del" data-del="${escHtml(n)}" aria-label="Delete shortcut \\${escHtml(n)}">×</button></li>`).join("")
    : `<li class="sym-mine-empty">None yet. Add one below, e.g. <kbd>\\Vth</kbd> → V_th.</li>`;
}
function openEditor(name = "") {
  openPanel(false);
  const f = panel.querySelector(".sym-mine-form");
  f.elements.name.value = name; f.elements.text.value = "";
  panel.querySelector(".sym-mine-msg").textContent = "";
  (name ? f.elements.text : f.elements.name).focus();
}
window.openShortcutEditor = openEditor;

// ------------------------------------------------------------ panel
const GROUPS = [
  ["Physics", "ħ ψ Ψ φ λ ω ρ θ μ ε ℓ Δ ∂ ∇ ∫ ∮ √ ∞ ⟨ ⟩ ∝ ≈ ≤ ≥ ± · × → ° ² ³ ⁻¹ Å"],
  ["Greek", "α β γ δ ϵ ε ζ η θ ϑ ι κ λ μ ν ξ π ρ σ ς τ υ ϕ φ χ ψ ω Γ Δ Θ Λ Ξ Π Σ Υ Φ Ψ Ω"],
  ["Operators and relations", "≠ ≈ ≡ ∼ ≃ ∝ ≪ ≫ ± ∓ · × ÷ √ ∛ ∫ ∬ ∑ ∏ ∂ ∇ → ← ↔ ⇒ ⇔ ↦ ∈ ∉ ⊂ ∪ ∩ ∅ ∀ ∃ ⊥ ∥ ∠ ′ … ∴ † ⊗"],
  ["Superscripts and subscripts", "⁰ ¹ ² ³ ⁴ ⁵ ⁶ ⁷ ⁸ ⁹ ⁺ ⁻ ⁿ ₀ ₁ ₂ ₃ ₄ ₅ ₆ ₇ ₈ ₉ ₊ ₋ ₙ"],
];
const SPOKEN = {"ħ":"h-bar","√":"square root","∛":"cube root","∞":"infinity","⟨":"left angle bracket","⟩":"right angle bracket",
  "∝":"proportional to","≈":"approximately equal","≤":"less than or equal","≥":"greater than or equal","≠":"not equal",
  "±":"plus or minus","∓":"minus or plus","·":"dot","×":"times","÷":"divided by","→":"right arrow","°":"degrees",
  "∂":"partial","∇":"nabla","∫":"integral","∮":"contour integral","∬":"double integral","∑":"sum","∏":"product",
  "Å":"angstrom","ℓ":"script l","⁻¹":"to the minus one","≡":"identical to","∼":"similar to","≃":"asymptotically equal",
  "≪":"much less than","≫":"much greater than","⁺":"superscript plus","⁻":"superscript minus","₊":"subscript plus","₋":"subscript minus","′":"prime","…":"ellipsis","∴":"therefore","†":"dagger","⊗":"tensor product"};
const escHtml = s => s.replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function spoken(sym, cut) {
  if (SPOKEN[sym]) return SPOKEN[sym];
  if (/^\^/.test(cut)) return "superscript " + cut.slice(1);
  if (/^_/.test(cut)) return "subscript " + cut.slice(1);
  return cut.replace(/^\\(var)?/, (_, v) => v ? "variant " : "").replace(/^[A-Z]/, c => "capital " + c.toLowerCase());
}
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const hintDefault = `Type <kbd>\\psi</kbd> then Space for ψ, or start typing <kbd>\\inf</kbd> and pick with Tab. <kbd>x^2</kbd> gives x².`;
panel.innerHTML = `<div class="sym-head"><h2 id="sym-title">Symbols</h2><p class="sym-hint" id="sym-hint">${hintDefault}</p><button type="button" class="icon sym-close" aria-label="Close symbols"><svg aria-hidden="true"><use href="#i-close"/></svg></button></div>
<section class="sym-mine" aria-labelledby="sym-mine-h"><h3 id="sym-mine-h">My shortcuts</h3><ul class="sym-mine-list"></ul>
<form class="sym-mine-form"><label>Type <span class="sym-slash">\\</span><input name="name" required maxlength="32" pattern="[A-Za-z][A-Za-z0-9]*" placeholder="Vth" autocomplete="off" spellcheck="false" aria-label="Shortcut name"></label>
<label>to get <input name="text" required maxlength="64" placeholder="V_th" autocomplete="off" spellcheck="false" aria-label="Text it turns into"></label><button class="primary" type="submit">Save shortcut</button><span class="sym-mine-msg" role="status"></span></form></section>
<div class="sym-body">${GROUPS.map(([title, list], g) => `<div class="sym-group" role="group" aria-labelledby="sym-g${g}"><h3 id="sym-g${g}">${title}</h3><div class="sym-grid">${list.split(" ").map(sym => {
  const cut = shortcutFor[sym] || "";
  return `<button type="button" class="sym" tabindex="-1" data-sym="${escHtml(sym)}" data-cut="${escHtml(cut)}" title="${escHtml(cut)}" aria-label="${escHtml(spoken(sym, cut))}">${escHtml(sym)}</button>`;
}).join("")}</div></div>`).join("")}</div>
<div class="sym-foot"><button type="button" class="text-button sym-preview-btn">Preview my draft</button><div class="md sym-preview" aria-live="polite"></div></div>`;
const buttons = [...panel.querySelectorAll(".sym-body .sym")];
const mineForm = panel.querySelector(".sym-mine-form");
mineForm.addEventListener("submit", async e => {
  e.preventDefault();
  const msg = panel.querySelector(".sym-mine-msg");
  const name = mineForm.elements.name.value.trim().replace(/^\\/, ""), text = mineForm.elements.text.value;
  try { await saveMine(name, text); msg.textContent = `Saved. Type \\${name} then Space.`; mineForm.reset(); input.focus({preventScroll:true}); }
  catch (err) { msg.textContent = err.message; }
});
panel.querySelector(".sym-mine-list").addEventListener("click", async e => {
  const use = e.target.closest(".sym-mine-use"), del = e.target.closest("[data-del]");
  if (use) { run = null; replaceRange(input.selectionStart, input.selectionEnd, use.dataset.sym); }
  if (del) { try { await saveMine(del.dataset.del, null); } catch (err) { panel.querySelector(".sym-mine-msg").textContent = err.message; } }
});
panel.querySelector(".sym-mine-list").addEventListener("mousedown", e => { if (e.target.closest(".sym-mine-use")) e.preventDefault(); });
panel.querySelector(".sym-preview-btn").addEventListener("click", () => {
  if (typeof renderMarkdown === "function") renderMarkdown(panel.querySelector(".sym-preview"), input.value || "_Write a draft first, then preview it here._");
});
const hint = panel.querySelector("#sym-hint");
let current = buttons[0];
current.tabIndex = 0;
panel.setAttribute("aria-labelledby", "sym-title");
const kbd = toggle.querySelector("kbd");
if (kbd) kbd.textContent = isMac ? "⌥ M" : "Alt M";

function setCurrent(b, focus = true) {
  current.tabIndex = -1; current = b; b.tabIndex = 0;
  if (focus) b.focus();
}
function showHint(b) {
  hint.innerHTML = b ? `<span class="sym-hint-glyph">${escHtml(b.dataset.sym)}</span> ${b.dataset.cut ? `type <kbd>${escHtml(b.dataset.cut)}</kbd>${b.dataset.cut.startsWith("\\") ? " then Space" : ""}` : ""}` : hintDefault;
}
function openPanel(focusPanel) {
  panel.hidden = false; toggle.setAttribute("aria-expanded", "true");
  if (focusPanel) current.focus(); else input.focus({preventScroll:true});
}
function closePanel() {
  const inside = panel.contains(document.activeElement);
  panel.hidden = true; toggle.setAttribute("aria-expanded", "false"); showHint(null);
  if (inside || document.activeElement === document.body || document.activeElement === toggle) input.focus({preventScroll:true});
}
function togglePanel(focusPanel) { if (panel.hidden) openPanel(focusPanel); else closePanel(); }

// Mouse clicks never take focus from the textarea, so the caret stays where it was.
toggle.addEventListener("mousedown", e => e.preventDefault());
toggle.addEventListener("click", e => togglePanel(e.detail === 0));
panel.addEventListener("mousedown", e => { if (e.target.closest(".sym, .sym-close")) e.preventDefault(); });
panel.querySelector(".sym-close").addEventListener("click", closePanel);
panel.addEventListener("click", e => {
  const b = e.target.closest(".sym");
  if (!b) return;
  setCurrent(b, false); run = null;
  replaceRange(input.selectionStart, input.selectionEnd, b.dataset.sym);
});
panel.addEventListener("mouseover", e => { const b = e.target.closest(".sym"); if (b) showHint(b); });
panel.addEventListener("mouseleave", () => showHint(panel.contains(document.activeElement) ? document.activeElement.closest(".sym") : null));
panel.addEventListener("focusin", e => { const b = e.target.closest(".sym"); if (b) { setCurrent(b, false); showHint(b); } });

// Arrow keys move through the grid; Up/Down pick the nearest symbol in the next visual row.
function vertical(from, dir) {
  const r = from.getBoundingClientRect(), cx = r.left + r.width / 2;
  let best = null, bestRow = Infinity, bestDx = Infinity;
  for (const b of buttons) {
    const q = b.getBoundingClientRect(), dy = (q.top - r.top) * dir;
    if (dy < 4) continue;
    const dx = Math.abs(q.left + q.width / 2 - cx);
    if (dy < bestRow - 4 || (Math.abs(dy - bestRow) <= 4 && dx < bestDx)) { best = b; bestRow = dy; bestDx = dx; }
  }
  return best;
}
panel.addEventListener("keydown", e => {
  const b = e.target.closest(".sym");
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePanel(); return; }
  if (!b) return;
  const i = buttons.indexOf(b), rtl = getComputedStyle(panel).direction === "rtl";
  let next = null;
  if (e.key === "ArrowRight") next = buttons[i + (rtl ? -1 : 1)];
  else if (e.key === "ArrowLeft") next = buttons[i + (rtl ? 1 : -1)];
  else if (e.key === "ArrowDown") next = vertical(b, 1);
  else if (e.key === "ArrowUp") next = vertical(b, -1);
  else if (e.key === "Home") next = buttons[0];
  else if (e.key === "End") next = buttons[buttons.length - 1];
  else return;
  e.preventDefault();
  if (next) setCurrent(next);
});

// Alt+M (Option+M on a Mac) toggles the panel. Ctrl/Cmd+K is the app's search; Alt+M
// isn't bound by Chrome, Firefox or the Linux desktop. e.code also catches Option+M (µ).
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !panel.hidden && !document.querySelector("dialog[open]") && !e.defaultPrevented) { closePanel(); return; }
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
  if (e.code !== "KeyM" && e.key.toLowerCase() !== "m") return;
  if (composer?.hidden || document.querySelector("dialog[open]")) return;
  e.preventDefault();
  togglePanel(true);
});
loadMine().then(loadUsage);
})();
