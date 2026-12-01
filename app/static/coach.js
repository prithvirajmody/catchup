"use strict";
// Coaching helpers on top of app.js (shared globals: state, $, $$, esc, api, icon, preparePrompt, announce, showError,
// readLocal, writeLocal, stepLevel, STEPS):
// - asides and quick revisions: he can start one himself, and the app suggests one when he's stuck or says he
//   doesn't remember. It ends when the tutor writes "Aside done.", when he presses End, or when the concept is mastered.
// - "What does that mean?": select a word in a reply first, or type it between the quotes.
// - his watch-outs (recurring slips) and the terms he asked about, on the Exam prep and Progress tabs.
// - the app wishlist: change requests are logged for a build session instead of interrupting study.
(() => {
const ASIDE = {
  aside: {label: "Take an aside", chip: "Aside", detail: "building it up from the basics", end: "End aside",
          prompt: "Let's take an aside: build this up from the basics for me, then bring me back to the question."},
  revision: {label: "Quick revision", chip: "Quick revision", detail: "recapping what this needs", end: "End revision",
             prompt: "Can we do a quick revision of the concepts this needs before we keep practising?"},
};
const levelName = () => (typeof STEPS !== "undefined" && typeof stepLevel === "function") ? STEPS[stepLevel() - 1][0] : "your usual step size";

// ------------------------------------------------------------ asides
function renderAsideChip() {
  const chip = $("#aside-chip");
  if (!chip) return;
  const active = state.current?.aside, kind = state.current ? (active?.kind || state.pendingAside) : null;
  chip.hidden = !kind;
  $$("[data-aside]").forEach(b => { b.hidden = !!kind; });
  if (!kind) { chip.replaceChildren(); return; }
  const k = ASIDE[kind] || ASIDE.aside;
  chip.innerHTML = active
    ? `<span class="aside-dot" aria-hidden="true"></span><span><strong>${k.chip}</strong> · ${k.detail}${active.concept ? ` (${esc(active.concept)})` : ""}, then back to ${esc(levelName())}</span><button type="button" class="text-button" data-aside-end>${k.end}</button>`
    : `<span class="aside-dot pending" aria-hidden="true"></span><span><strong>${k.chip}</strong> starts when you send</span><button type="button" class="text-button" data-aside-cancel>Cancel</button>`;
}

function startAside(kind) {
  if (!state.current) return;
  if (state.running) { showError("Wait for the tutor to finish first."); return; }
  if (state.current.aside) { announce("You're already in an aside. End it first to start another."); return; }
  state.pendingAside = kind;
  hideSuggest();
  preparePrompt(ASIDE[kind].prompt, true);
  renderAsideChip();
  announce(`${ASIDE[kind].chip} starts when you send. Edit the request first if you like.`);
}

async function endAside() {
  const s = state.current;
  if (!s) return;
  try {
    state.current = await api(`/api/session/${s.id}/aside`, {kind: null});
    renderAsideChip();
    announce(`Aside ended. Back to ${levelName()} from your next message.`);
  } catch (e) { showError(e.message); }
}

function cancelPending() {
  const kind = state.pendingAside;
  state.pendingAside = null;
  const input = $("#input"), prompt = kind && ASIDE[kind].prompt;
  if (prompt && input.value.includes(prompt)) {
    input.value = input.value.replace(prompt, "").replace(/\n{3,}/g, "\n\n").trim();
    input.dispatchEvent(new Event("input", {bubbles: true}));
  }
  renderAsideChip();
}

$$("[data-aside]").forEach(b => b.addEventListener("click", () => startAside(b.dataset.aside)));
$("#aside-chip")?.addEventListener("click", e => {
  if (e.target.closest("[data-aside-end]")) endAside();
  if (e.target.closest("[data-aside-cancel]")) cancelPending();
});

// The app's suggestion, after a turn where he said he's stuck or doesn't remember. "Not now" quiets it for a while.
function showSuggest(kind) {
  const box = $("#coach-suggest"), s = state.current;
  if (!box || !s || !ASIDE[kind] || s.aside || state.pendingAside) return;
  if ((s.messages?.length || 0) < readLocal("suggest-quiet:" + s.id, 0)) return;
  const text = kind === "revision"
    ? "You said you don't remember this one. A quick revision recaps what it needs, then you keep practising."
    : "Stuck on this one? An aside builds the idea up from the basics, then brings you back to this question.";
  box.innerHTML = `<span>${text}</span><span class="coach-suggest-actions"><button type="button" class="ghost" data-suggest-take="${kind}">${ASIDE[kind].label}</button><button type="button" class="text-button" data-suggest-dismiss>Not now</button></span>`;
  box.hidden = false;
}
function hideSuggest() { const box = $("#coach-suggest"); if (box) box.hidden = true; }
$("#coach-suggest")?.addEventListener("click", e => {
  const take = e.target.closest("[data-suggest-take]");
  if (take) startAside(take.dataset.suggestTake);
  if (e.target.closest("[data-suggest-dismiss]")) {
    const s = state.current;
    if (s) writeLocal("suggest-quiet:" + s.id, (s.messages?.length || 0) + 12);   // about six of his messages
    hideSuggest();
  }
});

window.coachAside = startAside;
window.coachOpen = () => { renderAsideChip(); hideSuggest(); state.lastAsideKind = state.current?.aside?.kind || null; };
window.coachAfterTurn = ev => {
  const had = state.lastAsideKind;
  renderAsideChip();
  const now = state.current?.aside?.kind || null;
  if (had && !now) announce(`Aside done. Back to ${levelName()}.`);
  state.lastAsideKind = now;
  if (ev?.suggest) showSuggest(ev.suggest); else hideSuggest();
};

// ------------------------------------------------------------ "What does that mean?"
function tutorSelection() {
  const sel = getSelection(), text = sel ? String(sel).replace(/\s+/g, " ").trim() : "";
  const node = sel?.anchorNode;
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  return text && text.length <= 80 && el?.closest(".msg.tutor") ? text : "";
}
let termOnPress = null;
$$("[data-define]").forEach(b => {
  b.addEventListener("mousedown", e => { termOnPress = tutorSelection(); e.preventDefault(); });
  b.addEventListener("click", () => {
    const term = termOnPress ?? tutorSelection();
    termOnPress = null;
    if (term) { preparePrompt(`What does “${term}” mean? Define it in plain words (with a picture if it helps), then go back to the question.`, true); return; }
    preparePrompt("What does “” mean? Define it in plain words (with a picture if it helps), then go back to the question.", true);
    const input = $("#input"), at = input.value.lastIndexOf("“”") + 1;
    input.setSelectionRange(at, at);
    announce("Type the word between the quotes, or select a word in the tutor's reply and press the button again.");
  });
});

// ------------------------------------------------------------ his notebook: watch-outs and terms
const shortDay = iso => { const d = new Date(iso + "T12:00:00"); return isNaN(d) ? iso : d.toLocaleDateString(undefined, {month: "short", day: "numeric"}); };
window.coachCards = (plan, onPrep = false) => {
  const w = plan?.watchouts || [], t = (plan?.terms || []).filter(r => r.term);
  if (!w.length && !t.length) return "";
  let html = `<div class="coach-cards${onPrep ? " on-prep" : ""}">`;
  if (w.length) html += `<section class="coach-card" aria-labelledby="wo-h"><div class="coach-head"><div><h3 id="wo-h">Your watch-outs</h3>
    <p>Slips you've made more than once, from your session logs. Fix them now and they're free marks.</p></div>
    <button type="button" class="ghost" data-wo-all>Check me on all ${w.length}</button></div>
    <ol class="wo-list">${w.map((r, i) => `<li><span class="wo-slip" data-md="${esc(r.slip)}">${esc(r.slip)}</span><span class="wo-meta">seen ${esc(r.seen || "1")}×${r.last ? ` · last ${esc(shortDay(r.last))}` : ""}</span><button type="button" class="text-button" data-wo="${i}">Quick check</button></li>`).join("")}</ol></section>`;
  if (t.length) html += `<details class="coach-card coach-terms"${onPrep ? "" : " open"}><summary><h3>Terms you asked about <span>${t.length}</span></h3></summary>
    <dl>${t.map(r => `<div><dt data-md="${esc(r.term)}">${esc(r.term)}</dt><dd><span data-md="${esc(r["plain meaning"] || r.meaning || "")}">${esc(r["plain meaning"] || r.meaning || "")}</span>${r.concept ? ` <span class="coach-concept">${esc(r.concept)}</span>` : ""}</dd></div>`).join("")}</dl>
    <button type="button" class="ghost" data-terms-quiz>Quiz me on these</button></details>`;
  return html + "</div>";
};
window.coachWire = el => {
  // Cells may hold $…$ math: render them like chat text (KaTeX), inline.
  el.querySelectorAll(".coach-cards [data-md]").forEach(n => {
    if (typeof renderMarkdown !== "function" || !/[$*_`]/.test(n.dataset.md)) return;
    renderMarkdown(n, n.dataset.md);
    const p = n.querySelector(":scope > p");
    if (p && n.children.length === 1) p.replaceWith(...p.childNodes);
  });
  el.querySelector(".coach-cards")?.addEventListener("click", e => {
    const w = state.plan?.watchouts || [];
    const one = e.target.closest("[data-wo]");
    if (one) { const r = w[+one.dataset.wo]; if (r) preparePrompt(`Quick check on my watch-out: ${r.slip}. Give me a fresh problem that tests it, cold, then tell me whether the slip showed up.`); }
    if (e.target.closest("[data-wo-all]")) preparePrompt("Run through my watch-outs (watchouts.md) one at a time: a fresh, cold problem for each, then tell me whether the slip showed up. Update the seen counts.");
    if (e.target.closest("[data-terms-quiz]")) preparePrompt("Quiz me on the terms I asked about (terms.md): name a term, I explain it in my own words, you correct me. One at a time.");
  });
};

// ------------------------------------------------------------ app wishlist
function wishDialog() {
  let d = $("#wish-dialog");
  if (d) return d;
  d = document.createElement("dialog");
  d.id = "wish-dialog";
  d.setAttribute("aria-labelledby", "wish-title");
  d.innerHTML = `<div class="dialog-head"><h2 id="wish-title">App wishlist</h2><button type="button" class="icon" data-wish-close aria-label="Close wishlist">${icon("close")}</button></div>
    <p class="subtle">Changes you'd like in Catch-up. They're saved to APP_REQUESTS.md for the next build session, so studying isn't interrupted. Tutors add to it too when you ask them mid-session.</p>
    <form id="wish-form"><label for="wish-text">Suggest a change</label><textarea id="wish-text" rows="3" maxlength="1000" placeholder="e.g. let me pin a plot next to the chat"></textarea>
    <div id="wish-error" class="form-error" role="alert"></div><div class="dialog-actions"><button type="submit" class="primary">Add to wishlist</button></div></form>
    <h3 class="wish-sub">Logged so far</h3><ul id="wish-list" class="wish-list"></ul>`;
  document.body.append(d);
  d.querySelector("[data-wish-close]").onclick = () => d.close();
  d.addEventListener("click", e => { if (e.target === d) d.close(); });
  d.querySelector("#wish-form").onsubmit = async e => {
    e.preventDefault();
    const box = d.querySelector("#wish-text");
    try {
      renderWishes(await api("/api/requests", {text: box.value, course: state.course || ""}));
      box.value = "";
      d.querySelector("#wish-error").textContent = "";
      announce("Added to the app wishlist.");
    } catch (err) { d.querySelector("#wish-error").textContent = err.message; }
  };
  d.querySelector("#wish-list").addEventListener("change", async e => {
    const cb = e.target.closest("[data-line]");
    if (!cb) return;
    try { renderWishes(await api("/api/requests/done", {line: +cb.dataset.line, done: cb.checked})); }
    catch (err) { showError(err.message); }
  });
  return d;
}
function renderWishes(list) {
  const ul = $("#wish-list");
  if (!ul) return;
  ul.innerHTML = list.length ? list.slice().reverse().map(r => `<li class="${r.done ? "done" : ""}"><label><input type="checkbox" data-line="${r.line}"${r.done ? " checked" : ""}><span>${esc(r.text)}</span></label></li>`).join("")
    : `<li class="empty">Nothing yet.</li>`;
}
window.coachWishlist = async (focusNew) => {
  const d = wishDialog();
  if (!d.open) d.showModal();
  try { renderWishes(await api("/api/requests")); } catch (e) { showError(e.message); }
  (focusNew ? d.querySelector("#wish-text") : d.querySelector("[data-wish-close]")).focus();
};
})();
