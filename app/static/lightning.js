// Lightning round: ten quick multiple-choice questions against the clock, scored against his personal best.
// The server prepares the next round in the background (Claude Sonnet), so a round usually starts at once.
// Answers are graded here for instant feedback; the server re-grades from its own copy and keeps the history.
(() => {
  const KEYS = ["1", "2", "3", "4"], LETTERS = "ABCD";
  let run = null;  // {course, round, i, answers, flagged, started, qStarted, timer, done}
  const fmt = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const ev = (type, data = {}) => window.labEvent?.(`lightning.${type}`, { course: run?.course, ...data });

  function dialog() {
    let d = $("#lightning");
    if (!d) {
      d = document.createElement("dialog");
      d.id = "lightning";
      d.className = "lightning";
      d.setAttribute("aria-labelledby", "lt-title");
      d.addEventListener("cancel", (e) => { e.preventDefault(); quit(); });
      d.tabIndex = -1;
      // keys work wherever focus ended up: redrawing the dialog drops focus to <body>
      document.addEventListener("keydown", (e) => { if (d.open) onKey(e); }, true);
      document.body.append(d);
    }
    return d;
  }
  function frame(inner) {
    const d = dialog();
    d.innerHTML = `<header class="lt-head"><h2 id="lt-title">Lightning round</h2><span class="lt-meta"></span><button class="icon lt-close" aria-label="Stop the round">×</button></header>${inner}`;
    $(".lt-close", d).addEventListener("click", quit);
    if (!d.open) d.showModal();
    if (!d.contains(document.activeElement) || document.activeElement === document.body) d.focus();
    return d;
  }

  async function start(course) {
    course ||= state.current?.course || state.course;
    if (!course) { announce("Open a course first."); return; }
    run = { course };
    frame(`<div class="lt-wait"><p>Getting your round ready…</p><p class="lt-sub">Ten quick questions on what you've studied, ${"30"} seconds each.</p></div>`);
    let st;
    for (let k = 0; k < 120; k++) {
      st = await api(`/api/lightning/${encodeURIComponent(course)}`);
      if (!run || run.course !== course) return;
      if (st.ready || st.error) break;
      if (k === 6) $(".lt-wait p", dialog()).textContent = "Writing your questions (about a minute the first time; after that the next round is ready in advance)…";
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (!st.ready) {
      frame(`<div class="lt-wait"><p>Couldn't make a round${st.error ? `: ${esc(st.error)}` : ""}.</p>
        <div class="lt-actions"><button class="primary" data-lt="retry">Try again</button><button class="ghost" data-lt="quit">Close</button></div></div>`);
      wire();
      return;
    }
    Object.assign(run, { round: st.round, seconds: st.seconds, best: st.best, i: 0, answers: [], flagged: [] });
    frame(`<div class="lt-wait"><p>${st.best ? `Your best: ${st.best.score} of ${st.best.total} in ${fmt(st.best.ms)}.` : "First round: this one sets your best."}</p>
      <p class="lt-sub">Keys 1–4 (or click). A question you don't answer in ${st.seconds} s counts as missed.</p>
      <div class="lt-actions"><button class="primary" data-lt="go">Start</button></div></div>`);
    wire();
    $("[data-lt=go]", dialog()).focus();
  }

  function wire() {
    dialog().querySelectorAll("[data-lt]").forEach((b) => b.addEventListener("click", () => {
      const a = b.dataset.lt;
      if (a === "go") { run.started = performance.now(); ev("start", { id: run.round.id, n: run.round.questions.length }); ask(); }
      if (a === "retry") { api(`/api/lightning/${encodeURIComponent(run.course)}/retry`, {}).then(() => start(run.course)); }
      if (a === "quit") quit();
      if (a === "again") start(run.course);
      if (a === "flag") flag();
      if (a === "next") next();
    }));
  }

  function ask() {
    const q = run.round.questions[run.i], n = run.round.questions.length;
    const d = frame(`<div class="lt-q"><div class="lt-bar"><span></span></div><div class="lt-stem md"></div>
      <div class="lt-choices">${q.choices.map((c, k) => `<button class="lt-choice" data-k="${k}"><b>${LETTERS[k]}</b><span class="md"></span></button>`).join("")}</div>
      <div class="lt-feedback" aria-live="polite"></div></div>`);
    $(".lt-meta", d).textContent = `${run.i + 1} of ${n} · ${fmt(performance.now() - run.started)}`;
    renderMarkdown($(".lt-stem", d), q.q);
    d.querySelectorAll(".lt-choice").forEach((b) => {
      renderMarkdown($(".md", b), q.choices[+b.dataset.k]);
      b.addEventListener("click", () => answer(+b.dataset.k));
    });
    const bar = $(".lt-bar span", d);
    bar.style.animationDuration = `${run.seconds}s`;
    requestAnimationFrame(() => {
      run.qStarted = performance.now();
      ev("question", { i: run.i, concept: q.concept, t: (performance.timeOrigin + run.qStarted) / 1000 });
    });
    clearTimeout(run.timer);
    run.timer = setTimeout(() => answer(null), run.seconds * 1000);
  }

  function answer(k) {
    if (!run || run.answers[run.i]) return;
    clearTimeout(run.timer);
    const q = run.round.questions[run.i], ms = Math.round(performance.now() - run.qStarted), right = k === q.answer;
    run.answers[run.i] = { i: run.i, choice: k, ms };
    ev("answer", { i: run.i, concept: q.concept, choice: k, correct: right, rt_ms: ms, timed_out: k === null });
    const d = dialog();
    d.querySelectorAll(".lt-choice").forEach((b) => {
      const kk = +b.dataset.k;
      b.disabled = true;
      b.classList.toggle("right", kk === q.answer);
      b.classList.toggle("wrong", kk === k && !right);
    });
    $(".lt-bar", d).classList.add("stopped");
    const fb = $(".lt-feedback", d);
    fb.innerHTML = `<p class="${right ? "ok" : "miss"}">${right ? "Right." : k === null ? "Time." : "Not quite."} <span class="md"></span></p>
      <div class="lt-actions"><button class="primary" data-lt="next">${run.i + 1 < run.round.questions.length ? "Next" : "See your score"} <kbd>Space</kbd></button>
      <button class="text-button" data-lt="flag" title="Leave this question out of your score">This question looks wrong</button></div>`;
    renderMarkdown($(".md", fb), q.why || "");
    requestAnimationFrame(() => ev("feedback", { i: run.i, correct: right, t: (performance.timeOrigin + performance.now()) / 1000 }));
    wire();
    $("[data-lt=next]", d).focus();
    run.timer = setTimeout(next, right ? 1600 : 4000);
  }

  function flag() {
    if (!run.flagged.includes(run.i)) run.flagged.push(run.i);
    ev("flag", { i: run.i });
    const btn = $("[data-lt=flag]", dialog());
    if (btn) { btn.textContent = "Left out of your score"; btn.disabled = true; }
    $("[data-lt=next]", dialog())?.focus();
    clearTimeout(run.timer);  // give him time to read it
  }

  function next() {
    clearTimeout(run.timer);
    if (!run.answers[run.i]) return;
    run.i += 1;
    if (run.i < run.round.questions.length) ask(); else finish();
  }

  async function finish() {
    const total = performance.now() - run.started;
    frame(`<div class="lt-wait"><p>Scoring…</p></div>`);
    let res;
    try {
      res = await api(`/api/lightning/${encodeURIComponent(run.course)}/result`,
        { id: run.round.id, answers: run.answers, flagged: run.flagged, session: state.current?.course === run.course ? state.current.id : null });
    } catch (e) { frame(`<div class="lt-wait"><p>${esc(e.message)}</p></div>`); return; }
    ev("end", { score: res.score, total: res.total, ms: res.ms });
    const best = res.best ? `Best before: ${res.best.score} of ${res.best.total} in ${fmt(res.best.ms)}.` : "That's your first score to beat.";
    const missed = res.missed.map((m) => `<li><span class="md">${esc(m.q)}</span><br><b class="md">${esc(m.answer)}</b>${m.why ? ` · <span class="md">${esc(m.why)}</span>` : ""}</li>`).join("");
    const d = frame(`<div class="lt-end"><p class="lt-score">${res.score} <span>of ${res.total}</span></p>
      <p>${fmt(res.ms)} answering · ${res.new_best ? "<b>New personal best.</b>" : best}</p>
      ${missed ? `<h3>Missed (they come back as rematches)</h3><ol class="lt-missed">${missed}</ol>` : `<p>Clean sweep.</p>`}
      <div class="lt-actions"><button class="primary" data-lt="quit">Back to studying</button><button class="ghost" data-lt="again">Another round</button></div></div>`);
    d.querySelectorAll(".lt-missed .md").forEach((el) => renderMarkdown(el, el.textContent));
    $(".lt-meta", d).textContent = fmt(total);
    wire();
    if (res.new_best && res.total >= 5) window.celebrateShow?.({ title: "New Lightning best", lines: [`${res.score} of ${res.total} in ${fmt(res.ms)}`], big: true });
    run.finished = true;
  }

  function quit() {
    if (run?.started && !run.finished && run.answers.length && !confirm("Stop this round? It won't be scored.")) return;
    if (run?.started && !run.finished) ev("quit", { at: run.i });
    clearTimeout(run?.timer);
    run = null;
    $("#lightning")?.close();
  }

  function onKey(e) {
    if (!run?.round) return;
    const fb = $("[data-lt=next]", dialog());
    if (fb && (e.key === " " || e.key === "Enter") && !e.target.closest?.("[data-lt=flag], .lt-close")) { e.preventDefault(); e.stopPropagation(); next(); return; }
    const k = KEYS.indexOf(e.key) >= 0 ? KEYS.indexOf(e.key) : LETTERS.toLowerCase().indexOf(e.key.toLowerCase());
    if (k >= 0 && k < 4 && !fb && run.qStarted) { e.preventDefault(); answer(k); }
  }

  window.lightningStart = (course) => safeAction(() => start(course))();
  window.lightningCommands = () => (state.current || state.course)
    ? [["Lightning round", "Ten quick questions against the clock, scored against your best", () => window.lightningStart()]] : [];
})();
