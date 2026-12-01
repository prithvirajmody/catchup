// Weekly recap: a card on This week on Sunday (the week so far) and Monday (last week) until dismissed, and on demand
// from Ctrl/⌘+K any day. Data: calData.recap from the server (weekly_recap in server.py).
function recapHours(min) { return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min` : `${min} min`; }

function recapBody(r) {
  const fmt = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const max = Math.max(60, ...r.days.map((d) => d.minutes));
  const bars = `<div class="recap-days" role="img" aria-label="${esc(r.days.map((d) => `${slashDay(d.date)} ${d.minutes} minutes`).join(", "))}">${r.days.map((d) =>
    `<span class="recap-day" title="${esc(`${slashDay(d.date)}: ${d.minutes} min, ${d.mastered} mastered`)}"><i style="height:${Math.max(2, Math.round(d.minutes / max * 48))}px"></i><b>${esc(slashDay(d.date).slice(0, 2))}</b></span>`).join("")}</div>`;
  const courses = Object.entries(r.mastered).map(([c, ids]) => `${esc((state.courses.find((x) => x.slug === c)?.title) || c)} ${ids.length}`).join(" · ");
  const exams = r.exams.map((e) => {
    const a = Math.round(100 * e.start / Math.max(1, e.total)), b = Math.round(100 * e.end / Math.max(1, e.total));
    return `<li><span>${esc(e.course_title)} ${esc(e.name)} <small>${esc(slashDay(e.date))}</small></span>
      <span class="recap-ready" role="img" aria-label="ready ${a}% at the start of the week, ${b}% now"><i style="width:${a}%"></i><i class="gain" style="left:${a}%;width:${Math.max(0, b - a)}%"></i></span>
      <span class="recap-pct">${a}% → <b>${b}%</b></span></li>`;
  }).join("");
  return `<div class="recap-stats">
      <p><strong>${recapHours(r.minutes)}</strong><span>studied on ${r.active_days} day${r.active_days === 1 ? "" : "s"}</span></p>
      <p><strong>${r.mastered_count}</strong><span>concept${r.mastered_count === 1 ? "" : "s"} mastered${courses ? `: ${courses}` : ""}</span></p>
      ${r.streak ? `<p><strong>${r.streak}</strong><span>day streak</span></p>` : ""}
    </div>${bars}
    ${exams ? `<h4>Exam readiness, start of week → ${r.final ? "end" : "now"}</h4><ul class="recap-exams">${exams}</ul>` : ""}
    ${r.rematch ? `<h4>Best rematch won</h4><p class="recap-rematch">${esc(r.rematch.question)} <small>missed ${esc(slashDay(r.rematch.missed))}${r.rematch.tries > 1 ? `, ${r.rematch.tries} tries` : ""}, won ${esc(slashDay(r.rematch.won))}</small></p>` : ""}
    ${r.lightning ? `<h4>Best Lightning round</h4><p>${r.lightning.score} of ${r.lightning.total} in ${fmt(r.lightning.ms)} <small>${esc((state.courses.find((x) => x.slug === r.lightning.course)?.title) || r.lightning.course)}</small></p>` : ""}`;
}

function calRecap() {
  const r = calData?.recap;
  if (!r || !r.show || calPreview() || readLocal("recapSeen", "") === r.end) return "";
  const title = r.final ? `Your week, ${slashDay(r.start)} – ${slashDay(r.end)}` : `Your week so far`;
  return `<section class="recap" aria-labelledby="recap-title"><header><h3 id="recap-title">${esc(title)}</h3>
    <button class="icon" data-recap-close aria-label="Dismiss the weekly recap">×</button></header>${recapBody(r)}</section>`;
}

function recapWire(el) {
  $("[data-recap-close]", el)?.addEventListener("click", () => { writeLocal("recapSeen", calData.recap.end); renderWorkspace(); });
}

async function recapShow() {
  if (!calData) await loadCalendar();
  const r = calData.recap;
  let d = $("#recap-dialog");
  if (!d) { d = document.createElement("dialog"); d.id = "recap-dialog"; d.className = "recap recap-dialog"; document.body.append(d); }
  d.innerHTML = `<header><h3>${esc(r.final ? `Your week, ${slashDay(r.start)} – ${slashDay(r.end)}` : `This week so far, since ${slashDay(r.start)}`)}</h3>
    <button class="icon" aria-label="Close">×</button></header>${recapBody(r)}`;
  $("header button", d).onclick = () => d.close();
  d.showModal();
}
window.recapCommands = () => [["Weekly recap", "Hours, concepts mastered, exam readiness and your best wins this week", () => safeAction(recapShow)()]];
