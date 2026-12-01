"use strict";
// Simulation room (docs/simulation-room.md): a panel on the right where a concept plays out.
// - Engines (sim-quantum.js, sim-circuits.js) do the physics behind one interface: validate / create / instance.
// - The tutor writes a ```sim JSON block {"engine", "scene", ...values}; it shows as a card that opens here. A new
//   reply's first sim opens by itself. Ctrl/⌘+K → "Simulation room" picks one from the presets for this course.
// - Player: play/pause (Space), reset, speed, scrub, live readouts, a one-line caption in the lecture's notation,
//   and sliders for every value the scene allows (each checked against the engine's ranges).
// - Mini chat underneath: ask about it or change it ("make the barrier twice as wide"); Claude answers in a few
//   sentences and may return a new spec, which is validated before it runs. The main tutor hears what he watched/asked.
// - The exam sheet stays one tab away ("Exam sheet" tab, or Alt+S).
// Shared globals from app.js: state, $, $$, esc, api, renderMarkdown, readLocal, writeLocal, announce, showError.
(() => {
  const panel = $("#sim"), toggle = $("#btn-sim");
  if (!panel) return;
  const ENGINES = () => globalThis.SimEngines || {};
  const SPEEDS = [0.25, 0.5, 1, 2];
  let cur = null;        // {spec, engine, inst, playing, speed, raf, last, title, chat: [], fromMsg}
  let opened = new Set();  // message keys whose sim already auto-opened

  const colors = () => {
    const cs = getComputedStyle(document.documentElement), v = (n, d) => (cs.getPropertyValue(n) || d).trim() || d;
    const plotCs = getComputedStyle(document.querySelector(".iplot") || document.documentElement);
    const series = Array.from({length: 8}, (_, i) => (plotCs.getPropertyValue(`--sr${i}`) || "").trim())
      .map((c, i) => c || ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"][i]);
    return {ink: v("--ink", "#1C1C1F"), ink2: v("--graphite", "#66666E"), line: v("--hairline", "#DADAD6"),
            accent: v("--indigo", "#4A4DC9"), bg: v("--surface", "#fff"), series};
  };
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function parseSpec(code) {
    const spec = typeof code === "string" ? JSON.parse(code) : code;
    const eng = ENGINES()[spec?.engine];
    if (!eng) throw new Error(`unknown engine "${spec?.engine}" (have: ${Object.keys(ENGINES()).join(", ") || "none"})`);
    const {spec: clean, errors} = eng.validate(spec);
    return {spec: clean, errors, engine: eng};
  }
  const sceneTitle = (eng, spec) => eng.scenes?.[spec.scene]?.title || spec.scene;

  // ------------------------------------------------------------ open / close
  function setOpen(open) {
    panel.hidden = !open;
    document.body.classList.toggle("sim-open", open);
    if (toggle) { toggle.hidden = !cur; toggle.setAttribute("aria-expanded", String(open)); }
    if (!open) pause();
  }

  function open(spec, {title, from} = {}) {
    let parsed;
    try { parsed = parseSpec(spec); } catch (e) { showError(`Couldn't open the simulation: ${e.message}`); return false; }
    if (parsed.errors.length) { showError(`This simulation has values out of range: ${parsed.errors.join("; ")}`); return false; }
    destroy();
    cur = {spec: parsed.spec, engine: parsed.engine, playing: false, speed: readLocal("sim-speed", 1), chat: [],
           title: title || `${parsed.engine.title}: ${sceneTitle(parsed.engine, parsed.spec)}`};
    paint();
    setOpen(true);
    build();
    seen();
    window.labEvent?.("sim.open", {engine: cur.spec.engine, scene: cur.spec.scene});
    if (!reduced()) play();
    return true;
  }

  function destroy() {
    pause();
    try { cur?.inst?.destroy?.(); } catch { /* engine already gone */ }
    if (cur) cur.inst = null;
  }

  // ------------------------------------------------------------ render
  function paint() {
    const eng = cur.engine, params = eng.scenes?.[cur.spec.scene]?.params || {};
    panel.innerHTML = `
      <div class="sim-resize" aria-hidden="true"></div>
      <header class="sim-head">
        <div class="sim-tabs" role="tablist"><button role="tab" aria-selected="true">Simulation</button><button role="tab" aria-selected="false" data-sim="sheet" title="Alt+S">Exam sheet</button></div>
        <h2 class="sim-title">${esc(cur.title)}</h2>
        <div class="sim-head-actions"><button class="text-button" data-sim="pick">Other simulations</button><button class="icon" data-sim="close" aria-label="Close the simulation">×</button></div>
      </header>
      <div class="sim-stage" aria-label="Simulation: ${esc(cur.title)}" role="img"></div>
      <p class="sim-caption" aria-live="polite"></p>
      <div class="sim-player">
        <button class="primary sim-play" data-sim="play" aria-keyshortcuts="Space">Play</button>
        <button class="ghost" data-sim="reset">Reset</button>
        <label class="sim-speed">Speed <select data-sim="speed">${SPEEDS.map((s) => `<option value="${s}" ${s === cur.speed ? "selected" : ""}>${s}×</option>`).join("")}</select></label>
        <input type="range" class="sim-scrub" data-sim="scrub" min="0" max="1000" value="0" aria-label="Time">
        <output class="sim-time"></output>
      </div>
      <dl class="sim-readouts"></dl>
      <details class="sim-values"><summary>Change the values</summary><div class="sim-sliders">${Object.entries(params).map(([k, p]) => `
        <label><span>${esc(p.label || k)}</span><input type="range" data-param="${esc(k)}" min="${p.min}" max="${p.max}" step="${p.step || (p.max - p.min) / 100}" value="${cur.spec[k] ?? p.default}">
        <output>${fmtVal(cur.spec[k] ?? p.default)} ${esc(p.unit || "")}</output></label>`).join("")}</div></details>
      <section class="sim-chat" aria-label="Ask about this simulation">
        <ol class="sim-log"></ol>
        <form class="sim-ask"><input name="q" autocomplete="off" placeholder="Ask about it, or change it: “${cur.spec.engine === "circuits" ? "double R: what happens to τ?" : "make the barrier twice as wide"}”"><button class="ghost">Ask</button></form>
      </section>`;
    wire();
  }
  const fmtVal = (v) => (typeof v === "number" ? +v.toPrecision(4) : v);

  function build() {
    destroy();
    const host = $(".sim-stage", panel);
    host.replaceChildren();
    try {
      cur.inst = cur.engine.create(host, cur.spec, {colors: colors(), reducedMotion: reduced()});
    } catch (e) {
      host.innerHTML = `<p class="sim-err">The simulation stopped: ${esc(e.message)}</p>`;
      return;
    }
    tick(true);
  }

  function tick(force) {
    const inst = cur?.inst;
    if (!inst) return;
    const play = $(".sim-play", panel);
    if (play) play.textContent = cur.playing ? "Pause" : (!(inst.loops || inst.periodic) && inst.duration !== Infinity && inst.time >= inst.duration ? "Replay" : "Play");
    const scrub = $(".sim-scrub", panel);
    if (scrub) {
      scrub.hidden = !(inst.duration > 0 && inst.duration !== Infinity);
      if (!scrub.hidden && document.activeElement !== scrub) scrub.value = String(Math.round(1000 * Math.min(1, inst.time / inst.duration)));
    }
    $(".sim-time", panel).textContent = `${fmtVal(+inst.time.toFixed(inst.time < 10 ? 2 : 1))} ${inst.timeUnit || ""}`;
    if (force || (performance.now() - (cur.readAt || 0)) > 150) {   // text doesn't need 60 fps
      cur.readAt = performance.now();
      $(".sim-readouts", panel).innerHTML = (inst.readouts?.() || []).map((r) => `<div><dt>${esc(r.label)}</dt><dd>${esc(r.value)}</dd></div>`).join("");
      const cap = inst.caption?.() || "";
      const capEl = $(".sim-caption", panel);
      if (capEl.dataset.src !== cap) { capEl.dataset.src = cap; capEl.textContent = cap; }
    }
  }

  function frame(now) {
    if (!cur?.playing || !cur.inst) return;
    const dt = Math.min(0.1, (now - (cur.last || now)) / 1000);
    cur.last = now;
    try { cur.inst.advance(dt, cur.speed); } catch (e) { pause(); showError(`The simulation stopped: ${e.message}`); return; }
    if (!(cur.inst.loops || cur.inst.periodic) && cur.inst.duration !== Infinity && cur.inst.time >= cur.inst.duration) { pause(); }  // looping scenes (phasors) run on
    tick();
    cur.raf = requestAnimationFrame(frame);
  }
  function play() {
    if (!cur?.inst || cur.playing) return;
    if (!(cur.inst.loops || cur.inst.periodic) && cur.inst.duration !== Infinity && cur.inst.time >= cur.inst.duration) cur.inst.reset();
    cur.playing = true; cur.last = performance.now();
    cur.raf = requestAnimationFrame(frame);
    tick(true);
  }
  function pause() {
    if (!cur) return;
    cur.playing = false;
    cancelAnimationFrame(cur.raf);
    if (cur.inst) tick(true);
  }

  // ------------------------------------------------------------ controls
  function wire() {
    panel.querySelectorAll("[data-sim]").forEach((el) => {
      const act = el.dataset.sim;
      if (el.tagName === "SELECT") el.addEventListener("change", () => { cur.speed = +el.value; writeLocal("sim-speed", cur.speed); });
      else if (el.type === "range") el.addEventListener("input", () => { pause(); cur.inst?.seek(cur.inst.duration * (+el.value / 1000)); tick(true); });
      else el.addEventListener("click", () => {
        if (act === "play") cur.playing ? pause() : play();
        if (act === "reset") { pause(); cur.inst?.reset(); tick(true); }
        if (act === "close") { setOpen(false); toggle?.focus(); }
        if (act === "sheet") showSheet();
        if (act === "pick") pick();
      });
    });
    panel.querySelectorAll("[data-param]").forEach((el) => {
      el.addEventListener("input", () => {
        const k = el.dataset.param, p = cur.engine.scenes[cur.spec.scene].params[k];
        el.nextElementSibling.textContent = `${fmtVal(+el.value)} ${p.unit || ""}`;
      });
      el.addEventListener("change", () => setValues({[el.dataset.param]: +el.value}));
    });
    $(".sim-ask", panel).addEventListener("submit", (e) => { e.preventDefault(); ask(e.target.q.value.trim()); e.target.q.value = ""; });
    panel.addEventListener("keydown", (e) => {
      if (e.key === " " && !e.target.closest("input, select, textarea, button")) { e.preventDefault(); cur.playing ? pause() : play(); }
    });
  }

  function setValues(changes) {
    const next = {...cur.spec, ...changes};
    let parsed;
    try { parsed = parseSpec(next); } catch (e) { showError(e.message); return false; }
    if (parsed.errors.length) { showError(`Out of range: ${parsed.errors.join("; ")}`); paint(); build(); return false; }
    const was = cur.playing;
    cur.spec = parsed.spec;
    paint(); build();
    if (was || !reduced()) play();
    return true;
  }

  function showSheet() {
    setOpen(false);
    const sheetBtn = $("#btn-sheet");
    if (sheetBtn && !sheetBtn.hidden) { if (sheetBtn.getAttribute("aria-expanded") !== "true") sheetBtn.click(); }
    else announce("There's no exam sheet for this course's next exam.");
  }

  // ------------------------------------------------------------ mini chat
  async function ask(q) {
    if (!q || !cur) return;
    const log = $(".sim-log", panel);
    const li = document.createElement("li");
    li.innerHTML = `<p class="sim-q">${esc(q)}</p><div class="sim-a md"><span class="sim-thinking">Thinking…</span></div>`;
    log.append(li); li.scrollIntoView({block: "nearest"});
    const scene = cur.engine.scenes[cur.spec.scene];
    try {
      const r = await api("/api/sim/chat", {session: state.current?.id || null, course: state.current?.course || state.course,
        title: cur.title, spec: cur.spec, question: q, history: cur.chat.slice(-4),
        readouts: cur.inst?.readouts?.() || [], caption: cur.inst?.caption?.() || "",
        schema: {engine: cur.spec.engine, scene: cur.spec.scene, scenes: Object.keys(cur.engine.scenes), params: scene.params}});
      renderMarkdown($(".sim-a", li), r.answer || "");
      cur.chat.push({q, a: r.answer});
      window.labEvent?.("sim.ask", {engine: cur.spec.engine, scene: cur.spec.scene});
      if (r.spec) {
        const keep = cur.chat;
        let parsed;
        try { parsed = parseSpec(r.spec); } catch (e) { li.insertAdjacentHTML("beforeend", `<p class="sim-err">Couldn't apply that change: ${esc(e.message)}</p>`); return; }
        if (parsed.errors.length) { li.insertAdjacentHTML("beforeend", `<p class="sim-err">That change is out of range: ${esc(parsed.errors.join("; "))}</p>`); return; }
        const log0 = log.innerHTML;
        cur.spec = parsed.spec; cur.engine = parsed.engine;
        cur.title = `${parsed.engine.title}: ${sceneTitle(parsed.engine, parsed.spec)}`;
        paint(); build(); cur.chat = keep;
        $(".sim-log", panel).innerHTML = log0;
        if (!reduced()) play();
      }
    } catch (e) {
      $(".sim-a", li).innerHTML = `<p class="sim-err">${esc(e.message)}</p>`;
    }
  }

  function seen() {   // the main tutor hears what he opened (and later what he asked) on its next turn
    if (state.current?.id) api("/api/sim/seen", {session: state.current.id, title: cur.title, spec: cur.spec}).catch(() => {});
  }

  // ------------------------------------------------------------ picker
  function presetsFor(course) {
    const words = (state.plan?.lectures || []).flatMap((l) => l.concepts.map((c) => `${c.title} ${l.title}`.toLowerCase())).join(" ");
    const all = [];
    for (const [name, eng] of Object.entries(ENGINES())) {
      for (const p of eng.presets || []) {
        const hits = (p.keywords || []).filter((k) => words.includes(k.toLowerCase())).length;
        all.push({...p, engine: name, engTitle: eng.title, hits});
      }
    }
    return all.sort((a, b) => b.hits - a.hits || a.engTitle.localeCompare(b.engTitle));
  }
  function pick() {
    let d = $("#sim-pick");
    if (!d) { d = document.createElement("dialog"); d.id = "sim-pick"; d.className = "sim-pick"; document.body.append(d); }
    const list = presetsFor(state.course);
    const matched = list.filter((p) => p.hits), rest = list.filter((p) => !p.hits);
    const item = (p) => `<li><button data-preset="${esc(p.engine)}:${esc(p.id)}"><b>${esc(p.title)}</b><small>${esc(p.engTitle)}</small></button></li>`;
    d.innerHTML = `<header><h2>Simulation room</h2><button class="icon" aria-label="Close">×</button></header>
      ${matched.length ? `<h3>For this course</h3><ul>${matched.map(item).join("")}</ul>` : ""}
      ${rest.length ? `<h3>${matched.length ? "Others" : "All simulations"}</h3><ul>${rest.map(item).join("")}</ul>` : "<p>No simulation engines loaded.</p>"}`;
    $("header button", d).onclick = () => d.close();
    d.querySelectorAll("[data-preset]").forEach((b) => b.onclick = () => {
      const [eng, id] = b.dataset.preset.split(":");
      const p = (ENGINES()[eng].presets || []).find((x) => x.id === id);
      d.close();
      open({...p.spec, engine: eng}, {title: p.title});
    });
    d.showModal();
  }

  // ------------------------------------------------------------ hooks
  window.simCard = (div, code) => {
    let parsed, err = "";
    try { parsed = parseSpec(code); if (parsed.errors.length) err = parsed.errors.join("; "); } catch (e) { err = e.message; }
    const title = parsed ? `${parsed.engine.title}: ${sceneTitle(parsed.engine, parsed.spec)}` : "Simulation";
    div.innerHTML = `<div class="sim-card"><span class="sim-card-icon" aria-hidden="true">▶</span><div><b>${esc(title)}</b>
      <small>${err ? `Can't run: ${esc(err)}` : "Opens in the simulation room beside the chat"}</small></div>
      ${err ? "" : `<button class="ghost" type="button">Open</button>`}</div>`;
    $("button", div)?.addEventListener("click", () => open(code, {title}));
  };
  // after a tutor turn: the newest reply's first sim opens by itself, once
  window.simAfterTurn = () => {
    const msgs = state.current?.messages || [];
    const i = msgs.length - 1, m = msgs[i];
    if (!m || m.role !== "tutor") return;
    const hit = /```sim[^\n]*\n([\s\S]*?)```/.exec(m.text || "");
    const key = `${state.current.id}:${i}`;
    if (!hit || opened.has(key)) return;
    opened.add(key);
    open(hit[1].trim());
  };
  window.simCommands = () => {
    const out = [["Simulation room", "Watch a concept play out: quantum scenes, circuits after a switch, phasors", pick]];
    if (cur) out.unshift([panel.hidden ? "Show the simulation" : "Hide the simulation", cur.title, () => setOpen(panel.hidden)]);
    return out;
  };
  toggle?.addEventListener("click", () => setOpen(panel.hidden));
  window.simOpen = open;

  // drag the left edge to resize (shared with the sheet's width key, so both panels feel the same)
  panel.addEventListener("pointerdown", (e) => {
    if (!e.target.matches(".sim-resize")) return;
    e.preventDefault(); e.target.setPointerCapture(e.pointerId);
    const move = (ev) => { const w = Math.round(Math.min(Math.max(340, innerWidth - ev.clientX), Math.min(1000, innerWidth - 480))); panel.style.setProperty("--sim-w", w + "px"); writeLocal("sim-width", w); };
    const up = () => { e.target.removeEventListener("pointermove", move); e.target.removeEventListener("pointerup", up); };
    e.target.addEventListener("pointermove", move); e.target.addEventListener("pointerup", up);
  });
  const w = readLocal("sim-width", null);
  if (w) panel.style.setProperty("--sim-w", w + "px");
})();
