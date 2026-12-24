// The Rules page: what the world is held to, layer by layer: what kworld always does, what each pack adds,
// what the world sets.
views.rules = async function (pick) {
  const r = await op("rules");
  const layers = r.layers;
  const packs = layers.filter((l) => l.kind === "pack");
  const core = layers.find((l) => l.kind === "core");
  const world = layers.find((l) => l.kind === "world");
  const title = (l) => (l.kind === "world" ? (l.name ?? l.id) : l.id);
  const kind = (l) => (l.kind === "core" ? "built in" : l.kind === "world" ? "world.yaml" : l.learned ? "learned from sources" : l.builtIn ? "pack, ships with kworld" : "pack of this world");
  const size = (l) => (l.kind === "core" ? `${l.principles.length} fixed behaviours, ${l.checks.length} checks` : l.kind === "world" ? `${l.settings.length} rule changes, ${l.ranking.length} ranked sources` : l.learned ? `${l.types.length + l.eventTypes.length + l.props.length} words, ${plural(l.calendars.length, "calendar")}, ${plural(l.ways.length, "statement")} of how the world works, ${l.actions.length + l.processes.length} for a run` : `${l.types.length + l.eventTypes.length + l.props.length} words, ${l.constraints.length} rules, ${l.actions.length + l.processes.length + l.policies.length + l.resolvers.length} for a run`);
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
    // For what the sources taught: the sources that declare it. The first one is where the world learned it.
    const taught = (x) => (x.from ? `<span class="small muted" title="${esc(x.from.join(", "))}">from ${esc(x.from[0])}${x.from.length > 1 ? ` and ${x.from.length - 1} more` : ""}</span> ` : "");
    const where = (x) => taught(x) + (layer ? `${x.replaces ? `<span class="tag">replaces the one from ${esc(x.replaces)}</span>` : ""}${x.replacedBy ? `<span class="tag warning">replaced by ${esc(x.replacedBy)}</span>` : ""}` : x.from ? "" : `<span class="tag">${esc(x.layer)}</span>`);
    const gone = (x) => (x.replacedBy ? ' class="gone"' : "");
    const table = (rows) => (rows.length ? `<table>${rows.join("")}</table>` : "");
    const part = (name, hint, html) => (html ? `<h3>${name}${hint ? ` <span class="small">${hint}</span>` : ""}</h3>${html}` : "");
    const group = (name, hint, parts) => (parts.join("") ? `<section class="rgroup"><h2>${name} <span class="muted small">${hint}</span></h2>${parts.join("")}</section>` : "");
    const changed = new Set(world.settings.map((s) => s.id));

    const types = from("types");
    const eventTypes = from("eventTypes");
    const props = from("props");
    const rules = from("constraints");
    const actions = from("actions");
    const resolvers = from("resolvers");
    const settledBy = new Map(packs.flatMap((l) => l.resolvers.filter((x) => !x.replacedBy).map((x) => [x.id, `${x.name} (${l.id})`])));
    const calendars = layer ? from("calendars") : world.calendars;

    const vocabulary = group("Vocabulary", "the words sources are written in. The ingest model is given them, and declares a new one when a text needs it.", [
      part("Entity types", "", table(types.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small muted">${x.is ? `a kind of ${esc(x.is)}. ` : ""}${esc(x.summary)}</td><td>${where(x)}</td></tr>`))),
      part("Properties", "", props.length ? `<table><tr><th>Name</th><th>Value</th><th>On</th><th></th><th></th></tr>${props.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">${esc(x.value)}${x.many ? ", many" : ""}</td><td class="small">${esc(x.on === "*" ? "any" : x.on.join(", "))}</td><td class="small muted">${esc(x.summary)}</td><td>${where(x)}</td></tr>`).join("")}</table>` : ""),
      part("Event types", "", groupBy(eventTypes, (x) => x.layer).map(([id, xs]) => `<div class="chips">${layer ? "" : `<span class="small muted">${esc(id)}</span> `}${xs.map((x) => `<span class="tag${x.replacedBy ? " gone" : ""}" title="${esc(x.summary ?? "")}">${esc(x.id)}</span>`).join("")}</div>`).join("")),
      part("Calendars", layer ? "" : `tried in this order when a date names none: ${esc(world.calendarOrder.join(", ") || "any")}${world.display ? `; dates are shown in ${esc(world.display)}` : ""}`, calendars.length ? `<div class="chips">${calendars.map((c) => `<span class="tag">${esc(c.id)}: ${esc(c.kindOf)}</span>`).join("")}</div>` : ""),
      part("Kinds of calendar", "code that reads and writes dates", layer?.calendarKinds?.length ? `<div class="chips">${layer.calendarKinds.map((k) => `<span class="tag">${esc(k)}</span>`).join("")}</div>` : ""),
    ]);
    const ways = group("How this world works", "what the sources have shown, in words. The models that extract, judge and run are given these; a later source can sharpen one.", [
      table(from("ways").map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td>${esc(x.text)}</td><td class="nowrap">${where(x)}</td></tr>`)),
    ]);
    const builtIn = `<table>${core.checks.map((c) => `<tr><td class="mono">${esc(c.id)}</td><td class="small">${esc(c.summary)}</td></tr>`).join("")}</table>`;
    const checks = group("Checks", "run on every source that is added and on every outcome of a run.", [
      !layer ? part("Built into kworld", "", `<details><summary>${core.checks.length} checks that are always on</summary>${builtIn}</details>`) : "",
      part("Rules", "", table(rules.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">${x.enabled ? esc(x.severity) : '<span class="muted">off</span>'}${changed.has(x.id) ? ' <span class="tag">set by this world</span>' : ""}</td><td class="small">${esc(x.summary)}</td><td>${where(x)}</td></tr>`))),
    ]);
    const run = group("Run", "what moves the world forward when it runs by itself. Code settles what has code; what a source taught is settled by a model that follows its words.", [
      part("Actions", "what a character can choose", table(actions.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}(${esc(Object.keys(x.params).join(", "))})</td><td class="small">${esc(x.summary)}</td><td class="small muted">${x.how && !settledBy.has(x.id) ? `the referee model settles it: ${esc(x.how)}` : layer ? "" : `outcome by ${esc(settledBy.get(x.id) ?? "the action itself")}`}</td><td>${where(x)}</td></tr>`))),
      layer ? part("Resolvers", "code that works out the outcome of an action", table(resolvers.map((x) => `<tr${gone(x)}><td class="mono">${esc(x.name)}</td><td class="small">decides the outcome of <span class="mono">${esc(x.id)}</span></td><td>${where(x)}</td></tr>`))) : "",
      part("Processes", "happen by themselves as time passes", table(from("processes").map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">every ${esc(x.every)}</td><td class="small">${esc(x.summary)}${x.how ? `<div class="muted">the referee model settles it: ${esc(x.how)}</div>` : ""}</td><td>${where(x)}</td></tr>`))),
      part("Agent policies", "scripts that choose for a character", table(from("policies").map((x) => `<tr${gone(x)}><td class="mono">${esc(x.id)}</td><td class="small">${esc(x.summary)}${world.run.policy === x.id ? ' <span class="tag">used by this world</span>' : ""}</td><td>${where(x)}</td></tr>`))),
    ]);
    const fixed = `<ul class="plain">${core.principles.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`;
    const own = `<table class="facts">
      <tr><th>Packs, in load order</th><td>${world.packs.map((p) => `<span class="mono">${esc(p)}</span>${world.trust.includes(p) ? ' <span class="tag">its code is trusted</span>' : ""}`).join(", ") || '<span class="muted">none</span>'}</td></tr>
      <tr><th>Source ranking</th><td>${world.ranking.length ? `${world.ranking.map((s) => `<span class="mono">${esc(s)}</span>`).join(" › ")} <span class="small muted">when sources disagree and no decision says otherwise, the one further left wins</span>` : '<span class="muted">none: sources rank the same</span>'}</td></tr>
      <tr><th>Calendars</th><td>${world.calendars.map((c) => `<span class="mono">${esc(c.id)}</span>`).join(", ")}${world.calendarOrder.length ? ` <span class="small muted">tried in the order ${esc(world.calendarOrder.join(", "))}${world.display ? `; shown in ${esc(world.display)}` : ""}</span>` : ""}</td></tr>
      <tr><th>Rule changes</th><td>${world.settings.length ? world.settings.map((s) => `<div><span class="mono">${esc(s.id)}</span> ${esc(s.setting === false ? "off" : s.setting === true ? "on" : JSON.stringify(s.setting))}${s.known ? "" : ' <span class="warning small">no loaded pack has a rule with this id</span>'}</div>`).join("") : '<span class="muted">none: every rule runs as its pack defines it</span>'}</td></tr>
      <tr><th>Run</th><td>${world.run.start ? `starts at ${esc(world.run.start)}` : '<span class="muted">no start set</span>'}${world.run.step ? `, ${esc(world.run.step)} axis units a step` : ""}${world.run.policy ? `, characters follow <span class="mono">${esc(world.run.policy)}</span>` : ""}${world.run.agents?.provider === "model" ? ", decided by the agent model" : ""}${Object.entries(world.run.budget ?? {}).map(([k, v]) => `, ${esc(k)} ${esc(v)}`).join("")}</td></tr>
      <tr><th>Data</th><td>${world.language ? `language ${esc(world.language)}` : '<span class="muted">no language set</span>'}${world.license ? `, licence ${esc(world.license)}` : ""}</td></tr></table>`;

    const head = layer
      ? `<h2>${esc(title(layer))} <span class="tag">${esc(kind(layer))}</span></h2><p class="muted">${esc(layer.summary)}</p>`
      : `<h2>In effect <span class="muted small">every layer loaded, with the layer each definition comes from</span></h2>`;
    const body = !layer
      ? `<section class="rgroup"><h2>Always <span class="muted small">how kworld builds any world</span></h2><details><summary>${core.principles.length} fixed behaviours</summary>${fixed}</details></section>${vocabulary}${ways}${checks}${run}<section class="rgroup"><h2>This world's settings <span class="muted small">world.yaml</span></h2>${own}</section>`
      : layer.kind === "core"
        ? `<section class="rgroup"><h2>How every world is built <span class="muted small">fixed behaviour</span></h2>${fixed}</section><section class="rgroup"><h2>Always checked <span class="muted small">${core.checks.length} checks no world can switch off</span></h2>${builtIn}</section>`
        : layer.kind === "world"
          ? `<section class="rgroup">${own}</section>`
          : `${vocabulary}${ways}${checks}${run}` || '<p class="muted">This pack defines nothing.</p>';
    document.getElementById("rules").innerHTML = head + body;
  };
  main.onclick = (ev) => {
    const el = ev.target.closest("[data-layer]");
    if (el) draw(el.dataset.layer);
  };
  draw(layers[Number(pick)] && pick !== undefined && pick !== "" ? String(pick) : "");
};
