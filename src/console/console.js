// The kworld console: a plain page that drives the same operations as the CLI.
// No build step and no framework; every page is a function that fills <main>.
// This file is the shell: the calls to the server, the helpers every page uses,
// the navigation and the world picker. world.js, build.js, rules.js, run.js and
// settings.js hold the pages.

const main = document.getElementById("main");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const h = (strings, ...values) => strings.reduce((out, s, i) => out + s + (i < values.length ? (Array.isArray(values[i]) ? values[i].join("") : (values[i] ?? "")) : ""), "");
// "2 errors, 0 warnings, 5 notes": a count is coloured only when there is something to look at.
const tally = (c) => `<span class="${c.error ? "error" : "ok"}">${c.error} errors</span>, <span class="${c.warning ? "warning" : "muted"}">${c.warning} warnings</span>, ${c.info} notes`;

// The world is picked in the page address (?world=name). Without one the published page picks an example (boot).
let WORLD = new URLSearchParams(location.search).get("world");

// Behind `kworld serve` the operations run in that program. The page is served with a token; every call sends it back.
function server() {
  const token = document.querySelector('meta[name="kworld-token"]').content;
  const url = (path, world, params = {}) => {
    const q = new URLSearchParams(params);
    if (world) q.set("world", world);
    return `${path}${[...q].length ? `?${q}` : ""}`;
  };
  const call = async (path, world, body) => {
    const res = await fetch(url(path, world), { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-kworld-token": token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const out = await res.json();
    if (out.error) throw Object.assign(new Error(out.error.message), out.error);
    return out.result;
  };
  return {
    worlds: () => call("/api/worlds"),
    op: (name, world, input) => call(`/api/op/${name}`, world, input),
    control: (id, action) => call("/api/run/control", null, { id, action }),
    stream(name, world, params, on) {
      const source = new EventSource(url(`/api/stream/${name}`, world, { ...params, token }));
      for (const [event, handler] of Object.entries(on)) source.addEventListener(event, (ev) => handler(JSON.parse(ev.data)));
      const end = () => source.close();
      source.addEventListener("done", end);
      source.addEventListener("failed", end);
      source.onerror = end;
    },
  };
}
// The published page has no server: it carries the operations itself (engine.js sets window.kworld) and runs them here.
const inPage = !!window.kworld;
const backend = window.kworld ?? server();
const op = (name, input = {}) => backend.op(name, WORLD, input);
/** Runs an operation that reports progress as it goes. `on` maps event names to handlers. */
const stream = (name, params, on) => backend.stream(name, WORLD, params, on);

// A failure for want of a provider, a key or a model leads to where that is set up.
const setupLink = (e) => (/^llm\.(no_model|bad_model|unknown_provider)$/.test(e.code ?? "") ? ' <a data-tab="models">Choose a model</a>' : /^llm\.(no_key|bad_key)$/.test(e.code) ? ' <a data-tab="providers">Set up the provider</a>' : "");
const showError = (e) => h`<div class="panel error"><b>${esc(e.code ?? "error")}</b>: ${esc(e.message)}${e.hint ? `<div class="muted">${esc(e.hint)}${setupLink(e)}</div>` : ""}</div>`;
const diag = (d) => h`<div class="diag"><span class="${d.severity}">${d.severity}</span> <span class="mono">${esc(d.code)}</span>
  ${d.file ? `<span class="mono muted">${esc(d.file)}${d.line ? `:${d.line}` : ""}</span>` : ""}
  <div>${esc(d.message)}</div>
  ${d.evidence?.length ? `<div class="small muted">evidence: ${esc(d.evidence.join(", "))}</div>` : ""}
  ${d.fix ? `<div class="small muted">fix: ${esc(d.fix)}</div>` : ""}</div>`;
const entityLink = (id, label) => `<a data-entity="${esc(id)}">${esc(label ?? id)}</a>`;
const sourceLink = (id) => `<a data-source="${esc(id)}" class="mono small">${esc(id)}</a>`;
// One change an event made, in a few words: "刘备.office = 平原相".
const changeText = (c) => `${c.name}.${c.prop} ${c.op === "end" ? "ends" : `${c.op === "add" ? "+=" : "="} ${c.text ?? ""}`}`;
const valueCell = (c) => (c.value && typeof c.value === "object" ? entityLink(c.value.ref, c.text) : esc(c.text));

const byId = (id) => document.getElementById(id);
// Tokens of one call or of many: "9,150 tokens in (1,536 cached), 5,826 out (460 thinking)".
const spendLine = (s) => {
  const n = (x) => Number(x).toLocaleString("en-US");
  return `${n(s.input)} tokens in${s.cached ? ` (${n(s.cached)} cached)` : ""}, ${n(s.output)} out${s.reasoning ? ` (${n(s.reasoning)} thinking)` : ""}`;
};

const groupBy = (items, key) => {
  const groups = new Map();
  for (const x of items) (groups.get(key(x)) ?? groups.set(key(x), []).get(key(x))).push(x);
  return [...groups];
};

// The pages add themselves here: a page is the view function of the same name.
const views = {};

// What the World pages remember while the console is open, and the Build stage that stays open.
const ui = { provider: null, view: "wiki", depth: 1, together: false, hidden: new Set(), linkify: (text) => esc(text), at: null, events: [], runs: [], marks: new Set(), entity: null, entityName: "", seq: 0, timer: null, stage: null };

// The address keeps the tab, the picked entity or source, and the entity view, so a page can be linked to and reloaded.
const setAddress = (...parts) => history.replaceState(null, "", `#${parts.filter(Boolean).map(encodeURIComponent).join("/")}`);

// The pages, in groups by what they are for. A page is the view function of the same name.
const GROUPS = [
  { name: "World", hint: "Look at the world, at any moment of its timeline", pages: [["world", "Relations"], ["timeline", "Events"]] },
  { name: "Build", hint: "How the world was made from its sources, step by step", pages: [["build", "Steps"], ["activity", "Activity"]] },
  { name: "Rules", hint: "What the world is held to, layer by layer", pages: [["rules", "Rules"]] },
  { name: "Run", hint: "Let the world run and watch every decision", pages: [["run", "Simulate"]] },
  { name: "Settings", hint: "Models and providers", pages: [["providers", "Providers"], ["models", "Models"]] },
];

function drawNav(tab) {
  // The Worlds page is about no world in particular: no group is lit.
  const group = tab === "worlds" ? null : (GROUPS.find((g) => g.pages.some(([id]) => id === tab)) ?? GROUPS[0]);
  document.getElementById("groups").innerHTML = GROUPS.map((g) => `<button data-tab="${g.pages[0][0]}" title="${esc(g.hint)}" class="${g === group ? "on" : ""}">${g.name}</button>`).join("");
  document.getElementById("tabs").innerHTML = group && group.pages.length > 1 ? group.pages.map(([id, name]) => `<button data-tab="${id}" class="${id === tab ? "on" : ""}">${name}</button>`).join("") : "";
}

/** The world's counts, in the header of every page. Each one leads to the page that lists it. */
async function drawStats() {
  try {
    const o = await op("overview");
    const n = (x) => Number(x).toLocaleString("en-US");
    document.title = `${o.name} · kworld`;
    document.getElementById("world-stats").innerHTML = `<a data-tab="build">${n(o.totals.sources)} sources</a> · <a data-tab="world">${n(o.totals.entities)} entities</a> · ${n(o.totals.claims)} claims · <a data-tab="timeline">${n(o.totals.events)} events</a> · <a data-tab="build" title="Findings are listed with the step they belong to">${tally(o.counts)}</a>`;
  } catch {
    document.getElementById("world-stats").innerHTML = "";
  }
}

async function show(tab, arg, more) {
  if (!views[tab]) tab = "world";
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

/** What a world holds, as the rows of its card on the Worlds page. `o` is the result of `overview`. */
function worldInfoHtml(o) {
  const n = (count, one, many = `${one}s`) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
  const kinds = { chapter: ["text", "texts"], wiki: ["wiki page", "wiki pages"], authored: ["file written by hand", "files written by hand"] };
  const built = o.built.map((b) => `${n(b.sources, ...(kinds[b.kind] ?? [b.kind]))} <span class="muted">of ${esc(b.work)}</span>`).join(", ");
  const types = Object.entries(o.entitiesByType).sort((a, b) => b[1] - a[1]).map(([type, count]) => `${count} ${esc(type)}`).join(" · ");
  const l = o.learned;
  const learned = [l.words && n(l.words, "word"), l.calendars && n(l.calendars, "calendar"), l.ways && `${n(l.ways, "statement")} of how it works`, l.actions && n(l.actions, "action"), l.processes && n(l.processes, "process", "processes"), l.infoboxes && `how to read ${n(l.infoboxes, "kind")} of infobox`].filter(Boolean).join(", ");
  const row = (name, html) => (html ? `<tr><th>${name}</th><td>${html}</td></tr>` : "");
  const foot = [o.language, o.license, o.changedAt ? `changed ${String(o.changedAt).slice(0, 10)}` : ""].filter(Boolean).map(esc).join(" · ");
  return `<table class="winfo">
      ${row("Built from", built || '<span class="muted">nothing yet: add a source on its Build page</span>')}
      ${row("Holds", o.totals.entities ? `${n(o.totals.entities, "entity", "entities")}, ${n(o.totals.claims, "fact")}, ${n(o.totals.events, "event")}<div class="small muted">${types}</div>` : "")}
      ${row("Timeline", o.timeline ? (o.timeline.from === o.timeline.to ? esc(o.timeline.from) : `${esc(o.timeline.from)} → ${esc(o.timeline.to)}`) : "")}
      ${row("Learned", learned)}
      ${row("Runs", o.runs ? `${o.runs} saved` : "")}
      ${row("Checks", o.totals.sources ? `<span class="${o.counts.error ? "error" : "ok"}">${n(o.counts.error, "error")}</span>, <span class="${o.counts.warning ? "warning" : ""}">${n(o.counts.warning, "warning")}</span>` : "")}
    </table>${foot ? `<div class="small muted">${foot}</div>` : ""}`;
}

/**
 * Every world with what it holds, and the place to make one: empty, or as a fork of another to experiment on.
 * In the published page this is also where a visitor starts, and where what the browser saved is forgotten again.
 */
views.worlds = async function worlds() {
  const w = await backend.worlds();
  const open = WORLD ?? w.default;
  const published = new Set(w.published ?? []);
  const changed = new Set(w.changed ?? []);
  const field = (label, body, hint) => `<div class="field"><div class="field-name">${label}</div>${body}${hint ? `<div class="small muted">${hint}</div>` : ""}</div>`;
  const card = (x) => {
    const mine = inPage && !published.has(x.dir);
    const tags = [inPage ? (mine ? "yours" : "example") : "", changed.has(x.dir) && !mine ? "changed here" : "", x.dir === open ? "open now" : ""].filter(Boolean);
    return `<div class="panel wcard"><div class="row between"><h2><a href="?world=${encodeURIComponent(x.dir)}#world">${esc(x.name)}</a></h2><span>${tags.map((t) => `<span class="tag">${t}</span>`).join("")}</span></div>
      ${x.summary ? `<div>${esc(x.summary)}</div>` : ""}
      <div class="grow" data-info="${esc(x.dir)}">${x.info ? worldInfoHtml(x.info) : '<span class="small muted">Loading…</span>'}</div>
      <div class="row wacts"><a class="button primary" href="?world=${encodeURIComponent(x.dir)}#world">Open</a><button data-fork="${esc(x.dir)}" title="A new world that starts with everything this one has, to experiment on. This one stays as it is.">Fork</button>
        ${mine ? `<a class="quiet" data-forget="${esc(x.dir)}" data-mine="1">Delete</a>` : changed.has(x.dir) ? `<a class="quiet" data-forget="${esc(x.dir)}" title="Forget what this browser changed in this world: back to the published example">Reset</a>` : ""}</div></div>`;
  };
  main.innerHTML = h`<div class="home">
    <h1>Worlds</h1>
    <p class="lead">kworld builds a world out of sources, such as the chapters of a story or the pages of a wiki. Every fact is kept with where it came from and when it held, so the world can be looked at at any moment of its timeline, checked against its rules, and left to run by itself.</p>
    ${inPage ? '<p class="small muted">This page has no server behind it: everything runs in your browser, and what you add or change is kept in this browser only. The code, a command line and the docs are on <a href="https://github.com/namiwang/kworld">GitHub</a>.</p>' : ""}
    <div class="hcols">
      <div class="wgrid">${w.worlds.map(card)}</div>
      <div class="panel form" id="new"><h2>New world</h2>
        <p class="small muted">A world grows one source at a time. On its Build page you add a text or wiki pages of your own, or pick from the sources the other worlds were built from, in any mix.</p>
        ${field("Start from", `<select id="n-fork"><option value="">Nothing: an empty world</option>${w.worlds.map((x) => `<option value="${esc(x.dir)}">A fork of ${esc(x.name)}</option>`).join("")}</select>`, "A fork starts with everything the other world has: its sources, facts, rules and build history. The original stays as it is.")}
        ${field("Name", '<input id="n-name" placeholder="e.g. My world" />')}
        ${field("Short name", '<input id="n-dir" placeholder="e.g. my-world" />', "Letters, digits and dashes. It names the world's directory and goes into the page address.")}
        <div class="row"><button class="primary" id="n-create">Create</button><span id="n-out" class="small"></span></div></div>
    </div></div>`;
  // What a world holds is asked for when the list did not come with it; each card fills in when its answer is there.
  for (const x of w.worlds.filter((x) => !x.info)) {
    const fill = (html) => document.querySelectorAll("[data-info]").forEach((el) => el.dataset.info === x.dir && (el.innerHTML = html));
    backend.op("overview", x.dir, {}).then((o) => fill(worldInfoHtml(o)), (e) => fill(`<span class="small error">${esc(e.message ?? e)}</span>`));
  }
  setAddress("worlds");
  document.title = "Worlds · kworld";

  // A short name that is free: from the name once it is the user's own, for a fork else from the world forked.
  const taken = new Set(w.worlds.map((x) => x.dir));
  const free = (base) => {
    const plain = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "world";
    for (let n = 1; ; n++) if (!taken.has(n === 1 ? plain : `${plain}-${n}`)) return n === 1 ? plain : `${plain}-${n}`;
  };
  const forkName = (dir) => `${w.worlds.find((x) => x.dir === dir)?.name} (fork)`;
  const suggest = () => {
    if (byId("n-dir").dataset.typed) return;
    const fork = byId("n-fork").value;
    const name = byId("n-name").value.trim();
    const own = /[a-z0-9]/i.test(name) && name !== forkName(fork);
    byId("n-dir").value = own || (name && !fork) ? free(name) : fork ? free(`${fork}-fork`) : "";
  };
  byId("n-name").oninput = suggest;
  byId("n-fork").onchange = suggest;
  byId("n-dir").oninput = () => (byId("n-dir").dataset.typed = "1");
  byId("n-create").onclick = async () => {
    const dir = byId("n-dir").value.trim();
    const fork = byId("n-fork").value;
    byId("n-out").textContent = "Creating…";
    try {
      await op("new", { dir, ...(byId("n-name").value.trim() ? { name: byId("n-name").value.trim() } : {}), ...(fork ? { fork } : { blank: true }) });
      location.href = `?world=${encodeURIComponent(dir)}#build`;
    } catch (e) {
      byId("n-out").innerHTML = `<span class="error">${esc(e.message)}</span>${e.hint ? ` <span class="muted">${esc(e.hint)}</span>` : ""}`;
    }
  };
  main.onclick = async (ev) => {
    const el = ev.target.closest("[data-fork],[data-forget]");
    if (!el) return;
    if (el.dataset.fork) {
      // The form, filled in for a fork of this world: one more press creates it.
      byId("n-fork").value = el.dataset.fork;
      byId("n-name").value = forkName(el.dataset.fork);
      delete byId("n-dir").dataset.typed;
      suggest();
      byId("new").scrollIntoView({ block: "center", behavior: "smooth" });
      byId("n-name").focus();
      return;
    }
    const dir = el.dataset.forget;
    if (!confirm(el.dataset.mine ? `Delete the world "${dir}" from this browser? It is saved nowhere else.` : `Forget every change this browser made to "${dir}"?`)) return;
    await backend.forget(dir);
    // The world that is open may be the one that went.
    if (el.dataset.mine && dir === open) location.href = `${location.pathname}#worlds`;
    else location.reload();
  };
};

/** The world switcher in the header: the worlds, and the way to the page that lists and makes them. */
async function initWorlds() {
  const select = byId("world");
  try {
    const w = await backend.worlds();
    const open = WORLD ?? w.default;
    select.innerHTML = `${w.worlds.map((x) => `<option value="${esc(x.dir)}"${x.dir === open ? " selected" : ""}>${esc(x.name)}</option>`).join("")}<option disabled value="">──────────</option><option value="*">All worlds, new world…</option>`;
    select.onchange = () => {
      if (select.value !== "*") return (location.href = `?world=${encodeURIComponent(select.value)}`);
      select.value = open;
      show("worlds");
    };
  } catch (e) {
    select.innerHTML = "";
  }
}

/** Opens the page the address names. Called once every script has loaded. */
async function boot() {
  // The published page opens on one of its example worlds, another one each visit.
  if (inPage && !WORLD) {
    const { published } = await backend.worlds().catch(() => ({ published: [] }));
    WORLD = published[Math.floor(Math.random() * published.length)] ?? null;
    if (WORLD) history.replaceState(null, "", `?world=${encodeURIComponent(WORLD)}${location.hash}`);
  }
  initWorlds();
  const [tab, arg, third] = location.hash.slice(1).split("/").map(decodeURIComponent);
  if (["wiki", "graph", "data"].includes(third)) ui.view = third;
  show(tab, arg || undefined, third || undefined);
}
