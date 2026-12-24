// The Settings pages:
//   Providers  the hosts and keys that answer model calls (kept with the user, outside every world)
//   Models     which model does each job: the user's own choice, and what one world chooses for itself
// What else world.yaml says is the last layer of the Rules page.

// The jobs a model does, in the order a world meets them.
const ROLE_USE = [
  ["ingest", "Ingest", "Reads a source text and writes its claims file. These are the largest calls: a whole chapter in, a whole file out."],
  ["judge", "Judge", "Settles what a new source leaves open, and is the referee of a run: it says what comes of what a character does."],
  ["agent", "Agent", "Decides what a character does at each step of a run."],
];

const failText = (e) => `<span class="error">${esc(e.message)}</span>${e.hint ? ` <span class="muted">${esc(e.hint)}</span>` : ""}`;

// A provider's own list of models, asked once while the console is open. A provider that cannot list them still takes a typed id.
const modelLists = {};
const listModels = (provider) => (modelLists[provider] ??= backend.op("listmodels", WORLD, { provider }).then((r) => r.models));
/** Offers a provider's models under a model field as the user types, and says how many there are. */
async function offerModels(provider, input, note) {
  input.setAttribute("list", `ml-${provider}`);
  if (!provider) return;
  if (note) note.innerHTML = "";
  try {
    const models = await listModels(provider);
    if (!byId(`ml-${provider}`)) document.body.insertAdjacentHTML("beforeend", `<datalist id="ml-${esc(provider)}">${models.map((m) => `<option value="${esc(m)}"></option>`).join("")}</datalist>`);
    if (note) note.innerHTML = `<span class="muted">${models.length} models listed by ${esc(provider)}: type to pick one.</span>`;
  } catch (e) {
    delete modelLists[provider];
    if (note) note.innerHTML = `<span class="muted">${esc(provider)} gave no list of models (${esc(e.message)}). Type the model's id.</span>`;
  }
}

views.models = async function modelsView(scope, done) {
  const [m, o] = await Promise.all([op("models"), op("overview")]);
  const world = scope === "world";
  setAddress("models", world ? "world" : undefined);
  const usable = m.providers.filter((p) => p.ready).map((p) => p.id);
  // A model is written <provider>/<model>; the model's id may hold slashes itself.
  const split = (ref) => (ref ? { provider: ref.slice(0, Math.max(0, ref.indexOf("/"))), name: ref.slice(ref.indexOf("/") + 1) } : { provider: ui.provider && usable.includes(ui.provider) ? ui.provider : (usable[0] ?? ""), name: "" });
  const providerSelect = (id, picked) => `<select id="${id}" data-provfor="${id}">${[...new Set([...usable, ...(picked ? [picked] : [])])].map((x) => `<option value="${esc(x)}"${x === picked ? " selected" : ""}>${esc(x)}${usable.includes(x) ? "" : " (not ready)"}</option>`).join("")}</select>`;
  const state = (r) =>
    r.ready
      ? '<span class="pill ok">ready</span>'
      : !r.ref
        ? '<span class="pill bad">no model chosen</span>'
        : `<span class="pill bad">${r.problem ? esc(r.problem) : `the provider ${esc(r.provider)} has no key`}</span> <a data-tab="providers">Providers</a>`;
  const card = ([role, name, use]) => {
    const r = m.roles.find((x) => x.role === role);
    const own = world ? r.world : r.mine;
    const at = split(own);
    const effort = world ? r.worldEffort : r.mineEffort;
    // What the job uses now, when it is not what this page edits.
    const now = world ? (r.world ? "" : r.mine ? `Uses yours: <span class="mono">${esc(r.mine)}</span>.` : "") : r.world ? `In ${esc(o.name)} this job uses the world's own choice, <span class="mono">${esc(r.world)}</span>.` : "";
    return `<div class="card"><div><b>${name}</b> ${state(r)}</div>
      <div class="small muted">${use}${now ? ` ${now}` : ""}</div>
      <div class="fields">
        <label>Provider${providerSelect(`prov-${role}`, at.provider)}</label>
        <label class="grow">Model<input id="name-${role}" value="${esc(at.name)}" placeholder="${world && r.mine ? "Leave empty to use yours" : "The model's id at that provider"}" autocomplete="off" /></label>
        <label>Thinking<select id="effort-${role}"><option value="default">${role === "ingest" ? "the model's default" : "low (default)"}</option>${m.efforts.map((x) => `<option value="${x}"${effort === x ? " selected" : ""}>${x}</option>`).join("")}</select></label>
      </div>
      <div class="row"><button class="primary" data-savemodel="${role}">Save</button><button data-test="${role}" title="Sends one tiny request to what is typed here, saved or not">Test</button><span id="out-${role}" class="small">${done === role ? '<span class="ok">Saved.</span>' : ""}</span>${own ? `<button class="quiet" data-resetmodel="${role}">${world ? "Use mine" : "Forget"}</button>` : ""}</div></div>`;
  };
  const every = split(null);
  main.innerHTML = h`<div class="narrow-page"><div class="panel"><h2>Models</h2>
    <div class="seg"><button data-scope="mine" class="${world ? "" : "on"}">Mine</button><button data-scope="world" class="${world ? "on" : ""}">This world: ${esc(o.name)}</button></div>
    <p class="small muted">${
      world
        ? `A world can choose its own model for a job. The choice is saved in this world's <span class="mono">world.yaml</span> and travels with it; it names a provider, so whoever opens the world needs a provider of that name. A job left empty uses <a data-scope="mine">your model</a>.`
        : `Three jobs in kworld are done by a language model. Your choice here is kept with your <a data-tab="providers">providers</a>, outside every world, and is used in every world that does not <a data-scope="world">choose its own</a>.`
    }</p>
    ${
      usable.length
        ? `<div class="card"><div><b>One model for every job</b></div>
            <div class="fields"><label>Provider${providerSelect("prov-all", every.provider)}</label>
              <label class="grow">Model<input id="name-all" placeholder="The model's id at that provider" autocomplete="off" /></label></div>
            <div class="row"><button class="primary" data-savemodel="all">Use it</button><span id="out-all" class="small">${done === "all" ? '<span class="ok">Saved for the three jobs.</span>' : ""}</span></div>
            <div id="note-all" class="small"></div></div>`
        : `<div class="card"><b>No provider is ready yet.</b> <span class="muted">A provider is a host that answers model calls with your key.</span> <button class="primary" data-tab="providers">Set up a provider</button></div>`
    }
    ${usable.length || m.roles.some((r) => r.ref) ? `${ROLE_USE.map(card).join("")}<p class="small muted">More thinking reads a text more closely and writes many more tokens: with a model that thinks a lot, most of a chapter's output is thinking.</p>` : ""}</div></div>`;
  for (const role of ["all", ...m.roles.map((r) => r.role)]) if (byId(`prov-${role}`)) offerModels(byId(`prov-${role}`).value, byId(`name-${role}`), byId(`note-${role}`));
  main.onchange = (ev) => {
    const role = ev.target.dataset?.provfor?.slice(5);
    if (role) offerModels(ev.target.value, byId(`name-${role}`), byId(`note-${role}`));
  };
  const refOf = (role) => (byId(`name-${role}`).value.trim() ? `${byId(`prov-${role}`).value}/${byId(`name-${role}`).value.trim()}` : "");
  main.onclick = async (ev) => {
    const el = ev.target.closest("[data-savemodel],[data-test],[data-resetmodel],[data-scope]");
    if (!el) return;
    if (el.dataset.scope) return views.models(el.dataset.scope);
    const role = el.dataset.savemodel ?? el.dataset.test ?? el.dataset.resetmodel;
    const out = (html) => (byId(`out-${role}`).innerHTML = html);
    const test = async () => {
      out("Asking…");
      const r = await op("testmodel", { role: role === "all" ? "agent" : role, model: refOf(role) });
      return `<span class="ok">${esc(r.answeredBy)} answered</span> “${esc(r.reply)}” through ${esc(r.provider)} in ${(r.ms / 1000).toFixed(1)}s, ${spendLine(r.usage)}`;
    };
    const where = world ? { scope: "world" } : {};
    try {
      if (el.dataset.test) out(await test());
      else if (el.dataset.resetmodel) {
        await op("setmodel", { role, effort: "default", ...where });
        await op("setmodel", { role, ...where });
        await views.models(scope, role);
      } else if (!refOf(role)) {
        if (!(world && role !== "all")) return out('<span class="error">Type the model\'s id.</span>');
        // An empty model in a world: the job goes back to the user's own.
        await op("setmodel", { role, effort: "default", ...where });
        await op("setmodel", { role, ...where });
        await views.models(scope, role);
      } else if (role === "all") {
        // The first model of a new provider: one question shows that host, key and model id are right before it is saved.
        const answered = await test();
        await op("setmodel", { role, model: refOf(role), ...where });
        await views.models(scope);
        byId("out-all").innerHTML = `Saved for the three jobs. ${answered}`;
      } else {
        await op("setmodel", { role, model: refOf(role), effort: byId(`effort-${role}`).value, ...where });
        await views.models(scope, role);
      }
    } catch (e) {
      out(failText(e));
    }
  };
};

views.providers = async function providersView(picked, done) {
  const m = await op("models");
  const all = [...m.providers, ...m.known];
  // With nothing set up the page opens on the hosts to pick from.
  const p = all.find((x) => x.id === picked) ?? (picked === "new" || picked === "other" ? null : (m.providers[0] ?? null));
  const adding = !p && picked !== "other";
  const status = (x) => (x.problem ? '<span class="error">not usable</span>' : x.keySet ? '<span class="ok">key set</span>' : x.ready ? '<span class="muted">needs no key</span>' : '<span class="warning">no key</span>');
  const usedFor = (id) => m.roles.filter((r) => r.provider === id).map((r) => r.role);
  const urlHint = (protocol) => (protocol === "anthropic" ? "The server's root: the address before <span class=\"mono\">/v1/messages</span>." : "The address before <span class=\"mono\">/chat/completions</span>, usually ending in <span class=\"mono\">/v1</span>.");
  const field = (label, body, hint) => `<div class="field"><div class="field-name">${label}</div>${body}${hint ? `<div class="small muted">${hint}</div>` : ""}</div>`;
  const host = (url) => url.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const form = adding
    ? `<h2>Add a provider</h2>
       <p class="small muted">Pick the host your key is for. ${inPage ? "Each of these accepts calls that come straight from a web page, which is how this page reaches it." : ""}</p>
       <div class="tiles">${m.known.map((x) => `<button data-prov="${esc(x.id)}"><b>${esc(x.name)}</b><span class="small muted">${esc(host(x.baseUrl))}</span></button>`).join("")}
         <button data-prov="other"><b>Another host</b><span class="small muted">a gateway, a proxy, any server that speaks one of the two protocols</span></button></div>`
    : !p
      ? `<h2>Another host</h2>
       <p class="small muted">Any host that speaks one of the two protocols: a gateway, a tracing proxy, another vendor, a server on this computer.${inPage ? " It must accept calls that come from a web page." : ""}</p>
       ${field("Name", '<input id="p-id" placeholder="One word, e.g. gateway" />', "Lower-case letters, digits, - and _. Its models are then written as <span class=\"mono\">&lt;name&gt;/&lt;model&gt;</span>.")}
       ${field("Protocol", `<select id="p-protocol">${m.protocols.map((x) => `<option value="${x}"${x === "openai" ? " selected" : ""}>${x}</option>`).join("")}</select>`, "openai is the chat completions API that most hosts offer; anthropic is the Messages API.")}
       ${field("Base URL", '<input id="p-url" placeholder="https://example.com/v1" />', "For the openai protocol, the address before <span class=\"mono\">/chat/completions</span>; for the anthropic protocol, the address before <span class=\"mono\">/v1/messages</span>.")}
       ${field("API key", '<input type="password" id="p-key" placeholder="Leave empty if the host needs none" autocomplete="off" />', "")}
       <div class="row"><button class="primary" id="p-save">Add</button><span id="p-out" class="small"></span></div>`
      : `<h2>${esc(p.name)} <span class="tag">${esc(p.id)}</span> <span class="tag">${esc(p.protocol ?? "?")} protocol</span></h2>
       <p class="small muted">${p.saved || p.keySet ? (usedFor(p.id).length ? `Used here for: ${esc(usedFor(p.id).join(", "))}.` : "No job uses it yet.") : "Not set up yet."} Its models are written as <span class="mono">${esc(p.id)}/&lt;model&gt;</span>.</p>
       ${p.problem ? `<div class="error small">${esc(p.problem)}</div>` : ""}
       ${p.web && inPage ? `<div class="small warning">${esc(p.web)}</div>` : ""}
       ${field(
         "API key",
         `<div class="small">${p.keySet ? `<span class="ok">A key is set</span> <span class="muted">(from ${esc(p.keyFrom)})</span>` : p.ready ? '<span class="muted">This host needs no key.</span>' : `<span class="warning">No key yet.</span>${p.env && !inPage ? ` <span class="muted">Enter one here, or set ${esc(p.env)} in the environment.</span>` : ""}`}${p.keys ? ` <a href="${esc(p.keys)}" target="_blank" rel="noopener">Get a key at ${esc(host(p.keys))} ↗</a>` : ""}</div>
          <input type="password" id="p-key" placeholder="${p.keySet ? "Type a new key to replace it" : p.ready ? "Leave empty if the host needs none" : "Paste the key"}" autocomplete="off" />`,
         `A key is never shown again and never written into a world. ${inPage ? "It is kept in this browser's storage for this site." : `It is kept in <span class="mono">${esc(m.configFile)}</span>, readable only by you.`}`,
       )}
       ${field("Base URL", `<input id="p-url" value="${esc(p.baseUrl)}" />`, urlHint(p.protocol))}
       ${p.saved ? field("Extra headers", `<div class="small">${p.headers.length ? p.headers.map((name) => `<span class="tag">${esc(name)} <a data-dropheader="${esc(name)}" title="Remove this header">×</a></span>`).join(" ") : '<span class="muted">None.</span>'}</div><input id="p-header" placeholder="Add one, as  Name: value" autocomplete="off" />`, "Sent with every request: a gateway token, a tracing id. Only the names are shown.") : ""}
       <div class="row"><button class="primary" id="p-save">Save</button><span id="p-out" class="small">${done ? '<span class="ok">Saved.</span>' : ""}</span>${p.saved ? `<button class="quiet" id="p-drop">${p.known ? "Forget what is saved" : "Remove this provider"}</button>` : ""}</div>
       ${p.ready && (p.saved || p.keySet) ? `<div class="card" id="p-models"><span class="muted">Asking ${esc(p.id)} for its models…</span></div>` : ""}`;
  main.innerHTML = h`<div class="cols">
    <div class="panel side"><h2>Providers</h2>
      <p class="small muted">A provider is a host that answers model calls with your key. ${inPage ? "This page has no server of its own: a call goes from your browser straight to the provider's address." : "Kept on this computer, outside every world."}</p>
      <div class="list" id="provs">${m.providers.map((x) => `<div data-prov="${esc(x.id)}" class="${p?.id === x.id ? "on" : ""}"><b>${esc(x.name)}</b><div class="small">${status(x)}${usedFor(x.id).length ? ` <span class="muted">· used for ${esc(usedFor(x.id).join(", "))}</span>` : ""}</div></div>`)}
        <div data-prov="new" class="${adding || !p || !m.providers.includes(p) ? "on" : ""}">+ Add a provider</div></div>
      <p class="small muted">kworld shows the tokens each call used and nothing about money. To log, trace or price calls, point a provider at a gateway that does it.</p></div>
    <div class="panel form">${form}</div></div>`;
  setAddress("providers", p?.id ?? (adding ? "new" : "other"));
  const act = (f) => async (ev) => {
    try {
      await f(ev);
    } catch (e) {
      byId("p-out").innerHTML = failText(e);
    }
  };
  if (byId("p-save")) {
    byId("p-save").onclick = act(async () => {
      const id = p?.id ?? byId("p-id").value.trim();
      const key = byId("p-key").value.trim();
      const header = byId("p-header")?.value.trim();
      await op("setprovider", { id, url: byId("p-url").value, ...(p ? {} : { protocol: byId("p-protocol").value }), ...(key ? { key } : {}), ...(header ? { header } : {}) });
      delete modelLists[id];
      byId(`ml-${id}`)?.remove();
      await views.providers(id, true);
    });
  }
  if (byId("p-drop")) {
    byId("p-drop").onclick = act(async () => {
      await op("setprovider", { id: p.id, remove: true });
      await views.providers(p.known ? "new" : undefined);
    });
  }
  // A provider that can be asked says at once whether it is reached, and what it offers.
  if (byId("p-models")) {
    const box = byId("p-models");
    const next = `<button class="primary" id="p-choose">${usedFor(p.id).length ? "Models" : "Choose its models"}</button>`;
    listModels(p.id).then(
      (models) => (box.innerHTML = `<span class="ok">${esc(p.name)} answers.</span> It lists ${models.length} models. ${next}`),
      (e) => {
        delete modelLists[p.id];
        box.innerHTML = `${failText(e)}${/^llm\.(bad_key|no_key)$/.test(e.code) ? "" : ` <span class="muted">Its list of models could not be read; a model's id can still be typed by hand.</span> ${next}`}`;
      },
    ).then(() => {
      if (byId("p-choose")) byId("p-choose").onclick = () => ((ui.provider = p.id), show("models"));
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
