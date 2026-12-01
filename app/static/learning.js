"use strict";
(() => {
  const dialog = document.querySelector("#learning-dialog");
  const body = document.querySelector("#learning-body");
  const error = document.querySelector("#learning-error");
  let current = null, timer = null, opening = 0;
  const bullets = xs => `<ul>${(xs || []).map(x => `<li>${esc(x)}</li>`).join("")}</ul>`;
  const para = s => `<p class="learning-copy">${esc(s)}</p>`;
  const budget = n => `<label for="learning-budget">Time budget, in minutes</label><input id="learning-budget" name="budget_minutes" type="number" min="60" max="6000" step="1" value="${n}" required><p class="help">A provisional cap for this first course, including practice and completion checks. 240 minutes = 4 hours.</p>`;
  const steps = status => {
    const stage = status === "scope" ? 0 : status === "diagnostic" ? 1 : status === "accepted" ? 3 : 2;
    return `<ol class="learning-steps" aria-label="Course preparation">${["Choose a finish", "Check the start", "Review the plan", "Start learning"].map((s, i) => `<li ${i === stage ? 'aria-current="step"' : ""}>${i + 1}. ${s}</li>`).join("")}</ol>`;
  };
  function clearPoll() { clearTimeout(timer); timer = null; }
  function controls() { return '<div class="learning-toolbar"><button class="text-button" data-learning-new>New topic</button><button class="text-button" data-learning-home>Saved plans</button><button class="text-button" data-learning-reload>Reload</button></div>'; }
  function show(d) {
    current = d;
    writeLocal("learning-plan", d.id);
    error.textContent = "";
    const heading = `<p class="learning-topic">${esc(d.topic)}</p>`;
    let content = "";
    if (d.status === "working") {
      content = `<div role="status" class="learning-working"><h3>Preparing your course</h3>${para(d.progress)}<p class="help">You can close this window. Your answers and preparation progress are saved.</p></div>`;
    } else if (d.status === "failed") {
      content = `<h3>Preparation needs another try</h3>${para(d.error)}<p>Your topic, chosen outcome and submitted answers are saved.</p><label for="learning-retry-engine">Prepare with</label><select id="learning-retry-engine"><option value="claude" ${d.engine === "claude" ? "selected" : ""}>Claude Sonnet</option><option value="codex" ${d.engine === "codex" ? "selected" : ""}>Codex</option></select><button class="primary" data-learning-retry>Retry preparation</button>`;
    } else if (d.status === "scope") {
      content = `<h3>What would you like to be able to do?</h3><p>Choose a finish line for your first course. We’ll check the starting point next.</p><form data-learning-scope><fieldset class="learning-outcomes"><legend class="sr-only">Course outcome</legend>${d.orientation.outcomes.map((o, i) => `<label class="learning-outcome"><input type="radio" name="choice" value="${i}" ${i === 0 ? "checked" : ""}><span><strong>${esc(o.title)}</strong><span>${esc(o.finish)}</span><small>Outside this course: ${esc(o.exclusions.join("; "))}</small></span></label>`).join("")}</fieldset>${budget(240)}<label for="learning-background">Anything you already know? <span class="subtle">Optional</span></label><textarea id="learning-background" name="background" rows="3" maxlength="3000" placeholder="Past experience, a project you’re working on, or resources you already have…"></textarea><div class="dialog-actions"><button class="primary" type="submit">Check my starting point</button></div></form>`;
    } else if (d.status === "diagnostic") {
      content = `<h3>A short starting-point check</h3>${para(d.outcome.finish)}<p>Try these without looking things up. “I don’t know” is a useful answer.</p><form data-learning-answers>${d.diagnostic.map((q, i) => `<label for="learning-answer-${i}">${i + 1}. ${esc(q)}</label><textarea id="learning-answer-${i}" name="answer-${i}" rows="3" maxlength="4000" required></textarea>`).join("")}<div class="dialog-actions"><button class="primary" type="submit">Build my teaching plan</button></div></form>`;
    } else if (d.status === "ready") {
      const p = d.plan;
      const resource = r => `<li><a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.title)}</a><span class="subtle"> · ${esc(r.locator)}</span></li>`;
      content = `<h3>${esc(p.title)}</h3>${para(p.purpose)}<dl class="learning-brief"><div><dt>Starting point</dt><dd>${esc(p.starting_point)}</dd></div><div><dt>Finish line</dt><dd>${esc(p.finish)}</dd></div><div><dt>Time</dt><dd>About ${p.estimated_minutes} minutes, within your ${d.budget_minutes}-minute budget. Estimate will be revisited after lesson one.</dd></div></dl><div class="learning-boundaries"><section><h4>In this course</h4>${bullets(p.in_scope)}</section><section><h4>Outside this course</h4>${bullets(p.out_of_scope)}</section></div><details><summary>Assumptions and optional follow-ons</summary><h4>Assumptions to check</h4>${bullets(p.assumptions)}<h4>Follow-ons</h4>${bullets(p.follow_ons)}</details><h4>Your lesson sequence</h4><ol class="learning-lessons">${p.lessons.map((l, i) => `<li><strong>${esc(l.title)}</strong><span>${esc(l.objective)}</span><small>${l.minutes} min · ${l.prerequisites.length ? "Builds on lesson " + l.prerequisites.join(", ") : "Starts here"}</small></li>`).join("")}</ol><section class="learning-finish"><h4>Independent finish task · ${p.final.minutes} min</h4>${para(p.final.task)}${bullets(p.final.rubric)}<h4>A fresh check ${p.delayed_check.after_days} days later · ${p.delayed_check.minutes} min</h4>${para(p.delayed_check.task)}</section><h4>Retrieved teaching resources</h4><ul>${d.resources.map(resource).join("")}</ul><p class="help">Each lesson cites a retrieved source passage. Worked examples, practice and completion checks are prepared and reviewed for your tutor.</p>${d.resource_failures?.length ? `<details><summary>${d.resource_failures.length} unavailable resource(s) replaced by the retrieved set</summary>${bullets(d.resource_failures.map(f => `${f.url}: ${f.reason}`))}</details>` : ""}<details><summary>Preview the first prepared lesson</summary><h4>${esc(p.lessons[0].title)}</h4>${para(p.lessons[0].explanation)}<h4>Worked example</h4>${para(p.lessons[0].worked_example)}<h4>Your practice</h4>${para(p.lessons[0].practice)}</details><details><summary>Adjust this plan</summary><form data-learning-revise><label for="learning-feedback">What should change?</label><textarea id="learning-feedback" name="feedback" rows="3" maxlength="3000" required placeholder="Focus on reading papers, use a smaller project, add a prerequisite…"></textarea>${budget(d.budget_minutes)}<button class="ghost" type="submit">Revise plan and resources</button></form></details><div class="dialog-actions"><button class="primary" data-learning-accept>Create this course</button></div>`;
    } else if (d.status === "accepted") {
      content = `<h3>Your course is ready</h3>${para(d.plan.finish)}<p>Your brief, source material, lesson packs and progress roadmap are saved with your other courses.</p><button class="primary" data-learning-start>Start the first lesson</button>`;
    }
    body.innerHTML = controls() + heading + steps(d.status) + content;
    if (d.status === "working") poll(d.id);
  }
  function poll(id) {
    clearPoll();
    timer = setTimeout(async () => {
      try {
        const d = await api(`/api/learning/${id}`);
        if (dialog.open && current?.id === id) show(d);
      } catch (e) { error.textContent = e.message + " Use Reload to check again."; }
    }, 1500);
  }
  async function home(fresh = false) {
    clearPoll(); current = null; error.textContent = "";
    body.innerHTML = `<p>Tell Catch-Up what you want to learn. We’ll propose a finish line, check what you know, and prepare the resources and lessons.</p><form data-learning-create><label for="learning-topic">I want to learn…</label><textarea id="learning-topic" name="topic" rows="3" maxlength="1000" required placeholder="Signal processing, how to read neuroscience papers, conversational Spanish…"></textarea><label for="learning-engine">Course preparation</label><select id="learning-engine" name="engine"><option value="claude">Claude Sonnet</option><option value="codex">Codex</option></select><div class="dialog-actions"><button class="primary" type="submit">Find a useful finish line</button></div></form><div id="learning-drafts"></div>`;
    const selected = state.preferences.engine;
    if (["claude", "codex"].includes(selected)) $("#learning-engine").value = selected;
    const marker = ++opening;
    try {
      const drafts = await api("/api/learning");
      if (marker !== opening || current || !dialog.open) return;
      $("#learning-drafts").innerHTML = drafts.length ? `<h3>${fresh ? "Other saved plans" : "Saved plans"}</h3><ul class="learning-drafts">${drafts.map(d => `<li><button class="text-button" data-learning-open="${d.id}">${esc(d.topic)} <span class="subtle">· ${esc(d.status)}</span></button></li>`).join("")}</ul>` : "";
    } catch (e) { error.textContent = e.message; }
  }
  async function open(id) {
    if (state.running) return showError("Wait for the tutor to finish before preparing another course.");
    modal("#learning-dialog"); error.textContent = "";
    clearPoll(); const request = ++opening;
    id = id || readLocal("learning-plan", null);
    if (!id) return home();
    body.innerHTML = '<p role="status">Loading your saved learning plan…</p>';
    try { const d = await api(`/api/learning/${id}`); if (dialog.open && request === opening) show(d); }
    catch (e) { await home(); error.textContent = e.message; }
  }
  async function action(name, data = {}) {
    const id = current.id;
    clearPoll();
    const d = await api(`/api/learning/${id}/${name}`, {revision: current.revision, ...data});
    if (dialog.open) show(d);
    if (name === "accept") await refreshSide();
  }
  body.addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.target, button = form.querySelector('[type="submit"]'), data = new FormData(form);
    button.disabled = true; error.textContent = "";
    try {
      if (form.matches("[data-learning-create]")) show(await api("/api/learning", Object.fromEntries(data)));
      else if (form.matches("[data-learning-scope]")) await action("scope", {choice: Number(data.get("choice")), budget_minutes: Number(data.get("budget_minutes")), background: data.get("background")});
      else if (form.matches("[data-learning-answers]")) await action("answers", {answers: current.diagnostic.map((_, i) => data.get(`answer-${i}`))});
      else if (form.matches("[data-learning-revise]")) await action("revise", {feedback: data.get("feedback"), budget_minutes: Number(data.get("budget_minutes"))});
    } catch (e) { error.textContent = e.message; }
    finally { button.disabled = false; }
  });
  body.addEventListener("click", async event => {
    const b = event.target.closest("button");
    if (!b || b.type === "submit" && b.closest("form")) return;
    error.textContent = "";
    try {
      if (b.hasAttribute("data-learning-new") || b.hasAttribute("data-learning-home")) await home(true);
      else if (b.dataset.learningOpen) await open(b.dataset.learningOpen);
      else if (b.hasAttribute("data-learning-reload")) await open(current?.id);
      else if (b.hasAttribute("data-learning-retry")) { b.disabled = true; await action("retry", {engine: $("#learning-retry-engine").value}); }
      else if (b.hasAttribute("data-learning-accept")) { b.disabled = true; await action("accept"); }
      else if (b.hasAttribute("data-learning-start")) {
        const slug = current.course;
        dialog.close();
        await refreshSide();
        openNew(slug, "Start my self-directed course. Read the learning brief and diagnostic, then teach the first lesson from its prepared pack, one question at a time.");
      }
    } catch (e) { error.textContent = e.message; b.disabled = false; }
  });
  dialog.addEventListener("close", clearPoll);
  $("#btn-learn").onclick = () => open();
  document.addEventListener("click", e => {
    if (e.target.closest("[data-learn]")) { $("#nav-dialog").close(); open(); }
  });
  window.learningOpen = open;
})();
