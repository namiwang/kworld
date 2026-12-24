// The Run page: after every step, the state of everyone the run has touched, with what changed marked, and
// every decision of every actor: what the character's model chose and what the referee made of it.

const run = { id: null, live: false, state: "idle", frames: [], log: [], at: 0, tab: "decisions", spend: null };

function resetRun() {
  Object.assign(run, { id: null, live: false, state: "idle", frames: [], log: [], at: 0, spend: null });
}

function drawRunCast() {
  const box = byId("rcast");
  const f = run.frames[run.at];
  if (!box) return;
  if (!f) {
    box.innerHTML = '<p class="muted">The cast appears when a run starts: the main characters of the world, then whoever the run draws in.</p>';
    return;
  }
  // Those whose state this step changed come first, then the other actors.
  const changed = (c) => c.state.filter((x) => x.changed).length;
  const cast = [...f.cast].sort((x, y) => changed(y) - changed(x) || Number(y.acts) - Number(x.acts));
  box.innerHTML = cast
    .map((c) => `<div class="castm${changed(c) ? " changed" : ""}"><div>${entityLink(c.id, c.name)} <span class="small muted">${esc(c.type)}</span>${c.acts ? ' <span class="tag">acts</span>' : ""}</div>
      <div class="small">${c.state.map((x) => `<span class="${x.changed ? "now" : "muted"}"><span class="mono">${esc(x.prop)}</span> ${esc(x.text)}</span>`).join(" · ") || '<span class="muted">nothing known</span>'}</div></div>`)
    .join("");
}

function decisionHtml(e) {
  const d = e.decision;
  const p = d.proposal;
  const param = (v) => (v && typeof v === "object" ? v.ref : v);
  const what = p ? `${esc(p.action)}${p.params && Object.keys(p.params).length ? ` (${esc(Object.entries(p.params).map(([k, v]) => `${k}: ${param(v)}`).join(", "))})` : ""}` : "does nothing";
  const bad = d.outcomes.some((o) => !o.ok);
  const exchange = (x, who) => `${esc(x.answeredBy)}: ${spendLine(x)}, ${(x.ms / 1000).toFixed(1)}s${x.problem ? ` <span class="error">${esc(x.problem)}</span>` : ""}
    <details><summary>What ${who} was told</summary><pre>${esc(x.prompt)}</pre></details><details><summary>What it answered</summary><pre>${esc(x.reply)}</pre></details>`;
  return `<details class="dec${p ? "" : " idle"}"><summary><b>${esc(e.actorName ?? e.actor)}</b> ${what}${bad ? ' <span class="error">rejected</span>' : ""}${p?.reason ? ` <span class="muted">${esc(p.reason)}</span>` : ""}</summary>
    <div class="small">
      ${d.saw.length ? `<div><b>Own state</b> ${esc(d.saw.join(" · "))}</div>` : ""}
      ${d.model ? `<div><b>Decided by</b> ${exchange(d.model, "the character")}</div>` : ""}
      ${d.ruling ? `<div><b>Settled by the referee</b>${d.roll === undefined ? "" : ` <span class="mono">roll ${Number(d.roll.toFixed(2))}</span>`} ${exchange(d.ruling, "the referee")}</div>` : ""}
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
    box.innerHTML = !f ? '<p class="muted">No run yet. Run goes to the last step; Step goes one step and waits.</p>' : step === 0 ? '<p class="muted">Step 0 is the start: nobody has acted yet. Move the slider, or press Step.</p>' : `<div class="small muted">Step ${step}, ${esc(f?.date ?? "")}: ${mine.length} actors, ${acted.length} acted. Open one to see what it saw, what its model chose and what the referee made of it.</div>${[...acted, ...mine.filter((e) => !e.decision.proposal)].map(decisionHtml).join("")}`;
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
  if (byId("rslide")) byId("rslide").hidden = !run.frames.length;
  drawRunCast();
  drawRunLog();
}

views.run = async function runView(savedId) {
  const [o, saved, models] = await Promise.all([op("overview"), op("runs"), op("models")]);
  const ref = (role) => models.roles.find((r) => r.role === role).ref ?? "none chosen yet";
  const unready = models.roles.filter((r) => r.role !== "ingest" && !r.ready).map((r) => r.role);
  main.innerHTML = h`<div class="panel"><h2>Run the world <span class="muted small">watch only: the loaded world is not changed</span></h2>
      <div class="row">Steps <input id="steps" type="number" value="6" style="width:70px" />
        Seed <input id="seed" type="number" value="1" style="width:70px" />
        Start <input id="start" value="${esc(o.run.start ?? "")}" placeholder="end of the timeline" style="width:150px" />
        Days a step <input id="stepdays" type="number" value="${esc(o.run.step ?? "")}" placeholder="auto" style="width:70px" />
        <button class="primary" id="r-go">Run</button><button id="r-step" title="Run one step, then wait">Step</button><button id="r-pause" hidden>Pause</button><button id="r-resume" hidden>Resume</button><button id="r-stop" hidden>Stop</button>
        <span id="status" class="muted small"></span></div>
      <div class="row small">Saved runs <select id="saved"><option value="">(pick one to look at it again)</option>${saved.map((r) => `<option value="${esc(r.id)}">${esc(r.id)} · seed ${r.seed}, ${r.steps} steps</option>`)}</select>
        <span class="muted">Each main character is decided by the agent model (${esc(ref("agent"))}) once a step, and the referee (${esc(ref("judge"))}) settles what comes of it by what the world learned from its sources: two model calls per character and step, up to ${models.budget.maxModelCalls ?? 200} calls a run. What a run plays by is under <a data-tab="rules">Rules</a>.</span></div>
      <div id="rerror">${unready.length ? `<div class="small warning">A new run needs a model that answers for ${unready.join(" and ")}. <a data-tab="${models.providers.some((p) => p.ready) ? "models" : "providers"}">Set it up</a></div>` : ""}</div>
      <div class="split">
        <div><h3>The cast <span id="rwhen" class="small"></span></h3>
          <div class="row" id="rslide" hidden><input id="rstep" type="range" min="0" max="0" value="0" style="flex:1" aria-label="Step" /></div>
          <div id="rcast"></div></div>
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
    const params = { steps: byId("steps").value, seed: byId("seed").value, ...(byId("start").value ? { start: byId("start").value } : {}), ...(byId("stepdays").value ? { step: byId("stepdays").value } : {}), ...(paused ? { paused: "true" } : {}) };
    stream("run", params, {
      run: (d) => {
        run.id = d.id;
        // A run started with Step begins paused; let it take its first step.
        if (paused) control("step");
        drawRun();
      },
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
      Object.assign(run, { id: r.id, state: "saved", frames: r.frames, log: r.log, spend: r.model, at: Math.max(r.frames.length - 1, 0) });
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
