// LinguaShift front end: no framework, one state object, re-render on change.
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const LANG = { en: "English", hi: "Hindi", ta: "Tamil", bn: "Bengali", mr: "Marathi" };
// "gemini-3.5-flash-lite" -> "3.5 Flash-Lite": readable in a narrow column; full id in the tooltip
const short = (m) => String(m || "").replace(/^gemini-/, "").replace(/-(flash|pro)(-lite)?/i, (_, a, b) => " " + a[0].toUpperCase() + a.slice(1) + (b ? "-Lite" : ""));
const SCORE_KEYS = [["meaning", "Meaning"], ["tone", "Tone"], ["fluency", "Fluency"]];

const state = {
  health: null, samples: [], sampleFile: null,
  kind: null, lines: [], target: "hi", source: "en", options: {},
  calls: [], running: false, filter: "all", sel: null, parsed: null,
};

// ---------- API ----------
async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    let msg = data?.detail ?? data;
    if (Array.isArray(msg)) msg = msg.map((d) => d.msg?.replace(/^Value error, /, "")).join(" ");
    const err = new Error(typeof msg === "string" ? msg : `Request failed (${res.status})`);
    err.status = res.status; throw err;
  }
  return data;
}

// ---------- boot ----------
async function boot() {
  try {
    state.health = await api("/api/health");
    const s = $("#ai-status");
    s.textContent = state.health.ai ? `${state.health.tiers.cheap.model} + ${state.health.tiers.strong.model}` : "No Gemini key on server";
    s.className = "ai-status " + (state.health.ai ? "on" : "off");
    if (!state.health.ai) banner("Localization is switched off: the server has no Gemini API key yet. You can still paste and check a scene.");
  } catch { banner("Can't reach the server. Refresh the page in a moment."); }
  try {
    state.samples = await api("/api/samples");
    $("#samples").innerHTML = state.samples.map((s, i) =>
      `<button type="button" data-i="${i}" aria-pressed="false">${esc(s.title.replace(/\s*\(.*\)$/, ""))}</button>`).join("");
    $$("#samples button").forEach((b) => b.addEventListener("click", () => loadSample(+b.dataset.i)));
    if (state.samples.length) loadSample(0);
  } catch { /* samples are optional */ }
}

function banner(msg) { const b = $("#banner"); b.textContent = msg; b.hidden = !msg; }

function loadSample(i) {
  const s = state.samples[i];
  state.sampleFile = s.file;
  $("#src").value = s.text;
  $$("#samples button").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.i === i)));
  if (/[ऀ-ॿ]/.test(s.text)) { $("#from").value = "hi"; if (pickedTarget() === "hi") setTarget("ta"); }
  else $("#from").value = "en";
  detect();
}

// ---------- source parsing ----------
let parseTimer;
function detect() {
  clearTimeout(parseTimer);
  parseTimer = setTimeout(async () => {
    const text = $("#src").value;
    const out = $("#detected");
    if (!text.trim()) { state.parsed = null; out.innerHTML = "&nbsp;"; return; }
    try {
      const p = await api("/api/parse", { text });
      state.parsed = p;
      const speakers = new Set(p.lines.map((l) => l.speaker.split(" (")[0]).filter(Boolean));
      out.textContent = p.kind === "srt"
        ? `Subtitles · ${p.lines.length} cues · ${fmtTime(p.lines.at(-1).end)} long`
        : `Script · ${p.lines.length} lines${speakers.size ? ` · ${speakers.size} speakers` : ""}`;
      out.style.color = "";
    } catch (e) { state.parsed = null; out.textContent = e.message; out.style.color = "var(--bad)"; }
  }, 250);
}
$("#src").addEventListener("input", () => { state.sampleFile = null; $$("#samples button").forEach((b) => b.setAttribute("aria-pressed", "false")); detect(); });
$("#file").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  if (f.size > 60000) { toast("That file is too big for one run. Split it into scenes."); return; }
  $("#src").value = await f.text(); state.sampleFile = f.name;
  if (/[ऀ-ॿ]/.test($("#src").value)) $("#from").value = "hi";
  detect(); e.target.value = "";
});

const pickedTarget = () => $("input[name=target]:checked").value;
function setTarget(v) { $(`input[name=target][value=${v}]`).checked = true; }

// ---------- the run ----------
$("#run").addEventListener("click", run);

async function run() {
  if (state.running) return;
  const text = $("#src").value;
  let parsed;
  try { parsed = await api("/api/parse", { text }); } catch (e) { toast(e.message); $("#src").focus(); return; }
  const source = $("#from").value, target = pickedTarget();
  if (source === target) { toast(`The scene is already in ${LANG[source]}. Pick another language.`); return; }

  Object.assign(state, {
    kind: parsed.kind, source, target, calls: [], filter: "all", sel: null,
    options: { adapt_culture: $("#adapt-culture").checked, adapt_names: $("#adapt-names").checked, glossary: $("#glossary").value },
    lines: parsed.lines.map((l) => ({ ...l, loc: null, rev: null, versions: [], final: "", flagged: false, kept: null, accepted: false, edited: false, redoing: false })),
  });
  closeDetail();
  setRunning(true);
  steps({ localize: "active", review: "", escalate: "" });
  render();
  $("#review").focus({ preventScroll: true });
  if (innerWidth < 960) $("#review").scrollIntoView({ behavior: "smooth" });

  const job = { source, target, options: state.options };
  try {
    // 1. localize
    const loc = await api("/api/localize", { ...job, lines: parsed.lines });
    state.calls.push(...loc.usage.calls);
    const byId = Object.fromEntries(loc.lines.map((l) => [l.id, l]));
    state.lines.forEach((l) => {
      l.loc = byId[l.id]; l.final = l.loc?.text || "";
      l.versions = [{ ...l.loc, scores: null }];
    });
    steps({ localize: "done", review: "active" }, { localize: `${loc.lines.length}` });
    render();

    // 2. back-translate and judge
    const pairs = state.lines.map((l) => ({ id: l.id, source: l.text, text: l.final, start: l.start, end: l.end, speaker: l.speaker }));
    const rev = await api("/api/review", { ...job, pairs });
    state.calls.push(...rev.usage.calls);
    const rById = Object.fromEntries(rev.lines.map((r) => [r.id, r]));
    state.lines.forEach((l) => { l.rev = rById[l.id]; l.flagged = !!l.rev?.flagged; l.versions[0].scores = l.rev?.scores; l.versions[0].rev = l.rev; });
    const flagged = state.lines.filter((l) => l.flagged);
    steps({ review: "done", escalate: flagged.length ? "active" : "skip" }, { review: `${flagged.length} flagged` });
    render();

    // 3. redo only the lines that failed
    if (flagged.length) {
      flagged.forEach((l) => (l.redoing = true)); render();
      await escalate(flagged);
      steps({ escalate: "done" }, { escalate: `${flagged.length}` });
    }
  } catch (e) {
    const cur = $(".steps li.active")?.dataset.step;
    if (cur) steps({ [cur]: "fail" });
    toast(e.message, 7000);
    state.lines.forEach((l) => (l.redoing = false));
  } finally {
    setRunning(false); render();
  }
}

async function escalate(lines) {
  const job = { source: state.source, target: state.target, options: state.options };
  const flagged = lines.map((l) => ({ id: l.id, source: l.text, text: l.final, start: l.start, end: l.end, speaker: l.speaker,
    issue: l.rev?.issue || "", reasons: l.rev?.reasons || [], scores: l.rev?.scores || {} }));
  const scene = state.lines.map(({ id, start, end, speaker, text }) => ({ id, start, end, speaker, text }));
  try {
    const out = await api("/api/escalate", { ...job, flagged, scene });
    state.calls.push(...out.usage.calls);
    for (const r of out.lines) {
      const l = state.lines.find((x) => x.id === r.id);
      const cand = { ...r.candidate, rev: r.candidate };
      l.versions.push(cand);
      l.redoing = false;
      if (r.kept === "strong") { l.final = cand.text; l.rev = cand; l.edited = false; }
      l.kept = r.kept;
      l.flagged = !!l.rev.flagged;
    }
  } finally { lines.forEach((l) => (l.redoing = false)); }
}

function setRunning(on) {
  state.running = on;
  const b = $("#run"); b.disabled = on; b.textContent = on ? "Working…" : "Localize scene";
}

function steps(st, counts = {}) {
  for (const [k, v] of Object.entries(st)) {
    const li = $(`.steps li[data-step=${k}]`);
    li.className = v || "";
    if (v === "" || v === "active") li.querySelector("span").textContent = "";
    if (v === "skip") li.querySelector("span").textContent = "none needed";
  }
  for (const [k, v] of Object.entries(counts)) $(`.steps li[data-step=${k}] span`).textContent = v;
}

// ---------- render ----------
function render() {
  const has = state.lines.length > 0;
  $("#empty").hidden = has; $("#table-wrap").hidden = !has; $("#toolbar").hidden = !has;
  if (!has) return;

  const flags = state.lines.filter((l) => l.flagged && !l.accepted);
  const redone = state.lines.filter((l) => l.versions.length > 1);
  $("#n-all").textContent = state.lines.length; $("#n-flag").textContent = flags.length; $("#n-redo").textContent = redone.length;
  const ready = state.lines.every((l) => l.final) && !state.running;
  $("#dl-srt").disabled = !ready || state.kind !== "srt";
  $("#dl-srt").title = state.kind === "srt" ? "" : "This scene has no timings; download the script instead.";
  $("#dl-txt").disabled = !ready;
  renderSummary();

  const rows = state.lines.filter((l) => state.filter === "all" || (state.filter === "flag" ? l.flagged && !l.accepted : l.versions.length > 1));
  const tbody = $("#lines tbody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="hint" style="padding:18px 10px">${state.filter === "flag" ? "Nothing needs a look." : "No line was redone."}</td></tr>`;
    return;
  }
  tbody.innerHTML = rows.map(row).join("");
}

function row(l) {
  const cls = [l.flagged && !l.accepted ? "flag" : "", l.edited ? "edited" : "", state.sel === l.id ? "sel" : ""].join(" ");
  const time = l.start != null ? `${fmtTime(l.start)}<br>${fmtTime(l.end)}` : "";
  const who = l.speaker ? `<span class="who">${esc(l.speaker)}</span>` : "";
  let loc;
  if (!l.loc) loc = `<span class="skel" style="width:${60 + (l.id * 37) % 35}%"></span>`;
  else loc = `<span class="txt" lang="${state.target}">${esc(l.final)}</span>`;
  if (l.redoing) loc += `<span class="why">Rewriting with ${esc(state.health?.tiers.strong.model || "the stronger model")}…</span>`;
  else if (l.flagged && !l.accepted) loc += `<span class="why">${esc(whyText(l))}</span>`;
  const model = l.loc ? modelCell(l) : "";
  return `<tr class="${cls}" data-id="${l.id}" tabindex="0" aria-label="Line ${l.id}">
    <td class="n n-cell">${l.id}</td><td class="t t-cell">${time}</td>
    <td class="o-cell">${who}<span class="orig" ${state.source !== "en" ? `lang="${state.source}"` : ""}>${esc(l.text)}</span></td>
    <td class="loc l-cell">${loc}</td><td class="s-cell">${scoreCell(l.rev?.scores)}</td><td class="m-cell">${model}</td></tr>`;
}

function whyText(l) {
  if (l.rev?.issue) return l.rev.issue;
  const err = l.rev?.checks?.find((c) => c.level === "error");
  return err ? err.message : "Low score";
}

function scoreCell(s) {
  if (!s) return "";
  return `<div class="scores">${SCORE_KEYS.map(([k, name]) => {
    const v = s[k];
    return `<span class="s${v ?? 0}" title="${name}: ${v ?? "?"}/5"><b>${v ?? "–"}</b><i style="--w:${(v || 0) * 20}%"></i></span>`;
  }).join("")}</div>`;
}

function modelCell(l) {
  const strong = state.health?.tiers.strong.model;
  if (l.versions.length > 1) {
    const kept = l.kept === "strong";
    const m = kept ? l.versions.at(-1).model : l.versions[0].model;
    return `<div class="model ${kept ? "strong" : ""}" title="${esc(m)}">${esc(short(m))}
      <span class="kept">${kept ? "redone" : "redo scored lower; kept first"}</span></div>`;
  }
  return `<div class="model" title="${esc(l.loc.model)}">${esc(short(l.loc.model))}</div>`;
}

function renderSummary() {
  const el = $("#summary");
  const ls = state.lines;
  if (!ls.some((l) => l.loc)) { el.innerHTML = state.running ? `Localizing ${ls.length} lines into ${LANG[state.target]}…` : ""; return; }
  const scored = ls.filter((l) => l.rev?.scores);
  const avg = (k) => (scored.reduce((a, l) => a + (l.rev.scores[k] || 0), 0) / (scored.length || 1)).toFixed(1);
  const open = ls.filter((l) => l.flagged && !l.accepted).length;
  const redone = ls.filter((l) => l.kept === "strong").length;
  const parts = [`<b>${ls.length}</b> lines into ${LANG[state.target]}`];
  if (scored.length) parts.push(`average <b>${avg("meaning")}</b> meaning, <b>${avg("tone")}</b> tone, <b>${avg("fluency")}</b> fluency`);
  if (redone) parts.push(`<b>${redone}</b> redone by ${esc(state.health?.tiers.strong.model)}`);
  if (scored.length) parts.push(open ? `<b>${open}</b> still need a human look` : "nothing left to fix");
  el.innerHTML = parts.join(" · ") + ". " + costLine();
}

function costLine() {
  if (!state.calls.length || !state.health) return "";
  const [si, so] = state.health.tiers.strong.price;
  const spent = state.calls.reduce((a, c) => a + c.usd, 0);
  // Same work if every call had gone to the strong model (token counts would differ a little)
  const allStrong = state.calls.reduce((a, c) => a + (c.in * si + c.out * so) / 1e6, 0);
  const pct = allStrong > 0 ? Math.round((1 - spent / allStrong) * 100) : 0;
  return `<span class="cost" title="Gemini API list prices; estimate for the all-strong figure">Cost ${usd(spent)} vs about ${usd(allStrong)} if every step used ${esc(state.health.tiers.strong.model)} (${pct}% saved).</span>`;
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
$$(".filters button").forEach((b) => b.addEventListener("click", () => {
  state.filter = b.dataset.filter;
  $$(".filters button").forEach((x) => x.setAttribute("aria-selected", String(x === b)));
  render();
}));

// ---------- detail panel ----------
function visibleIds() { return $$("#lines tbody tr[data-id]").map((tr) => +tr.dataset.id); }

function openDetail(id) {
  const l = state.lines.find((x) => x.id === id); if (!l) return;
  state.sel = id;
  const d = $("#detail");
  $("#d-title").textContent = `Line ${l.id}${l.speaker ? " · " + l.speaker : ""}`;
  const s = l.rev?.scores;
  const checks = (l.rev?.checks || []).map((c) => `<p class="note ${c.level === "error" ? "err" : "warn"}">${esc(c.message)}</p>`).join("");
  const versions = l.versions.length > 1 ? `<div class="d-sec"><h4>Versions</h4><div class="versions">${l.versions.map((v, i) =>
    `<button type="button" data-v="${i}"><span lang="${state.target}">${esc(v.text)}</span><small>${esc(v.model)} · ${v.scores ? SCORE_KEYS.map(([k]) => v.scores[k] ?? "–").join(" / ") : "not scored"}</small></button>`).join("")}</div></div>` : "";
  $("#d-body").innerHTML = `
    <div class="d-sec"><h4>Original</h4><p class="d-orig" ${state.source !== "en" ? `lang="${state.source}"` : ""}>${esc(l.text)}</p></div>
    <div class="d-sec"><h4><label for="d-edit">${LANG[state.target]} (edit freely)</label></h4>
      <textarea id="d-edit" class="d-edit" lang="${state.target}" ${l.loc ? "" : "disabled"}>${esc(l.final)}</textarea></div>
    ${l.rev ? `<div class="d-sec"><h4>Read back literally</h4><p class="d-bt">${esc(l.rev.back_translation || "—")}</p></div>` : ""}
    ${s ? `<div class="d-scores">${SCORE_KEYS.map(([k, n]) => `<div class="s${s[k] ?? 0}"><b>${s[k] ?? "–"}<small>/5</small></b><small>${n}</small></div>`).join("")}</div>` : ""}
    ${l.rev?.issue ? `<div class="d-sec"><h4>Reviewer</h4><p class="note warn">${esc(l.rev.issue)}</p></div>` : ""}
    ${checks ? `<div class="d-sec"><h4>Rule checks</h4>${checks}</div>` : ""}
    ${l.loc?.note || l.versions.at(-1)?.note ? `<div class="d-sec"><h4>What the model adapted</h4><p class="note">${esc(l.versions.at(-1).note || l.loc.note)}</p></div>` : ""}
    ${versions}
    <div class="d-actions">
      ${l.flagged && !l.accepted ? `<button type="button" class="secondary" id="d-accept">Mark as fine</button>` : ""}
      ${l.loc && !state.running ? `<button type="button" class="secondary" id="d-redo">Redo with ${esc(state.health?.tiers.strong.model || "stronger model")}</button>` : ""}
    </div>`;
  d.hidden = false; $("#scrim").hidden = false;
  $("#d-edit").addEventListener("input", (e) => { l.final = e.target.value; l.edited = true; renderRowOnly(l); });
  $("#d-accept")?.addEventListener("click", () => { l.accepted = true; render(); openDetail(l.id); toast("Marked as fine."); });
  $("#d-redo")?.addEventListener("click", async (e) => {
    e.target.disabled = true; e.target.textContent = "Rewriting…"; l.redoing = true; render();
    try { await escalate([l]); toast(l.kept === "strong" ? "Replaced with the stronger model's version." : "The new version scored lower, so the current one stays. Both are under Versions."); }
    catch (err) { toast(err.message, 6000); }
    render(); openDetail(l.id);
  });
  $$(".versions button").forEach((b) => b.addEventListener("click", () => {
    const v = l.versions[+b.dataset.v]; l.final = v.text; if (v.rev) l.rev = v.rev; l.flagged = !!l.rev?.flagged; l.edited = false;
    render(); openDetail(l.id); toast("Version applied.");
  }));
  render();
  $("#d-close").focus({ preventScroll: true });
}

function renderRowOnly(l) {
  const tr = $(`#lines tr[data-id="${l.id}"]`); if (!tr) return;
  tr.outerHTML = row(l);
}

function closeDetail() {
  if ($("#detail").hidden) return;
  $("#detail").hidden = true; $("#scrim").hidden = true;
  const id = state.sel; state.sel = null; render();
  $(`#lines tr[data-id="${id}"]`)?.focus({ preventScroll: true });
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
  if (e.key === "Escape") closeDetail();
  if (e.target.matches("textarea, input")) return;
  if (e.key === "j") step(1);
  if (e.key === "k") step(-1);
});

// ---------- export ----------
async function download(format) {
  const lines = state.lines.map((l) => ({ start: l.start, end: l.end, speaker: l.speaker, final: l.final }));
  try {
    const text = await api("/api/export", { format, lines });
    const base = (state.sampleFile || "scene").replace(/\.(srt|txt)$/i, "");
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${base}.${state.target}.${format}` });
    a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    const open = state.lines.filter((l) => l.flagged && !l.accepted).length;
    toast(open ? `Downloaded. ${open} line${open > 1 ? "s" : ""} still marked for a look.` : "Downloaded.");
  } catch (e) { toast(e.message); }
}
$("#dl-srt").addEventListener("click", () => download("srt"));
$("#dl-txt").addEventListener("click", () => download("txt"));

// ---------- toast ----------
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}

boot();
