"use strict";
// Momentum (server.py "momentum"): easing back in instead of opening cold on the hardest question.
// - The warm-up: after a Focus break or time away, a couple of easier questions build back up to the one he stopped on.
// - The step size moves by itself: three right answers in a row make the questions a notch harder (up to Big steps),
//   two slips make them a notch smaller. The dots beside the slider show the run. Undo is one click; Ctrl/⌘+K turns
//   it off.
// - The daily opener: the first time he studies a course each day, a few cold questions on what he has mastered
//   (spaced reviews) and rematches of questions he missed.
// - Just one question: the smallest possible start, from This week, the start-time reminder or Ctrl/⌘+K.
// Uses app.js globals (state, $, esc, api, send, setStep, STEPS, preparePrompt, announce, showError, readLocal,
// writeLocal, openSession, refreshSide) plus calData/calNow (calendar.js), isoOf (prep.js), focusState (focus.js).
(() => {
const AWAY_MIN = 15;      // minutes since his last message that count as coming back
const LEFT_MIN = 5;       // the tab has to have been out of sight this long, or he's just thinking it through
const TEXT = {
  break: "I'm back from my break.",
  away: "I'm back. Warm me up, then the question we stopped on.",
  "new day": "I'm back. Warm me up, then the question we stopped on.",
  opener: "Daily opener first, then pick up where I left off.",
  openerOnly: "Daily opener.",
  one: "Just one question.",
};

const autoStep = () => readLocal("autoStep", true) !== false;
const toChat = () => { if (state.view !== "session") setView("session", false); };
const today = () => isoOf(new Date());
const lastMsg = s => s?.messages?.[s.messages.length - 1];
const minutesSince = ts => (Date.now() / 1000 - ts) / 60;
const dayOf = ts => isoOf(new Date(ts * 1000));
const plural = (n, word, many = word + "s") => `${n} ${n === 1 ? word : many}`;
const awayText = m => m < 90 ? `${Math.round(m)} minutes away` : m < 36 * 60 ? `About ${Math.round(m / 60)} hours away` : `${Math.round(m / 1440)} days away`;

function cleanRun(s) {
  let n = 0;
  for (const r of [...(s?.momentum?.run || [])].reverse()) { if (r !== "right") break; n++; }
  return n;
}

function openerDue(course) {
  const o = typeof calData !== "undefined" ? calData?.openers?.[course] : null;
  if (!o || o.done || !(o.reviews + o.rematches) || readLocal("opener-skip:" + course, "") === today()) return null;
  return o;
}
const openerLine = o => [o.reviews ? plural(o.reviews, "review") : "", o.rematches ? plural(o.rematches, "rematch", "rematches") : ""]
  .filter(Boolean).join(" and ");

// ------------------------------------------------------------ the bar above the study tools
function showBar(kind, html) {
  const bar = $("#momentum-bar");
  if (!bar) return null;
  bar.innerHTML = html;
  bar.dataset.kind = kind;
  bar.hidden = false;
  return bar;
}
function hideBar(...kinds) {
  const bar = $("#momentum-bar");
  if (!bar || bar.hidden || (kinds.length && !kinds.includes(bar.dataset.kind))) return;
  bar.hidden = true;
  bar.replaceChildren();
  delete bar.dataset.kind;
}

// Coming back to a session: offer the warm-up (and, on a new day, the opener first). Typing an answer instead is
// fine: the offer never blocks the box, and nothing is sent until he picks one.
function checkReturn(opened) {
  const s = state.current;
  if (!s || state.running || state.view !== "session") return;
  if (s.warmup || s.opener) { hideBar("back", "opener-offer"); return; }
  const f = typeof focusState === "function" ? focusState() : null;
  if (f?.phase === "break" || $("#focus-dialog")?.open) return;
  const last = lastMsg(s);
  if (!last) {                                   // a new session: today's opener for this course, if any
    const op = openerDue(s.course);
    if (op) showBar("opener-offer", `<p><strong>Daily opener</strong> · ${esc(openerLine(op))}, about ${op.reviews + op.rematches} minutes.
      Quick cold questions on what you’ve already mastered, so it stays put.</p>
      <div class="mo-actions"><button class="primary" data-mo="opener-only">Start the opener</button><button class="text-button" data-mo="opener-skip">Not today</button></div>`);
    return;
  }
  if (last.role !== "tutor" || !last.ts || !opened) return;
  const gap = minutesSince(last.ts);
  if (gap < AWAY_MIN || readLocal("back-dismiss:" + s.id, 0) === last.ts) return;
  const why = dayOf(last.ts) !== today() ? "new day" : gap >= 30 ? "away" : "break";
  const op = why === "new day" ? openerDue(s.course) : null;
  const steps = why === "break" ? "one easier question" : "two easier questions";
  const tease = s.teaser ? `<p class="mo-tease"><span>Where you left off</span>${esc(s.teaser)}</p>` : "";
  showBar("back", `<p><strong>${why === "new day" ? "New day." : "Welcome back."}</strong> ${esc(awayText(gap))}.
    ${op ? `Start with today’s opener (${esc(openerLine(op))}, about ${op.reviews + op.rematches} minutes), then a warm-up: ${steps} before the one you stopped on.`
         : `Warm up first: ${steps}, then the one you stopped on.`}</p>${tease}
    <div class="mo-actions"><button class="primary" data-mo="back" data-why="${why}" data-away="${Math.round(gap)}">${op ? "Start" : "Warm me up"}</button>
    ${op ? `<button class="ghost" data-mo="back-no-opener" data-why="${why}" data-away="${Math.round(gap)}">Warm-up only</button>` : ""}
    <button class="text-button" data-mo="back-dismiss" data-ts="${last.ts}">Straight to the question</button></div>`);
}

// ------------------------------------------------------------ starting things
async function comeBack(why, away, {opener = true} = {}) {
  const s = state.current;
  if (!s) return false;
  if (state.running) { showError("Wait for the tutor to finish first."); return false; }
  hideBar();
  toChat();
  const op = opener && why === "new day" && openerDue(s.course);
  if (op) await send(TEXT.opener, {opener: true, warmup: {why, away}});
  else await send(TEXT[why], {warmup: {why, away}});
  return true;
}

// "Pick up where you left off" (This week) and Back to it (after a break): a warm-up when he's been away, the plain
// hook when he was here a minute ago.
async function resume(why) {
  const s = state.current, last = lastMsg(s);
  if (!s) return;
  if (why) return comeBack(why, null);
  const gap = last?.ts ? minutesSince(last.ts) : 0;
  if (!last || gap < AWAY_MIN) {
    if (s.next_question) preparePrompt(`Let's pick up where we stopped. ${s.next_question}`);
    return;
  }
  return comeBack(dayOf(last.ts) !== today() ? "new day" : gap >= 30 ? "away" : "break", Math.round(gap));
}

async function startOpener() {
  if (!state.current) return;
  if (state.running) return showError("Wait for the tutor to finish first.");
  hideBar();
  toChat();
  await send(TEXT.openerOnly, {opener: true});
}

// Just one question: open (or start) this course's session and ask straight away.
async function oneQuestion(course) {
  if (state.running) return showError("Wait for the tutor to finish first.");
  course = course || state.course || (typeof calNow === "function" ? calNow()?.block?.course : null);
  if (!course) return showError("Pick a course first.");
  if (state.current?.course !== course) {
    let sid = state.sessions.find(x => x.course === course)?.id;
    if (!sid) {
      const pref = state.preferences || {}, made = await api("/api/session", {course, engine: pref.engine || "claude", model: pref.model ?? "opus"});
      await refreshSide();
      sid = made.id;
    }
    await openSession(sid);
    history.replaceState(null, "", `#${sid}`);
  }
  hideBar();
  toChat();
  await send(TEXT.one, {warmup: {why: "one"}});
}

async function endDetour(kind) {
  const s = state.current;
  if (!s) return;
  if (state.running) return showError("Wait for the tutor to finish first.");
  try {
    state.current = await api(`/api/session/${s.id}/${kind}/end`, {});
    render();
    if (kind === "warmup") preparePrompt("Skip the warm-up: give me the question we stopped on.");
    else preparePrompt("Skip the rest of the opener. Let's get to today's work.");
  } catch (e) { showError(e.message); }
}

// ------------------------------------------------------------ the chip, the dots, and after each turn
function renderChip() {
  const chip = $("#warm-chip"), s = state.current, w = s?.warmup, o = s?.opener;
  if (!chip) return;
  chip.hidden = !(w || o);
  if (o) chip.innerHTML = `<span class="aside-dot" aria-hidden="true"></span><span><strong>Daily opener</strong> · question ${Math.max(1, Math.min(o.at, o.items.length))} of ${o.items.length}</span><button type="button" class="text-button" data-mo-end="opener">Skip the rest</button>`;
  else if (w) chip.innerHTML = `<span class="aside-dot" aria-hidden="true"></span><span><strong>Warm-up</strong> · ${Math.max(1, Math.min(w.at, w.stages.length))} of ${w.stages.length}, building back to where you stopped</span><button type="button" class="text-button" data-mo-end="warmup">Skip warm-up</button>`;
  else chip.replaceChildren();
}

function renderDots() {
  const el = $("#run-dots"), s = state.current;
  if (!el) return;
  const n = cleanRun(s), show = !!s && autoStep() && n > 0 && !s.warmup && !s.opener && !s.aside;
  el.hidden = !show;
  if (!show) { el.replaceChildren(); el._n = 0; return; }
  const top = stepLevel() >= 4, left = 3 - Math.min(n, 3);
  const label = `${n} right in a row.${top ? "" : left ? ` ${left === 1 ? "One more" : "Two more"} and the questions get a notch harder.` : ""}`;
  const grew = n > (el._n || 0) && el._sid === s.id;
  el._n = n; el._sid = s.id;
  el.innerHTML = [0, 1, 2].map(i => `<span class="${i < n ? (grew && i === Math.min(n, 3) - 1 ? "on new" : "on") : ""}"></span>`).join("");
  el.title = label;
  el.setAttribute("aria-label", label);
}

function render() { renderChip(); renderDots(); }

// A move the server made while this tab wasn't listening (a reconnect, another tab): apply it to the slider once.
function syncMoved() {
  const s = state.current, mv = s?.momentum?.moved;
  if (!mv?.at || readLocal("moved-seen:" + s.id, 0) >= mv.at) return;
  writeLocal("moved-seen:" + s.id, mv.at);
  if (s.step === mv.to) setStep(mv.to);
}

function showMoved(mv) {
  const up = mv.to > mv.from, [name] = STEPS[mv.to - 1];
  setStep(mv.to);
  showBar("moved", `<p>${up ? "Three right in a row, so the questions get a notch harder" : "Two slips in a row, so the steps get a notch smaller"}:
    <strong>step size ${mv.to} · ${esc(name)}</strong>.</p>
    <div class="mo-actions"><button class="text-button" data-mo="undo" data-to="${mv.from}">Undo</button></div>`);
  announce(`Step size moved to ${mv.to} of 5, ${name}, after ${mv.why}.`);
}

window.momentumAfterTurn = ev => {
  hideBar("moved", "opener-done");
  const s = state.current;
  if (ev?.moved && s) { writeLocal("moved-seen:" + s.id, s.momentum?.moved?.at || Date.now() / 1000); showMoved(ev.moved); }
  else syncMoved();
  const od = ev?.opener_done;
  if (od) {
    const won = od.won?.filter(Boolean) || [];
    const lines = [won.length ? `Rematch won: ${won.join(", ")}` : "", od.right < od.total ? "The ones that slipped come back in a later opener." : ""].filter(Boolean);
    if (typeof celebrationsOn === "function" && celebrationsOn() && typeof celebrateShow === "function")
      celebrateShow({title: `Daily opener: ${od.right} of ${od.total}`, lines, big: od.right === od.total && od.total >= 3});
    else showBar("opener-done", `<p><strong>Daily opener: ${od.right} of ${od.total}.</strong> ${esc(lines.join(". "))}</p>`);
  }
  if (ev?.warmup_done) announce("Warmed up. Back on the question you stopped on.");
  render();
};
window.momentumOpen = () => { hideBar(); syncMoved(); render(); checkReturn(true); };
window.momentumSending = () => hideBar();
window.momentumAuto = autoStep;
window.momentumBack = comeBack;
window.momentumResume = resume;
window.momentumOne = oneQuestion;
window.momentumCommands = () => [
  ["Just one question", "Start with one short question", () => oneQuestion()],
  ...(state.current ? [["Warm me up", "A couple of easier questions, then back to where you stopped", () => comeBack("away", null, {opener: false})]] : []),
  ...(state.current && openerDue(state.course) ? [["Daily opener", openerLine(openerDue(state.course)), () => startOpener()]] : []),
  [autoStep() ? "Stop adjusting step size automatically" : "Adjust step size automatically", autoStep() ? "Now on: three right in a row → harder, two slips → smaller" : "Now off",
   () => { writeLocal("autoStep", !autoStep()); render(); announce(autoStep() ? "Step size adjusts itself again." : "Step size stays where you put it."); }],
];

$("#momentum-bar")?.addEventListener("click", e => {
  const b = e.target.closest("[data-mo]");
  if (!b) return;
  const act = b.dataset.mo, away = +b.dataset.away || null;
  if (act === "back") safeAction(() => comeBack(b.dataset.why, away))();
  if (act === "back-no-opener") safeAction(() => comeBack(b.dataset.why, away, {opener: false}))();
  if (act === "back-dismiss") { if (state.current) writeLocal("back-dismiss:" + state.current.id, +b.dataset.ts); hideBar(); $("#input")?.focus(); }
  if (act === "opener-only") safeAction(startOpener)();
  if (act === "opener-skip") { if (state.current) writeLocal("opener-skip:" + state.current.course, today()); hideBar(); }
  if (act === "undo") { setStep(+b.dataset.to, true); hideBar(); }
});
$("#warm-chip")?.addEventListener("click", e => {
  const b = e.target.closest("[data-mo-end]");
  if (b) endDetour(b.dataset.moEnd);
});
$("#step-range")?.addEventListener("change", renderDots);

// He left (tab hidden, window in the background) and came back after a while: offer the warm-up then.
let leftAt = null;
const left = () => { leftAt ??= Date.now(); };
const back = () => {
  const was = leftAt;
  leftAt = null;
  if (was && Date.now() - was >= LEFT_MIN * 60000) checkReturn(true);
};
document.addEventListener("visibilitychange", () => (document.hidden ? left() : back()));
window.addEventListener("blur", left);
window.addEventListener("focus", back);
})();
