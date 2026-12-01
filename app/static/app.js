"use strict";
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const readLocal = (key, fallback) => { try { return JSON.parse(localStorage.getItem("catchup:" + key)) ?? fallback; } catch { return fallback; } };
let storageFailed = false;
function writeLocal(key, value) {
  try { localStorage.setItem("catchup:" + key, JSON.stringify(value)); }
  catch { if (!storageFailed) { storageFailed = true; showError("Browser storage is full or unavailable. Drafts and saved notes cannot be retained here."); } }
}
const MODELS = {claude:[["opus","Opus"],["sonnet","Sonnet"]],codex:[["","Codex default"]]};
const state = {courses:[],sessions:[],current:null,course:null,view:"session",running:false,pending:[],uploading:0,
  plan:null,progress:"",materials:[],resourceError:null,resourceLoading:false,
  saved:readLocal("saved",[]),theme:readLocal("theme","system"),preferences:readLocal("preferences",{engine:"claude",model:"opus"}),
  planQuery:"",planStatus:"all",materialQuery:"",route:0,jumpIndex:null,ready:false};
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const isDark = () => state.theme === "dark" || (state.theme === "system" && systemTheme.matches);
function initDiagrams() { mermaid.initialize({startOnLoad:false,securityLevel:"strict",theme:isDark()?"dark":"neutral",fontFamily:"Inter, sans-serif"}); }
function applyTheme() {
  document.documentElement.dataset.theme = isDark() ? "dark" : "light";
  $("#theme").value = state.theme; writeLocal("theme",state.theme);
  initDiagrams(); blockCache.clear();
  if (state.current && !state.running) renderMessages();
  if (state.view !== "session") renderWorkspace();
}
async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  if (!r.ok) throw new Error((await r.json().catch(()=>({}))).error || `Request failed (${r.status}).`);
  return r.json();
}
let noticeTimer;
function announce(text) { clearTimeout(noticeTimer); $("#notice").textContent = text; noticeTimer = setTimeout(()=>$("#notice").textContent="",5000); }
function showError(text) { $("#error-notice").replaceChildren(document.createTextNode(text)); const b=document.createElement("button"); b.textContent="Dismiss"; b.onclick=()=>$("#error-notice").replaceChildren(); $("#error-notice").append(b); }
function safeAction(fn) { return (...args) => Promise.resolve().then(()=>fn(...args)).catch(e=>showError(e.message)); }
function modal(id) { const d=$(id); if (!d.open) d.showModal(); return d; }
function closeDialog(el) { el.closest("dialog")?.close(); }
$$('[data-close]').forEach(b=>b.onclick=()=>closeDialog(b));
$$('dialog').forEach(d=>d.addEventListener("click",e=>{ if (e.target===d) {const r=d.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)d.close();} }));
// ---------------------------------------------------------------- rendering
const blockCache = new Map();
let mermaidSeq = 0;
const SPECIAL = ["plot", "mermaid", "svg"];

function extractBlocks(src) {
  const blocks = [];
  let tail = "";
  if (((src.match(/```/g) || []).length) % 2 === 1) {      // unclosed fence while streaming
    const k = src.lastIndexOf("```");
    tail = src.slice(k); src = src.slice(0, k);
  }
  src = src.replace(/```(plot|mermaid|svg|sim)[^\n]*\n([\s\S]*?)```/g, (_, lang, code) => {
    blocks.push({ lang, code: code.trim() });
    return `\n\n<div class="ph-block" data-i="${blocks.length - 1}"></div>\n\n`;
  });
  if (tail) {
    const lang = (tail.match(/^```(\w*)/) || [])[1];
    src += SPECIAL.includes(lang) ? `\n\n<div class="drawing">drawing ${lang}…</div>\n\n` : tail + "\n```";
  }
  return [src, blocks];
}

function protectMath(src) {
  const store = [];
  const put = (t, display) => { store.push({ t, display }); return `@@M${store.length - 1}@@`; };
  const parts = src.split(/(```[\s\S]*?```|`[^`\n]+`)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => put(t, true))
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => put(t, true))
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => put(t, false))
      .replace(/(^|[^\\$])\$(?=\S)([^$\n]*?\S)\$(?!\d)/g, (_, pre, t) => pre + put(t, false));
  }
  return [parts.join(""), store];
}

function tex(m) {
  if (!m) return "";
  try { return katex.renderToString(m.t, { displayMode: m.display, throwOnError: false, strict: "ignore", trust: false }); }
  catch (e) { return `<code>${esc(m.t)}</code>`; }
}

// The tutor's hidden score line (<!-- check: right -->, momentum.js) never shows, even half-streamed.
const stripChecks = s => String(s ?? "").replace(/<!--\s*check\s*:[\s\S]*?-->/gi, "").replace(/<!--\s*(?:c(?:h(?:e(?:c(?:k[\s\S]*)?)?)?)?)?$/i, "");
// Tutor replies and course files are partly untrusted (lecture text can carry hidden instructions), so what they
// render can't phish or phone home: no forms, inputs, <style> or overlays, and images only from this app.
// The page's Content-Security-Policy (server.py PAGE_CSP) is the second line of defence.
const MD_PURIFY = { FORBID_TAGS: ["form", "input", "button", "textarea", "select", "option", "style", "link", "meta", "base",
  "video", "audio", "source", "track", "iframe", "frame", "object", "embed", "dialog", "foreignObject"],
  FORBID_ATTR: ["style", "srcset", "background", "poster", "formaction", "action", "ping", "autofocus"] };
const SVG_PURIFY = { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ["style", "foreignObject", "a", "script"],
  FORBID_ATTR: ["style"] };
const localUrl = v => /^(\/(?!\/)|#|data:image\/|blob:)/i.test(String(v || "").trim());
const isLink = node => node.nodeName.toLowerCase() === "a";
DOMPurify.addHook("uponSanitizeAttribute", (node, data) => {
  const name = data.attrName.toLowerCase();
  if (!["src", "href", "xlink:href", "data", "poster"].includes(name)) return;
  const v = String(data.attrValue || "").trim();
  if (localUrl(v)) return;
  if (isLink(node) && /^(https?:|mailto:)/i.test(v)) return;  // a link goes somewhere only if the student clicks it
  data.keepAttr = false;
});
function stripExternal(root) {  // mermaid's own output isn't run through DOMPurify: drop remote references after rendering
  root.querySelectorAll("*").forEach(n => {
    for (const a of [...n.attributes]) {
      const name = a.name.toLowerCase(), v = a.value;
      if (["src", "href", "xlink:href"].includes(name) && !localUrl(v) && !(isLink(n) && /^https?:/i.test(v))) n.removeAttribute(a.name);
      else if (/url\(\s*['"]?\s*(?!#|data:)[a-z][a-z0-9+.-]*:/i.test(v)) n.removeAttribute(a.name);
    }
  });
}
function renderMarkdown(el, src) {
  const [s1, blocks] = extractBlocks(stripChecks(src));
  const [s2, maths] = protectMath(s1);
  let html = DOMPurify.sanitize(marked.parse(s2, { gfm: true, breaks: false }), MD_PURIFY);
  html = html.replace(/<p>\s*@@M(\d+)@@\s*<\/p>/g, (_, i) => maths[+i].display ? tex(maths[+i]) : `<p>${tex(maths[+i])}</p>`)
             .replace(/@@M(\d+)@@/g, (_, i) => tex(maths[+i]));
  el.innerHTML = html;
  $$(".ph-block", el).forEach(div => renderBlock(div, blocks[+div.dataset.i]));
  $$("img", el).forEach(img => {
    img.loading = "lazy";
    const fig = document.createElement("figure");
    const parent = img.parentElement;
    const target = parent?.tagName === "P" && parent.childNodes.length === 1 ? parent : img;
    target.replaceWith(fig);
    const button = document.createElement("button");
    button.className = "image-button";
    button.setAttribute("aria-label", "Enlarge " + (img.alt || "image"));
    button.onclick = () => openLightbox(img.src,img.alt);
    button.append(img); fig.append(button);
    const cap = document.createElement("figcaption"); cap.className="figure-caption";
    const label = document.createElement("span"); label.textContent=img.alt || "Attached image"; cap.append(label);
    const zoom = document.createElement("button"); zoom.className="text-button"; zoom.textContent="Enlarge";
    zoom.onclick=()=>openLightbox(img.src,img.alt); cap.append(zoom);
    const source = sourceFile(img.src);
    if (source) { const a=document.createElement("a");a.href=source;a.textContent="Original PDF";cap.append(a); }
    fig.append(cap);
  });
  // setAttribute: an SVG <a>'s .target is read-only, and assigning it threw and stopped the whole session rendering.
  $$("a", el).forEach(a => { a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener noreferrer"); });
}

// Interactive plots keep their DOM node (and its zoom, sliders and hover state) across the re-renders that
// streaming and refreshes cause; a node already showing elsewhere gets a fresh twin.
const plotNodes = new Map();
function renderBlock(div, b) {
  const key = b.lang + "\u0000" + b.code;
  div.className = "fig fig-" + b.lang;
  const fail = e => { div.innerHTML = `<div class="fig-err">Couldn't draw this ${b.lang} (${esc(e.message || e)})</div><pre><code>${esc(b.code)}</code></pre>`; };
  if (b.lang === "plot") {
    try {
      let node = plotNodes.get(key);
      if (!node || node.isConnected) { node = Plot.render(JSON.parse(b.code)); plotNodes.set(key, node); }
      div.replaceChildren(node);
    } catch (e) { fail(e); }
    return;
  }
  if (b.lang === "sim") {   // sim.js: a card that opens the simulation room on this spec
    try { window.simCard ? window.simCard(div, b.code) : fail(new Error("the simulation room isn't loaded")); } catch (e) { fail(e); }
    return;
  }
  if (blockCache.has(key)) { div.innerHTML = blockCache.get(key); return; }
  try {
    if (b.lang === "svg") {
      const clean = DOMPurify.sanitize(b.code, SVG_PURIFY);
      if (!clean.trim()) throw new Error("empty after sanitizing");
      div.innerHTML = clean; blockCache.set(key, clean);
    } else if (b.lang === "mermaid") {
      div.innerHTML = `<div class="drawing">drawing diagram…</div>`;
      mermaid.render("mmd" + (++mermaidSeq), b.code)
        .then(({ svg }) => { div.innerHTML = svg; stripExternal(div); blockCache.set(key, div.innerHTML); })
        .catch(fail);
    }
  } catch (e) { fail(e); }
}

// Navigation, course resources, and sessions.
const courseInfo = () => state.courses.find(c=>c.slug===state.course);
const courseTitle = slug => state.courses.find(c=>c.slug===slug)?.title || slug;
const totalFor = c => Object.values(c.counts).reduce((sum,n)=>sum+n,0);
function ago(t) { const d=Math.max(0,Date.now()/1000-t);return d<90?"just now":d<3600?`${Math.round(d/60)}m ago`:d<86400?`${Math.round(d/3600)}h ago`:`${Math.round(d/86400)}d ago`; }
function courseLinks() { return state.courses.map(c=>{
  const total=totalFor(c), k=c.counts;
  const segment=(n,cls="")=>n?`<span class="${cls}" style="width:${total?n/total*100:0}%"></span>`:"";
  return `<a class="course-link ${state.course===c.slug?"on":""}" href="#course/${c.slug}" ${state.course===c.slug?'aria-current="page"':""}><span class="course-top"><span>${esc(c.title)}</span><small>${k.mastered}/${total} mastered</small></span><span class="course-progress" aria-hidden="true">${segment(k.mastered)}${segment(k.shaky,"shaky")}${segment(k["in progress"],"active")}</span><span class="sr-only">${k.mastered} of ${total} concepts mastered${k.shaky?`, ${k.shaky} shaky`:""}</span></a>`;
}).join(""); }
function sessionLinks() { return state.sessions.slice(0,8).map(s=>`<a class="sess ${state.current?.id===s.id?"on":""}" href="#${s.id}" title="${esc(s.title || "Untitled session")}" ${state.current?.id===s.id?'aria-current="page"':""}><span class="sess-title">${esc(s.title || "Untitled session")}</span><span class="sess-meta">${esc(courseTitle(s.course))} · ${esc(s.engine)} · ${ago(s.updated)}</span></a>`).join("") || '<p class="empty">Your sessions will appear here.</p>'; }
function renderSide() {
  $("#course-count").textContent=state.courses.length;
  const onCal=state.view==="calendar"&&!state.course;$("#week-link").classList.toggle("on",onCal);
  if(onCal)$("#week-link").setAttribute("aria-current","page");else $("#week-link").removeAttribute("aria-current");
  $("#courses").innerHTML=courseLinks(); $("#sessions").innerHTML=sessionLinks();
  if ($("#nav-dialog").open) renderMobileNav();
}
async function refreshSide() {
  [state.courses,state.sessions,state.profile]=await Promise.all([api("/api/courses"),api("/api/sessions"),api("/api/profile").catch(()=>({}))]);
  if(!state.profile?.name&&!state.courses.length){location.replace("/setup");return;}
  if(!localStorage.getItem("catchup:preferences")&&MODELS[state.profile?.engine])state.preferences={engine:state.profile.engine,model:MODELS[state.profile.engine][0][0]};
  renderSide();
}
function renderMobileNav() { $("#mobile-nav").innerHTML=`<button class="primary wide" data-new>${icon("plus")}New study session</button><button class="search-trigger" data-search>${icon("search")}Commands and search</button><a class="week-link" href="#calendar">${icon("calendar")}<span>This week</span><small>All courses, one plan</small></a><div class="side-section"><h2>My courses</h2></div>${courseLinks()}<div class="side-section"><h2>Recent sessions</h2><button class="text-button" data-search>All</button></div>${sessionLinks()}<div class="side-bottom"><label for="mobile-theme">Color theme</label><select id="mobile-theme"><option value="system">System theme</option><option value="light">Light theme</option><option value="dark">Dark theme</option></select></div>`;
  $("#mobile-nav").insertAdjacentHTML("afterbegin", '<button class="ghost wide" data-learn>Learn something new</button>');
  $("#mobile-theme").value=state.theme;
  $("#mobile-theme").onchange=e=>{state.theme=e.target.value;applyTheme();};
}
$("#btn-nav").onclick=()=>{renderMobileNav();modal("#nav-dialog");};
$("#mobile-nav").onclick=e=>{if(e.target.closest("[data-new]")){ $("#nav-dialog").close();openNew(); } if(e.target.closest("[data-search]")){ $("#nav-dialog").close();openSearch(); } if(e.target.closest("a"))$("#nav-dialog").close();};
// Guard route changes during a turn; a response must stay with its own session.
document.addEventListener("click",e=>{
  const a=e.target.closest('a[href^="#"]');
  if (a && state.running && a.getAttribute("href")!=="#view-heading") {e.preventDefault();showError("Stop the response or wait for it to finish before switching sessions.");}
},true);
function saveDraft() {
  if (!state.current) return;
  writeLocal("draft:"+state.current.id,{text:$("#input").value,pending:state.pending});
  $("#draft-label").textContent=($("#input").value || state.pending.length)?"Draft saved":"";
}
function restoreDraft() {
  const d=state.current?readLocal("draft:"+state.current.id,{}):{};
  $("#input").value=d.text||"";state.pending=Array.isArray(d.pending)?d.pending:[];
  renderPending();autosize();$("#draft-label").textContent=($("#input").value||state.pending.length)?"Draft restored":"";
}
function updateHeader() {
  const c=courseInfo(); $("#course-name").textContent=c?.name || "Your study workspace";
  $("#view-heading").textContent=c?.title || "Catch-up";
  const s=state.current; const engine=$("#bar-engine");engine.hidden=!s;
  engine.textContent=s?(s.engine==="codex"?"Codex":`Claude ${s.model||""}`.trim()):"";
  $("#btn-options").hidden=!s; $("#btn-wrap").hidden=!s?.messages.length;
  document.title=`${c?c.title+" · ":""}Catch-up`;
  $("#saved-count").textContent=state.saved.filter(b=>b.course===state.course).length||"";
}
async function loadResources() {
  const course=state.course;
  state.plan=null;state.progress="";state.materials=[];state.resourceError=null;state.resourceLoading=true;
  renderFocus();
  try {
    const [plan,progress,materials]=await Promise.all([api(`/api/plan/${course}`),api(`/api/progress/${course}`),api(`/api/materials/${course}`)]);
    if(state.course!==course)return;
    state.plan=plan;state.progress=progress.markdown;state.materials=materials;
  } catch(e) {if(state.course===course)state.resourceError=e.message;}
  if(state.course!==course)return;
  state.resourceLoading=false; renderFocus(); renderPrepWidget();
  if(state.view!=="session")renderWorkspace();
}
async function openSession(sid) {
  if(state.running) {if(state.current)history.replaceState(null,"",`#${state.current.id}`);return;}
  saveDraft();const route=++state.route; const s=await api("/api/session/"+encodeURIComponent(sid));
  if(route!==state.route)return;
  state.current=s;state.course=s.course;state.view="session";resetFilters();restoreDraft();restoreStep();
  renderMessages();updateHeader();renderSide();setView("session",false);window.coachOpen?.();window.momentumOpen?.();window.bossOpen?.();
  loadCalendar().then(()=>{if(state.current?.id===s.id){renderFocus();window.momentumOpen?.();}}).catch(()=>{});
  await loadResources(); if(route!==state.route)return;
  if(state.jumpIndex!==null){jumpToMessage(state.jumpIndex);state.jumpIndex=null;} else scrollDown(true);
  if(state.ready)$("#view-heading").focus({preventScroll:true});
  if(s.running)recoverTurn(s.id);
}
function resetFilters(){state.planQuery="";state.planStatus="all";state.materialQuery="";}
async function openCourse(slug) {
  if(state.running)return;
  const latest=state.sessions.find(s=>s.course===slug);
  if(latest){await openSession(latest.id);history.replaceState(null,"",`#${latest.id}`);return;}
  saveDraft();++state.route;state.current=null;state.course=slug;state.view="session";resetFilters();
  $("#msgs").replaceChildren();restoreDraft();updateHeader();renderSide();setView("session",false);
  await loadResources();if(state.ready)$("#view-heading").focus({preventScroll:true});
}
async function route() {
  const hash=location.hash.slice(1);
  if(state.running){history.replaceState(null,"",`#${state.current.id}`);return;}
  if(hash==="calendar"){await openCalendar();return;}
  if(hash.startsWith("course/")){const slug=hash.slice(7);if(!state.courses.some(c=>c.slug===slug))throw new Error("Course not found.");await openCourse(slug);}
  else if(hash) await openSession(hash);
  else {
    const route=++state.route,cal=await loadCalendar().catch(()=>null);
    if(route!==state.route)return;
    if(cal?.exams.some(e=>e.days_left<=14)){await openCalendar();return;}
    saveDraft();state.current=null;state.course=null;updateHeader();renderSide();setView("session",false);renderWelcome();
  }
}
// One study calendar across every course (calendar.js).
async function openCalendar() {
  if(state.running)return;
  saveDraft();++state.route;state.current=null;state.course=null;resetFilters();
  updateHeader();$("#course-name").textContent="All courses";$("#view-heading").textContent="This week";document.title="This week · Catch-up";
  setView("calendar",false);renderSide();
  try{await loadCalendar();}catch(e){showError(e.message);}
  if(state.view==="calendar"&&!state.course)renderWorkspace();
  if(state.ready)$("#workspace h2")?.focus({preventScroll:true});
}
window.addEventListener("hashchange",safeAction(route));
function setView(view,focus=true) {
  state.view=view;$("#view-nav").hidden=!state.course;
  $$("#view-nav button").forEach(b=>{if(b.dataset.view===view)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");});
  $("#chat").hidden=view!=="session";$("#workspace").hidden=view==="session";
  $("#composer").hidden=view!=="session"||!state.current;
  renderFocus();renderPrepWidget();hidePrepTip();
  if(view!=="session")renderWorkspace();else renderWelcome();
  window.sheetSync?.();
  if(view==="prep")refreshPrep().catch(e=>showError(e.message)); // re-read roadmap.md every time the view opens
  if(focus){if(view==="session")$("#chat").focus({preventScroll:true});else $("#workspace h2")?.focus({preventScroll:true});}
}
$("#view-nav").onclick=e=>{const b=e.target.closest("[data-view]");if(b)setView(b.dataset.view);};
function activeConcept() {return state.plan?.lectures.flatMap(l=>l.concepts).find(c=>c.status==="in progress") || state.plan?.lectures.flatMap(l=>l.concepts).find(c=>c.status==="shaky");}
function renderFocus() {
  const strip=$("#focus-strip");strip.hidden=state.view!=="session"||!state.current;
  if(strip.hidden)return;
  const cal=calFocus();
  if(cal){const marks=cal.block?.ids.length?`<span class="focus-gradient">${cal.block.ids.map(id=>`<span class="mk ${cal.block.done_ids.includes(id)?"mk-mastered":"mk-queued"}" data-mk="${esc(cal.block.course+":"+id)}" title="${esc(id)}"></span>`).join("")}<span>${esc(cal.gradient)}</span></span>`:"";
    strip.innerHTML=`<div><span class="focus-label">${esc(cal.label)}</span><span class="focus-title" title="${esc(cal.title)}">${esc(cal.title)}</span>${marks}</div>${cal.switchTo?`<button class="text-button" data-cal-switch>Switch ${icon("out")}</button>`:""}<button class="text-button" data-calendar>This week ${icon("out")}</button>`;return;}
  const concept=activeConcept();const c=courseInfo();
  strip.innerHTML=`<div><span class="focus-label">${concept?"Continue with":"Study session"}</span><span class="focus-title" title="${esc(concept?.title || state.current.title)}">${concept?`${esc(concept.id)} &nbsp; ${esc(concept.title.split(":")[0])}`:esc(state.current.title || c?.title)}</span></div><button class="text-button" data-plan>View plan ${icon("out")}</button>`;
}
$("#focus-strip").onclick=e=>{if(e.target.closest("[data-plan]"))setView("plan");
  if(e.target.closest("[data-calendar]"))location.hash="calendar";
  if(e.target.closest("[data-cal-switch]")){const next=calFocus()?.switchTo;if(next)safeAction(()=>calStart(next))();}};
function renderWelcome() {
  const el=$("#session-intro");
  if(state.current?.messages.length){el.replaceChildren();return;}
  if(!state.course){
    $("#msgs").replaceChildren();
    const first=esc((state.profile?.name||"").split(" ")[0]);
    if(!state.courses.length){el.innerHTML=`<h2>${first?`Welcome, ${first}.`:"Welcome to Catch-up."}</h2><p>No courses yet. Sign in to Canvas and pick your courses, and Catch-up downloads your lecture notes.</p><p><a class="button primary" href="/setup#courses">Set up my courses</a></p>`;return;}
    el.innerHTML=`<h2>Pick up where you left off${first?`, ${first}`:""}.</h2><p>Your lecture notes, a clear path through them, and a tutor who takes it one question at a time.</p><div class="welcome-courses">${state.courses.map(c=>`<a class="welcome-course" href="#course/${c.slug}"><strong>${esc(c.title)}</strong><span>${esc(c.name)}<br>${c.has_roadmap?`${c.counts.mastered} of ${totalFor(c)} concepts mastered`:"No study plan yet"}</span></a>`).join("")}</div>${state.courses.some(c=>!c.has_roadmap)?`<p class="subtle">A course without a study plan? <a href="/setup#plans">Make one in Setup</a>, or start a session and ask the tutor to build it.</p>`:""}`;return;
  }
  const c=courseInfo();
  el.innerHTML=`<h2>${state.current?"What are we working on?":"Ready when you are."}</h2><p>${state.current?"Choose a starting point below or write your own question. Your tutor will use your course notes and saved progress.":`Start a session for ${esc(c?.title)} or explore the study plan and materials first.`}</p><button class="primary" id="intro-start">${state.current?"Choose a study mode":"Start a study session"}</button>`;
  $("#intro-start").onclick=()=>state.current?openModes():openNew(state.course);
}
function renderMessages() {$("#msgs").replaceChildren();state.current?.messages.forEach((m,i)=>{try{addMessage(m,i);}catch(e){console.warn("message",i,"failed to render",e);const d=document.createElement("article");d.className="msg tutor";d.textContent="This message couldn't be displayed.";$("#msgs").append(d);}});renderWelcome();}
function uploadUrl(p) {return p.replace(/^courses\/([^/]+)\/uploads\//,"/uploads/$1/");}
function addMessage(m,index,live=false) {
  const div=document.createElement("article");div.className="msg "+(m.role==="user"?"user":"tutor");div.id="message-"+index;div.dataset.index=index;
  div.innerHTML=`<div class="msg-label">${m.role==="user"?"You":`${icon("book")}Tutor`}</div>`;
  if(m.role==="user"){
    const bubble=document.createElement("div");bubble.className="bubble";bubble.textContent=m.text;div.append(bubble);
    (m.files||[]).forEach(f=>{const a=document.createElement("a");a.className="file-chip";a.href=f.url||uploadUrl(f.path);a.target="_blank";a.rel="noopener";a.innerHTML=icon("file");const t=document.createElement("span");t.textContent=f.name||f.path.split("/").pop();a.append(t);bubble.append(a);});
    (m.images||[]).forEach((p,i)=>{const b=document.createElement("button");b.className="image-button";b.setAttribute("aria-label",`Enlarge attached work ${i+1}`);const img=document.createElement("img");img.src=uploadUrl(p);img.alt=`Attached work ${i+1}`;img.className="thumb";b.append(img);b.onclick=()=>openLightbox(img.src,img.alt);bubble.append(b);});
  } else {
    const md=document.createElement("div");md.className="md";div.append(md);renderMarkdown(md,m.text);
    if(!live) addMessageActions(div,m,index);
  }
  if(m.error){const err=document.createElement("p");err.className="err";err.textContent=m.error;div.append(err);}
  $("#msgs").append(div);return div;
}
function savedKey(sid,index){return sid+":"+index;}
function addMessageActions(div,m,index) {
  if(!m.text)return;
  const key=savedKey(state.current.id,index), saved=state.saved.some(s=>s.key===key);
  const tools=document.createElement("div");tools.className="message-actions";
  tools.innerHTML=`<button class="text-button" data-copy>${icon("copy")}Copy</button><button class="text-button" data-save aria-pressed="${saved}">${icon("save")}${saved?"Saved":"Save for review"}</button>`;
  $("[data-copy]",tools).onclick=safeAction(async()=>{await navigator.clipboard.writeText(stripChecks(m.text).trim());announce("Copied explanation.");});
  $("[data-save]",tools).onclick=()=>{
    if(state.saved.some(s=>s.key===key))state.saved=state.saved.filter(s=>s.key!==key);
    else state.saved.push({key,session:state.current.id,index,course:state.course,text:m.text,title:state.current.title||"Study session",savedAt:Date.now()});
    writeLocal("saved",state.saved);updateSavedButtons();updateHeader();announce(state.saved.some(s=>s.key===key)?"Saved for review in this browser.":"Removed saved note.");
  };
  div.append(tools);
}
function updateSavedButtons(){ $$("#msgs .msg.tutor").forEach(div=>{const b=$("[data-save]",div);if(!b)return;const saved=state.saved.some(s=>s.key===savedKey(state.current.id,div.dataset.index));b.setAttribute("aria-pressed",String(saved));b.innerHTML=icon("save")+(saved?"Saved":"Save for review");}); }
function scrollDown(force=false) {const c=$("#chat");if(force||c.scrollHeight-c.scrollTop-c.clientHeight<200)c.scrollTop=c.scrollHeight;updateLatest();}
function updateLatest(){const c=$("#chat");$("#btn-latest").hidden=c.scrollHeight-c.scrollTop-c.clientHeight<240;}
$("#chat").addEventListener("scroll",updateLatest,{passive:true});$("#btn-latest").onclick=()=>scrollDown(true);
function jumpToMessage(index){setView("session",false);requestAnimationFrame(()=>{const el=$("#message-"+index);if(el){el.setAttribute("tabindex","-1");el.scrollIntoView({block:"start"});el.focus({preventScroll:true});}});}

// Real roadmap data, exposed without changing the original files.
function statusChip(status){const cls=status.startsWith("mastered")?"mastered":status==="in progress"?"active":status==="shaky"?"shaky":"";return `<span class="chip ${cls}">${esc(status)}</span>`;}
function pageHead(title,description,action=""){return `<div class="page-head"><div><h2 tabindex="-1">${title}</h2><p>${description}</p></div>${action}</div>`;}
function emptyPanel(title,detail){return `<div class="empty-panel"><h3>${title}</h3><p>${detail}</p></div>`;}
function renderWorkspace() {
  if(state.view==="session")return;
  const box=$("#workspace");box.replaceChildren();const inner=document.createElement("div");inner.className="page-inner";box.append(inner);
  if(state.view==="calendar"){inner.classList.add("wide");renderCalendar(inner);return;}
  if(state.resourceLoading){inner.innerHTML='<p class="empty" role="status">Loading course resources…</p>';return;}
  if(state.resourceError){inner.innerHTML=`${emptyPanel("Couldn’t load course resources.",esc(state.resourceError))}<button class="ghost" id="retry-resources">Try again</button>`;$("#retry-resources").onclick=safeAction(loadResources);return;}
  if(state.view==="plan")renderPlan(inner);
  if(state.view==="prep")renderPrep(inner);
  if(state.view==="progress")renderProgress(inner);
  if(state.view==="materials")renderMaterials(inner);
  if(state.view==="saved")renderSaved(inner);
}
function renderPlan(el) {
  const c=courseInfo(),k=c?.counts||{},plan=state.plan;
  const active=activeConcept();
  el.innerHTML=pageHead("Your study plan","Follow the concept queue, revisit shaky ideas, or choose a specific lecture.",active?`<button class="ghost" id="plan-continue">Continue ${esc(active.id)}</button>`:"")+
    `<div class="plan-summary"><span><strong>${k.mastered||0}</strong>mastered</span><span><strong>${k.shaky||0}</strong>shaky</span><span><strong>${k["in progress"]||0}</strong>in progress</span><span><strong>${k.queued||0}</strong>queued</span>${k["no notes yet"]?`<span><strong>${k["no notes yet"]}</strong>without notes</span>`:""}</div>`+
    `<details class="target-details"><summary>Next class & exam from your roadmap</summary><p><strong>Next class:</strong> ${esc(c?.next_class||"Not recorded yet.")}</p><p><strong>Next exam:</strong> ${esc(c?.next_exam||"Not recorded yet.")}</p></details>`+
    (plan?.fast_path?`<div class="fast-path"><strong>Fast path to next class</strong>${esc(plan.fast_path.split("\n")[0])}${plan.fast_path.includes("\n")?`<details><summary>Latest checkpoint</summary><p>${esc(plan.fast_path.split("\n").slice(1).join("\n"))}</p></details>`:""}</div>`:"")+
    `<div class="resource-controls"><label class="sr-only" for="plan-search">Search concepts or lectures</label><input type="search" id="plan-search" placeholder="Find a concept or lecture…" value="${esc(state.planQuery)}"><label class="sr-only" for="plan-status">Filter concept status</label><select id="plan-status"><option value="all">All statuses</option><option value="in progress">In progress</option><option value="shaky">Shaky</option><option value="queued">Queued</option><option value="mastered">Mastered</option><option value="no notes yet">No notes yet</option></select></div><details class="original-plan"><summary>Read lecture details, practice & the full roadmap</summary><div class="md" id="original-roadmap"></div></details><div id="plan-results"></div>`;
  if(active)$("#plan-continue").onclick=()=>studyConcept(active.id);
  $("#plan-status").value=state.planStatus;
  $("#plan-search").oninput=e=>{state.planQuery=e.target.value;renderConcepts();};
  $("#plan-status").onchange=e=>{state.planStatus=e.target.value;renderConcepts();};
  $(".original-plan",el).addEventListener("toggle",e=>{if(e.target.open)renderMarkdown($("#original-roadmap"),plan?.markdown||"_No roadmap yet._");});
  renderConcepts();
}
function renderConcepts() {
  const box=$("#plan-results");if(!box)return;
  const q=state.planQuery.toLowerCase();let count=0;
  const lectures=(state.plan?.lectures||[]).map(l=>{
    const concepts=l.concepts.filter(c=>(state.planStatus==="all"||c.status.startsWith(state.planStatus))&&`${c.id} ${c.title} ${l.title}`.toLowerCase().includes(q));
    count+=concepts.length;if(!concepts.length)return "";
    const source=l.source.match(/files\/(\d+)_/);const sourceLink=source?`<a href="/file/${state.course}/${source[1]}" target="_blank" rel="noopener">Open lecture notes ↗</a>`:"";
    return `<section class="lecture"><h3>${esc(l.title)}${window.bossBadge?.(l)||""}</h3><p class="lecture-source">${sourceLink}</p>${concepts.map(c=>`<div class="concept"><span class="concept-id">${esc(c.id)}</span><div><div class="concept-title">${esc(c.title)}</div><div class="concept-meta"><span>Pages ${esc(c.pages||"not listed")}</span>${c.prerequisites&&c.prerequisites!=="—"?`<span>Builds on ${esc(c.prerequisites)}</span>`:""}</div></div><div class="concept-actions">${statusChip(c.status)}${c.status==="no notes yet"?"":`<button class="ghost" data-concept="${esc(c.id)}">Study this</button>`}</div></div>`).join("")}</section>`;
  }).join("");
  box.innerHTML=`<div class="result-count" role="status">${count} ${count===1?"concept":"concepts"}</div>`+(lectures||emptyPanel("No concepts found.","Try another search or choose All statuses."));
  $$('[data-concept]',box).forEach(b=>b.onclick=()=>studyConcept(b.dataset.concept));
}
function studyConcept(id) {
  const concept=state.plan?.lectures.flatMap(l=>l.concepts).find(c=>c.id===id);
  if(concept)preparePrompt(`Teach me concept ${concept.id} from ${courseTitle(state.course)}: ${concept.title}. Use the source pages and check what I already know first, one question at a time.`);
}

function renderProgress(el) {
  el.innerHTML=pageHead("Progress & misconceptions","What your tutor recorded: the ideas you’ve mastered, what needs practice, and where to resume.",'<button class="ghost" id="progress-refresh">Refresh</button>')+`<p class="help">Progress updates through your tutor’s mastery checks. Use Wrap up to record a recap before leaving.</p>${typeof coachCards==="function"?coachCards(state.plan):""}<div class="md" id="progress-doc"></div>`;
  window.coachWire?.(el);
  renderMarkdown($("#progress-doc"),state.progress||"_No progress recorded yet. Start a session and your tutor will record what you learn._");
  $("#progress-refresh").onclick=safeAction(async()=>{await refreshSide();await loadResources();announce("Progress refreshed.");});
}
function renderMaterials(el) {
  el.innerHTML=pageHead("Course materials","Your original lecture notes, assignments and reference files. Open a file to read or download it.")+`<div class="resource-controls"><label class="sr-only" for="material-search">Search materials</label><input id="material-search" type="search" placeholder="Find lecture notes, homework, supplements…" value="${esc(state.materialQuery)}"></div><div id="material-results"></div>`;
  $("#material-search").oninput=e=>{state.materialQuery=e.target.value;renderMaterialResults();};renderMaterialResults();
}
function renderMaterialResults() {
  const items=state.materials.filter(m=>m.name.toLowerCase().includes(state.materialQuery.toLowerCase()));
  $("#material-results").innerHTML=`<div class="result-count" role="status">${items.length} ${items.length===1?"file":"files"}</div>`+items.map(m=>`<a class="material" href="${esc(m.url)}" target="_blank" rel="noopener">${icon("file")}<div><strong>${esc(m.name.replace(/_/g," "))}</strong><small>${esc(m.type)} · ${m.bytes>1048576?(m.bytes/1048576).toFixed(1)+" MB":Math.max(1,Math.round(m.bytes/1024))+" KB"}</small></div>${icon("out")}<span class="sr-only">Opens in a new tab</span></a>`).join("")||"";
  if(!items.length)$("#material-results").insertAdjacentHTML("beforeend",emptyPanel("No files found.",state.materialQuery?"Try a shorter title or lecture number.":"Course files will appear here after your notes are synced."));
}
function renderSaved(el) {
  const notes=state.saved.filter(s=>s.course===state.course).sort((a,b)=>b.savedAt-a.savedAt);
  el.innerHTML=pageHead("Saved for review","Keep useful explanations and return to the conversation they came from. Saved notes stay in this browser.");
  if(!notes.length){el.insertAdjacentHTML("beforeend",emptyPanel("Keep the ideas you want to revisit.",'Use “Save for review” beneath any tutor response. Your saved explanations will appear here.'));return;}
  notes.forEach(n=>{
    const article=document.createElement("article");article.className="saved-note";
    article.innerHTML=`<div class="md"></div><footer><span>${esc(n.title)}<br>Saved ${new Date(n.savedAt).toLocaleDateString(undefined,{month:"short",day:"numeric"})}</span><div><button class="ghost" data-return>Open in session</button><button class="text-button" data-remove>Remove</button></div></footer>`;
    renderMarkdown($(".md",article),n.text);
    $("[data-return]",article).onclick=()=>{if(state.running&&state.current?.id!==n.session)return showError("Wait for the response to finish before switching sessions.");if(state.current?.id===n.session)jumpToMessage(n.index);else {state.jumpIndex=n.index;location.hash=n.session;}};
    $("[data-remove]",article).onclick=()=>{state.saved=state.saved.filter(s=>s.key!==n.key);writeLocal("saved",state.saved);renderSavedPage();announce("Removed saved note.");};
    el.append(article);
  });
}
function renderSavedPage(){updateHeader();updateSavedButtons();renderWorkspace();}

// Deliberate entry points: requests are editable before Send invokes a tutor.
function studyModes(){const name=courseTitle(state.course);return [
  ["Pick up where I left off","Resume from the last recorded stopping point.",`Catch me up on ${name}. Pick up where I left off.`],
  ["Prepare for next class","Take the shortest prerequisite path through the notes.",`I have ${name} next class. Teach only the fast path to it, one question at a time.`],
  ["Catch up on a lecture","Choose the lecture you missed.",`I missed the ${name} lecture on `],
  ["Practice for the next exam","Try unscaffolded checks, one question at a time.",`Quiz me for the next ${name} exam: unscaffolded mastery checks across its scope, one at a time.`],
  ["Revisit shaky concepts","Check the ideas that still need practice.",`Revisit the shaky concepts in ${name}, starting with a placement question. One question at a time.`],
];}
function openModes(){if(!state.current)return openNew(state.course);$("#study-modes").innerHTML=studyModes().map(([label,detail],i)=>`<button class="mode-button" data-mode="${i}"><strong>${label}</strong><span>${detail}</span></button>`).join("");modal("#modes-dialog");}
$("#study-modes").onclick=e=>{const b=e.target.closest('[data-mode]');if(b){$("#modes-dialog").close();preparePrompt(studyModes()[+b.dataset.mode][2]);}};
$("#btn-modes").onclick=openModes;
const prompts={graph:"Show me this graphically: an interactive plot or a quick sketch, then ask me one question about it.",hint:"Give me a hint for the current question without doing the step for me.",smaller:"Break the current question into a smaller step. Ask me just that one step.",explain:"Explain the current idea another way, using a simple example from my course notes. Then ask me one question."};
$$('[data-prompt]').forEach(b=>b.onclick=()=>preparePrompt(prompts[b.dataset.prompt],true));
function preparePrompt(text,append=false){
  if(!state.current){openNew(state.course,text);return;}
  setView("session",false);const input=$("#input");
  // Keep an existing answer when preparing a helper request or a new study target.
  input.value=input.value.trim()?input.value+"\n\n"+text:text;
  input.focus();input.setSelectionRange(input.value.length,input.value.length);autosize();saveDraft();announce("Request added to your draft. Edit it, then Send.");
}
let pendingNewPrompt="";
function openNew(course=state.course,prompt="") {
  if(state.running)return showError("Stop the response or wait for it to finish before starting a session.");
  $("#new-course").innerHTML=state.courses.map(c=>`<option value="${c.slug}">${esc(c.title)} — ${esc(c.name)}</option>`).join("");
  if(course)$("#new-course").value=course;
  const engine=MODELS[state.preferences.engine]?state.preferences.engine:"claude";
  $("#new-engine").value=engine;updateModels();pendingNewPrompt=prompt;$("#new-error").textContent="";modal("#new-dialog");
}
function updateModels(){const e=$("#new-engine").value;$("#new-model").innerHTML=MODELS[e].map(([v,l])=>`<option value="${v}">${l}</option>`).join("");const preferred=state.preferences.engine===e?state.preferences.model:MODELS[e][0][0];$("#new-model").value=MODELS[e].some(([v])=>v===preferred)?preferred:MODELS[e][0][0];}
$("#new-engine").onchange=updateModels;$("#btn-new").onclick=()=>openNew();
$("#new-form").onsubmit=async e=>{
  e.preventDefault();const b=$('[type="submit"]',e.target);b.disabled=true;
  try{const engine=$("#new-engine").value,model=$("#new-model").value;
    const s=await api("/api/session",{course:$("#new-course").value,engine,model});
    state.preferences={engine,model};writeLocal("preferences",state.preferences);$("#new-dialog").close();
    await refreshSide();history.pushState(null,"",`#${s.id}`);await openSession(s.id);
    if(pendingNewPrompt){preparePrompt(pendingNewPrompt);pendingNewPrompt="";}
  }catch(err){$("#new-error").textContent=err.message;}finally{b.disabled=false;}
};
function openSearch(){renderSearch();modal("#search-dialog");$("#search-input").focus();}
// Commands: every control is also a command, with the same name as its button (the design system's commands-as-UI).
function commands(){
  const next=typeof calNow==="function"?calNow()?.block:null;
  return [
    ["Learn something new","Turn an interest into a finishable course",()=>window.learningOpen?.()],
    ["Open This week","",()=>{location.hash="calendar";}],
    focusRunning()?["End focus block","",()=>stopFocus()]:["Start focus block",`${focusLength()} min`,()=>startFocus()],
    ["Start 25-min focus block","",()=>startFocus(25)],["Start 50-min focus block","",()=>startFocus(50)],
    ["Take a break","",()=>startBreak()],
    ["Rebalance today","Re-plan today from current progress",()=>calPost("/api/calendar/rebalance",{},"Today re-planned from your current progress.")],
    ...(next?[["Switch to next block",`${next.course_title} ${next.title}`,()=>calStart(next)]]:[]),
    ...(state.current?[["Take an aside","Build this up from the basics, then come back",()=>window.coachAside?.("aside")],["Quick revision","Recap what this needs, then keep practising",()=>window.coachAside?.("revision")],["Give me a hint","",()=>preparePrompt(prompts.hint,true)],["Smaller step","This question only",()=>preparePrompt(prompts.smaller,true)],["Explain differently","",()=>preparePrompt(prompts.explain,true)]]:[]),
    ...(window.sheetCommands?.()||[]),
    ...(window.momentumCommands?.()||[]),
    ...(window.lightningCommands?.()||[]),
    ...(window.recapCommands?.()||[]),
    ...(window.bossCommands?.()||[]),
    ...(window.simCommands?.()||[]),
    ["Suggest an app change","Logged to the app wishlist; doesn't interrupt studying",()=>window.coachWishlist?.(true)],["Open app wishlist","",()=>window.coachWishlist?.(false)],
    ...(state.current?[["Smaller step size",`Now ${stepLevel()} of 5 · ${STEPS[stepLevel()-1][0]}`,()=>setStep(stepLevel()-1,true)],["Bigger step size",`Now ${stepLevel()} of 5 · ${STEPS[stepLevel()-1][0]}`,()=>setStep(stepLevel()+1,true)]]:[]),
    ...(state.current?[["Add shortcut","Your own \\name → text",()=>{setView("session",false);window.openShortcutEditor?.();}],["Wrap up","Save progress and the next question",()=>$("#btn-wrap").click()]]:[]),
    [celebrationsOn()?"Turn celebrations off":"Turn celebrations on","",()=>toggleCelebrations()],
  ];
}
function renderSearch(){
  const q=$("#search-input").value.toLowerCase().trim();
  const cmds=commands().map((c,i)=>[...c,i]).filter(([label,detail])=>`${label} ${detail}`.toLowerCase().includes(q));const courses=state.courses.filter(c=>`${c.title} ${c.name}`.toLowerCase().includes(q));
  const sessions=state.sessions.filter(s=>`${s.title} ${courseTitle(s.course)} ${s.engine}`.toLowerCase().includes(q));
  $("#search-results").innerHTML=(cmds.length?`<h3>Commands</h3><div class="cmd-list">${cmds.map(([label,detail,,i])=>`<button class="cmd" data-cmd="${i}"><span>${esc(label)}</span>${detail?`<small>${esc(detail)}</small>`:""}</button>`).join("")}</div>`:"")+(courses.length?`<h3>Courses</h3>${courses.map(c=>`<a href="#course/${c.slug}">${esc(c.title)}<small>${esc(c.name)}</small></a>`).join("")}`:"")+(sessions.length?`<h3>Sessions</h3>${sessions.map(s=>`<a href="#${s.id}">${esc(s.title||"Untitled session")}<small>${esc(courseTitle(s.course))} · ${esc(s.engine)} · ${ago(s.updated)}</small></a>`).join("")}`:"");
  if(!cmds.length&&!courses.length&&!sessions.length)$("#search-results").innerHTML='<p class="empty">No matches. Try a course code or another session name.</p>';
}
$("#search-input").addEventListener("keydown",e=>{if(e.key==="Escape"){e.preventDefault();$("#search-dialog").close();}});
$("#search-input").oninput=renderSearch;$("#search-results").onclick=e=>{if(e.target.closest("a")&&!state.running)$("#search-dialog").close();
  const c=e.target.closest("[data-cmd]");if(c){$("#search-dialog").close();safeAction(commands()[+c.dataset.cmd][2])();}};$("#btn-search").onclick=openSearch;$("#btn-history").onclick=openSearch;
document.addEventListener("keydown",e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k"){e.preventDefault();openSearch();}});
$("#btn-options").onclick=()=>{const s=state.current;$("#rename-input").value=s.title||"";$("#rename-error").textContent="";$("#session-detail").textContent=`${courseTitle(s.course)} · ${s.engine}${s.model?" "+s.model:""} · ${s.messages.filter(m=>m.role==="user").length} turns`;modal("#options-dialog");};
$("#rename-form").onsubmit=async e=>{e.preventDefault();try{const s=await api(`/api/session/${state.current.id}/rename`,{title:$("#rename-input").value});state.current.title=s.title;await refreshSide();renderFocus();announce("Session renamed.");$("#options-dialog").close();}catch(err){$("#rename-error").textContent=err.message;}};
$("#btn-export").onclick=safeAction(async()=>{
  const s=await api(`/api/session/${state.current.id}`);
  const text=`# ${s.title||courseTitle(s.course)+" study session"}\n\nCourse: ${courseTitle(s.course)}\nTutor: ${s.engine} ${s.model||""}\n\n`+s.messages.map(m=>`## ${m.role==="user"?"You":"Tutor"}\n\n${m.text||""}${(m.images||[]).map(p=>`\n\n![Attached work](${new URL(uploadUrl(p),location.origin).href})`).join("")}${(m.files||[]).map(f=>`\n\n[${f.name||"Attached file"}](${new URL(f.url||uploadUrl(f.path),location.origin).href})`).join("")}`).join("\n\n---\n\n");
  const url=URL.createObjectURL(new Blob([text],{type:"text/markdown;charset=utf-8"}));const a=document.createElement("a");a.href=url;a.download=`catchup-${s.course}-${s.id}.md`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);announce("Conversation exported.");
});
// Step size: how big each teaching step is, from building it up (1) to the whole concept at once (5).
// The level is per session (default 3, the middle), kept in this browser and sent with every turn.
const STEPS=[["Tiny steps","Builds it up from the basics, with pictures, one small move at a time."],
  ["Guided","States the idea outright first, then small steps that use it."],
  ["Balanced","One new idea and one question per turn (the usual)."],
  ["Big steps","Assumes the basics; whole multi-part problems."],
  ["One shot","The whole concept in one go, then a full exam-style problem."]];
const DEFAULT_STEP=3;
function stepLevel(){const v=+$("#step-range").value;return v>=1&&v<=5?v:DEFAULT_STEP;}
function showStep(){const v=stepLevel(),[name,detail]=STEPS[v-1];$("#step-name").textContent=name;$("#step-range").setAttribute("aria-valuetext",`${v} of 5, ${name}: ${detail}`);$("#step-size").title=`${name}: ${detail} Applies from your next message.`;}
function setStep(v,announceIt=false){v=Math.min(5,Math.max(1,Math.round(v)));$("#step-range").value=v;showStep();
  if(state.current)writeLocal("step:"+state.current.id,v);
  if(announceIt)announce(`Step size ${v} of 5 · ${STEPS[v-1][0]}: ${STEPS[v-1][1]} Applies from your next message.`);}
function restoreStep(){const saved=state.current?readLocal("step:"+state.current.id,null):null;setStep(saved??state.current?.step??DEFAULT_STEP);}
$("#step-range").addEventListener("input",showStep);
$("#step-range").addEventListener("change",()=>setStep(stepLevel(),true));
// Streaming keeps the current response attached to its own session.
let timer=null;
function setRunning(on,label="Thinking…") {
  state.running=on;$("#btn-send").hidden=on;$("#btn-stop").hidden=!on;$("#status").hidden=!on;
  $("#btn-wrap").disabled=on;$("#btn-new").disabled=on;
  $("#theme").disabled=on;$("#btn-attach").disabled=on;
  const rename=$('#rename-form button[type="submit"]');if(rename)rename.disabled=on;
  clearInterval(timer);$("#status-time").textContent="";
  if(on){const started=Date.now();$("#status-text").textContent=label;timer=setInterval(()=>$("#status-time").textContent=Math.round((Date.now()-started)/1000)+"s",1000);}
}
async function send(explicit,extra={}) {
  const text=(explicit??$("#input").value).trim();
  if(state.running)return showError("Wait for the response to finish, or stop it first.");
  if(state.uploading)return showError("Your file is still uploading. Send when it finishes.");
  if(!state.current||(!text&&!state.pending.length)){ $("#input").focus();return; }
  const s=state.current, sid=s.id;
  const images=explicit?[]:state.pending.filter(p=>p.kind!=="file").map(p=>p.path);
  const files=explicit?[]:state.pending.filter(p=>p.kind==="file").map(p=>({path:p.path,name:p.name,text:p.text||null,url:p.url}));
  const attachmentDraft=state.pending.map(p=>({...p}));
  if(explicit===undefined){$("#input").value="";state.pending=[];renderPending();autosize();saveDraft();}
  window.momentumSending?.();window.labSending?.(text);
  const user={role:"user",text,images,files,ts:Date.now()/1000};let index=s.messages.length;s.messages.push(user);addMessage(user,index++);
  const live=addMessage({role:"tutor",text:""},index,true),md=$(".md",live);renderWelcome();scrollDown(true);
  setRunning(true,`${s.engine==="codex"?"Codex":"Claude"} is thinking…`);
  let acc="",dirty=false,err=null,doneReceived=false,doneEv=null;
  const paint=()=>{if(!dirty)return;const chat=$("#chat"),following=chat.scrollHeight-chat.scrollTop-chat.clientHeight<200;renderMarkdown(md,acc);dirty=false;if(following)scrollDown(true);else updateLatest();};
  const painter=setInterval(paint,100);
  try{
    const r=await fetch("/api/chat",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({session:sid,text,images,files,step:stepLevel(),aside:state.pendingAside||undefined,auto_step:window.momentumAuto?.()??true,...extra})});
    if(!r.ok)throw new Error((await r.json().catch(()=>({}))).error||`Request failed (${r.status}).`);
    if(state.pendingAside){s.aside={kind:state.pendingAside};state.pendingAside=null;window.coachOpen?.();}
    const reader=r.body.getReader(),dec=new TextDecoder();let buf="";
    for(;;){const {value,done}=await reader.read();if(done)break;buf+=dec.decode(value,{stream:true});let k;
      while((k=buf.indexOf("\n\n"))>=0){const line=buf.slice(0,k);buf=buf.slice(k+2);if(!line.startsWith("data: "))continue;const ev=JSON.parse(line.slice(6));
        if(ev.t==="delta"){acc+=ev.text;dirty=true;if($("#status-text").textContent!=="Writing…")$("#status-text").textContent="Writing…";}
        else if(ev.t==="status")$("#status-text").textContent=ev.text;
        else if(ev.t==="done"){doneReceived=true;err=ev.error;doneEv=ev;}
      }
    }
    if(!doneReceived)throw new Error("The connection ended before the tutor finished. Checking saved history…");
  }catch(e){err=e.message;}
  clearInterval(painter);dirty=true;paint();if(!acc)live.remove();
  let fresh;
  try{fresh=await api(`/api/session/${sid}`);}catch{ /* Keep streamed work visible when offline. */ }
  if(fresh?.running){$("#status-text").textContent="Reconnecting to the saved session…";recoverTurn(sid);return;}
  if(fresh){state.current=fresh;}else if(acc){s.messages.push({role:"tutor",text:acc});}
  if(acc)addMessageActions(live,{text:acc},index);
  setRunning(false);updateHeader();window.coachAfterTurn?.(doneEv);window.momentumAfterTurn?.(doneEv);window.labAfterTurn?.(doneEv);window.bossAfterTurn?.(doneEv);window.simAfterTurn?.(doneEv);window.sheetSync?.();
  if(err){
    const box=document.createElement("div");box.className="err";box.setAttribute("role","alert");
    const detail=document.createElement("span");detail.textContent=err;box.append(detail);
    const retry=document.createElement("button");retry.className="text-button";retry.textContent="Restore request";
    retry.onclick=()=>{const input=$("#input");input.value=input.value.trim()?input.value+"\n\n"+text:text;state.pending.push(...attachmentDraft.filter(p=>!state.pending.some(a=>a.path===p.path)));renderPending();autosize();saveDraft();setView("session",false);input.focus();box.remove();announce("Request restored. Review it before sending again.");};box.append(retry);$("#msgs").append(box);
  } else announce("Tutor response ready.");
  refreshSide().then(loadResources).then(loadCalendar).then(renderFocus).catch(e=>showError(e.message));updateLatest();
}
async function recoverTurn(sid) {
  setRunning(true,"Your tutor is still working. Reconnecting…");
  const poll=async()=>{
    if(state.current?.id!==sid)return;
    try{
      const s=await api(`/api/session/${sid}`);state.current=s;
      if(s.running){setTimeout(poll,2000);return;}
      const c=$("#chat"),following=c.scrollHeight-c.scrollTop-c.clientHeight<200;
      setRunning(false);renderMessages();updateHeader();window.momentumAfterTurn?.(null);window.bossAfterTurn?.(null);if(following)scrollDown(true);
      await refreshSide();await loadResources();announce("Session recovered. Your tutor’s reply is saved.");
    }catch{ $("#status-text").textContent="Connection lost. Retrying the saved session…";setTimeout(poll,4000); }
  };setTimeout(poll,1500);
}
$("#btn-send").onclick=safeAction(()=>send());
$("#btn-stop").onclick=safeAction(async()=>{await api("/api/stop",{session:state.current.id});$("#status-text").textContent="Stopping response…";});
$("#btn-wrap").onclick=safeAction(()=>send("Let's stop here. Update progress.md and the roadmap statuses, then give me a three-line recap: what I nailed, what's shaky, and where we resume. End with one line that starts with \"Next question:\" and holds the exact question I'll start with next time (don't answer it), then one line that starts with \"Next time:\": a one-sentence puzzle about where that question leads, in words I already know, left unanswered."));
const input=$("#input");
function autosize(){input.style.height="auto";input.style.height=Math.min(input.scrollHeight,180)+"px";}
input.addEventListener("input",()=>{autosize();saveDraft();});
input.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();safeAction(()=>send())();}});
// Any file can be picked, pasted, or dropped (photos, PDFs, Word, slides, sheets, code); pending files survive a reload.
$("#btn-attach").onclick=()=>$("#file").click();
$("#file").onchange=e=>{[...e.target.files].forEach(file=>safeAction(()=>upload(file))());e.target.value="";};
input.addEventListener("paste",e=>{const files=[...(e.clipboardData?.files||[])];if(files.length){e.preventDefault();files.forEach(f=>safeAction(()=>upload(f))());}});
$("#composer-box").addEventListener("dragover",e=>e.preventDefault());
$("#composer-box").addEventListener("drop",e=>{e.preventDefault();[...e.dataTransfer.files].forEach(file=>safeAction(()=>upload(file))());});
async function upload(file) {
  if(!state.current||!file)return;
  if(state.running)throw new Error("Wait for this response to finish before attaching more files.");
  if(file.size>50*1024*1024)throw new Error(`${file.name||"This file"} is over 50 MB. Choose a smaller file.`);
  const sid=state.current.id,name=file.name||"Pasted image.png";state.uploading++;$("#draft-label").textContent="Uploading…";announce(`Uploading ${name}…`);
  try{
    const r=await fetch(`/api/upload?session=${sid}&name=${encodeURIComponent(name)}`,{method:"POST",headers:{"Content-Type":file.type||"application/octet-stream"},body:file});
    if(!r.ok)throw new Error((await r.json().catch(()=>({}))).error||`Uploading ${name} failed. Try again.`);
    const p=await r.json();p.name=name;
    if(p.note)showError(`${name}: ${p.note}`);
    if(state.current?.id===sid){state.pending.push(p);renderPending();saveDraft();}
    else {const d=readLocal("draft:"+sid,{text:"",pending:[]});d.pending.push(p);writeLocal("draft:"+sid,d);}
    announce(`${p.kind==="file"?name:"Photo"} attached. Add your message, then Send.`);
  } finally {state.uploading--;if(state.current?.id===sid)saveDraft();}
}
function renderPending() {
  $("#pending").innerHTML=state.pending.map((p,i)=>p.kind==="file"
    ?`<span class="pend pend-file" title="${esc(p.text?"The tutor reads a text copy of this file":"The tutor gets the original file")}">${icon("file")}<span>${esc(p.name||"File")}</span><button data-remove-pending="${i}" aria-label="Remove ${esc(p.name||"attached file")}">×</button></span>`
    :`<span class="pend"><img src="${esc(p.url||uploadUrl(p.path))}" alt="${esc(p.name||"Attached work")}"><button data-remove-pending="${i}" aria-label="Remove ${esc(p.name||"attached photo")}">×</button></span>`).join("");
  $$("#pending button").forEach(b=>b.onclick=()=>{state.pending.splice(+b.dataset.removePending,1);renderPending();saveDraft();});
}
function sourceFile(src){try{const m=new URL(src,location.origin).pathname.match(/^\/page\/([\w-]+)\/(\d+)\/\d+(?:\.png)?$/);return m?`/file/${m[1]}/${m[2]}`:null;}catch{return null;}}
function openLightbox(src,label="Image") {
  const d=$("#lightbox"),image=$("#image-full"),url=new URL(src,location.origin);
  if(sourceFile(src))url.searchParams.set("hi","1");
  image.src=url.href;image.alt=label||"Image";$("#image-title").textContent=label||"Image";
  const source=sourceFile(src),link=$("#image-original");link.hidden=!source;if(source)link.href=source;
  $("#image-scroll").classList.remove("zoomed");$("#btn-zoom").textContent="Zoom in";$("#btn-zoom").setAttribute("aria-pressed","false");
  if(!d.open)d.showModal();
}
$("#btn-zoom").onclick=()=>{const on=$("#image-scroll").classList.toggle("zoomed");$("#btn-zoom").textContent=on?"Fit to view":"Zoom in";$("#btn-zoom").setAttribute("aria-pressed",String(on));};
$("#theme").onchange=e=>{state.theme=e.target.value;applyTheme();};
systemTheme.addEventListener("change",()=>{if(state.theme==="system")applyTheme();});
// Cross-tab saves remain consistent; lesson drafts stay scoped to a session.
window.addEventListener("storage",e=>{if(e.key==="catchup:saved"){state.saved=readLocal("saved",[]);updateHeader();if(state.current)updateSavedButtons();if(state.view==="saved")renderWorkspace();}});
$("#btn-search kbd").textContent=/Mac|iPhone|iPad/.test(navigator.platform)?"⌘ K":"Ctrl K";
applyTheme();
focusInit();
refreshSide().then(route).then(()=>{state.ready=true;}).catch(e=>{showError(e.message);renderWelcome();});
