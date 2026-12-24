// The Run page: a map of who holds what, a chart over time, and every decision of every actor.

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
      ${d.resolver ? `<div><b>Settled by</b> <span class="mono">${esc(d.resolver)}</span>${d.ruling ? ` ${esc(d.ruling.answeredBy)}: ${spendLine(d.ruling)}, ${(d.ruling.ms / 1000).toFixed(1)}s${d.ruling.problem ? ` <span class="error">${esc(d.ruling.problem)}</span>` : ""}
        <details><summary>What the referee was told</summary><pre>${esc(d.ruling.prompt)}</pre></details><details><summary>What it answered</summary><pre>${esc(d.ruling.reply)}</pre></details>` : ""}</div>` : ""}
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
    box.innerHTML = !f ? '<p class="muted">No run yet. Run goes to the last step; Step goes one step and waits.</p>' : step === 0 ? '<p class="muted">Step 0 is the start: nobody has acted yet. Move the slider, or press Step.</p>' : `<div class="small muted">Step ${step}, ${esc(f?.date ?? "")}: ${mine.length} actors, ${acted.length} acted. Open one to see what it saw, weighed and rolled.</div>${[...acted, ...mine.filter((e) => !e.decision.proposal)].map(decisionHtml).join("")}`;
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
  for (const [id, on] of [["r-pause", run.live && run.state === "running"], ["r-resume", run.live && run.state === "paused"], ["r-stop", run.live]]) if (byId(id)) byId(id).hidden = !on;
  for (const id of ["rslide", "rover"]) if (byId(id)) byId(id).hidden = !run.frames.length;
  drawRunMap();
  drawRunChart();
  drawRunLog();
}

views.run = async function runView(savedId) {
  const [o, saved, models, rules] = await Promise.all([op("overview"), op("runs"), op("models"), op("rules")]);
  // A world with no scripted policy has its characters decided by a model.
  const scripted = rules.layers.some((l) => l.kind === "pack" && l.policies.some((p) => !p.replacedBy));
  const ref = (role) => models.roles.find((r) => r.role === role).ref;
  main.innerHTML = h`<div class="panel"><h2>Run the world <span class="muted small">watch only: the loaded world is not changed</span></h2>
      <div class="row">Steps <input id="steps" type="number" value="36" style="width:70px" />
        Seed <input id="seed" type="number" value="1" style="width:70px" />
        Start <input id="start" value="${esc(o.run.start ?? "")}" style="width:150px" />
        Characters decided by <select id="agents">${scripted ? `<option value="scripted">scripts (${esc(o.run.policy ?? "first policy")})</option>` : ""}<option value="model"${models.agents === "model" ? " selected" : ""}>model (${esc(ref("agent"))})</option></select>
        <button class="primary" id="r-go">Run</button><button id="r-step" title="Run one step, then wait">Step</button><button id="r-pause" hidden>Pause</button><button id="r-resume" hidden>Resume</button><button id="r-stop" hidden>Stop</button>
        <span id="status" class="muted small"></span></div>
      <div class="row small">Saved runs <select id="saved"><option value="">(pick one to look at it again)</option>${saved.map((r) => `<option value="${esc(r.id)}">${esc(r.id)} · seed ${r.seed}, ${r.steps} steps, ${esc(r.provider)}</option>`)}</select>
        <span class="muted">With model characters each actor costs one model call per step, and one more to the referee (${esc(ref("judge"))}) for an action that has no code; up to ${models.budget.maxModelCalls ?? 200} calls a run. What a run plays by is under <a data-tab="rules">Rules</a>.</span></div>
      <div id="rerror"></div>
      <div class="split">
        <div><h3>Who holds what <span id="rwhen" class="small"></span></h3>
          <div class="row" id="rslide" hidden><input id="rstep" type="range" min="0" max="0" value="0" style="flex:1" aria-label="Step" /></div>
          <div class="graph" id="rmap"></div>
          <h3 id="rover" hidden>Over time</h3><div id="rchart"></div><div id="rlegend" class="small"></div></div>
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
    return backend.control(run.id, action)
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
