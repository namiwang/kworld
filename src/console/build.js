// The Build pages: how the world was made, one source at a time, and the journal of everything done to it.
//
// Every source goes through the same five stages, and the page shows them in that order:
//   1 Source   the text or page that was read
//   2 Extract  a model (or code, or a person) turns it into a claims file; errors may go back for a repair
//   3 Check    the checker's verdict on that file
//   4 Resolve  the judge model settles what the file leaves open: a new name close to a known one, a property
//              with several stated values. The answer is applied to the files at once.
//   5 Update   what the file changed in the world: names matched or created, facts added, confirmed or changed
// A source can be tried several times. Each try is one journal entry; the last one that worked is the one in the world.
// The stages sit side by side as tabs with a few words each; one of them is open below.

const secs = (ms) => (ms ? `${(ms / 1000).toFixed(1)}s` : "");
const clock = (at) => String(at ?? "").replace("T", " ").slice(0, 16);
const failedTry = (j) => j.note === "failed" || (j.steps ?? []).some((s) => s.step === "failed");
const more = (summary, body, open) => `<details${open ? " open" : ""}><summary>${summary}</summary>${body}</details>`;

/** One stage of the pipeline. `state` is ok, bad, warn, wait or none (nothing known); `short` is the few words on its tab. */
const stage = (n, name, state, short, head, body) => ({ n, name, state, short, head, body });
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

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
  const at = prompt.search(/## What (the validator found in it|is wrong with it)/);
  return at < 0 ? null : prompt.slice(at).replace(/^## .*\n/, "").replace(/\n+Reply with the complete corrected [\s\S]*$/, "").trim();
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
 *   t     the result of the `source` operation: the text and what was extracted from it
 *   open  the stage to show; when absent, the first stage that needs a look, or the last one
 */
function pipelineHtml({ j, s, kept, x, live, t, open: wanted }) {
  const steps = j?.steps ?? [];
  const { calls, other } = callsOf(steps);
  const note = (name) => other.find((o) => o.step === name)?.note;
  const failed = j ? failedTry(j) : false;
  // Every call was answered, but the best reply still had errors: the file was not let into the world.
  const rejected = note("reject");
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
      src ? esc(src.kind ?? "source") : read ? "read" : live ? "waiting" : "no record",
      esc(read ?? (src ? `${src.kind ?? "source"} ${src.id}` : "waiting")),
      src
        ? `<div class="small muted">${esc(src.kind ?? "")}${src.title ? ` · ${esc(src.title)}` : ""}${src.text ? ` · <span class="mono">${esc(src.text)}</span>` : ""}${src.url ? ` · <a href="${esc(src.url)}" target="_blank" rel="noopener">${esc(src.url)}</a>` : ""}${src.license ? ` · ${esc(src.license)}` : ""}${added ? ` · saved ${esc(clock(added.at))} by ${esc(added.by ?? "?")}` : ""}</div>${t?.text ? `<div class="text plain">${esc(t.text)}</div>` : kept ? '<div class="small muted">The text of this source is not on disk.</div>' : ""}`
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
      ${c.check ? `<div class="small"><span class="${c.check.ok ? "ok" : "error"}">${c.check.ok ? "✓" : "✗"}</span> checked: ${esc(c.check.note)}${calls[i + 1] ? (c.check.ok ? " → its warnings were sent back" : " → sent back for a repair") : ""}</div>` : ""}
      ${told(c, i)}</div>`,
  );
  const who = j?.kind === "wiki" ? `by code, from the page's infobox and links${calls.length ? "; a model said what the fields it had not met mean" : ""}` : j?.kind === "manual" ? `outside kworld, by ${esc(j.by ?? "someone")}` : j?.by ? `by ${esc(j.by)}` : "";
  // A wiki page is extracted by code: the model calls of its entry are those that taught the world its infobox, and the judge's, shown under Resolve.
  const usage = j?.model?.calls && (j.kind !== "wiki" || calls.length) ? [`${j.model.calls} model call${j.model.calls > 1 ? "s" : ""}`, spendLine(j.model), secs(calls.reduce((t, c) => t + (c.ms ?? 0), 0))].filter(Boolean).join(", ") : "";
  const extracted = steps.find((st) => st.step === "extract" || st.step === "code");
  out.push(
    stage(
      2,
      "Extract",
      !j ? "none" : failed && !rejected ? "bad" : calls.length || extracted ? "ok" : live ? "wait" : "none",
      !j ? "no record" : failed && !rejected ? "failed" : j.kind === "wiki" ? (calls.length ? `by code, ${plural(calls.length, "model call")}` : "by code") : j.model?.calls ? plural(j.model.calls, "model call") : j.kind === "manual" ? "outside kworld" : calls.length ? plural(calls.length, "call") : live ? "working…" : "done",
      j ? [who, usage].filter(Boolean).join(" · ") || (live ? "waiting for the model…" : "") : `no record${src?.wasAttributedTo ? `; the file says it was made by ${esc(src.wasAttributedTo)}` : ""}`,
      (j
        ? `${note("code") ? `<div class="small muted">Read by code: ${esc(note("code"))}.</div>` : ""}${note("prepare") ? `<div class="small muted">Given to the model: the extraction instructions, this world's vocabulary, and ${esc(note("prepare"))}.</div>` : ""}
          ${callRows.join("")}${live && !failed && (!calls.length || (calls.at(-1).check && !calls.at(-1).check.ok)) ? '<div class="call muted">Waiting for the model… a chapter can take minutes.</div>' : ""}
          ${j.raw && !x ? `<div class="row" style="margin:6px 0 0"><button data-exchange="${esc(j.id)}">Show what was sent and answered</button><span class="small muted">kept in ${esc(j.raw)}</span></div>` : ""}
          ${x?.system ? more(`The instructions every call starts with <span class="muted">${x.system.length.toLocaleString("en-US")} characters</span>`, `<pre>${esc(x.system)}</pre>`) : ""}
          ${x === null ? '<div class="small muted">The full exchange of this try is not on this computer (journal/raw/ is not committed with the world).</div>' : ""}`
        : '<div class="small muted">This file was made outside kworld, so the journal has no entry for it. <span class="mono">kworld record</span> adds one.</div>') + (kept && t ? `<h3>What was extracted</h3>${sourcePairHtml(t)}` : ""),
    ),
  );

  // 3 Check
  const lastCheck = [...steps].reverse().find((st) => st.step === "check");
  if (kept && s) {
    const own = s.diagnostics.own;
    const errors = own.filter((d) => d.severity === "error").length;
    const elsewhere = s.diagnostics.added.filter((d) => d.file !== s.file);
    const notes = (t?.diagnostics ?? []).filter((d) => d.severity === "info");
    out.push(
      stage(
        3,
        "Check",
        errors ? "bad" : own.length ? "warn" : "ok",
        own.length ? `${plural(errors, "error")}, ${plural(own.length - errors, "warning")}` : "clean",
        `${errors ? `<span class="error">${errors} errors</span>` : "no errors"}, ${own.length - errors} warnings in this file${elsewhere.length ? `; ${elsewhere.length} new finding(s) elsewhere in the world` : ""}${s.diagnostics.gone.length ? `; ${s.diagnostics.gone.length} resolved` : ""}`,
        `${own.map(diag).join("")}
         ${elsewhere.length ? `<div class="small muted" style="margin-top:6px">New elsewhere, because of this step:</div>${elsewhere.map(diag).join("")}` : ""}
         ${s.diagnostics.gone.length ? `<div class="small muted" style="margin-top:6px">Resolved by this step:</div>${s.diagnostics.gone.map(diag).join("")}` : ""}
         ${notes.length ? more(`${plural(notes.length, "note")} <span class="muted">nothing to fix: mostly links to things that are not in the world yet</span>`, notes.map(diag).join("")) : ""}`,
      ),
    );
  } else {
    out.push(stage(3, "Check", lastCheck ? (lastCheck.ok ? "ok" : "bad") : live ? "wait" : "none", lastCheck ? (lastCheck.ok ? "passed" : "errors") : failed ? "not reached" : live ? "waiting" : "no record", lastCheck ? esc(rejected ?? lastCheck.note) : failed ? "not reached" : live ? "waiting" : "no record", ""));
  }

  // 4 Resolve
  const settleSteps = steps.filter((st) => st.step === "resolve" || st.step === "settle");
  // For the try that is in the world: its own decisions and those of a later `kworld resolve`. For another try: what it decided then.
  const own = kept && s ? s.resolve.own : (j?.resolved ?? []);
  const later = kept && s ? s.resolve.later : [];
  const open = own.filter((d) => !d.settled).length;
  const removed = own.flatMap((d) => d.values ?? []).filter((v) => v.verdict === "wrong").length;
  const asked = (x?.exchanges ?? []).filter((c) => c.step === "resolve");
  const laterNote = later.length ? `${plural(later.length, "decision")} about its statements when later sources were added` : "";
  out.push(
    stage(
      4,
      "Resolve",
      own.length ? (open ? "warn" : "ok") : settleSteps.length ? (settleSteps.every((st) => st.ok) ? "ok" : "warn") : live ? "wait" : later.length ? "ok" : "none",
      own.length ? `${own.length - open} settled${open ? `, ${open} open` : ""}` : settleSteps.length ? (settleSteps.every((st) => st.ok) ? "nothing to settle" : "not finished") : later.length ? `${later.length} later` : failed ? "not reached" : live ? "waiting" : "not run",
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
    const signed = (n) => `${n >= 0 ? "+" : ""}${n}`;
    const delta = (name) => `${signed(s.after[name] - s.before[name])} ${name} <span class="muted">(${s.before[name]} → ${s.after[name]})</span>`;
    const by = (effect) => s.update.claims.filter((c) => c.effect === effect);
    const claimRow = (c) => `<tr><td>${entityLink(c.subject, c.subjectName)}</td><td class="mono small">${esc(c.prop)}</td>
      <td>${c.effect === "event" && c.was ? `<span class="muted">${esc(c.was.join(", "))} →</span> ` : ""}${valueCell(c)}${c.was && c.effect !== "event" ? ` <span class="small muted">${c.effect === "adds" ? "besides" : "others say"}: ${esc(c.was.join(", "))}</span>` : ""}</td>
      <td class="small muted">${c.byEvent ? `by event: ${esc(c.byEvent)}` : esc(c.quote ?? "")}</td></tr>`;
    const group = (effect, title, open) => (by(effect).length ? more(`${by(effect).length} ${title}`, `<table>${by(effect).map(claimRow).join("")}</table>`, open) : "");
    const nameRow = (d) => `<tr><td>${esc(d.key)}</td><td>${entityLink(d.entity)}</td><td class="small ${d.how === "ambiguous name" ? "warning" : "muted"}">${esc(d.how)}${d.detail ? `: ${esc(d.detail)}` : ""}</td></tr>`;
    // What the world learned about itself: words, calendars, and how it works.
    const t = s.taught;
    const words = [...t.types.map((x) => ({ ...x, what: `type${x.is ? `, a kind of ${x.is}` : ""}` })), ...t.props.map((x) => ({ ...x, what: `property, ${x.value}${x.many ? ", many" : ""}` })), ...t.eventTypes.map((x) => ({ ...x, what: "event type" }))];
    const moves = [...t.actions.map((x) => ({ ...x, what: `action${x.isNew ? "" : ", reworded"}` })), ...t.processes.map((x) => ({ ...x, what: `happens every ${x.every} days${x.isNew ? "" : ", reworded"}` }))];
    const learned = words.length + t.calendars.length + t.ways.length + moves.length + t.wiki.length;
    const rules = learned
      ? `<h3>Rules (${learned}) <span class="small muted">what this source taught the world about itself</span></h3>
         ${words.length ? `<table>${words.map((x) => `<tr><td class="mono">${esc(x.id)}</td><td class="small muted">${esc(x.what)}</td><td class="small">${esc(x.summary ?? "")}</td></tr>`).join("")}</table>` : ""}
         ${t.calendars.map((c) => `<div class="small">Calendar <span class="mono">${esc(c.id)}</span> <span class="muted">${esc(c.kind)}${c.isNew ? "" : ", already known"}</span>${c.eras.length ? `: eras ${esc(c.eras.join(", "))}` : ""}</div>`).join("")}
         ${t.ways.length ? `<ul class="plain">${t.ways.map((w) => `<li>${esc(w.text)}${w.was ? `<div class="small muted">before: ${esc(w.was)}</div>` : ""}</li>`).join("")}</ul>` : ""}
         ${moves.length ? `<table>${moves.map((x) => `<tr><td class="mono">${esc(x.id)}</td><td class="small muted">${esc(x.what)}</td><td class="small">${esc(x.summary)}<div class="muted">${esc(x.how ?? "")}</div></td></tr>`).join("")}</table>` : ""}
         ${t.wiki.length ? more(`How to read ${t.wiki.length} infobox kinds and fields of the wiki`, `<table>${t.wiki.map((x) => `<tr><td class="mono">${esc(x.id)}</td><td class="small">${esc(x.text)}</td></tr>`).join("")}</table>`) : ""}`
      : "";
    out.push(
      stage(
        5,
        "Update",
        "ok",
        `${signed(s.after.entities - s.before.entities)} entities, ${signed(s.after.claims - s.before.claims)} claims${learned ? `, ${learned} rules` : ""}`,
        `${delta("entities")}, ${delta("claims")}, ${delta("events")}`,
        `${rules}<h3>Names (${s.names.length})</h3>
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
         ${s.events.length ? more("In timeline order", `<table>${s.events.map((e) => `<tr><td class="small">${esc(e.date)}${e.inferred ? ' <span class="muted">about</span>' : ""}</td><td>${esc(e.title)}${e.changes.length ? `<div class="small muted">→ ${esc(e.changes.map(changeText).join("; "))}</div>` : ""}</td></tr>`).join("")}</table>`) : '<div class="muted">This source tells no events.</div>'}`,
      ),
    );
  } else {
    out.push(stage(5, "Update", live ? "wait" : "none", live ? "waiting" : failed ? "nothing written" : "replaced", live ? "waiting" : failed ? "nothing was written: the world stayed as it was" : "this try's file was replaced by a later one, so nothing of it is in the world", ""));
  }
  // Which stage is open: the one asked for; else, while a try is going, the stage it is at; else the first
  // stage with a problem; else what the step changed in the world.
  const auto = live ? out.find((st) => st.state === "wait") : out.find((st) => st.state === "bad" || st.state === "warn");
  const shown = wanted ?? (auto ?? (kept ? out[4] : out[1])).n;
  return `<div class="stages"><div class="stage-tabs">${out
    .map((st) => `<button class="stage-tab is-${st.state}${st.n === shown ? " on" : ""}" data-stage="${st.n}"><span class="stage-n">${st.n}</span><span class="stage-name"><b>${st.name}</b><span class="stage-short">${st.short}</span></span></button>`)
    .join("")}</div>${out.map((st) => `<section class="stage-pane${st.n === shown ? " on" : ""}" data-pane="${st.n}"><div class="stage-sum">${st.head}</div>${st.body ? `<div class="stage-body">${st.body}</div>` : ""}</section>`).join("")}</div>`;
}

/** A source's text with every quote marked, next to what was extracted from it. Each side scrolls on its own. */
function sourcePairHtml(s) {
  // Mark every quote that occurs in the text, longest first so short ones do not split long ones.
  const quotes = [...new Set([...s.events, ...s.claims].map((x) => x.quote).filter(Boolean))].sort((a, b) => b.length - a.length);
  let text = esc(s.text ?? "");
  quotes.forEach((q, i) => {
    text = text.replace(esc(q), `\u0000${i}\u0001`);
  });
  quotes.forEach((q, i) => {
    text = text.replace(`\u0000${i}\u0001`, `<mark id="q${i}">${esc(q)}</mark>`);
  });
  const jump = (q) => (q && quotes.includes(q) ? ` <a class="small" data-quote="${quotes.indexOf(q)}">quote</a>` : "");
  return h`<div class="pair">
      <div class="pane"><h3>Source text <span class="small">quoted words are marked</span></h3><div class="text" id="stext">${text || '<span class="muted">This source has no text on disk.</span>'}</div></div>
      <div class="pane"><h3>Extracted <span class="small">${s.decisions.length} names, ${s.events.length} events, ${s.claims.length} claims</span></h3>
        <details open><summary>Names (${s.decisions.length})</summary>
        <table>${s.decisions.map((d) => `<tr><td>${esc(d.key)}</td><td>${entityLink(d.entity)}</td><td class="small ${d.how === "ambiguous name" ? "warning" : "muted"}">${esc(d.how)}${d.detail ? `: ${esc(d.detail)}` : ""}</td></tr>`)}</table></details>
        <details open><summary>Events (${s.events.length})</summary>
        <table>${s.events.map((e) => `<tr><td class="small">${esc(e.date)}${e.inferred ? ' <span class="muted">about</span>' : ""}</td><td>${esc(e.title)}${jump(e.quote)}<div class="small muted">${esc(e.changes.map(changeText).join("; "))}</div></td></tr>`)}</table></details>
        <details open><summary>Claims (${s.claims.length})</summary>
        <table>${s.claims.map((c) => `<tr><td>${entityLink(c.subject)}</td><td class="mono small">${esc(c.prop)}</td><td>${valueCell(c)}${c.rank !== "normal" ? `<span class="tag">${esc(c.rank)}</span>` : ""}${c.startedBy ? "" : jump(c.quote)}</td></tr>`)}</table></details>
        ${s.dangling.length ? `<details><summary>Links to things not in the world (${s.dangling.length})</summary><div class="small">${[...new Set(s.dangling.map((d) => d.target))].map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div></details>` : ""}
      </div></div>`;
}

/** The buttons that pick one try of a source, newest first. */
const triesHtml = (tries, picked, keptId) =>
  tries.length > 1
    ? `<div class="row small">Tries <span class="seg">${[...tries].reverse().map((j) => `<button data-try="${esc(j.id)}" class="${j.id === picked ? "on" : ""}" title="${esc(j.by ?? "")}">${esc(clock(j.at).slice(5))} ${failedTry(j) ? "failed" : j.id === keptId ? "in the world" : "replaced"}</button>`).join("")}</span></div>`
    : "";

views.build = async function build(selected, tryId) {
  const b = await op("steps");
  // With nothing asked for, the last step is opened: the newest state of the build.
  const pick = selected === undefined && !tryId ? b.steps.at(-1) : typeof selected === "number" ? b.steps.find((s) => s.n === selected) : b.steps.find((s) => s.source === selected || String(s.n) === selected);
  const bad = b.steps.filter((s) => s.errors || s.warnings).length;
  main.innerHTML = h`${b.loose.length ? `<div class="panel" style="margin-bottom:12px"><b class="warning">${plural(b.loose.length, "finding")} that belong to no step</b> <span class="muted small">about the world as a whole or world.yaml, not about what one source says</span>${b.loose.map(diag).join("")}</div>` : ""}
    <div class="cols build">
    <div class="panel side">
      <div class="row between"><h2>Steps <span class="muted small">${b.steps.length}</span></h2><button class="primary" id="add-open">Add a source</button></div>
      <div class="small muted" style="margin-bottom:6px">One step per source, in the order they were added.${bad ? ` <label><input type="checkbox" id="only-bad" /> Only the ${bad} with errors or warnings</label>` : ""}</div>
      <div class="list steps" id="steps"></div>
      ${b.pending.length ? `<h3>Saved, not in the world yet</h3>${b.pending.map((p) => `<div class="row small" style="margin:4px 0"><span class="mono">${esc(p.id)}</span> <span class="muted">${p.chars} bytes</span> <button data-extract="${esc(p.id)}">Extract</button>${p.failed.length ? `<a class="error" data-failed="${esc(p.failed.at(-1))}">${p.failed.length} failed ${p.failed.length > 1 ? "tries" : "try"}</a>` : ""}</div>`).join("")}` : ""}
      <div id="progress" class="small"></div>
    </div>
    <div id="detail"></div></div>`;

  const list = { onlyBad: false, picked: pick?.n ?? null };
  const drawList = () => {
    const shown = b.steps.filter((s) => !list.onlyBad || s.errors || s.warnings);
    byId("steps").innerHTML =
      shown
        .map(
          (s) => `<div data-step="${s.n}" class="${list.picked === s.n ? "on" : ""}"><span class="muted">${s.n}.</span> ${esc(s.title)}
          <div class="small muted">+${s.newEntities} entities, ${s.claims} claims, ${s.events} events${s.taught ? `, ${s.taught} rules` : ""}${s.errors ? ` <span class="error">${plural(s.errors, "error")}</span>` : ""}${s.warnings ? ` <span class="warning">${plural(s.warnings, "warning")}</span>` : ""}${s.attempts > 1 ? ` · ${s.attempts} tries${s.failedAttempts ? `, <span class="error">${s.failedAttempts} failed</span>` : ""}` : ""}${s.journalled ? "" : ' <span class="tag" title="Made outside kworld: the journal has no entry for it">no record</span>'}</div></div>`,
        )
        .join("") || '<div class="muted">Nothing yet. Add a first source.</div>';
  };
  drawList();

  const progress = byId("progress");
  const report = (r) =>
    r.pages.map((p) => (p.error ? `<div class="error">${esc(p.title)}: ${esc(p.error)}${setupLink(p)}${p.model ? ` Used: ${spendLine(p.model)}.` : ""}</div>` : `<div><b>${esc(p.title)}</b>: ${p.claims} claims, ${p.events} events${p.resolved?.length ? `, ${p.resolved.length} open question(s) settled` : ""}${p.model ? `, ${p.model.calls} model call(s), ${spendLine(p.model)}` : ""}</div>`)).join("") + r.diagnostics.map(diag).join("");
  // After an ingest: draw the page again on the new step, and keep what was reported.
  const finish = (r) => {
    const html = report(r);
    const done = r.pages.find((p) => p.source);
    views.build(done?.source).then(() => (byId("progress").innerHTML = html));
    drawStats();
  };
  // An ingest is watched live: the same five stages, filled in as the steps come. `kind` is text or wiki.
  const ingestLive = (kind, targets, more = {}) => {
    progress.innerHTML = "";
    const live = { target: targets[0], steps: [] };
    const draw = () => {
      const detail = byId("detail");
      detail.className = "";
      detail.innerHTML = `<div class="panel"><div class="small muted">Being added now</div><h2>${esc(live.target)}</h2>${pipelineHtml({ j: { kind, steps: live.steps, ...(kind === "wiki" ? { by: "code" } : {}) }, s: null, kept: false, live: true })}</div>`;
    };
    draw();
    stream("ingest", { kind, targets: targets.join(";"), ...more }, {
      step: (d) => {
        // The steps of the next source start a new picture.
        if (d.target !== live.target) Object.assign(live, { target: d.target, steps: [] });
        live.steps.push(d);
        draw();
      },
      done: finish,
      failed: (e) => (progress.innerHTML = showError(e)),
    });
  };
  const extract = (targets) => ingestLive("text", targets);
  /** Adds a source of another world to this one: the text, or the wiki page as that world saved it, is read here like any other. */
  const take = async (from, id, kind, title) => {
    progress.innerHTML = "";
    try {
      if (kind === "wiki") return ingestLive("wiki", [title], { from });
      const [work, name] = id.split("/");
      await op("addsource", { work, name, text: (await backend.op("source", from, { id })).text });
      ingestLive("text", [id]);
    } catch (e) {
      progress.innerHTML = showError(e);
    }
  };
  const guard = (f) => async () => {
    try {
      await f();
    } catch (e) {
      progress.innerHTML = showError(e);
    }
  };

  // The form that adds a source. It takes the place of a step's detail.
  const addForm = async () => {
    const detail = byId("detail");
    list.picked = null;
    drawList();
    setAddress("build");
    detail.className = "";
    detail.innerHTML = h`<div class="panel"><div class="small muted">It becomes step ${b.steps.length + 1}</div><h2>Add a source</h2>
      <p class="small muted">A source is saved, extracted into a claims file, checked, its open questions are settled, and the world is updated. Each of these is shown as it happens.</p>
      <div class="card" id="take" hidden><b>Take a source from another world</b>
        <div class="small muted">The chapters and wiki pages another world was built from, ready to add here. Pick one and watch what it does to this world. Sources of different worlds can be mixed: this world learns from each one what it needs to hold it. A text is read by the ingest model; a wiki page is read by code, with what the other world learned about its infobox.</div>
        <div class="fields"><label>World <select id="take-from"></select></label></div>
        <div id="take-list" class="chips"></div></div>
      <div class="split">
        <div class="card"><b>Add a text</b>
          <div class="small muted">A chapter, a story, any prose. The ingest model reads it and the judge model settles what it leaves open (Settings, Models); both use tokens.</div>
          <div class="fields"><label class="grow">Work<input id="t-work" placeholder="e.g. mynovel" /></label><label>Part<input id="t-name" placeholder="e.g. 001" style="width:90px" /></label></div>
          <textarea id="t-text" rows="12" placeholder="Paste the text here."></textarea>
          <div class="row"><button class="primary" id="t-extract">Save and extract</button><button id="t-save">Save only</button></div></div>
        <div class="card"><b>Add wiki pages</b>
          <div class="small muted">Pages of the wiki named in this world's settings are read by code, from their infobox and links. A model is asked what a kind of infobox or a field means the first time one shows up, and when a page leaves a question open.</div>
          <div class="fields"><label class="grow">Page titles, separated by ;<input id="titles" placeholder="e.g. Diamond City; Nick Valentine" /></label></div>
          <div class="row"><button class="primary" id="ingest">Fetch and ingest</button><button id="reextract" title="Reads the pages already saved under sources/ again, without fetching">Re-extract saved pages</button></div>
          <div id="wanted"></div></div>
      </div></div>`;
    const save = async () => (await op("addsource", { work: byId("t-work").value, name: byId("t-name").value, text: byId("t-text").value })).id;
    byId("t-extract").onclick = guard(async () => extract([await save()]));
    byId("t-save").onclick = guard(async () => (await save(), views.build()));
    const wiki = (input) =>
      guard(async () => {
        progress.innerHTML = "Working…";
        finish(await op("ingest", input));
      })();
    byId("ingest").onclick = guard(async () => ingestLive("wiki", byId("titles").value.split(";").map((x) => x.trim()).filter(Boolean)));
    byId("reextract").onclick = () => wiki({ kind: "wiki", offline: true });
    // The sources of the other worlds. One already in this world is shown struck through.
    const offer = async () => {
      const from = byId("take-from").value;
      byId("take-list").innerHTML = '<span class="muted small">Loading…</span>';
      try {
        const have = new Set(b.steps.map((s) => s.source));
        const theirs = (await backend.op("steps", from, {})).steps.filter((s) => s.source && s.kind !== "authored");
        byId("take-list").innerHTML = theirs.map((s) => (have.has(s.source) ? `<span class="tag gone" title="Already in this world">${esc(s.title)}</span>` : `<a class="tag" data-take="${esc(s.source)}" data-kind="${s.kind === "wiki" ? "wiki" : "text"}" data-title="${esc(s.title)}">${esc(s.title)}</a>`)).join("") || '<span class="muted small">That world has no sources.</span>';
      } catch (e) {
        byId("take-list").innerHTML = showError(e);
      }
    };
    backend.worlds().then((w) => {
      const others = w.worlds.filter((x) => x.dir !== (WORLD ?? w.default));
      if (!others.length || !byId("take")) return;
      byId("take").hidden = false;
      byId("take-from").innerHTML = others.map((x) => `<option value="${esc(x.dir)}">${esc(x.name)}</option>`).join("");
      byId("take-from").onchange = offer;
      offer();
    });
    try {
      const wanted = (await op("review")).notIngested;
      if (wanted.length) byId("wanted").innerHTML = `<div class="small muted" style="margin-top:8px">Linked from this world but not in it yet. Click one to put it on the list:</div><div class="chips">${wanted.slice(0, 40).map((w) => `<a class="tag" data-want="${esc(w.target)}">${w.links}× ${esc(w.target)}</a>`).join("")}</div>`;
    } catch {
      /* the list of wanted pages is a convenience; the form works without it */
    }
  };
  byId("add-open").onclick = addForm;
  if (byId("only-bad")) {
    byId("only-bad").onchange = (ev) => {
      list.onlyBad = ev.target.checked;
      drawList();
    };
  }

  main.onclick = (ev) => {
    const el = ev.target.closest("[data-step],[data-extract],[data-failed],[data-stage],[data-want],[data-take]");
    if (!el) return;
    if (el.dataset.stage) {
      // The picked stage stays open while moving from step to step.
      ui.stage = Number(el.dataset.stage);
      for (const x of document.querySelectorAll("#detail [data-stage]")) x.classList.toggle("on", x === el);
      for (const x of document.querySelectorAll("#detail [data-pane]")) x.classList.toggle("on", x.dataset.pane === el.dataset.stage);
    } else if (el.dataset.want) {
      const box = byId("titles");
      box.value = [...box.value.split(";").map((x) => x.trim()).filter(Boolean), el.dataset.want].join("; ");
    } else if (el.dataset.take) take(byId("take-from").value, el.dataset.take, el.dataset.kind, el.dataset.title);
    else if (el.dataset.extract) extract([el.dataset.extract]);
    else if (el.dataset.failed) tryDetail(el.dataset.failed);
    else {
      list.picked = Number(el.dataset.step);
      drawList();
      stepDetail(list.picked);
    }
  };
  for (const d of document.querySelectorAll("#steps .on")) d.scrollIntoView({ block: "nearest" });
  if (pick) await stepDetail(pick.n, tryId);
  else if (tryId) await tryDetail(tryId);
  else await addForm();
};

/** One step: its tries, and the five stages of the picked try, one of them open. */
async function stepDetail(n, tryId) {
  const detail = byId("detail");
  let s;
  let t = null;
  try {
    s = await op("step", { n });
    if (s.source) t = await op("source", { id: s.source.id });
  } catch (e) {
    detail.innerHTML = showError(e);
    return;
  }
  const tries = s.journal.filter((j) => j.op === "ingest");
  // The world's file comes from the last try that was not a failure.
  const keptId = [...tries].reverse().find((j) => !failedTry(j))?.id ?? null;
  const state = { picked: tries.some((j) => j.id === tryId) ? tryId : keptId, exchanges: new Map() };
  detail.className = "";
  detail.innerHTML = h`<div class="panel">
      <div class="row between"><div><div class="small muted">Step ${s.n} of ${s.of} · <span class="mono">${esc(s.file)}</span></div>
        <h2>${esc(s.source?.title ?? s.file)}</h2></div>
        <span class="seg"><button data-step="${s.n - 1}" ${s.n > 1 ? "" : "disabled"}>← Previous</button><button data-step="${s.n + 1}" ${s.n < s.of ? "" : "disabled"}>Next →</button></span></div>
      <div id="tries"></div><div id="trace"></div></div>`;
  const draw = () => {
    const j = tries.find((x) => x.id === state.picked) ?? null;
    const kept = !j || j.id === keptId;
    setAddress("build", s.source?.id ?? String(n), j && j.id !== keptId ? j.id : undefined);
    byId("tries").innerHTML = triesHtml(tries, state.picked, keptId);
    byId("trace").innerHTML = pipelineHtml({ j, s, t, kept, x: j ? state.exchanges.get(j.id) : undefined, open: ui.stage ?? undefined });
  };
  const pickTry = (ev) => {
    const el = ev.target.closest("[data-try],[data-exchange]");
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
}

/** A try whose source has no file in the world (every try of it failed): the stages as far as they got. */
async function tryDetail(id) {
  const detail = byId("detail");
  try {
    const j = await op("journal", { id });
    setAddress("build", j.source, j.id);
    detail.className = "";
    detail.innerHTML = `<div class="panel"><div class="small muted">${esc(clock(j.at))} · not in the world</div><h2>${esc(j.source ?? j.id)}</h2>${pipelineHtml({ j, s: null, kept: false, x: j.exchange })}</div>`;
  } catch (e) {
    detail.innerHTML = showError(e);
  }
}

// ---- Activity: everything that was done to this world, newest first ----

views.activity = async function activity() {
  const all = await op("journal");
  const what = { new: "world created", add: "text saved", ingest: "ingest", resolve: "open questions settled" };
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
              <td class="small">${j.op === "resolve" ? decided(j) || `<span class="muted">${esc((j.steps ?? []).at(-1)?.note ?? "")}</span>` : j.op !== "ingest" ? `<span class="muted">${esc(j.note ?? "")}</span>` : failedTry(j) ? `<span class="error">failed</span> <span class="muted">${esc((j.steps ?? []).find((s) => s.step === "failed" || s.step === "reject")?.note ?? "")}</span>` : j.result ? `${j.result.entities} names, ${j.result.claims} claims, ${j.result.events} events${j.result.errors ? `, <span class="error">${j.result.errors} errors</span>` : ""}${j.result.warnings ? `, <span class="warning">${j.result.warnings} warnings</span>` : ""}${decided(j) ? `; ${decided(j)}` : ""}${j.note ? ` <span class="muted">${esc(j.note)}</span>` : ""}` : ""}</td>
              <td class="small muted">${j.model?.calls ? `${j.model.calls} call${j.model.calls > 1 ? "s" : ""}, ${spendLine(j.model)}` : ""}</td><td class="small muted">${took(j)}</td></tr>`,
            )
            .join("")}</table>`
        : '<p class="muted">The journal is empty: nothing was added through kworld yet.</p>'
    }</div>`;
  main.onclick = (ev) => {
    const el = ev.target.closest("[data-open]");
    if (el) show("build", el.dataset.open, el.dataset.id);
  };
};
