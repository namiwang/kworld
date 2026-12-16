// The lab side of the console: building a world source by source, running it
// with every decision visible, and choosing the models. Loaded after console.js
// and uses its helpers.

const byId = (id) => document.getElementById(id);
// Tokens of one call or of many: "9,150 tokens in (1,536 cached), 5,826 out (460 thinking)".
const spendLine = (s) => {
  const n = (x) => Number(x).toLocaleString("en-US");
  return `${n(s.input)} tokens in${s.cached ? ` (${n(s.cached)} cached)` : ""}, ${n(s.output)} out${s.reasoning ? ` (${n(s.reasoning)} thinking)` : ""}`;
};

// ---- Build: the world, one source at a time ----

views.build = async function build(selected) {
  const b = await op("steps");
  const pick = typeof selected === "number" ? b.steps.find((s) => s.n === selected) : b.steps.find((s) => s.source === selected || String(s.n) === selected);
  main.innerHTML = h`<div class="cols">
    <div class="panel">
      <h2>Build <span class="muted small">${b.totals.entities} entities, ${b.totals.claims} claims, ${b.totals.events} events</span></h2>
      <p class="small muted">The sources of this world, in the order they were added. Pick one to see what it changed.</p>
      <div class="list steps" id="steps">${b.steps.map(
        (s) => `<div data-step="${s.n}" class="${pick?.n === s.n ? "on" : ""}"><span class="muted">${s.n}.</span> ${esc(s.title)}
          <div class="small muted">+${s.newEntities} entities, ${s.claims} claims, ${s.events} events${s.errors ? ` <span class="error">${s.errors}E</span>` : ""}${s.warnings ? ` <span class="warning">${s.warnings}W</span>` : ""}${s.journalled ? "" : ' <span class="tag" title="Written before the journal existed, or by hand">no journal</span>'}</div></div>`,
      )}${b.steps.length ? "" : '<div class="muted">Nothing yet. Add a first source below.</div>'}</div>

      <h3>Add a text</h3>
      <div class="row"><input id="t-work" placeholder="work, e.g. mynovel" style="flex:1" /><input id="t-name" placeholder="part, e.g. 001" style="width:90px" /></div>
      <textarea id="t-text" rows="5" placeholder="Paste a chapter, a story, any prose."></textarea>
      <div class="row"><button class="primary" id="t-extract">Save and extract</button><button id="t-save">Save only</button></div>
      ${b.pending.length ? `<div class="small">Saved, not extracted yet:${b.pending.map((p) => `<div class="row" style="margin:4px 0"><span class="mono">${esc(p.id)}</span> <span class="muted">${p.chars} bytes</span> <button data-extract="${esc(p.id)}">Extract</button></div>`).join("")}</div>` : ""}
      <p class="small muted">Extraction is done by the ingest model (see Models) and costs tokens.</p>

      <h3>Add wiki pages</h3>
      <div class="row"><input id="titles" placeholder="Page titles, separated by ;" style="flex:1" /><button id="ingest">Ingest</button></div>
      <div class="row"><button id="reextract">Re-extract saved pages</button></div>
      <div id="progress" class="small"></div>
    </div>
    <div id="detail" class="muted">${b.steps.length ? "Pick a step." : "This world is empty."}</div></div>`;

  const progress = byId("progress");
  const line = (html) => {
    progress.innerHTML += `<div>${html}</div>`;
  };
  const finish = (r) => {
    progress.innerHTML += r.pages.map((p) => (p.error ? `<div class="error">${esc(p.title)}: ${esc(p.error)}${p.model ? ` Used: ${spendLine(p.model)}.` : ""}</div>` : `<div><b>${esc(p.title)}</b>: ${p.claims} claims, ${p.events} events${p.model ? `, ${p.attempts} attempt(s), ${spendLine(p.model)}` : ""}</div>`)).join("") + r.diagnostics.map(diag).join("");
    // Show the new step, and keep what was reported here on screen.
    const done = r.pages.find((p) => p.source);
    const report = progress.innerHTML;
    if (done) views.build(done.source).then(() => (byId("progress").innerHTML = report));
  };
  const extract = (targets) => {
    progress.innerHTML = "";
    stream("ingest", { kind: "text", targets: targets.join(";") }, {
      source: (d) => line(`<b>${esc(d.target)}</b>`),
      step: (d) => line(`<span class="${d.ok ? "ok" : "error"}">${d.ok ? "ok" : "failed"}</span> ${esc(d.step)}: ${esc(d.note)}${d.ms ? ` <span class="muted">${(d.ms / 1000).toFixed(1)}s</span>` : ""}`),
      done: finish,
      failed: (e) => line(showError(e)),
    });
  };
  const save = async () => {
    const r = await op("addsource", { work: byId("t-work").value, name: byId("t-name").value, text: byId("t-text").value });
    return r.id;
  };
  const guard = (f) => async () => {
    try {
      await f();
    } catch (e) {
      progress.innerHTML = showError(e);
    }
  };
  byId("t-extract").onclick = guard(async () => extract([await save()]));
  byId("t-save").onclick = guard(async () => (await save(), views.build()));
  const wiki = (input) =>
    guard(async () => {
      progress.innerHTML = "Working…";
      const r = await op("ingest", input);
      progress.innerHTML = "";
      finish(r);
    })();
  byId("ingest").onclick = () => wiki({ kind: "wiki", targets: byId("titles").value.split(";").map((t) => t.trim()).filter(Boolean) });
  byId("reextract").onclick = () => wiki({ kind: "wiki", offline: true });
  main.onclick = (ev) => {
    const el = ev.target.closest?.("[data-step],[data-extract]");
    if (!el) return;
    if (el.dataset.extract) extract([el.dataset.extract]);
    else {
      for (const d of document.querySelectorAll("#steps [data-step]")) d.classList.toggle("on", d === el);
      stepDetail(Number(el.dataset.step));
    }
  };
  if (pick) await stepDetail(pick.n);
};

async function stepDetail(n) {
  const detail = byId("detail");
  let s;
  try {
    s = await op("step", { n });
  } catch (e) {
    detail.innerHTML = showError(e);
    return;
  }
  setAddress("build", s.source?.id ?? String(n));
  const count = (how) => s.names.filter((d) => d.how === how).length;
  const delta = (name) => `<span class="stat"><b>${s.after[name] - s.before[name] >= 0 ? "+" : ""}${s.after[name] - s.before[name]}</b>${name} <span class="muted small">${s.before[name]} → ${s.after[name]}</span></span>`;
  detail.className = "";
  detail.innerHTML = h`<div class="panel" style="margin-bottom:16px">
      <h2>Step ${s.n} of ${s.of}: ${esc(s.source?.title ?? s.file)} <span class="mono muted small">${esc(s.file)}</span></h2>
      <p>${delta("entities")}${delta("claims")}${delta("events")}</p>
      <h3>Names in this source (${s.names.length})</h3>
      <div>${count("new entity")} new, ${count("matched by name")} matched an entity already in the world by name, ${count("explicit id")} by explicit id${count("ambiguous name") ? `, <span class="warning">${count("ambiguous name")} unclear</span>` : ""}</div>
      ${s.newEntities.length ? `<div class="small" style="margin-top:4px">New: ${s.newEntities.slice(0, 80).map((e) => `${entityLink(e.id, e.name)} <span class="muted">${esc(e.type)}</span>`).join(" · ")}${s.newEntities.length > 80 ? ` and ${s.newEntities.length - 80} more` : ""}</div>` : ""}
      <h3>Checks after this step</h3>
      ${s.diagnostics.added.length ? `<div class="small muted">New with this step:</div>${s.diagnostics.added.map(diag).join("")}` : '<div class="muted">Nothing new was reported.</div>'}
      ${s.diagnostics.gone.length ? `<div class="small muted" style="margin-top:6px">Resolved by this step:</div>${s.diagnostics.gone.map(diag).join("")}` : ""}
      <h3>How it was done</h3>
      ${
        s.journal.length
          ? s.journal
              .map(
                (j) => `<div class="journal"><div><b>${esc(j.op)}${j.kind ? ` · ${esc(j.kind)}` : ""}</b> <span class="muted">${esc(j.at)}${j.by ? ` · by ${esc(j.by)}` : ""}${j.note ? ` · ${esc(j.note)}` : ""}</span></div>
            ${(j.steps ?? []).map((st) => `<div class="small"><span class="${st.ok ? "ok" : "error"}">${st.ok ? "ok" : "failed"}</span> <b>${esc(st.step)}</b> ${esc(st.note)}${st.ms ? ` <span class="muted">${(st.ms / 1000).toFixed(1)}s</span>` : ""}</div>`).join("")}
            ${j.model?.calls ? `<div class="small muted">${j.model.calls} model call(s), ${spendLine(j.model)}${j.raw ? ` · full exchange in ${esc(j.raw)}` : ""}</div>` : ""}</div>`,
              )
              .join("")
          : `<div class="muted">No journal entry: this file was written before the journal existed, or by hand${s.source?.wasAttributedTo ? ` (${esc(s.source.wasAttributedTo)})` : ""}.</div>`
      }
    </div><div id="srcdetail"></div>`;
  if (s.source) await sourceDetail(s.source.id, byId("srcdetail"));
}

// ---- Run: map, chart, and every decision ----

const run = { id: null, live: false, state: "idle", frames: [], log: [], map: null, layout: null, colors: new Map(), at: 0, tab: "decisions", spend: null };

/** An owner keeps the colour it first got. There are eight; later owners are grey and told apart by their label. */
function colorOf(id) {
  if (!run.colors.has(id)) run.colors.set(id, run.colors.size < 8 ? run.colors.size : -1);
  return run.colors.get(id);
}

function resetRun() {
  Object.assign(run, { id: null, live: false, state: "idle", frames: [], log: [], map: null, layout: null, colors: new Map(), at: 0, spend: null });
}

function drawRunMap() {
  const box = byId("rmap");
  const f = run.frames[run.at];
  if (!box) return;
  if (!run.map?.places.length || !f) {
    box.innerHTML = `<p class="muted">${run.map ? `This world has no places linked by "${esc(run.map.props.map)}" or held through "${esc(run.map.props.owner)}", so there is no map to draw.` : "The map appears when a run starts."}</p>`;
    return;
  }
  if (!run.layout) {
    const at = new Map(run.map.places.map((p, i) => [p.id, i]));
    const nodes = run.map.places.map((p) => ({ id: p.id, depth: 0, degree: 0 }));
    const pos = layoutGraph(nodes, run.map.links.map(([a, b]) => [at.get(a), at.get(b)]), -1);
    const xs = pos.map((p) => p.x);
    const ys = pos.map((p) => p.y);
    run.layout = { at, pos, box: [Math.min(...xs) - 60, Math.min(...ys) - 30, Math.max(...xs) - Math.min(...xs) + 120, Math.max(...ys) - Math.min(...ys) + 90] };
  }
  const { at, pos, box: vb } = run.layout;
  // z is drawing units per screen pixel. Dots and text are sized with it, so they look the same for a small map and a large one.
  const z = run.layout.z ?? 1;
  const prev = run.frames[run.at - 1];
  const links = run.map.links.map(([a, b]) => `<line x1="${pos[at.get(a)].x.toFixed(1)}" y1="${pos[at.get(a)].y.toFixed(1)}" x2="${pos[at.get(b)].x.toFixed(1)}" y2="${pos[at.get(b)].y.toFixed(1)}" />`);
  const places = run.map.places.map((p, i) => {
    const owner = f.owners[p.id];
    const changed = prev && prev.owners[p.id] !== owner;
    const c = owner ? colorOf(owner) : null;
    return `<g class="rp${owner ? ` s${c}` : " free"}${changed ? " changed" : ""}"${owner ? ` data-entity="${esc(owner)}"` : ""}><title>${esc(p.name)}${owner ? `: held by ${esc(f.names[owner] ?? owner)}` : ": held by nobody"}</title>
      <circle cx="${pos[i].x.toFixed(1)}" cy="${pos[i].y.toFixed(1)}" r="${(10 * z).toFixed(1)}" />
      <text x="${pos[i].x.toFixed(1)}" y="${(pos[i].y + 10 * z).toFixed(1)}" dy="1.1em">${esc(p.name)}</text>
      <text class="owner" x="${pos[i].x.toFixed(1)}" y="${(pos[i].y + 10 * z).toFixed(1)}" dy="2.4em">${owner ? esc(f.names[owner] ?? owner) : "—"}</text></g>`;
  });
  box.innerHTML = `<svg class="runmap" style="--z:${z}" viewBox="${vb.map((v) => v.toFixed(0)).join(" ")}" role="img" aria-label="Who holds which place">${`<g class="rl">${links.join("")}</g>`}${places.join("")}</svg>`;
  // The first drawing tells how large the map is on screen; draw once more at the right sizes.
  const svg = box.firstElementChild;
  if (run.layout.z === undefined && svg?.clientWidth) {
    run.layout.z = Math.max(vb[2] / svg.clientWidth, vb[3] / svg.clientHeight);
    drawRunMap();
  }
}

function drawRunChart() {
  const box = byId("rchart");
  if (!box) return;
  const frames = run.frames;
  const ids = [...new Set(frames.flatMap((f) => Object.keys(f.measures)))];
  if (!ids.length) {
    box.innerHTML = `<p class="muted">${run.map ? `Nothing in this world has a number called "${esc(run.map.props.measure)}", so there is nothing to chart.` : ""}</p>`;
    byId("rlegend").innerHTML = "";
    return;
  }
  // Owners first (they already have a colour), then by size. Eight lines at most; the table below lists everyone.
  const peak = (id) => Math.max(...frames.map((f) => f.measures[id] ?? 0));
  for (const f of frames) for (const owner of Object.values(f.owners)) colorOf(owner);
  ids.sort((a, b) => Number(run.colors.has(b)) - Number(run.colors.has(a)) || peak(b) - peak(a));
  const shown = ids.filter((id) => colorOf(id) >= 0);
  const W = 560;
  const H = 190;
  const pad = { l: 34, r: 12, t: 8, b: 22 };
  const last = Math.max(frames.length - 1, 1);
  const top = Math.max(...shown.map(peak), 1);
  const x = (i) => pad.l + (i / last) * (W - pad.l - pad.r);
  const y = (v) => H - pad.b - (v / top) * (H - pad.t - pad.b);
  const ticks = [0, top / 2, top].map((v) => `<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" /><text class="axis" x="${pad.l - 5}" y="${y(v).toFixed(1)}" dy="0.32em" text-anchor="end">${Math.round(v)}</text>`);
  const lines = shown.map((id) => {
    const pts = frames.map((f, i) => (f.measures[id] === undefined ? null : `${x(i).toFixed(1)},${y(f.measures[id]).toFixed(1)}`)).filter(Boolean);
    return `<polyline class="s${colorOf(id)}" points="${pts.join(" ")}"><title>${esc(frames.at(-1).names[id] ?? id)}</title></polyline>`;
  });
  const f = frames[run.at];
  box.innerHTML = `<svg class="runchart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(run.map.props.measure)} over the run">
    ${ticks.join("")}<text class="axis" x="${pad.l}" y="${H - 5}">step 0</text><text class="axis" x="${W - pad.r}" y="${H - 5}" text-anchor="end">step ${frames.at(-1).step}</text>
    ${lines.join("")}<line class="cursor" x1="${x(run.at).toFixed(1)}" x2="${x(run.at).toFixed(1)}" y1="${pad.t}" y2="${H - pad.b}" /></svg>`;
  // The table is the exact reading of the chart at the chosen step, and lists those without a line too.
  const held = (id) => Object.values(f.owners).filter((o) => o === id).length;
  byId("rlegend").innerHTML = `<table class="narrow"><tr><th></th><th>${esc(run.map.props.measure)} at step ${f.step}</th><th>places held</th></tr>${ids
    .filter((id) => f.measures[id] !== undefined)
    .sort((a, b) => f.measures[b] - f.measures[a])
    .map((id) => `<tr><td><span class="swatch s${colorOf(id)}"></span>${entityLink(id, f.names[id] ?? id)}</td><td>${f.measures[id]}</td><td>${held(id) || ""}</td></tr>`)
    .join("")}</table>`;
}

function decisionHtml(e) {
  const d = e.decision;
  const p = d.proposal;
  const param = (v) => (v && typeof v === "object" ? v.ref : v);
  const what = p ? `${esc(p.action)}${p.params && Object.keys(p.params).length ? ` (${esc(Object.entries(p.params).map(([k, v]) => `${k}: ${param(v)}`).join(", "))})` : ""}` : "does nothing";
  const bad = d.outcomes.some((o) => !o.ok);
  return `<details class="dec${p ? "" : " idle"}"><summary><b>${esc(e.actorName ?? e.actor)}</b> ${what}${bad ? ' <span class="error">rejected</span>' : ""}${p?.reason ? ` <span class="muted">${esc(p.reason)}</span>` : ""}</summary>
    <div class="small">
      <div><b>Decided by</b> ${d.by === "model" ? `model ${esc(d.model?.answeredBy ?? "")}` : `script ${esc(d.policy)}`}</div>
      ${d.saw.length ? `<div><b>Own state</b> ${esc(d.saw.join(" · "))}</div>` : ""}
      ${d.notes.length ? `<div><b>Weighed</b><ul>${d.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></div>` : ""}
      ${d.model ? `<div><b>Model</b> ${spendLine(d.model)}, ${(d.model.ms / 1000).toFixed(1)}s${d.model.problem ? ` <span class="error">${esc(d.model.problem)}</span>` : ""}
        <details><summary>What it was told</summary><pre>${esc(d.model.prompt)}</pre></details><details open><summary>What it answered</summary><pre>${esc(d.model.reply)}</pre></details></div>` : ""}
      ${d.pre ? `<div><b>Allowed?</b> ${d.pre.ok ? "yes" : `<span class="error">no: ${esc(d.pre.message)}</span>`}</div>` : ""}
      ${d.rolls.length ? `<div><b>Dice</b> ${d.rolls.map((r) => `<span class="mono">${esc(r.fn)}(${esc(r.args)}) = ${esc(typeof r.result === "number" ? Number(r.result.toFixed(3)) : r.result)}</span>`).join(", ")}</div>` : ""}
      ${d.resolver ? `<div><b>Settled by</b> <span class="mono">${esc(d.resolver)}</span></div>` : ""}
      ${d.outcomes.map((o) => `<div><b>${o.ok ? "Result" : "Rejected"}</b> ${esc(o.title)}${o.effects.length ? ` <span class="muted">→ ${esc(o.effects.join("; "))}</span>` : ""}${o.diagnostics.map((x) => ` <span class="error">${esc(x.message)}</span>`).join("")}</div>`).join("")}
    </div></details>`;
}

function drawRunLog() {
  const box = byId("rlog");
  if (!box) return;
  const f = run.frames[run.at];
  const step = f?.step ?? 0;
  if (run.tab === "decisions") {
    const mine = run.log.filter((e) => e.kind === "decision" && e.step === step);
    const acted = mine.filter((e) => e.decision.proposal);
    box.innerHTML = step === 0 ? '<p class="muted">Step 0 is the start: nobody has acted yet. Move the slider, or press Step.</p>' : `<div class="small muted">Step ${step}, ${esc(f?.date ?? "")}: ${mine.length} actors, ${acted.length} acted. Open one to see what it saw, weighed and rolled.</div>${[...acted, ...mine.filter((e) => !e.decision.proposal)].map(decisionHtml).join("")}`;
  } else {
    box.innerHTML = `<div class="log">${run.log
      .filter((e) => e.kind !== "decision")
      .map((e) => {
        const head = `[${String(e.step).padStart(3)}] ${e.date}  `;
        const cls = `${e.kind === "rejected" ? "rejected" : e.kind === "event" ? "" : "meta"}${e.step === step ? " now" : ""}`;
        if (e.kind === "event") return `<div class="${cls}">${esc(head)}${esc(e.title)}${e.reason ? ` <span class="meta">(${esc(e.reason)})</span>` : ""}${e.effects?.length ? `<span class="meta">  → ${esc(e.effects.join("; "))}</span>` : ""}</div>`;
        if (e.kind === "rejected") return `<div class="${cls}">${esc(`${head}REJECTED ${e.actorName ?? ""} ${e.action ?? ""}: ${(e.diagnostics ?? []).map((d) => d.message).join("; ")}`)}</div>`;
        return `<div class="${cls}">${esc(`${head}${e.kind.toUpperCase()}: ${e.message}`)}</div>`;
      })
      .join("")}</div>`;
  }
}

function drawRun() {
  const f = run.frames[run.at];
  const slider = byId("rstep");
  if (slider) {
    slider.max = String(Math.max(run.frames.length - 1, 0));
    slider.value = String(run.at);
  }
  const head = byId("rwhen");
  if (head) head.textContent = f ? `step ${f.step} of ${run.frames.at(-1).step} · ${f.date}` : "";
  const st = byId("status");
  if (st) st.textContent = `${run.state}${run.id ? ` · ${run.id}` : ""}${run.spend?.calls ? ` · ${run.spend.calls} model calls, ${spendLine(run.spend)}` : ""}`;
  for (const [id, on] of [["r-pause", run.live && run.state === "running"], ["r-resume", run.live && run.state === "paused"], ["r-stop", run.live]]) if (byId(id)) byId(id).disabled = !on;
  drawRunMap();
  drawRunChart();
  drawRunLog();
}

views.run = async function runView(savedId) {
  const [o, saved, models] = await Promise.all([op("overview"), op("runs"), op("models")]);
  main.innerHTML = h`<div class="panel"><h2>Run the world <span class="muted small">watch only: the loaded world is not changed</span></h2>
      <div class="row">Steps <input id="steps" type="number" value="36" style="width:70px" />
        Seed <input id="seed" type="number" value="1" style="width:70px" />
        Start <input id="start" value="${esc(o.run.start ?? "")}" style="width:150px" />
        Characters decided by <select id="agents"><option value="scripted">scripts (${esc(o.run.policy ?? "first policy")})</option><option value="model"${models.agents === "model" ? " selected" : ""}>model (${esc(models.roles.find((r) => r.role === "agent").ref)})</option></select>
        <button class="primary" id="r-go">Run</button><button id="r-step" title="Run one step, then wait">Step</button><button id="r-pause" disabled>Pause</button><button id="r-resume" disabled>Resume</button><button id="r-stop" disabled>Stop</button>
        <span id="status" class="muted small"></span></div>
      <div class="row small">Saved runs <select id="saved"><option value="">(pick one to look at it again)</option>${saved.map((r) => `<option value="${esc(r.id)}">${esc(r.id)} · seed ${r.seed}, ${r.steps} steps, ${esc(r.provider)}</option>`)}</select>
        <span class="muted">With model characters each actor costs one model call per step, up to ${models.budget.maxModelCalls ?? 200} calls a run.</span></div>
      <div id="rerror"></div>
      <div class="split">
        <div><h3>Who holds what <span id="rwhen" class="small"></span></h3>
          <div class="row"><input id="rstep" type="range" min="0" max="0" value="0" style="flex:1" aria-label="Step" /></div>
          <div class="graph" id="rmap"></div>
          <h3>Over time</h3><div id="rchart"></div><div id="rlegend" class="small"></div></div>
        <div><div class="row" style="margin-top:12px"><span class="seg" id="rtabs"><button data-rtab="decisions" class="${run.tab === "decisions" ? "on" : ""}">Decisions</button><button data-rtab="events" class="${run.tab === "events" ? "on" : ""}">Events</button></span></div>
          <div id="rlog"></div></div>
      </div></div>`;

  const control = (action) => {
    // After a single step the run waits again; the next frame is the sign that the step is over.
    run.stepping = action === "step";
    // The stream is what says a step or the whole run is over, and it can say so before this call's answer
    // comes back. So "going again" is shown at once, and the answer is only used for pause and stop;
    // a late answer must not overwrite "paused" or "done".
    if (action === "resume" || action === "step") run.state = "running";
    drawRun();
    return api("/api/run/control", { id: run.id, action })
      .then((r) => {
        if (run.live && (action === "pause" || action === "stop")) run.state = r.state;
        drawRun();
      })
      .catch((e) => (byId("rerror").innerHTML = showError(e)));
  };
  const start = (paused) => {
    resetRun();
    run.live = true;
    run.state = paused ? "paused" : "running";
    byId("rerror").innerHTML = "";
    const params = { steps: byId("steps").value, seed: byId("seed").value, agents: byId("agents").value, ...(byId("start").value ? { start: byId("start").value } : {}), ...(paused ? { paused: "true" } : {}) };
    stream("run", params, {
      run: (d) => {
        run.id = d.id;
        // A run started with Step begins paused; let it take its first step.
        if (paused) control("step");
        drawRun();
      },
      map: (m) => (run.map = m),
      frame: (f) => {
        const following = run.at >= run.frames.length - 1;
        run.frames.push(f);
        if (following) run.at = run.frames.length - 1;
        if (run.stepping) {
          run.stepping = false;
          run.state = "paused";
        }
        drawRun();
      },
      entry: (e) => {
        run.log.push(e);
        if (e.kind === "stop" || e.kind === "start") drawRunLog();
      },
      done: (d) => {
        run.live = false;
        run.state = "done";
        run.spend = d.model;
        drawRun();
      },
      failed: (e) => {
        run.live = false;
        run.state = "failed";
        byId("rerror").innerHTML = showError(e);
        drawRun();
      },
    });
    drawRun();
  };
  byId("r-go").onclick = () => (run.live ? control("resume") : start(false));
  byId("r-step").onclick = () => (run.live ? control("step") : start(true));
  byId("r-pause").onclick = () => control("pause");
  byId("r-resume").onclick = () => control("resume");
  byId("r-stop").onclick = () => control("stop");
  byId("rstep").oninput = (ev) => {
    run.at = Number(ev.target.value);
    drawRun();
  };
  byId("rtabs").onclick = (ev) => {
    const b = ev.target.closest("[data-rtab]");
    if (!b) return;
    run.tab = b.dataset.rtab;
    for (const x of document.querySelectorAll("#rtabs button")) x.classList.toggle("on", x === b);
    drawRunLog();
  };
  // A saved run can be looked at again, and linked to: #run/<id>.
  const load = async (id) => {
    try {
      const r = await op("runs", { id });
      resetRun();
      Object.assign(run, { id: r.id, state: "saved", frames: r.frames, log: r.log, map: r.map, spend: r.model, at: Math.max(r.frames.length - 1, 0) });
      setAddress("run", r.id);
      drawRun();
    } catch (e) {
      byId("rerror").innerHTML = showError(e);
    }
  };
  byId("saved").onchange = (ev) => ev.target.value && load(ev.target.value);
  if (savedId) {
    byId("saved").value = savedId;
    await load(savedId);
  } else drawRun();
};

// ---- Models: bring your own host and key ----

views.models = async function modelsView() {
  const m = await op("models");
  const keyState = (p) =>
    p.keySet
      ? `<span class="ok">Key set</span> <span class="muted small">from ${esc(p.keyFrom)}</span>`
      : p.ready
        ? '<span class="muted small">No key (this host needs none)</span>'
        : `<span class="warning">No key</span>${p.env ? ` <span class="muted small">enter one here, or set ${esc(p.env)}</span>` : ""}`;
  main.innerHTML = h`<div class="split">
    <div class="panel"><h2>Model providers</h2>
      <p class="small muted">A provider is a host you choose, with your key: the vendor's own API, a gateway, a tracing proxy or a local server. Settings are saved on this computer in <span class="mono">${esc(m.configFile)}</span>, readable only by you. They are never written into a world, and keys and header values are never shown again here.</p>
      ${m.providers.map(
        (p) => `<div class="provider" data-provider="${esc(p.id)}"><h3>${esc(p.id)} <span class="tag">${esc(p.protocol ?? "?")} protocol</span></h3>
        <div class="small muted" style="margin-bottom:6px">Write its models as <span class="mono">${p.id === "anthropic" ? "&lt;model&gt;" : `${esc(p.id)}/&lt;model&gt;`}</span></div>
        ${p.problem ? `<div class="error small">${esc(p.problem)}</div>` : ""}
        <div class="row"><input id="url-${p.id}" value="${esc(p.baseUrl)}" style="flex:1" aria-label="Base URL" placeholder="Base URL" /></div>
        <div style="margin-top:6px">${keyState(p)}</div>
        <div class="row"><input type="password" id="key-${p.id}" placeholder="${p.keySet ? "Replace the key" : "API key"}" autocomplete="off" style="flex:1" /></div>
        <div class="small" style="margin-top:6px">Extra headers: ${p.headers.length ? p.headers.map((name) => `<span class="tag">${esc(name)} <a href="#" data-dropheader="${esc(p.id)}" data-header="${esc(name)}" title="Remove this header">×</a></span>`).join(" ") : '<span class="muted">none</span>'}</div>
        <div class="row"><input id="header-${p.id}" placeholder="Add a header, as  Name: value" autocomplete="off" style="flex:1" /></div>
        <div class="row"><button class="primary" data-saveprovider="${esc(p.id)}">Save</button><button data-dropprovider="${esc(p.id)}">${p.builtIn ? "Forget saved settings" : "Remove"}</button></div></div>`,
      )}
      <h3>Add a provider</h3>
      <div class="row"><input id="new-id" placeholder="Name, e.g. gateway" style="width:11em" /><select id="new-protocol" aria-label="Protocol">${m.protocols.map((x) => `<option value="${x}"${x === "openai" ? " selected" : ""}>${x} protocol</option>`)}</select></div>
      <div class="row"><input id="new-url" placeholder="Base URL, e.g. https://example.com/v1" style="flex:1" /></div>
      <div class="row"><input type="password" id="new-key" placeholder="API key (leave empty if the host needs none)" autocomplete="off" style="flex:1" /><button class="primary" id="new-add">Add</button></div>
      <p class="small muted">Base URL: for the openai protocol, the address before <span class="mono">/chat/completions</span>; for the anthropic protocol, the address before <span class="mono">/v1/messages</span>. kworld shows the tokens each call used and nothing about money. To log, trace or price calls, point a provider at a gateway that does it.</p>
      <div id="key-out" class="small"></div></div>
    <div class="panel"><h2>Models of this world</h2>
      <p class="small muted">Saved in this world's <span class="mono">world.yaml</span>. Write a Claude model id, or <span class="mono">&lt;provider&gt;/&lt;model&gt;</span> with one of the providers on the left.</p>
      <table><tr><th>Used for</th><th>Model</th><th>Thinking</th><th></th><th></th></tr>${m.roles.map(
        (r) => `<tr><td><b>${esc(r.role)}</b><div class="small muted">${{ ingest: "reading a text into claims", agent: "deciding for a character in a run", judge: "rules a model checks" }[r.role]}</div></td>
          <td><input id="model-${r.role}" value="${esc(r.ref)}" style="width:100%" /><div class="small muted">${r.fromWorld ? `provider ${esc(r.provider)}` : "default"}</div></td>
          <td><select id="effort-${r.role}" aria-label="Thinking effort"><option value="default">${r.role === "ingest" ? "model's default" : "low (default)"}</option>${m.efforts.map((x) => `<option value="${x}"${r.effort === x ? " selected" : ""}>${x}</option>`)}</select></td>
          <td>${r.ready ? '<span class="ok">ready</span>' : `<span class="warning" title="${esc(r.problem ?? "")}">${r.problem ? "no such provider" : "no key"}</span>`}</td>
          <td><button data-savemodel="${r.role}">Save</button> <button data-test="${r.role}" title="Sends one tiny request">Test</button></td></tr>`,
      )}</table>
      <p class="small muted">More thinking reads a text more closely and writes many more tokens: with a model that thinks a lot, most of a chapter's output is thinking.</p>
      <div id="model-out" class="small" style="margin-top:8px"></div>
      <h3>Characters in a run</h3>
      <div class="row">Decided by <select id="agents-default"><option value="scripted">scripts from the packs</option><option value="model"${m.agents === "model" ? " selected" : ""}>the agent model</option></select><button id="agents-save">Save as this world's default</button></div>
      <p class="small muted">Limit per run: ${m.budget.maxModelCalls ?? 200} model calls. Change it under <span class="mono">run.budget</span> in world.yaml.</p></div></div>`;
  const out = (id, html) => (byId(id).innerHTML = html);
  main.onclick = async (ev) => {
    const el = ev.target.closest?.("[data-saveprovider],[data-dropprovider],[data-dropheader],[data-savemodel],[data-test],#new-add");
    if (!el) return;
    const d = el.dataset;
    const onModels = d.test || d.savemodel;
    try {
      if (d.saveprovider) {
        const id = d.saveprovider;
        const key = byId(`key-${id}`).value.trim();
        const header = byId(`header-${id}`).value.trim();
        await op("setprovider", { id, url: byId(`url-${id}`).value, ...(key ? { key } : {}), ...(header ? { header } : {}) });
        await views.models();
      } else if (d.dropprovider) {
        await op("setprovider", { id: d.dropprovider, remove: true });
        await views.models();
      } else if (d.dropheader) {
        ev.preventDefault();
        await op("setprovider", { id: d.dropheader, header: `${d.header}:` });
        await views.models();
      } else if (el.id === "new-add") {
        const key = byId("new-key").value.trim();
        await op("setprovider", { id: byId("new-id").value.trim(), protocol: byId("new-protocol").value, url: byId("new-url").value, ...(key ? { key } : {}) });
        await views.models();
      } else if (d.savemodel) {
        await op("setmodel", { role: d.savemodel, model: byId(`model-${d.savemodel}`).value.trim(), effort: byId(`effort-${d.savemodel}`).value });
        await views.models();
      } else if (d.test) {
        out("model-out", "Asking…");
        // Tests what is typed in the box, saved or not.
        const r = await op("testmodel", { role: d.test, model: byId(`model-${d.test}`).value.trim() });
        out("model-out", `<span class="ok">${esc(r.answeredBy)} answered</span> “${esc(r.reply)}” through ${esc(r.provider)} in ${(r.ms / 1000).toFixed(1)}s, ${spendLine(r.usage)}`);
      }
    } catch (e) {
      out(onModels ? "model-out" : "key-out", showError(e));
    }
  };
  byId("agents-save").onclick = async () => {
    try {
      await op("setagents", { provider: byId("agents-default").value });
      out("model-out", "Saved.");
    } catch (e) {
      out("model-out", showError(e));
    }
  };
};

// ---- worlds ----

async function initWorlds() {
  const select = byId("world");
  try {
    const w = await api("/api/worlds");
    select.innerHTML = w.worlds.map((x) => `<option value="${esc(x.dir)}"${x.dir === (WORLD ?? w.default) ? " selected" : ""}>${esc(x.name)}</option>`).join("");
    select.onchange = () => here && (here.href = `?world=${encodeURIComponent(select.value)}`);
    byId("new-world").onclick = async () => {
      const dir = prompt("Directory name for the new world (letters, digits, dashes):");
      if (!dir) return;
      try {
        await op("new", { dir: dir.trim(), name: prompt("Its display name:", dir.trim()) || dir.trim(), blank: true });
        here.href = `?world=${encodeURIComponent(dir.trim())}#build`;
      } catch (e) {
        main.innerHTML = showError(e);
      }
    };
  } catch (e) {
    select.innerHTML = "";
  }
}

// ---- boot ----
initWorlds();
const [tab, arg, view] = (here?.hash.slice(1) ?? "").split("/").map(decodeURIComponent);
if (["wiki", "graph", "data"].includes(view)) ui.view = view;
show(views[tab] ? tab : "overview", arg || undefined);
