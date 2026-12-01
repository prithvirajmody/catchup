// Setup page: a step-by-step first run that needs no terminal. Backend: app/setup_api.py (/api/setup/*).
const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const STEPS = [["welcome","Welcome"],["tutor","Connect your tutor"],["about","About you"],["time","Study time"],
               ["canvas","Sign in to Canvas"],["courses","Pick your courses"],["plans","Study plans"],["done","Done"]];
const ENGINE_NAME = {claude:"Claude", codex:"Codex"};
let st = null, cur = null, engine = null, tutor = null, canvas = null, found = null, foundError = "", loadingCourses = false;

async function api(path, body) {
  const opt = body === undefined ? {} : {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)};
  const r = await fetch(path, opt);
  const j = await r.json().catch(() => ({error:"Catch-up didn't answer. Is it still running?"}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const job = kind => st?.jobs?.[kind];
const running = kind => !!job(kind)?.running;
const status = (kind, title, detail = "") =>
  `<div class="status ${kind}"><span class="mark" aria-hidden="true">${kind === "ok" ? "✓" : kind === "need" ? "!" : ""}</span><span>${title}</span></div>${detail}`;
const logBlock = (lines, open = false) => lines?.length
  ? `<details class="log"${open ? " open" : ""}><summary>Details</summary><pre>${esc(lines.join("\n"))}</pre></details>` : "";

function isDone(step) {
  if (!st) return false;
  return {
    welcome: st.has_profile,
    tutor: !!tutor?.signed_in,
    about: !!(st.profile.name && st.profile.canvas_url),
    time: st.calendar.exists,
    canvas: !!canvas?.signed_in || st.courses.length > 0,  // signed in once is enough; the window needn't stay open
    courses: st.courses.length > 0,
    plans: st.courses.length > 0 && st.courses.every(c => c.roadmap),
    done: false,
  }[step];
}

function renderRail() {
  $("#steps").innerHTML = STEPS.map(([key, label], i) =>
    `<li class="${isDone(key) ? "done" : ""}"><button data-go="${key}" ${cur === key ? 'aria-current="step"' : ""}>
       <span class="dot" aria-hidden="true">${isDone(key) ? "✓" : ""}</span><span class="label">${label}</span>
       ${isDone(key) ? '<span class="sr-only" hidden>(done)</span>' : ""}</button></li>`).join("");
}

function show(step) {
  cur = step;
  document.querySelectorAll("section").forEach(s => s.classList.toggle("on", s.dataset.step === step));
  renderRail();
  ({tutor: renderTutor, about: fillAbout, time: fillTime, canvas: renderCanvas, courses: renderCourses, plans: renderPlans,
    done: renderDone}[step] || (() => {}))();
  $("#main").focus({preventScroll:true});
  scrollTo(0, 0);
  if (location.hash.slice(1) !== step) history.pushState(null, "", "#" + step);
}
addEventListener("popstate", () => { const h = location.hash.slice(1); if (st && h !== cur && STEPS.some(([k]) => k === h)) show(h); });
addEventListener("hashchange", () => { const h = location.hash.slice(1); if (st && h !== cur && STEPS.some(([k]) => k === h)) show(h); });
const next = () => show(STEPS[Math.min(STEPS.findIndex(s => s[0] === cur) + 1, STEPS.length - 1)][0]);
const back = () => show(STEPS[Math.max(STEPS.findIndex(s => s[0] === cur) - 1, 0)][0]);

// ---------- 1. tutor ----------
async function refreshTutor() { tutor = await api(`/api/setup/tutor/${engine}`).catch(() => null); }

function renderTutor() {
  document.querySelectorAll("[data-engine]").forEach(b => b.setAttribute("aria-checked", b.dataset.engine === engine));
  const name = ENGINE_NAME[engine], inst = job("install-tutor"), login = job("tutor-login");
  let html;
  if (!tutor) html = status("wait", `Checking ${name}…`);
  else if (!tutor.installed) {
    if (inst?.running) html = status("wait", `Installing ${name}… this takes a minute or two.`, logBlock(inst.lines));
    else html = status("need", `${name} isn't on this computer yet.`,
      `<p>${engine === "claude" ? "You'll also need a Claude account with a Pro or Max plan." : "You'll also need a ChatGPT account."}</p>
       ${inst && inst.rc ? `<p class="msg">The install didn't finish.</p>${logBlock(inst.lines, true)}` : ""}
       <div class="actions"><button class="primary" id="tutor-install">Install ${name}</button></div>`);
  } else if (tutor.signed_in) {
    html = status("ok", `Connected${tutor.account ? ` as ${esc(tutor.account)}` : ""}.`,
      tutor.plan ? `<p class="help">Plan: ${esc(tutor.plan)}</p>` : "");
  } else if (login?.running) {
    const wantsCode = login.lines.some(l => /paste code/i.test(l));
    html = status("wait", "Finish signing in in the browser tab that just opened.",
      `${login.url ? `<p>No tab? <a href="${esc(login.url)}" target="_blank" rel="noopener">Open the sign-in page</a>.</p>` : ""}
       ${wantsCode ? `<p class="help">If the page shows you a code instead of returning here, paste it below.</p>
         <form id="code-form" class="form"><input id="f-code" placeholder="Paste the code" autocomplete="off">
         <div class="actions"><button class="small primary" type="submit">Send code</button></div></form>` : ""}`);
  } else {
    html = status("need", `Sign in to ${name} to let it tutor you.`,
      `${login && login.rc ? `<p class="msg">That sign-in didn't complete. Try again.</p>` : ""}
       <div class="actions"><button class="primary" id="tutor-login">Sign in to ${name}</button></div>`);
  }
  const box = $("#tutor-box");
  if (box.dataset.html !== html) { const keep = $("#f-code")?.value; box.innerHTML = html; box.dataset.html = html; if (keep && $("#f-code")) $("#f-code").value = keep; }
  $("#tutor-next").textContent = tutor?.signed_in ? "Continue" : "Skip for now";
  $("#tutor-next").className = tutor?.signed_in ? "primary" : "ghost";
}

$("#tutor-box").addEventListener("click", async e => {
  try {
    if (e.target.id === "tutor-install") { e.target.disabled = true; await api("/api/setup/tutor-install", {engine}); await tick(); }
    if (e.target.id === "tutor-login") { e.target.disabled = true; await api("/api/setup/tutor-login", {engine}); await tick(); }
  } catch (err) { alert(err.message); e.target.disabled = false; }
});
$("#tutor-box").addEventListener("submit", async e => {
  e.preventDefault();
  try { await api("/api/setup/tutor-code", {code: $("#f-code").value}); $("#f-code").value = ""; } catch (err) { alert(err.message); }
});
document.querySelectorAll("[data-engine]").forEach(b => b.onclick = async () => {
  engine = b.dataset.engine; localStorage.setItem("catchup:setup-engine", engine); tutor = null; renderTutor();
  await refreshTutor(); renderTutor(); renderRail();
});

// ---------- 2. about ----------
function fillAbout() {
  const p = st.profile, f = $("#about-form");
  f.name.value = p.name || ""; f.school.value = p.school || ""; f.canvas_url.value = p.canvas_url || ""; f.about.value = p.about || "";
  const known = ["they/them", "she/her", "he/him"].includes(p.pronouns);
  $("#f-pronouns").value = !p.pronouns ? "they/them" : known ? p.pronouns : "";
  $("#f-pronouns-other").hidden = $("#f-pronouns").value !== "";
  $("#f-pronouns-other").value = known ? "" : (p.pronouns || "");
  $("#about-msg").textContent = "";
}
$("#f-pronouns").onchange = () => { $("#f-pronouns-other").hidden = $("#f-pronouns").value !== ""; if (!$("#f-pronouns-other").hidden) $("#f-pronouns-other").focus(); };
$("#about-form").onsubmit = async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector("[type=submit]");
  const body = {name: f.name.value, pronouns: f.pronouns.value || f.pronouns_other.value, school: f.school.value,
                canvas_url: f.canvas_url.value, about: f.about.value, engine};
  btn.disabled = true; $("#about-msg").textContent = "";
  try {
    let r = await api("/api/setup/profile", body);
    if (r.confirm && confirm(r.confirm + "\n\nSave it anyway?")) r = await api("/api/setup/profile", {...body, force: true});
    if (r.ok) { await tick(); next(); }
  } catch (err) { $("#about-msg").textContent = err.message; }
  btn.disabled = false;
};

// ---------- 3. time ----------
function fillTime() {
  const c = st.calendar;
  $("#f-weekday").value = c.weekday; $("#f-weekend").value = c.weekend; $("#f-bedtime").value = c.bedtime || "";
  $("#time-note").textContent = c.tasks ? `Your ${c.tasks} saved exams and deadlines stay as they are.` :
    "You can add exams and deadlines later by telling your tutor.";
}
$("#time-form").onsubmit = async e => {
  e.preventDefault();
  try {
    await api("/api/setup/calendar", {weekday: $("#f-weekday").value, weekend: $("#f-weekend").value, bedtime: $("#f-bedtime").value});
    await tick(); next();
  } catch (err) { $("#time-msg").textContent = err.message; }
};

// ---------- 4. Canvas ----------
async function refreshCanvas() { canvas = await api("/api/setup/canvas").catch(() => null); }

function renderCanvas() {
  const j = job("signin");
  let html;
  if (!st.profile.canvas_url) html = status("need", "Add your Canvas address first.",
    `<div class="actions"><button class="primary" data-go="about">Go to About you</button></div>`);
  else if (!st.checks.chrome) html = status("need", "Catch-up needs Google Chrome (or Microsoft Edge) for the Canvas sign-in.",
    `<p>Install it, then come back here.</p><div class="actions"><a class="button primary" href="https://www.google.com/chrome/" target="_blank" rel="noopener">Get Google Chrome</a>
     <button class="ghost" id="canvas-recheck">I've installed it</button></div>`);
  else if (canvas?.signed_in) html = status("ok", `Signed in to Canvas as ${esc(canvas.name)}.`,
    `<p class="help">You can leave that browser window open or close it: Catch-up reopens it when it needs Canvas.</p>`);
  else if (j?.running) html = status("wait", "A browser window is open on your Canvas. Sign in there.",
    `<p>Use your school login and two-factor, as usual. This page carries on by itself once you're in.</p>
     <p class="help">Don't see it? ${{windows: "Look for a new Edge or Chrome icon flashing in the taskbar at the bottom of the screen.",
       mac: "Look for a new Chrome window, or its icon in the Dock."}[st.checks.platform] || "Look for a new Chrome window."}</p>
     <div class="actions"><button class="ghost small" id="canvas-stop">Cancel</button></div>`);
  else html = status("need", `Sign in to ${esc(st.profile.canvas_url.replace(/^https?:\/\//, ""))}.`,
    `${j && j.rc ? `<p class="msg">${esc(j.lines.slice(-1)[0] || "The sign-in didn't complete.")}</p>` : ""}
     <div class="actions"><button class="primary" id="canvas-signin">Open Canvas sign-in</button></div>`);
  const box = $("#canvas-box");
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  $("#canvas-next").textContent = canvas?.signed_in ? "Continue" : "Skip for now";
  $("#canvas-next").className = canvas?.signed_in ? "primary" : "ghost";
}
$("#canvas-box").addEventListener("click", async e => {
  try {
    if (e.target.id === "canvas-signin") { e.target.disabled = true; await api("/api/setup/signin", {}); await tick(); }
    if (e.target.id === "canvas-stop") { await api("/api/setup/stop", {kind: "signin"}); await tick(); }
    if (e.target.id === "canvas-recheck") location.reload();
  } catch (err) { alert(err.message); e.target.disabled = false; }
});

// ---------- 5. courses ----------
async function loadCourses() {
  loadingCourses = true; foundError = ""; renderCourses();
  try { found = await api("/api/setup/canvas-courses"); } catch (err) { foundError = err.message; }
  loadingCourses = false; renderCourses();
}

function renderCourses() {
  const box = $("#courses-box");
  if (!canvas?.signed_in && !found) {
    box.innerHTML = `<div class="card">${status("need", "Sign in to Canvas first.",
      `<div class="actions"><button class="primary" data-go="canvas">Go to Canvas sign-in</button></div>`)}</div>`;
  } else if (loadingCourses) box.innerHTML = `<div class="card">${status("wait", "Reading your course list from Canvas…")}</div>`;
  else if (foundError) box.innerHTML = `<div class="card">${status("need", esc(foundError),
      `<div class="actions"><button class="primary" id="courses-retry">Try again</button></div>`)}</div>`;
  else if (!found) { loadCourses(); return; }
  else {
    const synced = new Set(st.courses.map(c => c.id));
    const chosen = new Set([...(found.chosen || []), ...synced]);
    const item = c => `<li><label><input type="checkbox" value="${c.id}" ${chosen.has(c.id) || (!chosen.size && c.current) ? "checked" : ""}>
        <span><span class="code">${esc(c.course_code)}</span><br><span class="name">${esc(c.name)}</span></span>
        <span class="term">${synced.has(c.id) ? "downloaded · " : ""}${esc(c.term)}</span></label></li>`;
    const now = found.courses.filter(c => c.current), old = found.courses.filter(c => !c.current);
    box.innerHTML = (now.length ? `<ul class="courses">${now.map(item).join("")}</ul>` : `<p>Canvas lists no current courses for you.</p>`) +
      (old.length ? `<details class="ended"><summary>${old.length} past course${old.length > 1 ? "s" : ""}</summary><ul class="courses">${old.map(item).join("")}</ul></details>` : "");
  }
  renderSync();
}
$("#courses-box").addEventListener("click", e => { if (e.target.id === "courses-retry") loadCourses(); });

function renderSync() {
  const j = job("sync"), box = $("#sync-box"), btn = $("#sync-btn");
  btn.disabled = !!j?.running || !found;
  btn.textContent = st.courses.length ? "Download new notes" : "Download my notes";
  if (!j) { box.innerHTML = ""; return; }
  const counts = [...j.lines].reverse().map(l => l.match(/\[(\d+)\/(\d+)\]\s*(.*)/)).find(Boolean);
  const total = j.lines.map(l => l.match(/^(\d+) new or changed/)).find(Boolean);
  const pct = counts ? 100 * (+counts[1] - 1) / +counts[2] : 0;
  let html;
  if (j.running) html = `<div class="card">${status("wait", counts ? `Downloading ${counts[1]} of ${counts[2]}` :
      total ? "Reading your notes…" : "Reading your courses from Canvas… the first time can take a few minutes.")}
      <div class="progress ${counts ? "" : "indeterminate"}"><span style="width:${counts ? pct : 30}%"></span></div>
      <p class="now">${counts ? esc(counts[3]) : ""}</p>${logBlock(j.lines)}</div>`;
  else if (j.rc === 0) {
    const ready = j.lines.filter(l => /^\s*courses\//.test(l)).length;
    html = `<div class="card">${status("ok", `Your notes are ready (${ready} course${ready === 1 ? "" : "s"}).`,
      `<div class="actions"><button class="primary" data-next>Continue</button></div>`)}${logBlock(j.lines)}</div>`;
  } else html = `<div class="card">${status("need", "The download stopped.",
      `<p>${esc(j.lines.filter(l => /error|signed out|!/i.test(l)).slice(-1)[0] || "See the details below, then try again.")}</p>`)}${logBlock(j.lines, true)}</div>`;
  if (box.dataset.html !== html) { const open = box.querySelector("details.log")?.open; box.innerHTML = html; box.dataset.html = html;
    if (open && box.querySelector("details.log")) box.querySelector("details.log").open = true; }
}
$("#sync-btn").onclick = async () => {
  const ids = [...document.querySelectorAll("#courses-box input:checked")].map(i => +i.value);
  try { await api("/api/setup/sync", {ids}); await tick(); } catch (err) { alert(err.message); }
};

// ---------- 6. study plans ----------
function renderPlans() {
  const need = st.courses.filter(c => !c.roadmap), have = st.courses.filter(c => c.roadmap);
  const j = job("roadmaps");
  $("#plans-box").innerHTML = !st.courses.length ? `<div class="card">${status("need", "Download your notes first.",
      `<div class="actions"><button class="primary" data-go="courses">Go to Pick your courses</button></div>`)}</div>` :
    `<ul class="courses">${need.map(c => `<li><label><input type="checkbox" value="${esc(c.slug)}" checked ${j?.running ? "disabled" : ""}>
      <span><span class="code">${esc(c.code)}</span><br><span class="name">${esc(c.name)} · ${c.texts} file${c.texts === 1 ? "" : "s"} of notes</span></span>
      <span class="term"></span></label></li>`).join("")}${have.map(c => `<li><label><span class="mark">✓</span>
      <span><span class="code">${esc(c.code)}</span><br><span class="name">${esc(c.name)}</span></span><span class="term">has a plan</span></label></li>`).join("")}</ul>`;
  $("#plans-btn").hidden = !need.length;
  $('section[data-step="plans"] .actions > [data-next]').hidden = !need.length && !!st.courses.length;
  $("#plans-btn").disabled = !!j?.running;
  renderPlansLog();
}
function renderPlansLog() {
  const j = job("roadmaps"), box = $("#plans-log");
  if (!j) { box.innerHTML = ""; return; }
  const finished = j.lines.filter(l => /^\s*[✓✗]/.test(l)).length;
  const working = [...j.lines].reverse().find(l => /Working on/.test(l));
  const html = j.running
    ? `<div class="card">${status("wait", `Making study plans… ${finished ? `${finished} done.` : ""}`,
        `<p class="now">${working ? esc(working.replace(/^\s*Working on (.*?)….*$/, "Reading the notes for $1. ")) : ""}About a minute or more per course; you can leave this page open.</p>`)}
        <div class="progress indeterminate"><span></span></div>${logBlock(j.lines)}</div>`
    : `<div class="card">${status(j.lines.some(l => /^\s*✗/.test(l)) ? "need" : "ok",
        j.lines.some(l => /^\s*✗/.test(l)) ? "Some plans weren't made." : "Study plans are ready.",
        `<ul class="tips">${j.lines.filter(l => /^\s*[✓✗]/.test(l)).map(l => `<li>${esc(l.trim().replace(/^[✓✗]\s*/, "").replace(/`/g, ""))}</li>`).join("")}</ul>
         <div class="actions"><button class="primary" data-next>Continue</button></div>`)}${logBlock(j.lines)}</div>`;
  if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
}
$("#plans-btn").onclick = async () => {
  const slugs = [...document.querySelectorAll("#plans-box input:checked")].map(i => i.value);
  try { await api("/api/setup/roadmaps", {slugs}); await tick(); renderPlans(); } catch (err) { alert(err.message); }
};

// ---------- done ----------
function renderDone() {
  const first = (st.profile.name || "").split(" ")[0];
  $("#done-title").textContent = first ? `You're ready, ${first}.` : "You're ready.";
  $("#launcher-btn").textContent = {mac: "Add Catch-up to my Applications and Desktop", windows: "Add Catch-up to my Start menu and Desktop"}[st.checks.platform]
    || "Add Catch-up to my app menu and Desktop";
}
$("#launcher-btn").onclick = async () => {
  try { const r = await api("/api/setup/launcher", {}); $("#launcher-msg").textContent = r.ok ? "Added. Next time, open Catch-up from there." : r.message; }
  catch (err) { $("#launcher-msg").textContent = err.message; }
};

// ---------- navigation + polling ----------
document.addEventListener("click", e => {
  const go = e.target.closest("[data-go]"); if (go) return show(go.dataset.go);
  if (e.target.closest("[data-next]")) next();
  if (e.target.closest("[data-back]")) back();
});

async function tick() {
  try { st = await api("/api/setup/state"); } catch { return; }
  if (cur === "tutor" || running("tutor-login") || running("install-tutor")) await refreshTutor();
  if (cur === "canvas" || running("signin")) await refreshCanvas();
  if (cur === "tutor") renderTutor();
  if (cur === "canvas") renderCanvas();
  if (cur === "courses") renderSync();
  if (cur === "plans") { const j = job("roadmaps"); if (j && !j.running && $("#plans-btn").disabled) renderPlans(); else renderPlansLog(); }
  renderRail();
}
setInterval(() => { if (!document.hidden) tick(); }, 2500);

(async function start() {
  st = await api("/api/setup/state");
  engine = localStorage.getItem("catchup:setup-engine") || st.profile.engine ||
    (st.checks.engines.claude || !st.checks.engines.codex ? "claude" : "codex");
  await Promise.all([refreshTutor(), refreshCanvas()]);
  const asked = location.hash.slice(1);
  const first = STEPS.find(([k]) => k !== "welcome" && !isDone(k))?.[0] || "done";
  show(STEPS.some(([k]) => k === asked) ? asked : st.has_profile ? first : "welcome");
})();
