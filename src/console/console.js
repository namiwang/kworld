// The kworld console: a plain page that drives the same operations as the CLI.
// No build step and no framework; every view is a function that fills <main>.

const main = document.getElementById("main");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const h = (strings, ...values) => strings.reduce((out, s, i) => out + s + (i < values.length ? (Array.isArray(values[i]) ? values[i].join("") : (values[i] ?? "")) : ""), "");

async function op(name, input = {}) {
  const res = await fetch(`/api/op/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const body = await res.json();
  if (body.error) throw Object.assign(new Error(body.error.message), body.error);
  return body.result;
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
  async overview() {
    const o = await op("overview");
    document.getElementById("world-name").textContent = o.name;
    main.innerHTML = h`<div class="panel"><h2>${esc(o.name)} <span class="muted mono">${esc(o.id)}</span></h2>
      <p>${esc(o.summary)}</p>
      <p><span class="stat"><b>${o.totals.sources}</b>sources</span><span class="stat"><b>${o.totals.entities}</b>entities</span>
         <span class="stat"><b>${o.totals.claims}</b>claims</span><span class="stat"><b>${o.totals.events}</b>events</span></p>
      <table>
        <tr><th>Entities</th><td>${esc(Object.entries(o.entitiesByType).map(([k, v]) => `${v} ${k}`).join(", "))}</td></tr>
        <tr><th>Timeline</th><td>${o.timeline ? `${esc(o.timeline.from)} to ${esc(o.timeline.to)}` : "empty"}</td></tr>
        <tr><th>Checks</th><td><span class="error">${o.counts.error} errors</span>, <span class="warning">${o.counts.warning} warnings</span>, ${o.counts.info} notes</td></tr>
        <tr><th>Packs</th><td>${esc(o.packs.join(", "))}</td></tr>
        <tr><th>Calendars</th><td>${esc(o.calendars.join(", "))}</td></tr>
        <tr><th>Run</th><td class="mono">${esc(JSON.stringify(o.run))}</td></tr>
        <tr><th>Models</th><td class="mono">${esc(JSON.stringify(o.models))} <span class="muted">(not called in this version)</span></td></tr>
        <tr><th>Licence</th><td>${esc(o.license)}</td></tr>
      </table></div>`;
  },

  async sources(selected) {
    const list = await op("sources");
    main.innerHTML = h`<div class="cols">
      <div class="panel">
        <h2>Sources</h2>
        <div class="row"><input id="titles" placeholder="Wiki page titles, separated by ;" style="flex:1" /><button class="primary" id="ingest">Ingest</button></div>
        <div class="row"><button id="reextract">Re-extract saved wiki pages</button></div>
        <div id="ingest-out" class="small"></div>
        <div class="list">${list.map((s) => `<div data-source="${esc(s.id)}" class="${s.id === selected ? "on" : ""}">${esc(s.title ?? s.id)}
          <span class="small muted">${s.entities}e ${s.claims}c ${s.events}ev${s.counts.error ? ` <span class="error">${s.counts.error}E</span>` : ""}${s.counts.warning ? ` <span class="warning">${s.counts.warning}W</span>` : ""}</span></div>`)}</div>
      </div>
      <div id="detail" class="muted">Pick a source to see its text next to what was extracted from it.</div></div>`;
    const ingest = async (input) => {
      const out = document.getElementById("ingest-out");
      out.textContent = "Working…";
      try {
        const r = await op("ingest", input);
        out.innerHTML = r.pages.map((p) => (p.error ? `<div class="error">${esc(p.title)}: ${esc(p.error)}</div>` : `<div>${esc(p.title)}: ${esc(p.type)}, ${p.claims} claims, ${p.events} events</div>`)).join("") + r.diagnostics.map(diag).join("") + (r.notIngested.length ? `<div class="muted">Linked but not in the world yet: ${esc(r.notIngested.slice(0, 25).join(", "))}</div>` : "");
        const first = r.pages.find((p) => p.source);
        if (first && r.pages.length === 1) views.sources(first.source);
      } catch (e) {
        out.innerHTML = showError(e);
      }
    };
    document.getElementById("ingest").onclick = () => ingest({ kind: "wiki", targets: document.getElementById("titles").value.split(";").map((t) => t.trim()).filter(Boolean) });
    document.getElementById("reextract").onclick = () => ingest({ kind: "wiki", offline: true });
    if (selected) await sourceDetail(selected);
  },

  async entities(selected) {
    const list = await op("list");
    const types = [...new Set(list.map((e) => e.type))].sort();
    main.innerHTML = h`<div class="cols">
      <div class="panel"><h2>Entities</h2>
        <div class="row"><input id="q" placeholder="Search names" style="flex:1" /><select id="type"><option value="">All</option>${types.map((t) => `<option>${esc(t)}</option>`)}</select></div>
        <div class="list" id="elist"></div></div>
      <div id="detail"></div></div>`;
    ui.linkify = makeLinker(list);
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

  async timeline() {
    const events = await op("events");
    main.innerHTML = h`<div class="panel"><h2>Timeline <span class="muted small">${events.length} events</span></h2>
      <div class="row"><input id="q" placeholder="Filter by title, person or place" style="flex:1" /></div>
      <table id="tl"></table></div>`;
    const draw = () => {
      const q = document.getElementById("q").value.toLowerCase();
      document.getElementById("tl").innerHTML =
        "<tr><th>#</th><th>Date</th><th>Event</th><th>Who</th><th>Where</th><th>Source</th></tr>" +
        events
          .filter((e) => !q || `${e.title} ${e.participants.map((p) => p.name).join(" ")} ${e.place?.name ?? ""}`.toLowerCase().includes(q))
          .map((e) => `<tr><td class="muted">${e.order}</td><td>${esc(e.date)}${e.inferred ? ' <span class="muted small">about</span>' : ""}</td>
            <td>${esc(e.title)} <span class="tag">${esc(e.type)}</span></td>
            <td>${e.participants.map((p) => entityLink(p.id, p.name)).join(", ")}</td><td>${e.place ? entityLink(e.place.id, e.place.name) : ""}</td><td>${sourceLink(e.source)}</td></tr>`)
          .join("");
    };
    document.getElementById("q").oninput = draw;
    draw();
  },

  async check() {
    const [v, review] = await Promise.all([op("validate"), op("review")]);
    const notes = v.diagnostics.filter((d) => d.severity === "info");
    const rest = v.diagnostics.filter((d) => d.severity !== "info");
    main.innerHTML = h`<div class="split">
      <div class="panel"><h2>Check: <span class="error">${v.counts.error} errors</span>, <span class="warning">${v.counts.warning} warnings</span>, ${v.counts.info} notes</h2>
        ${rest.map(diag)}${rest.length ? "" : '<p class="muted">No errors or warnings.</p>'}
        <details><summary class="muted">${notes.length} notes</summary>${notes.slice(0, 300).map(diag)}</details></div>
      <div class="panel"><h2>Review queue</h2>
        <h3>Conflicts between sources (${review.conflicts.length})</h3>${review.conflicts.map(diag)}
        <h3>Unclear names (${review.names.length})</h3>${review.names.map(diag)}
        <h3>Linked but not in the world (${review.notIngested.length})</h3>
        <div class="small">${review.notIngested.slice(0, 80).map((n) => `<span class="tag">${n.links}× ${esc(n.target)}</span>`)}</div></div></div>`;
  },

  async rules() {
    const [r, s] = await Promise.all([op("rules"), op("schema")]);
    main.innerHTML = h`<div class="split">
      <div class="panel"><h2>Rules and mechanics</h2>
        <h3>Rules</h3><table>${[...r.constraints, ...r.judges].map((c) => `<tr><td class="mono">${esc(c.id)}</td><td>${c.enabled ? esc(c.severity) : '<span class="muted">off</span>'}</td><td>${esc(c.kind)}</td><td>${esc(c.summary)}</td></tr>`)}</table>
        <h3>Actions</h3><table>${r.actions.map((a) => `<tr><td class="mono">${esc(a.id)}(${esc(Object.keys(a.params).join(", "))})</td><td>${esc(a.summary)}</td><td class="mono small">${esc(a.resolver)}</td></tr>`)}</table>
        <h3>Processes</h3><table>${r.processes.map((p) => `<tr><td class="mono">${esc(p.id)}</td><td>every ${p.every}</td><td>${esc(p.summary)}</td></tr>`)}</table>
        <h3>Agent policies</h3><table>${r.policies.map((p) => `<tr><td class="mono">${esc(p.id)}</td><td>${esc(p.summary)}</td></tr>`)}</table></div>
      <div class="panel"><h2>Vocabulary</h2>
        <h3>Entity types</h3><div>${Object.entries(s.types).map(([k, v]) => `<span class="tag" title="${esc(v.summary)}">${esc(k)}</span>`)}</div>
        <h3>Event types</h3><div>${Object.keys(s.eventTypes).map((k) => `<span class="tag">${esc(k)}</span>`)}</div>
        <h3>Properties</h3><table>${Object.entries(s.props).map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="small">${esc(v.value)}${v.many ? ", many" : ""}</td><td class="small">${esc(v.on === "*" ? "any" : v.on.join(", "))}</td><td class="small muted">${esc(v.summary)} <span class="tag">${esc(v.pack)}</span></td></tr>`)}</table>
        <h3>Calendars</h3><div>${s.calendars.map((c) => `<span class="tag">${esc(c.id)}: ${esc(c.kind)}</span>`)}</div></div></div>`;
  },

  async run() {
    const o = await op("overview");
    main.innerHTML = h`<div class="panel"><h2>Run the world <span class="muted small">watch only</span></h2>
      <div class="row">Steps <input id="steps" type="number" value="36" style="width:80px" />
        Seed <input id="seed" type="number" value="1" style="width:80px" />
        Start <input id="start" value="${esc(o.run.start ?? "")}" style="width:160px" />
        <button class="primary" id="go">Run</button><span id="status" class="muted"></span></div>
      <p class="small muted">Policy ${esc(o.run.policy ?? "(first available)")}, agents: ${esc(o.run.agents?.provider ?? "scripted")}. The loaded world is not changed; what a run produces is saved as a log under runs/.</p>
      <div class="log" id="log"></div></div>`;
    document.getElementById("go").onclick = () => {
      const log = document.getElementById("log");
      const status = document.getElementById("status");
      log.innerHTML = "";
      status.textContent = "running…";
      const params = new URLSearchParams({ steps: document.getElementById("steps").value, seed: document.getElementById("seed").value });
      if (document.getElementById("start").value) params.set("start", document.getElementById("start").value);
      const stream = new EventSource(`/api/run/stream?${params}`);
      stream.addEventListener("entry", (ev) => {
        const e = JSON.parse(ev.data);
        const line = document.createElement("div");
        const head = `[${String(e.step).padStart(3)}] ${e.date}  `;
        if (e.kind === "event") line.innerHTML = `${esc(head)}${esc(e.title)}${e.reason ? ` <span class="meta">(${esc(e.reason)})</span>` : ""}${e.effects?.length ? `<span class="meta">  → ${esc(e.effects.join("; "))}</span>` : ""}`;
        else if (e.kind === "rejected") {
          line.className = "rejected";
          line.textContent = `${head}REJECTED ${e.actorName ?? ""} ${e.action}: ${(e.diagnostics ?? []).map((d) => d.message).join("; ")}`;
        } else {
          line.className = "meta";
          line.textContent = `${head}${e.kind.toUpperCase()}: ${e.message}`;
        }
        log.appendChild(line);
        log.scrollTop = log.scrollHeight;
      });
      stream.addEventListener("done", (ev) => {
        const d = JSON.parse(ev.data);
        status.textContent = `done: ${d.events} events, ${d.rejected} rejected, saved to ${d.dir}`;
        stream.close();
      });
      stream.addEventListener("failed", (ev) => {
        status.innerHTML = showError(JSON.parse(ev.data));
        stream.close();
      });
      stream.onerror = () => stream.close();
    };
  },
};

async function sourceDetail(id) {
  const detail = document.getElementById("detail");
  const s = await op("source", { id });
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
  detail.className = "";
  detail.innerHTML = h`<div class="panel" style="margin-bottom:16px"><h2>${esc(s.source.title ?? s.source.id)} <span class="mono muted small">${esc(s.source.id)}</span></h2>
      <div class="small muted">${esc(s.source.kind)}${s.source.url ? ` · <a href="${esc(s.source.url)}" target="_blank" rel="noopener">${esc(s.source.url)}</a>` : ""}${s.source.license ? ` · ${esc(s.source.license)}` : ""}
        ${s.source.wasAttributedTo ? ` · extracted by ${esc(s.source.wasAttributedTo)}` : ""}${s.source.wasGeneratedBy ? ` · ${esc(s.source.wasGeneratedBy)}` : ""} · claims file ${esc(s.source.file)}</div>
      ${s.diagnostics.map(diag)}</div>
    <div class="split">
      <div class="panel"><h2>Source text</h2><div class="text" id="stext">${text || '<span class="muted">This source has no text on disk.</span>'}</div></div>
      <div class="panel"><h2>Extracted</h2>
        <h3>Names (${s.decisions.length})</h3>
        <table>${s.decisions.map((d) => `<tr><td>${esc(d.key)}</td><td>${entityLink(d.entity)}</td><td class="small ${d.how === "ambiguous name" ? "warning" : "muted"}">${esc(d.how)}${d.detail ? `: ${esc(d.detail)}` : ""}</td></tr>`)}</table>
        <h3>Events (${s.events.length})</h3>
        <table>${s.events.map((e) => `<tr><td class="small">${esc(e.date)}${e.inferred ? ' <span class="muted">about</span>' : ""}</td><td>${esc(e.title)}${jump(e.quote)}<div class="small muted">${esc(e.effects.join("; "))}</div></td></tr>`)}</table>
        <h3>Claims (${s.claims.length})</h3>
        <table>${s.claims.map((c) => `<tr><td>${entityLink(c.subject)}</td><td class="mono small">${esc(c.prop)}</td><td>${valueCell(c)}${c.rank !== "normal" ? `<span class="tag">${esc(c.rank)}</span>` : ""}${c.startedBy ? "" : jump(c.quote)}</td></tr>`)}</table>
        ${s.dangling.length ? `<h3>Links to things not in the world (${s.dangling.length})</h3><div class="small">${[...new Set(s.dangling.map((d) => d.target))].map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}
      </div></div>`;
}

// ---- entities: three views of the same card ----

// What the entity pane remembers while the page is open.
const ui = { view: "wiki", depth: 1, together: false, hidden: new Set(), linkify: (text) => esc(text) };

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
    <aside class="infobox"><div class="infobox-title">${esc(c.entity.names[0])}</div><div class="small muted">${esc(c.entity.type)}${c.at ? `, as of ${esc(c.at)}` : ""}</div>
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
function graphSvg(g, hidden) {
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
    return `<g class="gn k${kindOf(n.type)}${n.id === g.center ? " center" : ""}" data-entity="${esc(n.id)}"><title>${esc(`${n.name} · ${n.type} · linked to ${n.degree}`)}</title>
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
  return { svg, nodes: nodes.length, pairs: list.length };
}

/** Fills `target` with the graph around `id` (or of the whole world) and its controls. */
async function graphPanel(target, id, at) {
  let g;
  try {
    g = await op("graph", { ...(id ? { id, depth: ui.depth } : {}), ...(at ? { at } : {}), ...(ui.together ? { together: id ? 2 : 3 } : {}), limit: id ? 60 : 80 });
  } catch (e) {
    target.innerHTML = showError(e);
    return;
  }
  const props = groupBy(g.edges, (e) => e.prop).map(([prop, es]) => [prop, es.length]).sort((a, b) => b[1] - a[1]);
  const kinds = [...new Set(g.nodes.map((n) => kindOf(n.type)))].sort();
  const draw = () => {
    const out = graphSvg(g, ui.hidden);
    target.innerHTML = h`<div class="row">
        ${id ? `Steps <span class="seg" id="gdepth">${[1, 2, 3].map((d) => `<button data-depth="${d}" class="${d === ui.depth ? "on" : ""}">${d}</button>`).join("")}</span>` : ""}
        <label><input type="checkbox" id="gtogether" ${ui.together ? "checked" : ""} /> Also link those who share events</label>
        <button id="gfit">Fit</button>
        <span class="muted small">${out.nodes} entities, ${out.pairs} links${g.omitted ? `; ${g.omitted} more within reach are not shown` : ""}. Scroll to zoom, drag to move, click a node to open it.</span></div>
      <div class="row small" id="gprops">Relations: ${props.map(([prop, n]) => `<button class="chip${ui.hidden.has(prop) ? " off" : ""}" data-gprop="${esc(prop)}">${esc(prop === TOGETHER ? "shared events" : label(prop))} <span class="muted">${n}</span></button>`)}</div>
      <div class="graph">${out.svg}</div>
      <div class="row small legend">${kinds.map((k) => `<span><svg class="gn k${k}" viewBox="-10 -10 20 20" width="14" height="14">${shape(k, 0, 0, 7)}</svg> ${esc(KINDS[k] ?? "Other")}</span>`)}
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
      graphPanel(target, id, at);
    };
    document.getElementById("gtogether").onchange = (ev) => {
      ui.together = ev.target.checked;
      graphPanel(target, id, at);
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
  detail.innerHTML = '<div class="panel"><h2>Relations in this world <span class="muted small">the best-connected entities; pick one on the left for its own page</span></h2><div id="eview"></div></div>';
  await graphPanel(document.getElementById("eview"), undefined, undefined);
}

async function entityDetail(id, at) {
  const detail = document.getElementById("detail");
  let c;
  try {
    c = await op("show", at ? { id, at } : { id });
  } catch (e) {
    detail.innerHTML = showError(e);
    return;
  }
  for (const d of document.querySelectorAll("#elist [data-entity]")) d.classList.toggle("on", d.dataset.entity === c.entity.id);
  detail.className = "";
  detail.innerHTML = h`<div class="panel"><h2>${esc(c.entity.names[0])} <span class="tag">${esc(c.entity.type)}</span> <span class="mono muted small">${esc(c.entity.id)}</span></h2>
      ${c.entity.names.length > 1 ? `<div class="muted">Also called: ${esc(c.entity.names.slice(1).join(", "))}</div>` : ""}
      <div class="row" style="margin-top:8px"><span class="seg" id="eviews">${[["wiki", "Wiki"], ["graph", "Graph"], ["data", "Data"]].map(([v, name]) => `<button data-view="${v}" class="${v === ui.view ? "on" : ""}">${name}</button>`)}</span>
        State as of <input id="at" placeholder="a date, e.g. ${esc(c.events[0]?.dateText ?? c.events[0]?.date ?? "2287")}" value="${esc(at ?? "")}" /><button id="at-go">Show</button><span class="muted small">empty = latest</span></div>
      <div id="eview"></div></div>`;
  const body = document.getElementById("eview");
  const draw = async () => {
    setAddress("entities", c.entity.id, ui.view);
    if (ui.view === "graph") await graphPanel(body, c.entity.id, at);
    else body.innerHTML = ui.view === "data" ? dataView(c) : wikiView(c);
  };
  document.getElementById("eviews").onclick = (ev) => {
    const b = ev.target.closest("[data-view]");
    if (!b) return;
    ui.view = b.dataset.view;
    for (const x of document.querySelectorAll("#eviews button")) x.classList.toggle("on", x === b);
    draw();
  };
  const go = () => entityDetail(id, document.getElementById("at").value.trim() || undefined);
  document.getElementById("at-go").onclick = go;
  document.getElementById("at").onkeydown = (ev) => ev.key === "Enter" && go();
  await draw();
}

// The address keeps the tab, the picked entity or source, and the entity view, so a page can be linked to and reloaded.
const here = typeof location === "undefined" ? null : location;
const setAddress = (...parts) => here && history.replaceState(null, "", `#${parts.filter(Boolean).map(encodeURIComponent).join("/")}`);

async function show(tab, arg) {
  setAddress(tab, arg);
  for (const b of document.querySelectorAll("#tabs button")) b.classList.toggle("on", b.dataset.tab === tab);
  main.innerHTML = '<span class="muted">Loading…</span>';
  try {
    await views[tab](arg);
  } catch (e) {
    main.innerHTML = showError(e);
  }
}

document.addEventListener("click", (ev) => {
  const el = ev.target.closest("[data-tab],[data-entity],[data-source],[data-quote]");
  if (!el) return;
  if (el.dataset.tab) show(el.dataset.tab);
  else if (el.dataset.quote) document.getElementById(`q${el.dataset.quote}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  else if (el.dataset.entity) {
    if (document.getElementById("elist")) entityDetail(el.dataset.entity);
    else show("entities", el.dataset.entity);
  } else if (el.dataset.source) {
    if (document.getElementById("titles")) {
      for (const d of document.querySelectorAll(".list [data-source]")) d.classList.toggle("on", d.dataset.source === el.dataset.source);
      setAddress("sources", el.dataset.source);
      sourceDetail(el.dataset.source);
    } else show("sources", el.dataset.source);
  }
});

const [tab, arg, view] = (here?.hash.slice(1) ?? "").split("/").map(decodeURIComponent);
if (["wiki", "graph", "data"].includes(view)) ui.view = view;
show(views[tab] ? tab : "overview", arg || undefined);
