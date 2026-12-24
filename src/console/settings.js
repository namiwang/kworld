// The Settings pages:
//   Models     which model does each job in this world (kept in the world's world.yaml)
//   Providers  the hosts and keys that answer model calls (kept on this computer, outside every world)
// What else world.yaml says is the last layer of the Rules page.

// The jobs a model does, in the order a world meets them.
const ROLE_USE = [
  ["ingest", "Ingest", "Reads a source text and writes its claims file. These are the largest calls: a whole chapter in, a whole file out."],
  ["judge", "Judge", "Settles what a new source leaves open: whether a new name is an entity the world already has, and which of several stated values holds."],
  ["agent", "Agent", "Decides what a character does at each step of a run, when characters are decided by a model."],
];

views.models = async function modelsView(done) {
  const m = await op("models");
  const ids = m.providers.map((p) => p.id);
  // A model is written as <provider>/<model>; a bare name belongs to the provider anthropic.
  const split = (r) => (r.problem ? { provider: r.ref.split("/")[0], name: r.ref.split("/").slice(1).join("/") } : { provider: r.provider, name: r.model });
  const state = (r) =>
    r.ready
      ? '<span class="pill ok">ready</span>'
      : r.problem
        ? `<span class="pill bad">the provider ${esc(split(r).provider)} is not set up</span> <a data-tab="providers">Set it up</a>`
        : `<span class="pill bad">the provider ${esc(r.provider)} has no key</span> <a data-tab="providers">Enter one</a>`;
  const card = ([role, name, use]) => {
    const r = m.roles.find((x) => x.role === role);
    if (!r) return "";
    const at = split(r);
    return `<div class="card"><div><b>${name}</b> ${state(r)}${r.fromWorld ? "" : ' <span class="tag">kworld\'s default</span>'}</div>
      <div class="small muted">${use}</div>
      <div class="fields">
        <label>Provider<select id="prov-${role}">${[...new Set([...ids, at.provider])].map((id) => `<option value="${esc(id)}"${id === at.provider ? " selected" : ""}>${esc(id)}${ids.includes(id) ? "" : " (not set up)"}</option>`).join("")}</select></label>
        <label class="grow">Model<input id="name-${role}" value="${esc(at.name)}" placeholder="The model's id at that provider" /></label>
        <label>Thinking<select id="effort-${role}"><option value="default">${role === "ingest" ? "the model's default" : "low (default)"}</option>${m.efforts.map((x) => `<option value="${x}"${r.effort === x ? " selected" : ""}>${x}</option>`).join("")}</select></label>
      </div>
      <div class="row"><button class="primary" data-savemodel="${role}">Save</button><button data-test="${role}" title="Sends one tiny request to what is typed here, saved or not">Test</button><span id="out-${role}" class="small">${done === role ? '<span class="ok">Saved.</span>' : ""}</span>${r.fromWorld ? `<button class="quiet" data-resetmodel="${role}">Back to the default</button>` : ""}</div></div>`;
  };
  main.innerHTML = h`<div class="narrow-page"><div class="panel"><h2>Models of this world</h2>
    <p class="small muted">Three jobs in kworld are done by a language model, and each has its own model here. The choice is saved in this world's <span class="mono">world.yaml</span>. A model is reached through a <a data-tab="providers">provider</a>: your host and your key.</p>
    ${ROLE_USE.map(card)}
    <p class="small muted">More thinking reads a text more closely and writes many more tokens: with a model that thinks a lot, most of a chapter's output is thinking.</p></div></div>`;
  const refOf = (role) => {
    const provider = byId(`prov-${role}`).value;
    const name = byId(`name-${role}`).value.trim();
    return provider === "anthropic" ? name : `${provider}/${name}`;
  };
  main.onclick = async (ev) => {
    const el = ev.target.closest("[data-savemodel],[data-test],[data-resetmodel]");
    if (!el) return;
    const role = el.dataset.savemodel ?? el.dataset.test ?? el.dataset.resetmodel;
    const out = (html) => (byId(`out-${role}`).innerHTML = html);
    try {
      if (el.dataset.savemodel) {
        await op("setmodel", { role, model: refOf(role), effort: byId(`effort-${role}`).value });
        await views.models(role);
      } else if (el.dataset.resetmodel) {
        await op("setmodel", { role });
        await views.models(role);
      } else {
        out("Asking…");
        const r = await op("testmodel", { role, model: refOf(role) });
        out(`<span class="ok">${esc(r.answeredBy)} answered</span> “${esc(r.reply)}” through ${esc(r.provider)} in ${(r.ms / 1000).toFixed(1)}s, ${spendLine(r.usage)}`);
      }
    } catch (e) {
      out(`<span class="error">${esc(e.message)}</span>${e.hint ? ` <span class="muted">${esc(e.hint)}</span>` : ""}`);
    }
  };
};

views.providers = async function providersView(picked, done) {
  const m = await op("models");
  const adding = picked === "new";
  const p = adding ? null : (m.providers.find((x) => x.id === picked) ?? m.providers[0]);
  const status = (x) => (x.problem ? '<span class="error">not usable</span>' : x.keySet ? '<span class="ok">key set</span>' : x.ready ? '<span class="muted">needs no key</span>' : '<span class="warning">no key</span>');
  const usedFor = (id) => m.roles.filter((r) => r.provider === id).map((r) => r.role);
  const urlHint = (protocol) => (protocol === "anthropic" ? "The server's root: the address before <span class=\"mono\">/v1/messages</span>." : "The address before <span class=\"mono\">/chat/completions</span>, usually ending in <span class=\"mono\">/v1</span>.");
  const field = (label, body, hint) => `<div class="field"><div class="field-name">${label}</div>${body}${hint ? `<div class="small muted">${hint}</div>` : ""}</div>`;
  const form = adding
    ? `<h2>Add a provider</h2>
       <p class="small muted">Any host that speaks one of the two protocols: a gateway, a tracing proxy, another vendor, a server on this computer.</p>
       ${field("Name", '<input id="p-id" placeholder="One word, e.g. gateway" />', "Lower-case letters, digits, - and _. Its models are then written as <span class=\"mono\">&lt;name&gt;/&lt;model&gt;</span>.")}
       ${field("Protocol", `<select id="p-protocol">${m.protocols.map((x) => `<option value="${x}"${x === "openai" ? " selected" : ""}>${x}</option>`).join("")}</select>`, "openai is the chat completions API that most hosts offer; anthropic is the Messages API.")}
       ${field("Base URL", '<input id="p-url" placeholder="https://example.com/v1" />', "For the openai protocol, the address before <span class=\"mono\">/chat/completions</span>; for the anthropic protocol, the address before <span class=\"mono\">/v1/messages</span>.")}
       ${field("API key", '<input type="password" id="p-key" placeholder="Leave empty if the host needs none" autocomplete="off" />', "")}
       <div class="row"><button class="primary" id="p-add">Add</button><span id="p-out" class="small"></span></div>`
    : `<h2>${esc(p.id)} <span class="tag">${esc(p.protocol ?? "?")} protocol</span>${p.builtIn ? ' <span class="tag">comes with kworld</span>' : ""}</h2>
       <p class="small muted">${usedFor(p.id).length ? `This world uses it for: ${esc(usedFor(p.id).join(", "))}.` : "This world does not use it."} ${p.id === "anthropic" ? "A model name without a provider in front belongs to this one." : `In world.yaml and on the command line its models are written as <span class="mono">${esc(p.id)}/&lt;model&gt;</span>.`}</p>
       ${p.problem ? `<div class="error small">${esc(p.problem)}</div>` : ""}
       ${field("Base URL", `<input id="p-url" value="${esc(p.baseUrl)}" />`, urlHint(p.protocol))}
       ${field("API key", `<div class="small">${p.keySet ? `<span class="ok">A key is set</span> <span class="muted">(from ${esc(p.keyFrom)})</span>` : p.ready ? '<span class="muted">No key, and this host needs none.</span>' : `<span class="warning">No key yet.</span>${p.env && !inPage ? ` <span class="muted">Enter one here, or set ${esc(p.env)} in the environment.</span>` : ""}`}</div><input type="password" id="p-key" placeholder="${p.keySet ? "Type a new key to replace it" : "Paste the key"}" autocomplete="off" />`, "A key is never shown again and never written into a world.")}
       ${field("Extra headers", `<div class="small">${p.headers.length ? p.headers.map((name) => `<span class="tag">${esc(name)} <a data-dropheader="${esc(name)}" title="Remove this header">×</a></span>`).join(" ") : '<span class="muted">None.</span>'}</div><input id="p-header" placeholder="Add one, as  Name: value" autocomplete="off" />`, "Sent with every request: a gateway token, a tracing id. Only the names are shown.")}
       <div class="row"><button class="primary" id="p-save">Save</button><span id="p-out" class="small">${done ? '<span class="ok">Saved.</span>' : ""}</span><button class="quiet" id="p-drop">${p.builtIn ? "Forget what is saved" : "Remove this provider"}</button></div>`;
  main.innerHTML = h`<div class="cols">
    <div class="panel side"><h2>Providers</h2>
      <p class="small muted">A provider is a host that answers model calls with your key. ${inPage ? "Kept in this browser's storage for this site, outside every world. This page has no server of its own: a call goes from your browser straight to the provider's address, so the host must accept calls from a web page." : `Kept on this computer in <span class="mono">${esc(m.configFile)}</span>, readable only by you, outside every world.`}</p>
      <div class="list" id="provs">${m.providers.map((x) => `<div data-prov="${esc(x.id)}" class="${p?.id === x.id ? "on" : ""}"><b>${esc(x.id)}</b> <span class="tag">${esc(x.protocol ?? "?")}</span><div class="small">${status(x)}${usedFor(x.id).length ? ` <span class="muted">· used for ${esc(usedFor(x.id).join(", "))}</span>` : ""}</div></div>`)}
        <div data-prov="new" class="${adding ? "on" : ""}">+ Add a provider</div></div>
      <p class="small muted">kworld shows the tokens each call used and nothing about money. To log, trace or price calls, point a provider at a gateway that does it.</p></div>
    <div class="panel form">${form}</div></div>`;
  setAddress("providers", adding ? "new" : p?.id);
  const fail = (e) => (byId("p-out").innerHTML = `<span class="error">${esc(e.message)}</span>${e.hint ? ` <span class="muted">${esc(e.hint)}</span>` : ""}`);
  const act = (f) => async (ev) => {
    try {
      await f(ev);
    } catch (e) {
      fail(e);
    }
  };
  if (adding) {
    byId("p-add").onclick = act(async () => {
      const id = byId("p-id").value.trim();
      const key = byId("p-key").value.trim();
      await op("setprovider", { id, protocol: byId("p-protocol").value, url: byId("p-url").value, ...(key ? { key } : {}) });
      await views.providers(id, true);
    });
  } else {
    byId("p-save").onclick = act(async () => {
      const key = byId("p-key").value.trim();
      const header = byId("p-header").value.trim();
      await op("setprovider", { id: p.id, url: byId("p-url").value, ...(key ? { key } : {}), ...(header ? { header } : {}) });
      await views.providers(p.id, true);
    });
    byId("p-drop").onclick = act(async () => {
      await op("setprovider", { id: p.id, remove: true });
      await views.providers(p.builtIn ? p.id : undefined);
    });
  }
  main.onclick = act(async (ev) => {
    const el = ev.target.closest("[data-prov],[data-dropheader]");
    if (!el) return;
    if (el.dataset.prov) await views.providers(el.dataset.prov);
    else {
      await op("setprovider", { id: p.id, header: `${el.dataset.dropheader}:` });
      await views.providers(p.id, true);
    }
  });
};
