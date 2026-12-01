// EEG sprint hook (lab/recorder.py on :8796). Does nothing unless a lab recording is running.
// Sends study events with wall-clock times and asks short thought probes (what were you thinking about?)
// at pseudo-random 5-10 min gaps, never while typing and never right after a reply lands.
(() => {
  const LAB = window.LAB_URL || "http://127.0.0.1:8796";
  const wall = () => (performance.timeOrigin + performance.now()) / 1000;
  let recording = false, lastKey = 0, lastReply = 0, typingSent = false, nextProbe = 0, probeOpen = false;

  async function poll() {
    try {
      const r = await fetch(`${LAB}/api/status`, { cache: "no-store" });
      const was = recording;
      recording = !!(await r.json()).recording;
      if (recording && !was) { nextProbe = Date.now() + gap(); labEvent("catchup.attach", context()); }
    } catch { recording = false; }
    badge();
  }
  const gap = () => (5 + Math.random() * 5) * 60_000;
  function badge() {
    let el = document.getElementById("lab-badge");
    if (!el) {
      el = document.createElement("span");
      el.id = "lab-badge"; el.className = "pill lab-badge"; el.textContent = "● EEG";
      el.title = "An EEG recording is running: study events and thought probes are being saved with it.";
      document.querySelector(".bar-actions")?.prepend(el);
    }
    el.hidden = !recording;
  }
  function context() {
    const s = (typeof state !== "undefined" && state.current) || {};
    return { sid: s.id, course: s.course, step: s.step, aside: s.aside?.kind || null,
             warmup: s.warmup ? { why: s.warmup.why, at: s.warmup.at } : null, opener: s.opener ? { at: s.opener.at } : null,
             view: typeof state !== "undefined" ? state.view : null };
  }
  function labEvent(type, data = {}) {
    if (!recording) return;
    fetch(`${LAB}/api/event`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, t: wall(), ...data }) }).catch(() => {});
  }
  window.labEvent = labEvent;

  window.labSending = (text) => labEvent("catchup.answer_sent", { ...context(), chars: (text || "").length });
  window.labAfterTurn = (doneEv) => {
    lastReply = Date.now(); typingSent = false;
    const msgs = (typeof state !== "undefined" && state.current?.messages) || [];
    const last = [...msgs].reverse().find((m) => m.role === "tutor");
    labEvent("catchup.reply_done", { ...context(), error: doneEv?.error || null, reply_chars: last?.text?.length || 0 });
    if (last?.check) labEvent("catchup.verdict", { ...context(), result: last.check, concept: last.check_concept || null });
    if (doneEv?.moved) labEvent("catchup.step_moved", { ...context(), moved: doneEv.moved });
    if (doneEv?.warmup_done) labEvent("catchup.warmup_done", context());
    if (doneEv?.opener_done) labEvent("catchup.opener_done", { ...context(), result: doneEv.opener_done });
  };

  document.addEventListener("input", (e) => {
    if (e.target?.id !== "input") return;
    lastKey = Date.now();
    if (!typingSent) { typingSent = true; labEvent("catchup.typing_start", context()); }
  }, true);
  document.addEventListener("visibilitychange", () => labEvent(document.hidden ? "catchup.hidden" : "catchup.visible", context()));
  window.addEventListener("blur", () => labEvent("catchup.blur"));
  window.addEventListener("focus", () => labEvent("catchup.focus"));

  // ---------- thought probes ----------
  const FOCUS = [
    ["on_task", "The problem I'm working on"],
    ["task_related", "How I'm doing, or the test"],
    ["mind_wandering", "Something unrelated"],
    ["external", "Something around me"],
    ["blank", "Nothing, my mind was blank"],
  ];
  function canProbe() {
    const now = Date.now();
    return recording && !probeOpen && !document.hidden && now >= nextProbe &&
      now - lastKey > 5000 && now - lastReply > 5000 && !(typeof state !== "undefined" && state.running);
  }
  function probe() {
    probeOpen = true;
    const shownAt = wall();
    labEvent("probe.shown", context());
    const d = document.createElement("dialog");
    d.className = "lab-probe";
    d.innerHTML = `<form method="dialog"><h2>Just before this popped up, what were you thinking about?</h2>
      <div class="lab-probe-opts">${FOCUS.map(([k, t]) => `<button type="button" value="${k}" aria-pressed="false">${t}</button>`).join("")}</div>
      <p class="lab-probe-effort">Then: how hard were you working? <span>${[1, 2, 3, 4, 5].map((n) => `<button value="${n}" disabled>${n}</button>`).join("")}</span><small>1 coasting · 5 flat out</small></p></form>`;
    document.body.append(d);
    let focus = null;
    d.querySelectorAll(".lab-probe-opts button").forEach((btn) => btn.addEventListener("click", () => {
      focus = btn.value;
      d.querySelectorAll(".lab-probe-opts button").forEach((x) => x.setAttribute("aria-pressed", String(x === btn)));
      d.querySelectorAll(".lab-probe-effort button").forEach((x) => { x.disabled = false; });
      d.querySelector(".lab-probe-effort button").focus();
    }));
    d.showModal();
    d.addEventListener("close", () => {
      const effort = +d.returnValue || null;
      labEvent("probe.answer", { ...context(), focus, effort, t_shown: shownAt, rt_s: +(wall() - shownAt).toFixed(2), dismissed: !effort });
      d.remove(); probeOpen = false; nextProbe = Date.now() + gap();
    });
  }
  window.labProbe = probe;  // for tests and a manual probe from the console
  setInterval(() => { if (canProbe()) probe(); }, 5000);

  // Only installs with the EEG lab (lab/recorder.py) poll it; elsewhere nothing listens on that port.
  fetch("/api/health", { cache: "no-store" }).then(r => r.json())
    .then(h => { if (h.lab || window.LAB_URL) { poll(); setInterval(poll, 15000); } }).catch(() => {});
})();
