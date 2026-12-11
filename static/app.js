// LinguaShift front end: no framework, one state object, re-render on change.
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const LANG = { en: "English", hi: "Hindi", ta: "Tamil", bn: "Bengali", mr: "Marathi" };
const SCORE_KEYS = [["meaning", "Meaning"], ["tone", "Tone"], ["fluency", "Fluency"]];
const STEP_NAMES = { localize: "Localizing", review: "Reading back and scoring", escalate: "Redoing hard lines" };
const MAX_CPS = 17;
const STORE = "linguashift:v1";
// "gemini-3.5-flash-lite" -> "3.5 Flash-Lite": readable in a narrow column; full id in the tooltip
const short = (m) => String(m || "").replace(/^gemini-/, "").replace(/-(flash|pro)(-lite)?/i, (_, a, b) => " " + a[0].toUpperCase() + a.slice(1) + (b ? "\u2011Lite" : ""));

const state = {
  health: null, samples: [], sampleFile: null,
  kind: null, lines: [], target: "hi", source: "en", options: {}, runText: "",
  calls: [], running: false, abort: null, failedAt: null,
  filter: "all", sticky: new Set(), sel: null, showBT: false,
};

// ---------- API ----------
async function api(path, body, signal) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal } : { signal });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    let msg = data?.detail ?? data;
    if (Array.isArray(msg)) msg = msg.map((d) => d.msg?.replace(/^Value error, /, "")).join(" ");
    const err = new Error(typeof msg === "string" && msg.length < 400 ? msg : `The server returned an error (${res.status}). Try again.`);
    err.status = res.status; throw err;
  }
  return data;
}

// ---------- persistence: a refresh or closed tab must not lose a review ----------
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const snap = {
      src: $("#src").value, sampleFile: state.sampleFile, from: $("#from").value, target: pickedTarget(),
      adaptCulture: $("#adapt-culture").checked, adaptNames: $("#adapt-names").checked, glossary: $("#glossary").value,
      run: state.lines.some((l) => l.loc) && !state.running ? {
        kind: state.kind, lines: state.lines.map((l) => ({ ...l, redoing: false })), target: state.target, source: state.source,
        options: state.options, calls: state.calls, runText: state.runText, at: Date.now(),
      } : null,
    };
    try { localStorage.setItem(STORE, JSON.stringify(snap)); } catch { /* storage full or blocked: nothing to do */ }
  }, 300);
}
function load() { try { return JSON.parse(localStorage.getItem(STORE) || "null"); } catch { return null; } }

// ---------- boot ----------
async function boot() {
  $$(".how-body").forEach((el) => el.append($("#how-tpl").content.cloneNode(true)));
  const saved = load();
  try {
    state.health = await api("/api/health");
    const s = $("#ai-status");
    s.textContent = state.health.ai ? "Models ready" : "No model key on the server";
    s.title = state.health.ai ? `${state.health.tiers.cheap.model} first, ${state.health.tiers.strong.model} for hard lines` : "";
    s.className = "ai-status " + (state.health.ai ? "on" : "off");
    if (!state.health.ai) banner("Localization is switched off: the server has no Gemini API key yet. You can still paste a scene and check how it's read.");
  } catch { banner("Can't reach the server. Refresh the page in a moment."); }
  try {
    state.samples = await api("/api/samples");
    $("#samples").innerHTML = state.samples.map((s, i) =>
      `<button type="button" data-i="${i}" aria-pressed="false"${/[ऀ-ॿ]/.test(s.title) ? ' lang="hi"' : ""}>${esc(s.title.replace(/\s*\(.*\)$/, ""))}</button>`).join("");
    $$("#samples button").forEach((b) => b.addEventListener("click", () => loadSample(+b.dataset.i)));
  } catch { /* samples are optional */ }

  if (saved?.src) {
    $("#src").value = saved.src; state.sampleFile = saved.sampleFile; $("#from").value = saved.from || "en";
    setTarget(saved.target || "hi"); $("#adapt-culture").checked = saved.adaptCulture !== false;
    $("#adapt-names").checked = !!saved.adaptNames; $("#glossary").value = saved.glossary || "";
    markSample();
    if (saved.run) {
      Object.assign(state, saved.run, { filter: "all" });
      const n = state.lines.filter(isOpen).length;
      notice(`Restored your last review: ${plural(state.lines.length, "line")} into ${LANG[state.target]}, ${n ? `${n} still to look at` : "all checked"}.`, "",
        [["Start fresh", () => { try { localStorage.removeItem(STORE); } catch { /* ignore */ } location.reload(); }]]);
      steps({ localize: "done", review: "done", escalate: state.lines.some((l) => l.versions.length > 1) ? "done" : "skip" });
    }
    detect();
  } else if (state.samples.length) loadSample(0);
  render();
}

function banner(msg) { const b = $("#banner"); b.textContent = msg; b.hidden = !msg; }

function notice(msg, kind = "", actions = []) {
  const n = $("#notice");
  if (!msg) { n.hidden = true; n.innerHTML = ""; return; }
  n.className = "notice " + kind;
  n.innerHTML = `<p>${esc(msg)}</p><div class="acts">${actions.map((a, i) => `<button type="button" class="${i === 0 ? "secondary go" : "secondary"}" data-a="${i}">${esc(a[0])}</button>`).join("")}</div>`;
  actions.forEach((a, i) => $(`[data-a="${i}"]`, n).addEventListener("click", a[1]));
  n.hidden = false;
}

function loadSample(i) {
  const s = state.samples[i];
  state.sampleFile = s.file;
  $("#src").value = s.text;
  if (/[ऀ-ॿ]/.test(s.text)) { $("#from").value = "hi"; if (pickedTarget() === "hi") setTarget("ta"); }
  else $("#from").value = "en";
  markSample(); detect(); save();
}
function markSample() { $$("#samples button").forEach((b) => b.setAttribute("aria-pressed", String(state.samples[+b.dataset.i]?.file === state.sampleFile))); }

// ---------- source parsing ----------
let parseTimer;
function detect() {
  clearTimeout(parseTimer);
  parseTimer = setTimeout(async () => {
    const text = $("#src").value, out = $("#detected");
    out.classList.remove("err"); $("#src").classList.remove("invalid");
    if (!text.trim()) { out.innerHTML = "&nbsp;"; return; }
    try {
      const p = await api("/api/parse", { text });
      const speakers = new Set(p.lines.map((l) => l.speaker.split(" (")[0]).filter(Boolean));
      out.textContent = p.kind === "srt"
        ? `Subtitles · ${plural(p.lines.length, "cue")} · ${fmtTime(p.lines.at(-1).end)} long`
        : `Script · ${plural(p.lines.length, "line")}${speakers.size ? ` · ${plural(speakers.size, "speaker")}` : " · no speaker names found"}`;
    } catch (e) { out.textContent = e.message; out.classList.add("err"); }
    staleCheck();
  }, 250);
}
$("#src").addEventListener("input", () => { state.sampleFile = null; markSample(); detect(); save(); });
["#from", "#adapt-culture", "#adapt-names", "#glossary"].forEach((s) => $(s).addEventListener("change", save));
$$("input[name=target]").forEach((r) => r.addEventListener("change", save));
$("#file").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  e.target.value = "";
  if (f.size > 60000) { fieldError("That file is too big for one run. Split it into scenes of up to 60 lines."); return; }
  $("#src").value = await f.text(); state.sampleFile = f.name; markSample();
  if (/[ऀ-ॿ]/.test($("#src").value)) $("#from").value = "hi";
  detect(); save();
});
function fieldError(msg) { const out = $("#detected"); out.textContent = msg; out.classList.add("err"); $("#src").classList.add("invalid"); $("#src").focus(); }

function staleCheck() {
  if (!state.lines.length || state.running || !state.runText) return;
  if ($("#src").value !== state.runText && $("#notice").hidden) {
    notice("The scene text has changed since this review. The table still shows the earlier version.", "warn",
      [["Localize again", () => run()]]);
  }
}

const pickedTarget = () => $("input[name=target]:checked").value;
function setTarget(v) { const r = $(`input[name=target][value=${v}]`); if (r) r.checked = true; }

// ---------- the run ----------
$("#run").addEventListener("click", () => (state.running ? stop() : run()));

function stop() { state.abort?.abort(); }

async function run(force = false) {
  if (state.running) return;
  const text = $("#src").value;
  let parsed;
  try { parsed = await api("/api/parse", { text }); } catch (e) { fieldError(e.message); return; }
  const source = $("#from").value, target = pickedTarget();
  if (source === target) { fieldError(`The scene is already in ${LANG[source]}. Pick another language under Into.`); return; }

  const touched = state.lines.filter((l) => l.edited || l.accepted).length;
  if (touched && !force) {
    notice(`Localizing again replaces this review, including ${plural(touched, "line")} you edited or marked fine.`, "warn",
      [["Replace review", () => { notice(""); run(true); }], ["Keep my review", () => notice("")]]);
    return;
  }
  notice("");
  Object.assign(state, {
    kind: parsed.kind, source, target, calls: [], filter: "all", sel: null, runText: text, failedAt: null,
    options: { adapt_culture: $("#adapt-culture").checked, adapt_names: $("#adapt-names").checked, glossary: $("#glossary").value },
    lines: parsed.lines.map((l) => ({ ...l, loc: null, rev: null, versions: [], final: "", flagged: false, kept: null, accepted: false, edited: false, redoing: false })),
  });
  state.sticky.clear();
  setFilterButtons();
  closeDetail();
  steps({ localize: "", review: "", escalate: "" });
  setRunning(true);
  render();
  if (innerWidth < 960) $("#review").scrollIntoView({ behavior: "smooth" });
  await pipelineFrom("localize");
}

async function pipelineFrom(stage) {
  const job = { source: state.source, target: state.target, options: state.options };
  state.abort = new AbortController();
  const signal = state.abort.signal;
  setRunning(true);
  notice("");
  let current = stage;
  try {
    if (stage === "localize") {
      steps({ localize: "active" });
      const scene = state.lines.map(({ id, start, end, speaker, text }) => ({ id, start, end, speaker, text }));
      const loc = await api("/api/localize", { ...job, lines: scene }, signal);
      state.calls.push(...loc.usage.calls);
      const byId = Object.fromEntries(loc.lines.map((l) => [l.id, l]));
      state.lines.forEach((l) => { l.loc = byId[l.id]; l.final = l.loc?.text || ""; l.versions = [{ ...l.loc, scores: null }]; });
      steps({ localize: "done" }, { localize: plural(loc.lines.length, "line") });
      render(); current = "review";
    }
    if (current === "review") {
      steps({ review: "active" });
      const pairs = state.lines.map((l) => ({ id: l.id, source: l.text, text: l.final, start: l.start, end: l.end, speaker: l.speaker }));
      const rev = await api("/api/review", { ...job, pairs }, signal);
      state.calls.push(...rev.usage.calls);
      const rById = Object.fromEntries(rev.lines.map((r) => [r.id, r]));
      state.lines.forEach((l) => { l.rev = rById[l.id]; l.flagged = !!l.rev?.flagged; l.versions[0].scores = l.rev?.scores; l.versions[0].rev = l.rev; });
      const n = state.lines.filter((l) => l.flagged).length;
      steps({ review: "done" }, { review: n ? `${n} flagged` : "all passed" });
      render(); current = "escalate";
    }
    if (current === "escalate") {
      const flagged = state.lines.filter((l) => l.flagged && !l.accepted && l.versions.length < 2);
      if (!flagged.length) steps({ escalate: "skip" });
      else {
        steps({ escalate: "active" });
        flagged.forEach((l) => (l.redoing = true)); render();
        await escalate(flagged, signal);
        steps({ escalate: "done" }, { escalate: plural(flagged.length, "line") });
      }
    }
    const open = state.lines.filter(isOpen).length;
    announce(open ? `Done. ${plural(open, "line")} still to look at.` : "Done. Every line passed.");
  } catch (e) {
    steps({ [current]: "fail" });
    state.failedAt = current;
    state.lines.forEach((l) => (l.redoing = false));
    if (e.name === "AbortError") notice(`Stopped while ${STEP_NAMES[current].toLowerCase()}. Finished steps are kept.`, "warn", [["Continue", () => pipelineFrom(state.failedAt)]]);
    else notice(`${STEP_NAMES[current]} failed: ${e.message}`, "err", [["Try again", () => pipelineFrom(state.failedAt)]]);
    announce(`${STEP_NAMES[current]} stopped.`);
  } finally {
    state.abort = null;
    setRunning(false); render(); save();
  }
}

// Redo in small batches so each request stays well inside the host's time limit
async function escalate(lines, signal) {
  for (let i = 0; i < lines.length; i += 6) await escalateBatch(lines.slice(i, i + 6), signal);
}

async function escalateBatch(lines, signal) {
  const job = { source: state.source, target: state.target, options: state.options };
  const flagged = lines.map((l) => ({ id: l.id, source: l.text, text: l.final, start: l.start, end: l.end, speaker: l.speaker,
    issue: l.rev?.issue || "", reasons: l.rev?.reasons || [], scores: l.rev?.scores || {} }));
  const scene = state.lines.map(({ id, start, end, speaker, text }) => ({ id, start, end, speaker, text }));
  try {
    const out = await api("/api/escalate", { ...job, flagged, scene }, signal);
    state.calls.push(...out.usage.calls);
    for (const r of out.lines) {
      const l = state.lines.find((x) => x.id === r.id);
      const cand = { ...r.candidate, rev: r.candidate };
      l.versions.push(cand);
      if (r.kept === "strong") { l.final = cand.text; l.rev = cand; l.edited = false; }
      l.kept = r.kept;
      l.flagged = !!l.rev.flagged;
    }
  } finally { lines.forEach((l) => (l.redoing = false)); }
}

function setRunning(on) {
  state.running = on;
  const b = $("#run");
  b.textContent = on ? "Stop" : "Localize scene";
  b.classList.toggle("stop", on);
}

function steps(st, counts = {}) {
  for (const [k, v] of Object.entries(st)) {
    const li = $(`.steps li[data-step=${k}]`);
    li.className = v || "";
    const span = li.querySelector("span");
    if (!v || v === "active") span.textContent = "";
    if (v === "skip") span.textContent = "none needed";
    if (v === "active") announce(`${STEP_NAMES[k]}…`);
  }
  for (const [k, v] of Object.entries(counts)) $(`.steps li[data-step=${k}] span`).textContent = v;
}
function announce(msg) { $("#step-live").textContent = msg; }

// ---------- line helpers ----------
const ruleFail = (l) => !!l.rev?.checks?.some((c) => c.level === "error");
const isOpen = (l) => l.flagged && !l.accepted;
function visibleLen(t) { return [...String(t || "").replace(/\s/g, "")].filter((c) => !/\p{M}/u.test(c)).length; }
function cps(l) { return l.start != null && l.end > l.start && l.final ? visibleLen(l.final) / (l.end - l.start) : null; }

// ---------- render ----------
function render() {
  const has = state.lines.length > 0;
  $("#empty").hidden = has; $("#table-wrap").hidden = !has; $("#toolbar").hidden = !has; $("#stats").hidden = !has;
  if (!has) return;

  const open = state.lines.filter(isOpen);
  const redone = state.lines.filter((l) => l.versions.length > 1);
  $("#n-all").textContent = state.lines.length; $("#n-flag").textContent = open.length; $("#n-redo").textContent = redone.length;
  const ready = state.lines.every((l) => l.final) && !state.running;
  $("#dl-srt").hidden = state.kind !== "srt";
  $("#dl-srt").disabled = !ready; $("#dl-txt").disabled = !ready;
  $("#lines").classList.toggle("no-time", state.kind !== "srt");
  renderStats();

  const rows = state.lines.filter((l) => state.filter === "all" || state.sticky.has(l.id) ||
    (state.filter === "flag" ? isOpen(l) : l.versions.length > 1));
  const tbody = $("#lines tbody");
  if (!rows.length) {
    tbody.innerHTML = `<tr class="none"><td colspan="6" class="hint" style="padding:18px 10px">${state.filter === "flag" ? "Nothing left to look at. Every line passed or was marked fine." : "No line needed the stronger model."}</td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(row).join("");
}

function row(l) {
  const cls = [isOpen(l) ? "flag" : "", state.sel === l.id ? "sel" : ""].join(" ");
  let time = "";
  if (l.start != null) {
    const c = cps(l);
    time = `${fmtTime(l.start)}<br>${fmtTime(l.end)}` + (c != null ? `<br><span class="cps ${c > MAX_CPS ? "fast" : ""}" title="Characters per second; viewers read about ${MAX_CPS}">${c.toFixed(0)} cps</span>` : "");
  }
  const who = l.speaker ? `<span class="who">${esc(l.speaker)}</span>` : "";
  let loc;
  if (!l.loc) loc = `<span class="pending">${state.running ? "Localizing…" : "Not localized"}</span>`;
  else loc = `<span class="txt" lang="${state.target}">${esc(l.final)}</span>`;
  if (l.edited) loc += `<span class="tagline">edited</span>`;
  if (l.accepted && l.flagged) loc += `<span class="tagline ok">marked fine</span>`;
  if (state.showBT && l.rev?.back_translation) loc += `<span class="bt">Read back: ${esc(l.rev.back_translation)}</span>`;
  if (l.redoing) loc += `<span class="why">Rewriting with ${esc(short(state.health?.tiers.strong.model) || "the stronger model")}…</span>`;
  else if (isOpen(l)) loc += ruleFail(l) ? `<span class="why rule">${esc(l.rev.checks.find((c) => c.level === "error").message)}</span>`
    : `<span class="why">${esc(l.rev?.issue || "Scored below 4")}</span>`;
  return `<tr class="${cls}" data-id="${l.id}" tabindex="0" aria-label="Line ${l.id}${isOpen(l) ? ", needs a look" : ""}">
    <td class="n n-cell">${l.id}</td><td class="t t-cell">${time}</td>
    <td class="o-cell">${who}<span class="orig"${state.source !== "en" ? ` lang="${state.source}"` : ""}>${esc(l.text)}</span></td>
    <td class="loc l-cell">${loc}</td><td class="s-cell">${scoreCell(l)}</td><td class="m-cell">${l.loc ? modelCell(l) : ""}</td></tr>`;
}

function scoreCell(l) {
  const s = l.rev?.scores;
  if (!s) return "";
  const fail = ruleFail(l);
  return `<div class="scores${fail ? " void" : ""}"${fail ? ' aria-hidden="true"' : ""}>${SCORE_KEYS.map(([k, name]) => {
    const v = s[k];
    return `<span class="s${v ?? 0}" title="${name}: ${v ?? "?"} out of 5"><b>${v ?? "–"}</b><i style="--w:${(v || 0) * 20}%"></i></span>`;
  }).join("")}</div>${fail ? `<span class="rule-badge">Rule check failed</span>` : ""}`;
}

function modelCell(l) {
  if (l.versions.length > 1) {
    const first = l.versions[0], last = l.versions.at(-1);
    if ((first.text || "").trim() === (last.text || "").trim()) return `<div class="model" title="${esc(last.model)}">${esc(short(first.model))}<span class="kept">stronger model agreed</span></div>`;
    const kept = l.kept === "strong", m = kept ? last.model : first.model;
    return `<div class="model ${kept ? "strong" : ""}" title="${esc(m)}">${esc(short(m))}<span class="kept">${kept ? "redone" : "redo scored lower"}</span></div>`;
  }
  return `<div class="model" title="${esc(l.loc.model)}">${esc(short(l.loc.model))}</div>`;
}

function renderStats() {
  const ls = state.lines, el = $("#stats");
  const scored = ls.some((l) => l.rev);
  const open = ls.filter(isOpen).length;
  const redone = ls.filter((l) => l.kept === "strong").length;
  const items = [];
  if (scored) items.push(`<div class="open${open ? "" : " zero"}"><dt>${open ? "to look at" : "left to fix"}</dt><dd>${open}</dd></div>`);
  if (scored) items.push(`<div><dt>redone by ${esc(short(state.health?.tiers.strong.model) || "the stronger model")}</dt><dd>${redone}</dd></div>`);
  items.push(`<div><dt>lines into ${LANG[state.target]}</dt><dd>${ls.length}</dd></div>`);
  const cost = costFigures();
  if (cost) items.push(`<div class="cost"><dt title="Gemini API list prices. The comparison re-prices this run's tokens at the stronger model's rate.">cost, vs ${usd(cost.allStrong)} with the stronger model throughout</dt><dd>${usd(cost.spent)}<small>${cost.pct}% less</small></dd></div>`);
  el.innerHTML = items.join("");
}

function costFigures() {
  if (!state.calls.length || !state.health) return null;
  const [si, so] = state.health.tiers.strong.price;
  const spent = state.calls.reduce((a, c) => a + c.usd, 0);
  const allStrong = state.calls.reduce((a, c) => a + (c.in * si + c.out * so) / 1e6, 0);
  return { spent, allStrong, pct: allStrong > 0 ? Math.max(0, Math.round((1 - spent / allStrong) * 100)) : 0 };
}

const usd = (v) => (v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(3)}`);
function fmtTime(t) {
  if (t == null) return "";
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(1).padStart(4, "0")}`;
}

// ---------- table interaction ----------
$("#lines").addEventListener("click", (e) => { const tr = e.target.closest("tr[data-id]"); if (tr) openDetail(+tr.dataset.id); });
$("#lines").addEventListener("keydown", (e) => {
  const tr = e.target.closest("tr[data-id]");
  if (tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDetail(+tr.dataset.id); }
});
$$(".filters button").forEach((b) => b.addEventListener("click", () => { state.filter = b.dataset.filter; state.sticky.clear(); setFilterButtons(); render(); }));
function setFilterButtons() { $$(".filters button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.filter === state.filter))); }
$("#show-bt").addEventListener("change", (e) => { state.showBT = e.target.checked; render(); });

// ---------- detail panel (modal) ----------
function visibleIds() { return $$("#lines tbody tr[data-id]").map((tr) => +tr.dataset.id); }
let lastFocus = null;

function openDetail(id) {
  const l = state.lines.find((x) => x.id === id); if (!l) return;
  if ($("#detail").hidden) lastFocus = document.activeElement;
  state.sel = id;
  $("#d-title").textContent = `Line ${l.id}${l.speaker ? " · " + l.speaker : ""}`;
  const s = l.rev?.scores, fail = ruleFail(l);
  const checks = (l.rev?.checks || []).map((c) => `<p class="note ${c.level === "error" ? "err" : "warn"}">${esc(c.message)}</p>`).join("");
  const strongName = short(state.health?.tiers.strong.model) || "the stronger model";
  // Identical versions collapse into one entry
  const seen = new Map();
  l.versions.forEach((v, i) => { const k = (v.text || "").trim(); if (!seen.has(k)) seen.set(k, { v, i, models: [v.model] }); else seen.get(k).models.push(v.model); });
  const vers = [...seen.values()];
  const versions = l.versions.length > 1 ? `<div class="d-sec"><h4>Versions</h4><div class="versions">${vers.map(({ v, i, models }) => {
    const cur = (v.text || "").trim() === (l.final || "").trim();
    return `<button type="button" data-v="${i}" class="${cur ? "current" : ""}"${cur ? ' aria-current="true"' : ""}><span lang="${state.target}">${esc(v.text)}</span>
      <small>${models.map(short).map(esc).join(" and ")} · ${v.scores ? SCORE_KEYS.map(([k]) => v.scores[k] ?? "–").join(" / ") : "not scored"}${cur ? " · <b>in use</b>" : ""}</small></button>`;
  }).join("")}</div></div>` : "";
  const note = l.versions.at(-1)?.note || l.loc?.note;
  $("#d-body").innerHTML = `
    <div class="d-sec"><h4>Original</h4><p class="d-orig"${state.source !== "en" ? ` lang="${state.source}"` : ""}>${esc(l.text)}</p></div>
    <div class="d-sec"><h4><label for="d-edit">${LANG[state.target]}, edit freely</label></h4>
      <textarea id="d-edit" class="d-edit" lang="${state.target}" ${l.loc ? "" : "disabled"}>${esc(l.final)}</textarea></div>
    ${l.rev ? `<div class="d-sec"><h4>Read back literally</h4><p class="d-bt">${esc(l.rev.back_translation || "—")}</p></div>` : ""}
    ${checks ? `<div class="d-sec"><h4>Rule checks</h4>${checks}</div>` : ""}
    ${s ? `<div class="d-scores${fail ? " void" : ""}">${SCORE_KEYS.map(([k, n]) => `<div class="s${s[k] ?? 0}"><b>${s[k] ?? "–"}<small> / 5</small></b><span>${n}</span></div>`).join("")}</div>` : ""}
    ${fail && s ? `<p class="hint">The scores don't count while a rule check fails.</p>` : ""}
    ${l.rev?.issue ? `<div class="d-sec"><h4>Reviewer's note</h4><p class="note warn">${esc(l.rev.issue)}</p></div>` : ""}
    ${note ? `<div class="d-sec"><h4>What the model adapted</h4><p class="note">${esc(note)}</p></div>` : ""}
    ${l.edited ? `<p class="hint">You edited this line, so its scores are from before your edit.</p>` : ""}
    ${versions}`;
  const acts = [];
  if (isOpen(l)) acts.push(`<button type="button" class="secondary go" id="d-accept">Mark fine, next line<kbd>A</kbd></button>`);
  if (l.accepted && l.flagged) acts.push(`<button type="button" class="secondary" id="d-unaccept">Needs a look after all</button>`);
  if (l.loc && !state.running) acts.push(`<button type="button" class="secondary" id="d-redo">Redo with ${esc(strongName)}</button>`);
  $("#d-actions").innerHTML = acts.join("");

  $("#detail").hidden = false; $("#scrim").hidden = false;
  $("#main").inert = true; $("#top").inert = true;
  render();
  const ids = visibleIds(), at = ids.indexOf(id);
  $("#d-prev").disabled = at <= 0; $("#d-next").disabled = at === -1 || at >= ids.length - 1;

  $("#d-edit").addEventListener("input", (e) => { l.final = e.target.value; l.edited = true; renderRowOnly(l); save(); });
  $("#d-accept")?.addEventListener("click", () => accept(l));
  $("#d-unaccept")?.addEventListener("click", () => { l.accepted = false; render(); openDetail(l.id); save(); });
  $("#d-redo")?.addEventListener("click", async (e) => {
    e.target.disabled = true; e.target.textContent = "Rewriting…"; l.redoing = true; renderRowOnly(l);
    try {
      await escalate([l]);
      toast(l.kept === "strong" ? "Replaced with the stronger model's version." : "The new version scored lower, so the current one stays. Both are under Versions.");
    } catch (err) { toast(err.message, 6000); }
    render(); openDetail(l.id); save();
  });
  $$(".versions button:not(.current)").forEach((b) => b.addEventListener("click", () => {
    const v = l.versions[+b.dataset.v]; l.final = v.text; if (v.rev) l.rev = v.rev; l.flagged = !!l.rev?.flagged; l.edited = false;
    render(); openDetail(l.id); toast("Switched to that version."); save();
  }));
  if (!$("#detail").contains(document.activeElement)) $("#d-close").focus({ preventScroll: true });
}

function accept(l) {
  l.accepted = true; state.sticky.add(l.id);
  const ids = visibleIds(), at = ids.indexOf(l.id);
  const next = ids.slice(at + 1).map((id) => state.lines.find((x) => x.id === id)).find((x) => x && isOpen(x))
    || state.lines.find((x) => isOpen(x) && x.id !== l.id);
  render(); save();
  toast(`Line ${l.id} marked fine.`, 5000, ["Undo", () => { l.accepted = false; render(); save(); if (!$("#detail").hidden) openDetail(l.id); }]);
  if (next) openDetail(next.id); else { closeDetail(); announce("Every flagged line is checked."); }
}

function renderRowOnly(l) { const tr = $(`#lines tr[data-id="${l.id}"]`); if (tr) tr.outerHTML = row(l); }

function closeDetail() {
  if ($("#detail").hidden) return;
  $("#detail").hidden = true; $("#scrim").hidden = true;
  $("#main").inert = false; $("#top").inert = false;
  const id = state.sel; state.sel = null; render();
  const tr = $(`#lines tr[data-id="${id}"]`);
  (tr || lastFocus)?.focus?.({ preventScroll: true });
}
function step(dir) {
  const ids = visibleIds(); const i = ids.indexOf(state.sel);
  const next = ids[i + dir]; if (next != null) openDetail(next);
}
$("#d-close").addEventListener("click", closeDetail);
$("#scrim").addEventListener("click", closeDetail);
$("#d-prev").addEventListener("click", () => step(-1));
$("#d-next").addEventListener("click", () => step(1));
document.addEventListener("keydown", (e) => {
  if ($("#detail").hidden) return;
  if (e.key === "Escape") { closeDetail(); return; }
  if (e.key === "Tab") { // keep focus inside the panel
    const f = $$("#detail button:not([disabled]), #detail textarea:not([disabled])").filter((el) => el.offsetParent);
    if (!f.length) return;
    const first = f[0], last = f.at(-1);
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    return;
  }
  if (e.target.matches("textarea, input") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "j") step(1);
  if (e.key === "k") step(-1);
  if (e.key === "a") { const l = state.lines.find((x) => x.id === state.sel); if (l && isOpen(l)) accept(l); }
});

// ---------- export ----------
async function download(format, force = false) {
  const open = state.lines.filter(isOpen).length;
  if (open && !force) {
    notice(`${plural(open, "line")} still ${open === 1 ? "needs" : "need"} a look before this file is ready.`, "warn", [
      ["Review them", () => { notice(""); state.filter = "flag"; setFilterButtons(); render(); const first = state.lines.find(isOpen); if (first) openDetail(first.id); }],
      ["Download anyway", () => { notice(""); download(format, true); }],
    ]);
    return;
  }
  const lines = state.lines.map((l) => ({ start: l.start, end: l.end, speaker: l.speaker, final: l.final }));
  try {
    const text = await api("/api/export", { format, lines });
    const base = (state.sampleFile || "scene").replace(/\.(srt|txt)$/i, "");
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${base}.${state.target}.${format}` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast(`Downloaded ${a.download}`);
  } catch (e) { notice(`Couldn't build the file: ${e.message}`, "err", [["Try again", () => download(format, true)]]); }
}
$("#dl-srt").addEventListener("click", () => download("srt"));
$("#dl-txt").addEventListener("click", () => download("txt"));

// ---------- toast (confirmations only; problems go in the notice) ----------
let toastTimer;
function toast(msg, ms = 3500, action) {
  const t = $("#toast");
  t.innerHTML = `<span>${esc(msg)}</span>` + (action ? `<button type="button">${esc(action[0])}</button>` : "");
  if (action) $("button", t).addEventListener("click", () => { t.hidden = true; action[1](); });
  t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}

boot();
