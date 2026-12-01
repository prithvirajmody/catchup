"use strict";
// Exam prep: a live progress + schedule view built from roadmap.md (served by /api/plan as
// plan.exam). Ported from a course's progress-graphic script. Loaded before app.js and
// only defines functions; app.js calls them once its state, helpers and DOM wiring exist.

const PREP_STATUS = {
  "mastered":    {icon: "✓", label: "mastered",        cls: "st-mastered"},
  "shaky":       {icon: "!", label: "shaky",           cls: "st-shaky"},
  "in progress": {icon: "▸", label: "in progress",     cls: "st-active"},
  "queued":      {icon: "",  label: "not checked yet", cls: "st-queued"},
};
const PREP_ORDER = ["mastered", "shaky", "in progress", "queued"];
const prepKey = s => s.startsWith("mastered") ? "mastered" : (PREP_STATUS[s] ? s : "queued");
const pad2 = n => String(n).padStart(2, "0");
const isoOf = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const dateOf = iso => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
const dayDiff = (a, b) => Math.round((dateOf(b) - dateOf(a)) / 864e5);
const addDays = (iso, n) => { const d = dateOf(iso); d.setDate(d.getDate() + n); return isoOf(d); };
const slashDay = iso => { const d = dateOf(iso); return `${d.toLocaleDateString("en-US", {weekday: "short"})} ${d.getMonth() + 1}/${d.getDate()}`; };
const longDay = iso => dateOf(iso).toLocaleDateString("en-US", {weekday: "long", month: "short", day: "numeric"});
// ?today=YYYY-MM-DD previews another day (used by the verification script); otherwise the local date.
function prepToday() {
  const q = new URLSearchParams(location.search).get("today");
  return q && /^\d{4}-\d{2}-\d{2}$/.test(q) ? q : isoOf(new Date());
}
// Same cut as the matplotlib script: the concept text up to its first ":", ";", " (", ",", " = " or " → ".
function prepShort(name) {
  name = name.replace(/✍/g, "").trim();
  let cut = name.length;
  for (const sep of [":", ";", " (", ",", " = ", " → "]) { const k = name.indexOf(sep); if (k > 0 && k < cut) cut = k; }
  return name.slice(0, cut).trim();
}
const prepPrompt = c => `Quiz me on ${c.id} (${prepShort(c.title)})`;
const daysPhrase = n => n > 1 ? `${n} days` : n === 1 ? "1 day" : n === 0 ? "today" : `${-n} days ago`;

// ---------------------------------------------------------------- model
function prepModel(plan) {
  const exam = plan?.course === state.course ? plan.exam : null;
  if (!exam) return null;
  const concepts = new Map(), order = [];
  const lectures = plan.lectures.filter(l => l.in_scope && l.concepts.length);
  for (const l of lectures) for (const c of l.concepts) {
    concepts.set(c.id, {...c, key: prepKey(c.status), lecture: l, days: []});
    order.push(c.id);
  }
  const counts = Object.fromEntries(PREP_ORDER.map(k => [k, 0]));
  concepts.forEach(c => counts[c.key]++);
  const today = prepToday(), daysLeft = dayDiff(today, exam.date);
  const columns = [];
  if (exam.plan) {
    const days = exam.plan.days.filter(d => d.date <= exam.date);
    const scheduled = new Set(days.flatMap(d => d.ids));
    // Concepts in scope that the plan never schedules (e.g. a lecture mastered before the plan existed).
    const earlier = order.filter(id => !scheduled.has(id));
    if (earlier.length) {
      const done = earlier.every(id => concepts.get(id).key === "mastered");
      columns.push({kind: "earlier", title: done ? "Done earlier" : "Not in the plan",
        sub: [...new Set(earlier.map(id => concepts.get(id).lecture.lec))].join(", "), ids: earlier});
    }
    const eve = addDays(exam.date, -1);
    for (const d of days) {
      let ids = d.ids.filter(id => concepts.has(id)), live = false;
      // The day before the exam always shows whatever is shaky right now.
      if (d.date === eve) { ids = [...new Set([...ids, ...order.filter(id => concepts.get(id).key === "shaky")])]; live = true; }
      columns.push({kind: d.date === exam.date ? "exam" : "day", date: d.date, title: d.label, sub: d.block,
        practice: d.practice, note: d.ids.length ? "" : d.note, ids, live});
    }
    if (!columns.some(c => c.kind === "exam")) columns.push({kind: "exam", date: exam.date, title: slashDay(exam.date), sub: exam.name, ids: []});
  }
  for (const col of columns) {
    col.done = col.ids.filter(id => concepts.get(id).key === "mastered").length;
    col.today = col.date === today;
    col.past = !!col.date && col.date < today;
    col.behind = col.past && col.done < col.ids.length;
    if (col.kind === "day") col.ids.forEach(id => concepts.get(id).days.push(col.title));
  }
  return {exam, concepts, order, lectures, counts, total: order.length, today, daysLeft, columns};
}

// ---------------------------------------------------------------- shared pieces
function prepSegments(m, labelled) {
  return PREP_ORDER.filter(k => m.counts[k]).map(k => {
    const n = m.counts[k], share = Math.round(n / m.total * 100), st = PREP_STATUS[k];
    const label = `${n} ${st.label}`;
    return labelled
      ? `<span class="prep-seg ${st.cls}" style="flex:${n} 1 0" tabindex="0" role="img" data-seg="${k}" aria-label="${esc(`${label}, ${share}% of ${m.total}`)}"><span class="prep-seg-label" aria-hidden="true">${esc(label)}</span></span>`
      : `<span class="${st.cls}" style="flex:${n} 1 0"></span>`;
  }).join("");
}
const prepIcon = key => `<span class="pc-icon" aria-hidden="true">${PREP_STATUS[key].icon}</span>`;
function prepChip(c, colKey, mini = false) {
  const st = PREP_STATUS[c.key];
  const name = prepShort(c.title);
  const aria = `${c.id} ${name}, ${c.status === "queued" ? st.label : c.status}`;
  if (mini) return `<button type="button" class="prep-chip mini ${st.cls}" data-nav data-id="${esc(c.id)}" data-key="${esc(colKey + ":" + c.id)}" tabindex="-1" aria-label="${esc(aria)}">${prepIcon(c.key)}<span class="pc-id">${esc(c.id)}</span></button>`;
  return `<li><button type="button" class="prep-chip ${st.cls}" data-nav data-id="${esc(c.id)}" data-key="${esc(colKey + ":" + c.id)}" tabindex="-1" aria-label="${esc(aria)}"><span class="pc-top"><span class="pc-id">${esc(c.id)}</span><span class="pc-status">${prepIcon(c.key)}${esc(st.label)}</span></span><span class="pc-name">${esc(name)}</span></button></li>`;
}

// ---------------------------------------------------------------- header widget + nav tab
function renderPrepWidget() {
  const w = $("#btn-prep"), tab = $("#nav-prep");
  if (!w || !tab) return;
  // While a refetch is in flight, keep showing this course's last numbers (no flash).
  if (state.plan?.course !== state.course && state.resourceLoading && w.dataset.course === state.course) return;
  const m = state.course ? prepModel(state.plan) : null;
  tab.hidden = !m;
  if (!m || m.daysLeft < 0) { w.hidden = true; return; }
  w.hidden = false; w.dataset.course = state.course;
  if (state.view === "prep") w.setAttribute("aria-current", "page"); else w.removeAttribute("aria-current");
  const when = m.daysLeft === 0 ? "<strong>Today</strong>" : `<strong>${m.daysLeft}</strong> ${m.daysLeft === 1 ? "day" : "days"}`;
  w.innerHTML = `<span class="pw-days">${when}</span><span class="pw-name">${m.daysLeft === 0 ? "" : "to "}${esc(m.exam.name)}</span><span class="pw-bar" aria-hidden="true">${prepSegments(m, false)}</span><span class="pw-tally">${m.counts.mastered}/${m.total}</span>`;
  w.setAttribute("aria-label", `${m.exam.name} ${m.daysLeft === 0 ? "is today" : "in " + daysPhrase(m.daysLeft)}, ${m.counts.mastered} of ${m.total} concepts mastered. Open exam prep.`);
}

// ---------------------------------------------------------------- the view
let prepModelNow = null, prepPlanSeen = null, prepUpdated = null, prepScroll = {course: null, left: null};

function renderPrep(el) {
  const m = prepModel(state.plan);
  prepModelNow = m;
  if (!m) {
    el.innerHTML = pageHead("Exam prep", "Add a “- Next exam:” line with a date to this course’s roadmap and your prep schedule appears here.") +
      emptyPanel("No upcoming exam in the roadmap.", "Ask your tutor to record the next exam and its lectures in roadmap.md.");
    return;
  }
  if (state.plan !== prepPlanSeen) { prepPlanSeen = state.plan; prepUpdated = new Date(); }
  const {exam, counts, total} = m;
  const big = m.daysLeft > 0 ? `${m.daysLeft}` : m.daysLeft === 0 ? "Today" : `${-m.daysLeft}`;
  const unit = m.daysLeft > 1 ? "days left" : m.daysLeft === 1 ? "day left" : m.daysLeft === 0 ? "" : (m.daysLeft === -1 ? "day ago" : "days ago");
  const desc = `${longDay(exam.date)}${exam.scope_text ? `, covering ${exam.scope_text}` : ""}. Click a concept to draft a quiz request; nothing is sent until you press Send.`;
  el.innerHTML = `<div class="prep">` +
    pageHead(`${esc(exam.name)} prep`, esc(desc), `<button class="ghost" id="prep-refresh">Refresh</button>`) +
    `<section class="prep-hero" aria-label="Countdown and overall progress">
      <p class="prep-count"><span class="prep-days">${esc(big)}</span><span class="prep-unit">${esc(unit)}<small>until ${esc(exam.name)}</small></span></p>
      <div class="prep-overall">
        <p class="prep-overall-head"><span><strong>${counts.mastered}</strong> of ${total} concepts mastered</span><small id="prep-updated">Read from roadmap.md at ${prepUpdated.toLocaleTimeString([], {hour: "numeric", minute: "2-digit"})}</small></p>
        <div class="prep-bar" role="group" aria-label="Concepts by status">${prepSegments(m, true)}</div>
        <ul class="prep-legend" aria-label="Status key">${PREP_ORDER.map(k => `<li class="${PREP_STATUS[k].cls}">${prepIcon(k)}${esc(PREP_STATUS[k].label)}</li>`).join("")}</ul>
      </div>
    </section>` +
    (typeof coachCards === "function" ? coachCards(state.plan, true) : "") +
    (m.columns.length ? prepTimeline(m) : "") +
    prepByLecture(m) +
    `<details class="prep-table"><summary>Show every concept as a table</summary><div id="prep-table-body"></div></details></div>`;
  $("#prep-refresh").onclick = safeAction(async () => { await refreshPrep(); announce("Exam prep refreshed from the roadmap."); });
  window.coachWire?.(el);
  $(".prep-table", el).addEventListener("toggle", e => { if (e.target.open) $("#prep-table-body").innerHTML = prepTable(m); });
  requestAnimationFrame(() => {
    fitPrepSegments();
    const scroller = $(".prep-timeline", el);
    if (!scroller) return;
    if (prepScroll.course === state.course && prepScroll.left !== null) scroller.scrollLeft = prepScroll.left;
    else {
      const t = $(".prep-col.today", scroller), first = $(".prep-col", scroller);
      if (t && first) scroller.scrollLeft = Math.max(0, t.offsetLeft - first.offsetLeft - first.offsetWidth - 8);
    }
    prepScroll = {course: state.course, left: scroller.scrollLeft};
    scroller.addEventListener("scroll", () => { prepScroll.left = scroller.scrollLeft; }, {passive: true});
  });
}

function prepTimeline(m) {
  const start = m.columns.find(c => c.today) || m.columns.find(c => c.kind !== "earlier") || m.columns[0];
  const cols = m.columns.map((c, i) => {
    const key = `col${i}`;
    const tally = c.ids.length ? (c.behind
      ? `<span class="prep-tally behind"><span aria-hidden="true">!</span> ${c.ids.length - c.done} open</span>`
      : `<span class="prep-tally">✓ ${c.done}/${c.ids.length}</span>`) : "";
    const state_ = [c.today && "today", c.past && "past", c.behind && `behind, ${c.ids.length - c.done} not mastered yet`].filter(Boolean).join(", ");
    const headLabel = [c.kind === "exam" ? `${c.title}, ${m.exam.name}` : c.title, state_, c.sub, c.ids.length ? `${c.done} of ${c.ids.length} mastered` : "",
      c.live ? "live list of shaky concepts" : "", c.practice ? `Practice: ${c.practice}` : "", c.note].filter(Boolean).join(". ");
    let body;
    if (c.kind === "exam") body = `<div class="prep-exam-card"><strong>${esc(m.exam.name)}</strong><span>${esc(longDay(c.date))}</span><span>${m.daysLeft > 0 ? `in ${esc(daysPhrase(m.daysLeft))}` : m.daysLeft === 0 ? "today" : "done"}</span></div>${c.ids.length ? `<ul class="prep-chips">${c.ids.map(id => prepChip(m.concepts.get(id), key)).join("")}</ul>` : ""}`;
    else if (c.ids.length) body = `<ul class="prep-chips">${c.ids.map(id => prepChip(m.concepts.get(id), key)).join("")}</ul>`;
    else {
      // Free-text cells like "everything still `queued`/`shaky`" get the live count of what's open.
      const open = m.total - m.counts.mastered, note = c.note.replace(/`/g, "");
      const extra = /queued|shaky|everything|not mastered/i.test(note) ? ` (${open} open now)` : "";
      body = `<p class="prep-empty">${esc(c.live ? "Nothing is shaky right now." : note ? note + extra : "Open day.")}</p>`;
    }
    return `<div class="prep-col ${c.kind}${c.today ? " today" : ""}${c.past ? " past" : ""}" data-lane>
      <div class="prep-col-head" role="group" data-nav data-key="${key}:head" tabindex="${c === start ? 0 : -1}" aria-label="${esc(headLabel)}">
        ${c.today ? `<span class="prep-today">Today</span>` : ""}
        <span class="prep-col-title"><span>${esc(c.title)}</span>${tally}</span>
        <span class="prep-col-sub">${esc(c.kind === "exam" ? "Exam day" : c.sub)}${c.live ? `<em> · live shaky list</em>` : ""}</span>
        ${c.practice ? `<span class="prep-col-practice">${esc(c.practice)}</span>` : ""}
      </div>${body}</div>`;
  }).join("");
  return `<section class="prep-section" aria-labelledby="prep-days-h"><div class="prep-section-head"><h3 id="prep-days-h">Day by day</h3><p class="help" id="prep-days-help">${esc(m.exam.plan?.title || "")}${m.exam.plan?.title ? ". " : ""}Arrow keys move between days and concepts; Enter drafts a quiz request.</p></div>
    <div class="prep-timeline" data-axis="col" role="group" aria-labelledby="prep-days-h" aria-describedby="prep-days-help">${cols}</div></section>`;
}

function prepByLecture(m) {
  if (!m.lectures.length) return emptyPanel("No concepts in scope yet.", "The roadmap’s exam line names lectures that have no concept tables yet.");
  const rows = m.lectures.map((l, i) => {
    const cs = l.concepts.map(c => m.concepts.get(c.id));
    const done = cs.filter(c => c.key === "mastered").length;
    return `<div class="prep-lec" data-lane>
      <div class="prep-lec-head" role="group" data-nav data-key="lec${i}:head" tabindex="${i === 0 ? 0 : -1}" aria-label="${esc(`${l.lec || ""} ${l.name}${l.when ? ", " + l.when : ""}. ${done} of ${cs.length} mastered`)}">
        <span class="pl-id">${esc(l.lec)}</span><span class="pl-name">${esc(l.name)}${l.when ? `<small>${esc(l.when)}</small>` : ""}</span><span class="pl-tally">✓ ${done}/${cs.length}</span>${window.bossBadgeFor?.(l.lec, l.name) || ""}
      </div>
      <div class="prep-mini">${cs.map(c => prepChip(c, `lec${i}`, true)).join("")}</div></div>`;
  }).join("");
  return `<section class="prep-section" aria-labelledby="prep-lec-h"><div class="prep-section-head"><h3 id="prep-lec-h">By lecture</h3>${m.columns.length ? "" : `<p class="help">This roadmap has no day-by-day plan table, so concepts are grouped by lecture only.</p>`}</div>
    <div class="prep-lectures" data-axis="row" role="group" aria-labelledby="prep-lec-h">${rows}</div></section>`;
}

function prepTable(m) {
  return `<table><thead><tr><th scope="col">Concept</th><th scope="col">Lecture</th><th scope="col">Planned</th><th scope="col">Status</th></tr></thead><tbody>${
    m.order.map(id => { const c = m.concepts.get(id); return `<tr><th scope="row"><span class="pt-id">${esc(id)}</span> ${esc(prepShort(c.title))}</th><td>${esc(c.lecture.lec)}</td><td>${esc(c.days.join(", ") || "—")}</td><td class="${PREP_STATUS[c.key].cls}">${prepIcon(c.key)}${esc(c.status)}</td></tr>`; }).join("")
  }</tbody></table>`;
}

// ---------------------------------------------------------------- refresh
let prepFetchSeq = 0;
async function refreshPrep() {
  const course = state.course;
  if (!course) return;
  const seq = ++prepFetchSeq;
  $("#workspace .prep")?.classList.add("refreshing");
  try {
    const plan = await api(`/api/plan/${course}`);
    if (seq !== prepFetchSeq || state.course !== course) return;
    state.plan = plan;
  } finally {
    $("#workspace .prep")?.classList.remove("refreshing");
  }
  renderPrepWidget();
  if (state.view === "prep" && !state.resourceLoading) {
    const a = document.activeElement, ws = $("#workspace");
    const key = a?.closest?.("[data-key]")?.dataset.key, wasHead = a?.matches?.("#workspace h2"), wasRefresh = a?.id === "prep-refresh";
    const top = ws.scrollTop;
    renderWorkspace();
    ws.scrollTop = top;
    const back = key ? ws.querySelector(`[data-key="${CSS.escape(key)}"]`) : wasHead ? $("#workspace h2") : wasRefresh ? $("#prep-refresh") : null;
    if (back) { if (back.matches("[data-nav]")) setRoving(back); back.focus({preventScroll: true}); }
  }
}

// ---------------------------------------------------------------- composer
// Same mechanism as symbols.js: execCommand keeps the insertion on the browser's undo stack,
// and the native input event lets app.js autosize and save the draft. Appends, never replaces.
function draftPrompt(text) {
  if (!state.current) { openNew(state.course, text); return; }
  setView("session", false);
  const input = $("#input");
  input.focus({preventScroll: true});
  const v = input.value, start = v.trim() ? v.length : 0;
  const insert = v.trim() ? (v.endsWith("\n\n") ? "" : v.endsWith("\n") ? "\n" : "\n\n") + text : text;
  input.setSelectionRange(start, v.length);
  let ok = false;
  try { ok = document.execCommand("insertText", false, insert); } catch { ok = false; }
  if (!ok) { input.setRangeText(insert, start, v.length, "end"); input.dispatchEvent(new Event("input", {bubbles: true})); }
  input.setSelectionRange(input.value.length, input.value.length);
  announce("Quiz request added to your draft. Edit it, then Send.");
}

// ---------------------------------------------------------------- tooltip
function prepTip() {
  let tip = $("#prep-tip");
  if (!tip) { tip = document.createElement("div"); tip.id = "prep-tip"; tip.setAttribute("role", "tooltip"); tip.hidden = true; document.body.append(tip); }
  return tip;
}
const tipNode = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
function showPrepTip(el) {
  const m = prepModelNow;
  if (!m) return;
  const tip = prepTip();
  tip.replaceChildren();
  if (el.dataset.seg) {
    const k = el.dataset.seg, n = m.counts[k], st = PREP_STATUS[k];
    const head = tipNode("div", `tip-status ${st.cls}`); head.innerHTML = prepIcon(k); head.append(tipNode("strong", "", `${n} ${st.label}`));
    tip.append(head, tipNode("div", "tip-meta", `${Math.round(n / m.total * 100)}% of the ${m.total} concepts in scope`));
  } else {
    const c = m.concepts.get(el.dataset.id);
    if (!c) return;
    const st = PREP_STATUS[c.key];
    const head = tipNode("div", `tip-status ${st.cls}`); head.innerHTML = prepIcon(c.key);
    head.append(tipNode("strong", "", c.status === "queued" ? st.label : c.status), tipNode("span", "tip-id", c.id));
    const dl = tipNode("dl", "tip-meta");
    const row = (k, v) => { if (v) dl.append(tipNode("dt", "", k), tipNode("dd", "", v)); };
    row("Lecture", [c.lecture.lec, c.lecture.when, c.lecture.name].filter(Boolean).join(" · "));
    row("Pages", c.pages);
    row("Builds on", c.prerequisites && c.prerequisites !== "—" ? c.prerequisites : "nothing earlier");
    row("Planned", c.days.join(", "));
    tip.append(head, tipNode("p", "tip-title", c.title), dl, tipNode("p", "tip-hint", `Click or press Enter to draft “${prepPrompt(c)}”.`));
  }
  tip.hidden = false;
  $$("[aria-describedby='prep-tip']").forEach(n => n.removeAttribute("aria-describedby"));
  el.setAttribute("aria-describedby", "prep-tip");
  prepTipAnchor = el;
  placePrepTip();
}
let prepTipAnchor = null;
function placePrepTip() {
  const tip = $("#prep-tip"), el = prepTipAnchor;
  if (!tip || tip.hidden) return;
  if (!el?.isConnected) return hidePrepTip();
  const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
  if (r.bottom < 0 || r.top > innerHeight) { tip.style.visibility = "hidden"; return; }
  tip.style.visibility = "";
  const below = r.bottom + 8 + h <= innerHeight - 8 || r.top - 8 - h < 8;
  tip.style.top = `${below ? r.bottom + 8 : r.top - 8 - h}px`;
  tip.style.left = `${Math.min(Math.max(8, r.left), innerWidth - w - 8)}px`;
}
function hidePrepTip() {
  const tip = $("#prep-tip");
  if (tip) tip.hidden = true;
  prepTipAnchor = null;
  $$("[aria-describedby='prep-tip']").forEach(n => n.removeAttribute("aria-describedby"));
}
// A count prints inside its bar segment only when it fits with padding; otherwise the
// tooltip, the legend and the table carry it (never clipped).
function fitPrepSegments() {
  $$("#workspace .prep-seg").forEach(s => {
    const l = $(".prep-seg-label", s);
    if (!l) return;
    l.hidden = false;
    l.hidden = l.getBoundingClientRect().width > s.clientWidth - 16;
  });
}

// ---------------------------------------------------------------- keyboard: roving focus across lanes
function setRoving(t) {
  const region = t.closest("[data-axis]");
  if (!region) return;
  region.querySelectorAll("[data-nav]").forEach(n => { n.tabIndex = -1; });
  t.tabIndex = 0;
}
function prepKeydown(e) {
  if (e.key === "Escape" && !$("#prep-tip")?.hidden) { hidePrepTip(); return; }
  const item = e.target.closest?.("[data-nav]"), region = item?.closest("[data-axis]");
  if (!region || e.altKey || e.metaKey) return;
  const lanes = [...region.querySelectorAll("[data-lane]")];
  const items = lane => [...lane.querySelectorAll("[data-nav]")];
  const lane = item.closest("[data-lane]"), li = lanes.indexOf(lane), own = items(lane), ii = own.indexOf(item);
  const cols = region.dataset.axis === "col";
  let k = e.key;
  if (getComputedStyle(region).direction === "rtl" && (k === "ArrowLeft" || k === "ArrowRight")) k = k === "ArrowLeft" ? "ArrowRight" : "ArrowLeft";
  const [alongPrev, alongNext, acrossPrev, acrossNext] = cols ? ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"] : ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
  let target;
  if (k === alongPrev) target = own[ii - 1];
  else if (k === alongNext) target = own[ii + 1];
  else if (k === acrossPrev || k === acrossNext) {
    const next = lanes[li + (k === acrossPrev ? -1 : 1)];
    if (next) { const t = items(next); target = t[Math.min(ii, t.length - 1)]; }
  }
  else if (k === "Home") target = e.ctrlKey ? items(lanes[0])[0] : own[0];
  else if (k === "End") target = e.ctrlKey ? items(lanes[lanes.length - 1]).at(-1) : own.at(-1);
  else return;
  e.preventDefault();
  if (target) { setRoving(target); target.focus(); target.scrollIntoView({block: "nearest", inline: "nearest"}); }
}

// Delegated once on #workspace, which exists before app.js runs; handlers read state lazily.
(() => {
  const ws = document.getElementById("workspace");
  if (!ws) return;
  ws.addEventListener("keydown", prepKeydown);
  ws.addEventListener("click", e => {
    const chip = e.target.closest(".prep-chip");
    if (!chip || !prepModelNow) return;
    const c = prepModelNow.concepts.get(chip.dataset.id);
    if (c) { hidePrepTip(); draftPrompt(prepPrompt(c)); }
  });
  ws.addEventListener("focusin", e => {
    const t = e.target.closest("[data-nav]");
    if (t) setRoving(t);
    const tipped = e.target.closest(".prep-chip, .prep-seg");
    if (tipped) showPrepTip(tipped); else hidePrepTip();
  });
  ws.addEventListener("focusout", e => { if (!e.relatedTarget?.closest?.(".prep-chip, .prep-seg")) hidePrepTip(); });
  ws.addEventListener("mouseover", e => { const t = e.target.closest(".prep-chip, .prep-seg"); if (t) showPrepTip(t); });
  ws.addEventListener("mouseout", e => {
    const t = e.target.closest(".prep-chip, .prep-seg");
    if (!t || t.contains(e.relatedTarget)) return;
    const f = document.activeElement?.closest?.(".prep-chip, .prep-seg");
    if (f && ws.contains(f)) showPrepTip(f); else hidePrepTip();
  });
  ws.addEventListener("scroll", placePrepTip, {passive: true, capture: true});
  let resizeTimer;
  window.addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { fitPrepSegments(); placePrepTip(); }, 120); });
  // Coming back to the tab after editing roadmap.md elsewhere picks up the change.
  window.addEventListener("focus", () => { if (state?.view === "prep" && !state.running) refreshPrep().catch(() => {}); });
  document.getElementById("btn-prep")?.addEventListener("click", () => { if (state.course) setView("prep"); });
})();
