// The kworld console: a plain page that drives the same operations as the CLI.
// No build step and no framework; every view is a function that fills <main>.

const main = document.getElementById("main");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const h = (strings, ...values) => strings.reduce((out, s, i) => out + s + (i < values.length ? (Array.isArray(values[i]) ? values[i].join("") : (values[i] ?? "")) : ""), "");
// "2 errors, 0 warnings, 5 notes": a count is coloured only when there is something to look at.
const tally = (c) => `<span class="${c.error ? "error" : "ok"}">${c.error} errors</span>, <span class="${c.warning ? "warning" : "muted"}">${c.warning} warnings</span>, ${c.info} notes`;

// The page is served with a token; every API call sends it back. The world is picked in the page address (?world=name).
const here = typeof location === "undefined" ? null : location;
const TOKEN = document.querySelector?.('meta[name="kworld-token"]')?.content ?? "";
const WORLD = here ? new URLSearchParams(here.search).get("world") : null;
const apiUrl = (path, params = {}) => {
  const q = new URLSearchParams(params);
  if (WORLD) q.set("world", WORLD);
  return `${path}${[...q].length ? `?${q}` : ""}`;
};

async function api(path, body) {
  const res = await fetch(apiUrl(path), { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-kworld-token": TOKEN }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const out = await res.json();
  if (out.error) throw Object.assign(new Error(out.error.message), out.error);
  return out.result;
}
const op = (name, input = {}) => api(`/api/op/${name}`, input);

/** Runs an operation that reports progress as it goes. `on` maps event names to handlers; returns the event source. */
function stream(name, params, on) {
  const source = new EventSource(apiUrl(`/api/stream/${name}`, { ...params, token: TOKEN }));
  for (const [event, handler] of Object.entries(on)) source.addEventListener(event, (ev) => handler(JSON.parse(ev.data)));
  const end = () => source.close();
  source.addEventListener("done", end);
  source.addEventListener("failed", end);
  source.onerror = end;
  return source;
}

const showError = (e) => h`<div class="panel error"><b>${esc(e.code ?? "error")}</b>: ${esc(e.message)}${e.hint ? `<div class="muted">${esc(e.hint)}</div>` : ""}</div>`;
const diag = (d) => h`<div class="diag"><span class="${d.severity}">${d.severity}</span> <span class="mono">${esc(d.code)}</span>
  ${d.file ? `<span class="mono muted">${esc(d.file)}${d.line ? `:${d.line}` : ""}</span>` : ""}
  <div>${esc(d.message)}</div>
  ${d.evidence?.length ? `<div class="small muted">evidence: ${esc(d.evidence.join(", "))}</div>` : ""}
  ${d.fix ? `<div class="small muted">fix: ${esc(d.fix)}</div>` : ""}</div>`;
const entityLink = (id, label) => `<a data-entity="${esc(id)}">${esc(label ?? id)}</a>`;
const sourceLink = (id) => `<a data-source="${esc(id)}" class="mono small">${esc(id)}</a>`;
const valueCell = (c) => (c.value && typeof c.value === "object" ? entityLink(c.value.ref, c.text) : esc(c.text));

const views = {
  // The first page: the world drawn as a graph, with its entities to pick from and a time bar that moves
  // the whole page to any moment of the timeline.
  async world(selected) {
    const [list, o, events] = await Promise.all([op("list"), op("overview"), op("events")]);
    const types = Object.entries(o.entitiesByType).sort((a, b) => b[1] - a[1]);
    ui.events = events;
    if (ui.at !== null && ui.at >= events.length) ui.at = null;
    ui.entity = null;
    ui.marks = new Set();
    main.innerHTML = h`<div class="about">${o.summary ? esc(o.summary) : '<span class="muted">This world has no summary.</span>'}</div>
      <div class="panel timebar" id="timebar"></div>
      <div class="cols">
      <div class="panel side"><h2>Entities <span class="muted small">${list.length}</span></h2>
        <div class="row"><input id="q" placeholder="Search names" style="flex:1" /><select id="type"><option value="">All</option>${types.map(([t, n]) => `<option value="${esc(t)}">${esc(t)} (${n})</option>`)}</select></div>
        <div class="list" id="elist"></div></div>
      <div id="detail"></div></div>`;
    ui.linkify = makeLinker(list);
    drawTimebar();
    const draw = () => {
      const q = document.getElementById("q").value.toLowerCase();
      const type = document.getElementById("type").value;
      document.getElementById("elist").innerHTML = list
        .filter((e) => (!type || e.type === type) && (!q || e.names.some((n) => n.toLowerCase().includes(q)) || e.id.includes(q)))
        .slice(0, 500)
        .map((e) => `<div data-entity="${esc(e.id)}">${esc(e.names[0])} <span class="tag">${esc(e.type)}</span></div>`)
        .join("");
    };
    document.getElementById("q").oninput = draw;
    document.getElementById("type").onchange = draw;
    draw();
    if (selected) await entityDetail(selected);
    else await worldGraph();
  },

  // Every event in timeline order. An event's number leads to the world as it stood just after it.
  async timeline() {
    const events = await op("events");
    main.innerHTML = h`<div class="panel"><h2>Events <span class="muted small">${events.length}, in timeline order. A number shows the world as it stood just after that event.</span></h2>
      <div class="row"><input id="q" placeholder="Filter by title, person or place" style="flex:1" /></div>
      <table id="tl"></table></div>`;
    const draw = () => {
      const q = document.getElementById("q").value.toLowerCase();
      document.getElementById("tl").innerHTML =
        "<tr><th>#</th><th>Date</th><th>Event</th><th>Who</th><th>Where</th><th>Source</th></tr>" +
        events
          .filter((e) => !q || `${e.title} ${e.participants.map((p) => p.name).join(" ")} ${e.place?.name ?? ""}`.toLowerCase().includes(q))
          .map((e) => `<tr><td><a data-moment="${e.order + 1}" title="Show the world just after this event">${e.order + 1}</a></td><td>${esc(e.date)}${e.inferred ? ' <span class="muted small">about</span>' : ""}</td>
            <td>${esc(e.title)} <span class="tag">${esc(e.type)}</span></td>
            <td>${e.participants.map((p) => entityLink(p.id, p.name)).join(", ")}</td><td>${e.place ? entityLink(e.place.id, e.place.name) : ""}</td><td>${sourceLink(e.source)}</td></tr>`)
          .join("");
    };
    document.getElementById("q").oninput = draw;
    draw();
  },

  // The rules of this world, layer by layer: what kworld always does, what each pack adds, what the world sets.
  async rules(pick) {
    const r = await op("rules");
    const layers = r.layers;
    const packs = layers.filter((l) => l.kind === "pack");
    const core = layers.find((l) => l.kind === "core");
    const world = layers.find((l) => l.kind === "world");
    const title = (l) => (l.kind === "world" ? (l.name ?? l.id) : l.id);
    const kind = (l) => (l.kind === "core" ? "built in" : l.kind === "world" ? "world.yaml" : l.builtIn ? "pack, ships with kworld" : "pack of this world");
    const size = (l) => (l.kind === "core" ? `${l.principles.length} fixed behaviours, ${l.checks.length} checks` : l.kind === "world" ? `${l.settings.length} rule changes, ${l.ranking.length} ranked sources` : `${l.types.length + l.eventTypes.length + l.props.length} words, ${l.constraints.length + l.judges.length} rules, ${l.actions.length + l.processes.length + l.policies.length + l.resolvers.length} for a run`);
    main.innerHTML = h`<div class="cols">
      <div class="panel side"><h2>Layers</h2>
        <p class="small muted">The rules of this world come in layers. Each one adds to those before it, and a later layer replaces an earlier definition that has the same id.</p>
        <div class="list layers" id="layers">
          <div data-layer=""><b>In effect</b><div class="small muted">Everything this world ends up with</div></div>
          ${layers.map((l, i) => `<div data-layer="${i}"><span class="muted">${i + 1}</span> <b>${esc(title(l))}</b> <span class="tag">${esc(kind(l))}</span><div class="small muted">${esc(size(l))}</div></div>`)}
        </div></div>
      <div class="panel" id="rules"></div></div>`;

    const draw = (sel) => {
      const layer = sel === "" ? null : layers[Number(sel)];
      setAddress("rules", sel);
      for (const d of document.querySelectorAll("#layers [data-layer]")) d.classList.toggle("on", d.dataset.layer === sel);
      // The definitions of one kind: those of the picked layer, or the ones that hold once every layer is loaded.
      const from = (key) => (layer ? (layer[key] ?? []).map((x) => ({ ...x, layer: layer.id })) : packs.flatMap((l) => l[key].filter((x) => !x.replacedBy).map((x) => ({ ...x, layer: l.id }))));
      const where = (x) => (layer ? `${x.replaces ? `<span class="tag">replaces the one from ${esc(x.replaces)}</span>` : ""}${x.replacedBy ? `<span class="tag warning">replaced by ${esc(x.replacedBy)}</span>` : ""}` : `<span class="tag">${esc(x.layer)}</span>`);
      const gone = (x) => (x.replacedBy ? ' class="gone"' : "");
      const table = (rows) => (rows.length ? `<table>${rows.join("")}</table>` : "");
      const part = (name, hint, html) => (html ? `<h3>${name}${hint ? ` <span class="small">${hint}</span>` : ""}</h3>${html}` : "");
      const group = (name, hint, parts) => (parts.join("") ? `<section class="rgroup"><h2>${name} <span class="muted small">${hint}</span></h2>${parts.join("")}</section>` : "");
      const changed = new Set(world.settings.map((s) => s.id));

      const types = from("types");
      const eventTypes = from("eventTypes");
      const props = from("props");
      const rules = [...from("constraints"), ...from("judges")];
      const actions = from("actions");
      const resolvers = from("resolvers");
      const settledBy = new Map(packs.flatMap((l) => l.resolvers.filter((x) => !x.replacedBy).map((x) => [x.id, `${x.name} (${l.id})`])));
      const calendars = layer ? from("calendars") : world.calendars;

      const vocabulary = group("Vocabulary", "the words a source may be written in. The ingest model is given them; anything else is an error.", [
        part("Entity types", "", table(types.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small muted">${esc(x.summary)}</td><td>${where(x)}</td></tr>`))),
        part("Properties", "", props.length ? `<table><tr><th>Name</th><th>Value</th><th>On</th><th></th><th></th></tr>${props.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">${esc(x.value)}${x.many ? ", many" : ""}</td><td class="small">${esc(x.on === "*" ? "any" : x.on.join(", "))}</td><td class="small muted">${esc(x.summary)}</td><td>${where(x)}</td></tr>`).join("")}</table>` : ""),
        part("Event types", "", groupBy(eventTypes, (x) => x.layer).map(([id, xs]) => `<div class="chips">${layer ? "" : `<span class="small muted">${esc(id)}</span> `}${xs.map((x) => `<span class="tag${x.replacedBy ? " gone" : ""}" title="${esc(x.summary ?? "")}">${esc(x.id)}</span>`).join("")}</div>`).join("")),
        part("Calendars", layer ? "" : `tried in this order when a date names none: ${esc(world.calendarOrder.join(", ") || "any")}${world.display ? `; dates are shown in ${esc(world.display)}` : ""}`, calendars.length ? `<div class="chips">${calendars.map((c) => `<span class="tag">${esc(c.id)}: ${esc(c.kindOf)}</span>`).join("")}</div>` : ""),
        part("Kinds of calendar", "code that reads and writes dates", layer?.calendarKinds?.length ? `<div class="chips">${layer.calendarKinds.map((k) => `<span class="tag">${esc(k)}</span>`).join("")}</div>` : ""),
      ]);
      const builtIn = `<table>${core.checks.map((c) => `<tr><td class="mono">${esc(c.id)}</td><td class="small">${esc(c.summary)}</td></tr>`).join("")}</table>`;
      const checks = group("Checks", "run on every source that is added and on every outcome of a run.", [
        !layer ? part("Built into kworld", "", `<details><summary>${core.checks.length} checks that are always on</summary>${builtIn}</details>`) : "",
        part("Rules", "", table(rules.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">${x.enabled ? esc(x.severity) : '<span class="muted">off</span>'}${changed.has(x.id) ? ' <span class="tag">set by this world</span>' : ""}</td><td class="small muted">judged by ${esc(x.by)}</td><td class="small">${esc(x.summary)}</td><td>${where(x)}</td></tr>`))),
        part("Hooks", "code that runs when an event is committed", table(from("hooks").map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">${esc(x.on)}</td><td>${where(x)}</td></tr>`))),
      ]);
      const run = group("Run", "what moves the world forward when it runs by itself.", [
        part("Actions", "what a character can choose", table(actions.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}(${esc(Object.keys(x.params).join(", "))})</td><td class="small">${esc(x.summary)}</td><td class="small muted">${layer ? "" : `outcome by ${esc(settledBy.get(x.id) ?? "the action itself")}`}</td><td>${where(x)}</td></tr>`))),
        layer ? part("Resolvers", "code that works out the outcome of an action", table(resolvers.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.name)}</td><td class="small">decides the outcome of <span class="mono">${esc(x.id)}</span></td><td>${where(x)}</td></tr>`))) : "",
        part("Processes", "happen by themselves as time passes", table(from("processes").map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">every ${esc(x.every)}</td><td class="small">${esc(x.summary)}</td><td>${where(x)}</td></tr>`))),
        part("Agent policies", "scripts that choose for a character", table(from("policies").map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">${esc(x.summary)}${world.run.policy === x.id ? ' <span class="tag">used by this world</span>' : ""}</td><td>${where(x)}</td></tr>`))),
      ]);
      const fixed = `<ul class="plain">${core.principles.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`;
      const own = `<table class="facts">
        <tr><th>Packs, in load order</th><td>${world.packs.map((p) => `<span class="mono">${esc(p)}</span>${world.trust.includes(p) ? ' <span class="tag">its code is trusted</span>' : ""}`).join(", ") || '<span class="muted">none</span>'}</td></tr>
        <tr><th>Source ranking</th><td>${world.ranking.length ? `${world.ranking.map((s) => `<span class="mono">${esc(s)}</span>`).join(" › ")} <span class="small muted">when sources disagree and no decision says otherwise, the one further left wins</span>` : '<span class="muted">none: sources rank the same</span>'}</td></tr>
        <tr><th>Calendars</th><td>${world.calendars.map((c) => `<span class="mono">${esc(c.id)}</span>`).join(", ")}${world.calendarOrder.length ? ` <span class="small muted">tried in the order ${esc(world.calendarOrder.join(", "))}${world.display ? `; shown in ${esc(world.display)}` : ""}</span>` : ""}</td></tr>
        <tr><th>Rule changes</th><td>${world.settings.length ? world.settings.map((s) => `<div><span class="mono">${esc(s.id)}</span> ${esc(s.setting === false ? "off" : s.setting === true ? "on" : JSON.stringify(s.setting))}${s.known ? "" : ' <span class="warning small">no loaded pack has a rule with this id</span>'}</div>`).join("") : '<span class="muted">none: every rule runs as its pack defines it</span>'}</td></tr>
        <tr><th>Run</th><td>${world.run.start ? `starts at ${esc(world.run.start)}` : '<span class="muted">no start set</span>'}${world.run.step ? `, ${esc(world.run.step)} axis units a step` : ""}${world.run.policy ? `, characters follow <span class="mono">${esc(world.run.policy)}</span>` : ""}</td></tr></table>`;

      const head = layer
        ? `<h2>${esc(title(layer))} <span class="tag">${esc(kind(layer))}</span></h2><p class="muted">${esc(layer.summary)}</p>`
        : `<h2>In effect <span class="muted small">every layer loaded, with the layer each definition comes from</span></h2>`;
      const body = !layer
        ? `<section class="rgroup"><h2>Always <span class="muted small">how kworld builds any world</span></h2><details><summary>${core.principles.length} fixed behaviours</summary>${fixed}</details></section>${vocabulary}${checks}${run}<section class="rgroup"><h2>This world's settings <span class="muted small">world.yaml</span></h2>${own}</section>`
        : layer.kind === "core"
          ? `<section class="rgroup"><h2>How every world is built <span class="muted small">fixed behaviour</span></h2>${fixed}</section><section class="rgroup"><h2>Always checked <span class="muted small">${core.checks.length} checks no world can switch off</span></h2>${builtIn}</section>`
          : layer.kind === "world"
            ? `<section class="rgroup">${own}</section>`
            : `${vocabulary}${checks}${run}` || '<p class="muted">This pack defines nothing.</p>';
      document.getElementById("rules").innerHTML = head + body;
    };
    main.onclick = (ev) => {
      const el = ev.target.closest?.("[data-layer]");
      if (el) draw(el.dataset.layer);
    };
    draw(layers[Number(pick)] && pick !== undefined && pick !== "" ? String(pick) : "");
  },
};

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
        <table>${s.events.map((e) => `<tr><td class="small">${esc(e.date)}${e.inferred ? ' <span class="muted">about</span>' : ""}</td><td>${esc(e.title)}${jump(e.quote)}<div class="small muted">${esc(e.effects.join("; "))}</div></td></tr>`)}</table></details>
        <details open><summary>Claims (${s.claims.length})</summary>
        <table>${s.claims.map((c) => `<tr><td>${entityLink(c.subject)}</td><td class="mono small">${esc(c.prop)}</td><td>${valueCell(c)}${c.rank !== "normal" ? `<span class="tag">${esc(c.rank)}</span>` : ""}${c.startedBy ? "" : jump(c.quote)}</td></tr>`)}</table></details>
        ${s.dangling.length ? `<details><summary>Links to things not in the world (${s.dangling.length})</summary><div class="small">${[...new Set(s.dangling.map((d) => d.target))].map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div></details>` : ""}
      </div></div>`;
}

// ---- time: the moment the World page shows ----
//
// ui.at is how many events of the timeline have happened; null is the latest state. The time bar sets it,
// and the graph and the entity pages are drawn for that moment.

const atOrder = () => (ui.at === null ? {} : { order: ui.at });

function momentText() {
  const n = ui.events.length;
  if (ui.at === null || ui.at >= n) return n ? `after all ${n} events, the latest state` : "at its only moment: this world has no events";
  if (ui.at === 0) return "before the first event";
  const e = ui.events[ui.at - 1];
  return `after event ${ui.at} of ${n}, ${e.date}${e.inferred ? " (about)" : ""}`;
}

/** Runs of events that carry the same date, in timeline order: [{ from, to, date }] with `to` not included. */
function dateRuns(events) {
  const runs = [];
  events.forEach((e, i) => {
    if (i && events[i - 1].date === e.date) runs.at(-1).to = i + 1;
    else runs.push({ from: i, to: i + 1, date: e.date });
  });
  return runs;
}

/** The entities an event involves: who took part, whom it is about, where it was, and whose facts it changed. */
const touchedBy = (e) => new Set(e ? [...e.participants.map((p) => p.id), ...(e.about ? [e.about.id] : []), ...(e.place ? [e.place.id] : []), ...e.changes.flatMap((c) => [c.subject, ...(c.value?.ref ? [c.value.ref] : [])])] : []);

/** One event told in full: what it was, who and where, what it changed in the world, and where it is from. */
function eventCardHtml(e, k, n, next) {
  const after = next
    ? `<div class="small tb-next"><span class="muted">Next:</span> <a data-at="${k + 1}" title="Go to just after this event">${esc(next.title)}</a> <span class="muted">${esc(next.date)}${next.inferred ? " (about)" : ""}</span></div>`
    : '<div class="small muted tb-next">This is the last event of the timeline.</div>';
  if (!e) return `<div class="small muted">Before event 1 of ${n}</div><div class="tb-title">Nothing has happened yet</div><p class="muted">The world as its sources describe it before the timeline starts.</p>${after}`;
  const change = (c) => `<div>${entityLink(c.subject, c.name)} <span class="muted">${esc(label(c.prop))}</span> ${c.op === "end" ? '<span class="tag">ends</span>' : `${c.op === "add" ? "+" : "→"} ${c.value?.ref ? entityLink(c.value.ref, c.text) : esc(c.text ?? "")}`}</div>`;
  return h`<div class="small muted">Event ${k} of ${n} · ${esc(e.date)}${e.inferred ? " (about)" : ""} <span class="tag">${esc(e.type)}</span></div>
    <div class="tb-title">${ui.linkify(e.title)}</div>
    ${e.summary ? `<p>${ui.linkify(e.summary)}</p>` : ""}
    <table class="tb-facts">
      ${e.about ? `<tr><th>About</th><td>${entityLink(e.about.id, e.about.name)}</td></tr>` : ""}
      ${e.participants.length || !e.about ? `<tr><th>Who</th><td>${e.participants.length ? e.participants.map((p) => `${entityLink(p.id, p.name)}${p.role ? ` <span class="muted small">${esc(p.role)}</span>` : ""}`).join(", ") : '<span class="muted">nobody named</span>'}</td></tr>` : ""}
      ${e.place ? `<tr><th>Where</th><td>${entityLink(e.place.id, e.place.name)}</td></tr>` : ""}
      <tr><th>What changed</th><td>${e.changes.length ? e.changes.map(change).join("") : '<span class="muted">no stated fact of the world changes with this event</span>'}</td></tr>
      <tr><th>Source</th><td>${sourceLink(e.source)}${e.quote ? ` <span class="muted small">“${esc(e.quote)}”</span>` : ""}</td></tr>
    </table>${after}`;
}

/** The parts of the time bar that change with the moment: the marks, the cursor, the list and the event told in full. */
function updateTimebar() {
  const events = ui.events;
  const n = events.length;
  const ticks = document.getElementById("tticks");
  if (!n || !ticks) return;
  const at = ui.at ?? n;
  const x = (k) => ((k / n) * 1000).toFixed(1);
  // Every other run of events with one date gets a band, so that it shows which events share a date.
  // The cursor stands on the event that happened last.
  ticks.innerHTML = `<svg viewBox="0 0 1000 30" preserveAspectRatio="none" role="img" aria-label="Events of the timeline">
    ${ui.runs.map((r, i) => (i % 2 ? `<rect class="band" x="${x(r.from)}" y="0" width="${x(r.to - r.from)}" height="30" />` : "")).join("")}
    ${events.map((e, i) => `<line class="${i < at ? "past" : ""}${ui.marks.has(e.id) ? " mine" : ""}" x1="${x(i + 0.5)}" x2="${x(i + 0.5)}" y1="${ui.marks.has(e.id) ? 2 : 11}" y2="30" />`).join("")}
    <line class="cursor" x1="${x(Math.max(at - 0.5, 0))}" x2="${x(Math.max(at - 0.5, 0))}" y1="0" y2="30" /></svg>`;
  document.getElementById("twhen").textContent = momentText();
  for (const row of document.querySelectorAll("#tlist [data-at]")) {
    const k = Number(row.dataset.at);
    row.classList.toggle("past", k < at);
    row.classList.toggle("now", k === at);
  }
  // Keep the event that happened last in the middle of the list.
  const list = document.getElementById("tlist");
  const now = list.querySelector?.(".now");
  if (now) list.scrollTop = now.offsetTop - (list.clientHeight - now.offsetHeight) / 2;
  document.getElementById("tnow").innerHTML = eventCardHtml(events[at - 1], at, n, events[at]);
}

/** Draws the time bar and wires it. Called when the page opens and when another entity is picked. */
function drawTimebar() {
  const bar = document.getElementById("timebar");
  if (!bar) return;
  const events = ui.events;
  const n = events.length;
  if (!n) {
    bar.innerHTML = '<span class="muted">This world has no events yet, so there is one moment only.</span>';
    return;
  }
  ui.runs = dateRuns(events);
  // A date label where the date changes, left out when it would run into the one before it.
  const labels = [];
  let lastAt = -100;
  for (const r of ui.runs) {
    const pos = (r.from / n) * 100;
    if (pos - lastAt < 10 || pos > 90) continue;
    lastAt = pos;
    labels.push(`<span style="left:${pos.toFixed(1)}%">${esc(r.date.length > 14 ? `${r.date.slice(0, 13)}…` : r.date)}</span>`);
  }
  // The timeline as a list, each event with its date; a line is drawn where the date changes. A row leads to
  // the moment just after its event.
  const rows = ui.runs.flatMap((r) => events.slice(r.from, r.to).map((e, j) => `<div class="tb-row${j ? "" : " first"}${ui.marks.has(e.id) ? " mine" : ""}" data-at="${e.order + 1}" title="${esc(`${e.date}${e.inferred ? " (about)" : ""}${r.to - r.from > 1 ? `, one of ${r.to - r.from} events with this date` : ""}: ${e.title}`)}"><span class="tb-n">${e.order + 1}</span><span class="tb-d">${esc(e.date)}</span><span class="tb-t">${esc(e.title)}</span><span class="tag">${esc(e.type)}</span></div>`));
  const who = ui.marks.size ? ui.entityName : null;
  bar.innerHTML = h`<div class="row tb-head"><b>Time</b>
      <span class="seg" id="tsteps"><button data-t="first" title="Before the first event">⏮</button><button data-t="back" title="One event back (left arrow)">◀</button><button data-t="on" title="One event on (right arrow)">▶</button><button data-t="last" title="The latest state">⏭</button></span>
      <span id="twhen"></span>
      ${who ? `<span class="seg" id="tmine" title="The tall marks, and the green numbers in the list, are the events ${esc(who)} takes part in"><button data-t="mine-back">◀ ${esc(who)}'s events</button><button data-t="mine-on">▶</button></span>` : ""}
      <span class="tb-go"><input id="tdate" placeholder="Go to a date, e.g. ${esc(events[Math.floor(n / 2)].dateText ?? events[Math.floor(n / 2)].date)}" /><button id="tgo">Go</button></span></div>
    <div class="tstrip" id="tstrip"><div class="tlabels">${labels}</div><div id="tticks"></div><div class="ttip" id="ttip" hidden></div></div>
    <div class="tb-body">
      <div class="tb-list" id="tlist"><div class="tb-row" data-at="0"><span class="tb-n">0</span><span class="tb-t">Before the first event</span></div>${rows}</div>
      <div class="tb-event" id="tnow"></div></div>`;
  updateTimebar();
  const strip = document.getElementById("tstrip");
  const tip = document.getElementById("ttip");
  // The event whose mark is under the pointer.
  const under = (ev) => {
    const r = strip.getBoundingClientRect();
    return { i: Math.floor(((ev.clientX - r.left) / r.width) * n), x: ev.clientX - r.left, width: r.width };
  };
  // A click on a mark shows the world just after that event; left of the first mark is before any event.
  const pickAt = (ev) => {
    const { i } = under(ev);
    setTime(i < 0 ? 0 : Math.min(i, n - 1) + 1);
  };
  const showTip = (ev) => {
    const { i, x, width } = under(ev);
    const e = events[Math.min(Math.max(i, 0), n - 1)];
    tip.textContent = `${e.order + 1} · ${e.date}${e.inferred ? " (about)" : ""} · ${e.title}`;
    tip.hidden = false;
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.min(Math.max(x, half), width - half)}px`;
  };
  let down = false;
  strip.onpointerdown = (ev) => {
    down = true;
    strip.setPointerCapture?.(ev.pointerId);
    pickAt(ev);
  };
  strip.onpointermove = (ev) => {
    if (down) pickAt(ev);
    showTip(ev);
  };
  strip.onpointerup = () => (down = false);
  strip.onpointercancel = strip.onpointerup;
  strip.onpointerleave = () => (tip.hidden = true);
  bar.onclick = (ev) => {
    const b = ev.target.closest?.("[data-t],[data-at]");
    if (b?.dataset.t) stepTime(b.dataset.t);
    else if (b) setTime(Number(b.dataset.at));
  };
  const go = async () => {
    const text = document.getElementById("tdate").value.trim();
    if (!text) return;
    try {
      setTime((await op("time", { text })).orderEnd);
    } catch (e) {
      document.getElementById("tnow").innerHTML = `<span class="error">${esc(e.message)}</span>`;
    }
  };
  document.getElementById("tgo").onclick = go;
  document.getElementById("tdate").onkeydown = (ev) => ev.key === "Enter" && go();
}

/** Moves the page to the moment after `k` events; at or past the last event that is the latest state. */
function setTime(k) {
  const v = k === null || k >= ui.events.length ? null : Math.max(0, k);
  if (v === ui.at) return;
  ui.at = v;
  updateTimebar();
  // While the bar is dragged the moment changes many times a second; the page follows a little behind.
  clearTimeout(ui.timer);
  ui.timer = setTimeout(() => (ui.entity ? entityDetail(ui.entity) : worldGraph()), 90);
}

function stepTime(how) {
  const n = ui.events.length;
  const at = ui.at ?? n;
  if (how === "first") return setTime(0);
  if (how === "last") return setTime(null);
  if (how === "back") return setTime(at - 1);
  if (how === "on") return setTime(at + 1);
  // To just after the entity's previous or next event.
  const mine = ui.events.filter((e) => ui.marks.has(e.id)).map((e) => e.order + 1);
  const to = how === "mine-back" ? mine.filter((k) => k < at).at(-1) : mine.find((k) => k > at);
  if (to !== undefined) setTime(to);
}

// ---- entities: three views of the same card ----

// What the entity pane remembers while the page is open.
const ui = { view: "wiki", depth: 1, together: false, hidden: new Set(), linkify: (text) => esc(text), at: null, events: [], runs: [], marks: new Set(), entity: null, entityName: "", seq: 0, timer: null, stage: null };

const label = (prop) => prop.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();

/** Returns a function that escapes a text and turns the entity names found in it into links. */
function makeLinker(list) {
  const owner = new Map();
  for (const e of list) for (const n of e.names) if (n.length >= 2) owner.set(n, owner.has(n) && owner.get(n) !== e.id ? null : e.id);
  const names = [...owner].filter(([, id]) => id).map(([n]) => n).sort((a, b) => b.length - a.length);
  if (!names.length) return (text) => esc(text);
  const quote = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Names in Latin letters must stand as whole words; names in other scripts match anywhere.
  const re = new RegExp(names.map((n) => (/^\w[\w .'-]*\w$/.test(n) ? `\\b${quote(n)}\\b` : quote(n))).join("|"), "g");
  return (text, self) => {
    const t = String(text ?? "");
    let out = "";
    let last = 0;
    for (const m of t.matchAll(re)) {
      const id = owner.get(m[0]);
      out += esc(t.slice(last, m.index)) + (id === self ? esc(m[0]) : entityLink(id, m[0]));
      last = m.index + m[0].length;
    }
    return out + esc(t.slice(last));
  };
}

const groupBy = (items, key) => {
  const groups = new Map();
  for (const x of items) (groups.get(key(x)) ?? groups.set(key(x), []).get(key(x))).push(x);
  return [...groups];
};

/** The card as an article: a fact box, relations in words, history in order, numbered sources. */
function wikiView(c) {
  const self = c.entity.id;
  const sources = [];
  const cite = (source) => {
    let i = sources.indexOf(source);
    if (i < 0) i = sources.push(source) - 1;
    return `<sup><a data-source="${esc(source)}" title="${esc(source)}">[${i + 1}]</a></sup>`;
  };
  // The same value from several sources is one line with several source marks.
  const facts = (claims) =>
    groupBy(claims, (x) => x.prop).map(([prop, xs]) => [
      prop,
      groupBy(xs, (x) => x.text).map(([, same]) => {
        const x = same[0];
        const span = [x.from, x.to].some(Boolean) ? ` <span class="small muted">${esc(x.from ?? "")}${x.to ? ` to ${esc(x.to)}` : ""}</span>` : "";
        return `<div>${valueCell(x)}${span}${[...new Set(same.map((y) => y.source))].map(cite).join("")}</div>`;
      }),
    ]);
  const box = facts(c.state).map(([prop, lines]) => `<tr><th>${esc(label(prop))}</th><td>${lines.join("")}</td></tr>`);
  const inbound = groupBy(c.referrers, (r) => r.prop).map(
    ([prop, rs]) => `<li>Is the <i>${esc(label(prop))}</i> of ${[...new Map(rs.map((r) => [r.id, r])).values()].map((r) => entityLink(r.id, r.name)).join(", ")}</li>`,
  );
  const history = c.events.map(
    (e) => `<li><span class="when">${esc(e.date)}${e.inferred ? " (about)" : ""}</span>
      <div>${ui.linkify(e.title, self)}${e.summary ? `<span class="muted">: ${ui.linkify(e.summary, self)}</span>` : ""}${cite(e.source)}</div></li>`,
  );
  const earlier = facts(c.past).map(([prop, lines]) => `<tr><th>${esc(label(prop))}</th><td>${lines.join("")}</td></tr>`);
  return h`<article class="wiki">
    <aside class="infobox"><div class="infobox-title">${esc(c.entity.names[0])}</div><div class="small muted">${esc(c.entity.type)}${ui.at === null ? "" : `, ${esc(momentText())}`}</div>
      <table>${box}</table>${box.length ? "" : '<div class="small muted">No facts at this point.</div>'}</aside>
    <p class="lead">${c.entity.summary ? ui.linkify(c.entity.summary, self) : '<span class="muted">No summary.</span>'}</p>
    ${inbound.length ? `<h3>Relations</h3><ul>${inbound.join("")}</ul>` : ""}
    <h3>History (${c.events.length})</h3>${history.length ? `<ol class="history">${history.join("")}</ol>` : '<p class="muted">Takes part in no event up to this point.</p>'}
    ${earlier.length ? `<h3>No longer true</h3><table class="narrow">${earlier.join("")}</table>` : ""}
    ${sources.length ? `<h3>Sources</h3><ol class="refs">${sources.map((s) => `<li>${sourceLink(s)}</li>`).join("")}</ol>` : ""}
  </article>`;
}

/** The card as plain tables: every claim with its source and quote. */
function dataView(c) {
  const claimRow = (x) => `<tr><td class="mono small">${esc(x.prop)}</td><td>${valueCell(x)}${x.rank !== "normal" ? `<span class="tag">${esc(x.rank)}</span>` : ""}${x.status !== "source" ? `<span class="tag">${esc(x.status)}</span>` : ""}</td>
    <td class="small muted">${esc(x.from ?? "")}${x.to ? ` to ${esc(x.to)}` : ""}</td><td>${sourceLink(x.source)}</td><td class="small muted">${esc(x.quote ?? "")}</td></tr>`;
  return h`<h3>State</h3><table>${c.state.map(claimRow)}</table>
    ${c.past.length ? `<h3>Earlier</h3><table>${c.past.map(claimRow)}</table>` : ""}
    ${c.referrers.length ? `<h3>Pointed at by</h3><div>${c.referrers.map((r) => `${entityLink(r.id, r.name)} <span class="small muted">${esc(r.prop)}</span>`).join(" · ")}</div>` : ""}
    <h3>Events (${c.events.length})</h3><table>${c.events.map((e) => `<tr><td class="small">${esc(e.date)}${e.inferred ? ' <span class="muted">about</span>' : ""}</td><td>${esc(e.title)}</td><td>${sourceLink(e.source)}</td></tr>`)}</table>
    ${Object.keys(c.entity.payload).length ? `<h3>Other data from sources</h3><div class="mono">${esc(JSON.stringify(c.entity.payload, null, 1))}</div>` : ""}`;
}

// ---- relation graph ----

// Entity types in a fixed order: each keeps its shape in every world. The first three also have a colour of
// their own; more colours than that cannot be told apart reliably when any two nodes may sit side by side.
const KINDS = ["Person", "Organization", "Place", "Thing", "Creature", "Event", "Concept"];
const kindOf = (type) => (KINDS.includes(type) ? KINDS.indexOf(type) : KINDS.length);
const TOGETHER = "together";

function shape(kind, x, y, r) {
  const poly = (sides, turn, scale = 1.15) =>
    `<polygon points="${Array.from({ length: sides }, (_, i) => {
      const a = turn + (i * 2 * Math.PI) / sides;
      return `${(x + r * scale * Math.sin(a)).toFixed(1)},${(y - r * scale * Math.cos(a)).toFixed(1)}`;
    }).join(" ")}" />`;
  if (kind === 1) return poly(4, 0); // diamond
  if (kind === 2) return poly(4, Math.PI / 4); // square
  if (kind === 3) return poly(3, 0, 1.3); // triangle
  if (kind === 4) return poly(3, Math.PI, 1.3); // triangle, point down
  if (kind === 5) return poly(6, 0); // hexagon
  if (kind === 6) return poly(5, 0); // pentagon
  return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" />`;
}

/** Places nodes by springs along links and push between all nodes. No randomness: the same graph always looks the same. */
function layoutGraph(nodes, links, center) {
  const n = nodes.length;
  const k = n < 16 ? 135 : 95; // a small graph gets longer links, so its labels have room
  const pos = nodes.map((_, i) => ({ x: 45 * Math.sqrt(i) * Math.cos(i * 2.399963), y: 45 * Math.sqrt(i) * Math.sin(i * 2.399963) }));
  let heat = 70;
  for (let round = 0; round < 320; round++) {
    const dx = new Float64Array(n);
    const dy = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const x = pos[i].x - pos[j].x;
        const y = pos[i].y - pos[j].y;
        // Nodes far apart do not push each other; otherwise a large graph spreads without end.
        if (x * x + y * y > 9 * k * k) continue;
        const f = (k * k) / Math.max(x * x + y * y, 1);
        dx[i] += x * f;
        dy[i] += y * f;
        dx[j] -= x * f;
        dy[j] -= y * f;
      }
    }
    for (const [a, b] of links) {
      const x = pos[a].x - pos[b].x;
      const y = pos[a].y - pos[b].y;
      const f = Math.hypot(x, y) / k;
      dx[a] -= x * f;
      dy[a] -= y * f;
      dx[b] += x * f;
      dy[b] += y * f;
    }
    for (let i = 0; i < n; i++) {
      // A pull to the middle keeps unconnected groups in view; stronger up and down, since the pane is wide.
      dx[i] -= pos[i].x * 0.06;
      dy[i] -= pos[i].y * 0.13;
      const d = Math.hypot(dx[i], dy[i]) || 1;
      const step = Math.min(d, heat);
      pos[i].x += (dx[i] / d) * step;
      pos[i].y += (dy[i] / d) * step;
    }
    if (center >= 0) pos[center] = { x: 0, y: 0 };
    heat *= 0.985;
  }
  return pos;
}

/** Builds the SVG for a graph returned by the `graph` operation, leaving out the edge kinds in `hidden`. */
function graphSvg(g, hidden, touched = new Set()) {
  // One line per pair of entities, however many claims join them.
  const pairs = new Map();
  for (const e of g.edges) {
    if (hidden.has(e.prop)) continue;
    const [a, b] = e.from < e.to ? [e.from, e.to] : [e.to, e.from];
    const pair = pairs.get(`${a}\u0000${b}`) ?? pairs.set(`${a}\u0000${b}`, { a, b, items: [] }).get(`${a}\u0000${b}`);
    pair.items.push({ prop: e.prop, count: e.count, dir: e.both ? 0 : e.from === a ? 1 : -1 });
  }
  const linked = new Set([...pairs.values()].flatMap((p) => [p.a, p.b]));
  const nodes = g.nodes.filter((n) => linked.has(n.id) || n.id === g.center).sort((a, b) => a.depth - b.depth || b.degree - a.degree);
  if (!nodes.length) return { svg: '<p class="muted">Nothing to draw: no relation of the shown kinds at this point.</p>', nodes: 0, pairs: 0 };
  const at = new Map(nodes.map((n, i) => [n.id, i]));
  const list = [...pairs.values()];
  const pos = layoutGraph(nodes, list.map((p) => [at.get(p.a), at.get(p.b)]), g.center ? at.get(g.center) : -1);
  const radius = (n) => (n.id === g.center ? 15 : 6 + Math.min(n.degree, 12) * 0.6);

  const edges = list.map((p) => {
    const A = pos[at.get(p.a)];
    const B = pos[at.get(p.b)];
    const d = Math.hypot(B.x - A.x, B.y - A.y) || 1;
    const ux = (B.x - A.x) / d;
    const uy = (B.y - A.y) / d;
    const ra = radius(nodes[at.get(p.a)]) + 3;
    const rb = radius(nodes[at.get(p.b)]) + 3;
    const real = p.items.filter((i) => i.prop !== TOGETHER);
    const shared = p.items.find((i) => i.prop === TOGETHER);
    const text = [...real.map((i) => label(i.prop)), ...(shared ? [`${shared.count} events`] : [])].join(", ");
    const title = [...real.map((i) => `${i.dir < 0 ? nodes[at.get(p.b)].name : nodes[at.get(p.a)].name} ${i.dir === 0 ? "↔" : "→"} ${label(i.prop)} ${i.dir === 0 ? "↔" : "→"} ${i.dir < 0 ? nodes[at.get(p.a)].name : nodes[at.get(p.b)].name}`),
      ...(shared ? [`${nodes[at.get(p.a)].name} and ${nodes[at.get(p.b)].name} take part in ${shared.count} events together`] : [])].join("\n");
    return `<g class="ge${real.length ? "" : " soft"}" data-a="${esc(p.a)}" data-b="${esc(p.b)}"><title>${esc(title)}</title>
      <line x1="${(A.x + ux * ra).toFixed(1)}" y1="${(A.y + uy * ra).toFixed(1)}" x2="${(B.x - ux * rb).toFixed(1)}" y2="${(B.y - uy * rb).toFixed(1)}"
        ${real.some((i) => i.dir > 0) ? 'marker-end="url(#arrow)"' : ""} ${real.some((i) => i.dir < 0) ? 'marker-start="url(#arrow)"' : ""} />
      <text x="${((A.x + B.x) / 2).toFixed(1)}" y="${((A.y + B.y) / 2).toFixed(1)}" dy="-0.3em">${esc(text)}</text></g>`;
  });
  const marks = nodes.map((n, i) => {
    const r = radius(n);
    return `<g class="gn k${kindOf(n.type)}${n.id === g.center ? " center" : ""}${touched.has(n.id) ? " touched" : ""}" data-entity="${esc(n.id)}"><title>${esc(`${n.name} · ${n.type} · linked to ${n.degree}`)}</title>
      ${shape(kindOf(n.type), pos[i].x, pos[i].y, r)}<text x="${pos[i].x.toFixed(1)}" y="${(pos[i].y + r * 1.15).toFixed(1)}" dy="1.1em">${esc(n.name)}</text></g>`;
  });
  const xs = pos.map((p) => p.x);
  const ys = pos.map((p) => p.y);
  // The frame around all nodes, never smaller than 760 by 440 so that a small graph is not blown up.
  const w = Math.max(Math.max(...xs) - Math.min(...xs) + 140, 760);
  const ht = Math.max(Math.max(...ys) - Math.min(...ys) + 90, 440);
  const box = [(Math.min(...xs) + Math.max(...xs) - w) / 2, (Math.min(...ys) + Math.max(...ys) - ht) / 2 + 5, w, ht];
  const svg = `<svg id="gsvg" class="${list.length > 45 ? "dense" : ""}" viewBox="${box.map((v) => v.toFixed(0)).join(" ")}" data-box="${box.map((v) => v.toFixed(0)).join(" ")}" role="img" aria-label="Relation graph">
    <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 1 L10 5 L0 9 z" /></marker></defs>
    ${edges.join("")}${marks.join("")}</svg>`;
  return { svg, nodes: nodes.length, pairs: list.length, touched: nodes.filter((n) => touched.has(n.id)).length };
}

/** Fills `target` with the graph around `id` (or of the whole world) and its controls. */
async function graphPanel(target, id) {
  const seq = ++ui.seq;
  let g;
  try {
    g = await op("graph", { ...(id ? { id, depth: ui.depth } : {}), ...atOrder(), ...(ui.together ? { together: id ? 2 : 3 } : {}), limit: id ? 60 : 80 });
  } catch (e) {
    target.innerHTML = showError(e);
    return;
  }
  // Another moment was asked for while this graph was on its way.
  if (seq !== ui.seq) return;
  const props = groupBy(g.edges, (e) => e.prop).map(([prop, es]) => [prop, es.length]).sort((a, b) => b[1] - a[1]);
  const kinds = [...new Set(g.nodes.map((n) => kindOf(n.type)))].sort();
  const draw = () => {
    // The entities of the event that happened last get a ring.
    const out = graphSvg(g, ui.hidden, touchedBy(ui.events[(ui.at ?? ui.events.length) - 1]));
    target.innerHTML = h`<div class="row">
        ${id ? `Steps <span class="seg" id="gdepth">${[1, 2, 3].map((d) => `<button data-depth="${d}" class="${d === ui.depth ? "on" : ""}">${d}</button>`).join("")}</span>` : ""}
        <label><input type="checkbox" id="gtogether" ${ui.together ? "checked" : ""} /> Also link those who share events</label>
        <button id="gfit">Fit</button>
        <span class="muted small">${out.nodes} entities, ${out.pairs} links${g.omitted ? `; ${g.omitted} more within reach are not shown` : ""}. Scroll to zoom, drag to move, click a node to open it.</span></div>
      <div class="row small" id="gprops">Relations: ${props.map(([prop, n]) => `<button class="chip${ui.hidden.has(prop) ? " off" : ""}" data-gprop="${esc(prop)}">${esc(prop === TOGETHER ? "shared events" : label(prop))} <span class="muted">${n}</span></button>`)}</div>
      <div class="graph">${out.svg}</div>
      <div class="row small legend">${kinds.map((k) => `<span><svg class="gn k${k}" viewBox="-10 -10 20 20" width="14" height="14">${shape(k, 0, 0, 7)}</svg> ${esc(KINDS[k] ?? "Other")}</span>`)}
        ${out.touched ? '<span><svg class="gn touched" viewBox="-10 -10 20 20" width="14" height="14"><circle r="6" /></svg> in the event that happened last</span>' : ""}
        <span><svg viewBox="0 0 30 10" width="30" height="10" class="ge"><line x1="0" y1="5" x2="30" y2="5" /></svg> stated relation</span>
        <span><svg viewBox="0 0 30 10" width="30" height="10" class="ge soft"><line x1="0" y1="5" x2="30" y2="5" /></svg> shared events only</span></div>`;
    wire();
  };
  const wire = () => {
    const depth = document.getElementById("gdepth");
    if (id) depth.onclick = (ev) => {
      const b = ev.target.closest("[data-depth]");
      if (!b) return;
      ui.depth = Number(b.dataset.depth);
      graphPanel(target, id);
    };
    document.getElementById("gtogether").onchange = (ev) => {
      ui.together = ev.target.checked;
      graphPanel(target, id);
    };
    document.getElementById("gprops").onclick = (ev) => {
      const b = ev.target.closest("[data-gprop]");
      if (!b) return;
      if (!ui.hidden.delete(b.dataset.gprop)) ui.hidden.add(b.dataset.gprop);
      draw();
    };
    const svg = document.getElementById("gsvg");
    if (!svg.setAttribute) return;
    let view = svg.dataset.box.split(" ").map(Number);
    // --z is drawing units per screen pixel; the styles use it to keep text and lines the same size at any zoom.
    const apply = () => {
      svg.setAttribute("viewBox", view.join(" "));
      svg.style.setProperty("--z", Math.max(view[2] / svg.clientWidth, view[3] / svg.clientHeight) || 1);
    };
    apply();
    svg.onwheel = (ev) => {
      ev.preventDefault();
      const r = svg.getBoundingClientRect();
      const zoom = Math.exp(ev.deltaY * 0.0015);
      // Keep the point under the cursor where it is.
      const px = view[0] + ((ev.clientX - r.left) / r.width) * view[2];
      const py = view[1] + ((ev.clientY - r.top) / r.height) * view[3];
      view = [px - (px - view[0]) * zoom, py - (py - view[1]) * zoom, view[2] * zoom, view[3] * zoom];
      apply();
    };
    svg.onpointerdown = (ev) => {
      if (ev.target.closest("[data-entity]")) return;
      const start = { x: ev.clientX, y: ev.clientY, view: [...view] };
      const scale = Math.max(view[2] / svg.clientWidth, view[3] / svg.clientHeight);
      svg.setPointerCapture(ev.pointerId);
      svg.onpointermove = (mv) => {
        view = [start.view[0] - (mv.clientX - start.x) * scale, start.view[1] - (mv.clientY - start.y) * scale, view[2], view[3]];
        apply();
      };
      svg.onpointerup = () => (svg.onpointermove = null);
    };
    document.getElementById("gfit").onclick = () => {
      view = svg.dataset.box.split(" ").map(Number);
      apply();
    };
    // Pointing at a node brings out its own links and fades the rest.
    svg.onpointerover = (ev) => {
      const node = ev.target.closest(".gn");
      svg.classList.toggle("focus", !!node);
      if (!node) return;
      const me = node.dataset.entity;
      const near = new Set([me]);
      for (const e of svg.querySelectorAll(".ge")) {
        const on = e.dataset.a === me || e.dataset.b === me;
        e.classList.toggle("hl", on);
        if (on) near.add(e.dataset.a).add(e.dataset.b);
      }
      for (const n of svg.querySelectorAll(".gn")) n.classList.toggle("hl", near.has(n.dataset.entity));
    };
    svg.onpointerleave = () => svg.classList.remove("focus");
  };
  draw();
}

async function worldGraph() {
  const detail = document.getElementById("detail");
  detail.className = "";
  setAddress("world");
  const had = ui.entity;
  ui.entity = null;
  ui.marks = new Set();
  if (had) drawTimebar();
  for (const d of document.querySelectorAll("#elist [data-entity]")) d.classList.remove("on");
  detail.innerHTML = `<div class="panel"><h2>Relations in this world <span class="muted small">${esc(momentText())}. These are the best-connected entities; click one, or pick from the list, for its own page.</span></h2><div id="eview"></div></div>`;
  await graphPanel(document.getElementById("eview"), undefined);
}

async function entityDetail(id) {
  const detail = document.getElementById("detail");
  const seq = ++ui.seq;
  let c;
  let mine;
  try {
    // With a newly picked entity, also every event it takes part in, for the marks on the time bar.
    [c, mine] = await Promise.all([op("show", { id, ...atOrder() }), ui.entity === id ? null : op("events", { entity: id })]);
  } catch (e) {
    detail.innerHTML = showError(e);
    return;
  }
  // Another moment or entity was asked for while this one was on its way.
  if (seq !== ui.seq) return;
  for (const d of document.querySelectorAll("#elist [data-entity]")) d.classList.toggle("on", d.dataset.entity === c.entity.id);
  if (mine) {
    // The time bar marks the events this entity takes part in.
    ui.entity = c.entity.id;
    ui.entityName = c.entity.names[0];
    ui.marks = new Set(mine.map((e) => e.id));
    drawTimebar();
  }
  detail.className = "";
  detail.innerHTML = h`<div class="panel"><div class="small"><a id="to-world">← The whole world</a></div>
      <h2>${esc(c.entity.names[0])} <span class="tag">${esc(c.entity.type)}</span> <span class="mono muted small">${esc(c.entity.id)}</span></h2>
      ${c.entity.names.length > 1 ? `<div class="muted">Also called: ${esc(c.entity.names.slice(1).join(", "))}</div>` : ""}
      <div class="row" style="margin-top:8px"><span class="seg" id="eviews">${[["wiki", "Wiki"], ["graph", "Graph"], ["data", "Data"]].map(([v, name]) => `<button data-view="${v}" class="${v === ui.view ? "on" : ""}">${name}</button>`)}</span>
        <span class="muted small">Shown ${esc(momentText())}. The time bar above moves it.</span></div>
      <div id="eview"></div></div>`;
  const body = document.getElementById("eview");
  document.getElementById("to-world").onclick = () => worldGraph();
  const draw = async () => {
    setAddress("world", c.entity.id, ui.view);
    if (ui.view === "graph") await graphPanel(body, c.entity.id);
    else body.innerHTML = ui.view === "data" ? dataView(c) : wikiView(c);
  };
  document.getElementById("eviews").onclick = (ev) => {
    const b = ev.target.closest("[data-view]");
    if (!b) return;
    ui.view = b.dataset.view;
    for (const x of document.querySelectorAll("#eviews button")) x.classList.toggle("on", x === b);
    draw();
  };
  await draw();
}

// The address keeps the tab, the picked entity or source, and the entity view, so a page can be linked to and reloaded.
const setAddress = (...parts) => here && history.replaceState(null, "", `#${parts.filter(Boolean).map(encodeURIComponent).join("/")}`);

// The pages, in groups by what they are for. A page is the view function of the same name.
const GROUPS = [
  { name: "World", hint: "Look at the world, at any moment of its timeline", pages: [["world", "Relations"], ["timeline", "Events"]] },
  { name: "Build", hint: "How the world was made from its sources, step by step", pages: [["build", "Steps"], ["activity", "Activity"]] },
  { name: "Rules", hint: "What the world is held to, layer by layer", pages: [["rules", "Rules"]] },
  { name: "Run", hint: "Let the world run and watch every decision", pages: [["run", "Simulate"]] },
  { name: "Settings", hint: "Models, providers and this world's own settings", pages: [["models", "Models"], ["providers", "Providers"], ["worldsettings", "World"]] },
];
// Addresses of pages that were moved or dropped still open the page that took their place.
const MOVED = { overview: "world", entities: "world", sources: "build", check: "build", vocabulary: "rules", settings: "models" };
const pageOf = (tab) => (views[MOVED[tab] ?? tab] ? (MOVED[tab] ?? tab) : "world");

function drawNav(tab) {
  const group = GROUPS.find((g) => g.pages.some(([id]) => id === tab)) ?? GROUPS[0];
  document.getElementById("groups").innerHTML = GROUPS.map((g) => `<button data-tab="${g.pages[0][0]}" title="${esc(g.hint)}" class="${g === group ? "on" : ""}">${g.name}</button>`).join("");
  document.getElementById("tabs").innerHTML = group.pages.length > 1 ? group.pages.map(([id, name]) => `<button data-tab="${id}" class="${id === tab ? "on" : ""}">${name}</button>`).join("") : "";
}

/** The world's counts, in the header of every page. Each one leads to the page that lists it. */
async function drawStats() {
  try {
    const o = await op("overview");
    const n = (x) => Number(x).toLocaleString("en-US");
    document.getElementById("world-name").textContent = o.name;
    document.getElementById("world-stats").innerHTML = `<a data-tab="build">${n(o.totals.sources)} sources</a> · <a data-tab="world">${n(o.totals.entities)} entities</a> · ${n(o.totals.claims)} claims · <a data-tab="timeline">${n(o.totals.events)} events</a> · <a data-tab="build" title="Findings are listed with the step they belong to">${tally(o.counts)}</a>`;
  } catch {
    document.getElementById("world-stats").innerHTML = "";
  }
}

async function show(tab, arg, more) {
  tab = pageOf(tab);
  setAddress(tab, arg, more);
  drawNav(tab);
  drawStats();
  main.onclick = null;
  main.innerHTML = '<span class="muted">Loading…</span>';
  try {
    await views[tab](arg, more);
  } catch (e) {
    main.innerHTML = showError(e);
  }
}

document.addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-tab],[data-entity],[data-source],[data-quote],[data-moment]");
  if (!el) return;
  if (el.dataset.tab) show(el.dataset.tab);
  else if (el.dataset.quote) document.getElementById(`q${el.dataset.quote}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  else if (el.dataset.moment) {
    ui.at = Number(el.dataset.moment);
    show("world");
  } else if (el.dataset.entity) {
    if (document.getElementById("elist")) entityDetail(el.dataset.entity);
    else show("world", el.dataset.entity);
  } else if (el.dataset.source) show("build", el.dataset.source);
});

// On the World page the left and right arrow keys move the time bar by one event.
document.addEventListener("keydown", (ev) => {
  if (!document.getElementById("timebar") || ev.target.closest?.("input,textarea,select") || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key === "ArrowLeft") stepTime("back");
  else if (ev.key === "ArrowRight") stepTime("on");
});
