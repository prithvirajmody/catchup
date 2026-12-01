// Circuits engine for the simulation room (docs/simulation-room.md). CIRC 101: RC, RL and series RLC transients after a
// switch flips at t = 0, the three damping regimes side by side, and AC phasors for a series R + L or R + C load.
//
// Registers globalThis.SimEngines.circuits = {title, scenes, validate, create, presets, core}. Loads in the browser
// and in Node without touching the DOM; only create() makes a <canvas>. Every curve, dot and shade on screen comes
// from the closed-form solutions in `core` (pure functions, SI units); tests/sim_circuits.test.mjs checks them
// against an RK4 solution of the circuit ODEs. Params are in friendly units (kΩ, µF, mH, mF) and converted here.
//
// Notation follows his course: v_C, i_L, v = v_tr + v_ss, x″ + 2αx′ + ω₀²x = c, α = R/2L, ω₀ = 1/√(LC),
// ω_d = √(ω₀² − α²). Positive current i is clockwise in every loop (out of the source's + terminal, into the
// capacitor's + plate); dots are conventional current.
(function () {
  "use strict";
  const G = typeof globalThis !== "undefined" ? globalThis : self;

  // ------------------------------------------------------------------------------------------- numbers and units
  const MINUS = "−";
  const SUPS = {"-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹"};
  const PREFIX = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"]];
  const TWO_PI = 2 * Math.PI;
  const DEG = Math.PI / 180;

  function clamp(x, a, b) { return x < a ? a : x > b ? b : x; }
  function roundSig(x, n) { return x === 0 || !Number.isFinite(x) ? x : Number(x.toPrecision(n)); }
  function digitsFor(a, n) { return Math.max(0, n - 1 - Math.floor(Math.log10(a) + 1e-9)); }
  function trimZeros(s) { return s.indexOf(".") < 0 ? s : s.replace(/\.?0+$/, ""); }
  function sup(n) { return String(n).replace(/[-0-9]/g, (c) => SUPS[c]); }

  // Plain number, n significant figures, Unicode minus; ×10ⁿ outside 0.001–99 999. keepZeros keeps "6.30".
  function fmtNum(x, n, keepZeros) {
    n = n || 3;
    if (!Number.isFinite(x)) return "—";
    const r = roundSig(x, n);
    if (r === 0) return "0";
    const a = Math.abs(r);
    let s;
    if (a >= 1e5 || a < 1e-3) {
      let e = Math.floor(Math.log10(a) + 1e-9);
      let m = roundSig(a / Math.pow(10, e), n);
      if (m >= 10) { m /= 10; e += 1; }
      s = m.toFixed(n - 1);
      if (!keepZeros) s = trimZeros(s);
      s += "×10" + sup(e);
    } else {
      s = a.toFixed(digitsFor(a, n));
      if (!keepZeros) s = trimZeros(s);
    }
    return (r < 0 ? MINUS : "") + s;
  }

  function prefixFor(a) {
    for (const p of PREFIX) if (a >= p[0] * (1 - 1e-12)) return p;
    return PREFIX[PREFIX.length - 1];
  }

  // Engineering prefix: fmtEng(0.00184, "A") → "1.84 mA". o.trim drops trailing zeros (for fixed values such as τ);
  // |x| ≤ o.zero prints as 0 (float dust at the end of a transient).
  function fmtEng(x, unit, o) {
    o = o || {};
    const n = o.sig || 3;
    unit = unit || "";
    if (!Number.isFinite(x)) return "—";
    const r = roundSig(x, n);
    if (r === 0 || Math.abs(x) <= (o.zero || 0)) return "0 " + unit;
    const a = Math.abs(r);
    const p = prefixFor(a);
    const m = a / p[0];
    let s = m.toFixed(digitsFor(m, n));
    if (o.trim) s = trimZeros(s);
    return (r < 0 ? MINUS : "") + s + " " + p[1] + unit;
  }

  function fmtDeg(rad) { return fmtNum(rad / DEG, 3, false) + "°"; }

  // Choose the plot / caption time unit so that the numbers on the time axis stay readable.
  function pickTimeUnit(T) {
    if (T >= 0.2) return ["s", 1];
    if (T >= 2e-4) return ["ms", 1e3];
    if (T >= 2e-7) return ["µs", 1e6];
    return ["ns", 1e9];
  }

  // ------------------------------------------------------------------------------------------------ the physics
  // All in SI. Each model gives closed-form functions of t ≥ 0⁺ (t = 0 means 0⁺ for quantities that may jump).
  const CRIT_TOL = 1e-6;   // |α − ω₀|/ω₀ below this is treated as critically damped

  function classify(alpha, w0) {
    const rel = (alpha - w0) / w0;
    if (Math.abs(rel) < CRIT_TOL) return "critical";
    return rel > 0 ? "overdamped" : "underdamped";
  }
  function classifySeries(R, L, C) { return classify(R / (2 * L), 1 / Math.sqrt(L * C)); }

  // Series RC. mode 0: switch connects V_s (charge toward V_s). mode 1: the source is switched out and the loop
  // closed through a short (discharge toward 0). v_C(t) = v_C(∞) + (v_C(0) − v_C(∞))e^(−t/τ), τ = RC.
  function rcModel(p) {
    const R = p.R, C = p.C, v0 = p.v0 || 0, mode = p.mode || 0;
    const tau = R * C;
    const vSrc = mode === 1 ? 0 : p.Vs;          // source in the loop for t > 0
    const vInf = vSrc;                            // C open at DC: no current, v_C = source
    const d = v0 - vInf;
    const v = (t) => vInf + d * Math.exp(-t / tau);
    const i = (t) => (-d / R) * Math.exp(-t / tau);  // i = C·dv_C/dt = (v_src − v_C)/R
    return {kind: "rc", R, C, Vs: p.Vs, mode, tau, vSrc, vInf, v0, d, v, i,
      vR: (t) => R * i(t),
      q: (t) => C * d * Math.expm1(-t / tau)};      // charge through the loop since 0⁺ = C(v_C(t) − v_C(0))
  }

  // Series RL. mode 0: source on, i_L rises toward V_s/R. mode 1: source switched out, i_L decays to 0.
  // i_L(t) = i(∞) + (i(0) − i(∞))e^(−t/τ), τ = L/R; v_L = L·di_L/dt.
  function rlModel(p) {
    const R = p.R, L = p.L, i0 = p.i0 || 0, mode = p.mode || 0;
    const tau = L / R;
    const vSrc = mode === 1 ? 0 : p.Vs;
    const iInf = vSrc / R;                        // L is a short at DC
    const d = i0 - iInf;
    const i = (t) => iInf + d * Math.exp(-t / tau);
    return {kind: "rl", R, L, Vs: p.Vs, mode, tau, vSrc, iInf, i0, d, i,
      vL: (t) => -R * d * Math.exp(-t / tau),     // = v_src − R·i
      vR: (t) => R * i(t),
      q: (t) => iInf * t - d * tau * Math.expm1(-t / tau)};
  }

  // Series RLC step: V_s, R, L, C in one loop for t > 0, from v_C(0) = v0 and i_L(0) = i0.
  // v_C″ + (R/L)v_C′ + v_C/(LC) = V_s/(LC); v_C = v_ss + v_tr with v_ss = V_s and x = v_tr = v_C − V_s.
  // x(0) = v_C(0) − V_s and x′(0⁺) = i_C(0⁺)/C = i_L(0⁺)/C (series: i_C = i_L, and i_L can't jump).
  function rlcModel(p) {
    const Vs = p.Vs, R = p.R, L = p.L, C = p.C, v0 = p.v0 || 0, i0 = p.i0 || 0;
    const alpha = R / (2 * L), w0 = 1 / Math.sqrt(L * C);
    const regime = classify(alpha, w0);
    const x0 = v0 - Vs, xp0 = i0 / C;
    const m = {kind: "rlc", regime, alpha, w0, Vs, R, L, C, v0, i0, x0, xp0, vInf: Vs};
    if (regime === "overdamped") {
      const r = Math.sqrt((alpha - w0) * (alpha + w0));
      const s2 = -alpha - r, s1 = (w0 * w0) / s2;      // s1·s2 = ω₀²: no cancellation in −α + r
      const A1 = (xp0 - s2 * x0) / (s1 - s2), A2 = x0 - A1;   // A1 + A2 = x0, s1A1 + s2A2 = x0′
      Object.assign(m, {s1, s2, A1, A2,
        x: (t) => A1 * Math.exp(s1 * t) + A2 * Math.exp(s2 * t),
        dx: (t) => A1 * s1 * Math.exp(s1 * t) + A2 * s2 * Math.exp(s2 * t)});
    } else if (regime === "critical") {
      const B1 = x0, B2 = xp0 + alpha * B1;
      Object.assign(m, {s1: -alpha, s2: -alpha, B1, B2,
        x: (t) => (B1 + B2 * t) * Math.exp(-alpha * t),
        dx: (t) => (B2 - alpha * (B1 + B2 * t)) * Math.exp(-alpha * t)});
    } else {
      const wd = Math.sqrt((w0 - alpha) * (w0 + alpha));
      const D1 = x0, D2 = (xp0 + alpha * D1) / wd;
      Object.assign(m, {wd, D1, D2, D3: Math.hypot(D1, D2), phi: Math.atan2(-D2, D1),   // D1cos + D2sin = D3cos(ω_d t + φ)
        x: (t) => Math.exp(-alpha * t) * (D1 * Math.cos(wd * t) + D2 * Math.sin(wd * t)),
        dx: (t) => Math.exp(-alpha * t) *
          ((wd * D2 - alpha * D1) * Math.cos(wd * t) - (alpha * D2 + wd * D1) * Math.sin(wd * t))});
    }
    m.v = (t) => Vs + m.x(t);
    m.dv = m.dx;
    m.i = (t) => C * m.dx(t);
    m.vR = (t) => R * m.i(t);
    m.vL = (t) => Vs - R * m.i(t) - m.v(t);
    m.q = (t) => C * (m.x(t) - x0);
    m.settle = rlcSettle(m);
    return m;
  }

  // How long until the transient has died out (about 1 % left), so the plot shows the settling.
  function rlcSettle(m) {
    let T, capped = false;
    if (m.regime === "overdamped") T = Math.max(5 / Math.abs(m.s1), 6.6 / m.alpha);
    else if (m.regime === "critical") T = 6.6 / m.alpha;
    else {
      T = 6.6 / m.alpha;
      const cycles = 12 * TWO_PI / m.wd;      // a very light damping rings for ages: show the first 12 cycles
      if (cycles < T) { T = cycles; capped = true; }
    }
    if (!capped) {
      for (let k = 0; k < 4; k++) {           // nonzero initial conditions can stretch the tail: extend if needed
        let peak = 0;
        for (let j = 0; j <= 200; j++) peak = Math.max(peak, Math.abs(m.x(T * j / 200)));
        if (peak === 0 || Math.abs(m.x(T)) <= 0.01 * peak) break;
        T *= 1.5;
      }
    }
    return {T, capped};
  }

  // AC steady state, series R + L (load 0) or R + C (load 1), source v = V_m cos(ωt + φ).
  // Z = R + jX, X = ωL or −1/(ωC); θ = ∠Z = atan(X/R); i = I_m cos(ωt + φ − θ): lags for L (θ > 0), leads for C.
  function phasorModel(p) {
    const Vm = p.Vm, w = p.w, R = p.R, phi = p.phi || 0;
    const inductive = (p.load || 0) === 0;
    const X = inductive ? w * p.L : -1 / (w * p.C);
    const Z = Math.hypot(R, X), theta = Math.atan2(X, R);
    const Im = Vm / Z;
    const v = (t) => Vm * Math.cos(w * t + phi);
    const i = (t) => Im * Math.cos(w * t + phi - theta);
    return {kind: "phasor", Vm, w, phi, R, L: p.L, C: p.C, inductive, X, Z, theta, Im,
      P: 0.5 * Vm * Im * Math.cos(theta), pf: Math.cos(theta), lags: theta > 0, leads: theta < 0, T: TWO_PI / w,
      v, i,
      vR: (t) => R * i(t),
      vX: (t) => -X * Im * Math.sin(w * t + phi - theta),     // v_L = L di/dt, or v_C = (1/C)∫i dt
      q: (t) => (Im / w) * (Math.sin(w * t + phi - theta) - Math.sin(phi - theta))};
  }

  // ----------------------------------------------------------------------------------------- scenes and validation
  const SCENES = {
    rc: {
      title: "RC step: charging and discharging",
      params: {
        Vs: {label: "V_s", unit: "V", min: -50, max: 50, default: 12, step: 0.5},
        R: {label: "R", unit: "kΩ", min: 0.001, max: 1000, default: 10, step: 0.1},
        C: {label: "C", unit: "µF", min: 0.001, max: 10000, default: 1, step: 0.1},
        v0: {label: "v_C(0⁻)", unit: "V", min: -50, max: 50, default: 0, step: 0.5},
        mode: {label: "mode (0 charge, 1 discharge)", unit: "", min: 0, max: 1, default: 0, step: 1,
          options: ["charge", "discharge"]},
      },
    },
    rl: {
      title: "RL step: current rise and decay",
      params: {
        Vs: {label: "V_s", unit: "V", min: -50, max: 50, default: 12, step: 0.5},
        R: {label: "R", unit: "Ω", min: 1, max: 1e6, default: 100, step: 1},
        L: {label: "L", unit: "mH", min: 0.001, max: 10000, default: 200, step: 1},
        i0: {label: "i_L(0⁻)", unit: "mA", min: -1e5, max: 1e5, default: 0, step: 1},
        mode: {label: "mode (0 rise, 1 decay)", unit: "", min: 0, max: 1, default: 0, step: 1,
          options: ["rise", "decay"]},
      },
    },
    rlc: {
      title: "Series RLC step response",
      params: {
        Vs: {label: "V_s", unit: "V", min: -50, max: 50, default: 12, step: 0.5},
        R: {label: "R", unit: "Ω", min: 1, max: 1e6, default: 20, step: 1},
        L: {label: "L", unit: "H", min: 1e-6, max: 10, default: 1, step: 0.01},
        C: {label: "C", unit: "mF", min: 1e-6, max: 1000, default: 2.5, step: 0.1},
        v0: {label: "v_C(0⁻)", unit: "V", min: -50, max: 50, default: 0, step: 0.5},
        i0: {label: "i_L(0⁻)", unit: "A", min: -100, max: 100, default: 0, step: 0.01},
      },
    },
    damping: {
      title: "Damping: over, critical and under side by side",
      params: {
        Vs: {label: "V_s", unit: "V", min: -50, max: 50, default: 12, step: 0.5},
        L: {label: "L", unit: "H", min: 1e-6, max: 10, default: 1, step: 0.01},
        C: {label: "C", unit: "mF", min: 1e-6, max: 1000, default: 2.5, step: 0.1},
        k: {label: "spread k (R = k·R_crit, R_crit, R_crit/k)", unit: "", min: 1.2, max: 10, default: 2.5, step: 0.1},
      },
    },
    phasor: {
      title: "AC phasors: series R + L or R + C",
      params: {
        Vm: {label: "V_m", unit: "V", min: 0.1, max: 100, default: 10, step: 0.5},
        w: {label: "ω", unit: "rad/s", min: 1, max: 1e6, default: 1000, step: 10},
        phi: {label: "φ", unit: "°", min: -180, max: 180, default: 0, step: 5},
        R: {label: "R", unit: "Ω", min: 1, max: 1e6, default: 100, step: 1},
        load: {label: "load (0 R + L, 1 R + C)", unit: "", min: 0, max: 1, default: 0, step: 1,
          options: ["RL", "RC"]},
        L: {label: "L", unit: "mH", min: 0.001, max: 10000, default: 100, step: 1},
        C: {label: "C", unit: "µF", min: 0.001, max: 10000, default: 10, step: 0.1},
      },
    },
  };
  // friendly unit → SI factor, per scene and key (absent = 1)
  const TO_SI = {
    rc: {R: 1e3, C: 1e-6},
    rl: {L: 1e-3, i0: 1e-3},
    rlc: {C: 1e-3},
    damping: {C: 1e-3},
    phasor: {phi: DEG, L: 1e-3, C: 1e-6},
  };
  // words accepted for option params (lower case, spaces and "+" removed)
  const OPTION_WORDS = {
    rc: {mode: {charge: 0, charging: 0, on: 0, discharge: 1, discharging: 1, off: 1}},
    rl: {mode: {rise: 0, charge: 0, charging: 0, energize: 0, on: 0,
      decay: 1, discharge: 1, discharging: 1, deenergize: 1, "de-energize": 1, off: 1}},
    phasor: {load: {rl: 0, l: 0, inductor: 0, inductive: 0, rc: 1, c: 1, capacitor: 1, capacitive: 1}},
  };
  const META = new Set(["engine", "scene", "title", "note", "speed", "autoplay"]);
  const SCENE_LIST = Object.keys(SCENES).join(", ");
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  function unitText(u) { return u ? " " + u : ""; }

  function coerce(scene, key, def, raw) {
    if (def.options) {
      if (typeof raw === "string") {
        const w = raw.trim().toLowerCase().replace(/[\s+]/g, "");
        const words = (OPTION_WORDS[scene] || {})[key] || {};
        if (has(words, w)) return {value: words[w]};
        const idx = def.options.findIndex((o) => o.toLowerCase() === w);
        if (idx >= 0) return {value: idx};
        if (/^[01]$/.test(w)) return {value: Number(w)};
        return {error: `${key} = "${raw}" is not one of ${def.options.map((o, j) => `"${o}" (${j})`).join(", ")}.`};
      }
      if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < def.options.length) return {value: raw};
      return {error: `${key} must be ${def.options.map((o, j) => `"${o}" or ${j}`).join(", or ")} (got ${JSON.stringify(raw)}).`};
    }
    let x = raw;
    if (typeof x === "string" && /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(x)) x = Number(x);
    if (typeof x !== "number") return {error: `${key} (${def.label}) must be a number in${unitText(def.unit) || " plain units"} (got ${JSON.stringify(raw)}).`};
    if (!Number.isFinite(x)) return {error: `${key} (${def.label}) must be a finite number (got ${String(x)}).`};
    if (x < def.min || x > def.max) {
      return {error: `${key} = ${fmtNum(x, 4)}${unitText(def.unit)} is out of range: use ${fmtNum(def.min, 4)} to ${fmtNum(def.max, 4)}${unitText(def.unit)}.`};
    }
    return {value: x};
  }

  // validate(spec) → {spec, errors}. Fills defaults; errors are sentences the player can show as they are.
  function validate(input) {
    const errors = [];
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return {spec: null, errors: [`A circuits sim spec must be a JSON object such as {"engine": "circuits", "scene": "rc"}.`]};
    }
    if (input.engine !== undefined && input.engine !== "circuits") {
      errors.push(`engine is ${JSON.stringify(input.engine)}, but this is the circuits engine.`);
    }
    const scene = input.scene;
    if (typeof scene !== "string" || !has(SCENES, scene)) {
      errors.push(scene === undefined ? `Missing "scene": use one of ${SCENE_LIST}.`
        : `Unknown scene ${JSON.stringify(scene)}: use one of ${SCENE_LIST}.`);
      return {spec: Object.assign({}, input, {engine: "circuits"}), errors};
    }
    const defs = SCENES[scene].params;
    const spec = {engine: "circuits", scene};
    for (const k of Object.keys(input)) {
      if (META.has(k)) { if (k !== "engine" && k !== "scene") spec[k] = input[k]; continue; }
      if (!has(defs, k)) errors.push(`Unknown key "${k}" for scene ${scene}: its keys are ${Object.keys(defs).join(", ")}.`);
    }
    const given = {};
    for (const k of Object.keys(defs)) {
      const def = defs[k];
      const raw = input[k];
      if (raw === undefined || raw === null) { spec[k] = def.default; continue; }
      const r = coerce(scene, k, def, raw);
      if (r.error) { errors.push(r.error); spec[k] = def.default; continue; }
      spec[k] = r.value;
      given[k] = true;
    }
    // "discharge (V_s removed)" without a starting value: the source had charged C (or energized L) fully.
    if (scene === "rc" && spec.mode === 1 && !given.v0) spec.v0 = spec.Vs;
    if (scene === "rl" && spec.mode === 1 && !given.i0) spec.i0 = roundSig((spec.Vs / spec.R) * 1000, 12);
    return {spec, errors};
  }

  function toSI(spec) {
    const f = TO_SI[spec.scene] || {};
    const out = {};
    for (const k of Object.keys(SCENES[spec.scene].params)) out[k] = spec[k] * (f[k] || 1);
    return out;
  }

  // ---------------------------------------------------------------------------------------------- scene models
  const WALL = 8;          // a full transient (or two AC periods) takes about 8 s of wall time at speed 1
  const DOT_SPEED = 130;   // px per wall second at the largest |i| in the scene
  const MAX_DOT_STEP = 8;  // px per frame at most: below half the dot spacing (18–22 px), so no wagon-wheel reversal
  const N_SAMPLES = 600;

  function sampleTimes(T) {
    const ts = new Float64Array(N_SAMPLES);
    for (let j = 0; j < N_SAMPLES; j++) ts[j] = (T * j) / (N_SAMPLES - 1);
    return ts;
  }
  function sampleFn(ts, f) {
    const ys = new Float64Array(ts.length);
    for (let j = 0; j < ts.length; j++) ys[j] = f(ts[j]);
    return ys;
  }
  function maxAbs(ys) { let m = 0; for (const y of ys) if (Math.abs(y) > m) m = Math.abs(y); return m; }

  // charge passed since 0⁺ in each drawn loop (one loop, or three for damping)
  function loopCharges(M, t) { return M.ms ? M.ms.map((m) => m.q(t)) : [M.m.q(t)]; }

  function finish(M) {
    const [tu, ts] = pickTimeUnit(M.duration);
    M.timeUnit = tu;
    M.tScale = ts;
    M.rate = M.duration / WALL;                                   // sim seconds per wall second at speed 1
    M.K = M.iMax > 0 ? DOT_SPEED / (M.iMax * M.rate) : 0;        // dot px per coulomb
    return M;
  }

  // Switch positions: "open", "a" (the source) or "b" (a short across the loop, i.e. V_s·u(t) is off → short).
  function buildModel(spec) {
    const p = toSI(spec);
    const sc = spec.scene;
    if (sc === "rc") {
      const m = rcModel(p);
      const T = 5 * m.tau;
      const sw = m.mode === 1 ? {from: "a", to: "b"} : {from: "open", to: "a"};
      const i0m = m.mode === 1 ? (p.Vs - m.v0) / m.R : 0;          // i(0⁻) in the old circuit
      const ts = sampleTimes(T);
      return finish({scene: sc, spec, p, m, duration: T, sw, ts,
        ys: {v: sampleFn(ts, m.v), i: sampleFn(ts, m.i)}, i0m,
        iMax: Math.max(Math.abs(m.i(0)), Math.abs(i0m)), vMax: Math.max(Math.abs(m.v0), Math.abs(m.vInf))});
    }
    if (sc === "rl") {
      const m = rlModel(p);
      const T = 5 * m.tau;
      const sw = m.mode === 1 ? {from: "a", to: "b"} : {from: m.i0 === 0 ? "open" : "b", to: "a"};
      const vL0m = sw.from === "a" ? p.Vs - m.R * m.i0 : -m.R * m.i0;   // v_L(0⁻) in the old circuit
      const ts = sampleTimes(T);
      return finish({scene: sc, spec, p, m, duration: T, sw, ts,
        ys: {i: sampleFn(ts, m.i), vL: sampleFn(ts, m.vL)}, vL0m: sw.from === "open" ? 0 : vL0m,
        iMax: Math.max(Math.abs(m.i0), Math.abs(m.iInf))});
    }
    if (sc === "rlc") {
      const m = rlcModel(p);
      const T = m.settle.T;
      const sw = {from: m.i0 === 0 ? "open" : "b", to: "a"};
      const ts = sampleTimes(T);
      const ys = {v: sampleFn(ts, m.v), i: sampleFn(ts, m.i)};
      return finish({scene: sc, spec, p, m, duration: T, sw, ts, ys,
        iMax: Math.max(maxAbs(ys.i), Math.abs(m.i0)), vMax: Math.max(maxAbs(ys.v), Math.abs(m.v0))});
    }
    if (sc === "damping") {
      const Rc = 2 * Math.sqrt(p.L / p.C);
      const Rs = [p.k * Rc, Rc, Rc / p.k];
      const ms = Rs.map((R) => rlcModel({Vs: p.Vs, R, L: p.L, C: p.C, v0: 0, i0: 0}));
      const T = Math.max.apply(null, ms.map((m) => m.settle.T));
      const ts = sampleTimes(T);
      const vs = ms.map((m) => sampleFn(ts, m.v));
      const is = ms.map((m) => sampleFn(ts, m.i));
      return finish({scene: sc, spec, p, ms, Rc, Rs, duration: T, sw: {from: "open", to: "a"}, ts, vs, is,
        iMax: Math.max.apply(null, is.map(maxAbs)), vMax: Math.max.apply(null, vs.map(maxAbs))});
    }
    if (sc === "phasor") {
      const m = phasorModel(p);
      const T = 2 * m.T;
      const ts = sampleTimes(T);
      return finish({scene: sc, spec, p, m, duration: T, periodic: true, ts,
        ys: {v: sampleFn(ts, m.v), i: sampleFn(ts, m.i)},
        iMax: m.Im, vMax: m.Vm, vXMax: Math.abs(m.X) * m.Im});
    }
    throw new Error("circuits: unknown scene " + sc);
  }

  // ---------------------------------------------------------------------------------------- readouts and captions
  const REGIME_WORD = {overdamped: "overdamped", critical: "critically damped", underdamped: "underdamped"};

  // Signed chunks → "12 − 16e^(−10t) + 4e^(−40t)". Each chunk: {c, body} (body "" for a constant).
  function sumExpr(chunks, scale) {
    const eps = 1e-9 * (scale || 1);
    let s = "";
    for (const ch of chunks) {
      if (!Number.isFinite(ch.c) || Math.abs(ch.c) <= eps) continue;
      const mag = Math.abs(ch.c);
      const coef = ch.body && Math.abs(roundSig(mag, 3) - 1) < 1e-12 ? "" : fmtNum(mag, 3);
      const sep = coef && /^(cos|sin)/.test(ch.body) ? " " : "";
      const term = coef + sep + ch.body;
      if (!s) s = (ch.c < 0 ? MINUS : "") + term;
      else s += (ch.c < 0 ? " " + MINUS + " " : " + ") + term;
    }
    return s || "0";
  }
  function expBody(s) {   // e^(st) for s < 0
    const a = Math.abs(s);
    return "e^(" + (s < 0 ? MINUS : "") + (Math.abs(roundSig(a, 3) - 1) < 1e-12 ? "" : fmtNum(a, 3)) + "t)";
  }
  function trigArg(w) { return (Math.abs(roundSig(w, 3) - 1) < 1e-12 ? "" : fmtNum(w, 3)) + "t"; }

  // v_C(t) for a series RLC model in his form, t in seconds.
  function rlcFormula(m) {
    const scale = Math.max(Math.abs(m.Vs), Math.abs(m.v0), Math.abs(m.x0), 1e-30);
    const head = Math.abs(m.Vs) > 1e-12 ? {c: m.Vs, body: ""} : null;
    const parts = head ? [head] : [];
    if (m.regime === "overdamped") {
      parts.push({c: m.A1, body: expBody(m.s1)}, {c: m.A2, body: expBody(m.s2)});
      return sumExpr(parts, scale);
    }
    let inner, a, b;
    if (m.regime === "critical") { a = m.B1; b = m.B2; inner = (x, y) => sumExpr([{c: x, body: ""}, {c: y, body: "t"}], scale); }
    else { a = m.D1; b = m.D2; inner = (x, y) => sumExpr([{c: x, body: "cos " + trigArg(m.wd)}, {c: y, body: "sin " + trigArg(m.wd)}], scale); }
    const eps = 1e-9 * scale;
    if (Math.abs(a) <= eps && Math.abs(b) <= eps) return sumExpr(parts, scale);
    const flip = a <= eps && b <= eps;                   // both ≤ 0: pull the minus out, as in his notes
    const body = m.regime === "critical"
      ? "(" + inner(flip ? -a : a, flip ? -b : b) + ")" + expBody(-m.alpha)
      : expBody(-m.alpha) + "(" + inner(flip ? -a : a, flip ? -b : b) + ")";
    const lead = sumExpr(parts, scale);
    if (!parts.length) return (flip ? MINUS : "") + body;
    return lead + (flip ? " " + MINUS + " " : " + ") + body;
  }

  function pct(f) {
    const p = 100 * f;
    return (p > 99 && p < 100 ? p.toFixed(1) : String(Math.round(p))) + "%";
  }
  function fmtT(M, t) { return t === 0 ? "0 " + M.timeUnit : fmtNum(t * M.tScale, 3, true) + " " + M.timeUnit; }

  function readouts(M, t) {
    const at0 = t === 0;
    if (M.scene === "rc") {
      const m = M.m, vz = 1e-9 * (M.vMax || 1), iz = 1e-9 * (M.iMax || 1);
      return [
        {label: "v_C", value: fmtEng(m.v(t), "V", {zero: vz})},
        {label: at0 ? "i(0⁺)" : "i", value: fmtEng(m.i(t), "A", {zero: iz})},
        {label: "τ = RC", value: fmtEng(m.tau, "s", {trim: true})},
        {label: "t", value: fmtT(M, t) + " = " + fmtNum(t / m.tau, 3, true) + "τ"},
        {label: "v_C(∞)", value: fmtEng(m.vInf, "V", {trim: true})},
      ];
    }
    if (M.scene === "rl") {
      const m = M.m, iz = 1e-9 * (M.iMax || 1), vz = 1e-9 * (Math.abs(m.R * m.d) || 1);
      return [
        {label: "i_L", value: fmtEng(m.i(t), "A", {zero: iz})},
        {label: at0 ? "v_L(0⁺)" : "v_L", value: fmtEng(m.vL(t), "V", {zero: vz})},
        {label: "τ = L/R", value: fmtEng(m.tau, "s", {trim: true})},
        {label: "t", value: fmtT(M, t) + " = " + fmtNum(t / m.tau, 3, true) + "τ"},
        {label: "i_L(∞)", value: fmtEng(m.iInf, "A", {trim: true})},
      ];
    }
    if (M.scene === "rlc") {
      const m = M.m, iz = 1e-9 * (M.iMax || 1), vz = 1e-9 * (M.vMax || 1);
      const out = [
        {label: "v_C", value: fmtEng(m.v(t), "V", {zero: vz})},
        {label: "i_L", value: fmtEng(m.i(t), "A", {zero: iz})},
        {label: "regime", value: REGIME_WORD[m.regime] + (m.regime === "overdamped" ? " (α > ω₀)" : m.regime === "critical" ? " (α = ω₀)" : " (α < ω₀)")},
        {label: "α = R/2L", value: fmtNum(m.alpha, 3) + " s⁻¹"},
        {label: "ω₀ = 1/√(LC)", value: fmtNum(m.w0, 3) + " rad/s"},
      ];
      if (m.regime === "underdamped") out.push({label: "ω_d", value: fmtNum(m.wd, 3) + " rad/s"});
      else if (m.regime === "overdamped") out.push({label: "s₁, s₂", value: fmtNum(m.s1, 3) + ", " + fmtNum(m.s2, 3) + " s⁻¹"});
      else out.push({label: "s₁ = s₂", value: fmtNum(-m.alpha, 3) + " s⁻¹"});
      out.push({label: "t", value: fmtT(M, t)});
      return out;
    }
    if (M.scene === "damping") {
      const vz = 1e-9 * (M.vMax || 1);
      const names = ["overdamped", "critical", "underdamped"];
      const out = M.ms.map((m, j) => ({label: names[j], value: "R = " + fmtEng(M.Rs[j], "Ω", {trim: true}) + ", v_C = " + fmtEng(m.v(t), "V", {zero: vz})}));
      out.push({label: "ω₀ = 1/√(LC)", value: fmtNum(M.ms[0].w0, 3) + " rad/s"});
      out.push({label: "R_crit = 2√(L/C)", value: fmtEng(M.Rc, "Ω", {trim: true})});
      out.push({label: "t", value: fmtT(M, t)});
      return out;
    }
    const m = M.m;
    return [
      {label: "|Z|", value: fmtEng(m.Z, "Ω")},
      {label: "θ = atan(X/R)", value: fmtDeg(m.theta) + (Math.abs(m.theta) < 1e-9 ? " (in phase)" : m.lags ? " (i lags v)" : " (i leads v)")},
      {label: "I_m = V_m/|Z|", value: fmtEng(m.Im, "A")},
      {label: "P = ½V_mI_m cos θ", value: fmtEng(m.P, "W")},
      {label: m.inductive ? "X_L = ωL" : "X_C = 1/ωC", value: fmtEng(Math.abs(m.X), "Ω")},
      {label: "v", value: fmtEng(m.v(t), "V", {zero: 1e-9 * m.Vm})},
      {label: "i", value: fmtEng(m.i(t), "A", {zero: 1e-9 * m.Im})},
    ];
  }

  function firstOrderExpr(xInf, d, unit, scale) {
    return sumExpr([{c: xInf, body: ""}, {c: d, body: "e^(" + MINUS + "t/τ)"}], scale) + " " + unit;
  }

  function caption(M, t) {
    const at0 = t === 0;
    if (M.scene === "rc") {
      const m = M.m, scale = Math.max(Math.abs(m.v0), Math.abs(m.vInf), 1e-30);
      if (at0) {
        if (m.mode === 1) return `t = 0⁻: the switch is on V_s and v_C(0⁻) = ${fmtEng(m.v0, "V", {trim: true})}. At 0⁺ it flips off the source; v_C can't jump, so i(0⁺) = −v_C(0)/R = ${fmtEng(m.i(0), "A")}.`;
        return `t = 0⁻: the switch is open and C holds v_C(0⁻) = ${fmtEng(m.v0, "V", {trim: true})}. At 0⁺ it closes; v_C can't jump, so i(0⁺) = (V_s − v_C(0))/R = ${fmtEng(m.i(0), "A")}.`;
      }
      if (Math.abs(m.d) <= 1e-12 * scale) return `v_C(0) = v_C(∞) = ${fmtEng(m.vInf, "V", {trim: true})}: there is no gap to close, so i = 0 and nothing moves.${m.mode === 1 ? " Set v_C(0⁻) above 0 V to see a discharge." : " Change V_s or v_C(0⁻) to make a gap."}`;
      const f = -Math.expm1(-t / m.tau);
      return `v_C = ${firstOrderExpr(m.vInf, m.d, "V", scale)}, τ = RC = ${fmtEng(m.tau, "s", {trim: true})} · at t = ${fmtNum(t / m.tau, 2, true)}τ, ${pct(f)} of the gap to v_C(∞) = ${fmtEng(m.vInf, "V", {trim: true})} is closed.`;
    }
    if (M.scene === "rl") {
      const m = M.m, scale = Math.max(Math.abs(m.i0), Math.abs(m.iInf), 1e-30);
      const pf = prefixFor(scale), u = pf[1] + "A";
      if (at0) {
        const was = M.sw.from === "open" ? "the switch is open, so i_L(0⁻) = 0" : `i_L(0⁻) = ${fmtEng(m.i0, "A", {trim: true})}`;
        return `t = 0⁻: ${was}. At 0⁺ the switch ${m.mode === 1 ? "takes V_s out" : "connects V_s"}; i_L can't jump, v_L can: v_L(0⁺) = ${m.mode === 1 ? "" : "V_s "}${m.mode === 1 ? MINUS : MINUS + " "}R·i_L(0) = ${fmtEng(m.vL(0), "V")}.`;
      }
      if (Math.abs(m.d) <= 1e-12 * scale) return `i_L(0) = i_L(∞) = ${fmtEng(m.iInf, "A", {trim: true})}: no gap, so v_L = 0 and the current stays put.${m.mode === 1 ? " Set i_L(0⁻) to see a decay." : ""}`;
      const f = -Math.expm1(-t / m.tau);
      return `i_L = ${firstOrderExpr(m.iInf / pf[0], m.d / pf[0], u, scale / pf[0])}, τ = L/R = ${fmtEng(m.tau, "s", {trim: true})} · at t = ${fmtNum(t / m.tau, 2, true)}τ, ${pct(f)} of the gap to i_L(∞) = ${fmtEng(m.iInf, "A", {trim: true})} is closed.`;
    }
    if (M.scene === "rlc") {
      const m = M.m;
      if (at0) {
        return `t = 0⁻ → 0⁺: v_C(0) = ${fmtEng(m.v0, "V", {trim: true})} and i_L(0) = ${fmtEng(m.i0, "A", {trim: true})} carry over (neither can jump), so dv_C/dt(0⁺) = i_L(0⁺)/C = ${fmtEng(m.xp0, "V/s", {trim: true})}.`;
      }
      const cmp = m.regime === "overdamped" ? ">" : m.regime === "critical" ? "=" : "<";
      const tin = M.timeUnit === "s" ? "" : " (t in s)";
      const cap = m.regime === "underdamped" && m.settle.capped ? "; showing the first 12 cycles" : "";
      const word = REGIME_WORD[m.regime][0].toUpperCase() + REGIME_WORD[m.regime].slice(1);
      const cmpTxt = m.regime === "critical" ? `α = ω₀ = ${fmtNum(m.w0, 3)}` : `α = ${fmtNum(m.alpha, 3)} ${cmp} ω₀ = ${fmtNum(m.w0, 3)}`;
      return `${word}, ${cmpTxt}: v_C = ${rlcFormula(m)} V${tin}${cap}.`;
    }
    if (M.scene === "damping") {
      const m = M.ms[0];
      return `Same L = ${fmtEng(M.p.L, "H", {trim: true})}, C = ${fmtEng(M.p.C, "F", {trim: true})} (ω₀ = ${fmtNum(m.w0, 3)} rad/s): R = ${fmtEng(M.Rs[0], "Ω", {trim: true})} overdamped, R_crit = 2√(L/C) = ${fmtEng(M.Rc, "Ω", {trim: true})} critical, ${fmtEng(M.Rs[2], "Ω", {trim: true})} underdamped. Critical settles fastest without overshoot.`;
    }
    const m = M.m;
    const pi = prefixFor(m.Im);
    const phiTxt = (x) => Math.abs(x) < 1e-9 ? "" : (x > 0 ? " + " : " " + MINUS + " ") + fmtNum(Math.abs(x) / DEG, 3) + "°";
    const rel = Math.abs(m.theta) < 1e-9 ? "i is in phase with v" : m.lags ? `i lags v by θ = ${fmtDeg(m.theta)}` : `i leads v by |θ| = ${fmtDeg(-m.theta)}`;
    return `v = ${fmtNum(m.Vm, 3)} cos(${fmtNum(m.w, 3)}t${phiTxt(m.phi)}) V, Z = ${fmtNum(m.Z, 3)}∠${fmtDeg(m.theta)} Ω, so i = ${fmtNum(m.Im / pi[0], 3)} cos(${fmtNum(m.w, 3)}t${phiTxt(m.phi - m.theta)}) ${pi[1]}A: ${rel} (${m.inductive ? "R + L" : "R + C"}).`;
  }

  // --------------------------------------------------------------------------------------------------- drawing
  const H = 420;          // canvas height, CSS px
  const SCH = 168;        // schematic band
  const FONT = '"Public Sans", system-ui, -apple-system, "Segoe UI", sans-serif';
  const DEFAULT_COLORS = {ink: "#1C1C1F", ink2: "#66666E", line: "#DADAD6", accent: "#4A4DC9", bg: "#FFFFFF",
    series: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"]};

  function mergeColors(c) {
    c = c || {};
    const out = Object.assign({}, DEFAULT_COLORS);
    for (const k of ["ink", "ink2", "line", "accent", "bg"]) if (typeof c[k] === "string" && c[k]) out[k] = c[k];
    out.series = DEFAULT_COLORS.series.map((d, j) => (Array.isArray(c.series) && typeof c.series[j] === "string" && c.series[j]) || d);
    return out;
  }

  function font(px, weight) { return (weight || 400) + " " + px + "px " + FONT; }

  // Text with subscripts: "v_C(∞)", "R_crit", "ω_d", "x_{tr}".
  function richParts(s) {
    const parts = [];
    let buf = "";
    for (let j = 0; j < s.length; j++) {
      const ch = s[j];
      if (ch === "_" && j + 1 < s.length) {
        let sub = "", k = j + 1;
        if (s[k] === "{") { const e = s.indexOf("}", k); sub = s.slice(k + 1, e < 0 ? s.length : e); k = e < 0 ? s.length : e + 1; }
        else while (k < s.length && /[A-Za-z0-9]/.test(s[k])) sub += s[k++];
        if (sub) { if (buf) parts.push({t: buf}); buf = ""; parts.push({t: sub, sub: true}); j = k - 1; continue; }
      }
      buf += ch;
    }
    if (buf) parts.push({t: buf});
    return parts;
  }
  function textW(ctx, s) { const m = ctx.measureText(s); return (m && m.width) || 0; }
  function richWidth(ctx, s, px, weight) {
    let w = 0;
    for (const p of richParts(s)) { ctx.font = font(p.sub ? Math.round(px * 0.75) : px, weight); w += textW(ctx, p.t); }
    return w;
  }
  function text(ctx, s, x, y, o) {
    o = o || {};
    const px = o.px || 12, weight = o.weight || 400;
    const w = richWidth(ctx, s, px, weight);
    let cx = o.align === "right" ? x - w : o.align === "center" ? x - w / 2 : x;
    ctx.fillStyle = o.color || "#000";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    for (const p of richParts(s)) {
      ctx.font = font(p.sub ? Math.round(px * 0.75) : px, weight);
      ctx.fillText(p.t, cx, y + (p.sub ? px * 0.28 : 0));
      cx += textW(ctx, p.t);
    }
    return w;
  }

  function line(ctx, x1, y1, x2, y2) { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); }
  function poly(ctx, pts, close) {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let j = 1; j < pts.length; j++) ctx.lineTo(pts[j][0], pts[j][1]);
    if (close) ctx.closePath();
    ctx.stroke();
  }
  function erase(ctx, C, x, y, w, h) { ctx.fillStyle = C.bg; ctx.fillRect(x, y, w, h); }
  function dot(ctx, x, y, r, fill) { ctx.fillStyle = fill; ctx.beginPath(); ctx.arc(x, y, r, 0, TWO_PI); ctx.fill(); }
  function arrowHead(ctx, x, y, ang, size, fill) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(x + size * Math.cos(ang), y + size * Math.sin(ang));
    ctx.lineTo(x + size * Math.cos(ang + 2.5), y + size * Math.sin(ang + 2.5));
    ctx.lineTo(x + size * Math.cos(ang - 2.5), y + size * Math.sin(ang - 2.5));
    ctx.closePath();
    ctx.fill();
  }

  // ---- components (each sits on a wire that has already been drawn; it erases its own gap)
  function resistorH(ctx, C, xc, y, h, amp) {
    erase(ctx, C, xc - h, y - 2, 2 * h, 4);
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(xc - h, y);
    const n = 6;
    for (let k = 0; k < n; k++) ctx.lineTo(xc - h + (2 * h * (k + 0.5)) / n, y + (k % 2 ? amp : -amp));
    ctx.lineTo(xc + h, y);
    ctx.stroke();
  }
  function battery(ctx, C, x, yc, s) {
    erase(ctx, C, x - 3, yc - 5 * s, 6, 10 * s);
    ctx.strokeStyle = C.ink;
    ctx.lineWidth = 1.8; line(ctx, x - 13 * s, yc - 5 * s, x + 13 * s, yc - 5 * s);
    ctx.lineWidth = 4; line(ctx, x - 7 * s, yc + 5 * s, x + 7 * s, yc + 5 * s);
    text(ctx, "+", x + 15 * s, yc - 7 * s, {px: Math.round(11 * s + 1), color: C.ink2});
  }
  function acSource(ctx, C, x, yc, r) {
    erase(ctx, C, x - r, yc - r, 2 * r, 2 * r);
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(x, yc, r, 0, TWO_PI); ctx.stroke();
    ctx.beginPath();
    for (let k = 0; k <= 24; k++) {
      const u = k / 24, px = x - r * 0.6 + 1.2 * r * u, py = yc - r * 0.35 * Math.sin(TWO_PI * u);
      if (k) ctx.lineTo(px, py); else ctx.moveTo(px, py);
    }
    ctx.stroke();
    text(ctx, "+", x + r + 3, yc - r + 2, {px: 11, color: C.ink2});
  }
  // vertical capacitor: plates at yc ± gap/2; shade and charge marks ∝ |v|/vMax; + plate on top when v > 0
  function capacitorV(ctx, C, x, yc, hw, gap, frac, v, color, marks) {
    erase(ctx, C, x - 3, yc - gap / 2, 6, gap);
    if (frac > 0.002) {
      ctx.globalAlpha = 0.12 + 0.5 * frac;
      ctx.fillStyle = color;
      ctx.fillRect(x - hw, yc - gap / 2, 2 * hw, gap);
      ctx.globalAlpha = 1;
    }
    ctx.strokeStyle = C.ink; ctx.lineWidth = 2.4;
    line(ctx, x - hw, yc - gap / 2, x + hw, yc - gap / 2);
    line(ctx, x - hw, yc + gap / 2, x + hw, yc + gap / 2);
    const n = Math.round(frac * marks);
    if (n > 0 && gap >= 10) {
      ctx.strokeStyle = C.ink; ctx.lineWidth = 1.2;
      const inset = Math.max(3, gap * 0.22);
      const yPlus = v > 0 ? yc - gap / 2 + inset : yc + gap / 2 - inset, yMinus = v > 0 ? yc + gap / 2 - inset : yc - gap / 2 + inset;
      for (let k = 0; k < n; k++) {
        const px = x - hw + (2 * hw * (k + 0.5)) / n;
        line(ctx, px - 2.2, yPlus, px + 2.2, yPlus); line(ctx, px, yPlus - 2.2, px, yPlus + 2.2);
        line(ctx, px - 2.2, yMinus, px + 2.2, yMinus);
      }
    }
  }
  // inductor glow and field loops ∝ |i_L|/iMax (drawn before the coil)
  function inductorField(ctx, cx, cy, rx, ry, frac, color) {
    if (frac <= 0.002) return;
    ctx.globalAlpha = 0.22 * frac;
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, TWO_PI); ctx.fill();
    ctx.strokeStyle = color; ctx.lineWidth = 1.1;
    for (let j = 0; j < 3; j++) {
      ctx.globalAlpha = frac * (0.75 - 0.2 * j);
      ctx.beginPath(); ctx.ellipse(cx, cy, rx + 5 + 5 * j, ry + 4 + 5 * j, 0, 0, TWO_PI); ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }
  function coilV(ctx, C, x, yc, half, n) {
    erase(ctx, C, x - 3, yc - half, 6, 2 * half);
    const d = (2 * half) / n;
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.7;
    ctx.beginPath();
    for (let k = 0; k < n; k++) ctx.arc(x, yc - half + d * (k + 0.5), d / 2, -Math.PI / 2, Math.PI / 2, false);
    ctx.stroke();
  }
  function coilH(ctx, C, xc, y, half, n) {
    erase(ctx, C, xc - half, y - 3, 2 * half, 6);
    const d = (2 * half) / n;
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.7;
    ctx.beginPath();
    for (let k = 0; k < n; k++) ctx.arc(xc - half + d * (k + 0.5), y, d / 2, Math.PI, 2 * Math.PI, false);
    ctx.stroke();
  }
  // SPDT/SPST switch: pivot P on the top wire, contact a on the same wire, contact b below a (bypass to the bottom wire)
  function switchDraw(ctx, C, g, pos, ghost, faint) {
    const L = g.xp - g.xa;
    const end = (p) => p === "a" ? [g.xa, g.yT] : p === "b" ? [g.xa, g.yb] : [g.xp - L * Math.cos(0.6), g.yT - L * Math.sin(0.6)];
    erase(ctx, C, g.xa + 1, g.yT - 2, L - 2, 4);
    if (ghost && ghost !== pos) {
      const e = end(ghost);
      ctx.strokeStyle = C.ink2; ctx.lineWidth = 1.2; ctx.globalAlpha = faint ? 0.3 : 0.45; ctx.setLineDash([3, 3]);
      line(ctx, g.xp, g.yT, e[0], e[1]);
      ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
    const e = end(pos);
    ctx.strokeStyle = C.ink; ctx.lineWidth = 2;
    line(ctx, g.xp, g.yT, e[0], e[1]);
    dot(ctx, g.xp, g.yT, 2.6, C.ink);
    for (const c of g.hasB ? [[g.xa, g.yT], [g.xa, g.yb]] : [[g.xa, g.yT]]) {
      ctx.fillStyle = C.bg; ctx.beginPath(); ctx.arc(c[0], c[1], 2.6, 0, TWO_PI); ctx.fill();
      ctx.strokeStyle = C.ink; ctx.lineWidth = 1.3; ctx.stroke();
    }
  }

  // ---- arc-length helpers for the current dots
  function polyLen(pts) {
    const cum = [0];
    for (let j = 1; j < pts.length; j++) cum.push(cum[j - 1] + Math.hypot(pts[j][0] - pts[j - 1][0], pts[j][1] - pts[j - 1][1]));
    return cum;
  }
  function pointAt(pts, cum, s) {
    let j = 1;
    while (j < cum.length - 1 && cum[j] < s) j++;
    const seg = cum[j] - cum[j - 1] || 1, u = (s - cum[j - 1]) / seg;
    const a = pts[j - 1], b = pts[j];
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, Math.atan2(b[1] - a[1], b[0] - a[0])];
  }
  function inMask(masks, x, y) {
    for (const m of masks) if (x >= m[0] && x <= m[0] + m[2] && y >= m[1] && y <= m[1] + m[3]) return true;
    return false;
  }
  // Dots of conventional current: displacement = charge passed × K, so speed ∝ i and they reverse when i does.
  // Reduced motion: no dots, a few static arrowheads showing the direction (size ∝ |i|).
  function currentMarks(ctx, pts, masks, offPx, iNow, iMax, color, reduced, spacing) {
    const cum = polyLen(pts), per = cum[cum.length - 1];
    if (per <= 0) return;
    if (reduced) {
      const f = iMax > 0 ? Math.abs(iNow) / iMax : 0;
      if (f < 0.01) return;
      for (const u of [0.2, 0.45, 0.7, 0.92]) {
        let s = u * per, tries = 0, p = pointAt(pts, cum, s);
        while (inMask(masks, p[0], p[1]) && tries++ < 20) { s = (s + 6) % per; p = pointAt(pts, cum, s); }
        ctx.globalAlpha = 0.35 + 0.65 * f;
        arrowHead(ctx, p[0], p[1], p[2] + (iNow < 0 ? Math.PI : 0), 4 + 3 * f, color);
        ctx.globalAlpha = 1;
      }
      return;
    }
    const n = Math.max(4, Math.round(per / (spacing || 22))), sp = per / n;
    let off = offPx % sp;
    if (off < 0) off += sp;
    for (let k = 0; k < n; k++) {
      const p = pointAt(pts, cum, (off + k * sp) % per);
      if (!inMask(masks, p[0], p[1])) dot(ctx, p[0], p[1], 2.6, color);
    }
  }
  // clockwise mesh-current reference arrow
  function meshArrow(ctx, C, cx, cy, r) {
    ctx.strokeStyle = C.ink2; ctx.lineWidth = 1.1; ctx.globalAlpha = 0.8;
    ctx.beginPath(); ctx.arc(cx, cy, r, -Math.PI * 0.85, Math.PI * 0.6, false); ctx.stroke();
    const a = Math.PI * 0.6;
    arrowHead(ctx, cx + r * Math.cos(a), cy + r * Math.sin(a), a + Math.PI / 2, 4.5, C.ink2);
    ctx.globalAlpha = 1;
    text(ctx, "i", cx, cy + 4, {px: 12, color: C.ink2, align: "center", weight: 500});
  }

  // ---- one full-size loop: rc, rl, rlc, phasor. Source on the left, switch and R on the top wire, C or L (or, for
  // RLC, L above C) down the right side. Side margins are measured from the labels so nothing clips in a narrow panel.
  function fitPx(ctx, s, px, maxW, weight) {
    while (px > 8 && richWidth(ctx, s, px, weight) > maxW) px -= 0.5;
    return px;
  }
  function loopGeom(W, M, leftW, rightW) {
    const left = clamp(leftW + 28, 46, W * 0.34), right = clamp(rightW + 40, 52, W * 0.36);
    const xL = left, xR = W - right, w = xR - xL;
    const g = {xL, xR, w, yT: 46, yB: SCH - 36, masks: []};
    g.yM = (g.yT + g.yB) / 2;
    if (M.sw) {
      g.xa = xL + clamp(0.1 * w, 12, 40);
      g.xp = g.xa + clamp(0.14 * w, 18, 36);
      g.yb = g.yT + 24;
      g.hasB = M.sw.from === "b" || M.sw.to === "b";
    }
    g.rh = clamp(0.09 * w, 12, 26);
    const lo = M.sw ? g.xp + 8 + g.rh : xL + 8 + g.rh;
    g.xRes = clamp(xL + (M.scene === "phasor" ? 0.45 : 0.6) * w, lo, xR - 12 - g.rh);
    return g;
  }
  function loopPath(g, pos) {
    if (pos === "b") return [[g.xa, g.yB], [g.xa, g.yb], [g.xp, g.yT], [g.xR, g.yT], [g.xR, g.yB], [g.xa, g.yB]];
    return [[g.xL, g.yB], [g.xL, g.yT], [g.xR, g.yT], [g.xR, g.yB], [g.xL, g.yB]];
  }

  function drawLoop(ctx, W, M, t, C, reduced, phases) {
    const sc = M.scene, at0 = t === 0 && !M.periodic;
    const iCol = C.series[1], vCol = C.series[0];
    const pos = M.sw ? (at0 ? M.sw.from : M.sw.to) : "a";
    const m = M.m;
    const iNow = at0 ? (sc === "rc" ? M.i0m : sc === "phasor" ? m.i(0) : (m.i0 || 0)) : m.i(t);
    const hasL = sc === "rl" || sc === "rlc" || (sc === "phasor" && m.inductive);
    const hasC = sc === "rc" || sc === "rlc" || (sc === "phasor" && !m.inductive);
    const iFrac = M.iMax > 0 ? clamp(Math.abs(iNow) / M.iMax, 0, 1) : 0;
    const vC = hasC ? (sc === "phasor" ? m.vX(t) : m.v(t)) : 0;
    const vCMax = sc === "phasor" ? M.vXMax : M.vMax;
    const iz = 1e-9 * (M.iMax || 1);

    // labels first, so the loop can make room for them
    const px = W < 420 ? 11 : 12;
    const srcLab = sc === "phasor" ? ["V_m = " + fmtEng(m.Vm, "V", {trim: true}), "ω = " + fmtNum(m.w, 3) + " rad/s"]
      : ["V_s = " + fmtEng(M.p.Vs, "V", {trim: true})];
    const lLab = hasL ? ["L = " + fmtEng(M.p.L, "H", {trim: true}), "i_L = " + fmtEng(iNow, "A", {zero: iz})] : null;
    const cLab = hasC ? ["C = " + fmtEng(M.p.C, "F", {trim: true}), "v_C = " + fmtEng(vC, "V", {zero: 1e-9 * (vCMax || 1)})] : null;
    const leftW = Math.max.apply(null, srcLab.map((s) => richWidth(ctx, s, px)));
    let rightW = richWidth(ctx, "v_C = " + MINUS + "88.8 mV", px - 1, 500);   // widest live label, so the loop doesn't wobble
    for (const lab of [lLab, cLab]) if (lab) rightW = Math.max(rightW, richWidth(ctx, lab[0], px));
    const g = loopGeom(W, M, leftW, rightW);
    const lx = g.xR + (hasL ? 30 : 26);

    // right-side layout: C alone, L alone, or L above C
    const both = hasL && hasC;
    const yL = both ? g.yT + 24 : g.yM, yC = both ? g.yB - 22 : g.yM;
    const coilHalf = both ? 15 : 24, coilN = both ? 3 : 4;

    if (hasL) inductorField(ctx, g.xR + 4, yL, 10, coilHalf + (both ? 1 : 4), iFrac, iCol);

    // wires
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1.6;
    poly(ctx, [[g.xL, g.yT], [g.xR, g.yT], [g.xR, g.yB], [g.xL, g.yB]], true);
    if (M.sw && g.hasB) {
      line(ctx, g.xa, g.yb, g.xa, g.yB);
      dot(ctx, g.xa, g.yB, 2.6, C.ink);
    }

    // source
    if (sc === "phasor") {
      acSource(ctx, C, g.xL, g.yM, 15);
      g.masks.push([g.xL - 16, g.yM - 16, 32, 32]);
      text(ctx, srcLab[0], g.xL - 21, g.yM - 2, {align: "right", color: C.ink, px});
      text(ctx, srcLab[1], g.xL - 21, g.yM + 13, {align: "right", color: C.ink2, px: px - 1});
    } else {
      battery(ctx, C, g.xL, g.yM, 1);
      g.masks.push([g.xL - 14, g.yM - 8, 28, 16]);
      text(ctx, srcLab[0], g.xL - 19, g.yM + 4, {align: "right", color: C.ink, px});
    }

    // switch
    if (M.sw) {
      // after t = 0 the old position stays as a dashed ghost; at 0⁻ a fainter dash shows where it is about to go
      switchDraw(ctx, C, g, pos, at0 ? M.sw.to : M.sw.from, at0);
      text(ctx, "t = 0", (g.xa + g.xp) / 2, g.yT - 22, {align: "center", px: 11, color: C.ink2});
      if (g.hasB && at0 && W >= 460) text(ctx, M.sw.to === "b" ? "flips ↓" : "flips ↑", g.xp + 5, g.yT + 16, {px: 10, color: C.ink2});
    }

    // resistor, with the loop current under it
    resistorH(ctx, C, g.xRes, g.yT, g.rh, 6.5);
    g.masks.push([g.xRes - g.rh - 1, g.yT - 9, 2 * g.rh + 2, 18]);
    text(ctx, "R = " + fmtEng(M.p.R, "Ω", {trim: true}), g.xRes, g.yT - 14, {align: "center", color: C.ink, px});
    if (!hasL) text(ctx, "i = " + fmtEng(iNow, "A", {zero: iz}), g.xRes, g.yT + 18, {align: "center", color: iCol, px: px - 1, weight: 500});

    // right side
    if (hasL) {
      coilV(ctx, C, g.xR, yL, coilHalf, coilN);
      g.masks.push([g.xR - 3, yL - coilHalf - 1, 12, 2 * coilHalf + 2]);
      text(ctx, lLab[0], lx, yL - 2, {color: C.ink, px});
      text(ctx, lLab[1], lx, yL + 12, {color: iCol, px: px - 1, weight: 500});
    }
    if (hasC) {
      const frac = vCMax > 0 ? clamp(Math.abs(vC) / vCMax, 0, 1) : 0;
      capacitorV(ctx, C, g.xR, yC, 19, 16, frac, vC, vCol, 5);
      g.masks.push([g.xR - 20, yC - 9, 40, 18]);
      text(ctx, "+", g.xR - 25, yC - 9, {px: 11, color: C.ink2, align: "center"});
      text(ctx, MINUS, g.xR - 25, yC + 17, {px: 11, color: C.ink2, align: "center"});
      text(ctx, cLab[0], lx, yC - 2, {color: C.ink, px});
      text(ctx, cLab[1], lx, yC + 12, {color: vCol, px: px - 1, weight: 500});
    }

    // mesh-current reference arrow in the clear middle of the loop (clear of the bypass wire and the + / − marks)
    const mxLo = (M.sw && g.hasB ? g.xa : g.xL) + 30, mxHi = g.xR - 44;
    meshArrow(ctx, C, mxHi > mxLo ? (mxLo + mxHi) / 2 : (g.xL + g.xR) / 2, g.yM + 8, 12);

    // current dots (or static arrows)
    const path = loopPath(g, pos === "open" ? M.sw.to : pos);
    currentMarks(ctx, path, g.masks, phases[0], iNow, M.iMax, iCol, reduced, 22);

    // clock (bottom left) and legend (bottom right)
    const clock = at0 ? "t = 0⁻" : "t = " + fmtT(M, t) + (M.periodic ? " · ωt = " + fmtNum(((m.w * t) / DEG) % 360, 3) + "°" : "");
    text(ctx, clock, 10, SCH - 10, {px: 12, color: C.ink, weight: 500});
    const leg = (reduced ? "▸ " : "● ") + (W < 460 ? "i (conventional)" : "current i (conventional)");
    text(ctx, leg, W - 10, SCH - 10, {px: 11, color: iCol, align: "right"});
  }

  // ---- damping: three small loops (V_s, switch, R on top; L and C down the right side)
  function drawDamping(ctx, W, M, t, C, reduced, phases) {
    const cw = W / 3, at0 = t === 0;
    const names = ["overdamped", "critical", "underdamped"];
    const cols = [C.series[0], C.series[2], C.series[1]];
    for (let j = 0; j < 3; j++) {
      const m = M.ms[j], x0 = cw * j;
      const g = {xL: x0 + 20, xR: x0 + cw - 30, yT: 46, yB: SCH - 40, masks: []};
      g.w = g.xR - g.xL; g.yM = (g.yT + g.yB) / 2;
      g.xa = g.xL + clamp(0.12 * g.w, 8, 20); g.xp = g.xa + clamp(0.16 * g.w, 14, 22); g.hasB = false;
      const xr = g.xL + 0.62 * g.w, rh = clamp(0.13 * g.w, 9, 16);
      const iNow = at0 ? 0 : m.i(t), vNow = m.v(t);
      const iFrac = M.iMax > 0 ? clamp(Math.abs(iNow) / M.iMax, 0, 1) : 0;
      const yL = g.yT + 22, yC = g.yB - 18;
      inductorField(ctx, g.xR + 3, yL, 8, 15, iFrac, cols[j]);
      ctx.strokeStyle = C.ink; ctx.lineWidth = 1.4;
      poly(ctx, [[g.xL, g.yT], [g.xR, g.yT], [g.xR, g.yB], [g.xL, g.yB]], true);
      battery(ctx, C, g.xL, g.yM, 0.7);
      g.masks.push([g.xL - 10, g.yM - 6, 20, 12]);
      switchDraw(ctx, C, g, at0 ? "open" : "a", at0 ? "a" : "open", at0);
      resistorH(ctx, C, xr, g.yT, rh, 5);
      g.masks.push([xr - rh - 1, g.yT - 7, 2 * rh + 2, 14]);
      coilV(ctx, C, g.xR, yL, 13, 3);
      g.masks.push([g.xR - 3, yL - 14, 10, 28]);
      const frac = M.vMax > 0 ? clamp(Math.abs(vNow) / M.vMax, 0, 1) : 0;
      capacitorV(ctx, C, g.xR, yC, 13, 15, frac, vNow, cols[j], 3);
      g.masks.push([g.xR - 14, yC - 8, 28, 16]);
      text(ctx, names[j], x0 + cw / 2, 16, {align: "center", color: cols[j], weight: 600, px: 12});
      text(ctx, "R = " + fmtEng(M.Rs[j], "Ω", {trim: true}), xr, g.yT - 10, {align: "center", color: C.ink, px: 11});
      text(ctx, "v_C = " + fmtEng(vNow, "V", {zero: 1e-9 * (M.vMax || 1)}), (g.xL + g.xR) / 2, g.yB + 15, {align: "center", color: cols[j], px: 11, weight: 500});
      currentMarks(ctx, loopPath(g, "a"), g.masks, phases[j], iNow, M.iMax, cols[j], reduced, 18);
    }
    const p = M.p;
    const clock = at0 ? "t = 0⁻" : "t = " + fmtT(M, t);
    let foot = "each: V_s = " + fmtEng(p.Vs, "V", {trim: true}) + " · L = " + fmtEng(p.L, "H", {trim: true}) + " · C = " + fmtEng(p.C, "F", {trim: true}) +
      " · uncharged, switch closes at t = 0 · " + clock;
    if (richWidth(ctx, foot, 11) > W - 16) foot = "V_s = " + fmtEng(p.Vs, "V", {trim: true}) + " · L = " + fmtEng(p.L, "H", {trim: true}) + " · C = " + fmtEng(p.C, "F", {trim: true}) + " · " + clock;
    text(ctx, foot, W / 2, SCH - 4, {align: "center", px: fitPx(ctx, foot, 11, W - 16), color: C.ink2});
  }

  // ---- plots
  function niceStep(span, target) {
    const raw = span / Math.max(1, target);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
  }

  // P = {T, M, axes: [{name, unit, color}], curves: [{ys, f, axis, color, width, dash, faint, jumpFrom}],
  //      hlines: [{axis, y, label, color}], marks: [{t, label}] (time-axis ticks, e.g. τ), tNow, tag}
  function drawPlot(ctx, box, P, C) {
    const M = P.M, ts = M.ts, T = P.T;
    const nAx = P.axes.length;
    const ax = P.axes.map((a, k) => {
      let lo = 0, hi = 0;
      for (const c of P.curves) {
        if ((c.axis || 0) !== k) continue;
        for (const y of c.ys) { if (y < lo) lo = y; if (y > hi) hi = y; }
        if (c.jumpFrom !== undefined) { lo = Math.min(lo, c.jumpFrom); hi = Math.max(hi, c.jumpFrom); }
      }
      for (const h of P.hlines || []) if ((h.axis || 0) === k) { lo = Math.min(lo, h.y); hi = Math.max(hi, h.y); }
      const big = Math.max(Math.abs(lo), Math.abs(hi));
      const pf = big > 0 ? prefixFor(big) : [1, ""];
      let dlo = lo / pf[0], dhi = hi / pf[0];
      const span = dhi - dlo || 1;
      if (dhi > 0 || dlo === 0) dhi += 0.06 * span;
      if (dlo < 0) dlo -= 0.06 * span;
      const step = niceStep(dhi - dlo, 4);
      return Object.assign({}, a, {f: pf[0], prefix: pf[1], step,
        nb: Math.max(0, Math.ceil(-dlo / step - 1e-9)), na: Math.max(0, Math.ceil(dhi / step - 1e-9))});
    });
    let NB = Math.max.apply(null, ax.map((a) => a.nb)), NA = Math.max.apply(null, ax.map((a) => a.na));
    if (NA + NB === 0) NA = 1;
    const X = (t) => box.x + (box.w * t) / T;
    const Y = (k, v) => box.y + box.h * (NA - v / ax[k].f / ax[k].step) / (NA + NB);

    // grid and axes
    ctx.strokeStyle = C.line; ctx.lineWidth = 1;
    for (let j = -NB; j <= NA; j++) {
      const y = box.y + (box.h * (NA - j)) / (NA + NB);
      ctx.globalAlpha = j === 0 ? 1 : 0.55;
      line(ctx, box.x, y, box.x + box.w, y);
      ctx.globalAlpha = 1;
      for (let k = 0; k < nAx; k++) {
        const lab = fmtNum(j * ax[k].step, 3);
        if (k === 0) text(ctx, lab, box.x - 6, y + 4, {px: 11, color: C.ink2, align: "right"});
        else text(ctx, lab, box.x + box.w + 6, y + 4, {px: 11, color: ax[k].color || C.ink2});
      }
    }
    ctx.strokeStyle = C.ink2; ctx.lineWidth = 1;
    line(ctx, box.x, box.y, box.x, box.y + box.h);
    if (nAx > 1) line(ctx, box.x + box.w, box.y, box.x + box.w, box.y + box.h);
    const yZero = Y(0, 0);
    ctx.strokeStyle = C.ink2; line(ctx, box.x, yZero, box.x + box.w, yZero);
    for (let k = 0; k < nAx; k++) {
      const title = ax[k].name + " (" + ax[k].prefix + ax[k].unit + ")";
      text(ctx, title, k === 0 ? box.x - 4 : box.x + box.w + 4, box.y - 10, {px: 12, weight: 600, color: ax[k].color || C.ink, align: k === 0 ? "left" : "right"});
    }

    // time axis
    const yAx = box.y + box.h;
    const tick = (t, lab, sub) => {
      const x = X(t);
      ctx.strokeStyle = C.ink2; line(ctx, x, yAx, x, yAx + 4);
      text(ctx, lab, x, yAx + 15, {px: 11, color: C.ink2, align: "center"});
      if (sub) text(ctx, sub, x, yAx + 28, {px: 11, color: C.accent, align: "center", weight: 600});
    };
    if (P.marks) {
      for (const mk of P.marks) {
        tick(mk.t, fmtNum(mk.t * M.tScale, 3), mk.label);
        if (mk.t > 0) { ctx.strokeStyle = C.accent; ctx.globalAlpha = 0.18; ctx.setLineDash([2, 4]); line(ctx, X(mk.t), box.y, X(mk.t), yAx); ctx.setLineDash([]); ctx.globalAlpha = 1; }
      }
    } else {
      const Td = T * M.tScale, step = niceStep(Td, clamp(Math.round(box.w / 80), 3, 8));
      for (let k = 0; k * step <= Td * (1 + 1e-9); k++) tick((k * step) / M.tScale, fmtNum(k * step, 3));
    }
    text(ctx, "t (" + M.timeUnit + ")", box.x - 8, yAx + (P.marks ? 28 : 15), {px: 11, color: C.ink2, align: "right"});

    ctx.save();
    ctx.beginPath(); ctx.rect(box.x - 1, box.y - 6, box.w + 2, box.h + 12); ctx.clip();
    // asymptotes
    for (const h of P.hlines || []) {
      const y = Y(h.axis || 0, h.y);
      ctx.strokeStyle = h.color || C.ink2; ctx.lineWidth = 1.2; ctx.setLineDash([6, 4]); ctx.globalAlpha = 0.9;
      line(ctx, box.x, y, box.x + box.w, y);
      ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
    // curves: the whole run faint, the part already played bold
    const tNow = clamp(P.tNow, 0, T);
    for (const c of P.curves) {
      const k = c.axis || 0;
      ctx.lineWidth = c.width || 2;
      ctx.strokeStyle = c.color;
      if (c.dash) ctx.setLineDash(c.dash);
      ctx.globalAlpha = c.faint ? 0.45 : c.static ? 0.9 : 0.28;
      ctx.beginPath();
      for (let j = 0; j < ts.length; j++) { const x = X(ts[j]), y = Y(k, c.ys[j]); if (j) ctx.lineTo(x, y); else ctx.moveTo(x, y); }
      ctx.stroke();
      ctx.setLineDash([]); ctx.globalAlpha = 1;
      if (c.static || c.faint) continue;
      if (c.jumpFrom !== undefined && Math.abs(c.jumpFrom - c.ys[0]) > 1e-12 * (Math.abs(c.ys[0]) + Math.abs(c.jumpFrom))) {
        ctx.setLineDash([2, 3]); ctx.lineWidth = 1.4;
        line(ctx, box.x, Y(k, c.jumpFrom), box.x, Y(k, c.ys[0]));
        ctx.setLineDash([]);
        ctx.fillStyle = C.bg; ctx.beginPath(); ctx.arc(box.x, Y(k, c.jumpFrom), 3, 0, TWO_PI); ctx.fill(); ctx.stroke();
      }
      if (tNow > 0) {
        ctx.lineWidth = c.width || 2;
        ctx.beginPath(); ctx.moveTo(X(0), Y(k, c.ys[0]));
        for (let j = 1; j < ts.length && ts[j] < tNow; j++) ctx.lineTo(X(ts[j]), Y(k, c.ys[j]));
        ctx.lineTo(X(tNow), Y(k, c.f(tNow)));
        ctx.stroke();
      }
    }
    ctx.restore();

    // asymptote labels (outside the clip so they are never cut)
    for (const h of P.hlines || []) {
      if (!h.label) continue;
      const y = Y(h.axis || 0, h.y);
      text(ctx, h.label, box.x + box.w - 4, y - 5, {px: 11, color: h.color || C.ink2, align: "right", weight: 500});
    }
    // cursor
    const xc = X(tNow);
    ctx.strokeStyle = C.ink; ctx.lineWidth = 1; ctx.globalAlpha = 0.5;
    line(ctx, xc, box.y, xc, yAx);
    ctx.globalAlpha = 1;
    for (const c of P.curves) {
      if (c.static || c.faint) continue;
      const y = Y(c.axis || 0, c.f(tNow));
      if (y < box.y - 6 || y > yAx + 6) continue;
      ctx.fillStyle = C.bg; ctx.beginPath(); ctx.arc(xc, y, 4.2, 0, TWO_PI); ctx.fill();
      dot(ctx, xc, y, 3, c.color);
    }
    if (P.tag) {
      const right = xc > box.x + box.w - 70;
      text(ctx, P.tag, xc + (right ? -5 : 5), box.y + 11, {px: 11, color: C.ink, align: right ? "right" : "left", weight: 500});
    }
    return {X, Y};
  }

  function plotBox(W, dual, top) {
    const left = 54, right = dual ? 54 : 18;
    const y = (top || SCH) + 28;
    return {x: left, y, w: Math.max(60, W - left - right), h: H - y - 40};
  }

  function drawPlots(ctx, W, M, t, C) {
    const sc = M.scene, at0 = t === 0 && !M.periodic;
    const tag = at0 ? "t = 0⁻" : "t = " + fmtT(M, t);
    if (sc === "rc" || sc === "rl") {
      const m = M.m;
      const box = plotBox(W, true);
      const marks = [0, 1, 2, 3, 4, 5].map((k) => ({t: k * m.tau, label: k === 0 ? "" : (k === 1 ? "" : k) + "τ"}));
      const isRC = sc === "rc";
      const P = isRC
        ? {axes: [{name: "v_C", unit: "V", color: C.series[0]}, {name: "i", unit: "A", color: C.series[1]}],
          curves: [{ys: M.ys.v, f: m.v, axis: 0, color: C.series[0], width: 2.4},
            {ys: M.ys.i, f: m.i, axis: 1, color: C.series[1], width: 1.8, jumpFrom: M.i0m}],
          hlines: [{axis: 0, y: m.vInf, label: "v_C(∞) = " + fmtEng(m.vInf, "V", {trim: true}), color: C.series[0]}]}
        : {axes: [{name: "i_L", unit: "A", color: C.series[1]}, {name: "v_L", unit: "V", color: C.series[2]}],
          curves: [{ys: M.ys.i, f: m.i, axis: 0, color: C.series[1], width: 2.4},
            {ys: M.ys.vL, f: m.vL, axis: 1, color: C.series[2], width: 1.8, jumpFrom: M.vL0m}],
          hlines: [{axis: 0, y: m.iInf, label: "i_L(∞) = " + fmtEng(m.iInf, "A", {trim: true}), color: C.series[1]}]};
      const map = drawPlot(ctx, box, Object.assign(P, {T: M.duration, M, marks, tNow: t, tag}), C);
      // the 63 % point at t = τ
      const x0 = isRC ? m.v0 : m.i0, xInf = isRC ? m.vInf : m.iInf;
      if (Math.abs(x0 - xInf) > 1e-12 * (Math.abs(x0) + Math.abs(xInf))) {
        const f = isRC ? m.v : m.i, px = map.X(m.tau), py = map.Y(0, f(m.tau));
        dot(ctx, px, py, 3.2, C.accent);
        text(ctx, "63% at τ", px + 6, py + (xInf > x0 ? 14 : -7), {px: 11, color: C.accent, weight: 600});
      }
      return;
    }
    if (sc === "rlc") {
      const m = M.m;
      const box = plotBox(W, true);
      const curves = [];
      if (m.regime === "underdamped" && m.D3 > 0) {
        const up = (tt) => m.Vs + m.D3 * Math.exp(-m.alpha * tt), dn = (tt) => m.Vs - m.D3 * Math.exp(-m.alpha * tt);
        curves.push({ys: sampleFn(M.ts, up), f: up, axis: 0, color: C.series[0], width: 1, dash: [3, 4], faint: true},
          {ys: sampleFn(M.ts, dn), f: dn, axis: 0, color: C.series[0], width: 1, dash: [3, 4], faint: true});
      }
      curves.push({ys: M.ys.v, f: m.v, axis: 0, color: C.series[0], width: 2.4}, {ys: M.ys.i, f: m.i, axis: 1, color: C.series[1], width: 1.8});
      const map = drawPlot(ctx, box, {T: M.duration, M, tNow: t, tag,
        axes: [{name: "v_C", unit: "V", color: C.series[0]}, {name: "i_L", unit: "A", color: C.series[1]}],
        curves, hlines: [{axis: 0, y: m.Vs, label: "v_C(∞) = V_s = " + fmtEng(m.Vs, "V", {trim: true}), color: C.series[0]}]}, C);
      if (m.regime === "underdamped" && m.D3 > 0) {
        const tt = Math.min(M.duration * 0.16, 1.2 / m.alpha);
        text(ctx, "envelope ±D_3e^(" + MINUS + "αt)", map.X(tt) + 4, map.Y(0, m.Vs + m.D3 * Math.exp(-m.alpha * tt)) - 4, {px: 10, color: C.series[0]});
      }
      return;
    }
    if (sc === "damping") {
      const box = plotBox(W, false);
      const cols = [C.series[0], C.series[2], C.series[1]];
      const names = ["overdamped", "critical", "underdamped"];
      drawPlot(ctx, box, {T: M.duration, M, tNow: t, tag,
        axes: [{name: "v_C", unit: "V", color: C.ink}],
        curves: M.ms.map((m, j) => ({ys: M.vs[j], f: m.v, axis: 0, color: cols[j], width: 2.2})),
        hlines: [{axis: 0, y: M.p.Vs, label: "v_C(∞) = V_s = " + fmtEng(M.p.Vs, "V", {trim: true}), color: C.ink2}]}, C);
      // legend, right-aligned on the title row; short names when the panel is narrow
      const room = box.w - 50;
      let labs = names, sw = 20;
      const need = (ls, k) => ls.reduce((a, l) => a + richWidth(ctx, l, 11, 500) + k + 12, 0);
      if (need(labs, sw) > room) labs = ["over", "critical", "under"];
      if (need(labs, sw) > room) sw = 0;
      let x = box.x + box.w;
      for (let j = 2; j >= 0; j--) {
        const w = richWidth(ctx, labs[j], 11, 500);
        text(ctx, labs[j], x, box.y - 10, {px: 11, color: cols[j], weight: 500, align: "right"});
        if (sw) { ctx.strokeStyle = cols[j]; ctx.lineWidth = 2.4; line(ctx, x - w - sw, box.y - 14, x - w - 5, box.y - 14); }
        x -= w + sw + 12;
      }
      return;
    }
    // phasor: rotating phasors on the left, waves on the right
    const m = M.m;
    const narrow = W < 520, pad = narrow ? 38 : 50;
    const bandTop = SCH + 6, size = Math.min(H - bandTop - 26, W * (narrow ? 0.4 : 0.36));
    drawPhasors(ctx, {x: 6, y: bandTop, s: size}, m, t, C);
    const left = 6 + size + pad;
    const box = {x: left, y: SCH + 28, w: Math.max(60, W - left - pad), h: H - SCH - 28 - 40};
    const map = drawPlot(ctx, box, {T: M.duration, M, tNow: t,
      axes: [{name: "v", unit: "V", color: C.series[0]}, {name: "i", unit: "A", color: C.series[1]}],
      curves: [{ys: M.ys.v, f: m.v, axis: 0, color: C.series[0], width: 2.2}, {ys: M.ys.i, f: m.i, axis: 1, color: C.series[1], width: 2.2}]}, C);
    // the lag (or lead) between the peaks
    if (Math.abs(m.theta) > 0.5 * DEG) {
      const tv0 = (((-m.phi) % TWO_PI) + TWO_PI) % TWO_PI / m.w;
      let tv = tv0, best = Infinity;
      for (let k = -1; k <= 2; k++) {              // the v peak (and its i peak) nearest the middle of the plot
        const a = tv0 + k * m.T, b = a + m.theta / m.w;
        if (Math.min(a, b) < 0 || Math.max(a, b) > M.duration) continue;
        const d = Math.abs((a + b) / 2 - M.duration / 2);
        if (d < best) { best = d; tv = a; }
      }
      const ti = tv + m.theta / m.w;
      const yb = Math.min(map.Y(0, m.Vm), map.Y(1, m.Im)) - 12;
      ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
      ctx.strokeStyle = C.series[0]; line(ctx, map.X(tv), map.Y(0, m.Vm), map.X(tv), yb);
      ctx.strokeStyle = C.series[1]; line(ctx, map.X(ti), map.Y(1, m.Im), map.X(ti), yb);
      ctx.setLineDash([]);
      ctx.strokeStyle = C.ink; line(ctx, map.X(tv), yb, map.X(ti), yb);
      const lab = (m.lags ? "i lags by " : "i leads by ") + fmtDeg(Math.abs(m.theta));
      text(ctx, lab, (map.X(tv) + map.X(ti)) / 2, yb - 4, {px: 10, color: C.ink, align: "center", weight: 500});
    }
  }

  function drawPhasors(ctx, b, m, t, C) {
    const cx = b.x + b.s / 2, cy = b.y + b.s / 2 + 4, R0 = b.s * 0.36, RI = R0 * 0.72;
    const vCol = C.series[0], iCol = C.series[1];
    ctx.strokeStyle = C.line; ctx.lineWidth = 1;
    line(ctx, cx - R0 - 10, cy, cx + R0 + 10, cy);
    line(ctx, cx, cy + R0 + 10, cx, cy - R0 - 10);
    text(ctx, "Re", cx + R0 + 10, cy - 4, {px: 10, color: C.ink2, align: "right"});
    text(ctx, "Im", cx + 4, cy - R0 - 2, {px: 10, color: C.ink2});
    ctx.setLineDash([2, 4]);
    ctx.strokeStyle = vCol; ctx.globalAlpha = 0.35; ctx.beginPath(); ctx.arc(cx, cy, R0, 0, TWO_PI); ctx.stroke();
    ctx.strokeStyle = iCol; ctx.beginPath(); ctx.arc(cx, cy, RI, 0, TWO_PI); ctx.stroke();
    ctx.globalAlpha = 1; ctx.setLineDash([]);
    const aV = m.w * t + m.phi, aI = aV - m.theta;
    const tips = [[aV, R0, vCol, "V"], [aI, RI, iCol, "I"]];
    for (const [a, r, col] of tips) {     // projections on Re = the instantaneous value
      const x = cx + r * Math.cos(a), y = cy - r * Math.sin(a);
      ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.setLineDash([2, 3]); line(ctx, x, y, x, cy); ctx.setLineDash([]);
      dot(ctx, x, cy, 3.4, col);
    }
    if (Math.abs(m.theta) > 0.5 * DEG) {
      const lo = m.theta > 0 ? aI : aV;
      ctx.strokeStyle = C.ink; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(cx, cy, 16, -lo, -(lo + Math.abs(m.theta)), true); ctx.stroke();
      const mid = lo + Math.abs(m.theta) / 2;
      text(ctx, "θ", cx + 26 * Math.cos(mid), cy - 26 * Math.sin(mid) + 4, {px: 11, color: C.ink, align: "center"});
    }
    for (const [a, r, col, name] of tips) {
      const x = cx + r * Math.cos(a), y = cy - r * Math.sin(a);
      ctx.strokeStyle = col; ctx.lineWidth = 2.4; line(ctx, cx, cy, x, y);
      arrowHead(ctx, x, y, -a, 7, col);
      text(ctx, name, cx + (r + 11) * Math.cos(a), cy - (r + 11) * Math.sin(a) + 4, {px: 12, color: col, align: "center", weight: 700});
    }
    const l1 = "phasors turn at ω", l2 = "shadow on Re = v(t), i(t)";
    text(ctx, l1, cx, b.y + b.s + 6, {px: fitPx(ctx, l1, 10, b.s + 4), color: C.ink2, align: "center"});
    text(ctx, l2, cx, b.y + b.s + 18, {px: fitPx(ctx, l2, 10, b.s + 4), color: C.ink2, align: "center"});
    const pi = prefixFor(m.Im);
    const ph = "V = " + fmtNum(m.Vm, 3) + "∠" + fmtDeg(m.phi) + " V · I = " + fmtNum(m.Im / pi[0], 3) + "∠" + fmtDeg(m.phi - m.theta) + " " + pi[1] + "A";
    text(ctx, ph, cx, b.y + 10, {px: fitPx(ctx, ph, 10, b.s + 4), color: C.ink2, align: "center"});
  }

  function render(ctx, W, M, t, C, reduced, phases) {
    ctx.save();
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    if (M.scene === "damping") drawDamping(ctx, W, M, t, C, reduced, phases);
    else drawLoop(ctx, W, M, t, C, reduced, phases);
    ctx.strokeStyle = C.line; ctx.lineWidth = 1; line(ctx, 8, SCH + 2, W - 8, SCH + 2);
    drawPlots(ctx, W, M, t, C);
    ctx.restore();
  }

  // ------------------------------------------------------------------------------------------------- instances
  function create(host, spec, opts) {
    const res = validate(spec);
    if (res.errors.length) throw new Error("circuits sim: " + res.errors.join(" "));
    opts = opts || {};
    const colors = mergeColors(opts.colors);
    const reduced = !!opts.reducedMotion;
    const doc = (host && host.ownerDocument) || G.document;
    let canvas = null, ctx = null, ro = null, cssW = 0, lastLabel = "";
    let cur = res.spec, M = buildModel(cur), tSI = 0, destroyed = false;
    // Dot offsets (px) along each loop. They follow charge × K, but each frame's step is capped below half the dot
    // spacing, so fast play or a long frame can never alias into dots that seem to run against the current.
    let phases = [0, 0, 0];
    const syncPhases = () => { phases = loopCharges(M, tSI).map((q) => q * M.K); };

    if (doc && typeof doc.createElement === "function") {
      canvas = doc.createElement("canvas");
      if (canvas.style) { canvas.style.display = "block"; canvas.style.width = "100%"; canvas.style.height = H + "px"; }
      if (typeof canvas.setAttribute === "function") canvas.setAttribute("role", "img");
      if (host && typeof host.appendChild === "function") host.appendChild(canvas);
      ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    }

    function measure() {
      if (!canvas) return false;
      let w = (host && host.clientWidth) || 0;
      if (!w && host && typeof host.getBoundingClientRect === "function") w = host.getBoundingClientRect().width || 0;
      w = Math.max(260, Math.round(w || 480));
      const dpr = G.devicePixelRatio || 1;
      const changed = w !== cssW;
      cssW = w;
      if (changed || canvas.width !== Math.round(w * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(H * dpr);
      }
      if (ctx && typeof ctx.setTransform === "function") ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return changed;
    }
    function draw() {
      if (destroyed || !ctx) return;
      measure();
      render(ctx, cssW, M, tSI, colors, reduced, phases);
      const label = caption(M, tSI);
      if (label !== lastLabel && canvas && typeof canvas.setAttribute === "function") { canvas.setAttribute("aria-label", label); lastLabel = label; }
    }
    if (canvas && typeof G.ResizeObserver === "function" && host) {
      ro = new G.ResizeObserver(() => { if (!destroyed) draw(); });
      ro.observe(host);
    }

    const inst = {
      engine: "circuits",
      get scene() { return cur.scene; },
      get duration() { return M.duration * M.tScale; },
      get time() { return tSI * M.tScale; },
      set time(v) { inst.seek(v); },
      get timeUnit() { return M.timeUnit; },
      get spec() { return Object.assign({}, cur); },
      get loops() { return !!M.periodic; },
      advance(dtWall, speed) {
        if (destroyed) return;
        let dt = Number(dtWall);
        if (!(dt > 0)) dt = 0;
        dt = Math.min(dt, 0.25);                          // a background tab must not jump the sim
        let sp = speed === undefined ? 1 : Number(speed);
        if (!Number.isFinite(sp)) sp = 1;
        const t0 = tSI;
        tSI += dt * sp * M.rate;
        if (M.periodic) { tSI %= M.duration; if (tSI < 0) tSI += M.duration; }   // AC steady state repeats exactly
        else tSI = clamp(tSI, 0, M.duration);
        // (AC: q is periodic and the run is two whole periods, so q(t1) − q(t0) is right across a wrap too)
        const q0 = loopCharges(M, t0), q1 = loopCharges(M, tSI);
        phases = q1.map((q, j) => phases[j] + clamp((q - q0[j]) * M.K, -MAX_DOT_STEP, MAX_DOT_STEP));
        draw();
      },
      seek(t) {
        if (destroyed) return;
        const v = Number(t);
        tSI = Number.isFinite(v) ? clamp(v / M.tScale, 0, M.duration) : 0;
        syncPhases();
        draw();
      },
      reset() { if (destroyed) return; tSI = 0; syncPhases(); draw(); },
      readouts() { return readouts(M, tSI); },
      caption() { return caption(M, tSI); },
      setParam(key, value) {
        const next = key === "scene" ? {engine: "circuits", scene: value} : Object.assign({}, cur, {[key]: value});
        const r = validate(next);
        if (r.errors.length) return {errors: r.errors};
        const frac = M.duration > 0 ? tSI / M.duration : 0;
        cur = r.spec;
        M = buildModel(cur);
        tSI = clamp(frac, 0, 1) * M.duration;
        syncPhases();
        draw();
        return {errors: []};
      },
      redraw() { draw(); },
      get dotOffsets() { return phases.slice(); },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        if (ro) ro.disconnect();
        if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
        else if (canvas && host && typeof host.removeChild === "function") { try { host.removeChild(canvas); } catch (e) { /* not attached */ } }
        canvas = null; ctx = null;
      },
    };
    draw();
    return inst;
  }

  // --------------------------------------------------------------------------------------------------- presets
  // Keywords are lower-case words from the CIRC 101 roadmap concept titles (L9–L14, Ch 7–8) so the picker can match.
  const presets = [
    {id: "rc-charge", title: "RC charging: 12 V, 10 kΩ, 1 µF (τ = 10 ms)",
      spec: {engine: "circuits", scene: "rc", Vs: 12, R: 10, C: 1, v0: 0, mode: "charge"},
      keywords: ["rc", "capacitor", "capacitors", "charging", "step", "response", "time", "constant", "tau", "first-order", "exponential"]},
    {id: "rc-discharge", title: "RC discharge (natural response): v_C = 12e^(−t/τ) V",
      spec: {engine: "circuits", scene: "rc", Vs: 12, R: 10, C: 1, v0: 12, mode: "discharge"},
      keywords: ["rc", "discharge", "discharging", "natural", "response", "capacitor", "time", "constant"]},
    {id: "rc-switch-sources", title: "Switching sources: v_C from 4 V to 12 V",
      spec: {engine: "circuits", scene: "rc", Vs: 12, R: 10, C: 1, v0: 4, mode: "charge"},
      keywords: ["switching", "sources", "initial", "condition", "rc", "thevenin", "step", "response"]},
    {id: "rc-network", title: "Reduced RC network: 10 kΩ with 4 µF (τ = 40 ms)",
      spec: {engine: "circuits", scene: "rc", Vs: 10, R: 10, C: 4, v0: 0, mode: "charge"},
      keywords: ["series", "parallel", "capacitors", "equivalent", "rc", "time", "constant"]},
    {id: "rl-rise", title: "RL current rise: 12 V, 100 Ω, 200 mH (τ = 2 ms)",
      spec: {engine: "circuits", scene: "rl", Vs: 12, R: 100, L: 200, i0: 0, mode: "rise"},
      keywords: ["rl", "inductor", "inductors", "current", "response", "step", "time", "constant", "first-order"]},
    {id: "rl-decay", title: "RL decay: source switched out, i_L → 0",
      spec: {engine: "circuits", scene: "rl", Vs: 12, R: 100, L: 200, i0: 120, mode: "decay"},
      keywords: ["rl", "inductor", "decay", "natural", "response", "energy", "time", "constant"]},
    {id: "rl-switch", title: "RL after a switch: i_L = 2 + 3e^(−t/τ) mA",
      spec: {engine: "circuits", scene: "rl", Vs: 10, R: 5000, L: 10000, i0: 5, mode: "rise"},
      keywords: ["rl", "switching", "norton", "inductor", "initial", "condition", "response"]},
    {id: "rlc-under", title: "Series RLC underdamped: 12 V, 20 Ω, 1 H, 2.5 mF",
      spec: {engine: "circuits", scene: "rlc", Vs: 12, R: 20, L: 1, C: 2.5, v0: 0, i0: 0},
      keywords: ["series", "rlc", "underdamped", "second-order", "oscillation", "envelope", "damping", "response"]},
    {id: "rlc-over", title: "Series RLC overdamped: R = 50 Ω (12 − 16e^(−10t) + 4e^(−40t) V)",
      spec: {engine: "circuits", scene: "rlc", Vs: 12, R: 50, L: 1, C: 2.5, v0: 0, i0: 0},
      keywords: ["series", "rlc", "overdamped", "second-order", "characteristic", "roots", "response"]},
    {id: "rlc-critical", title: "Series RLC critically damped: R = 40 Ω = 2√(L/C)",
      spec: {engine: "circuits", scene: "rlc", Vs: 12, R: 40, L: 1, C: 2.5, v0: 0, i0: 0},
      keywords: ["series", "rlc", "critically", "damped", "critical", "second-order", "response"]},
    {id: "rlc-l13-over", title: "L13 overdamped example: 16 V, 64 Ω, 0.8 H, 2 mF",
      spec: {engine: "circuits", scene: "rlc", Vs: 16, R: 64, L: 0.8, C: 2, v0: 0, i0: 0},
      keywords: ["overdamped", "series", "rlc", "example", "second-order"]},
    {id: "rlc-l13-under", title: "L13 underdamped example: 24 V, 12 Ω, 0.3 H, 0.72 mF",
      spec: {engine: "circuits", scene: "rlc", Vs: 24, R: 12, L: 0.3, C: 0.72, v0: 0, i0: 0},
      keywords: ["underdamped", "series", "rlc", "example", "envelope", "physical", "picture"]},
    {id: "rlc-sheet-under", title: "Cheat-sheet example: 10 V, 6 Ω, 1 H, 40 mF (α = 3, ω_d = 4)",
      spec: {engine: "circuits", scene: "rlc", Vs: 10, R: 6, L: 1, C: 40, v0: 0, i0: 0},
      keywords: ["underdamped", "series", "rlc", "second-order", "response"]},
    {id: "rlc-roots", title: "Series RLC with s = −1, −4: 1 V, 5 Ω, 1 H, 0.25 F",
      spec: {engine: "circuits", scene: "rlc", Vs: 1, R: 5, L: 1, C: 250, v0: 0, i0: 0},
      keywords: ["overdamped", "characteristic", "polynomial", "roots", "series", "rlc", "second-order"]},
    {id: "rlc-initial", title: "Series RLC with stored energy: v_C(0) = −6 V, i_L(0) = 0.2 A",
      spec: {engine: "circuits", scene: "rlc", Vs: 12, R: 20, L: 1, C: 2.5, v0: -6, i0: 0.2},
      keywords: ["initial", "conditions", "series", "rlc", "transient", "steady", "state", "general", "solution"]},
    {id: "damping-compare", title: "Over vs critical vs underdamped (same L, C)",
      spec: {engine: "circuits", scene: "damping", Vs: 12, L: 1, C: 2.5, k: 2.5},
      keywords: ["damping", "regimes", "overdamped", "critically", "damped", "underdamped", "series", "rlc", "compare"]},
    {id: "phasor-rl", title: "Phasors, series R + L: current lags by 45°",
      spec: {engine: "circuits", scene: "phasor", Vm: 10, w: 1000, phi: 0, R: 100, load: "RL", L: 100},
      keywords: ["phasor", "phasors", "sinusoidal", "signals", "domain", "impedance", "inductor", "lag", "ac", "average", "power"]},
    {id: "phasor-rc", title: "Phasors, series R + C: current leads by 45°",
      spec: {engine: "circuits", scene: "phasor", Vm: 10, w: 1000, phi: 0, R: 100, load: "RC", C: 10},
      keywords: ["phasor", "phasors", "sinusoidal", "signals", "domain", "impedance", "capacitor", "lead", "ac", "average", "power"]},
  ];

  // public scene schema (no internals)
  const scenes = {};
  for (const k of Object.keys(SCENES)) {
    scenes[k] = {title: SCENES[k].title, params: {}};
    for (const [p, d] of Object.entries(SCENES[k].params)) scenes[k].params[p] = Object.assign({}, d, d.options ? {options: d.options.slice()} : {});
  }

  const core = {rcModel, rlModel, rlcModel, phasorModel, classify, classifySeries, CRIT_TOL, toSI, buildModel,
    fmtEng, fmtNum, rlcFormula, pickTimeUnit, readouts, caption, WALL};

  const engine = {title: "Circuits", scenes, validate, create, presets, core};
  G.SimEngines = G.SimEngines || {};
  G.SimEngines.circuits = engine;
  if (typeof module === "object" && module && module.exports) module.exports = engine;
})();
