// Operations for model settings: the user's providers and models (outside every world) and the models a world chooses for itself.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { KworldError } from "../core/types.ts";
import { EFFORTS, KNOWN, PROTOCOLS, PROVIDER_ID, ROLES, configPath, parseModelRef, providerIds, providerReady, readUserConfig, resolveProvider, userProviders, writeUserConfig, type Protocol, type ProviderMap, type Role } from "../llm/config.ts";
import { createLlm, listModels, modelFor, spendText } from "../llm/index.ts";
import type { Op } from "./op.ts";

/** A provider as operations show it: where it points and whether it can be used. Never the key or a header's value. */
function providerView(id: string, map: ProviderMap) {
  const known = KNOWN[id];
  const base = { id, name: known?.name ?? id, known: !!known, saved: !!map[id], ...(known?.keyEnv ? { env: known.keyEnv } : {}), ...(known?.keys ? { keys: known.keys } : {}), ...(known?.web ? { web: known.web } : {}) };
  try {
    const p = resolveProvider(id, map);
    return { ...base, protocol: p.protocol, baseUrl: p.baseUrl, keySet: !!p.apiKey, keyFrom: p.keyFrom, headers: Object.keys(p.headers), ready: providerReady(p) };
  } catch (e) {
    return { ...base, protocol: map[id]?.protocol ?? null, baseUrl: map[id]?.baseUrl ?? "", keySet: !!map[id]?.apiKey, keyFrom: null, headers: Object.keys(map[id]?.headers ?? {}), ready: false, problem: (e as Error).message };
  }
}

/** Changes world.yaml in place and keeps its comments. */
function editWorldFile(worldDir: string, change: (doc: ReturnType<typeof parseDocument>) => void) {
  const path = join(worldDir, "world.yaml");
  const doc = parseDocument(readFileSync(path, "utf8"));
  change(doc);
  writeFileSync(path, doc.toString({ lineWidth: 0 }));
}

export const modelOps: Op[] = [
  {
    name: "models",
    summary: "Show the providers that are set up (host, protocol, whether a key is set), the hosts kworld knows by name, and which model each job uses: the world's own choice, else yours. Keys and header values are never shown.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const map = userProviders();
      const mine = readUserConfig().models ?? {};
      const setUp = providerIds(map);
      return {
        configFile: configPath(),
        protocols: PROTOCOLS,
        efforts: EFFORTS,
        providers: setUp.map((id) => providerView(id, map)),
        known: Object.keys(KNOWN).filter((id) => !setUp.includes(id)).map((id) => providerView(id, map)),
        roles: ROLES.map((role) => {
          const own = world.config.models?.[role];
          const ref = own ?? mine[role] ?? null;
          const base = { role, ref, from: own ? "world" : ref ? "mine" : null, world: own ?? null, mine: mine[role] ?? null, effort: world.config.models?.effort?.[role] ?? mine.effort?.[role] ?? null, worldEffort: world.config.models?.effort?.[role] ?? null, mineEffort: mine.effort?.[role] ?? null };
          if (!ref) return { ...base, ready: false };
          try {
            const { provider, model } = parseModelRef(ref, map);
            return { ...base, provider, model, ready: providerView(provider, map).ready };
          } catch (e) {
            // A world made elsewhere can name a provider this user has not set up.
            return { ...base, ready: false, problem: (e as Error).message };
          }
        }),
        budget: world.config.run?.budget ?? {},
      };
    },
    text: (r) =>
      [
        ...r.roles.map((x: any) => `${x.role.padEnd(7)} ${x.ref ?? "no model chosen"}${x.from === "world" ? "  (this world's choice)" : ""}${x.effort ? `  effort ${x.effort}` : ""}  ${x.ready ? "ready" : !x.ref ? "" : (x.problem ?? "the provider has no key")}`),
        "Providers:",
        ...r.providers.map(
          (p: any) =>
            `  ${p.id.padEnd(14)} ${p.protocol ?? "?"} protocol, ${p.baseUrl || "no base URL"}, ${p.keySet ? `key from ${p.keyFrom}` : p.ready ? "no key (none needed)" : `no key${p.env ? ` (set ${p.env}, or use setprovider)` : ""}`}${p.headers.length ? `, headers: ${p.headers.join(", ")}` : ""}${p.problem ? `  [${p.problem}]` : ""}`,
        ),
        ...(r.providers.length ? [] : ["  none"]),
        `Known by name, each needs only a key (kworld setprovider <name> --key -): ${r.known.map((p: any) => p.id).join(", ")}`,
        `Kept in ${r.configFile}, never in a world.`,
      ].join("\n"),
  },
  {
    name: "setprovider",
    summary: "Add or change a model provider in your user config (outside any world). A host kworld knows by name (see `kworld models`) needs only a key; any other name is a host of your own with a protocol and a base URL. Its models are written <name>/<model>.",
    args: [
      { name: "id", summary: "Provider name: one kworld knows, or one plain word of your choice.", positional: true, required: true },
      { name: "protocol", summary: "For a host of your own: anthropic (Messages API) or openai (chat completions)." },
      { name: "url", summary: "Base URL. Anthropic protocol: the server's root, before /v1/messages. OpenAI protocol: the part before /chat/completions." },
      { name: "key", summary: "The API key, or - to read it from standard input. An empty value forgets the key." },
      { name: "header", summary: 'One extra header for every request, as "Name: value" (a gateway token, a tracing id). "Name:" removes it.' },
      { name: "remove", summary: "Forget this provider's saved settings.", type: "boolean" },
    ],
    async run(_ctx, { id, protocol, url, key, header, remove }) {
      const name = String(id).trim();
      if (!PROVIDER_ID.test(name)) throw new KworldError("models.bad_provider_name", `"${name}" cannot be a provider name`, "Use lower-case letters, digits, - and _, starting with a letter.");
      const config = readUserConfig();
      config.providers ??= {};
      if (remove) delete config.providers[name];
      else {
        const next = { ...config.providers[name] };
        if (protocol !== undefined) {
          if (!PROTOCOLS.includes(protocol)) throw new KworldError("models.bad_protocol", `unknown protocol "${protocol}"`, `Use ${PROTOCOLS.join(" or ")}.`);
          next.protocol = protocol as Protocol;
        }
        if (url !== undefined) next.baseUrl = String(url).trim() || undefined;
        if (key !== undefined) next.apiKey = (key === "-" ? await Bun.stdin.text() : String(key)).trim() || undefined;
        if (header !== undefined) {
          const cut = String(header).indexOf(":");
          const headerName = (cut < 0 ? String(header) : String(header).slice(0, cut)).trim();
          const value = cut < 0 ? "" : String(header).slice(cut + 1).trim();
          if (!headerName || /\s/.test(headerName)) throw new KworldError("models.bad_header", `"${header}" is not a header`, 'Write it as "Name: value".');
          next.headers = { ...next.headers };
          if (value) next.headers[headerName] = value;
          else delete next.headers[headerName];
          if (!Object.keys(next.headers).length) delete next.headers;
        }
        if (!KNOWN[name] && (!next.protocol || !next.baseUrl)) {
          throw new KworldError("models.incomplete_provider", `"${name}" is not a host kworld knows by name, so it needs a protocol and a base URL`, `For example: kworld setprovider ${name} --protocol openai --url https://example.com/v1 --key -. Known by name: ${Object.keys(KNOWN).join(", ")}.`);
        }
        // What only repeats the known host's own values is not kept, so the host follows kworld if its address changes.
        if (KNOWN[name] && next.protocol === KNOWN[name].protocol) delete next.protocol;
        if (KNOWN[name] && next.baseUrl?.replace(/\/+$/, "") === KNOWN[name].baseUrl) delete next.baseUrl;
        config.providers[name] = next;
      }
      writeUserConfig(config);
      const map = userProviders();
      return { removed: !!remove, provider: KNOWN[name] || map[name] ? providerView(name, map) : { id: name }, configFile: configPath() };
    },
    text: (r) =>
      r.removed
        ? `${r.provider.id}: forgotten\nSaved in ${r.configFile}`
        : `${r.provider.id}: ${r.provider.protocol} protocol, ${r.provider.baseUrl}, ${r.provider.keySet ? `key set (from ${r.provider.keyFrom})` : "no key"}${r.provider.headers.length ? `, headers: ${r.provider.headers.join(", ")}` : ""}\nSaved in ${r.configFile}`,
  },
  {
    name: "listmodels",
    summary: "List the models a provider offers, as its own list says. This also shows that the host can be reached, and at most hosts that the key is accepted.",
    args: [{ name: "provider", summary: "The provider's name.", positional: true, required: true }],
    async run(_ctx, { provider }) {
      const id = String(provider).trim();
      return { provider: id, models: await listModels(resolveProvider(id, userProviders())) };
    },
    text: (r) => (r.models.length ? r.models.map((m: string) => `${r.provider}/${m}`).join("\n") : `${r.provider} lists no models.`),
  },
  {
    name: "setmodel",
    summary: "Choose the model of a job (ingest, agent, judge, or all three) and how much it thinks. By default this is your own choice, kept outside every world and used wherever a world does not choose; --scope world writes this world's own choice into its world.yaml.",
    args: [
      { name: "role", summary: "ingest, agent, judge, or all.", positional: true, required: true },
      { name: "model", summary: '"<provider>/<model>". Leave out to keep the model (with --effort) or to forget the choice.', positional: true },
      { name: "effort", summary: `Thinking effort: ${EFFORTS.join(", ")}, or default. Without a setting, agent and judge calls use low and ingest uses the model's own default.` },
      { name: "scope", summary: "mine (default): your choice for every world. world: this world's own choice." },
    ],
    run(ctx, { role, model, effort, scope }) {
      const roles: Role[] = role === "all" ? ROLES : [role];
      if (!roles.every((r) => ROLES.includes(r))) throw new KworldError("models.unknown_role", `unknown role "${role}"`, `Use ${ROLES.join(", ")}, or all.`);
      if (effort !== undefined && effort !== "default" && !EFFORTS.includes(effort)) throw new KworldError("models.bad_effort", `unknown effort "${effort}"`, `Use ${EFFORTS.join(", ")}, or default.`);
      if (scope !== undefined && scope !== "mine" && scope !== "world") throw new KworldError("models.bad_scope", `unknown scope "${scope}"`, "Use mine or world.");
      const ref = model ? String(model).trim() : undefined;
      // The model must name a provider that exists; the error says which ones do.
      if (ref) parseModelRef(ref, userProviders());
      // The same change to a { ingest, agent, judge, effort: { ... } } record, wherever it is kept. Nothing left: no record.
      const change = (models: Record<string, any> = {}) => {
        for (const r of roles) {
          if (ref) models[r] = ref;
          else if (effort === undefined) delete models[r];
          if (effort === "default") delete models.effort?.[r];
          else if (effort !== undefined) models.effort = { ...models.effort, [r]: effort };
        }
        if (models.effort && !Object.keys(models.effort).length) delete models.effort;
        return Object.keys(models).length ? models : undefined;
      };
      if (scope === "world") {
        editWorldFile(ctx.worldDir, (doc) => {
          const next = change(doc.toJS()?.models);
          if (next) doc.set("models", next);
          else doc.delete("models");
        });
      } else {
        const config = readUserConfig();
        config.models = change(config.models);
        writeUserConfig(config);
      }
      return { scope: scope ?? "mine", roles, model: ref ?? null, effort: effort ?? null };
    },
    text: (r) => `${r.roles.join(", ")}${r.scope === "world" ? " in this world" : ""}: ${r.model ?? (r.effort ? "model kept" : "choice forgotten")}${r.effort ? `, effort ${r.effort}` : ""}`,
  },
  {
    name: "testmodel",
    summary: "Send one very small request to a job's model, or to --model, to check the host, the key and the model name. This uses a few tokens.",
    args: [
      { name: "role", summary: "ingest, agent or judge (default agent).", positional: true },
      { name: "model", summary: 'Test this model instead of the job\'s: "<provider>/<model>".' },
    ],
    async run(ctx, { role, model }) {
      const r: Role = role ?? "agent";
      if (!ROLES.includes(r)) throw new KworldError("models.unknown_role", `unknown role "${r}"`, `Use ${ROLES.join(", ")}.`);
      const asked = model ? String(model).trim() : modelFor(await ctx.world(), r);
      // A test should say at once what is wrong, so nothing is tried again.
      const reply = await (ctx.llm ?? createLlm({ retries: 0 })).complete({ role: r, model: asked, prompt: "Reply with the single word: ready", maxTokens: 2000, effort: "low" });
      return { role: r, asked, provider: reply.provider, answeredBy: reply.model, reply: reply.text.trim().slice(0, 200), usage: reply.usage, ms: reply.ms };
    },
    text: (r) => `${r.answeredBy} (provider ${r.provider}) answered "${r.reply}" in ${r.ms} ms (${spendText(r.usage)})`,
  },
];
