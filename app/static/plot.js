// Interactive plots for ```plot blocks (JSON). Expressions use math.js syntax.
//
// One plot (every key is optional except something to draw):
// {
//   "title": "Probability density", "x": [0, 1], "y": [0, 3.2],        // y optional: auto, grows to fit as sliders move
//   "xlabel": "x / L", "ylabel": "ρ(x)", "xticks": "pi",                // "pi" puts x ticks at multiples of π
//   "params":   {"L": 1},                                               // fixed constants (numbers or expressions)
//   "sliders":  [{"name": "k", "min": 1, "max": 8, "value": 2, "step": 0.1, "label": "wave number k", "play": false}],
//   "readouts": [{"label": "λ = 2π/k", "f": "2*pi/k", "unit": "m"}],    // live values beside the sliders
//   "fns":      [{"f": "3*x^2/L^3", "label": "ρ(x)", "dash": false, "color": 0, "domain": [0, 1]}],
//   "parametric": [{"x": "cos(t)", "y": "sin(t)", "t": [0, "2*pi"], "label": "phasor"}],
//   "shade":    [{"f": "3*x^2/L^3", "f2": "0", "from": 0.5, "to": 1, "label": "P = 7/8"}],
//   "vlines":   [{"x": 0.5, "label": "L/2"}],   "hlines": [{"y": 1, "label": "uniform"}],
//   "points":   [{"x": 0.75, "y": 0, "label": "⟨x⟩"}],
//   "arrows":   [{"from": [-1, 0.6], "to": [1, 0.6], "label": "Δx"}],
//   "texts":    [{"x": 0, "y": 1.1, "text": "envelope"}],
//   "data":     [{"xy": [[0, 0], [1, 1]], "label": "measured", "mode": "points" | "line" | "stem"}],
//   "equal": false                                                      // same scale on both axes (circles stay round)
// }
// Several panels: {"title", "params", "sliders", "readouts", "x", "layout": "column" | "row", "panels": [{…plot keys…}]}.
// Panels without their own "x" share the top-level x range and pan/zoom together. A panel may name its variable with
// "var" (default x). Labels may hold {expr} templates ("k = {k}", "λ = {2*pi/k}") that update as sliders move.
//
// Interaction: hover (or focus + arrow keys) for a readout of every curve at that x; drag to pan; pinch or
// Ctrl/⌘ + scroll to zoom; double-click or Reset to go back; legend buttons hide/show curves; Values opens a table.
(function () {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";
  const SLOTS = 8;
  const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const SUP = {"-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹"};
  const compiled = new Map();

  function compile(src) {
    const key = String(src);
    if (!compiled.has(key)) {
      if (compiled.size > 2000) compiled.clear();
      compiled.set(key, math.compile(key));
    }
    return compiled.get(key);
  }

  function evalAt(c, scope) {
    try {
      let y = c.evaluate(scope);
      if (y && typeof y === "object") {
        if ("re" in y) y = y.re;                      // complex: the real part (write abs(…) for a magnitude)
        else if (typeof y.toNumber === "function") y = y.toNumber();
      }
      y = Number(y);
      return Number.isFinite(y) ? y : NaN;
    } catch (e) { return NaN; }
  }

  function fmt(v, sig = 4) {
    if (!Number.isFinite(v)) return "—";
    if (Math.abs(v) < 1e-12) return "0";
    const a = Math.abs(v);
    if (a >= 1e5 || a < 1e-3) {
      const [m, e] = v.toExponential(Math.max(0, sig - 2)).split("e");
      return `${String(+m).replace("-", "−")}×10${String(+e).replace(/[-0-9]/g, c => SUP[c])}`;
    }
    return String(+v.toPrecision(sig)).replace("-", "−");
  }

  function svgEl(tag, attrs, text) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs || {}) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }

  function htmlEl(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function niceStep(span, n) {
    const raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    return [1, 2, 2.5, 5, 10].map(s => s * mag).find(s => span / s <= n) || 10 * mag;
  }

  function ticks(a, b, n, pi) {
    const span = b - a;
    if (!(span > 0)) return [{v: a, label: fmt(a)}];
    const out = [];
    if (pi) {
      const step = [0.125, 0.25, 0.5, 1, 2, 5, 10, 20, 50, 100].find(s => span / Math.PI / s <= n) || 200;
      for (let k = Math.ceil(a / Math.PI / step - 1e-9); k * step * Math.PI <= b + 1e-9 && out.length < 60; k++)
        out.push({v: k * step * Math.PI, label: piLabel(k * step)});
      return out;
    }
    const step = niceStep(span, n);
    for (let v = Math.ceil(a / step - 1e-9) * step; v <= b + step * 1e-9 && out.length < 60; v += step) {
      const t = +v.toPrecision(12);
      out.push({v: t, label: fmt(t, 6)});
    }
    return out;
  }

  function piLabel(m) {
    if (Math.abs(m) < 1e-9) return "0";
    for (const d of [1, 2, 4, 8]) {
      const n = Math.round(m * d);
      if (Math.abs(n / d - m) < 1e-9) {
        const an = Math.abs(n);
        return (n < 0 ? "−" : "") + (an === 1 ? "" : an) + "π" + (d === 1 ? "" : "/" + d);
      }
    }
    return fmt(m) + "π";
  }

  // ---------------------------------------------------------------- build
  function build(spec) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new Error("a plot block must hold one JSON object");
    const vars = {pi: Math.PI, e: Math.E};
    const num = (v, fallback = NaN) => {
      if (typeof v === "number") return v;
      if (v == null || v === "") return fallback;
      const r = evalAt(compile(v), vars);
      return Number.isFinite(r) ? r : fallback;
    };
    for (const [k, v] of Object.entries(spec.params || {})) if (NAME.test(k)) vars[k] = num(v, 0);

    const sliders = (Array.isArray(spec.sliders) ? spec.sliders : []).filter(s => s && NAME.test(s.name)).slice(0, 6).map(s => {
      let min = num(s.min, 0), max = num(s.max, 1);
      if (!(max > min)) max = min + 1;
      const step = num(s.step, 0) > 0 ? num(s.step) : niceStep(max - min, 100);
      const value = Math.min(max, Math.max(min, num(s.value, min)));
      vars[s.name] = value;
      const decimals = Math.min(6, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
      return {name: s.name, label: s.label || s.name, min, max, step, value, start: value, play: !!s.play, decimals,
              duration: Math.max(1, num(s.duration, 6))};
    });
    const readouts = (Array.isArray(spec.readouts) ? spec.readouts : []).filter(r => r && r.f != null).slice(0, 8)
      .map(r => ({label: r.label || String(r.f), c: compile(r.f), unit: r.unit || ""}));
    const label = text => text == null ? "" : String(text).replace(/\{([^{}]+)\}/g, (m, expr) => {
      try { const v = evalAt(compile(expr), vars); return Number.isFinite(v) ? fmt(v) : m; } catch (e) { return m; }
    });

    const root = htmlEl("div", "iplot");
    const multi = Array.isArray(spec.panels) && spec.panels.length > 0;
    const pspecs = multi ? spec.panels.filter(p => p && typeof p === "object").slice(0, 6) : [spec];
    if (!pspecs.length) throw new Error("panels is empty");
    const layout = multi && spec.layout === "row" && pspecs.length > 1 ? "row" : "column";
    const view = r => {
      const a = num((r || [])[0], 0), b = num((r || [])[1], 1);
      const [x0, x1] = b > a ? [a, b] : [0, 1];
      return {x0, x1, home: [x0, x1]};
    };
    const sharedX = view(spec.x);

    // Series colours: explicit "color" slots first, then the free slots in order (never two auto curves alike).
    const explicit = new Set();
    pspecs.forEach(p => ["fns", "parametric", "data"].forEach(k => (Array.isArray(p[k]) ? p[k] : []).forEach(s => {
      if (s && Number.isInteger(s.color)) explicit.add(((s.color % SLOTS) + SLOTS) % SLOTS);
    })));
    let nextSlot = 0;
    const slotFor = s => {
      if (s && Number.isInteger(s.color)) return ((s.color % SLOTS) + SLOTS) % SLOTS;
      let guard = 0;
      while (explicit.has(nextSlot % SLOTS) && guard++ < SLOTS) nextSlot++;
      return nextSlot++ % SLOTS;
    };

    const series = [];
    const arr = v => Array.isArray(v) ? v : [];
    const panels = pspecs.map((p, index) => {
      const own = multi && p.x;
      const P = {index, title: multi ? (p.title || "") : "", var: NAME.test(p.var || "") ? p.var : (NAME.test(spec.var || "") ? spec.var : "x"),
                 xlabel: p.xlabel ?? (own ? "" : spec.xlabel) ?? "", ylabel: p.ylabel ?? (multi ? "" : spec.ylabel) ?? "",
                 piTicks: (p.xticks ?? spec.xticks) === "pi", equal: !!(p.equal ?? spec.equal),
                 xv: own ? view(p.x) : sharedX, series: [], warned: false};
      const fixedY = Array.isArray(p.y) ? [num(p.y[0]), num(p.y[1])] : null;
      P.yv = {y0: 0, y1: 1, fixed: fixedY && fixedY[1] > fixedY[0] ? fixedY : null, manual: false};
      arr(p.fns).forEach(f => {
        if (!f || f.f == null) return;
        P.series.push({kind: "fn", src: String(f.f), c: compile(f.f), label: f.label || "", dash: !!f.dash, slot: slotFor(f),
                       domain: Array.isArray(f.domain) ? f.domain : null, panel: P, visible: true});
      });
      arr(p.parametric).forEach(f => {
        if (!f || f.x == null || f.y == null) return;
        P.series.push({kind: "param", cx: compile(f.x), cy: compile(f.y), t: Array.isArray(f.t) ? f.t : [0, 1], label: f.label || "",
                       dash: !!f.dash, slot: slotFor(f), panel: P, visible: true});
      });
      arr(p.data).forEach(d => {
        if (!d || !Array.isArray(d.xy)) return;
        const xy = d.xy.map(q => [Number(q[0]), Number(q[1])]).filter(q => Number.isFinite(q[0]) && Number.isFinite(q[1]));
        P.series.push({kind: "data", xy, mode: ["line", "stem", "both"].includes(d.mode) ? d.mode : "points", label: d.label || "",
                       dash: !!d.dash, slot: slotFor(d), panel: P, visible: true});
      });
      P.shade = arr(p.shade).filter(s => s && (s.f != null || P.series.some(x => x.kind === "fn"))).map((s, i) => {
        const fn = P.series.find(x => x.kind === "fn" && x.src === String(s.f)) || (s.f == null && P.series.find(x => x.kind === "fn"));
        return {c: s.f != null ? compile(s.f) : fn.c, c2: s.f2 != null ? compile(s.f2) : null, from: s.from, to: s.to, label: s.label,
                slot: Number.isInteger(s.color) ? s.color % SLOTS : fn ? fn.slot : i % SLOTS, fn};
      });
      P.vlines = arr(p.vlines).filter(v => v && v.x != null);
      P.hlines = arr(p.hlines).filter(v => v && v.y != null);
      P.points = arr(p.points).filter(v => v && v.x != null && v.y != null);
      P.arrows = arr(p.arrows).filter(v => v && Array.isArray(v.from) && Array.isArray(v.to));
      P.texts = arr(p.texts).filter(v => v && v.x != null && v.y != null && v.text != null);
      series.push(...P.series);
      const W = layout === "row" ? 420 : 640;
      const aspect = num(p.aspect, NaN) > 0.2 && num(p.aspect) < 1.5 ? num(p.aspect) : layout === "row" ? 0.72 : multi ? 0.42 : 0.5625;
      P.W = W; P.H = Math.round(W * aspect);
      P.m = {l: 58, r: 16, t: P.title ? 30 : 14, b: P.xlabel ? 46 : 30};
      return P;
    });
    if (!series.length && !panels.some(P => P.points.length || P.vlines.length || P.hlines.length))
      throw new Error("nothing to draw: add fns, data or parametric");

    // ------------------------------------------------------------ DOM skeleton
    const title = spec.title ? htmlEl("div", "iplot-title", "") : null;
    const head = htmlEl("div", "iplot-head");
    if (title) head.append(title);
    const tools = htmlEl("div", "iplot-tools");
    const btn = (text, aria, cls = "") => { const b = htmlEl("button", "iplot-btn " + cls, text); b.type = "button"; if (aria) b.setAttribute("aria-label", aria); return b; };
    const bOut = btn("−", "Zoom out", "sq"), bIn = btn("+", "Zoom in", "sq"), bReset = btn("Reset", "Reset view"), bFull = btn("Full screen");
    tools.append(bOut, bIn, bReset, bFull);
    head.append(tools);
    root.append(head);

    const labeled = series.filter(s => s.label);
    let legend = null;
    if (labeled.length >= 2) {
      legend = htmlEl("div", "iplot-legend");
      legend.setAttribute("role", "group");
      legend.setAttribute("aria-label", "Curves: click to hide or show");
      labeled.forEach(s => {
        const b = htmlEl("button", "iplot-key");
        b.type = "button";
        b.setAttribute("aria-pressed", "true");
        const sw = htmlEl("span", `iplot-swatch k${s.slot}` + (s.dash ? " dash" : "") + (s.kind === "data" && s.mode === "points" ? " dot" : ""));
        const t = htmlEl("span", "", "");
        b.append(sw, t);
        s.keyText = t;
        s.keyButton = b;
        b.addEventListener("click", () => {
          s.visible = !s.visible;
          b.setAttribute("aria-pressed", String(s.visible));
          if (!s.panel.yv.manual && !s.panel.yv.fixed) fitY(s.panel, false);
          redraw();
        });
        legend.append(b);
      });
      root.append(legend);
    }

    const body = htmlEl("div", "iplot-panels" + (layout === "row" ? " row" : ""));
    root.append(body);
    const tip = htmlEl("div", "iplot-tip");
    tip.hidden = true;
    root.append(tip);

    let controls = null;
    if (sliders.length || readouts.length) {
      controls = htmlEl("div", "iplot-controls");
      sliders.forEach((s, i) => {
        const row = htmlEl("div", "iplot-slider");
        const id = "ips" + Math.random().toString(36).slice(2, 9) + i;
        const lab = htmlEl("label", "", "");
        lab.htmlFor = id;
        s.labelEl = lab;
        const range = htmlEl("input");
        Object.assign(range, {type: "range", id, min: s.min, max: s.max, step: s.step, value: s.value});
        const box = htmlEl("input", "iplot-num");
        Object.assign(box, {type: "number", min: s.min, max: s.max, step: s.step, value: +s.value.toFixed(s.decimals)});
        box.setAttribute("aria-label", `${s.label} value`);
        s.range = range; s.box = box;
        range.addEventListener("input", () => setSlider(s, +range.value, "range"));
        box.addEventListener("change", () => { const v = +box.value; if (Number.isFinite(v)) setSlider(s, v, "box"); });
        row.append(lab, range, box);
        if (s.play) {
          const play = btn("Play", `Animate ${s.label}`, "play");
          play.setAttribute("aria-pressed", "false");
          play.addEventListener("click", () => togglePlay(s, play));
          s.playBtn = play;
          row.append(play);
        }
        controls.append(row);
      });
      if (readouts.length) {
        const dl = htmlEl("dl", "iplot-readouts");
        readouts.forEach(r => {
          const d = htmlEl("div");
          r.dt = htmlEl("dt", "", "");
          r.dd = htmlEl("dd", "", "");
          d.append(r.dt, r.dd);
          dl.append(d);
        });
        controls.append(dl);
      }
      root.append(controls);
    }

    const foot = htmlEl("div", "iplot-foot");
    const coarse = window.matchMedia && matchMedia("(pointer: coarse)").matches;
    const hint = htmlEl("span", "iplot-hint", coarse ? "Tap for values · + and − zoom" :
      "Hover for values · drag to pan · pinch or Ctrl+scroll to zoom · double-click resets");
    hint.id = "iph" + Math.random().toString(36).slice(2, 9);
    const table = htmlEl("details", "iplot-table");
    const sum = htmlEl("summary", "", "Values");
    table.append(sum);
    const tableBody = htmlEl("div", "iplot-table-body");
    table.append(tableBody);
    foot.append(hint, table);
    root.append(foot);
    const warn = htmlEl("p", "iplot-warn");
    warn.hidden = true;
    root.append(warn);

    panels.forEach(P => {
      const svg = svgEl("svg", {viewBox: `0 0 ${P.W} ${P.H}`, class: "ip-svg", role: "img", tabindex: "0",
                                "aria-roledescription": "interactive plot", "aria-describedby": hint.id});
      P.svg = svg;
      body.append(svg);
      wire(P);
    });

    // ------------------------------------------------------------ geometry
    const geo = P => {
      const {x0, x1} = P.xv, {y0, y1} = P.yv, m = P.m;
      const pw = P.W - m.l - m.r, ph = P.H - m.t - m.b;
      return {x0, x1, y0, y1, m, pw, ph,
              sx: x => m.l + (x - x0) / (x1 - x0) * pw,
              sy: y => m.t + ph - (y - y0) / (y1 - y0) * ph,
              ix: px => x0 + (px - m.l) / pw * (x1 - x0),
              iy: py => y0 + (m.t + ph - py) / ph * (y1 - y0)};
    };

    function withVar(name, value, fn) {
      const had = Object.prototype.hasOwnProperty.call(vars, name), old = vars[name];
      vars[name] = value;
      try { return fn(); } finally { if (had) vars[name] = old; else delete vars[name]; }
    }

    function sampleFn(s, a, b, n) {
      let lo = a, hi = b;
      if (s.domain) { lo = Math.max(a, num(s.domain[0], a)); hi = Math.min(b, num(s.domain[1], b)); }
      if (!(hi > lo)) return [];
      const out = new Array(n + 1);
      const v = s.panel.var, had = Object.prototype.hasOwnProperty.call(vars, v), old = vars[v];
      for (let k = 0; k <= n; k++) { const x = lo + (hi - lo) * k / n; vars[v] = x; out[k] = [x, evalAt(s.c, vars)]; }
      if (had) vars[v] = old; else delete vars[v];
      return out;
    }

    function sampleParam(s, n) {
      const a = num(s.t[0], 0), b = num(s.t[1], 1), out = [];
      const had = Object.prototype.hasOwnProperty.call(vars, "t"), old = vars.t;
      for (let k = 0; k <= n; k++) { vars.t = a + (b - a) * k / n; out.push([evalAt(s.cx, vars), evalAt(s.cy, vars), vars.t]); }
      if (had) vars.t = old; else delete vars.t;
      return out;
    }

    const fnAt = (s, x) => {
      if (s.domain && (x < num(s.domain[0], -Infinity) || x > num(s.domain[1], Infinity))) return NaN;
      return withVar(s.panel.var, x, () => evalAt(s.c, vars));
    };

    function autoY(P) {
      const ys = [], hard = [];
      const {x0, x1} = P.xv;
      for (const s of P.series) {
        if (!s.visible) continue;
        if (s.kind === "fn") sampleFn(s, x0, x1, 200).forEach(q => Number.isFinite(q[1]) && ys.push(q[1]));
        else if (s.kind === "param") sampleParam(s, 200).forEach(q => Number.isFinite(q[1]) && hard.push(q[1]));
        else s.xy.forEach(q => hard.push(q[1]));
      }
      P.points.forEach(q => hard.push(num(q.y)));
      P.hlines.forEach(q => hard.push(num(q.y)));
      P.arrows.forEach(q => hard.push(num(q.from[1]), num(q.to[1])));
      P.shade.forEach(sh => { if (sh.c2) withVar(P.var, (num(sh.from, x0) + num(sh.to, x1)) / 2, () => hard.push(evalAt(sh.c2, vars))); });
      let fy = ys.filter(Number.isFinite).sort((a, b) => a - b);
      if (fy.length > 40) {   // a pole (1/x, tan) shouldn't flatten everything else: trim the extreme 1%
        const lo = fy[Math.floor(fy.length * 0.01)], hi = fy[Math.ceil(fy.length * 0.99) - 1];
        if (fy[fy.length - 1] - hi > 3 * (hi - lo) || lo - fy[0] > 3 * (hi - lo)) fy = fy.filter(y => y >= lo && y <= hi);
      }
      const all = fy.concat(hard.filter(Number.isFinite));
      if (!all.length) return {y0: 0, y1: 1};
      let lo = Math.min(...all), hi = Math.max(...all);
      if (lo > 0 && lo <= hi * 0.5) lo = 0;
      if (hi < 0 && hi >= lo * 0.5) hi = 0;
      if (hi - lo < 1e-12) { const d = Math.abs(hi) * 0.1 || 1; lo -= d; hi += d; }
      const pad = (hi - lo) * 0.08;
      return {y0: lo === 0 ? 0 : lo - pad, y1: hi === 0 ? 0 + pad * 0.5 : hi + pad};
    }

    function fitY(P, sticky) {
      if (P.yv.fixed && !P.yv.manual) { [P.yv.y0, P.yv.y1] = P.yv.fixed; return; }
      const a = autoY(P);
      if (sticky) { P.yv.y0 = Math.min(P.yv.y0, a.y0); P.yv.y1 = Math.max(P.yv.y1, a.y1); }
      else { P.yv.y0 = a.y0; P.yv.y1 = a.y1; }
    }

    function equalize(P) {
      if (!P.equal) return;
      const g = geo(P);
      const ux = (g.x1 - g.x0) / g.pw, uy = (g.y1 - g.y0) / g.ph;
      if (ux > uy) { const c = (g.y0 + g.y1) / 2, h = ux * g.ph / 2; P.yv.y0 = c - h; P.yv.y1 = c + h; }
      else { const c = (g.x0 + g.x1) / 2, h = uy * g.pw / 2; P.xv.x0 = c - h; P.xv.x1 = c + h; }
    }

    // ------------------------------------------------------------ drawing
    function pathOf(pts, g) {
      const span = g.y1 - g.y0;
      let d = "", pen = false, prev = null;
      for (const q of pts) {
        const [x, y] = q;
        if (!Number.isFinite(y) || !Number.isFinite(x)) { pen = false; prev = null; continue; }
        if (prev !== null && Math.abs(y - prev) > 2 * span && ((y > g.y1 && prev < g.y0) || (y < g.y0 && prev > g.y1))) pen = false;
        const yc = Math.max(g.y0 - span, Math.min(g.y1 + span, y));
        d += (pen ? "L" : "M") + g.sx(x).toFixed(1) + "," + g.sy(yc).toFixed(1);
        pen = true;
        prev = y;
      }
      return d;
    }

    function arrowHead(x, y, ang) {
      const a = 0.45, L = 8;
      return `M${x},${y}L${x - L * Math.cos(ang - a)},${y - L * Math.sin(ang - a)}M${x},${y}L${x - L * Math.cos(ang + a)},${y - L * Math.sin(ang + a)}`;
    }

    function draw(P) {
      const g = geo(P), svg = P.svg, m = g.m;
      svg.replaceChildren();
      const cid = "ipc" + Math.random().toString(36).slice(2, 9);
      const defs = svgEl("defs");
      const cp = svgEl("clipPath", {id: cid});
      cp.append(svgEl("rect", {x: m.l, y: m.t, width: g.pw, height: g.ph}));
      defs.append(cp);
      svg.append(defs);
      if (P.title) svg.append(svgEl("text", {x: m.l, y: 19, class: "ip-ptitle"}, label(P.title)));

      const grid = svgEl("g", {class: "ip-grid"}), tickG = svgEl("g", {class: "ip-tick"});
      ticks(g.x0, g.x1, P.W > 500 ? 8 : 5, P.piTicks).forEach(t => {
        const x = g.sx(t.v);
        if (x < m.l - 0.5 || x > m.l + g.pw + 0.5) return;
        grid.append(svgEl("line", {x1: x, x2: x, y1: m.t, y2: m.t + g.ph}));
        tickG.append(svgEl("text", {x, y: m.t + g.ph + 17, "text-anchor": "middle"}, t.label));
      });
      ticks(g.y0, g.y1, P.H > 260 ? 6 : 4, false).forEach(t => {
        const y = g.sy(t.v);
        if (y < m.t - 0.5 || y > m.t + g.ph + 0.5) return;
        grid.append(svgEl("line", {x1: m.l, x2: m.l + g.pw, y1: y, y2: y}));
        tickG.append(svgEl("text", {x: m.l - 7, y: y + 4, "text-anchor": "end"}, t.label));
      });
      svg.append(grid, tickG);

      const area = svgEl("g", {"clip-path": `url(#${cid})`});
      svg.append(area);
      const axis = svgEl("g", {class: "ip-axis"});
      const yZero = g.y0 <= 0 && g.y1 >= 0 ? g.sy(0) : m.t + g.ph, xZero = g.x0 <= 0 && g.x1 >= 0 ? g.sx(0) : m.l;
      axis.append(svgEl("line", {x1: m.l, x2: m.l + g.pw, y1: yZero, y2: yZero}), svgEl("line", {x1: xZero, x2: xZero, y1: m.t, y2: m.t + g.ph}));

      const labels = svgEl("g", {class: "ip-labels"});
      P.shade.forEach(sh => {
        if (sh.fn && !sh.fn.visible) return;
        const a = Math.max(g.x0, num(sh.from, g.x0)), b = Math.min(g.x1, num(sh.to, g.x1));
        if (!(b > a)) return;
        const top = [], bot = [];
        withVar(P.var, 0, () => {
          for (let k = 0; k <= 240; k++) {
            const x = a + (b - a) * k / 240;
            vars[P.var] = x;
            const y = evalAt(sh.c, vars), y2 = sh.c2 ? evalAt(sh.c2, vars) : 0;
            if (Number.isFinite(y) && Number.isFinite(y2)) { top.push([x, y]); bot.push([x, y2]); }
          }
        });
        if (top.length < 2) return;
        const clampY = y => Math.max(g.y0 - (g.y1 - g.y0), Math.min(g.y1 + (g.y1 - g.y0), y));
        const d = "M" + top.map(([x, y]) => `${g.sx(x).toFixed(1)},${g.sy(clampY(y)).toFixed(1)}`).join("L") +
                  "L" + bot.reverse().map(([x, y]) => `${g.sx(x).toFixed(1)},${g.sy(clampY(y)).toFixed(1)}`).join("L") + "Z";
        area.append(svgEl("path", {d, class: `ip-wash w${sh.slot}`}));
        if (sh.label) {
          const xm = (a + b) / 2, ym = withVar(P.var, xm, () => (evalAt(sh.c, vars) + (sh.c2 ? evalAt(sh.c2, vars) : 0)) / 2);
          labels.append(svgEl("text", {x: g.sx(xm), y: g.sy(Number.isFinite(ym) ? Math.max(g.y0, Math.min(g.y1, ym)) : (g.y0 + g.y1) / 2) + 4,
                                       class: "ip-label", "text-anchor": "middle"}, label(sh.label)));
        }
      });
      area.append(axis);

      const n = Math.max(300, Math.round(g.pw * 1.6));
      const ends = [];
      P.series.forEach(s => {
        if (!s.visible) return;
        if (s.kind === "fn") {
          const pts = sampleFn(s, g.x0, g.x1, n);
          if (!P.warned && pts.length && !pts.some(q => Number.isFinite(q[1]))) {
            P.warned = true;
            warn.hidden = false;
            warn.textContent = `Couldn't evaluate ${s.label || s.src} anywhere in view. Check the expression; use abs(…) for a complex value.`;
          }
          area.append(svgEl("path", {d: pathOf(pts, g), class: `ip-line k${s.slot}` + (s.dash ? " dash" : "")}));
          const last = [...pts].reverse().find(q => Number.isFinite(q[1]) && q[1] >= g.y0 && q[1] <= g.y1);
          if (last && s.label) ends.push({s, x: g.sx(last[0]), y: g.sy(last[1])});
        } else if (s.kind === "param") {
          area.append(svgEl("path", {d: pathOf(sampleParam(s, 600), g), class: `ip-line k${s.slot}` + (s.dash ? " dash" : "")}));
        } else {
          if (s.mode === "line" || s.mode === "both")
            area.append(svgEl("path", {d: pathOf(s.xy, g), class: `ip-line k${s.slot}` + (s.dash ? " dash" : "")}));
          s.xy.forEach(([x, y]) => {
            if (s.mode === "stem") area.append(svgEl("line", {x1: g.sx(x), x2: g.sx(x), y1: g.sy(0), y2: g.sy(y), class: `ip-stem k${s.slot}`}));
            if (s.mode !== "line") area.append(svgEl("circle", {cx: g.sx(x), cy: g.sy(y), r: 4, class: `ip-dot f${s.slot}`}));
          });
        }
      });

      P.vlines.forEach(v => {
        const xv = num(v.x);
        if (!Number.isFinite(xv) || xv < g.x0 || xv > g.x1) return;
        const x = g.sx(xv);
        area.append(svgEl("line", {x1: x, x2: x, y1: m.t, y2: m.t + g.ph, class: "ip-ref"}));
        if (v.label) labels.append(svgEl("text", {x: x + 4, y: m.t + 12, class: "ip-label"}, label(v.label)));
      });
      P.hlines.forEach(h => {
        const yv = num(h.y);
        if (!Number.isFinite(yv) || yv < g.y0 || yv > g.y1) return;
        const y = g.sy(yv);
        area.append(svgEl("line", {x1: m.l, x2: m.l + g.pw, y1: y, y2: y, class: "ip-ref"}));
        if (h.label) labels.append(svgEl("text", {x: m.l + g.pw - 4, y: y - 5, class: "ip-label", "text-anchor": "end"}, label(h.label)));
      });
      P.arrows.forEach(a => {
        const x1 = g.sx(num(a.from[0])), y1 = g.sy(num(a.from[1])), x2 = g.sx(num(a.to[0])), y2 = g.sy(num(a.to[1]));
        if (![x1, y1, x2, y2].every(Number.isFinite)) return;
        const ang = Math.atan2(y2 - y1, x2 - x1);
        let d = `M${x1},${y1}L${x2},${y2}` + arrowHead(x2, y2, ang);
        if (a.both !== false) d += arrowHead(x1, y1, ang + Math.PI);
        area.append(svgEl("path", {d, class: "ip-arrow"}));
        if (a.label) labels.append(svgEl("text", {x: (x1 + x2) / 2, y: (y1 + y2) / 2 - 7, class: "ip-label", "text-anchor": "middle"}, label(a.label)));
      });
      P.points.forEach(q => {
        const x = g.sx(num(q.x)), y = g.sy(num(q.y));
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        area.append(svgEl("circle", {cx: x, cy: y, r: 4.5, class: "ip-point"}));
        if (q.label) labels.append(svgEl("text", {x: x + 7, y: y - 7, class: "ip-label"}, label(q.label)));
      });
      P.texts.forEach(t => {
        const x = g.sx(num(t.x)), y = g.sy(num(t.y));
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        labels.append(svgEl("text", {x, y, class: "ip-label", "text-anchor": ["start", "middle", "end"].includes(t.anchor) ? t.anchor : "middle"}, label(t.text)));
      });

      // Direct labels at the right-hand end of up to four curves, skipped where they would collide.
      if (ends.length && ends.length <= 4 && P.series.filter(s => s.label).length >= 2) {
        const placed = [];
        ends.sort((a, b) => a.y - b.y).forEach(e => {
          const text = label(e.s.label);
          if (text.length > 22 || placed.some(y => Math.abs(y - e.y) < 15)) return;
          placed.push(e.y);
          labels.append(svgEl("text", {x: Math.min(e.x, m.l + g.pw) - 4, y: e.y - 8, class: "ip-label ip-end", "text-anchor": "end"}, text));
        });
      }
      svg.append(labels);

      if (P.xlabel) svg.append(svgEl("text", {x: m.l + g.pw / 2, y: P.H - 9, class: "ip-axlabel", "text-anchor": "middle"}, label(P.xlabel)));
      if (P.ylabel) {
        const cy = m.t + g.ph / 2;
        svg.append(svgEl("text", {x: 14, y: cy, class: "ip-axlabel", "text-anchor": "middle", transform: `rotate(-90 14 ${cy})`}, label(P.ylabel)));
      }
      P.overlay = svgEl("g", {class: "ip-overlay"});
      svg.append(P.overlay);
      const names = P.series.filter(s => s.visible).map(s => label(s.label) || s.src || "data");
      svg.setAttribute("aria-label", `${P.title ? label(P.title) + ": " : spec.title ? label(spec.title) + ": " : ""}${names.join(", ") || "plot"}` +
                       ` against ${label(P.xlabel) || P.var} from ${fmt(g.x0)} to ${fmt(g.x1)}. Arrow keys read values; plus and minus zoom; 0 resets.`);
    }

    // ------------------------------------------------------------ hover readout (one tooltip, every curve at that x)
    let hover = null;   // {P, x, client: {x, y} | null, keyboard}

    function updateHover() {
      panels.forEach(P => P.overlay && P.overlay.replaceChildren());
      if (!hover) { tip.hidden = true; return; }
      const linked = panels.filter(P => P.xv === hover.P.xv);
      const rows = [];
      linked.forEach(P => {
        const g = geo(P);
        if (hover.x < g.x0 || hover.x > g.x1) return;
        const px = g.sx(hover.x);
        P.overlay.append(svgEl("line", {x1: px, x2: px, y1: g.m.t, y2: g.m.t + g.ph, class: "ip-cross"}));
        const group = {title: linked.length > 1 ? label(P.title) : "", items: []};
        P.series.forEach(s => {
          if (!s.visible) return;
          if (s.kind === "fn") {
            const y = fnAt(s, hover.x);
            if (!Number.isFinite(y)) return;
            if (y >= g.y0 && y <= g.y1) P.overlay.append(svgEl("circle", {cx: px, cy: g.sy(y), r: 4.5, class: `ip-hdot f${s.slot}`}));
            group.items.push({s, value: fmt(y), name: label(s.label) || s.src});
          } else if (s.kind === "data" && s.xy.length) {
            let best = null;
            s.xy.forEach(q => { const d = Math.abs(q[0] - hover.x); if (!best || d < best.d) best = {q, d}; });
            if (best && Math.abs(g.sx(best.q[0]) - px) <= 16) {
              P.overlay.append(svgEl("circle", {cx: g.sx(best.q[0]), cy: g.sy(best.q[1]), r: 6, class: `ip-hdot f${s.slot}`}));
              group.items.push({s, value: fmt(best.q[1]), name: (label(s.label) || "data") + ` (at ${fmt(best.q[0])})`});
            }
          } else if (s.kind === "param" && hover.client && hover.P === P) {
            const pt = svgPoint(P, hover.client);
            let best = null;
            sampleParam(s, 400).forEach(q => {
              const d = Math.hypot(g.sx(q[0]) - pt.x, g.sy(q[1]) - pt.y);
              if (Number.isFinite(d) && (!best || d < best.d)) best = {q, d};
            });
            if (best && best.d <= 18) {
              P.overlay.append(svgEl("circle", {cx: g.sx(best.q[0]), cy: g.sy(best.q[1]), r: 4.5, class: `ip-hdot f${s.slot}`}));
              group.items.push({s, value: `(${fmt(best.q[0])}, ${fmt(best.q[1])})`, name: (label(s.label) || "curve") + ` at t = ${fmt(best.q[2])}`});
            }
          }
        });
        P.points.forEach(q => {
          const x = num(q.x), y = num(q.y);
          if (Math.abs(g.sx(x) - px) <= 10) group.items.push({s: null, value: `(${fmt(x)}, ${fmt(y)})`, name: label(q.label) || "point"});
        });
        if (group.items.length) rows.push(group);
      });
      tip.replaceChildren();
      const head = htmlEl("div", "iplot-tip-x");
      const span = hover.P.xv.x1 - hover.P.xv.x0, res = Math.pow(10, Math.floor(Math.log10(span / 400)));
      head.textContent = `${label(hover.P.xlabel) || hover.P.var} = ${fmt(Math.round(hover.x / res) * res)}`;
      tip.append(head);
      rows.forEach(gp => {
        if (gp.title) tip.append(htmlEl("div", "iplot-tip-panel", gp.title));
        gp.items.forEach(it => {
          const r = htmlEl("div", "iplot-tip-row");
          r.append(htmlEl("span", it.s ? `iplot-tip-key k${it.s.slot}` + (it.s.dash ? " dash" : "") : "iplot-tip-key pt"),
                   htmlEl("strong", "", it.value), htmlEl("span", "iplot-tip-name", it.name));
          tip.append(r);
        });
      });
      tip.hidden = false;
      placeTip();
    }

    function svgPoint(P, client) {
      const ctm = P.svg.getScreenCTM();
      if (!ctm) return {x: 0, y: 0};
      const p = new DOMPoint(client.x, client.y).matrixTransform(ctm.inverse());
      return {x: p.x, y: p.y};
    }

    function placeTip() {
      const r = root.getBoundingClientRect();
      let cx, cy;
      if (hover.client && !hover.keyboard) ({x: cx, y: cy} = hover.client);
      else {
        const g = geo(hover.P), ctm = hover.P.svg.getScreenCTM();
        if (!ctm) return;
        const p = new DOMPoint(g.sx(hover.x), g.m.t + 10).matrixTransform(ctm);
        cx = p.x; cy = p.y;
      }
      const w = tip.offsetWidth, h = tip.offsetHeight;
      let left = cx - r.left + 16, top = cy - r.top - h / 2;
      if (left + w > r.width - 4) left = cx - r.left - w - 16;
      tip.style.left = Math.max(4, left) + "px";
      tip.style.top = Math.max(4, Math.min(r.height - h - 4, top)) + "px";
    }

    // ------------------------------------------------------------ pan, zoom, keys
    function inPlot(P, pt) { const g = geo(P); return pt.x >= g.m.l && pt.x <= g.m.l + g.pw && pt.y >= g.m.t && pt.y <= g.m.t + g.ph; }

    function zoom(P, f, at) {
      const g = geo(P);
      const cx = at ? g.ix(at.x) : (g.x0 + g.x1) / 2, cy = at ? g.iy(at.y) : (g.y0 + g.y1) / 2;
      P.xv.x0 = cx - (cx - g.x0) * f; P.xv.x1 = cx + (g.x1 - cx) * f;
      const targets = at ? [P] : panels;
      targets.forEach(Q => {
        const q = geo(Q), c = Q === P ? cy : (q.y0 + q.y1) / 2;
        Q.yv.y0 = c - (c - q.y0) * f; Q.yv.y1 = c + (q.y1 - c) * f; Q.yv.manual = true;
      });
      if (!at) new Set(panels.map(Q => Q.xv)).forEach(v => { if (v !== P.xv) { const c = (v.x0 + v.x1) / 2; v.x0 = c - (c - v.x0) * f; v.x1 = c + (v.x1 - c) * f; } });
      redraw();
    }

    function reset() {
      new Set(panels.map(P => P.xv)).forEach(v => { [v.x0, v.x1] = v.home; });
      panels.forEach(P => { P.yv.manual = false; fitY(P, false); equalize(P); });
      redraw();
    }

    function wire(P) {
      const svg = P.svg;
      let drag = null;
      svg.addEventListener("pointerdown", e => {
        if (e.button !== 0) return;
        const pt = svgPoint(P, {x: e.clientX, y: e.clientY});
        if (!inPlot(P, pt)) return;
        if (e.pointerType === "touch") { hover = {P, x: geo(P).ix(pt.x), client: {x: e.clientX, y: e.clientY}}; updateHover(); return; }
        drag = {x: e.clientX, y: e.clientY, x0: P.xv.x0, x1: P.xv.x1, y0: P.yv.y0, y1: P.yv.y1, moved: false};
        svg.setPointerCapture(e.pointerId);
      });
      svg.addEventListener("pointermove", e => {
        const client = {x: e.clientX, y: e.clientY};
        if (drag) {
          const scale = svg.getBoundingClientRect().width / P.W || 1, g = geo(P);
          const dx = (e.clientX - drag.x) / scale, dy = (e.clientY - drag.y) / scale;
          if (!drag.moved && Math.hypot(dx, dy) < 3) return;
          drag.moved = true;
          svg.classList.add("dragging");
          const ux = (drag.x1 - drag.x0) / g.pw, uy = (drag.y1 - drag.y0) / g.ph;
          P.xv.x0 = drag.x0 - dx * ux; P.xv.x1 = drag.x1 - dx * ux;
          P.yv.y0 = drag.y0 + dy * uy; P.yv.y1 = drag.y1 + dy * uy; P.yv.manual = true;
          hover = null;
          redraw();
          return;
        }
        const pt = svgPoint(P, client);
        if (!inPlot(P, pt)) { if (hover && !hover.keyboard) { hover = null; updateHover(); } return; }
        hover = {P, x: geo(P).ix(pt.x), client};
        updateHover();
      });
      const end = e => { if (drag) { svg.classList.remove("dragging"); try { svg.releasePointerCapture(e.pointerId); } catch (_) { /* gone */ } drag = null; } };
      svg.addEventListener("pointerup", end);
      svg.addEventListener("pointercancel", end);
      svg.addEventListener("pointerleave", () => { if (!drag && hover && !hover.keyboard) { hover = null; updateHover(); } });
      svg.addEventListener("dblclick", e => { e.preventDefault(); reset(); });
      svg.addEventListener("wheel", e => {
        if (!(e.ctrlKey || e.metaKey)) return;    // plain scrolling still scrolls the chat
        e.preventDefault();
        const pt = svgPoint(P, {x: e.clientX, y: e.clientY});
        zoom(P, Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * 0.01))), inPlot(P, pt) ? pt : null);
      }, {passive: false});
      svg.addEventListener("focus", () => {
        tip.setAttribute("aria-live", "polite");
        if (!hover) { const g = geo(P); hover = {P, x: (g.x0 + g.x1) / 2, client: null, keyboard: true}; updateHover(); }
      });
      svg.addEventListener("blur", () => { tip.removeAttribute("aria-live"); if (hover && hover.keyboard) { hover = null; updateHover(); } });
      svg.addEventListener("keydown", e => {
        const g = geo(P), stepX = (g.x1 - g.x0) / (e.shiftKey ? 10 : 100);
        if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
          e.preventDefault();
          const x = (hover && hover.P === P ? hover.x : (g.x0 + g.x1) / 2) + (e.key === "ArrowRight" ? stepX : -stepX);
          hover = {P, x: Math.max(g.x0, Math.min(g.x1, x)), client: null, keyboard: true};
          updateHover();
        } else if (e.key === "+" || e.key === "=") { e.preventDefault(); zoom(P, 0.7, null); }
        else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoom(P, 1 / 0.7, null); }
        else if (e.key === "0") { e.preventDefault(); reset(); }
        else if (e.key === "Escape" && hover) { e.stopPropagation(); hover = null; updateHover(); }
      });
    }

    bIn.addEventListener("click", () => zoom(panels[0], 0.7, null));
    bOut.addEventListener("click", () => zoom(panels[0], 1 / 0.7, null));
    bReset.addEventListener("click", reset);
    bFull.addEventListener("click", () => {
      if (document.fullscreenElement === root) document.exitFullscreen?.();
      else root.requestFullscreen?.().catch(() => { /* not allowed here */ });
    });
    if (!root.requestFullscreen) bFull.hidden = true;
    root.addEventListener("fullscreenchange", () => { bFull.textContent = document.fullscreenElement === root ? "Exit full screen" : "Full screen"; });
    table.addEventListener("toggle", () => { if (table.open) renderTable(); });

    // ------------------------------------------------------------ sliders
    function setSlider(s, v, from) {
      v = Math.min(s.max, Math.max(s.min, v));
      s.value = v;
      vars[s.name] = v;
      if (from !== "range") s.range.value = v;
      if (from !== "box") s.box.value = +v.toFixed(s.decimals);
      panels.forEach(P => { if (!P.yv.manual) { fitY(P, true); equalize(P); } });
      redraw();
    }

    function togglePlay(s, button) {
      if (s.playing) { s.playing = false; return; }
      s.playing = true;
      button.textContent = "Pause";
      button.setAttribute("aria-pressed", "true");
      let last = null;
      const tick = t => {
        if (!s.playing || !root.isConnected) {
          s.playing = false;
          setSlider(s, s.min + Math.round((s.value - s.min) / s.step) * s.step, null);   // land on a step: box and readout agree
          button.textContent = "Play";
          button.setAttribute("aria-pressed", "false");
          return;
        }
        if (last !== null) {
          let v = s.value + (s.max - s.min) * (t - last) / 1000 / s.duration;
          if (v > s.max) v = s.min;
          setSlider(s, v, null);
        }
        last = t;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }

    // ------------------------------------------------------------ table view (every value reachable without hovering)
    function renderTable() {
      tableBody.replaceChildren();
      panels.forEach(P => {
        const fns = P.series.filter(s => s.visible && s.kind === "fn");
        const g = geo(P);
        if (fns.length) {
          let xs = ticks(g.x0, g.x1, 10, P.piTicks);
          if (xs.length < 5) xs = Array.from({length: 11}, (_, i) => ({v: g.x0 + (g.x1 - g.x0) * i / 10, label: fmt(g.x0 + (g.x1 - g.x0) * i / 10)}));
          const t = htmlEl("table");
          if (P.title || panels.length > 1) t.append(htmlEl("caption", "", label(P.title) || `Panel ${P.index + 1}`));
          const hr = htmlEl("tr");
          hr.append(htmlEl("th", "", label(P.xlabel) || P.var), ...fns.map(s => htmlEl("th", "", label(s.label) || s.src)));
          const thead = htmlEl("thead");
          thead.append(hr);
          const tb = htmlEl("tbody");
          xs.forEach(x => {
            const tr = htmlEl("tr");
            tr.append(htmlEl("th", "", x.label), ...fns.map(s => htmlEl("td", "", fmt(fnAt(s, x.v)))));
            tb.append(tr);
          });
          t.append(thead, tb);
          tableBody.append(t);
        }
        P.series.filter(s => s.visible && s.kind === "data").forEach(s => {
          const t = htmlEl("table");
          t.append(htmlEl("caption", "", label(s.label) || "Data"));
          const tb = htmlEl("tbody");
          s.xy.slice(0, 60).forEach(([x, y]) => { const tr = htmlEl("tr"); tr.append(htmlEl("td", "", fmt(x)), htmlEl("td", "", fmt(y))); tb.append(tr); });
          t.append(tb);
          tableBody.append(t);
        });
      });
      if (!tableBody.childNodes.length) tableBody.append(htmlEl("p", "", "No curves to tabulate."));
    }

    // ------------------------------------------------------------ redraw (batched to one per frame)
    let queued = false;
    function paint() {
      queued = false;
      if (title) title.textContent = label(spec.title);
      labeled.forEach(s => { if (s.keyText) s.keyText.textContent = label(s.label); });
      sliders.forEach(s => { s.labelEl.textContent = label(s.label); s.range.setAttribute("aria-valuetext", `${label(s.label)} ${fmt(s.value)}`); });
      readouts.forEach(r => { r.dt.textContent = label(r.label); r.dd.textContent = fmt(evalAt(r.c, vars)) + (r.unit ? " " + r.unit : ""); });
      panels.forEach(draw);
      if (hover) updateHover();
      if (table.open) renderTable();
    }
    function redraw() {
      if (queued) return;
      queued = true;
      requestAnimationFrame(paint);
    }

    panels.forEach(P => { fitY(P, false); equalize(P); });
    paint();
    return root;
  }

  window.Plot = {render: build, format: fmt};
  window.plotSVG = build;   // older name
})();
