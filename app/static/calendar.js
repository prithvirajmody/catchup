"use strict";
// This week: one study calendar across every course (GET /api/calendar). The server plans the blocks
// from calendar.json + every roadmap and rebalances on each read; this file only draws it and wires
// actions. Loaded before app.js and only defines functions; app.js routes #calendar here and asks
// calFocus() for the session focus strip. Reuses prep.js helpers (prepToday, slashDay, longDay, PREP_STATUS).

let calData = null;
let calEditing = null;  // ISO date whose hours editor is open
let calZoom = {};       // exam course -> lecture shown zoomed in the mastery field
let calLedgerOpen = false;
let calStartEditing = null;  // ISO date whose start-time editor is open
let calHabitsOpen = false;

// Minutes until bedtime (negative once past it; after midnight counts as past the previous evening's bedtime).
function calToBed(now = new Date()) {
  const [h, m] = (calData?.habits?.bedtime || "23:30").split(":").map(Number);
  let left = h * 60 + m - (now.getHours() * 60 + now.getMinutes());
  // Up to 6 h after bedtime counts as past it (00:30 is 1 h past 23:30); anything else is before the next one.
  left = left > 1080 ? left - 1440 : left < -360 ? left + 1440 : left;
  return left;
}
const calTime = t => { const [h, m] = t.split(":").map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString([], {hour: "numeric", minute: "2-digit"}); };
const CAL_KIND = {concepts: "Study", review: "Review", warmup: "Warm-up", task: "Task"};

const calPreview = () => new URLSearchParams(location.search).get("today");
const calColor = slug => `var(--p${Math.max(0, state.courses.findIndex(c => c.slug === slug)) % 5})`;
const calMinutes = m => m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}` : `${m} min`;
const calHours = h => `${+h.toFixed(2)} h`;

async function loadCalendar() {
  const q = calPreview();
  calData = await api("/api/calendar" + (q ? `?today=${encodeURIComponent(q)}` : ""));
  if (typeof celebrateCheck === "function") celebrateCheck(calData);
  return calData;
}

function calBlockAt(ref) {
  const day = calData?.days.find(d => d.date === ref?.date);
  return day ? day.blocks[ref.index] : null;
}

// The first unfinished block today, or the next day that has one.
function calNow() { return calData?.now ? {...calData.now, block: calBlockAt(calData.now)} : null; }

// ---------------------------------------------------------------- actions
async function calStart(block, mode = "new") {
  if (state.running) return showError("Stop the response or wait for it to finish before switching sessions.");
  const latest = state.sessions.find(s => s.course === block.course);
  if (mode === "hook" && latest) {   // after time away, a warm-up (and today's opener) instead of the cold question
    await openSession(latest.id);
    history.replaceState(null, "", `#${latest.id}`);
    if (typeof window.momentumResume === "function") await window.momentumResume();
    else if (latest.next_question) preparePrompt(`Let's pick up where we stopped. ${latest.next_question}`);
    return;
  }
  if (mode === "continue" && latest) {
    await openSession(latest.id);
    history.replaceState(null, "", `#${latest.id}`);
    preparePrompt(block.prompt);
  } else {
    openNew(block.course, block.prompt);
  }
}

async function calPost(path, body, message) {
  calData = await api(path, body);
  renderWorkspace();
  announce(message);
}

// ---------------------------------------------------------------- pieces
// Shape vocabulary shared with the design system: ● mastered · ◆ in progress · ○ not checked · ! shaky (needs you).
const CAL_MARK = {"mastered": "mastered", "mastered (placed)": "mastered", "in progress": "active", "shaky": "shaky"};
const calMarkClass = status => "mk-" + (CAL_MARK[status] || "queued");
const calStatusWord = status => status.startsWith("mastered") ? "mastered" : status === "queued" ? "not checked yet" : status;

function calTodayIds(course) {
  const today = calData.days.find(d => d.date === calData.today);
  return new Set((today?.blocks || []).filter(b => b.course === course).flatMap(b => b.ids));
}

// The signature visual: every concept in the exam's scope, one column per lecture, filling in as he masters them.
function calField(e) {
  const todays = calTodayIds(e.course), zoom = calZoom[e.course];
  if (zoom) {
    const lec = e.field.find(l => l.lec === zoom);
    if (lec) return `<div class="field-zoom">
      <button class="quiet field-back" data-field-back="${esc(e.course)}">All lectures</button>
      <h4>${esc(lec.lec)} · ${esc(lec.lecture)}</h4>
      <ul>${lec.concepts.map(c => `<li><button class="field-row" data-field-course="${esc(e.course)}" data-field-id="${esc(c.id)}">
        <span class="mk ${calMarkClass(c.status)}${todays.has(c.id) ? " today" : ""}" aria-hidden="true"></span>
        <span class="field-id">${esc(c.id)}</span><span class="field-name">${esc(prepShort(c.title))}</span>
        <span class="field-st">${esc(calStatusWord(c.status))}${todays.has(c.id) ? " · today" : ""}</span></button></li>`).join("")}</ul></div>`;
  }
  return `<div class="field" role="group" aria-label="${esc(e.course_title)} ${esc(e.name)}: concepts by lecture">${e.field.map(l => {
    const done = l.concepts.filter(c => c.status.startsWith("mastered")).length;
    return `<div class="field-col${done === l.concepts.length && done ? " complete" : ""}">
      <div class="field-marks">${l.concepts.map(c => `<button class="mk ${calMarkClass(c.status)}${todays.has(c.id) ? " today" : ""}"
        data-field-course="${esc(e.course)}" data-field-id="${esc(c.id)}" data-mk="${esc(e.course)}:${esc(c.id)}"
        aria-label="${esc(`${c.id} ${prepShort(c.title)}, ${calStatusWord(c.status)}${todays.has(c.id) ? ", in today's plan" : ""}. Draft a quiz request`)}"
        title="${esc(`${c.id} ${prepShort(c.title)} · ${calStatusWord(c.status)}`)}"></button>`).join("")}</div>
      <button class="field-lec" data-field-zoom="${esc(e.course)}" data-lec="${esc(l.lec)}" aria-label="Zoom into ${esc(l.lec)} ${esc(l.lecture)}">${esc(l.lec)}</button>
    </div>`;
  }).join("")}</div>`;
}

function calPace(e) {
  const p = e.pace || {};
  if (!p.remaining) return `<p class="cal-pace">Every concept in scope is checked. Use the review block for mixed practice.</p>`;
  const eve = slashDay(addDays(e.date, -1));
  if (p.rate === null || p.rate === undefined)
    return `<p class="cal-pace">${p.remaining} to go. That’s about ${p.needed ?? "?"} a study day to finish by ${esc(eve)}.</p>`;
  if (p.on_track)
    return `<p class="cal-pace">At your recent pace (${p.rate} a day) you finish by ${esc(slashDay(p.finish))}.</p>`;
  return `<p class="cal-pace needs">Recent pace ${p.rate} a day. You need ${p.needed} a day to finish by ${esc(eve)}.</p>`;
}

function calExamCard(e) {
  const days = e.days_left > 1 ? `in ${e.days_left} days` : e.days_left === 1 ? "tomorrow" : "today";
  return `<article class="cal-exam">
    <header class="cal-exam-head">
      <h3><span class="cal-exam-course">${esc(e.course_title)}</span> ${esc(e.name)}</h3>
      <p><strong>${esc(days)}</strong>, ${esc(longDay(e.date))}</p>
    </header>
    ${calField(e)}
    <p class="cal-exam-meta"><strong>${e.mastered}</strong> of ${e.total} mastered${e.shaky ? `, <span class="needs">${e.shaky} shaky</span>` : ""}</p>
    ${calPace(e)}
    ${e.fits ? "" : `<p class="cal-flag">${e.overflow.length} concepts don’t fit before the exam. Add hours or cover them in the review.</p>`}
  </article>`;
}

// One quiet line; the 14-day picture opens on click.
function calLedger() {
  const l = calData.ledger;
  if (!l) return "";
  const t = l.today, m = t.mastered.length;
  // the streak forgives: planned rest days and one missed day a week bridge it (server: study_ledger)
  const forgiven = [l.rest_days?.length ? `${l.rest_days.length} rest day${l.rest_days.length > 1 ? "s" : ""}` : "",
                    l.skipped?.length ? `${l.skipped.length} skip${l.skipped.length > 1 ? "s" : ""}` : ""].filter(Boolean).join(", ");
  const keep = l.streak_today ? "" : l.rest_today ? ". Rest day today, planned" : l.skip_used ? ". Study today to keep it" : ". Study today, or use this week's skip";
  const streak = l.streak ? `${l.streak}-day streak${forgiven ? ` (bridged by ${forgiven})` : ""}${keep}` : "Start a streak today";
  const max = Math.max(60, ...l.days.map(d => d.minutes));
  const strip = calLedgerOpen ? `<div class="ledger-strip" role="img" aria-label="Last 14 days: ${esc(l.days.map(d => `${slashDay(d.date)} ${d.minutes} minutes, ${d.mastered} mastered`).join("; "))}">
    ${l.days.map(d => `<div class="ledger-day${d.date === calData.today ? " today" : ""}" title="${esc(`${slashDay(d.date)}: ${d.minutes} min, ${d.mastered} mastered`)}">
      <span class="ledger-dots">${"●".repeat(Math.min(d.mastered, 8))}${d.mastered > 8 ? "+" : ""}</span>
      <span class="ledger-bar" style="height:${Math.round(d.minutes / max * 56)}px"></span>
      <span class="ledger-d">${esc(slashDay(d.date).split(" ")[0][0])}</span></div>`).join("")}
    <p class="ledger-key">Bars are minutes studied, dots are concepts mastered.</p></div>` : "";
  return `<section class="ledger"><button class="ledger-line" aria-expanded="${calLedgerOpen}" id="ledger-toggle">
    <span>Today <strong>${t.minutes} min</strong>, <strong>${m}</strong> mastered</span><span class="ledger-streak">${esc(streak)}</span></button>${strip}</section>`;
}

function calBlockBody(b, chips = true) {
  const progress = b.ids.length ? `<span class="cal-count">${b.done_count}/${b.ids.length}</span>` : "";
  return `<span class="cal-kind">${esc(CAL_KIND[b.kind] || b.kind)} · ${esc(b.course_title)}</span>
    <span class="cal-title">${esc(b.title)}</span>
    ${b.detail ? `<span class="cal-detail${b.ids.length ? " ids" : ""}">${esc(b.detail)}</span>` : ""}
    <span class="cal-meta">${calMinutes(b.minutes)}${progress ? " · " : ""}${progress}</span>
    ${chips && b.ids.length > 1 ? `<span class="cal-ids">${b.ids.map(id => {
      const done = b.done_ids.includes(id);
      return `<span class="${done ? "st-mastered" : "st-queued"}" title="${done ? "mastered" : "not checked yet"}">${done ? "✓ " : ""}${esc(id)}</span>`;
    }).join("")}</span>` : ""}`;
}

function calPlanLine(now, b) {
  if (calPreview()) return "";
  const day = calData.days.find(d => d.date === now.date);
  const toBed = calToBed();
  if (now.date === calData.today && toBed <= 60) {
    return `<p class="cal-wind">${toBed < 0 ? "It’s past your bedtime." : `Bedtime is in ${toBed} minutes.`} Sleep is when today’s work sets in. Wrap up with a next question and pick it up tomorrow.</p>`;
  }
  if (day?.start_time) return `<p class="cal-plan">Your plan: at ${esc(calTime(day.start_time))}, start with ${esc(b.course_title)} ${esc(b.title)}.</p>`;
  return `<p class="cal-plan">Pick when you’ll start${now.date === calData.today ? " today" : ` on ${esc(slashDay(now.date))}`}: <button class="text-button" data-cal-start-edit="${now.date}">set a start time</button>. Deciding the time in advance makes starting much more likely.</p>`;
}

function calNowCard() {
  const now = calNow();
  if (!now?.block) {
    return `<section class="cal-now empty"><h3>Nothing left on the plan</h3><p>Every scheduled block is done. Pick a course to keep going, or add hours to a day below.</p></section>`;
  }
  const b = now.block, isToday = now.date === calData.today;
  const latest = state.sessions.find(s => s.course === b.course);
  const hook = latest?.next_question, teaser = latest?.teaser;
  const op = calData.openers?.[b.course], opN = op && !op.done ? op.reviews + op.rematches : 0;
  const opLine = opN ? `Today’s ${esc(b.course_title)} opener: ${opN} quick question${opN > 1 ? "s" : ""} on what you’ve mastered${op.rematches ? `, including ${op.rematches > 1 ? `${op.rematches} rematches` : "a rematch"} of questions you missed` : ""}. It runs first when you pick up.`
    : op?.done && op.score != null ? `Today’s ${esc(b.course_title)} opener: ${op.score} of ${op.total}.` : "";
  return `<section class="cal-now" style="--course:${calColor(b.course)}" aria-labelledby="cal-now-label">
    <p id="cal-now-label" class="cal-now-label">${isToday ? "Do this now" : `Next up, ${esc(longDay(now.date))}`}</p>
    <div class="cal-now-body">${calBlockBody(b)}</div>
    <div class="cal-now-actions">
      ${hook ? `<button class="primary" data-cal-start="hook">Pick up where you left off</button>` : `<button class="primary" data-cal-start="new">Start a session</button>`}
      ${latest && !hook ? `<button class="ghost" data-cal-start="continue" title="${esc(latest.title || "Untitled session")}">Continue last ${esc(b.course_title)} session</button>` : ""}
      ${hook ? `<button class="ghost" data-cal-start="new">New session</button>` : ""}
      ${isToday && !calPreview() ? `<button class="ghost" data-cal-one title="One short question to get going. Keep going only if you want to.">Just one question</button><button class="ghost" data-cal-lightning title="Ten quick questions against the clock, scored against your best">Lightning round</button>` : ""}
      ${typeof focusRunning === "function" && !focusRunning() ? `<button class="ghost" data-cal-focus>Start a ${focusLength()}-min focus block</button>` : ""}
    </div>
    ${teaser ? `<p class="cal-hook cal-teaser"><span>Next time</span>${esc(teaser)}</p>` : ""}
    ${hook ? `<p class="cal-hook"><span>Your next question</span>${esc(hook)}</p>` : ""}
    ${opLine ? `<p class="cal-opener">${opLine}</p>` : ""}
    ${calPlanLine(now, b)}
    <p class="cal-now-help">Pick up where you left off and Just one question ask the tutor straight away, with easier questions first. Other requests are drafted for you to edit before you press Send.</p>
  </section>`;
}

function calEvent(ev) {
  const reserved = ev.task ? (ev.task.done ? " · done" : ` · ${calHours(+ev.task.hours)} reserved`) : (ev.kind === "deadline" ? " · no time reserved" : "");
  return `<li class="cal-ev ev-${esc(ev.kind)}" style="--course:${calColor(ev.course)}">
    <span class="cal-ev-kind">${ev.kind === "exam" ? "Exam" : ev.kind === "deadline" ? "Due" : "Class"}</span>
    <span><strong>${esc(ev.course_title)}</strong> ${esc(ev.title)}${ev.time ? `, ${esc(ev.time)}` : ""}<small>${esc(reserved)}</small></span>
  </li>`;
}

function calHoursControl(d) {
  if (calEditing === d.date) {
    return `<form class="cal-hours-form" data-date="${d.date}">
      <label class="sr-only" for="cal-hours-${d.date}">Study hours on ${esc(longDay(d.date))}</label>
      <input id="cal-hours-${d.date}" type="number" min="0" max="16" step="0.5" value="${d.hours}" required>
      <button class="primary" type="submit">Save</button>
      ${d.override ? `<button class="text-button" type="button" data-cal-default>Weekly default</button>` : ""}
      <button class="text-button" type="button" data-cal-cancel>Cancel</button>
    </form>`;
  }
  return `<button class="cal-hours" data-cal-hours="${d.date}" aria-label="${calHours(d.hours)} available on ${esc(longDay(d.date))}. Change hours">${calHours(d.hours)}${d.override ? "" : '<small> default</small>'}</button>`;
}

// "When X, I do Y": a start time per day turns the plan into a commitment, and the app reminds him at that time.
function calStartControl(d) {
  if (calStartEditing === d.date) {
    return `<form class="cal-start-form" data-date="${d.date}"><label for="cal-start-${d.date}">I start at</label>
      <input id="cal-start-${d.date}" type="time" value="${esc(d.start_time || "09:00")}" required>
      <button class="primary" type="submit">Save</button>${d.start_time ? '<button class="text-button" type="button" data-cal-start-clear>Clear</button>' : ""}
      <button class="text-button" type="button" data-cal-start-cancel>Cancel</button></form>`;
  }
  return `<button class="cal-start ${d.start_time ? "set" : ""}" data-cal-start-edit="${d.date}">${d.start_time ? `I start at ${esc(calTime(d.start_time))}` : "Set a start time"}</button>`;
}

function calDay(d) {
  const blocks = d.blocks.map((b, i) => `<li><button class="cal-block k-${b.kind} ${b.done ? "done" : ""}" style="--course:${calColor(b.course)}"
      data-cal-day="${d.date}" data-cal-index="${i}" aria-label="${esc(`${CAL_KIND[b.kind]}: ${b.course_title} ${b.title} ${b.detail}, ${calMinutes(b.minutes)}${b.done ? ", done" : ""}. Start a session`)}">
      ${b.done ? '<span class="cal-done" aria-hidden="true">✓</span>' : ""}${calBlockBody(b, false)}</button></li>`).join("");
  const examDay = d.events.some(e => e.kind === "exam");
  return `<section class="cal-day ${d.today ? "today" : ""} ${examDay ? "exam-day" : ""}" aria-label="${esc(longDay(d.date))}">
    <header><h3>${esc(d.label)}${d.today ? ' <span class="cal-tag">Today</span>' : ""}</h3>${calHoursControl(d)}</header>
    ${d.hours ? calStartControl(d) : ""}
    ${d.eve_of_exam ? `<p class="cal-sleep">Exam tomorrow: stop by ${esc(calTime(calData.habits.bedtime))} and protect your sleep.</p>` : ""}
    ${d.events.length ? `<ul class="cal-events">${d.events.map(calEvent).join("")}</ul>` : ""}
    ${blocks ? `<ol class="cal-blocks">${blocks}</ol>` : `<p class="cal-empty">${d.hours ? "Nothing scheduled" : "No study time"}</p>`}
    ${d.free >= 15 && d.blocks.length ? `<p class="cal-free">${calMinutes(d.free)} unplanned: buffer or practice problems</p>` : ""}
  </section>`;
}

function calYesterday() {
  const y = calData.yesterday;
  if (!y || calPreview()) return "";
  return `<p class="cal-yesterday">Yesterday didn’t go to plan. That happens, and the plan has already moved the work forward. Start with one concept; momentum does the rest.</p>`;
}

function calHabits() {
  const h = calData.habits;
  return `<details class="cal-habits"${calHabitsOpen ? " open" : ""}><summary>Study habits: focus checklist, treat, bedtime</summary>
    <form id="cal-habits-form">
      <label for="hab-check">Before each focus block (one per line)</label>
      <textarea id="hab-check" rows="3">${esc(h.checklist.join("\n"))}</textarea>
      <label for="hab-treat">Study-only treat <small>Something you enjoy only while studying, e.g. a playlist or a specific coffee</small></label>
      <input id="hab-treat" maxlength="80" value="${esc(h.treat)}" placeholder="Lo-fi playlist and cold brew">
      <label for="hab-bed">Bedtime <small>The app winds down an hour before</small></label>
      <input id="hab-bed" type="time" value="${esc(h.bedtime)}" required>
      <div class="dialog-actions"><button class="primary" type="submit">Save habits</button></div>
    </form></details>`;
}

function calTasks() {
  if (!calData.tasks.length) return "";
  return `<section class="cal-tasks" aria-labelledby="cal-tasks-h"><h3 id="cal-tasks-h">Assignments with reserved time</h3>
    <ul>${calData.tasks.map(t => `<li style="--course:${calColor(t.course)}"><label>
      <input type="checkbox" data-cal-task="${t.index}" ${t.done ? "checked" : ""}>
      <span><strong>${esc(state.courses.find(c => c.slug === t.course)?.title || t.course)}</strong> ${esc(t.title)}
      <small>due ${esc(slashDay(t.due))} · ${calHours(+t.hours)} estimate${t.done ? " · done" : ""}</small></span></label></li>`).join("")}</ul>
    <p class="cal-help">Hour estimates and tasks live in <code>~/catchup/calendar.json</code>.</p></section>`;
}

// ---------------------------------------------------------------- view
function renderCalendar(el) {
  if (!calData) {
    el.innerHTML = '<p class="empty" role="status">Loading your study calendar…</p>';
    loadCalendar().then(() => { if (state.view === "calendar") renderWorkspace(); }).catch(e => {
      el.innerHTML = emptyPanel("Couldn’t load the study calendar.", esc(e.message));
    });
    return;
  }
  const desc = `Rebuilt from your roadmaps each time it loads. Today’s blocks stay put until you rebalance.`;
  el.innerHTML = `<div class="cal">` +
    pageHead(calData.exams.length ? `Your plan to ${esc(slashDay(calData.exams.at(-1).date))}` : "Study calendar", esc(desc), `<div class="cal-head-actions"><button class="ghost" id="cal-refresh">Refresh</button><button class="ghost" id="cal-rebalance" title="Re-plan today from the current roadmaps">Rebalance today</button></div>`) +
    (calPreview() ? `<p class="cal-preview">Previewing ${esc(longDay(calData.today))}. Nothing is saved in preview.</p>` : "") +
    (calData.warnings.length ? `<div class="cal-warnings" role="alert"><h3>Heads up</h3><ul>${calData.warnings.map(w => `<li>${esc(w)}</li>`).join("")}</ul></div>` : "") +
    calYesterday() +
    (typeof calRecap === "function" ? calRecap() : "") +
    calLedger() +
    (calData.exams.length ? `<div class="cal-exams">${calData.exams.map(calExamCard).join("")}</div>` :
      emptyPanel("No exams in the next three weeks.", "Add a “- Next exam:” line with a date to a course roadmap and it is planned here.")) +
    calNowCard() +
    `<h3 class="cal-section">Day by day</h3><div class="cal-days" role="list">${calData.days.map(d => `<div role="listitem">${calDay(d)}</div>`).join("")}</div>` +
    calTasks() + calHabits() + `</div>`;
  calWire(el);
}

function calWire(el) {
  $("#cal-refresh", el).onclick = safeAction(async () => { await loadCalendar(); renderWorkspace(); announce("Study calendar refreshed from your roadmaps."); });
  $("#cal-rebalance", el).onclick = safeAction(() => calPreview() ? showError("Rebalancing is off while previewing another day.") :
    calPost("/api/calendar/rebalance", {}, "Today re-planned from your current progress."));
  if (typeof recapWire === "function") recapWire(el);
  $("#ledger-toggle", el)?.addEventListener("click", () => { calLedgerOpen = !calLedgerOpen; renderWorkspace(); requestAnimationFrame(() => $("#ledger-toggle")?.focus()); });
  $("[data-cal-focus]", el)?.addEventListener("click", () => startFocus());
  $("[data-cal-one]", el)?.addEventListener("click", safeAction(() => window.momentumOne?.(calNow()?.block?.course)));
  $("[data-cal-lightning]", el)?.addEventListener("click", () => window.lightningStart?.(calNow()?.block?.course));
  $$("[data-cal-start-edit]", el).forEach(b => b.onclick = () => {
    if (calPreview()) return showError("Setting start times is off while previewing another day.");
    calStartEditing = b.dataset.calStartEdit; renderWorkspace();
    requestAnimationFrame(() => $(`#cal-start-${calStartEditing}`)?.focus());
  });
  $$(".cal-start-form", el).forEach(f => {
    const date = f.dataset.date, done = (time, msg) => { calStartEditing = null; return calPost("/api/calendar/start", {date, time}, msg); };
    f.onsubmit = e => { e.preventDefault(); const t = $("input", f).value; safeAction(() => done(t, `Start time saved: ${calTime(t)}. You’ll get a reminder then.`))(); };
    $("[data-cal-start-cancel]", f).onclick = () => { calStartEditing = null; renderWorkspace(); };
    const clear = $("[data-cal-start-clear]", f);
    if (clear) clear.onclick = () => safeAction(() => done(null, "Start time cleared."))();
  });
  $(".cal-habits", el)?.addEventListener("toggle", e => { calHabitsOpen = e.target.open; });
  const hf = $("#cal-habits-form", el);
  if (hf) hf.onsubmit = e => {
    e.preventDefault();
    if (calPreview()) return showError("Editing is off while previewing another day.");
    safeAction(() => calPost("/api/calendar/habits", {checklist: $("#hab-check").value.split("\n").map(x => x.trim()).filter(Boolean),
      treat: $("#hab-treat").value, bedtime: $("#hab-bed").value}, "Study habits saved."))();
  };
  $$("[data-field-zoom]", el).forEach(b => b.onclick = () => { calZoom[b.dataset.fieldZoom] = b.dataset.lec; renderWorkspace(); requestAnimationFrame(() => $(".field-back")?.focus()); });
  $$("[data-field-back]", el).forEach(b => b.onclick = () => { const c = b.dataset.fieldBack; const lec = calZoom[c]; delete calZoom[c]; renderWorkspace();
    requestAnimationFrame(() => $(`[data-field-zoom="${c}"][data-lec="${lec}"]`)?.focus()); });
  $$("[data-field-id]", el).forEach(b => b.onclick = safeAction(() => {
    const e = calData.exams.find(x => x.course === b.dataset.fieldCourse);
    const c = e?.field.flatMap(l => l.concepts).find(x => x.id === b.dataset.fieldId);
    if (!c) return;
    const latest = state.sessions.find(s => s.course === e.course);
    return calStart({course: e.course, prompt: prepPrompt(c)}, latest ? "continue" : "new");
  }));
  $$("[data-cal-start]", el).forEach(b => b.onclick = safeAction(() => calStart(calNow().block, b.dataset.calStart)));
  $$("[data-cal-index]", el).forEach(b => b.onclick = safeAction(() => {
    const block = calBlockAt({date: b.dataset.calDay, index: +b.dataset.calIndex});
    if (block) calStart(block);
  }));
  $$("[data-cal-hours]", el).forEach(b => b.onclick = () => {
    if (calPreview()) return showError("Changing hours is off while previewing another day.");
    calEditing = b.dataset.calHours; renderWorkspace();
    requestAnimationFrame(() => $(`#cal-hours-${calEditing}`)?.select());
  });
  $$(".cal-hours-form", el).forEach(f => {
    const date = f.dataset.date;
    const done = msg => body => { calEditing = null; return calPost("/api/calendar/hours", body, msg); };
    f.onsubmit = e => { e.preventDefault(); safeAction(done("Hours saved and the plan rebalanced."))({date, hours: +$("input", f).value}); };
    $("[data-cal-cancel]", f).onclick = () => { calEditing = null; renderWorkspace(); };
    const def = $("[data-cal-default]", f);
    if (def) def.onclick = () => safeAction(done("Back to the weekly default for that day."))({date, hours: null});
    f.onkeydown = e => { if (e.key === "Escape") { calEditing = null; renderWorkspace(); } };
  });
  $$("[data-cal-task]", el).forEach(c => c.onchange = safeAction(() => calPreview() ? showError("Editing is off while previewing another day.") :
    calPost("/api/calendar/task", {index: +c.dataset.calTask, done: c.checked}, c.checked ? "Marked done. Its time is back in the plan." : "Time reserved again.")));
}

// ---------------------------------------------------------------- session focus strip
// Inside a session: today's block for this course, or, once it's done, the next block to switch to.
function calFocus() {
  if (!calData || !state.current) return null;
  const today = calData.days.find(d => d.date === calData.today);
  if (!today?.blocks.length) return null;
  const mine = today.blocks.filter(b => b.course === state.course && b.kind !== "task");
  if (!mine.length) return null;
  const open = mine.find(b => !b.done);
  if (open) {
    const left = open.ids.length - open.done_count;
    return {label: "Today’s block", title: `${open.title}${open.detail ? " · " + open.detail : ""}`, block: open,
            gradient: open.ids.length ? `${left} more to finish this block` : ""};
  }
  const next = calNow()?.block;
  if (!next || next.course === state.course) return {label: "Today’s blocks", title: `All ${courseTitle(state.course)} blocks for today are done`};
  return {label: "Block done · next", title: `${next.course_title} · ${next.title}${next.detail ? " · " + next.detail : ""}`, switchTo: next};
}
