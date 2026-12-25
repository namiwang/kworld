// The Settings page: the user's connections, and which one each job of the open world uses.
// A provider is somebody else's service; a connection is what the user saved to call one of
// its models: the provider, their key, the model. What else world.yaml says is the last layer of the Rules page.

// The jobs a model does, in the order a world meets them.
const JOBS = [
  ["ingest", "Ingest", "reads a source and writes its claims"],
  ["judge", "Judge", "settles what a source leaves open, and referees a run"],
  ["agent", "Agent", "decides what a character does in a run"],
];

const failText = (e) => `<span class="error">${esc(e.message)}</span>${e.hint ? ` <span class="muted">${esc(e.hint)}</span>` : ""}`;

/** `edit` is the name of a connection to put into the form; `test` is one to try at once (the one just saved). */
views.settings = async function settingsView(edit, test) {
  const [m, o] = await Promise.all([op("connections"), op("overview")]);
  setAddress("settings");
  const editing = m.connections.find((c) => c.name === edit);
  const picked = editing ? (editing.provider ?? "other") : m.providers[0].id;
  const option = (value, text, on) => `<option value="${esc(value)}"${on ? " selected" : ""}>${esc(text)}</option>`;
  const row = (c) => `<div class="conn" data-name="${esc(c.name)}"><b class="mono">${esc(c.name)}</b>
      ${c.default ? '<span class="pill ok">default</span>' : ""}
      <span class="small state">${c.problem ? `<span class="error">${esc(c.problem)}</span>` : c.ready ? "" : '<span class="warning">no key</span>'}</span>
      <span class="acts small">${c.default ? "" : "<a data-act=\"default\">Make default</a>"}<a data-act="test" title="Sends one tiny request">Test</a><a data-act="edit" title="Change its key or its model">Change</a><a data-act="drop">Remove</a></span></div>`;
  // With one connection there is nothing to choose; with more, each job of this world can have its own.
  const jobs =
    m.connections.length < 2 && !m.jobs.some((j) => j.own)
      ? m.connections.length
        ? `<p class="small muted">Every job in ${esc(o.name)} uses <span class="mono">${esc(m.connections[0].name)}</span>. With a second connection, each job can have its own.</p>`
        : ""
      : `<div class="panel"><h2>In this world <span class="muted small">${esc(o.name)}</span></h2>
          <p class="small muted">A model does three jobs. Each uses your default connection unless you pick another here; the pick is saved with the world.</p>
          ${JOBS.map(([role, name, does]) => {
            const j = m.jobs.find((x) => x.role === role);
            const missing = j.own && j.own !== j.uses;
            return `<div class="job"><div><b>${name}</b> <span class="small muted">${does}</span></div>
              <select data-job="${role}">${option("", `Default${j.own ? "" : `: ${j.uses ?? "none"}`}`, !j.own)}${m.connections.map((c) => option(c.name, c.name, j.own === c.name)).join("")}${missing ? option(j.own, `${j.own} (not among yours: the default is used)`, true) : ""}</select></div>`;
          }).join("")}</div>`;
  main.innerHTML = h`<div class="narrow-page"><div class="panel"><h2>Connections</h2>
    <p class="small muted">A connection is one model kworld can call for you: a provider, your key for it, and one of its models. ${inPage ? "It is kept in this browser, and a call goes from this page straight to the provider." : `It is kept in <span class="mono">${esc(m.configFile)}</span>, readable only by you.`} A key is never shown again and never written into a world.</p>
    <div id="conns">${m.connections.map(row).join("")}</div>
    <h3>${editing ? `Change ${esc(editing.name)}` : m.connections.length ? "Add a connection" : "Add your first connection"}</h3>
    <div class="fields">
      <label>Provider<select id="c-provider">${m.providers.map((p) => option(p.id, p.name, p.id === picked)).join("")}${option("other", "Another host…", picked === "other")}</select></label>
      <label class="own">Protocol<select id="c-protocol">${m.protocols.map((x) => option(x, x === "openai" ? "openai (chat completions)" : "anthropic (Messages API)", x === (editing?.protocol ?? "openai"))).join("")}</select></label>
      <label class="own grow">Base URL<input id="c-url" value="${esc(editing && !editing.provider ? editing.baseUrl : "")}" placeholder="https://example.com/v1" /></label>
      <label class="grow">API key<input type="password" id="c-key" autocomplete="off" /></label>
    </div>
    <div class="small" id="c-about"></div>
    <div class="fields">
      <label class="grow">Model<input id="c-model" list="c-models" value="${esc(editing?.model ?? "")}" placeholder="The model's id at that provider" autocomplete="off" /></label>
      <label>Thinking<select id="c-effort">${option("default", "default", !editing?.effort)}${m.efforts.map((x) => option(x, x, editing?.effort === x)).join("")}</select></label>
    </div>
    <datalist id="c-models"></datalist>
    <div class="small muted" id="c-listed"></div>
    <div class="row"><button class="primary" id="c-save">Save</button>${editing ? '<button id="c-cancel">Cancel</button>' : ""}<span id="c-out" class="small"></span></div>
    </div>${jobs}</div>`;

  const where = () => ({ provider: byId("c-provider").value, url: byId("c-url").value, protocol: byId("c-protocol").value, ...(byId("c-key").value.trim() ? { key: byId("c-key").value.trim() } : {}) });
  /** What the form says about the picked provider, and the provider's own list of models once it can be asked. */
  let asked = 0;
  const provider = async () => {
    const id = byId("c-provider").value;
    const p = m.providers.find((x) => x.id === id);
    const saved = m.connections.some((c) => c.provider === (p ? id : null) && c.keySet && (p || c.baseUrl === byId("c-url").value.trim().replace(/\/+$/, "")));
    for (const el of main.querySelectorAll(".own")) el.hidden = !!p;
    byId("c-key").placeholder = saved ? "Saved already. Type a new one to replace it" : p && !p.needsKey ? "None needed" : p ? "Paste your key" : "Leave empty if the host needs none";
    byId("c-about").innerHTML = p
      ? `${p.keys ? `<a href="${esc(p.keys)}" target="_blank" rel="noopener">Get a key ↗</a> ` : ""}${p.web && inPage ? `<span class="warning">${esc(p.web)}</span>` : ""}`
      : `<span class="muted">Any host that speaks one of the two protocols: a gateway, a proxy, another vendor.${inPage ? " It must accept calls that come from a web page." : ""} The base URL ends before <span class="mono">/chat/completions</span> (openai) or before <span class="mono">/v1/messages</span> (anthropic).</span>`;
    const listed = byId("c-listed");
    byId("c-models").innerHTML = listed.innerHTML = "";
    if (p ? p.needsKey && !saved && !byId("c-key").value.trim() : !byId("c-url").value.trim()) return;
    const mine = ++asked;
    try {
      const { models } = await op("listmodels", where());
      if (mine !== asked) return;
      byId("c-models").innerHTML = models.map((x) => `<option value="${esc(x)}"></option>`).join("");
      listed.innerHTML = `${esc(p?.name ?? "The host")} lists ${models.length} models: type to pick one.`;
    } catch (e) {
      if (mine === asked) listed.innerHTML = /^llm\.(bad_key|no_key)$/.test(e.code) ? failText(e) : `Its list of models could not be read (${esc(e.message)}). Type the model's id.`;
    }
  };
  provider();
  for (const id of ["c-provider", "c-key", "c-url", "c-protocol"]) byId(id).onchange = provider;

  /** Sends one tiny request through a connection and says what came back, in its row. */
  const tryOut = async (name) => {
    const state = main.querySelector(`.conn[data-name="${CSS.escape(name)}"] .state`);
    state.innerHTML = '<span class="muted">Asking…</span>';
    try {
      const r = await op("testconnection", { name });
      state.innerHTML = `<span class="ok">answers</span> <span class="muted">“${esc(r.reply)}” in ${(r.ms / 1000).toFixed(1)}s, ${spendLine(r.usage)}</span>`;
    } catch (e) {
      state.innerHTML = `${failText(e)}${/^llm\.(bad_key|no_key)$/.test(e.code) ? "" : ' <span class="muted">Change the connection, or remove it.</span>'}`;
    }
  };
  if (test && m.connections.some((c) => c.name === test)) tryOut(test);

  main.onchange = async (ev) => {
    if (!ev.target.dataset?.job) return;
    await op("use", { job: ev.target.dataset.job, connection: ev.target.value });
    views.settings();
  };
  main.onclick = async (ev) => {
    try {
      if (ev.target.id === "c-cancel") return views.settings();
      if (ev.target.id === "c-save") {
        if (!byId("c-model").value.trim()) return (byId("c-out").innerHTML = '<span class="error">Say which model: type its id.</span>');
        const r = await op("connect", { ...where(), model: byId("c-model").value.trim(), effort: byId("c-effort").value });
        // The model or the effort changed: it is another connection now, and the one that was edited goes.
        if (editing && editing.name !== r.connection.name) {
          await op("disconnect", { name: editing.name });
          if (editing.default) await op("use", { job: "default", connection: r.connection.name });
        }
        return views.settings(undefined, r.connection.name);
      }
      const name = ev.target.closest(".conn")?.dataset.name;
      const act = ev.target.dataset?.act;
      if (!name || !act) return;
      if (act === "test") return tryOut(name);
      if (act === "edit") return views.settings(name);
      if (act === "default") await op("use", { job: "default", connection: name });
      if (act === "drop") await op("disconnect", { name });
      views.settings();
    } catch (e) {
      byId("c-out").innerHTML = failText(e);
    }
  };
};
