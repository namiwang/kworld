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

// The world is picked in the page address (?world=name).
const WORLD = new URLSearchParams(location.search).get("world");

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

const showError = (e) => h`<div class="panel error"><b>${esc(e.code ?? "error")}</b>: ${esc(e.message)}${e.hint ? `<div class="muted">${esc(e.hint)}</div>` : ""}</div>`;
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
const ui = { view: "wiki", depth: 1, together: false, hidden: new Set(), linkify: (text) => esc(text), at: null, events: [], runs: [], marks: new Set(), entity: null, entityName: "", seq: 0, timer: null, stage: null };

// The address keeps the tab, the picked entity or source, and the entity view, so a page can be linked to and reloaded.
const setAddress = (...parts) => history.replaceState(null, "", `#${parts.filter(Boolean).map(encodeURIComponent).join("/")}`);

// The pages, in groups by what they are for. A page is the view function of the same name.
const GROUPS = [
  { name: "World", hint: "Look at the world, at any moment of its timeline", pages: [["world", "Relations"], ["timeline", "Events"]] },
  { name: "Build", hint: "How the world was made from its sources, step by step", pages: [["build", "Steps"], ["activity", "Activity"]] },
  { name: "Rules", hint: "What the world is held to, layer by layer", pages: [["rules", "Rules"]] },
  { name: "Run", hint: "Let the world run and watch every decision", pages: [["run", "Simulate"]] },
  { name: "Settings", hint: "Models and providers", pages: [["models", "Models"], ["providers", "Providers"]] },
];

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

/** The form that creates a world: empty, or with the setup of another one and its sources waiting to be added. */
views.newworld = async function newWorld() {
  const w = await backend.worlds();
  const field = (label, body, hint) => `<div class="field"><div class="field-name">${label}</div>${body}${hint ? `<div class="small muted">${hint}</div>` : ""}</div>`;
  main.innerHTML = h`<div class="panel form"><h2>New world</h2>
    <p class="small muted">A world grows one source at a time: each source is extracted, checked, its open questions are settled, and the world is updated. The Build page shows every stage.</p>
    ${field("Name", '<input id="n-name" placeholder="e.g. My three kingdoms" />')}
    ${field("Short name", '<input id="n-dir" placeholder="e.g. my3k" />', "Letters, digits and dashes. It names the world's directory and goes into the page address.")}
    ${field(
      "Start with",
      `<select id="n-like"><option value="">Nothing: an empty world</option>${w.worlds.map((x) => `<option value="${esc(x.dir)}">The setup of ${esc(x.name)}, with its sources ready to add</option>`).join("")}</select>`,
      "With the setup of another world you get its rules, calendars and ingest settings and none of its facts. Its sources wait on the Build page: pick one and watch what it adds. A text is read by a model, so that needs a provider with a key (Settings); a wiki page is read by code and needs none.",
    )}
    <div class="row"><button class="primary" id="n-create">Create</button><span id="n-out" class="small"></span></div></div>`;
  // The short name follows the name until it is typed by hand.
  byId("n-name").oninput = () => {
    if (!byId("n-dir").dataset.typed) byId("n-dir").value = byId("n-name").value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  };
  byId("n-dir").oninput = () => (byId("n-dir").dataset.typed = "1");
  byId("n-create").onclick = async () => {
    const dir = byId("n-dir").value.trim();
    const like = byId("n-like").value;
    try {
      await op("new", { dir, name: byId("n-name").value.trim() || dir, ...(like ? { like } : { blank: true }) });
      location.href = `?world=${encodeURIComponent(dir)}#build`;
    } catch (e) {
      byId("n-out").innerHTML = `<span class="error">${esc(e.message)}</span>${e.hint ? ` <span class="muted">${esc(e.hint)}</span>` : ""}`;
    }
  };
};

async function initWorlds() {
  const select = byId("world");
  try {
    const w = await backend.worlds();
    select.innerHTML = w.worlds.map((x) => `<option value="${esc(x.dir)}"${x.dir === (WORLD ?? w.default) ? " selected" : ""}>${esc(x.name)}</option>`).join("");
    select.onchange = () => (location.href = `?world=${encodeURIComponent(select.value)}`);
    byId("new-world").onclick = () => show("newworld");
    if (inPage) {
      // What a visitor adds or changes is kept in this browser only. Forgetting it is the way back.
      const dir = WORLD ?? w.default;
      const mine = !w.published.includes(dir);
      const forget = byId("forget-world");
      byId("about").hidden = forget.hidden = false;
      forget.textContent = mine ? "Delete world" : "Reset";
      forget.title = mine ? "Delete this world from this browser" : "Forget what this browser changed in this world: back to the published example";
      forget.onclick = async () => {
        if (!confirm(mine ? `Delete the world "${dir}" from this browser? It is saved nowhere else.` : `Forget every change this browser made to "${dir}"?`)) return;
        await backend.forget(dir);
        if (mine) location.href = location.pathname;
        else location.reload();
      };
    }
  } catch (e) {
    select.innerHTML = "";
  }
}

/** Opens the page the address names. Called once every script has loaded. */
function boot() {
  initWorlds();
  const [tab, arg, third] = location.hash.slice(1).split("/").map(decodeURIComponent);
  if (["wiki", "graph", "data"].includes(third)) ui.view = third;
  show(tab, arg || undefined, third || undefined);
}
