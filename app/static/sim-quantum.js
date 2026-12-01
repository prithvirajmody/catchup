// "Quantum, one dimension" engine for the Simulation room (docs/simulation-room.md). PHYS 201 L12–L21.
//
// Registers globalThis.SimEngines.quantum = {title, scenes, validate, create, presets, core}.
// The player drives an instance through advance/seek/reset/readouts/caption/setParam/destroy.
// Spec: {"engine": "quantum", "scene": "barrier", "V0": 5, "L": 0.2, "E": 4, "sigma": 1}. Missing values get defaults.
//
// Units are eV, nm, fs and the electron mass: ħ = 0.6582119569 eV·fs, ħ²/2m = 0.0380998 eV·nm².
// The physics is in `core` (pure functions, no DOM) so node tests can check it against the course formula sheet:
//   box         ψₙ = √(2/L) sin(nπx/L), Eₙ = n²π²ħ²/2mL², Ψ = Σ Cₙψₙ e^{−iEₙt/ħ} (exact)
//   well        finite square well: bound states from a finite-element Hamiltonian (symmetric tridiagonal on a mesh
//               that is uniform in the well and stretches outside), eigenvalues by Sturm-sequence bisection,
//               eigenvectors by inverse iteration
//   step        Gaussian packet on a step: split-step Fourier (radix-2 FFT below) with absorbing edges whose take is
//               booked as R (left) or T (right)
//   barrier     the same on a rectangular barrier; T compared with the sheet's sinh²/sin² formula, averaged over the
//               packet's spread of energies
//   packet      free Gaussian, propagated exactly in k space (one FFT per frame, no time-step error)
//   oscillator  Hermite functions, Eₙ = (n + ½)ħω, superpositions and coherent states (exact)
// Every frame is checked before it is drawn (norm within 1e-3, energies from the formulas); a failed check shows a
// message instead of a picture.
(function () {
  "use strict";
  const root = typeof globalThis !== "undefined" ? globalThis : this;

  const HBAR = 0.6582119569;                 // eV·fs
  const H2M = 0.0380998;                     // ħ²/2m for the electron, eV·nm²
  const MASS = HBAR * HBAR / (2 * H2M);      // electron mass in eV·fs²/nm²
  const TWO_PI = 2 * Math.PI;
  const N_LIMIT = 8192;                      // the finest grid validate accepts (free packet: one FFT per frame)
  const N_LIMIT_STEPPED = 4096;              // time-stepped scenes (step, barrier): many FFTs per frame
  const NORM_TOL = 1e-3;

  // ───────────────────────── formatting ─────────────────────────
  const SUPS = {"-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹"};
  const SUBS = "₀₁₂₃₄₅₆₇₈₉";
  const sub = n => String(n).split("").map(d => SUBS[+d] || d).join("");

  function fmt(v, sig = 3) {
    if (!Number.isFinite(v)) return "—";
    if (v === 0) return "0";
    const a = Math.abs(v);
    if (a < 1e-3 || a >= 1e5) {
      const [m, e] = v.toExponential(Math.max(0, sig - 1)).split("e");
      return `${m}×10${String(Number(e)).split("").map(ch => SUPS[ch] || ch).join("")}`;
    }
    if (a >= Math.pow(10, sig)) return String(Math.round(v));
    return String(Number(v.toPrecision(sig)));
  }
  const fmtFixed = (v, d) => (Math.abs(v) < 0.5 * Math.pow(10, -d) ? 0 : v).toFixed(d);

  // ───────────────────────── FFT (radix 2, in place) ─────────────────────────
  const fftPlans = new Map();
  function fftPlan(N) {
    let plan = fftPlans.get(N);
    if (plan) return plan;
    const bits = Math.round(Math.log2(N));
    if (N < 2 || (1 << bits) !== N) throw new Error(`FFT size ${N} is not a power of 2`);
    const cos = new Float64Array(N / 2), sin = new Float64Array(N / 2), rev = new Uint32Array(N);
    for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(TWO_PI * i / N); sin[i] = Math.sin(TWO_PI * i / N); }
    for (let i = 0; i < N; i++) {
      let r = 0;
      for (let b = 0, x = i; b < bits; b++, x >>= 1) r = (r << 1) | (x & 1);
      rev[i] = r;
    }
    plan = {cos, sin, rev};
    fftPlans.set(N, plan);
    return plan;
  }

  // Forward: X_k = Σ x_n e^{−2πikn/N}. Inverse (inverse = true) uses e^{+2πikn/N} and divides by N unless noScale.
  function fft(re, im, inverse, noScale) {
    const N = re.length, {cos, sin, rev} = fftPlan(N);
    for (let i = 0; i < N; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sgn = inverse ? 1 : -1;
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1, stride = N / size;
      for (let start = 0; start < N; start += size) {
        for (let j = 0, k = 0; j < half; j++, k += stride) {
          const wr = cos[k], wi = sgn * sin[k];
          const a = start + j, b = a + half;
          const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
    if (inverse && !noScale) {
      const s = 1 / N;
      for (let i = 0; i < N; i++) { re[i] *= s; im[i] *= s; }
    }
  }

  // Angular wavenumber of FFT bin j on a grid of N points spaced dx.
  const fftK = (j, N, dx) => TWO_PI * (j < N / 2 ? j : j - N) / (N * dx);

  // ───────────────────────── symmetric tridiagonal eigenproblems ─────────────────────────
  // Number of eigenvalues below x (Sturm sequence). d: diagonal, e2: squared off-diagonal.
  function sturmCount(d, e2, x) {
    const n = d.length;
    let count = 0, q = d[0] - x;
    if (q < 0) count++;
    for (let i = 1; i < n; i++) {
      if (Math.abs(q) < 1e-300) q = -1e-300;
      q = d[i] - x - e2[i - 1] / q;
      if (q < 0) count++;
    }
    return count;
  }

  // The k-th (0-based, ascending) eigenvalue by bisection inside [lo, hi].
  function kthEigenvalue(d, e2, k, lo, hi) {
    for (let it = 0; it < 200; it++) {
      const mid = 0.5 * (lo + hi);
      if (mid <= lo || mid >= hi || hi - lo <= 1e-14 * Math.max(1, Math.abs(mid))) break;
      if (sturmCount(d, e2, mid) > k) hi = mid; else lo = mid;
    }
    return 0.5 * (lo + hi);
  }

  function gershgorin(d, e) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < d.length; i++) {
      const r = (i > 0 ? Math.abs(e[i - 1]) : 0) + (i < e.length ? Math.abs(e[i]) : 0);
      lo = Math.min(lo, d[i] - r); hi = Math.max(hi, d[i] + r);
    }
    return [lo, hi];
  }

  // Lowest `count` eigenvalues of the symmetric tridiagonal matrix (d, e).
  function tridiagEigenvalues(d, e, count, lo, hi) {
    const e2 = new Float64Array(e.length);
    for (let i = 0; i < e.length; i++) e2[i] = e[i] * e[i];
    if (lo === undefined || hi === undefined) [lo, hi] = gershgorin(d, e);
    const out = [];
    for (let k = 0; k < count; k++) out.push(kthEigenvalue(d, e2, k, k ? out[k - 1] : lo, hi));
    return out;
  }

  // Eigenvector for eigenvalue lam by inverse iteration (LU with partial pivoting, as LAPACK dgttrf/dgtts2).
  function tridiagEigenvector(d, e, lam) {
    const n = d.length;
    const shift = lam + 1e-13 * Math.max(1, Math.abs(lam));
    const dd = new Float64Array(n), dl = new Float64Array(n), du = new Float64Array(n), du2 = new Float64Array(n);
    const piv = new Uint8Array(n);
    for (let i = 0; i < n; i++) { dd[i] = d[i] - shift; if (i < n - 1) { dl[i] = e[i]; du[i] = e[i]; } }
    for (let i = 0; i < n - 1; i++) {
      if (Math.abs(dd[i]) >= Math.abs(dl[i])) {
        if (dd[i] === 0) dd[i] = 1e-300;
        const f = dl[i] / dd[i];
        dl[i] = f; dd[i + 1] -= f * du[i]; du2[i] = 0; piv[i] = 0;
      } else {
        const f = dd[i] / dl[i];
        dd[i] = dl[i]; dl[i] = f;
        const t = du[i]; du[i] = dd[i + 1]; dd[i + 1] = t - f * dd[i + 1];
        if (i < n - 2) { du2[i] = du[i + 1]; du[i + 1] = -f * du[i + 1]; }
        piv[i] = 1;
      }
    }
    if (dd[n - 1] === 0) dd[n - 1] = 1e-300;
    const b = new Float64Array(n);
    for (let i = 0; i < n; i++) b[i] = 1 + 0.5 * Math.sin(1.7 * i + 0.3);   // no symmetry, so odd states are reached too
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < n - 1; i++) {
        if (piv[i]) { const t = b[i]; b[i] = b[i + 1]; b[i + 1] = t - dl[i] * b[i]; }
        else b[i + 1] -= dl[i] * b[i];
      }
      b[n - 1] /= dd[n - 1];
      if (n > 1) b[n - 2] = (b[n - 2] - du[n - 2] * b[n - 1]) / dd[n - 2];
      for (let i = n - 3; i >= 0; i--) b[i] = (b[i] - du[i] * b[i + 1] - du2[i] * b[i + 2]) / dd[i];
      let s = 0;
      for (let i = 0; i < n; i++) s += b[i] * b[i];
      s = 1 / Math.sqrt(s);
      for (let i = 0; i < n; i++) b[i] *= s;
    }
    return b;
  }

  // ───────────────────────── infinite well (box) ─────────────────────────
  const boxEnergy = (n, L) => n * n * Math.PI * Math.PI * H2M / (L * L);   // n²π²ħ²/2mL²
  const boxPsi = (n, L, x) => (x <= 0 || x >= L) ? 0 : Math.sqrt(2 / L) * Math.sin(n * Math.PI * x / L);

  // ───────────────────────── finite square well ─────────────────────────
  // V = 0 for |x| < a/2, V0 outside (the course's convention: energies measured from the bottom of the well).
  // Analytic roots: z = ka/2, z0 = (a/2)√(2mV0)/ħ; even z tan z = √(z0² − z²), odd −z cot z = √(z0² − z²).
  function finiteWellAnalytic(V0, a) {
    const z0 = 0.5 * a * Math.sqrt(V0 / H2M);
    const out = [];
    const root = (f, lo, hi) => {
      let flo = f(lo);
      for (let i = 0; i < 200; i++) {
        const mid = 0.5 * (lo + hi);
        if (mid <= lo || mid >= hi) break;
        const fm = f(mid);
        if ((fm < 0) === (flo < 0)) { lo = mid; flo = fm; } else hi = mid;
      }
      return 0.5 * (lo + hi);
    };
    for (let j = 0; j * Math.PI < z0; j++) {
      const lo = j * Math.PI, hi = Math.min(j * Math.PI + Math.PI / 2 - 1e-15, z0);
      out.push(root(z => z * Math.tan(z) - Math.sqrt(Math.max(0, z0 * z0 - z * z)), lo, hi));
      if (j * Math.PI + Math.PI / 2 < z0) {
        const lo2 = j * Math.PI + Math.PI / 2 + 1e-15, hi2 = Math.min((j + 1) * Math.PI - 1e-15, z0);
        out.push(root(z => -z / Math.tan(z) - Math.sqrt(Math.max(0, z0 * z0 - z * z)), lo2, hi2));
      }
    }
    return out.sort((p, q) => p - q).map(z => H2M * Math.pow(2 * z / a, 2));
  }

  // Mesh nodes: uniform spacing h in the well (its edges are nodes), stretching by 2% per node outside.
  function wellMesh(V0, a) {
    const kV = Math.sqrt(V0 / H2M);
    let h = Math.min(a / 80, 0.04 / kV);
    const m = Math.ceil(a / h - 1e-9);
    h = a / m;
    const right = [];
    let x = a / 2;
    const nb = Math.max(8, Math.ceil(Math.min(3 / kV, 0.5 * a) / h));
    for (let i = 0; i < nb; i++) { x += h; right.push(x); }
    const xOut = a / 2 + Math.max(60, 12 * a);
    let step = h;
    while (x < xOut) { step *= 1.02; x += step; right.push(x); }
    const xs = new Float64Array(2 * right.length + m + 1);
    let k = 0;
    for (let i = right.length - 1; i >= 0; i--) xs[k++] = -right[i];
    for (let j = 0; j <= m; j++) xs[k++] = -a / 2 + j * h;
    for (let i = 0; i < right.length; i++) xs[k++] = right[i];
    return xs;
  }

  // Linear finite elements with a lumped mass matrix W: K y = E W y with K symmetric tridiagonal, turned into the
  // symmetric tridiagonal A = W^{-1/2} K W^{-1/2}. On a uniform mesh A is the usual three-point Hamiltonian
  // −(ħ²/2m)(ψ₊ − 2ψ + ψ₋)/h² + Vψ. Ends are hard walls far outside (ψ = 0).
  function meshHamiltonian(xs, Vfn) {
    const M = xs.length, n = M - 2;
    const d = new Float64Array(n), e = new Float64Array(n - 1), w = new Float64Array(n);
    for (let i = 1; i <= n; i++) {
      const hl = xs[i] - xs[i - 1], hr = xs[i + 1] - xs[i];
      const Vl = Vfn(0.5 * (xs[i] + xs[i - 1])), Vr = Vfn(0.5 * (xs[i] + xs[i + 1]));
      w[i - 1] = 0.5 * (hl + hr);
      d[i - 1] = (H2M * (1 / hl + 1 / hr) + 0.5 * (Vl * hl + Vr * hr)) / w[i - 1];
    }
    for (let i = 1; i < n; i++) e[i - 1] = -H2M / (xs[i + 1] - xs[i]) / Math.sqrt(w[i - 1] * w[i]);
    return {d, e, w, x: xs.subarray(1, M - 1)};
  }

  const wellCache = new Map();
  function finiteWellNumeric(V0, a) {
    const key = `${V0}|${a}`;
    if (wellCache.has(key)) return wellCache.get(key);
    const xs = wellMesh(V0, a);
    const H = meshHamiltonian(xs, x => (Math.abs(x) < a / 2 ? 0 : V0));
    const e2 = new Float64Array(H.e.length);
    for (let i = 0; i < e2.length; i++) e2[i] = H.e[i] * H.e[i];
    const count = sturmCount(H.d, e2, V0);
    const E = [];
    for (let k = 0; k < count; k++) E.push(kthEigenvalue(H.d, e2, k, k ? E[k - 1] : 0, V0));
    const psiCache = new Map();
    const edge = H.x.findIndex(x => x >= -a / 2 - 1e-12);
    const res = {
      V0, a, count, E, x: H.x,
      delta: E.map(En => Math.sqrt(H2M / (V0 - En))),           // ħ/√(2m(V0 − E))
      psi(k) {                                                   // normalised: Σ wᵢψᵢ² = ∫ψ² dx = 1
        if (!psiCache.has(k)) {
          const z = tridiagEigenvector(H.d, H.e, E[k]);
          const y = new Float64Array(z.length);
          for (let i = 0; i < z.length; i++) y[i] = z[i] / Math.sqrt(H.w[i]);
          if (y[edge] < 0) for (let i = 0; i < y.length; i++) y[i] = -y[i];   // left lobe positive, like sin(nπx/L)
          psiCache.set(k, y);
        }
        return psiCache.get(k);
      },
      weights: H.w,
    };
    if (wellCache.size > 40) wellCache.clear();
    wellCache.set(key, res);
    return res;
  }

  // ───────────────────────── harmonic oscillator ─────────────────────────
  const oscX0 = hw => Math.sqrt(2 * H2M / hw);                    // √(ħ/mω), nm
  // Three-point finite-difference eigenvalues on a uniform grid; used to check Eₙ = (n + ½)ħω.
  function oscillatorNumericLevels(hw, count) {
    const x0 = oscX0(hw), h = x0 / 100;
    const X = x0 * (Math.sqrt(2 * count + 1) + 8);
    const n = 2 * Math.ceil(X / h) + 1;
    const d = new Float64Array(n), e = new Float64Array(n - 1).fill(-H2M / (h * h));
    for (let i = 0; i < n; i++) {
      const x = (i - (n - 1) / 2) * h;
      d[i] = 2 * H2M / (h * h) + hw * hw * x * x / (4 * H2M);    // ½mω²x² = (ħω)²x²/(4ħ²/2m)
    }
    return tridiagEigenvalues(d, e, count, 0, (count + 2) * hw);
  }

  // Normalised Hermite functions ψ₀…ψ_nmax at the points xs (stable three-term recursion).
  function hermiteFunctions(nmax, xs, x0) {
    const out = [];
    const N = xs.length;
    const p0 = new Float64Array(N), c0 = Math.pow(Math.PI, -0.25) / Math.sqrt(x0);
    for (let j = 0; j < N; j++) { const s = xs[j] / x0; p0[j] = c0 * Math.exp(-0.5 * s * s); }
    out.push(p0);
    if (nmax >= 1) {
      const p1 = new Float64Array(N);
      for (let j = 0; j < N; j++) p1[j] = Math.SQRT2 * (xs[j] / x0) * p0[j];
      out.push(p1);
    }
    for (let n = 1; n < nmax; n++) {
      const a = out[n], b = out[n - 1], p = new Float64Array(N);
      const f1 = Math.sqrt(2 / (n + 1)), f2 = Math.sqrt(n / (n + 1));
      for (let j = 0; j < N; j++) p[j] = f1 * (xs[j] / x0) * a[j] - f2 * b[j];
      out.push(p);
    }
    return out;
  }

  // ───────────────────────── scattering formulas ─────────────────────────
  // Course formula sheet, square barrier. Written as T = [1 + V0²L²S²/(4E·ħ²/2m)]⁻¹ with S = sinh(κL)/κL (E < V0)
  // or sin(k₂L)/k₂L (E > V0), which equals T = [1 + V0² sinh²(κL)/(4E(V0 − E))]⁻¹ and the sin² form but has no 0/0 at E = V0.
  function sinhc(z) { return z < 1e-4 ? 1 + z * z / 6 : Math.sinh(z) / z; }
  function sinc(z) { return z < 1e-4 ? 1 - z * z / 6 : Math.sin(z) / z; }
  function barrierT(E, V0, L) {
    if (!(E > 0)) return 0;
    const d = V0 - E;
    const S = d > 0 ? sinhc(Math.sqrt(d / H2M) * L) : d < 0 ? sinc(Math.sqrt(-d / H2M) * L) : 1;
    return 1 / (1 + V0 * V0 * L * L * S * S / (4 * E * H2M));
  }
  // The sheet's own form: T = 4(E/V0)(E/V0 ∓ 1) / [sin²/sinh²(√(2mL²|E − V0|)/ħ) + 4(E/V0)(E/V0 ∓ 1)].
  function barrierTSheet(E, V0, L) {
    const r = E / V0, arg = Math.sqrt(L * L * Math.abs(E - V0) / H2M);
    if (E > V0) { const f = 4 * r * (r - 1); return f / (Math.pow(Math.sin(arg), 2) + f); }
    const f = 4 * r * (1 - r);
    return f / (Math.pow(Math.sinh(arg), 2) + f);
  }
  // Plane wave on a step at x = 0: R = ((k₁ − k₂)/(k₁ + k₂))² for E > V0, 1 for E ≤ V0.
  function stepR(E, V0) {
    if (E <= V0) return 1;
    const k1 = Math.sqrt(E / H2M), k2 = Math.sqrt((E - V0) / H2M);
    return Math.pow((k1 - k2) / (k1 + k2), 2);
  }

  // Numeric transfer matrix through piecewise-constant regions. Vs[0] for x < bounds[0], …, Vs[M] for x > bounds[M−1].
  // Returns {T, R} with the flux factor k_out/k_in.
  function transferMatrix(E, Vs, bounds) {
    const q = Vs.map(V => { const s = (E - V) / H2M; return s >= 0 ? [Math.sqrt(s), 0] : [0, Math.sqrt(-s)]; });
    const mul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
    const div = (a, b) => { const m = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / m, (a[1] * b[0] - a[0] * b[1]) / m]; };
    const expi = (qq, x) => { const r = Math.exp(-qq[1] * x); return [r * Math.cos(qq[0] * x), r * Math.sin(qq[0] * x)]; };
    let A = [1, 0], B = [0, 0];                                   // only an outgoing wave on the far right
    for (let j = bounds.length - 1; j >= 0; j--) {
      const b = bounds[j], qa = q[j], qb = q[j + 1];
      const al2 = mul(A, expi(qb, b)), be2 = mul(B, expi(qb, -b));
      const r = div(qb, qa), p = [1 + r[0], r[1]], m = [1 - r[0], -r[1]];
      const pa = mul(p, al2), mb = mul(m, be2), ma = mul(m, al2), pb = mul(p, be2);
      const al = [0.5 * (pa[0] + mb[0]), 0.5 * (pa[1] + mb[1])], be = [0.5 * (ma[0] + pb[0]), 0.5 * (ma[1] + pb[1])];
      A = mul(al, expi(qa, -b)); B = mul(be, expi(qa, b));
    }
    const a2 = A[0] * A[0] + A[1] * A[1];
    const qL = q[0], qR = q[q.length - 1];
    const T = qR[1] === 0 && qR[0] > 0 ? (qR[0] / qL[0]) / a2 : 0;
    return {T, R: (B[0] * B[0] + B[1] * B[1]) / a2};
  }

  // Average f(E) over a Gaussian packet's spectrum: |φ(k)|² ∝ exp(−(k − k₀)²/2σ_k²), σ_k = 1/2σ, E = ħ²k²/2m, k > 0.
  function spectrumAverage(f, E, sigma) {
    const k0 = Math.sqrt(E / H2M), sk = 1 / (2 * sigma);
    const lo = Math.max(1e-9, k0 - 8 * sk), hi = k0 + 8 * sk, n = 20000, h = (hi - lo) / n;
    let num = 0, den = 0;
    for (let i = 0; i <= n; i++) {
      const k = lo + i * h, w = (i === 0 || i === n) ? 1 : (i % 2 ? 4 : 2);
      const g = w * Math.exp(-(k - k0) * (k - k0) / (2 * sk * sk));
      num += g * f(H2M * k * k); den += g;
    }
    return num / den;
  }

  // ───────────────────────── packet on a step or barrier (split-step Fourier) ─────────────────────────
  const nextPow2 = n => { let p = 1; while (p < n) p *= 2; return p; };

  // Grid, time step and run length for a step (L = 0) or a barrier of width L at 0 < x < L. Cheap: no arrays.
  function planScatter(scene, p) {
    const isStep = scene === "step";
    const V0 = p.V0, E = p.E, s = p.sigma, L = isStep ? 0 : p.L;
    const k0 = Math.sqrt(E / H2M), sk = 1 / (2 * s);
    if (k0 * s < 2) {
      return {errors: [`At E = ${fmt(E)} eV a packet with σ = ${fmt(s)} nm is too narrow: its spread of momenta reaches ` +
        `k < 0, so part of it would start out moving away. Use σ ≥ ${fmt(2 / k0 + 0.005, 2)} nm or E ≥ ${fmt(H2M * Math.pow(2 / s, 2) + 0.005, 2)} eV.`]};
    }
    const kHi = k0 + 4 * sk, kLo = k0 - 4 * sk;
    const ELo = H2M * kLo * kLo;
    const kap = V0 > ELo ? Math.sqrt((V0 - ELo) / H2M) : 0;
    // 15 points per shortest wavelength in the packet (finer than λ/10: measured |ΔR| ≤ 0.002 against the
    // energy-averaged formulas, where λ/10 gave up to 0.008), the decay under the step resolved, ≥ 4 cells per barrier.
    let dxMax = TWO_PI / (15 * kHi);
    if (kap > 0) dxMax = Math.min(dxMax, (isStep ? 1 : 0.5) / kap);   // a step only reflects there; a barrier's T needs it finer
    if (L > 0) dxMax = Math.min(dxMax, L / 4);
    const lam0 = TWO_PI / k0;
    const x0 = -(5 * s + 0.5);                        // packet centre; its tail at the barrier is e^{−12.5}
    const viewL = x0 - 4 * s, viewR = L - x0 + 4 * s;
    const A0 = Math.max(1.5, 1.5 * s, 4 * lam0);      // absorber width on each side, outside the view
    const need = viewR - viewL + 2 * A0;
    const dx = L > 0 ? L / Math.ceil(L / dxMax - 1e-9) : dxMax;   // whole cells across the barrier
    const N = Math.max(512, nextPow2(Math.ceil(need / dx)));
    if (N > N_LIMIT_STEPPED) {
      return {errors: [`This packet needs a grid of ${Math.ceil(need / dx)} points to stay accurate (dx ≤ λ/15 at E = ${fmt(E)} eV ` +
        `across a ${fmt(need, 3)} nm window), more than the ${N_LIMIT_STEPPED} that animate smoothly. Lower E or σ.`]};
    }
    const A = A0 + (N * dx - need) / 2;               // the power-of-two surplus widens the absorbers
    const xLeft = Math.floor((viewL - A0 - (N * dx - need) / 2) / dx) * dx;   // 0 and L fall on cell boundaries
    const vg = 2 * H2M * k0 / HBAR;                    // ħk₀/m
    const vSlow = 2 * H2M * (k0 - 2.5 * sk) / HBAR;
    const tSettle = (-x0 + 2.5 * s) / vSlow;
    const tEnd = Math.max(2.1 * -x0 / vg, tSettle);
    // Time step: phase per step ≤ 0.1 rad at the packet's top energy and at V0, and ≤ 2.5 rad at the grid's Nyquist k
    // (the sharp edges feed high k; a larger Nyquist phase was measured to bias tunneling T by tens of percent).
    const Emax = H2M * kHi * kHi, Enyq = H2M * Math.pow(Math.PI / dx, 2);
    const steps = Math.ceil(tEnd / Math.min(0.1 * HBAR / Math.max(Emax, V0), 2.5 * HBAR / Enyq));
    const dt = tEnd / steps;
    // Compute cap: steps × N log₂N ≤ 1.2e9 is about 5 s of FFTs in total on a laptop, spread over the run.
    const cost = steps * N * Math.log2(N);
    if (cost > 1.2e9) {
      return {errors: [`This run would need ${Math.round(steps / 1000)} 000 time steps on ${N} points, too many to animate smoothly ` +
        `(a slow packet${E < V0 ? " under a tall potential" : ""} takes a long time to arrive and leave). Raise E or lower σ${L > 0 && L / 4 < TWO_PI / (15 * kHi) ? " or widen the barrier" : ""}.`]};
    }
    const wallSeconds = cost > 6e8 ? 15 : 10;        // real seconds for the whole run at speed 1
    return {errors: [], scene, isStep, V0, E, sigma: s, L, k0, sk, x0, N, dx, xLeft, absorber: A, dt, steps, wallSeconds,
      tEnd, tSettle, vg, vSlow, view: [xLeft + A, xLeft + N * dx - A], xSplit: L / 2,
      tArrive: Math.max(0, (-x0 - 3 * s) / vg)};
  }

  function makeScatterSim(plan, options = {}) {
    const absorb = options.absorb !== false;
    const {N, dx, xLeft, V0, L, isStep, k0, sigma, x0, dt} = plan;
    const x = new Float64Array(N), V = new Float64Array(N);
    for (let j = 0; j < N; j++) {
      x[j] = xLeft + (j + 0.5) * dx;
      V[j] = (isStep ? x[j] > 0 : x[j] > 0 && x[j] < L) ? V0 : 0;
    }
    const re = new Float64Array(N), im = new Float64Array(N);
    let nrm = 0;
    for (let j = 0; j < N; j++) {
      const u = x[j] - x0, g = Math.exp(-u * u / (4 * sigma * sigma));
      re[j] = g * Math.cos(k0 * u); im[j] = g * Math.sin(k0 * u);
      nrm += g * g * dx;
    }
    nrm = 1 / Math.sqrt(nrm);
    for (let j = 0; j < N; j++) { re[j] *= nrm; im[j] *= nrm; }
    // Half-step potential phase e^{−iV dt/2ħ}, only where V ≠ 0.
    const vIdx = [];
    for (let j = 0; j < N; j++) if (V[j] !== 0) vIdx.push(j);
    const vI = Uint32Array.from(vIdx), cV = new Float64Array(vI.length), sV = new Float64Array(vI.length);
    for (let q = 0; q < vI.length; q++) { const ph = -V[vI[q]] * dt / (2 * HBAR); cV[q] = Math.cos(ph); sV[q] = Math.sin(ph); }
    // Kinetic phase e^{−iħk²dt/2m}, with the inverse FFT's 1/N folded in.
    const cK = new Float64Array(N), sK = new Float64Array(N);
    for (let j = 0; j < N; j++) { const k = fftK(j, N, dx), ph = -H2M * k * k * dt / HBAR; cK[j] = Math.cos(ph) / N; sK[j] = Math.sin(ph) / N; }
    // Absorbers: per step ψ ← ψ·exp(−S u²), u = depth into the absorber (0…1). What they take is booked as R or T.
    const A = plan.absorber, nA = Math.min(N >> 2, Math.round(A / dx));
    const mask = new Float64Array(nA);
    const S = 40 * plan.vSlow * dt / A;
    for (let q = 0; q < nA; q++) { const u = (nA - q - 0.5) / nA; mask[q] = Math.exp(-S * u * u); }
    const st = {n: 0, aL: 0, aR: 0};

    function applyV() {
      for (let q = 0; q < vI.length; q++) {
        const j = vI[q], a = re[j], b = im[j], c = cV[q], s = sV[q];
        re[j] = a * c - b * s; im[j] = a * s + b * c;
      }
    }
    function step() {
      applyV();
      fft(re, im, false);
      for (let j = 0; j < N; j++) { const a = re[j], b = im[j], c = cK[j], s = sK[j]; re[j] = a * c - b * s; im[j] = a * s + b * c; }
      fft(re, im, true, true);
      applyV();
      if (absorb) {
        let lostL = 0, lostR = 0;
        for (let q = 0; q < nA; q++) {
          const m = mask[q], f = 1 - m * m;
          const jl = q, jr = N - 1 - q;
          lostL += (re[jl] * re[jl] + im[jl] * im[jl]) * f; re[jl] *= m; im[jl] *= m;
          lostR += (re[jr] * re[jr] + im[jr] * im[jr]) * f; re[jr] *= m; im[jr] *= m;
        }
        st.aL += lostL * dx; st.aR += lostR * dx;
      }
      st.n++;
    }
    function measure() {
      let left = 0, right = 0, near = 0;
      const xs = plan.xSplit, zone = L / 2 + 2 * sigma;
      for (let j = 0; j < N; j++) {
        const p = re[j] * re[j] + im[j] * im[j];
        if (x[j] < xs) left += p; else right += p;
        if (Math.abs(x[j] - xs) < zone) near += p;
      }
      left *= dx; right *= dx;
      return {R: left + st.aL, T: right + st.aR, norm: left + right, absorbed: st.aL + st.aR, near: near * dx};
    }
    return {
      plan, x, V, re, im, state: st, step, measure,
      steps(count) { for (let i = 0; i < count; i++) step(); },
      snapshot: () => ({n: st.n, aL: st.aL, aR: st.aR, re: Float64Array.from(re), im: Float64Array.from(im)}),
      restore(s) { st.n = s.n; st.aL = s.aL; st.aR = s.aR; re.set(s.re); im.set(s.im); },
    };
  }

  // Run a step/barrier packet to the end of its plan and report R and T (used by tests and by nothing on screen).
  function runScatter(scene, params) {
    const plan = planScatter(scene, params);
    if (plan.errors.length) throw new Error(plan.errors.join(" "));
    const sim = makeScatterSim(plan);
    sim.steps(plan.steps);
    return Object.assign({plan}, sim.measure());
  }

  // ───────────────────────── free packet (exact in k space) ─────────────────────────
  function planPacket(p) {
    const s = p.sigma, E = p.E, k0 = Math.sqrt(E / H2M), sk = 1 / (2 * s);
    const vg = 2 * H2M * k0 / HBAR;
    const tau = HBAR * s * s / H2M;                    // σ(t) = σ₀√(1 + (t/τ)²), τ = 2mσ₀²/ħ
    const sig = t => s * Math.sqrt(1 + (t / tau) * (t / tau));
    const dxMax = TWO_PI / (10 * (k0 + 5 * sk));
    const extent = t => {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i <= 64; i++) { const ti = t * i / 64, w = 5.5 * sig(ti); lo = Math.min(lo, vg * ti - w); hi = Math.max(hi, vg * ti + w); }
      return [lo, hi];
    };
    let tEnd = tau * Math.sqrt(8);                     // until Δx = 3σ₀ …
    const fits = t => { const [lo, hi] = extent(t); return (hi - lo) / dxMax <= 0.97 * N_LIMIT; };
    if (!fits(tEnd)) {                                 // … or as long as the window still fits the grid limit
      let lo = 0, hi = tEnd;
      for (let i = 0; i < 60; i++) { const mid = 0.5 * (lo + hi); if (fits(mid)) lo = mid; else hi = mid; }
      tEnd = lo;
    }
    if (!(tEnd > 0)) return {errors: [`σ₀ = ${fmt(s)} nm at E = ${fmt(E)} eV needs more than ${N_LIMIT} grid points. Lower E or σ₀.`]};
    const [lo, hi] = extent(tEnd);
    const N = Math.max(1024, nextPow2(Math.ceil((hi - lo) / dxMax)));
    return {errors: [], sigma: s, E, k0, sk, vg, tau, tEnd, N, dx: (hi - lo) / N, xLeft: lo, sigmaAt: sig,
      spreadLimited: tEnd < tau * Math.sqrt(8) * 0.999};
  }

  function makeFreePacket(plan) {
    const {N, dx, xLeft, k0, sigma} = plan;
    const x = new Float64Array(N), re = new Float64Array(N), im = new Float64Array(N);
    const fr = new Float64Array(N), fi = new Float64Array(N), kk = new Float64Array(N);
    let nrm = 0;
    for (let j = 0; j < N; j++) {
      x[j] = xLeft + (j + 0.5) * dx;
      const g = Math.exp(-x[j] * x[j] / (4 * sigma * sigma));
      fr[j] = g * Math.cos(k0 * x[j]); fi[j] = g * Math.sin(k0 * x[j]);
      nrm += g * g * dx;
    }
    nrm = 1 / Math.sqrt(nrm);
    for (let j = 0; j < N; j++) { fr[j] *= nrm; fi[j] *= nrm; kk[j] = fftK(j, N, dx); }
    fft(fr, fi, false);
    let sw = 0, sk1 = 0, sk2 = 0;
    for (let j = 0; j < N; j++) { const w = fr[j] * fr[j] + fi[j] * fi[j]; sw += w; sk1 += w * kk[j]; sk2 += w * kk[j] * kk[j]; }
    const dk = Math.sqrt(Math.max(0, sk2 / sw - Math.pow(sk1 / sw, 2)));
    function at(t) {
      for (let j = 0; j < N; j++) {
        const ph = -H2M * kk[j] * kk[j] * t / HBAR, c = Math.cos(ph), s = Math.sin(ph);
        re[j] = fr[j] * c - fi[j] * s; im[j] = fr[j] * s + fi[j] * c;
      }
      fft(re, im, true);
    }
    function moments() {
      let p0 = 0, p1 = 0, p2 = 0;
      for (let j = 0; j < N; j++) { const p = re[j] * re[j] + im[j] * im[j]; p0 += p; p1 += p * x[j]; p2 += p * x[j] * x[j]; }
      p0 *= dx; p1 *= dx; p2 *= dx;
      const mean = p1 / p0;
      return {norm: p0, mean, dx: Math.sqrt(Math.max(0, p2 / p0 - mean * mean))};
    }
    at(0);
    return {plan, x, re, im, at, moments, dk};
  }

  // ───────────────────────── scenes, params, validation ─────────────────────────
  const P = (label, unit, min, max, def, step) => ({label, unit, min, max, default: def, step});
  const SCENES = {
    box: {title: "Particle in a box (infinite well)", params: {
      L: P("box width L", "nm", 0.1, 5, 1, 0.05),
      c1: P("amplitude C₁ of ψ₁", "", -1, 1, 1, 0.05),
      c2: P("amplitude C₂ of ψ₂", "", -1, 1, 1, 0.05),
      c3: P("amplitude C₃ of ψ₃", "", -1, 1, 0, 0.05),
      c4: P("amplitude C₄ of ψ₄", "", -1, 1, 0, 0.05)}},
    well: {title: "Finite square well: bound states", params: {
      V0: P("well depth V₀", "eV", 0.1, 50, 5, 0.1),
      a: P("well width a", "nm", 0.1, 5, 1, 0.05),
      n: P("state shown n", "", 1, 60, 1, 1)}},
    step: {title: "Potential step: reflection", params: {
      V0: P("step height V₀", "eV", 0.1, 50, 5, 0.1),
      E: P("packet energy E", "eV", 0.05, 100, 7, 0.05),
      sigma: P("packet width σ (Δx at t = 0)", "nm", 0.2, 5, 1, 0.05)}},
    barrier: {title: "Square barrier: tunneling", params: {
      V0: P("barrier height V₀", "eV", 0.1, 50, 5, 0.1),
      L: P("barrier width L", "nm", 0.05, 5, 0.2, 0.01),
      E: P("packet energy E", "eV", 0.05, 100, 4, 0.05),
      sigma: P("packet width σ (Δx at t = 0)", "nm", 0.2, 5, 1, 0.05)}},
    packet: {title: "Free wave packet: moving and spreading", params: {
      sigma: P("initial width σ₀ (Δx at t = 0)", "nm", 0.2, 5, 0.5, 0.05),
      E: P("carrier energy E = ħ²k₀²/2m", "eV", 0, 50, 2, 0.05)}},
    oscillator: {title: "Harmonic oscillator", params: {
      hw: P("level spacing ħω", "eV", 0.05, 5, 1, 0.05),
      c0: P("amplitude C₀ of ψ₀", "", -1, 1, 1, 0.05),
      c1: P("amplitude C₁ of ψ₁", "", -1, 1, 1, 0.05),
      c2: P("amplitude C₂ of ψ₂", "", -1, 1, 0, 0.05),
      c3: P("amplitude C₃ of ψ₃", "", -1, 1, 0, 0.05),
      xd: P("coherent state: start displaced by x_d (0 = use C₀…C₃)", "nm", 0, 3, 0, 0.01)}},
  };
  const SCENE_NAMES = Object.keys(SCENES);
  const META_KEYS = new Set(["engine", "scene", "title"]);

  function crossCheck(scene, s) {
    if (scene === "box" && [s.c1, s.c2, s.c3, s.c4].every(v => v === 0)) return ["At least one of C₁…C₄ must be nonzero."];
    if (scene === "oscillator") {
      if (s.xd === 0 && [s.c0, s.c1, s.c2, s.c3].every(v => v === 0)) return ["At least one of C₀…C₃ must be nonzero (or set x_d for a coherent state)."];
      const lim = 5 * oscX0(s.hw);
      if (s.xd > lim + 1e-12) return [`x_d = ${fmt(s.xd)} nm is too far for ħω = ${fmt(s.hw)} eV: keep x_d ≤ 5√(ħ/mω) = ${fmt(lim)} nm.`];
    }
    if (scene === "well") {
      const W = finiteWellNumeric(s.V0, s.a);
      if (W.count === 0) return ["This well has no bound states."];
      if (s.n > W.count) return [`n = ${s.n}, but this well (V₀ = ${fmt(s.V0)} eV, a = ${fmt(s.a)} nm) has only ${W.count} bound state${W.count > 1 ? "s" : ""}: pick n = 1…${W.count}.`];
    }
    if (scene === "step" || scene === "barrier") return planScatter(scene, s).errors;
    if (scene === "packet") return planPacket(s).errors;
    return [];
  }

  function validate(spec) {
    const errors = [];
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      return {spec: {engine: "quantum"}, errors: ['The sim spec must be an object like {"engine": "quantum", "scene": "barrier"}.']};
    }
    if (spec.engine !== undefined && spec.engine !== "quantum") errors.push(`This is the "quantum" engine, not "${spec.engine}".`);
    const scene = spec.scene, def = Object.prototype.hasOwnProperty.call(SCENES, scene) ? SCENES[scene] : null;
    if (!def) {
      errors.push(scene === undefined ? `Missing "scene": pick one of ${SCENE_NAMES.join(", ")}.`
        : `Unknown scene "${scene}": pick one of ${SCENE_NAMES.join(", ")}.`);
      return {spec: Object.assign({}, spec, {engine: "quantum"}), errors};
    }
    const out = {engine: "quantum", scene};
    if (spec.title !== undefined) out.title = String(spec.title);
    for (const key of Object.keys(spec)) {
      if (!META_KEYS.has(key) && !Object.prototype.hasOwnProperty.call(def.params, key)) {
        errors.push(`Unknown setting "${key}" for the ${scene} scene. It takes ${Object.keys(def.params).join(", ")}.`);
      }
    }
    for (const [key, p] of Object.entries(def.params)) {
      let v = spec[key];
      if (v === undefined) { out[key] = p.default; continue; }
      if (typeof v === "string" && v.trim() !== "") v = Number(v);
      const unit = p.unit ? ` ${p.unit}` : "";
      if (typeof v !== "number" || !Number.isFinite(v)) {
        errors.push(`${key} (${p.label}) must be a number, not ${JSON.stringify(spec[key])}.`);
        out[key] = p.default;
        continue;
      }
      const tol = 1e-9 * Math.max(1, Math.abs(p.max - p.min));
      if (v < p.min - tol || v > p.max + tol) errors.push(`${key} = ${v}${unit} is out of range: ${p.label} must be ${p.min}–${p.max}${unit}.`);
      else v = Math.min(p.max, Math.max(p.min, v));
      if (p.step === 1 && !Number.isInteger(v)) errors.push(`${key} (${p.label}) must be a whole number, not ${v}.`);
      out[key] = v;
    }
    if (!errors.length) errors.push(...crossCheck(scene, out));
    return {spec: out, errors};
  }

  // ───────────────────────── scene models (no DOM) ─────────────────────────
  // A model has duration, rate (sim fs per real second at speed 1), periodic, goto(t, budgetMs) → t reached,
  // readouts(), caption(), check() → null or a message, and draw(g).

  function trapz(xs, f, dx) {
    let s = 0;
    for (let j = 0; j < f.length; j++) s += f[j];
    return (s - 0.5 * (f[0] + f[f.length - 1])) * dx;
  }

  function superposition(ns, amps, Es, basis, xs) {
    const M = xs.length;
    const re = new Float64Array(M), im = new Float64Array(M), P = new Float64Array(M);
    const w = Es.map(E => E / HBAR);
    return {re, im, P, at(t) {
      re.fill(0); im.fill(0);
      for (let q = 0; q < ns.length; q++) {
        const cr = amps[q] * Math.cos(w[q] * t), ci = -amps[q] * Math.sin(w[q] * t), b = basis[q];
        for (let j = 0; j < M; j++) { re[j] += cr * b[j]; im[j] += ci * b[j]; }
      }
      for (let j = 0; j < M; j++) P[j] = re[j] * re[j] + im[j] * im[j];
    }};
  }

  function buildBox(spec) {
    const L = spec.L;
    const raw = [spec.c1, spec.c2, spec.c3, spec.c4];
    const nr = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
    const ns = [1, 2, 3, 4].filter(n => raw[n - 1] !== 0);
    const amps = ns.map(n => raw[n - 1] / nr);
    const Es = ns.map(n => boxEnergy(n, L));
    const M = 640, dx = L / M, xs = new Float64Array(M + 1);
    for (let j = 0; j <= M; j++) xs[j] = j * dx;
    const basis = ns.map(n => { const b = new Float64Array(M + 1); for (let j = 1; j < M; j++) b[j] = boxPsi(n, L, xs[j]); return b; });
    const S = superposition(ns, amps, Es, basis, xs);
    const E1 = boxEnergy(1, L), Trev = TWO_PI * HBAR / E1;    // every e^{−in²E₁t/ħ} returns to 1 after 2πħ/E₁
    let pMax = 0;
    for (let i = 0; i < 240; i++) { S.at(Trev * i / 240); for (let j = 0; j <= M; j++) pMax = Math.max(pMax, S.P[j]); }
    S.at(0);
    const Emean = ns.reduce((s, n, q) => s + amps[q] * amps[q] * Es[q], 0);
    const nTop = Math.min(5, Math.max(3, ns[ns.length - 1] + 1));
    let t = 0;
    const moments = () => {
      const xp = new Float64Array(M + 1);
      for (let j = 0; j <= M; j++) xp[j] = xs[j] * S.P[j];
      return {norm: trapz(xs, S.P, dx), mean: trapz(xs, xp, dx)};
    };
    const names = ns.map(n => `ψ${sub(n)}`);
    return {
      scene: "box", duration: Trev, rate: Trev / 12, periodic: true,
      goto(tt) { t = tt; S.at(t); return t; },
      check() {
        const m = moments();
        if (Math.abs(m.norm - 1) > NORM_TOL) return `norm check failed (∫|Ψ|²dx = ${m.norm.toFixed(4)})`;
        return null;
      },
      readouts() {
        const m = moments(), out = [];
        ns.forEach((n, q) => out.push({label: n === 1 ? "E₁ = π²ħ²/2mL²" : `E${sub(n)} = ${n * n}E₁`, value: `${fmt(Es[q])} eV`}));
        out.push({label: ns.map(n => `|C${sub(n)}|²`).join(", "), value: amps.map(a => fmt(a * a, 2)).join(", ")});
        out.push({label: "⟨x⟩(t)", value: `${fmtFixed(m.mean, 3)} nm`});
        if (ns.length === 2) out.push({label: `beat period 2πħ/(E${sub(ns[1])} − E${sub(ns[0])})`, value: `${fmt(TWO_PI * HBAR / (Es[1] - Es[0]))} fs`});
        else if (ns.length === 1) out.push({label: `phase period 2πħ/E${sub(ns[0])}`, value: `${fmt(TWO_PI * HBAR / Es[0])} fs`});
        else out.push({label: "repeats every 2πħ/E₁", value: `${fmt(Trev)} fs`});
        out.push({label: "⟨E⟩", value: `${fmt(Emean)} eV`});
        out.push({label: "∫|Ψ|² dx", value: m.norm.toFixed(4)});
        return out;
      },
      caption() {
        const Ls = `Box, L = ${fmt(L)} nm`;
        if (ns.length === 1) {
          const n = ns[0];
          return `${Ls}: stationary state ψ${sub(n)}, E${sub(n)} = ${n > 1 ? `${n * n}E₁ = ` : ""}${fmt(Es[0])} eV. |Ψ|² never changes; ` +
            `only the phase e^{−iE${sub(n)}t/ħ} turns, so Re Ψ breathes.`;
        }
        if (ns.length === 2) {
          return `${Ls}: Ψ = C${sub(ns[0])}ψ${sub(ns[0])}e^{−iE${sub(ns[0])}t/ħ} + C${sub(ns[1])}ψ${sub(ns[1])}e^{−iE${sub(ns[1])}t/ħ}. ` +
            `|Ψ|² sloshes with the beat period 2πħ/(E${sub(ns[1])} − E${sub(ns[0])}) = ${fmt(TWO_PI * HBAR / (Es[1] - Es[0]))} fs.`;
        }
        return `${Ls}: mix of ${names.join(", ")}; each turns at its own Eₙ/ħ = n²E₁/ħ, so the pattern repeats every 2πħ/E₁ = ${fmt(Trev)} fs.`;
      },
      draw(g) { drawBox(g, {L, ns, amps, Es, xs, S, pMax, Emean, nTop, mean: moments().mean, t}); },
    };
  }

  function buildWell(spec) {
    const {V0, a} = spec, W = finiteWellNumeric(V0, a), k = spec.n - 1;
    const En = W.E[k], delta = W.delta[k];
    const period = TWO_PI * HBAR / En;
    const w = Math.min(Math.max(0.6 * a, 4 * delta, 0.3), 3 * a + 1);
    const X = a / 2 + w, M = 800, xs = new Float64Array(M + 1), dxv = 2 * X / M;
    for (let j = 0; j <= M; j++) xs[j] = -X + j * dxv;
    const lo = Math.max(0, Math.min(k - 3, W.count - 8)), shown = [];
    for (let i = lo; i < Math.min(W.count, lo + 8); i++) shown.push(i);
    const interp = y => {           // mesh → display grid
      const out = new Float64Array(M + 1), mx = W.x;
      let i = 0;
      for (let j = 0; j <= M; j++) {
        const xx = xs[j];
        while (i < mx.length - 2 && mx[i + 1] < xx) i++;
        const f = (xx - mx[i]) / (mx[i + 1] - mx[i]);
        out[j] = y[i] + Math.max(0, Math.min(1, f)) * (y[i + 1] - y[i]);
      }
      return out;
    };
    const curves = new Map(shown.map(i => [i, interp(W.psi(i))]));
    let t = 0;
    const meshNorm = i => { const y = W.psi(i); let s = 0; for (let q = 0; q < y.length; q++) s += W.weights[q] * y[q] * y[q]; return s; };
    return {
      scene: "well", duration: period, rate: period / 6, periodic: true,
      goto(tt) { t = tt; return t; },
      check() {
        const nr = meshNorm(k);
        if (Math.abs(nr - 1) > NORM_TOL) return `norm check failed (∫ψ²dx = ${nr.toFixed(4)})`;
        if (!(En > 0 && En < V0)) return "energy check failed";
        return null;
      },
      readouts() {
        const out = [{label: "bound states (E < V₀)", value: String(W.count)}];
        const list = W.E.slice(0, 5).map((E, i) => ({label: `E${sub(i + 1)}`, value: `${fmt(E)} eV`}));
        out.push(...list);
        if (k >= 5) out.push({label: `E${sub(k + 1)} (shown)`, value: `${fmt(En)} eV`});
        out.push({label: `δ = ħ/√(2m(V₀ − E${sub(k + 1)}))`, value: `${fmt(delta)} nm`});
        out.push({label: `V₀ − E${sub(k + 1)}`, value: `${fmt(V0 - En)} eV`});
        out.push({label: `E${sub(k + 1)} if the walls were infinite`, value: `${fmt(boxEnergy(k + 1, a))} eV`});
        return out;
      },
      caption() {
        const nn = sub(k + 1);
        return `Finite well, V₀ = ${fmt(V0)} eV, a = ${fmt(a)} nm: ${W.count} bound state${W.count > 1 ? "s" : ""}. ` +
          `ψ${nn} (E${nn} = ${fmt(En)} eV) leaks into the classically forbidden walls as e^{−|x|/δ}, δ = ħ/√(2m(V₀ − E${nn})) = ${fmt(delta)} nm` +
          (delta > a ? ", wider than the well itself." : ".");
      },
      draw(g) { drawWell(g, {V0, a, W, k, shown, curves, xs, X, t, delta}); },
    };
  }

  function buildOscillator(spec) {
    const hw = spec.hw, x0 = oscX0(hw), omega = hw / HBAR;
    let ns, amps, coherent = spec.xd > 0;
    if (coherent) {
      const alpha = spec.xd / (Math.SQRT2 * x0);
      ns = []; amps = [];
      let c = Math.exp(-alpha * alpha / 2), cum = 0;
      for (let n = 0; n < 400; n++) {
        if (n > 0) c *= alpha / Math.sqrt(n);
        ns.push(n); amps.push(c); cum += c * c;
        if (n > alpha * alpha && 1 - cum < 1e-13) break;
      }
      const s = Math.sqrt(cum); amps = amps.map(v => v / s);
    } else {
      const raw = [spec.c0, spec.c1, spec.c2, spec.c3];
      const nr = Math.sqrt(raw.reduce((s, v) => s + v * v, 0));
      ns = [0, 1, 2, 3].filter(n => raw[n] !== 0);
      amps = ns.map(n => raw[n] / nr);
    }
    const Es = ns.map(n => (n + 0.5) * hw);
    const Emean = ns.reduce((s, n, q) => s + amps[q] * amps[q] * Es[q], 0);
    const nHi = ns[ns.length - 1];
    const Xg = x0 * (Math.sqrt(2 * nHi + 1) + 6), M = 1200, xs = new Float64Array(M + 1), dx = 2 * Xg / M;
    for (let j = 0; j <= M; j++) xs[j] = -Xg + j * dx;
    const H = hermiteFunctions(nHi, xs, x0);
    const basis = ns.map(n => H[n]);
    const S = superposition(ns, amps, Es, basis, xs);
    const period = TWO_PI / omega, duration = 2 * period;   // e^{−i(n+½)ωt}: Ψ(2π/ω) = −Ψ(0), so Re Ψ repeats after 2 periods
    let pMax = 0;
    for (let i = 0; i < 160; i++) { S.at(duration * i / 160); for (let j = 0; j <= M; j++) pMax = Math.max(pMax, S.P[j]); }
    S.at(0);
    const dE = Math.sqrt(Math.max(0, ns.reduce((s, n, q) => s + amps[q] * amps[q] * Es[q] * Es[q], 0) - Emean * Emean));
    const levelTop = coherent ? Math.max(ns.length ? Math.ceil((Emean + 2.5 * dE) / hw) : 4, 4) : Math.max(nHi + 1, 3);
    const Etop = (levelTop + 0.5) * hw * 1.12;
    const xView = Math.min(Xg, 1.12 * x0 * Math.sqrt(2 * Etop / hw));
    let t = 0;
    const moments = () => {
      let p0 = 0, p1 = 0;
      for (let j = 0; j <= M; j++) { p0 += S.P[j]; p1 += S.P[j] * xs[j]; }
      p0 = (p0 - 0.5 * (S.P[0] + S.P[M])) * dx; p1 *= dx;
      return {norm: p0, mean: p1 / p0};
    };
    const xTurn = x0 * Math.sqrt(2 * Emean / hw);
    return {
      scene: "oscillator", duration, rate: duration / 10, periodic: true,
      goto(tt) { t = tt; S.at(t); return t; },
      check() {
        const m = moments();
        if (Math.abs(m.norm - 1) > NORM_TOL) return `norm check failed (∫|Ψ|²dx = ${m.norm.toFixed(4)})`;
        return null;
      },
      readouts() {
        const m = moments(), out = [];
        if (coherent) {
          out.push({label: "⟨E⟩ = (|α|² + ½)ħω", value: `${fmt(Emean)} eV`});
          out.push({label: "⟨x⟩(t) = x_d cos ωt", value: `${fmtFixed(m.mean, 3)} nm`});
        } else {
          ns.forEach((n, q) => out.push({label: `E${sub(n)} = (${n} + ½)ħω`, value: `${fmt(Es[q])} eV`}));
          if (ns.length > 1) out.push({label: ns.map(n => `|C${sub(n)}|²`).join(", "), value: amps.map(v => fmt(v * v, 2)).join(", ")});
          out.push({label: "⟨x⟩(t)", value: `${fmtFixed(m.mean, 3)} nm`});
        }
        out.push({label: "period 2π/ω = 2πħ/ħω", value: `${fmt(period)} fs`});
        out.push({label: "√(ħ/mω)", value: `${fmt(x0)} nm`});
        out.push({label: "∫|Ψ|² dx", value: m.norm.toFixed(4)});
        return out;
      },
      caption() {
        const head = `Oscillator, ħω = ${fmt(hw)} eV`;
        if (coherent) return `${head}: coherent state from x_d = ${fmt(spec.xd)} nm. It keeps its shape and swings like a mass on a spring, ⟨x⟩ = x_d cos ωt, period 2π/ω = ${fmt(period)} fs.`;
        if (ns.length === 1) {
          const n = ns[0];
          return `${head}: stationary ψ${sub(n)}, E${sub(n)} = (${n} + ½)ħω = ${fmt(Es[0])} eV. |Ψ|² stays still and reaches past the classical turning points ±${fmt(xTurn)} nm.`;
        }
        const adj = ns.some((n, q) => q > 0 && n - ns[q - 1] === 1);
        return `${head}: Eₙ = (n + ½)ħω, so a mix of ${ns.map(n => `ψ${sub(n)}`).join(", ")} ` +
          (adj ? `makes ⟨x⟩ swing at ω, period 2π/ω = ${fmt(period)} fs.` : `changes shape but ⟨x⟩ stays at 0 (no neighbouring n).`);
      },
      draw(g) { drawOscillator(g, {hw, x0, ns, amps, Es, Emean, xs, S, pMax, levelTop, Etop, xView, mean: moments().mean, t, coherent, xTurn}); },
    };
  }

  function buildPacket(spec) {
    const plan = planPacket(spec), F = makeFreePacket(plan);
    const pMax = 1 / (Math.sqrt(TWO_PI) * plan.sigma);
    let t = 0;
    const p0 = new Float64Array(plan.N);
    for (let j = 0; j < plan.N; j++) p0[j] = F.re[j] * F.re[j] + F.im[j] * F.im[j];
    return {
      scene: "packet", duration: plan.tEnd, rate: plan.tEnd / 10, periodic: false,
      goto(tt) { t = tt; F.at(t); return t; },
      check() {
        const m = F.moments();
        if (Math.abs(m.norm - 1) > NORM_TOL) return `norm check failed (∫|Ψ|²dx = ${m.norm.toFixed(4)})`;
        return null;
      },
      readouts() {
        const m = F.moments(), sa = plan.sigmaAt(t);
        return [
          {label: "Δx(t), numeric", value: `${fmt(m.dx, 4)} nm`},
          {label: "σ(t) = σ₀√(1 + (ħt/2mσ₀²)²)", value: `${fmt(sa, 4)} nm`},
          {label: "Δx·Δp (≥ ħ/2)", value: `${fmt(2 * m.dx * F.dk, 3)} × ħ/2`},
          {label: "v_g = ħk₀/m", value: `${fmt(plan.vg)} nm/fs`},
          {label: "⟨x⟩(t)", value: `${fmtFixed(m.mean, 3)} nm`},
          {label: "∫|Ψ|² dx", value: m.norm.toFixed(4)},
        ];
      },
      caption() {
        const head = `Free packet, σ₀ = ${fmt(plan.sigma)} nm`;
        if (plan.E === 0) return `${head}, at rest: it doesn't move, but Δp = ħ/2σ₀ ≠ 0, so it spreads as σ(t) = σ₀√(1 + (ħt/2mσ₀²)²).`;
        return `${head}, E = ${fmt(plan.E)} eV: the envelope moves at v_g = ħk₀/m = ${fmt(plan.vg)} nm/fs and spreads as ` +
          `σ(t) = σ₀√(1 + (ħt/2mσ₀²)²); the ripples inside move at half that speed.` +
          (plan.spreadLimited ? " (A packet this wide barely spreads before it leaves the window.)" : "");
      },
      draw(g) { drawPacket(g, {plan, F, p0, pMax, t}); },
    };
  }

  function buildScatter(spec) {
    const scene = spec.scene, plan = planScatter(scene, spec), sim = makeScatterSim(plan);
    const {V0, E, L, isStep, sigma} = plan;
    const K = Math.max(10, Math.ceil(plan.steps / 150));       // checkpoint every K steps for seek()
    const checkpoints = new Map([[0, sim.snapshot()]]);
    const Ra = isStep ? stepR(E, V0) : 1 - barrierT(E, V0, L);
    const Ravg = isStep ? spectrumAverage(e => stepR(e, V0), E, sigma) : 1 - spectrumAverage(e => barrierT(e, V0, L), E, sigma);
    // |Ψ|² scale: the incident peak (spread on arrival), times what interference or slowing can add.
    const p0 = 1 / (Math.sqrt(TWO_PI) * sigma);
    const tau = HBAR * sigma * sigma / H2M, pArr = p0 / Math.sqrt(1 + Math.pow(plan.tArrive / tau, 2));
    let Rmax = 0;
    for (let i = -2; i <= 2; i++) {
      const kk = plan.k0 + i * plan.sk, e = H2M * kk * kk;
      Rmax = Math.max(Rmax, isStep ? stepR(e, V0) : 1 - barrierT(e, V0, L));
    }
    let gain = Math.pow(1 + Math.sqrt(Rmax), 2);
    if (E > V0) { const k1 = plan.k0, k2 = Math.sqrt((E - V0) / H2M); gain = Math.max(gain, 4 * k1 * k1 / Math.pow(k1 + k2, 2)); }
    const scale = {p: Math.max(p0, pArr * gain) * 1.05};
    let target = 0;
    const tNow = () => sim.state.n * plan.dt;
    function stepTo(n, budgetMs) {
      const start = now();
      while (sim.state.n < n) {
        sim.step();
        if (sim.state.n % K === 0 && !checkpoints.has(sim.state.n)) checkpoints.set(sim.state.n, sim.snapshot());
        if (budgetMs !== undefined && (sim.state.n & 3) === 0 && now() - start > budgetMs) break;
      }
    }
    function seekStep(n) {
      if (n < sim.state.n || n - sim.state.n > K) {
        let best = 0;
        for (const c of checkpoints.keys()) if (c <= n && c > best) best = c;
        if (best > sim.state.n || n < sim.state.n) sim.restore(checkpoints.get(best));
      }
      stepTo(n);
    }
    const name = isStep ? "step" : "barrier";
    return {
      scene, duration: plan.tEnd, rate: plan.tEnd / plan.wallSeconds, periodic: false, plan, sim, scale,
      goto(tt, budgetMs) {
        target = tt;
        const n = Math.min(plan.steps, Math.max(0, Math.round(tt / plan.dt)));
        if (budgetMs !== undefined && n >= sim.state.n) { stepTo(n, budgetMs); target = sim.state.n === n ? tt : tNow(); }
        else seekStep(n);
        return target;
      },
      check() {
        const m = sim.measure();
        if (Math.abs(m.norm + m.absorbed - 1) > NORM_TOL) return `norm check failed (∫|Ψ|²dx + absorbed = ${(m.norm + m.absorbed).toFixed(4)})`;
        return null;
      },
      status() {
        const t = tNow();
        return t < plan.tArrive ? "before" : t < plan.tSettle ? "during" : "after";
      },
      readouts() {
        const m = sim.measure(), st = this.status();
        // R and T are only defined once the packet has left; while it is at the potential show where it is now instead.
        const where = isStep ? "the step" : "the barrier";
        const sim1 = (v, side) => st === "before" ? "— (packet not there yet)"
          : st === "during" ? `— (packet at ${where}; ${fmtFixed(v, 2)} ${side} of it now)` : fmtFixed(v, 3);
        const out = [];
        if (isStep) {
          out.push({label: "R simulated", value: sim1(m.R, "left")});
          out.push({label: "T simulated", value: sim1(m.T, "right")});
          out.push({label: E > V0 ? "R plane wave at E: ((k₁ − k₂)/(k₁ + k₂))²" : "R plane wave at E (E < V₀)", value: fmtFixed(Ra, 3)});
          out.push({label: "R averaged over the packet's energies", value: fmtFixed(Ravg, 3)});
        } else {
          out.push({label: "T simulated", value: sim1(m.T, "right")});
          out.push({label: "R simulated", value: sim1(m.R, "left")});
          out.push({label: `T at E, formula sheet (${E < V0 ? "sinh²" : "sin²"} form)`, value: fmt(1 - Ra, 3)});
          out.push({label: "T averaged over the packet's energies", value: fmt(1 - Ravg, 3)});
        }
        out.push({label: "E / V₀", value: fmt(E / V0, 3)});
        out.push({label: "R + T", value: (m.R + m.T).toFixed(4)});
        return out;
      },
      caption() {
        if (isStep) {
          if (E > V0) return `Step, E = ${fmt(E)} eV > V₀ = ${fmt(V0)} eV: a classical particle would always pass, yet R = ((k₁ − k₂)/(k₁ + k₂))² = ${fmt(Ra, 2)} of the wave still reflects.`;
          return `Step, E = ${fmt(E)} eV < V₀ = ${fmt(V0)} eV: the packet pokes δ = ħ/√(2m(V₀ − E)) = ${fmt(Math.sqrt(H2M / (V0 - E)), 2)} nm into the classically forbidden side, then all of it reflects (R = 1).`;
        }
        const T = 1 - Ra;
        if (E < V0) return `Barrier V₀ = ${fmt(V0)} eV, L = ${fmt(L)} nm, E = ${fmt(E)} eV < V₀: classically nothing gets through, but T = [1 + V₀²sinh²(κL)/4E(V₀ − E)]⁻¹ = ${fmt(T, 2)} tunnels.`;
        if (E > V0) return `Barrier V₀ = ${fmt(V0)} eV, L = ${fmt(L)} nm, E = ${fmt(E)} eV > V₀ (a speed bump): classically all of it passes, but T = [1 + V₀²sin²(k₂L)/4E(E − V₀)]⁻¹ = ${fmt(T, 2)}, so ${fmt(1 - T, 2)} reflects.`;
        return `Barrier V₀ = ${fmt(V0)} eV = E, L = ${fmt(L)} nm: T = [1 + mV₀L²/2ħ²]⁻¹ = ${fmt(T, 2)}.`;
      },
      draw(g) { drawScatter(g, {plan, sim, scale, status: this.status(), name, m: sim.measure()}); },
    };
  }

  const BUILDERS = {box: buildBox, well: buildWell, step: buildScatter, barrier: buildScatter, packet: buildPacket, oscillator: buildOscillator};
  const now = () => (root.performance && typeof root.performance.now === "function" ? root.performance.now() : Date.now());

  // ───────────────────────── drawing ─────────────────────────
  const HEIGHT = 380;
  const DEFAULT_COLORS = {ink: "#1C1C1F", ink2: "#66666E", line: "#8A8A92", accent: "#4A4DC9", bg: "#FFFFFF",
    series: ["#2F6FDE", "#D9483B", "#2E9E6A", "#E08A1E", "#8E4EC6", "#0E9AA7", "#C2408F", "#7A6A3A"]};

  function panel(l, t, w, h, x0, x1, y0, y1) {
    return {l, t, w, h, x0, x1, y0, y1,
      X: x => l + (x - x0) / (x1 - x0) * w,
      Y: y => t + h - (y - y0) / (y1 - y0) * h};
  }

  function niceStep(span, count) {
    const raw = span / Math.max(1, count), mag = Math.pow(10, Math.floor(Math.log10(raw))), r = raw / mag;
    return (r < 1.5 ? 1 : r < 3 ? 2 : r < 7 ? 5 : 10) * mag;
  }
  function ticks(lo, hi, count) {
    const step = niceStep(hi - lo, count), out = [];
    for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + 1e-9 * step; v += step) out.push(Math.abs(v) < 1e-9 * step ? 0 : v);
    return {step, values: out};
  }
  const tickLabel = (v, step) => v.toFixed(Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));

  function makeG(ctx, W, H, colors, font, reducedMotion) {
    const g = {ctx, W, H, c: colors, font, reducedMotion};
    g.text = (s, x, y, o = {}) => {
      ctx.save();
      ctx.font = `${o.weight || 400} ${o.size || 11}px ${font}`;
      ctx.fillStyle = o.color || colors.ink2;
      ctx.textAlign = o.align || "left";
      ctx.textBaseline = o.base || "alphabetic";
      if (o.halo) { ctx.lineWidth = 3; ctx.strokeStyle = colors.bg; ctx.lineJoin = "round"; ctx.strokeText(s, x, y); }
      ctx.fillText(s, x, y);
      ctx.restore();
    };
    g.textWidth = (s, size = 11) => { ctx.save(); ctx.font = `400 ${size}px ${font}`; const m = ctx.measureText(s); ctx.restore(); return (m && m.width) || s.length * size * 0.55; };
    g.line = (pts, o = {}) => {
      if (pts.length < 2) return;
      ctx.save();
      ctx.strokeStyle = o.color || colors.ink; ctx.lineWidth = o.width || 1; ctx.globalAlpha *= o.alpha === undefined ? 1 : o.alpha;
      if (o.dash) ctx.setLineDash(o.dash);
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.stroke(); ctx.restore();
    };
    g.fillPoly = (pts, color, alpha) => {
      if (pts.length < 3) return;
      ctx.save(); ctx.fillStyle = color; ctx.globalAlpha *= alpha;
      ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath(); ctx.fill(); ctx.restore();
    };
    g.rect = (x, y, w, h, color, alpha) => { ctx.save(); ctx.fillStyle = color; ctx.globalAlpha *= alpha; ctx.fillRect(x, y, w, h); ctx.restore(); };
    g.clip = (p, fn) => { ctx.save(); ctx.beginPath(); ctx.rect(p.l, p.t - 1, p.w, p.h + 2); ctx.clip(); fn(); ctx.restore(); };
    g.vtext = (str, x, yMid) => {
      ctx.save(); ctx.translate(x, yMid); ctx.rotate(-Math.PI / 2);
      ctx.font = `400 11px ${font}`; ctx.fillStyle = colors.ink2; ctx.textAlign = "center"; ctx.textBaseline = "top";
      ctx.fillText(str, 0, 0); ctx.restore();
    };
    g.hatch = (x, y, w, h, color, alpha) => {
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
      ctx.strokeStyle = color; ctx.globalAlpha *= alpha; ctx.lineWidth = 1; ctx.beginPath();
      for (let s = -h; s < w; s += 7) { ctx.moveTo(x + s, y + h); ctx.lineTo(x + s + h, y); }
      ctx.stroke(); ctx.restore();
    };
    return g;
  }

  function layout(g, two) {
    const l = 52, r = 14, t = 10, b = 34, w = Math.max(60, g.W - l - r), inner = g.H - t - b;
    if (!two) return {main: {l, t, w, h: inner}};
    const top = Math.round((inner - 14) * 0.38);
    return {top: {l, t, w, h: top}, bot: {l, t: t + top + 14, w, h: inner - top - 14}};
  }

  function xAxis(g, p, label) {
    const {values, step} = ticks(p.x0, p.x1, Math.max(3, Math.floor(p.w / 70)));
    const y = p.t + p.h;
    g.line([[p.l, y], [p.l + p.w, y]], {color: g.c.ink2, width: 1});
    for (const v of values) {
      const x = p.X(v);
      g.line([[x, y], [x, y + 4]], {color: g.c.ink2});
      g.text(tickLabel(v, step), x, y + 15, {align: "center"});
    }
    g.text(label, p.l + p.w, y + 29, {align: "right", color: g.c.ink2});
  }

  function yAxis(g, p, label, count = 4, fmtv) {
    const {values, step} = ticks(p.y0, p.y1, count);
    g.line([[p.l, p.t], [p.l, p.t + p.h]], {color: g.c.ink2});
    for (const v of values) {
      const y = p.Y(v);
      if (y < p.t - 0.5 || y > p.t + p.h + 0.5) continue;
      g.line([[p.l - 4, y], [p.l, y]], {color: g.c.ink2});
      g.text(fmtv ? fmtv(v) : tickLabel(v, step), p.l - 6, y + 4, {align: "right"});
    }
    if (label) g.vtext(label, 3, p.t + p.h / 2);
  }

  // |Ψ|² as a filled curve, with the per-pixel maximum when there are more samples than pixels (an honest envelope).
  function densityPoints(p, xs, f, i0, i1, map) {
    const pts = [], n = i1 - i0;
    if (n <= 2 * p.w) { for (let i = i0; i < i1; i++) pts.push([p.X(xs[i]), map(f[i])]); return pts; }
    const cols = Math.ceil(p.w);
    for (let c = 0; c < cols; c++) {
      const a = i0 + Math.floor(c * n / cols), b = Math.max(a + 1, i0 + Math.floor((c + 1) * n / cols));
      let m = -Infinity;
      for (let i = a; i < b; i++) if (f[i] > m) m = f[i];
      pts.push([p.l + c + 0.5, map(m)]);
    }
    return pts;
  }
  function curvePoints(p, xs, f, i0, i1, map) {
    const pts = [], stride = Math.max(1, Math.floor((i1 - i0) / (3 * p.w)));
    for (let i = i0; i < i1; i += stride) pts.push([p.X(xs[i]), map(f[i])]);
    return pts;
  }
  function viewRange(xs, x0, x1) {
    let i0 = 0, i1 = xs.length;
    while (i0 < xs.length && xs[i0] < x0) i0++;
    while (i1 > 0 && xs[i1 - 1] > x1) i1--;
    return [Math.max(0, i0 - 1), Math.min(xs.length, i1 + 1)];
  }

  // The wave panel: |Ψ|² filled from a baseline, Re Ψ around the same baseline, both scaled to fit (fixed per run).
  function wavePanel(g, box, x0, x1, xs, re, P, pScale, lamMin, extra) {
    const pxPerNm = box.w / (x1 - x0);
    const showRe = lamMin * pxPerNm >= 6;
    const base = showRe ? 0.36 : 0.06;
    const p = panel(box.l, box.t, box.w, box.h, x0, x1, -base / (1 - base) * pScale * 1.0, pScale / 0.94 * 1.0);
    const baseY = p.Y(0);
    const reScale = (0.33 * box.h) / Math.sqrt(pScale);
    const [i0, i1] = viewRange(xs, x0, x1);
    if (extra && extra.under) extra.under(p);
    g.clip(p, () => {
      g.line([[p.l, baseY], [p.l + p.w, baseY]], {color: g.c.line, width: 1, alpha: 0.7});
      const pts = densityPoints(p, xs, P, i0, i1, v => p.Y(v));
      if (pts.length) {
        g.fillPoly([[pts[0][0], baseY], ...pts, [pts[pts.length - 1][0], baseY]], g.c.series[0], 0.28);
        g.line(pts, {color: g.c.series[0], width: 1.6});
      }
      if (showRe) g.line(curvePoints(p, xs, re, i0, i1, v => baseY - v * reScale), {color: g.c.series[1], width: 1});
      if (extra && extra.over) extra.over(p, baseY);
    });
    // left axis: |Ψ|² ticks above the baseline only
    g.line([[p.l, p.t], [p.l, p.t + p.h]], {color: g.c.ink2});
    const {values, step} = ticks(0, pScale, 3);
    for (const v of values) {
      const y = p.Y(v);
      if (y < p.t) continue;
      g.line([[p.l - 4, y], [p.l, y]], {color: g.c.ink2});
      g.text(tickLabel(v, step), p.l - 6, y + 4, {align: "right"});
    }
    g.vtext("|Ψ|² (nm⁻¹)", 3, p.Y(pScale / 2));
    // legend
    const lx = p.l + p.w - 6;
    let ly = p.t + 12;
    const item = (label, color, fill) => {
      const w = g.textWidth(label);
      g.text(label, lx, ly, {align: "right", color: g.c.ink, halo: true});
      if (fill) g.rect(lx - w - 18, ly - 8, 12, 8, color, 0.5); else g.line([[lx - w - 18, ly - 4], [lx - w - 6, ly - 4]], {color, width: 1.6});
      ly += 14;
    };
    item("|Ψ|²", g.c.series[0], true);
    if (showRe) item("Re Ψ", g.c.series[1], false);
    else g.text(`Re Ψ not drawn: λ = ${fmt(lamMin, 2)} nm is too fine for this width`, lx, ly, {align: "right", size: 10, halo: true});
    return p;
  }

  function timeLabel(g, box, t) { g.text(`t = ${fmt(t, 3)} fs`, box.l + 6, box.t + 12, {color: g.c.ink, halo: true}); }

  function drawFailure(g, msg) {
    g.ctx.clearRect(0, 0, g.W, g.H);
    g.text("Not drawn: " + msg + ". The physics check failed, so nothing is shown rather than something wrong.", 16, g.H / 2, {color: g.c.ink, size: 12});
  }

  // Energy panel shared by box, oscillator, step and barrier: V(x) outline with the region under it filled lightly.
  function energyPanel(g, box, x0, x1, y1, Vpts, opts = {}) {
    const p = panel(box.l, box.t, box.w, box.h, x0, x1, 0, y1);
    yAxis(g, p, "E (eV)", 3);
    g.clip(p, () => {
      const pts = Vpts.map(([x, v]) => [p.X(x), p.Y(Math.min(v, y1 * 2))]);
      g.fillPoly([[pts[0][0], p.Y(0)], ...pts, [pts[pts.length - 1][0], p.Y(0)]], g.c.line, 0.16);
      g.line(pts, {color: g.c.line, width: 1.8});
      if (opts.inside) opts.inside(p);
    });
    g.line([[p.l, p.t + p.h], [p.l + p.w, p.t + p.h]], {color: g.c.ink2});
    return p;
  }

  function drawBox(g, d) {
    const {L, ns, amps, Es, xs, S, pMax, Emean, nTop} = d, c = g.c;
    const lay = layout(g, true), x0 = -0.1 * L, x1 = 1.1 * L;
    const Etop = boxEnergy(nTop, L) * 1.15;
    const Vp = [[x0, 1e9], [0, 1e9], [0, 0], [L, 0], [L, 1e9], [x1, 1e9]];
    energyPanel(g, lay.top, x0, x1, Etop, Vp, {inside(p) {
      g.text("V = ∞", p.X(-0.05 * L), p.t + 14, {align: "center", color: c.ink2, halo: true});
      g.text("V = ∞", p.X(1.05 * L), p.t + 14, {align: "center", color: c.ink2, halo: true});
      for (let n = 1; n <= nTop; n++) {
        const E = boxEnergy(n, L), y = p.Y(E), q = ns.indexOf(n), on = q >= 0;
        g.line([[p.X(0), y], [p.X(L), y]], {color: on ? c.ink : c.ink2, width: on ? 2 : 1, dash: on ? null : [3, 3], alpha: on ? 1 : 0.7});
        g.text(`n = ${n}  ${fmt(E)} eV${on ? `  |C${sub(n)}|² = ${fmt(amps[q] * amps[q], 2)}` : ""}`, p.X(0.03 * L), y - 3,
          {color: on ? c.ink : c.ink2, size: 10, halo: true});
      }
      if (ns.length > 1) {
        const y = p.Y(Emean);
        g.line([[p.X(0), y], [p.X(L), y]], {color: c.accent, width: 1.2, dash: [6, 4]});
        g.text("⟨E⟩", p.X(0.97 * L), y - 3, {align: "right", color: c.accent, size: 10, halo: true});
      }
    }});
    const wp = wavePanel(g, lay.bot, x0, x1, xs, S.re, S.P, pMax * 1.05, 2 * L / ns[ns.length - 1], {
      under(p) { g.hatch(p.l, p.t, p.X(0) - p.l, p.h, c.line, 0.45); g.hatch(p.X(L), p.t, p.l + p.w - p.X(L), p.h, c.line, 0.45); },
      over(p) {
        g.line([[p.X(0), p.t], [p.X(0), p.t + p.h]], {color: c.line, width: 1.8});
        g.line([[p.X(L), p.t], [p.X(L), p.t + p.h]], {color: c.line, width: 1.8});
        const xm = p.X(d.mean);
        g.line([[xm, p.t + 4], [xm, p.t + p.h]], {color: c.accent, width: 1.2, dash: [4, 3]});
        g.text("⟨x⟩", xm + 4, p.t + p.h - 6, {color: c.accent, size: 10, halo: true});
      }});
    xAxis(g, wp, "x (nm)");
    timeLabel(g, lay.bot, d.t);
  }

  function drawOscillator(g, d) {
    const {hw, ns, amps, xs, S, pMax, levelTop, Etop, xView, Emean, coherent, xTurn} = d, c = g.c;
    const lay = layout(g, true), x0 = -xView, x1 = xView;
    const Vp = [];
    for (let i = 0; i <= 120; i++) { const x = x0 + (x1 - x0) * i / 120; Vp.push([x, hw * hw * x * x / (4 * H2M)]); }
    energyPanel(g, lay.top, x0, x1, Etop, Vp, {inside(p) {
      const maxLabels = levelTop <= 8;
      for (let n = 0; n <= levelTop; n++) {
        const E = (n + 0.5) * hw, xt = d.x0 * Math.sqrt(2 * n + 1), q = ns.indexOf(n);
        const on = !coherent && q >= 0;
        const y = p.Y(E);
        g.line([[p.X(-xt), y], [p.X(xt), y]], {color: on ? c.ink : c.ink2, width: on ? 2 : 1, dash: on ? null : [3, 3], alpha: on ? 1 : 0.6});
        if (maxLabels || on) g.text(`n = ${n}  ${fmt(E)} eV`, p.X(xt) - 4, y - 3, {align: "right", size: 10, color: on ? c.ink : c.ink2, halo: true});
      }
      if (coherent || ns.length > 1) {
        const y = p.Y(Emean);
        g.line([[p.X(-xTurn), y], [p.X(xTurn), y]], {color: c.accent, width: 1.2, dash: [6, 4]});
        g.text("⟨E⟩", p.X(-xTurn) - 4, y + 3, {align: "right", color: c.accent, size: 10, halo: true});
      }
      g.text("V = ½mω²x²", p.X(x0) + 6, p.t + 12, {color: c.ink2, halo: true});
    }});
    const wp = wavePanel(g, lay.bot, x0, x1, xs, S.re, S.P, pMax * 1.05, TWO_PI / Math.sqrt(Math.max(Etop, hw) / H2M), {
      under(p) {
        const xl = p.X(-xTurn), xr = p.X(xTurn);
        g.rect(p.l, p.t, Math.max(0, xl - p.l), p.h, c.line, 0.1);
        g.rect(xr, p.t, Math.max(0, p.l + p.w - xr), p.h, c.line, 0.1);
        const what = coherent || ns.length > 1 ? "classically forbidden at ⟨E⟩" : "classically forbidden";
        if (xl - p.l > 6) g.text(what, p.l + 6, p.t + p.h - 6, {size: 10, color: c.ink2, halo: true});
      },
      over(p) {
        const xm = p.X(d.mean);
        g.line([[xm, p.t + 4], [xm, p.t + p.h]], {color: c.accent, width: 1.2, dash: [4, 3]});
        g.text("⟨x⟩", xm + 4, p.t + p.h - 20, {color: c.accent, size: 10, halo: true});
      }});
    xAxis(g, wp, "x (nm)");
    timeLabel(g, lay.bot, d.t);
  }

  function drawWell(g, d) {
    const {V0, a, W, k, shown, curves, xs, X} = d, c = g.c;
    const lay = layout(g, false).main;
    const levels = shown.map(i => W.E[i]);
    let gap = 0.35 * V0;                                       // ψₙ drawn at most ~0.42 of the level spacing tall
    for (let i = 1; i < levels.length; i++) gap = Math.min(gap, levels[i] - levels[i - 1]);
    let maxPsi = 0;
    for (const i of shown) { const y = curves.get(i); for (let j = 0; j < y.length; j++) maxPsi = Math.max(maxPsi, Math.abs(y[j])); }
    const amp = 0.42 * gap / maxPsi;                          // eV per nm^-1/2, the same for every ψₙ
    let lowest = 0;
    for (const i of shown) { const y = curves.get(i); for (let j = 0; j < y.length; j++) lowest = Math.min(lowest, W.E[i] + amp * y[j]); }
    const yMin = Math.min(0, lowest) - 0.04 * V0;
    const p = panel(lay.l, lay.t, lay.w, lay.h, -X, X, yMin, 1.2 * V0);
    yAxis(g, p, "E (eV)", 5);
    const sel = curves.get(k), Ek = W.E[k], phase = Math.cos(Ek * d.t / HBAR);
    g.clip(p, () => {
      const xl = p.X(-a / 2), xr = p.X(a / 2), yV = p.Y(V0), y0 = p.Y(0);
      g.rect(p.l, yV, xl - p.l, y0 - yV, c.line, 0.16);
      g.rect(xr, yV, p.l + p.w - xr, y0 - yV, c.line, 0.16);
      g.line([[p.l, yV], [xl, yV], [xl, y0], [xr, y0], [xr, yV], [p.l + p.w, yV]], {color: c.line, width: 1.8});
      g.text(`V₀ = ${fmt(V0)} eV`, p.l + p.w - 6, yV - 5, {align: "right", color: c.ink, halo: true});
      g.text("E > V₀: unbound", p.l + p.w - 6, p.t + 12, {align: "right", color: c.ink2, size: 10, halo: true});
      if (xl - p.l > 80) {
        g.text("classically", p.l + 6, y0 - 18, {color: c.ink2, size: 10, halo: true});
        g.text("forbidden", p.l + 6, y0 - 6, {color: c.ink2, size: 10, halo: true});
      }
      const [i0, i1] = [0, xs.length];
      for (const i of shown) {
        const E = W.E[i], y = curves.get(i), yb = p.Y(E), on = i === k;
        g.line([[p.l, yb], [p.l + p.w, yb]], {color: on ? c.ink : c.ink2, width: on ? 1.2 : 0.8, dash: [3, 3], alpha: on ? 0.9 : 0.5});
        if (on) {
          const pts = densityPoints(p, xs, y.map(v => v * v), i0, i1, v => p.Y(E + amp * maxPsi * v / (maxPsi * maxPsi)));
          g.fillPoly([[pts[0][0], yb], ...pts, [pts[pts.length - 1][0], yb]], c.series[0], 0.3);
          g.line(pts, {color: c.series[0], width: 1.4});
          g.line(curvePoints(p, xs, y, i0, i1, v => p.Y(E + amp * v * phase)), {color: c.series[1], width: 1.8});
        } else {
          g.line(curvePoints(p, xs, y, i0, i1, v => p.Y(E + amp * v)), {color: c.ink2, width: 1, alpha: 0.75});
        }
        g.text(`n = ${i + 1}  ${fmt(E)} eV`, p.X(a / 2) + 6, yb - 3, {size: 10, color: on ? c.ink : c.ink2, halo: true});
      }
      // penetration depth marker on the right wall
      const yb = p.Y(Ek) + 10, xa = p.X(a / 2), xd = p.X(a / 2 + d.delta);
      g.line([[xa, yb], [xd, yb]], {color: c.accent, width: 1.4});
      g.line([[xd, yb - 4], [xd, yb + 4]], {color: c.accent, width: 1.4});
      g.text(`δ = ${fmt(d.delta)} nm`, xd + 4, yb + 4, {color: c.accent, size: 10, halo: true});
    });
    g.line([[p.l, p.t + p.h], [p.l + p.w, p.t + p.h]], {color: c.ink2});
    xAxis(g, p, "x (nm)");
    const lx = p.l + p.w - 6;
    const long = `ψ${sub(k + 1)}: |ψ|² filled, Re Ψ(t) = ψ cos(Et/ħ) bold; other ψₙ thin, each drawn at its Eₙ`;
    const short = `ψ${sub(k + 1)}: |ψ|² filled, Re Ψ(t) bold; each ψₙ at its Eₙ`;
    g.text(g.textWidth(long, 10) < p.w - 150 ? long : short, lx, p.t + 26, {align: "right", size: 10, color: c.ink, halo: true});
    g.text(`t = ${fmt(d.t, 3)} fs`, p.l + 6, p.t + 12, {color: c.ink, halo: true});
  }

  function drawPacket(g, d) {
    const {plan, F, p0, pMax, t} = d, c = g.c;
    const box = layout(g, false).main, x0 = F.x[0], x1 = F.x[F.x.length - 1];
    const P = new Float64Array(plan.N);
    for (let j = 0; j < plan.N; j++) P[j] = F.re[j] * F.re[j] + F.im[j] * F.im[j];
    const m = F.moments();
    const lam = TWO_PI / (plan.k0 + 3 * plan.sk);
    const wp = wavePanel(g, box, x0, x1, F.x, F.re, P, pMax * 1.05, lam, {
      over(p, baseY) {
        g.line(densityPoints(p, F.x, p0, 0, plan.N, v => p.Y(v)), {color: c.ink2, width: 1, dash: [4, 4], alpha: 0.8});
        g.text("t = 0", p.X(0), p.Y(pMax) - 4, {align: "center", size: 10, color: c.ink2, halo: true});
        const y = p.Y(0.6065 / (Math.sqrt(TWO_PI) * m.dx));   // a Gaussian of width Δx is at e^{−½} of its peak at ±Δx
        const xa = p.X(m.mean - m.dx), xb = p.X(m.mean + m.dx);
        g.line([[xa, y], [xb, y]], {color: c.accent, width: 1.4});
        g.line([[xa, y - 4], [xa, y + 4]], {color: c.accent, width: 1.4});
        g.line([[xb, y - 4], [xb, y + 4]], {color: c.accent, width: 1.4});
        g.text(`2Δx = ${fmt(2 * m.dx)} nm`, (xa + xb) / 2, y - 6, {align: "center", color: c.accent, size: 10, halo: true});
        if (plan.vg > 0) {
          const xm = p.X(m.mean);
          g.line([[xm, baseY], [xm, p.t + 20]], {color: c.accent, width: 1, dash: [4, 3], alpha: 0.7});
        }
      }});
    xAxis(g, wp, "x (nm), packet starts at 0");
    g.text(`t = ${fmt(t, 3)} fs`, box.l + 6, box.t + 12, {color: c.ink, halo: true});
  }

  function drawScatter(g, d) {
    const {plan, sim, scale, status, m} = d, c = g.c;
    const {V0, E, L, isStep} = plan, x0 = plan.view[0], x1 = plan.view[1];
    const lay = layout(g, true);
    const Etop = Math.max(E, V0) * 1.35;
    const Vp = isStep ? [[x0, 0], [0, 0], [0, V0], [x1, V0]] : [[x0, 0], [0, 0], [0, V0], [L, V0], [L, 0], [x1, 0]];
    const forbidden = E < V0;
    const fx0 = 0, fx1 = isStep ? x1 : L;
    energyPanel(g, lay.top, x0, x1, Etop, Vp, {inside(p) {
      const y = p.Y(E);
      g.line([[p.l, y], [p.l + p.w, y]], {color: c.accent, width: 1.4, dash: [6, 4]});
      g.text(`E = ${fmt(E)} eV`, p.l + 6, y - 4, {color: c.accent, halo: true});
      const xv = isStep ? p.X(0) + 6 : p.X(L) + 6;
      g.text(`V₀ = ${fmt(V0)} eV${isStep ? "" : `, L = ${fmt(L)} nm`}`, xv, p.Y(V0) - 5, {color: c.ink, halo: true});
      if (forbidden) {
        g.hatch(p.X(fx0), p.Y(V0), Math.max(2, p.X(fx1) - p.X(fx0)), p.Y(0) - p.Y(V0), c.ink2, 0.35);
        g.text(isStep ? "classically forbidden (E < V₀)" : "← classically forbidden (E < V₀)", isStep ? p.X(0) + 6 : p.X(L) + 4, p.Y(V0) + 14, {color: c.ink2, size: 10, halo: true});
      } else g.text("E > V₀: classically allowed everywhere", p.l + p.w - 6, p.t + 12, {align: "right", color: c.ink2, size: 10, halo: true});
    }});
    const P = new Float64Array(plan.N);
    let peak = 0;
    for (let j = 0; j < plan.N; j++) { P[j] = sim.re[j] * sim.re[j] + sim.im[j] * sim.im[j]; if (P[j] > peak) peak = P[j]; }
    if (peak > scale.p) scale.p = peak * 1.1;                  // grow (never shrink) so nothing is clipped
    const lam = TWO_PI / (plan.k0 + 3 * plan.sk);
    const wp = wavePanel(g, lay.bot, x0, x1, sim.x, sim.re, P, scale.p, lam, {
      under(p) {
        const xa = p.X(0), xb = p.X(isStep ? x1 : L);
        g.rect(xa, p.t, Math.max(1.5, xb - xa), p.h, forbidden ? c.ink2 : c.line, forbidden ? 0.1 : 0.12);
      },
      over(p) {
        if (status === "after") {
          g.text(`← reflected  R = ${fmtFixed(m.R, 2)}`, p.l + 6, p.t + p.h - 6, {color: c.ink, size: 11, halo: true});
          g.text(`transmitted  T = ${fmtFixed(m.T, 2)} →`, p.l + p.w - 6, p.t + p.h - 6, {align: "right", color: c.ink, size: 11, halo: true});
        }
      }});
    xAxis(g, wp, "x (nm)");
    timeLabel(g, lay.bot, sim.state.n * plan.dt);
  }

  // ───────────────────────── instances ─────────────────────────
  function create(host, spec, opts = {}) {
    const v = validate(spec);
    if (v.errors.length) throw new Error("Invalid quantum sim spec: " + v.errors.join(" "));
    let cur = v.spec, model = BUILDERS[cur.scene](cur), time = 0;
    const colors = Object.assign({}, DEFAULT_COLORS, opts.colors || {});
    if (!Array.isArray(colors.series) || colors.series.length < 2) colors.series = DEFAULT_COLORS.series;
    const reducedMotion = !!opts.reducedMotion;

    // Canvas only when there is a DOM; in node the instance still runs (readouts, seek) without drawing.
    const doc = host && (host.ownerDocument || root.document);
    let canvas = null, ctx = null, ro = null, font = "system-ui, sans-serif";
    if (doc && typeof doc.createElement === "function" && host && typeof host.appendChild === "function") {
      canvas = doc.createElement("canvas");
      if (canvas.style) { canvas.style.width = "100%"; canvas.style.height = HEIGHT + "px"; canvas.style.display = "block"; }
      if (canvas.setAttribute) canvas.setAttribute("role", "img");
      host.appendChild(canvas);
      ctx = canvas.getContext ? canvas.getContext("2d") : null;
      try {
        const cs = root.getComputedStyle ? root.getComputedStyle(host) : null;
        if (cs && cs.fontFamily) font = cs.fontFamily;
      } catch (e) { /* keep the default font */ }
      if (typeof root.ResizeObserver === "function") { ro = new root.ResizeObserver(() => draw()); ro.observe(host); }
    }

    function draw() {
      if (!ctx) return;
      const W = Math.max(280, Math.round((host.clientWidth || (host.getBoundingClientRect && host.getBoundingClientRect().width) || 600)));
      const dpr = root.devicePixelRatio || 1;
      const pw = Math.round(W * dpr), ph = Math.round(HEIGHT * dpr);
      if (canvas.width !== pw) canvas.width = pw;
      if (canvas.height !== ph) canvas.height = ph;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, HEIGHT);
      const g = makeG(ctx, W, HEIGHT, colors, font, reducedMotion);
      const bad = model.check();
      if (bad) drawFailure(g, bad); else model.draw(g);
      if (canvas.setAttribute) canvas.setAttribute("aria-label", model.caption());
    }

    function setTime(t, budgetMs) {
      if (model.periodic) { t = ((t % model.duration) + model.duration) % model.duration; }
      else t = Math.min(model.duration, Math.max(0, t));
      time = model.goto(t, budgetMs);
    }

    const instance = {
      get duration() { return model.duration; },
      get time() { return time; },
      timeUnit: "fs",
      get rate() { return model.rate; },
      get periodic() { return model.periodic; },
      advance(dtWall, speed = 1) {
        const dts = (Number(dtWall) || 0) * (Number(speed) || 0) * model.rate;
        if (dts !== 0) setTime(time + dts, dts > 0 ? 5 : undefined);   // ≤ 5 ms of physics a frame; the sim lags rather than stutters
        draw();
      },
      seek(t) { setTime(Number(t) || 0); draw(); },
      reset() { setTime(0); draw(); },
      readouts() { return model.readouts(); },
      caption() { return model.caption(); },
      setParam(key, value) {
        const next = Object.assign({}, cur, {[key]: value});
        const r = validate(next);
        if (r.errors.length) return {errors: r.errors};
        cur = r.spec;
        const keep = model.periodic ? time : 0;
        model = BUILDERS[cur.scene](cur);
        setTime(model.periodic ? keep : 0);
        draw();
        return {errors: []};
      },
      get spec() { return Object.assign({}, cur); },
      redraw: draw,
      destroy() {
        if (ro) ro.disconnect();
        if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
        canvas = null; ctx = null; ro = null;
      },
    };
    setTime(0);
    draw();
    return instance;
  }

  // ───────────────────────── presets ─────────────────────────
  const presets = [
    {id: "box-ground", title: "Particle in a box: ground state ψ₁",
      spec: {engine: "quantum", scene: "box", L: 1, c1: 1, c2: 0, c3: 0, c4: 0},
      keywords: ["particle in a box", "box", "infinite square well", "ground state", "stationary states", "eigenstates", "bound states"]},
    {id: "box-psi2", title: "Box: ψ₂ has a node in the middle",
      spec: {engine: "quantum", scene: "box", L: 1, c1: 0, c2: 1, c3: 0, c4: 0},
      keywords: ["particle in a box", "solving the box", "node", "eigenfunctions", "stationary states", "definite energy"]},
    {id: "box-mix12", title: "Box: ψ₁ + ψ₂ sloshes back and forth",
      spec: {engine: "quantum", scene: "box", L: 1, c1: 1, c2: 1, c3: 0, c4: 0},
      keywords: ["mixed states", "superposition", "time-dependent box", "time dependence", "beats", "expectation value", "emission"]},
    {id: "box-mix123", title: "Box: three states, and the revival",
      spec: {engine: "quantum", scene: "box", L: 1, c1: 1, c2: 0.8, c3: 0.6, c4: 0},
      keywords: ["mixed states in the box", "fourier series", "completeness", "time-dependent box", "superposition"]},
    {id: "well-states", title: "Finite well: bound states and penetration depth",
      spec: {engine: "quantum", scene: "well", V0: 5, a: 1, n: 1},
      keywords: ["finite square well", "finite well", "bound states", "quantized", "energy spectrum", "penetration depth"]},
    {id: "well-top", title: "Finite well: the top state leaks the most",
      spec: {engine: "quantum", scene: "well", V0: 5, a: 1, n: 4},
      keywords: ["penetration depth", "negative ke", "forbidden region", "finite square well", "decaying exponential"]},
    {id: "well-shallow", title: "Shallow well: only one bound state",
      spec: {engine: "quantum", scene: "well", V0: 0.3, a: 1, n: 1},
      keywords: ["finite square well", "shallow well", "bound states", "always one bound state"]},
    {id: "step-above", title: "Step with E > V₀: some still reflects",
      spec: {engine: "quantum", scene: "step", V0: 5, E: 7, sigma: 1},
      keywords: ["potential step", "step", "reflection", "transmission", "e > v0", "steady state", "r and t"]},
    {id: "step-below", title: "Step with E < V₀: total reflection, with penetration",
      spec: {engine: "quantum", scene: "step", V0: 5, E: 3, sigma: 1},
      keywords: ["potential step", "total reflection", "penetration depth", "forbidden region", "e < v0"]},
    {id: "barrier-tunnel", title: "Tunneling through a barrier (E < V₀)",
      spec: {engine: "quantum", scene: "barrier", V0: 5, L: 0.2, E: 4, sigma: 1},
      keywords: ["tunneling", "barrier", "square barrier", "classically impenetrable", "sinh", "stm", "scanning tunneling microscope", "alpha decay", "fusion"]},
    {id: "barrier-thicker", title: "Thicker barrier: tunneling dies off fast",
      spec: {engine: "quantum", scene: "barrier", V0: 5, L: 0.4, E: 4, sigma: 1},
      keywords: ["tunneling", "barrier width", "exponential", "stm", "scanning tunneling microscope", "gap"]},
    {id: "barrier-speedbump", title: "Speed bump (E > V₀): partial reflection",
      spec: {engine: "quantum", scene: "barrier", V0: 5, L: 0.5, E: 7, sigma: 1},
      keywords: ["speed bump", "speed bumps", "barrier", "e > v0", "partial reflection", "r + t = 1"]},
    {id: "packet-spread", title: "Free wave packet: moves and spreads",
      spec: {engine: "quantum", scene: "packet", sigma: 0.5, E: 2},
      keywords: ["wave packets", "wave packet", "group velocity", "spreading", "uncertainty", "fourier", "plane wave"]},
    {id: "packet-rest", title: "Packet at rest: spreading only",
      spec: {engine: "quantum", scene: "packet", sigma: 0.3, E: 0},
      keywords: ["uncertainty", "heisenberg", "wave packets", "spreading", "momentum"]},
    {id: "osc-ground", title: "Oscillator ground state ψ₀",
      spec: {engine: "quantum", scene: "oscillator", hw: 1, c0: 1, c1: 0, c2: 0, c3: 0, xd: 0},
      keywords: ["harmonic oscillator", "quantum harmonic oscillator", "ground state", "zero-point energy", "oscillator"]},
    {id: "osc-mix01", title: "Oscillator: ψ₀ + ψ₁ swings at ω",
      spec: {engine: "quantum", scene: "oscillator", hw: 1, c0: 1, c1: 1, c2: 0, c3: 0, xd: 0},
      keywords: ["harmonic oscillator", "superposition", "oscillator", "expectation value", "time dependence"]},
    {id: "osc-coherent", title: "Coherent state: swings like a mass on a spring",
      spec: {engine: "quantum", scene: "oscillator", hw: 1, c0: 1, c1: 0, c2: 0, c3: 0, xd: 0.6},
      keywords: ["harmonic oscillator", "coherent state", "classical limit", "oscillator"]},
  ];

  const scenes = {};
  for (const [k, s] of Object.entries(SCENES)) scenes[k] = {title: s.title, params: s.params};

  const core = {
    HBAR, H2M, MASS, N_LIMIT, N_LIMIT_STEPPED,
    fft, fftK, nextPow2,
    sturmCount, tridiagEigenvalues, tridiagEigenvector,
    boxEnergy, boxPsi,
    finiteWellAnalytic, finiteWellNumeric, wellMesh, meshHamiltonian,
    oscX0, oscillatorNumericLevels, hermiteFunctions,
    barrierT, barrierTSheet, stepR, transferMatrix, spectrumAverage,
    planScatter, makeScatterSim, runScatter,
    planPacket, makeFreePacket,
    buildModel: spec => { const v = validate(spec); if (v.errors.length) throw new Error(v.errors.join(" ")); return BUILDERS[v.spec.scene](v.spec); },
    fmt,
  };

  root.SimEngines = root.SimEngines || {};
  root.SimEngines.quantum = {title: "Quantum, one dimension", scenes, validate, create, presets, core};
})();
