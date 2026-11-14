// Renders a ```plot block (JSON) into an SVG element. Expressions use math.js syntax in x.
//
// {
//   "title": "Probability density", "x": [0, 1], "y": [0, 3.2],          // y optional (auto)
//   "xlabel": "x / L", "ylabel": "ρ(x)", "params": {"L": 1},
//   "fns":    [{"f": "3*x^2/L^3", "label": "ρ(x) = 3x²/L³"}],
//   "shade":  [{"f": "3*x^2/L^3", "from": 0.5, "to": 1, "label": "P = 7/8"}],
//   "vlines": [{"x": 0.5, "label": "L/2"}],   "hlines": [{"y": 1, "label": "uniform"}],
//   "points": [{"x": 0.75, "y": 0, "label": "⟨x⟩"}],
//   "data":   [{"xy": [[0,0],[1,1]], "label": "measured", "mode": "points"}]
// }
(function () {
  const NS = "http://www.w3.org/2000/svg";
  const W = 640, H = 360;

  function el(tag, attrs, text) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }

  function num(v, scope) {
    if (typeof v === "number") return v;
    return Number(math.evaluate(String(v), scope || {}));
  }

  function niceTicks(a, b, n) {
    const span = b - a;
    if (!(span > 0)) return [a];
    const raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map(s => s * mag).find(s => span / s <= n) || 10 * mag;
    const out = [];
    for (let v = Math.ceil(a / step) * step; v <= b + step * 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
  }

  function fmt(v) {
    if (Math.abs(v) >= 1e4 || (Math.abs(v) < 1e-3 && v !== 0)) return v.toExponential(1);
    return String(+v.toFixed(4));
  }

  function evalFn(compiled, scope, x) {
    try {
      let y = compiled.evaluate(Object.assign({}, scope, { x }));
      if (y && typeof y === "object" && "re" in y) y = y.re;
      y = Number(y);
      return isFinite(y) ? y : NaN;
    } catch (e) { return NaN; }
  }

  window.plotSVG = function (spec) {
    const scope = Object.assign({ pi: Math.PI, e: Math.E }, spec.params || {});
    const x0 = num((spec.x || [0, 1])[0], scope), x1 = num((spec.x || [0, 1])[1], scope);
    const N = 480;
    const fns = (spec.fns || []).map((f, i) => ({ ...f, c: math.compile(f.f), i }));
    const samples = fns.map(f => {
      const pts = [];
      for (let k = 0; k <= N; k++) { const x = x0 + (x1 - x0) * k / N; pts.push([x, evalFn(f.c, scope, x)]); }
      return pts;
    });

    let ys = [];
    samples.forEach(s => s.forEach(p => isFinite(p[1]) && ys.push(p[1])));
    (spec.data || []).forEach(d => d.xy.forEach(p => ys.push(+p[1])));
    (spec.points || []).forEach(p => ys.push(num(p.y, scope)));
    (spec.hlines || []).forEach(h => ys.push(num(h.y, scope)));
    let y0, y1;
    if (spec.y) { y0 = num(spec.y[0], scope); y1 = num(spec.y[1], scope); }
    else {
      ys = ys.filter(isFinite);
      y0 = Math.min(0, ...(ys.length ? ys : [0])); y1 = Math.max(...(ys.length ? ys : [1]));
      if (y1 === y0) y1 = y0 + 1;
      const pad = (y1 - y0) * 0.1; y1 += pad; if (y0 < 0) y0 -= pad;
    }

    const m = { l: 58, r: 18, t: spec.title ? 38 : 18, b: 48 };
    const sx = x => m.l + (x - x0) / (x1 - x0) * (W - m.l - m.r);
    const sy = y => H - m.b - (y - y0) / (y1 - y0) * (H - m.t - m.b);
    const clamp = y => Math.max(y0 - (y1 - y0), Math.min(y1 + (y1 - y0), y));

    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "plot", role: "img" });
    const cid = "clip" + Math.random().toString(36).slice(2, 8);
    const defs = el("defs");
    const cp = el("clipPath", { id: cid });
    cp.appendChild(el("rect", { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b }));
    defs.appendChild(cp); svg.appendChild(defs);

    if (spec.title) svg.appendChild(el("text", { x: m.l, y: 22, class: "p-title" }, spec.title));

    // grid + ticks
    const g = el("g", { class: "p-grid" });
    niceTicks(x0, x1, 7).forEach(t => {
      g.appendChild(el("line", { x1: sx(t), x2: sx(t), y1: m.t, y2: H - m.b }));
      svg.appendChild(el("text", { x: sx(t), y: H - m.b + 18, class: "p-tick", "text-anchor": "middle" }, fmt(t)));
    });
    niceTicks(y0, y1, 6).forEach(t => {
      g.appendChild(el("line", { x1: m.l, x2: W - m.r, y1: sy(t), y2: sy(t) }));
      svg.appendChild(el("text", { x: m.l - 8, y: sy(t) + 4, class: "p-tick", "text-anchor": "end" }, fmt(t)));
    });
    svg.appendChild(g);

    // axes (zero lines if visible, else frame)
    const ax = el("g", { class: "p-axis" });
    const yZero = (y0 <= 0 && y1 >= 0) ? sy(0) : H - m.b;
    const xZero = (x0 <= 0 && x1 >= 0) ? sx(0) : m.l;
    ax.appendChild(el("line", { x1: m.l, x2: W - m.r, y1: yZero, y2: yZero }));
    ax.appendChild(el("line", { x1: xZero, x2: xZero, y1: m.t, y2: H - m.b }));
    svg.appendChild(ax);

    const plotArea = el("g", { "clip-path": `url(#${cid})` });
    svg.appendChild(plotArea);

    // shaded regions
    (spec.shade || []).forEach((s, i) => {
      const c = math.compile(s.f || (fns[0] && fns[0].f) || "0");
      const a = num(s.from, scope), b = num(s.to, scope);
      let d = `M${sx(a)},${sy(0)}`;
      for (let k = 0; k <= 200; k++) {
        const x = a + (b - a) * k / 200, y = evalFn(c, scope, x);
        if (isFinite(y)) d += `L${sx(x)},${sy(clamp(y))}`;
      }
      d += `L${sx(b)},${sy(0)}Z`;
      plotArea.appendChild(el("path", { d, class: `p-shade s${(s.color ?? i) % 5}` }));
      if (s.label) {
        const xm = (a + b) / 2, ym = evalFn(c, scope, xm);
        svg.appendChild(el("text", { x: sx(xm), y: sy(isFinite(ym) ? ym / 2 : 0), class: "p-label", "text-anchor": "middle" }, s.label));
      }
    });

    // curves
    samples.forEach((pts, i) => {
      let d = "", pen = false;
      pts.forEach(([x, y]) => {
        if (!isFinite(y)) { pen = false; return; }
        d += (pen ? "L" : "M") + sx(x).toFixed(1) + "," + sy(clamp(y)).toFixed(1);
        pen = true;
      });
      plotArea.appendChild(el("path", { d, class: `p-line c${(fns[i].color ?? i) % 5}` + (fns[i].dash ? " dash" : "") }));
    });

    // data series
    (spec.data || []).forEach((dser, i) => {
      const k = (dser.color ?? (fns.length + i)) % 5;
      if (dser.mode === "line") {
        const d = dser.xy.map((p, j) => (j ? "L" : "M") + sx(+p[0]) + "," + sy(+p[1])).join("");
        plotArea.appendChild(el("path", { d, class: `p-line c${k}` }));
      } else {
        dser.xy.forEach(p => plotArea.appendChild(el("circle", { cx: sx(+p[0]), cy: sy(+p[1]), r: 3.5, class: `p-dot c${k}` })));
      }
    });

    // reference lines
    (spec.vlines || []).forEach(v => {
      const x = sx(num(v.x, scope));
      svg.appendChild(el("line", { x1: x, x2: x, y1: m.t, y2: H - m.b, class: "p-ref" }));
      if (v.label) svg.appendChild(el("text", { x: x + 4, y: m.t + 12, class: "p-label" }, v.label));
    });
    (spec.hlines || []).forEach(h => {
      const y = sy(num(h.y, scope));
      svg.appendChild(el("line", { x1: m.l, x2: W - m.r, y1: y, y2: y, class: "p-ref" }));
      if (h.label) svg.appendChild(el("text", { x: W - m.r - 4, y: y - 5, class: "p-label", "text-anchor": "end" }, h.label));
    });

    // marked points
    (spec.points || []).forEach(p => {
      const x = sx(num(p.x, scope)), y = sy(num(p.y, scope));
      svg.appendChild(el("circle", { cx: x, cy: y, r: 4.5, class: "p-point" }));
      if (p.label) svg.appendChild(el("text", { x: x + 7, y: y - 7, class: "p-label" }, p.label));
    });

    // axis labels
    if (spec.xlabel) svg.appendChild(el("text", { x: (m.l + W - m.r) / 2, y: H - 8, class: "p-axlabel", "text-anchor": "middle" }, spec.xlabel));
    if (spec.ylabel) svg.appendChild(el("text", { x: 14, y: (m.t + H - m.b) / 2, class: "p-axlabel", "text-anchor": "middle",
      transform: `rotate(-90 14 ${(m.t + H - m.b) / 2})` }, spec.ylabel));

    // legend
    const labeled = fns.filter(f => f.label).concat((spec.data || []).filter(d => d.label).map((d, i) => ({ label: d.label, i: fns.length + i, color: d.color })));
    if (labeled.length) {
      const lg = el("g", { class: "p-legend" });
      labeled.forEach((f, j) => {
        const y = m.t + 10 + j * 18, x = W - m.r - 10;
        const t = el("text", { x: x - 26, y: y + 4, "text-anchor": "end" }, f.label);
        lg.appendChild(el("line", { x1: x - 20, x2: x, y1: y, y2: y, class: `p-line c${(f.color ?? f.i) % 5}` }));
        lg.appendChild(t);
      });
      svg.appendChild(lg);
    }
    return svg;
  };
})();
