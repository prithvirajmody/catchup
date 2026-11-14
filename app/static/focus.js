"use strict";
// Focus blocks: a timer he starts himself (50/10 by default, 25/5 optional). Planned breaks are what make a
// long study day sustainable. State lives in localStorage so a reload or a closed tab keeps the block.
// The header shows minutes left, updated every 15 s (no ticking seconds). Loaded before app.js; defines
// functions only and starts its ticker once app.js has wired the DOM (focusInit).

const FOCUS_BREAK = {50: 10, 25: 5};
let focusTicker = null;

const focusState = () => readLocal("focus", null);  // {phase: "focus"|"break", started, ends, minutes, startMastered}
const focusLength = () => readLocal("focusLength", 50) === 25 ? 25 : 50;
const focusRunning = () => focusState()?.phase === "focus";
const focusLeft = f => Math.max(0, Math.ceil((f.ends - Date.now()) / 60000));

function focusMasteredToday() { return calData?.ledger?.today.mastered.length ?? 0; }

// Before a block: the checklist he set (phone in another room…) and his study-only treat. Near bedtime, a shorter
// block or a wrap-up instead. Both can be passed straight through with {ready: true}.
function startFocus(minutes = focusLength(), opts = {}) {
  const toBed = typeof calToBed === "function" && calData ? calToBed() : 999;
  if (!opts.ready && !opts.late && toBed <= 60) {
    const fits = toBed >= 25;
    return focusDialog(toBed < 0 ? "It’s past your bedtime" : `Bedtime is in ${toBed} minutes`,
      "Sleep is when today’s work sets in, and a short night costs more than one more block gains. " +
      (fits ? "A 25-minute block fits; then wrap up with a next question." : "Wrap up now with a next question, and it’ll be waiting tomorrow."), [
        ...(fits ? [["primary", "Start 25 minutes", () => startFocus(25, {late: true})]] : []),
        [fits ? "ghost" : "primary", "Wrap up instead", () => { $("#focus-dialog").close(); if (state.current) $("#btn-wrap").click(); else location.hash = "calendar"; }],
        ["text-button", `Start ${minutes} anyway`, () => startFocus(minutes, {late: true})],
      ]);
  }
  const h = calData?.habits, skip = readLocal("checklistSkip", "") === isoOf(new Date());
  if (!opts.ready && h && (h.checklist.length || h.treat) && !skip) {
    focusDialog(`Before your ${minutes} minutes`, "", [
      ["primary", `Start ${minutes} minutes`, () => {
        if ($("#focus-skip")?.checked) writeLocal("checklistSkip", isoOf(new Date()));
        startFocus(minutes, {ready: true, late: true});
      }],
      ["text-button", "Not now", () => $("#focus-dialog").close()],
    ]);
    const body = $("#focus-dialog p");
    body.outerHTML = `${h.checklist.length ? `<ul class="focus-check">${h.checklist.map((c, i) => `<li><label><input type="checkbox" id="fc-${i}"> ${esc(c)}</label></li>`).join("")}</ul>` : ""}
      ${h.treat ? `<p class="focus-treat">Your study-only treat: ${esc(h.treat)}</p>` : ""}
      <label class="focus-skip"><input type="checkbox" id="focus-skip"> Skip this checklist for the rest of today</label>`;
    return;
  }
  writeLocal("focusLength", minutes);
  writeLocal("focus", {phase: "focus", started: Date.now(), ends: Date.now() + minutes * 60000, minutes, startMastered: focusMasteredToday()});
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
  $("#focus-dialog")?.close();
  focusTick();
  announce(`Focus block started: ${minutes} minutes. A break prompt appears at the end.`);
  if (state.view === "calendar") renderWorkspace();
}

function startBreak(minutes) {
  const f = focusState();
  minutes = minutes || FOCUS_BREAK[f?.minutes] || 10;
  writeLocal("focus", {phase: "break", started: Date.now(), ends: Date.now() + minutes * 60000, minutes});
  $("#focus-dialog")?.close();
  focusTick();
  announce(`Break started: ${minutes} minutes.`);
}

function stopFocus(message = "Focus block ended.") {
  writeLocal("focus", null);
  $("#focus-dialog")?.close();
  focusTick();
  announce(message);
  if (state.view === "calendar") renderWorkspace();
}

function focusNotify(title, body) {
  if (!document.hidden || !("Notification" in window) || Notification.permission !== "granted") return;
  try { new Notification(title, {body, icon: "/static/icon.svg", tag: "catchup-focus"}); } catch { /* not supported here */ }
}

async function focusDone(f) {
  writeLocal("focus", {...f, phase: "done"});
  try { await loadCalendar(); } catch { /* the dialog still works offline */ }
  const mastered = Math.max(0, focusMasteredToday() - (f.startMastered || 0));
  const brk = FOCUS_BREAK[f.minutes] || 10;
  const ideas = ["Walk to the end of the street and back.", "Stand, stretch your back and shoulders, refill your water.",
                 "Step outside or open a window, and look at something far away.", "Make tea and do nothing else while it steeps.",
                 "Ten slow squats, then water."];
  const idea = ideas[(readLocal("breakIdea", 0) + 1) % ideas.length];
  writeLocal("breakIdea", ideas.indexOf(idea));
  const what = mastered ? `${mastered} concept${mastered > 1 ? "s" : ""} mastered in this block.` : "No new concepts marked mastered in this block. Groundwork counts; the checks come next.";
  focusDialog(`${f.minutes} minutes done`, `${what} Take ${brk}, away from screens: ${idea} Scrolling doesn’t rest your attention; moving does.`, [
    ["primary", `Take ${brk} minutes`, () => startBreak(brk)],
    ["ghost", "Keep going for 25 more", () => startFocus(25)],
    ["text-button", "Stop for now", () => stopFocus("Nice place to stop. The plan keeps your spot.")],
  ]);
  focusNotify("Focus block done", `${what} Time for a ${brk}-minute break.`);
}

function focusBreakOver() {
  writeLocal("focus", null);
  const hook = state.current ? state.sessions.find(s => s.id === state.current.id)?.next_question : null;
  focusDialog("Break’s over", hook ? `Your next question is waiting: “${hook}”` : "Pick up the next question while it’s still warm.", [
    ["primary", "Back to it", () => {
      startFocus();
      if (hook) preparePrompt(`Let's pick up where we stopped. ${hook}`);
      else if (state.current) $("#input").focus();
      else location.hash = "calendar";
    }],
    ["text-button", "Not yet", () => $("#focus-dialog").close()],
  ]);
  focusNotify("Break’s over", "Back to it when you’re ready.");
}

function focusDialog(title, text, actions) {
  let d = $("#focus-dialog");
  if (!d) {
    d = document.createElement("dialog");
    d.id = "focus-dialog";
    d.setAttribute("aria-labelledby", "focus-title");
    document.body.append(d);
  }
  d.innerHTML = `<h2 id="focus-title">${esc(title)}</h2><p>${esc(text)}</p><div class="dialog-actions">${actions.map(([cls, label], i) =>
    `<button class="${cls}" data-focus-act="${i}">${esc(label)}</button>`).join("")}</div>`;
  $$("[data-focus-act]", d).forEach(b => b.onclick = () => actions[+b.dataset.focusAct][2]());
  if (!d.open) d.showModal();
  $("[data-focus-act]", d)?.focus();
}

// At the start time he set for today, remind him once (snooze 15 min), unless a block is already running.
function focusStartReminder() {
  if (!calData || calPreview() || $("#focus-dialog")?.open || focusState()) return;
  const today = calData.days.find(d => d.date === calData.today), at = today?.start_time;
  if (!at) return;
  const [h, m] = at.split(":").map(Number), now = new Date(), start = new Date(now); start.setHours(h, m, 0, 0);
  const seen = readLocal("startReminder", {});
  if (seen.date === calData.today && (seen.done || Date.now() < (seen.snooze || 0))) return;
  if (now < start || now - start > 3 * 3600e3) return;
  const block = calNow()?.block;
  writeLocal("startReminder", {date: calData.today, done: true});
  focusDialog(`It’s ${calTime(at)}, your start time`, block ? `First up: ${block.course_title} ${block.title}${block.detail ? " · " + block.detail : ""}.` : "Your plan for today is ready on This week.", [
    ["primary", "Start a focus block", () => { startFocus(); if (block && !state.current) calStart(block); }],
    ["ghost", "In 15 minutes", () => { writeLocal("startReminder", {date: calData.today, snooze: Date.now() + 15 * 60000}); $("#focus-dialog").close(); }],
    ["text-button", "Not today", () => $("#focus-dialog").close()],
  ]);
  focusNotify("Time to start", block ? `${block.course_title} ${block.title}` : "Your plan is ready.");
}

function focusTick() {
  focusStartReminder();
  const f = focusState(), btn = $("#btn-focus");
  if (f && (f.phase === "focus" || f.phase === "break") && Date.now() >= f.ends) {
    if (f.phase === "focus") focusDone(f); else focusBreakOver();
  }
  const g = focusState();
  if (btn) {
    if (g?.phase === "focus") { btn.textContent = `Focus · ${focusLeft(g)} min left`; btn.setAttribute("aria-pressed", "true"); }
    else if (g?.phase === "break") { btn.textContent = `Break · ${focusLeft(g)} min`; btn.setAttribute("aria-pressed", "true"); }
    else { btn.textContent = "Focus"; btn.setAttribute("aria-pressed", "false"); }
    btn.title = g?.phase === "focus" ? "End this focus block" : g?.phase === "break" ? "End the break" : `Start a ${focusLength()}-minute focus block`;
  }
}

function focusClick() {
  const f = focusState();
  if (f?.phase === "focus") {
    focusDialog("End this focus block?", `${focusLeft(f)} minutes left. Ending early is fine; the break prompt won’t appear.`, [
      ["ghost", "Keep going", () => $("#focus-dialog").close()],
      ["primary", "End block", () => stopFocus()],
    ]);
  } else if (f?.phase === "break") {
    startFocus();
  } else {
    startFocus();
  }
}

function focusInit() {
  const bar = $(".bar-actions");
  if (bar && !$("#btn-focus")) {
    const b = document.createElement("button");
    b.id = "btn-focus"; b.className = "ghost focus-btn"; b.type = "button";
    b.onclick = focusClick;
    bar.prepend(b);
  }
  focusTick();
  clearInterval(focusTicker);
  focusTicker = setInterval(focusTick, 15000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) focusTick(); });
  window.addEventListener("storage", e => { if (e.key === "catchup:focus") focusTick(); });
}
