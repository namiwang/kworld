// The lab side of the console: building a world source by source, running it
// with every decision visible, and choosing the models. Loaded after console.js
// and uses its helpers.

const byId = (id) => document.getElementById(id);
// Tokens of one call or of many: "9,150 tokens in (1,536 cached), 5,826 out (460 thinking)".
const spendLine = (s) => {
  const n = (x) => Number(x).toLocaleString("en-US");
  return `${n(s.input)} tokens in${s.cached ? ` (${n(s.cached)} cached)` : ""}, ${n(s.output)} out${s.reasoning ? ` (${n(s.reasoning)} thinking)` : ""}`;
};

// ---- Build: how the world was made, one source at a time ----
//
// Every source goes through the same five stages, and the page shows them in that order:
//   1 Source   the text or page that was read
//   2 Extract  a model (or code, or a person) turns it into a claims file; errors may go back for a repair
//   3 Check    the checker's verdict on that file
//   4 Resolve  the judge model settles what the file leaves open: a new name close to a known one, a property
//              with several stated values. The answer is applied to the files at once.
//   5 Update   what the file changed in the world: names matched or created, facts added, confirmed or changed
// A source can be tried several times. Each try is one journal entry; the last one that worked is the one in the world.

const secs = (ms) => (ms ? `${(ms / 1000).toFixed(1)}s` : "");
const clock = (at) => String(at ?? "").replace("T", " ").slice(0, 16);
const failedTry = (j) => j.note === "failed" || (j.steps ?? []).some((s) => s.step === "failed");
const more = (summary, body, open) => `<details${open ? " open" : ""}><summary>${summary}</summary>${body}</details>`;

/** One stage of the pipeline. `state` is ok, bad, warn, wait or none (nothing known). */
const stage = (n, name, state, head, body) =>
  `<li class="stage is-${state}"><div class="stage-head"><span class="stage-n">${n}</span><b>${name}</b> <span class="stage-sum">${head}</span></div>${body ? `<div class="stage-body">${body}</div>` : ""}</li>`;

/** Groups a journal entry's steps into model calls, each with the check that followed it. */
function callsOf(steps) {
  const calls = [];
  const other = [];
  for (const s of steps ?? []) {
    if (s.step === "extract" || s.step === "repair") calls.push({ ...s, check: null, error: null });
    else if (s.step === "check" && calls.length && !calls.at(-1).check) calls.at(-1).check = s;
    else if (s.step === "failed") calls.push({ step: calls.length ? "repair" : "extract", ok: false, note: s.note, failed: true, check: null });
    else other.push(s);
  }
  return { calls, other };
}

/** What a repair call was sent on top of the first message: the checker's findings on the previous reply. */
const sentBack = (prompt) => {
  const at = prompt.indexOf("## What the validator found in it");
  return at < 0 ? null : prompt.slice(at).replace(/^## .*\n/, "").replace(/\n+Reply with the complete corrected file[\s\S]*$/, "").trim();
};

const VERDICT = { current: ["ok", "current"], former: ["muted", "former"], also: ["", "also holds"], wrong: ["error", "removed"], undecided: ["warning", "undecided"] };

/** One question that was settled: what was asked, the answer, each value with its verdict and its quote, and why. */
function settledHtml(d, when) {
  const head =
    d.kind === "name"
      ? `<b>${esc(d.name)}</b> <span class="muted">a new name close to one in the world: the same entity?</span>`
      : `${entityLink(d.subject, d.name)} <span class="mono small">${esc(d.prop)}</span> <span class="muted">several stated values for a property that holds one</span>`;
  const rows = (d.values ?? [])
    .map(
      (v) => `<tr><td class="small ${VERDICT[v.verdict]?.[0] ?? ""}">${esc(VERDICT[v.verdict]?.[1] ?? v.verdict)}</td><td>${v.verdict === "wrong" ? `<s>${esc(v.text)}</s>` : esc(v.text)}</td>
      <td class="small muted">${v.claims.map((c) => `${esc(c.source)}${c.quote ? `: “${esc(c.quote)}”` : ""}`).join("<br>")}</td></tr>`,
    )
    .join("");
  return `<div class="call"><div>${head}</div>
    <div><span class="${d.settled ? "ok" : "warning"}">${d.settled ? "→" : "?"}</span> ${esc(d.outcome)}</div>
    ${rows ? `<table>${rows}</table>` : ""}
    ${d.kind === "name" && d.candidates?.length ? `<div class="small muted">Compared with: ${d.candidates.map((id) => entityLink(id)).join(", ")}</div>` : ""}
    <div class="small muted">${esc(d.reason ?? "")}${d.reason ? " · " : ""}decided by ${esc(d.by ?? "?")}${when ? `, ${esc(when)}` : ""}</div></div>`;
}

/**
 * The five stages for one try of one source.
 *   j     the journal entry of the try, or null when the file has none
 *   s     the result of the `step` operation, or null when the source has no file in the world
 *   kept  true when this try is the one the world's file comes from
 *   x     the full exchange of the try (from `journal --id`), once it was asked for
 *   live  true while the try is still going
 */
function pipelineHtml({ j, s, kept, x, live }) {
  const steps = j?.steps ?? [];
  const { calls, other } = callsOf(steps);
  const note = (name) => other.find((o) => o.step === name)?.note;
  const failed = j ? failedTry(j) : false;
  const out = [];

  // 1 Source
  const src = s?.source;
  const read = note("read") ?? note("fetch");
  const added = s?.journal?.find((e) => e.op === "add");
  out.push(
    stage(
      1,
      "Source",
      read || src ? "ok" : live ? "wait" : "none",
      esc(read ?? (src ? `${src.kind ?? "source"} ${src.id}` : "waiting")),
      src
        ? `<div class="small muted">${esc(src.kind ?? "")}${src.title ? ` · ${esc(src.title)}` : ""}${src.text ? ` · <span class="mono">${esc(src.text)}</span>` : ""}${src.url ? ` · <a href="${esc(src.url)}" target="_blank" rel="noopener">${esc(src.url)}</a>` : ""}${src.license ? ` · ${esc(src.license)}` : ""}${added ? ` · saved ${esc(clock(added.at))} by ${esc(added.by ?? "?")}` : ""}${kept ? ' · <a data-jump="stext">read the text below</a>' : ""}</div>`
        : "",
    ),
  );

  // 2 Extract
  const told = (c, i) => {
    const call = x?.exchanges?.[i];
    if (!call) return "";
    const back = c.step === "repair" ? sentBack(call.prompt) : null;
    return `${back ? `<div class="small muted">Sent back to the model:</div><pre>${esc(back)}</pre>` : ""}
      ${more(`What it was sent <span class="muted">${call.prompt.length.toLocaleString("en-US")} characters${i === 0 ? ", after the instructions" : ""}</span>`, `<pre>${esc(call.prompt)}</pre>`)}
      ${call.reply === undefined ? `<div class="error small">No answer: ${esc(call.error ?? "the call failed")}</div>` : more(`What it answered <span class="muted">${call.reply.length.toLocaleString("en-US")} characters</span>`, `<pre>${esc(call.reply)}</pre>`)}
      ${call.check?.findings?.length ? more(`What the checker found in this answer <span class="muted">${call.check.findings.length}</span>`, call.check.findings.map(diag).join("")) : ""}`;
  };
  const callRows = calls.map(
    (c, i) => `<div class="call"><div><span class="${c.ok ? "ok" : "error"}">${c.ok ? "✓" : "✗"}</span> <b>Call ${i + 1}: ${c.step === "repair" ? "repair" : "extract"}</b> ${esc(c.note)} <span class="muted">${secs(c.ms)}</span></div>
      ${c.check ? `<div class="small"><span class="${c.check.ok ? "ok" : "error"}">${c.check.ok ? "✓" : "✗"}</span> checked: ${esc(c.check.note)}${!c.check.ok && calls[i + 1] ? " → sent back for a repair" : ""}</div>` : ""}
      ${told(c, i)}</div>`,
  );
  const who = j?.kind === "wiki" ? "by code, from the page's infobox and links" : j?.kind === "manual" ? `outside kworld, by ${esc(j.by ?? "someone")}` : j?.by ? `by ${esc(j.by)}` : "";
  const usage = j?.model?.calls ? [`${j.model.calls} model call${j.model.calls > 1 ? "s" : ""}`, spendLine(j.model), secs(calls.reduce((t, c) => t + (c.ms ?? 0), 0))].filter(Boolean).join(", ") : "";
  const extracted = steps.find((st) => st.step === "extract");
  out.push(
    stage(
      2,
      "Extract",
      !j ? "none" : failed ? "bad" : calls.length || extracted ? "ok" : live ? "wait" : "none",
      j ? [who, usage].filter(Boolean).join(" · ") || (live ? "waiting for the model…" : "") : `no record${src?.wasAttributedTo ? `; the file says it was made by ${esc(src.wasAttributedTo)}` : ""}`,
      j
        ? `${note("prepare") ? `<div class="small muted">Given to the model: the extraction instructions, this world's vocabulary, and ${esc(note("prepare"))}.</div>` : ""}
          ${callRows.join("")}${live && !failed && (!calls.length || (calls.at(-1).check && !calls.at(-1).check.ok)) ? '<div class="call muted">Waiting for the model… a chapter can take minutes.</div>' : ""}
          ${j.raw && !x ? `<div class="row" style="margin:6px 0 0"><button data-exchange="${esc(j.id)}">Show what was sent and answered</button><span class="small muted">kept in ${esc(j.raw)}</span></div>` : ""}
          ${x?.system ? more(`The instructions every call starts with <span class="muted">${x.system.length.toLocaleString("en-US")} characters</span>`, `<pre>${esc(x.system)}</pre>`) : ""}
          ${x === null ? '<div class="small muted">The full exchange of this try is not on this computer (journal/raw/ is not committed with the world).</div>' : ""}`
        : '<div class="small muted">This file was written before the journal existed, or by hand. <span class="mono">kworld record</span> adds an entry for it.</div>',
    ),
  );

  // 3 Check
  const lastCheck = [...steps].reverse().find((st) => st.step === "check");
  const judges = s?.judges?.length ? `<div class="small muted">Not run: ${s.judges.length} rule(s) judged by a model (${esc(s.judges.map((r) => r.id).join(", "))}). No step of the build runs them yet.</div>` : "";
  if (kept && s) {
    const own = s.diagnostics.own;
    const errors = own.filter((d) => d.severity === "error").length;
    const elsewhere = s.diagnostics.added.filter((d) => d.file !== s.file);
    out.push(
      stage(
        3,
        "Check",
        errors ? "bad" : own.length ? "warn" : "ok",
        `${errors ? `<span class="error">${errors} errors</span>` : "no errors"}, ${own.length - errors} warnings in this file${elsewhere.length ? `; ${elsewhere.length} new finding(s) elsewhere in the world` : ""}${s.diagnostics.gone.length ? `; ${s.diagnostics.gone.length} resolved` : ""}`,
        `${own.map(diag).join("")}
         ${elsewhere.length ? `<div class="small muted" style="margin-top:6px">New elsewhere, because of this step:</div>${elsewhere.map(diag).join("")}` : ""}
         ${s.diagnostics.gone.length ? `<div class="small muted" style="margin-top:6px">Resolved by this step:</div>${s.diagnostics.gone.map(diag).join("")}` : ""}${judges}`,
      ),
    );
  } else {
    out.push(stage(3, "Check", lastCheck ? (lastCheck.ok ? "ok" : "bad") : live ? "wait" : "none", lastCheck ? esc(lastCheck.note) : failed ? "not reached" : live ? "waiting" : "no record", ""));
  }

  // 4 Resolve
  const settleSteps = steps.filter((st) => st.step === "resolve" || st.step === "settle");
  // For the try that is in the world: its own decisions and those of a later `kworld resolve`. For another try: what it decided then.
  const own = kept && s ? s.resolve.own : (j?.resolved ?? []);
  const later = kept && s ? s.resolve.later : [];
  const open = own.filter((d) => !d.settled).length;
  const removed = own.flatMap((d) => d.values ?? []).filter((v) => v.verdict === "wrong").length;
  const asked = (x?.exchanges ?? []).filter((c) => c.step === "resolve");
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const laterNote = later.length ? `${plural(later.length, "decision")} about its statements when later sources were added` : "";
  out.push(
    stage(
      4,
      "Resolve",
      own.length ? (open ? "warn" : "ok") : settleSteps.length ? (settleSteps.every((st) => st.ok) ? "ok" : "warn") : live ? "wait" : later.length ? "ok" : "none",
      [
        own.length
          ? `${plural(own.length, "question")}: ${own.length - open} settled${open ? `, <span class="warning">${open} left open</span>` : ""}${removed ? `, ${plural(removed, "statement")} removed` : ""}`
          : settleSteps.length
            ? esc(settleSteps.at(-1).note)
            : failed
              ? "not reached"
              : live
                ? "waiting"
                : j
                  ? "not run for this try"
                  : "no record",
        laterNote,
      ]
        .filter(Boolean)
        .join("; "),
      `${own.length ? '<div class="small muted">Asked of the judge model: is a new name an entity the world already has, and which of several stated values holds. The answer was applied to the files at once; a removed statement is kept only here.</div>' : ""}
       ${own.map((d) => settledHtml(d, s?.source && d.step && d.at && j && d.entry !== j.id ? `by a later resolve, ${clock(d.at)}` : "")).join("")}
       ${own.length || settleSteps.some((st) => !st.ok) ? settleSteps.map((st) => `<div class="small"><span class="${st.ok ? "ok" : "error"}">${st.ok ? "✓" : "✗"}</span> ${esc(st.note)} <span class="muted">${secs(st.ms)}</span></div>`).join("") : ""}
       ${asked.map((c, i) => `${more(`What the judge was sent, call ${i + 1} <span class="muted">${c.prompt.length.toLocaleString("en-US")} characters</span>`, `<pre>${esc(c.prompt)}</pre>`)}${c.reply === undefined ? `<div class="error small">No answer: ${esc(c.error ?? "the call failed")}</div>` : more("What it answered", `<pre>${esc(c.reply)}</pre>`)}`).join("")}
       ${asked[0]?.system ? more("The judge's instructions", `<pre>${esc(asked[0].system)}</pre>`) : ""}
       ${own.length && j?.raw && !x ? '<div class="small muted">“Show what was sent and answered” under Extract also loads the judge\'s exchange.</div>' : ""}
       ${later.length ? `<div class="small muted" style="margin-top:6px">Decided later, when another source was added:</div>${later.map((d) => settledHtml(d, `when ${d.step} was added, ${clock(d.at)}`)).join("")}` : ""}`,
    ),
  );

  // 5 Update
  if (kept && s) {
    const count = (how) => s.names.filter((d) => d.how === how).length;
    const delta = (name) => `${s.after[name] - s.before[name] >= 0 ? "+" : ""}${s.after[name] - s.before[name]} ${name} <span class="muted">(${s.before[name]} → ${s.after[name]})</span>`;
    const by = (effect) => s.update.claims.filter((c) => c.effect === effect);
    const claimRow = (c) => `<tr><td>${entityLink(c.subject, c.subjectName)}</td><td class="mono small">${esc(c.prop)}</td>
      <td>${c.effect === "event" && c.was ? `<span class="muted">${esc(c.was.join(", "))} →</span> ` : ""}${valueCell(c)}${c.was && c.effect !== "event" ? ` <span class="small muted">${c.effect === "adds" ? "besides" : "others say"}: ${esc(c.was.join(", "))}</span>` : ""}</td>
      <td class="small muted">${c.byEvent ? `by event: ${esc(c.byEvent)}` : esc(c.quote ?? "")}</td></tr>`;
    const group = (effect, title, open) => (by(effect).length ? more(`${by(effect).length} ${title}`, `<table>${by(effect).map(claimRow).join("")}</table>`, open) : "");
    const nameRow = (d) => `<tr><td>${esc(d.key)}</td><td>${entityLink(d.entity)}</td><td class="small ${d.how === "ambiguous name" ? "warning" : "muted"}">${esc(d.how)}${d.detail ? `: ${esc(d.detail)}` : ""}</td></tr>`;
    out.push(
      stage(
        5,
        "Update",
        "ok",
        `${delta("entities")}, ${delta("claims")}, ${delta("events")}`,
        `<h3>Names (${s.names.length})</h3>
         <div>${count("new entity")} became new entities, ${count("matched by name")} matched an entity already in the world by name, ${count("explicit id")} by explicit id${count("ambiguous name") ? `, <span class="warning">${count("ambiguous name")} unclear</span>` : ""}</div>
         ${s.newEntities.length ? more(`${s.newEntities.length} new entities`, `<div class="small">${s.newEntities.map((e) => `${entityLink(e.id, e.name)} <span class="muted">${esc(e.type)}</span>`).join(" · ")}</div>`) : ""}
         ${s.names.length ? more("How each name was matched", `<table>${[...s.names].sort((a, b) => Number(b.how === "ambiguous name") - Number(a.how === "ambiguous name")).map(nameRow).join("")}</table>`, count("ambiguous name") > 0) : ""}
         <h3>Facts (${s.update.claims.length})</h3>
         ${s.update.claims.length ? "" : '<div class="muted">This source states no facts.</div>'}
         ${group("differs", "differ from what another source states", true)}
         ${group("event", "changes of state made by this source's events", true)}
         ${s.update.ended.length ? more(`${s.update.ended.length} earlier facts ended by this source's events, with nothing in their place`, `<table>${s.update.ended.map((c) => `<tr><td>${entityLink(c.subject, c.subjectName)}</td><td class="mono small">${esc(c.prop)}</td><td>${esc(c.text)}</td><td class="small muted">ended by: ${esc(c.byEvent ?? "")}</td></tr>`).join("")}</table>`, true) : ""}
         ${group("adds", "add a value to what other sources state")}
         ${group("confirms", "repeat what another source already states")}
         ${group("new fact", "new statements about entities already in the world")}
         ${group("new entity", "statements about entities this source introduced")}
         <h3>Events (${s.events.length})</h3>
         ${s.events.length ? more("In timeline order", `<table>${s.events.map((e) => `<tr><td class="small">${esc(e.date)}${e.inferred ? ' <span class="muted">about</span>' : ""}</td><td>${esc(e.title)}${e.effects.length ? `<div class="small muted">→ ${esc(e.effects.join("; "))}</div>` : ""}</td></tr>`).join("")}</table>`) : '<div class="muted">This source tells no events.</div>'}`,
      ),
    );
  } else {
    out.push(stage(5, "Update", live ? "wait" : "none", live ? "waiting" : failed ? "nothing was written: the world stayed as it was" : "this try's file was replaced by a later one, so nothing of it is in the world", ""));
  }
  return `<ol class="pipe">${out.join("")}</ol>`;
}

/** The buttons that pick one try of a source, newest first. */
const triesHtml = (tries, picked, keptId) =>
  tries.length > 1
    ? `<div class="row small">Tries <span class="seg">${[...tries].reverse().map((j) => `<button data-try="${esc(j.id)}" class="${j.id === picked ? "on" : ""}" title="${esc(j.by ?? "")}">${esc(clock(j.at).slice(5))} ${failedTry(j) ? "failed" : j.id === keptId ? "in the world" : "replaced"}</button>`).join("")}</span></div>`
    : "";

views.build = async function build(selected, tryId) {
  const b = await op("steps");
  const pick = typeof selected === "number" ? b.steps.find((s) => s.n === selected) : b.steps.find((s) => s.source === selected || String(s.n) === selected);
  main.innerHTML = h`<div class="cols">
    <div class="panel">
      <h2>Sources <span class="muted small">in the order they were added</span></h2>
      <div class="list steps" id="steps">${b.steps.map(
        (s) => `<div data-step="${s.n}" class="${pick?.n === s.n ? "on" : ""}"><span class="muted">${s.n}.</span> ${esc(s.title)}
          <div class="small muted">+${s.newEntities} entities, ${s.claims} claims, ${s.events} events${s.errors ? ` <span class="error">${s.errors}E</span>` : ""}${s.warnings ? ` <span class="warning">${s.warnings}W</span>` : ""}${s.attempts > 1 ? ` · ${s.attempts} tries${s.failedAttempts ? `, <span class="error">${s.failedAttempts} failed</span>` : ""}` : ""}${s.journalled ? "" : ' <span class="tag" title="Written before the journal existed, or by hand">no record</span>'}</div></div>`,
      )}${b.steps.length ? "" : '<div class="muted">Nothing yet. Add a first source below.</div>'}</div>
      ${b.pending.length ? `<h3>Saved, not in the world yet</h3>${b.pending.map((p) => `<div class="row small" style="margin:4px 0"><span class="mono">${esc(p.id)}</span> <span class="muted">${p.chars} bytes</span> <button data-extract="${esc(p.id)}">Extract</button>${p.failed.length ? `<a class="error" data-failed="${esc(p.failed.at(-1))}">${p.failed.length} failed ${p.failed.length > 1 ? "tries" : "try"}</a>` : ""}</div>`).join("")}` : ""}

      <details${b.steps.length ? "" : " open"}><summary><b>Add a text</b></summary>
        <div class="row" style="margin-top:8px"><input id="t-work" placeholder="work, e.g. mynovel" style="flex:1" /><input id="t-name" placeholder="part, e.g. 001" style="width:90px" /></div>
        <textarea id="t-text" rows="5" placeholder="Paste a chapter, a story, any prose."></textarea>
        <div class="row"><button class="primary" id="t-extract">Save and extract</button><button id="t-save">Save only</button></div>
        <p class="small muted">Extraction is done by the ingest model (Settings) and uses tokens.</p></details>
      <details><summary><b>Add wiki pages</b></summary>
        <div class="row" style="margin-top:8px"><input id="titles" placeholder="Page titles, separated by ;" style="flex:1" /><button id="ingest">Ingest</button></div>
        <div class="row"><button id="reextract">Re-extract saved pages</button></div></details>
      <div id="progress" class="small"></div>
    </div>
    <div id="detail" class="muted">${b.steps.length ? "Pick a source to see how it was read, extracted, checked, settled and merged into the world." : "This world is empty."}</div></div>`;

  const progress = byId("progress");
  const report = (r) =>
    r.pages.map((p) => (p.error ? `<div class="error">${esc(p.title)}: ${esc(p.error)}${p.model ? ` Used: ${spendLine(p.model)}.` : ""}</div>` : `<div><b>${esc(p.title)}</b>: ${p.claims} claims, ${p.events} events${p.resolved?.length ? `, ${p.resolved.length} open question(s) settled` : ""}${p.model ? `, ${p.model.calls} model call(s), ${spendLine(p.model)}` : ""}</div>`)).join("") + r.diagnostics.map(diag).join("");
  // After an ingest: draw the page again on the new step, and keep what was reported.
  const finish = (r) => {
    const html = report(r);
    const done = r.pages.find((p) => p.source);
    if (done) views.build(done.source).then(() => (byId("progress").innerHTML = html));
    else views.build().then(() => (byId("progress").innerHTML = html));
    drawStats();
  };
  // A text ingest is watched live: the same five stages, filled in as the steps come.
  const extract = (targets) => {
    progress.innerHTML = "";
    const live = { target: targets[0], steps: [] };
    const draw = () => {
      const detail = byId("detail");
      detail.className = "";
      detail.innerHTML = `<div class="panel"><h2>Extracting ${esc(live.target)} <span class="muted small">live</span></h2>${pipelineHtml({ j: { kind: "text", steps: live.steps }, s: null, kept: false, live: true })}</div>`;
    };
    draw();
    stream("ingest", { kind: "text", targets: targets.join(";") }, {
      source: (d) => {
        Object.assign(live, { target: d.target, steps: [] });
        draw();
      },
      step: (d) => {
        live.steps.push(d);
        draw();
      },
      done: finish,
      failed: (e) => (progress.innerHTML = showError(e)),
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
      finish(await op("ingest", input));
    })();
  byId("ingest").onclick = () => wiki({ kind: "wiki", targets: byId("titles").value.split(";").map((t) => t.trim()).filter(Boolean) });
  byId("reextract").onclick = () => wiki({ kind: "wiki", offline: true });
  main.onclick = (ev) => {
    const el = ev.target.closest?.("[data-step],[data-extract],[data-failed],[data-jump]");
    if (!el) return;
    if (el.dataset.jump) byId(el.dataset.jump)?.scrollIntoView({ block: "start", behavior: "smooth" });
    else if (el.dataset.extract) extract([el.dataset.extract]);
    else if (el.dataset.failed) tryDetail(el.dataset.failed);
    else {
      for (const d of document.querySelectorAll("#steps [data-step]")) d.classList.toggle("on", d === el);
      stepDetail(Number(el.dataset.step));
    }
  };
  for (const d of document.querySelectorAll("#steps .on")) d.scrollIntoView({ block: "nearest" });
  if (pick) await stepDetail(pick.n, tryId);
  else if (tryId) await tryDetail(tryId);
};

/** One source in the world: its tries, the five stages of the picked one, then the text next to what was extracted. */
async function stepDetail(n, tryId) {
  const detail = byId("detail");
  let s;
  try {
    s = await op("step", { n });
  } catch (e) {
    detail.innerHTML = showError(e);
    return;
  }
  const tries = s.journal.filter((j) => j.op === "ingest");
  // The world's file comes from the last try that was not a failure.
  const keptId = [...tries].reverse().find((j) => !failedTry(j))?.id ?? null;
  const state = { picked: tries.some((j) => j.id === tryId) ? tryId : keptId, exchanges: new Map() };
  detail.className = "";
  detail.innerHTML = h`<div class="panel" style="margin-bottom:16px">
      <h2>Source ${s.n} of ${s.of}: ${esc(s.source?.title ?? s.file)} <span class="mono muted small">${esc(s.file)}</span></h2>
      <div id="tries"></div><div id="trace"></div></div><div id="srcdetail"></div>`;
  const draw = () => {
    const j = tries.find((t) => t.id === state.picked) ?? null;
    setAddress("build", s.source?.id ?? String(n), j && j.id !== keptId ? j.id : undefined);
    byId("tries").innerHTML = triesHtml(tries, state.picked, keptId);
    byId("trace").innerHTML = pipelineHtml({ j, s, kept: !j || j.id === keptId, x: j ? state.exchanges.get(j.id) : undefined });
  };
  const pickTry = (ev) => {
    const el = ev.target.closest?.("[data-try],[data-exchange]");
    if (!el) return;
    if (el.dataset.try) {
      state.picked = el.dataset.try;
      draw();
    } else {
      op("journal", { id: el.dataset.exchange }).then(
        (r) => (state.exchanges.set(r.id, r.exchange), draw()),
        (e) => (byId("trace").innerHTML += showError(e)),
      );
    }
  };
  byId("tries").onclick = pickTry;
  byId("trace").onclick = pickTry;
  draw();
  if (s.source) await sourceDetail(s.source.id, byId("srcdetail"));
}

/** A try whose source has no file in the world (every try of it failed): the stages as far as they got. */
async function tryDetail(id) {
  const detail = byId("detail");
  try {
    const j = await op("journal", { id });
    setAddress("build", j.source, j.id);
    detail.className = "";
    detail.innerHTML = `<div class="panel"><h2>${esc(j.source ?? j.id)} <span class="muted small">${esc(clock(j.at))} · not in the world</span></h2>${pipelineHtml({ j, s: null, kept: false, x: j.exchange })}</div>`;
  } catch (e) {
    detail.innerHTML = showError(e);
  }
}

// ---- Activity: everything that was done to this world, newest first ----

views.activity = async function activity() {
  const all = await op("journal");
  const what = { new: "world created", add: "text saved", ingest: "ingest", remove: "removed", resolve: "open questions settled" };
  const decided = (j) => (j.resolved?.length ? `${j.resolved.length} question${j.resolved.length > 1 ? "s" : ""} decided${j.resolved.some((d) => !d.settled) ? `, <span class="warning">${j.resolved.filter((d) => !d.settled).length} left open</span>` : ""}` : "");
  const total = all.reduce((t, j) => (j.model ? { calls: t.calls + j.model.calls, input: t.input + j.model.input, output: t.output + j.model.output, cached: t.cached + (j.model.cached ?? 0), reasoning: t.reasoning + (j.model.reasoning ?? 0) } : t), { calls: 0, input: 0, output: 0, cached: 0, reasoning: 0 });
  const took = (j) => secs((j.steps ?? []).reduce((t, s) => t + (s.ms ?? 0), 0));
  main.innerHTML = h`<div class="panel"><h2>Activity <span class="muted small">${all.length} journal entries${total.calls ? ` · ${total.calls} model calls, ${spendLine(total)}` : ""}</span></h2>
    <p class="small muted">Every source saved and every try at ingesting one, with the tries that failed. Open one to see its stages. Files made outside kworld appear here only after <span class="mono">kworld record</span>.</p>
    ${
      all.length
        ? `<table><tr><th>When</th><th>What</th><th>Source</th><th>By</th><th>Outcome</th><th>Model use</th><th>Took</th></tr>${[...all]
            .reverse()
            .map(
              (j) => `<tr><td class="small mono">${esc(clock(j.at))}</td><td>${esc(what[j.op] ?? j.op)}${j.kind ? ` <span class="tag">${esc(j.kind)}</span>` : ""}</td>
              <td>${j.source ? (j.op === "ingest" || j.op === "resolve" ? `<a data-open="${esc(j.source)}" data-id="${esc(j.id)}" class="mono small">${esc(j.source)}</a>` : `<span class="mono small">${esc(j.source)}</span>`) : ""}</td>
              <td class="small">${esc(j.by ?? "")}</td>
              <td class="small">${j.op === "resolve" ? decided(j) || `<span class="muted">${esc((j.steps ?? []).at(-1)?.note ?? "")}</span>` : j.op !== "ingest" ? `<span class="muted">${esc(j.note ?? "")}</span>` : failedTry(j) ? `<span class="error">failed</span> <span class="muted">${esc((j.steps ?? []).find((s) => s.step === "failed")?.note ?? "")}</span>` : j.result ? `${j.result.entities} names, ${j.result.claims} claims, ${j.result.events} events${j.result.errors ? `, <span class="error">${j.result.errors} errors</span>` : ""}${j.result.warnings ? `, <span class="warning">${j.result.warnings} warnings</span>` : ""}${decided(j) ? `; ${decided(j)}` : ""}${j.note ? ` <span class="muted">${esc(j.note)}</span>` : ""}` : ""}</td>
              <td class="small muted">${j.model?.calls ? `${j.model.calls} call${j.model.calls > 1 ? "s" : ""}, ${spendLine(j.model)}` : ""}</td><td class="small muted">${took(j)}</td></tr>`,
            )
            .join("")}</table>`
        : '<p class="muted">The journal is empty: nothing was added through kworld yet.</p>'
    }</div>`;
  main.onclick = (ev) => {
    const el = ev.target.closest?.("[data-open]");
    if (el) show("build", el.dataset.open, el.dataset.id);
  };
};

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
const [tab, arg, third] = (here?.hash.slice(1) ?? "").split("/").map(decodeURIComponent);
if (["wiki", "graph", "data"].includes(third)) ui.view = third;
show(tab, arg || undefined, third || undefined);
