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
      <div id="detail" class="muted">Pick an entity.</div></div>`;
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

async function entityDetail(id, at) {
  const detail = document.getElementById("detail");
  let c;
  try {
    c = await op("show", at ? { id, at } : { id });
  } catch (e) {
    detail.innerHTML = showError(e);
    return;
  }
  const claimRow = (x) => `<tr><td class="mono small">${esc(x.prop)}</td><td>${valueCell(x)}${x.rank !== "normal" ? `<span class="tag">${esc(x.rank)}</span>` : ""}${x.status !== "source" ? `<span class="tag">${esc(x.status)}</span>` : ""}</td>
    <td class="small muted">${esc(x.from ?? "")}${x.to ? ` to ${esc(x.to)}` : ""}</td><td>${sourceLink(x.source)}</td><td class="small muted">${esc(x.quote ?? "")}</td></tr>`;
  detail.className = "";
  detail.innerHTML = h`<div class="panel"><h2>${esc(c.entity.names[0])} <span class="tag">${esc(c.entity.type)}</span> <span class="mono muted small">${esc(c.entity.id)}</span></h2>
      ${c.entity.names.length > 1 ? `<div class="muted">Also called: ${esc(c.entity.names.slice(1).join(", "))}</div>` : ""}
      <p>${esc(c.entity.summary)}</p>
      <div class="row">State as of <input id="at" placeholder="a date, e.g. ${esc(c.events[0]?.dateText ?? c.events[0]?.date ?? "2287")}" value="${esc(at ?? "")}" /><button id="at-go">Show</button><span class="muted small">empty = latest</span></div>
      <h3>State</h3><table>${c.state.map(claimRow)}</table>
      ${c.past.length ? `<h3>Earlier</h3><table>${c.past.map(claimRow)}</table>` : ""}
      ${c.referrers.length ? `<h3>Pointed at by</h3><div>${c.referrers.map((r) => `${entityLink(r.id, r.name)} <span class="small muted">${esc(r.prop)}</span>`).join(" · ")}</div>` : ""}
      <h3>Events (${c.events.length})</h3><table>${c.events.map((e) => `<tr><td class="small">${esc(e.date)}${e.inferred ? ' <span class="muted">about</span>' : ""}</td><td>${esc(e.title)}</td><td>${sourceLink(e.source)}</td></tr>`)}</table>
      ${Object.keys(c.entity.payload).length ? `<h3>Other data from sources</h3><div class="mono">${esc(JSON.stringify(c.entity.payload, null, 1))}</div>` : ""}</div>`;
  document.getElementById("at-go").onclick = () => entityDetail(id, document.getElementById("at").value.trim() || undefined);
}

async function show(tab, arg) {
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
      sourceDetail(el.dataset.source);
    } else show("sources", el.dataset.source);
  }
});

show("overview");
