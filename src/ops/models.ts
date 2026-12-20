// Operations for model settings: the user's providers (outside every world) and the model of each role in a world.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { KworldError } from "../core/types.ts";
import { BUILT_IN, PROTOCOLS, PROVIDER_ID, configPath, parseModelRef, providerIds, providerReady, readUserConfig, resolveProvider, userProviders, writeUserConfig, type Protocol, type ProviderMap } from "../llm/config.ts";
import { DEFAULT_MODELS, EFFORTS, ROLES, createLlm, spendText, type Role } from "../llm/index.ts";
import type { Op } from "./op.ts";

/** A provider as operations show it: where it points and whether it can be used. Never the key or a header's value. */
function providerView(id: string, map: ProviderMap) {
  const builtIn = id === "anthropic" || id === "openai";
  try {
    const p = resolveProvider(id, map);
    return { id, builtIn, protocol: p.protocol, baseUrl: p.baseUrl, keySet: !!p.apiKey, keyFrom: p.keyFrom, headers: Object.keys(p.headers), ready: providerReady(p), ...(builtIn ? { env: BUILT_IN[p.protocol].keyEnv } : {}) };
  } catch (e) {
    return { id, builtIn, protocol: map[id]?.protocol ?? null, baseUrl: map[id]?.baseUrl ?? "", keySet: !!map[id]?.apiKey, keyFrom: null, headers: Object.keys(map[id]?.headers ?? {}), ready: false, problem: (e as Error).message };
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
    summary: "Show the providers that are set up (host, protocol, whether a key is set) and which model each role uses. Keys and header values are never shown.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const map = userProviders();
      return {
        configFile: configPath(),
        protocols: PROTOCOLS,
        efforts: EFFORTS,
        providers: providerIds(map).map((id) => providerView(id, map)),
        roles: ROLES.map((role) => {
          const ref = world.config.models?.[role] ?? DEFAULT_MODELS[role];
          const base = { role, ref, fromWorld: world.config.models?.[role] !== undefined, effort: world.config.models?.effort?.[role] ?? null };
          try {
            const { provider, model } = parseModelRef(ref, map);
            return { ...base, provider, model, ready: providerView(provider, map).ready };
          } catch (e) {
            // A world made elsewhere can name a provider this user has not set up.
            return { ...base, provider: ref.split("/")[0], model: ref, ready: false, problem: (e as Error).message };
          }
        }),
        agents: world.config.run?.agents?.provider ?? "scripted",
        budget: world.config.run?.budget ?? {},
      };
    },
    text: (r) =>
      [
        ...r.roles.map((x: any) => `${x.role.padEnd(7)} ${x.ref}${x.fromWorld ? "" : "  (default)"}${x.effort ? `  effort ${x.effort}` : ""}  ${x.ready ? "ready" : (x.problem ?? "provider has no key")}`),
        `agents  ${r.agents}`,
        "Providers:",
        ...r.providers.map(
          (p: any) =>
            `  ${p.id.padEnd(10)} ${p.protocol ?? "?"} protocol, ${p.baseUrl || "no base URL"}, ${p.keySet ? `key from ${p.keyFrom}` : p.ready ? "no key (none needed)" : `no key${p.env ? ` (set ${p.env}, or use setprovider)` : ""}`}${p.headers.length ? `, headers: ${p.headers.join(", ")}` : ""}${p.problem ? `  [${p.problem}]` : ""}`,
        ),
        `Kept in ${r.configFile}, never in a world.`,
      ].join("\n"),
  },
  {
    name: "setprovider",
    summary:
      "Add or change a model provider in your user config (outside any world): your own host, key and headers. `anthropic` and `openai` exist already; any other name is a provider of your own, used as <name>/<model>.",
    args: [
      { name: "id", summary: "Provider name: anthropic, openai, or one plain word of your choice.", positional: true, required: true },
      { name: "protocol", summary: "For your own provider: anthropic (Messages API) or openai (chat completions)." },
      { name: "url", summary: "Base URL. Anthropic protocol: the server's root, before /v1/messages. OpenAI protocol: the part before /chat/completions." },
      { name: "key", summary: "The API key, or - to read it from standard input. An empty value forgets the key." },
      { name: "header", summary: 'One extra header for every request, as "Name: value" (a gateway token, a tracing id). "Name:" removes it.' },
      { name: "remove", summary: "Forget this provider's saved settings.", type: "boolean" },
    ],
    async run(_ctx, { id, protocol, url, key, header, remove }) {
      const name = String(id).trim();
      if (!PROVIDER_ID.test(name)) throw new KworldError("models.bad_provider_name", `"${name}" cannot be a provider name`, "Use lower-case letters, digits, - and _, starting with a letter.");
      const builtIn = name === "anthropic" || name === "openai";
      const config = readUserConfig();
      config.providers ??= {};
      if (remove) delete config.providers[name];
      else {
        const next = { ...config.providers[name] };
        if (protocol !== undefined) {
          if (!PROTOCOLS.includes(protocol)) throw new KworldError("models.bad_protocol", `unknown protocol "${protocol}"`, `Use ${PROTOCOLS.join(" or ")}.`);
          if (builtIn && protocol !== name) throw new KworldError("models.bad_protocol", `the provider "${name}" always speaks the ${name} protocol`, "Give your provider another name to use a different protocol.");
          if (!builtIn) next.protocol = protocol as Protocol;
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
        if (!builtIn && (!next.protocol || !next.baseUrl)) {
          throw new KworldError("models.incomplete_provider", `the provider "${name}" needs a protocol and a base URL`, `For example: kworld setprovider ${name} --protocol openai --url https://example.com/v1 --key -`);
        }
        config.providers[name] = next;
      }
      writeUserConfig(config);
      const map = userProviders();
      return { removed: !!remove, provider: builtIn || map[name] ? providerView(name, map) : { id: name }, configFile: configPath() };
    },
    text: (r) =>
      r.provider.protocol
        ? `${r.provider.id}: ${r.provider.protocol} protocol, ${r.provider.baseUrl}, ${r.provider.keySet ? `key set (from ${r.provider.keyFrom})` : "no key"}${r.provider.headers.length ? `, headers: ${r.provider.headers.join(", ")}` : ""}\nSaved in ${r.configFile}`
        : `${r.provider.id}: removed\nSaved in ${r.configFile}`,
  },
  {
    name: "setmodel",
    summary: "Choose the model for a role (ingest, agent or judge) in this world's world.yaml, and how much it thinks.",
    args: [
      { name: "role", summary: "ingest, agent or judge.", positional: true, required: true },
      { name: "model", summary: 'A Claude model id, or "<provider>/<model>". Leave out to keep the model (with --effort) or to go back to the default.', positional: true },
      { name: "effort", summary: `Thinking effort: ${EFFORTS.join(", ")}, or default. Without a setting, agent and judge calls use low and ingest uses the model's own default.` },
    ],
    run(ctx, { role, model, effort }) {
      if (!ROLES.includes(role)) throw new KworldError("models.unknown_role", `unknown role "${role}"`, `Use ${ROLES.join(", ")}.`);
      if (effort !== undefined && effort !== "default" && !EFFORTS.includes(effort)) throw new KworldError("models.bad_effort", `unknown effort "${effort}"`, `Use ${EFFORTS.join(", ")}, or default.`);
      // The model must name a provider this user has; the error says which ones exist.
      if (model) parseModelRef(String(model).trim(), userProviders());
      editWorldFile(ctx.worldDir, (doc) => {
        if (model) doc.setIn(["models", role], String(model).trim());
        else if (effort === undefined) doc.deleteIn(["models", role]);
        if (effort === "default") {
          doc.deleteIn(["models", "effort", role]);
          const left = doc.getIn(["models", "effort"]) as { items?: unknown[] } | undefined;
          if (left && !left.items?.length) doc.deleteIn(["models", "effort"]);
        } else if (effort !== undefined) doc.setIn(["models", "effort", role], effort);
        const models = doc.get("models") as { items?: unknown[] } | undefined;
        if (models && !models.items?.length) doc.delete("models");
      });
      const after = parseDocument(readFileSync(join(ctx.worldDir, "world.yaml"), "utf8")).toJS()?.models ?? {};
      return { role, model: after[role] ?? DEFAULT_MODELS[role as Role], default: after[role] === undefined, effort: after.effort?.[role] ?? null };
    },
    text: (r) => `${r.role}: ${r.model}${r.default ? " (default)" : ""}${r.effort ? `, effort ${r.effort}` : ""}`,
  },
  {
    name: "testmodel",
    summary: "Send one very small request to a role's model, or to --model, to check the host, the key and the model name. This uses a few tokens.",
    args: [
      { name: "role", summary: "ingest, agent or judge (default agent).", positional: true },
      { name: "model", summary: 'Test this model instead of the role\'s: a Claude model id or "<provider>/<model>".' },
    ],
    async run(ctx, { role, model }) {
      const r: Role = role ?? "agent";
      if (!ROLES.includes(r)) throw new KworldError("models.unknown_role", `unknown role "${r}"`, `Use ${ROLES.join(", ")}.`);
      const asked = model ? String(model).trim() : ((await ctx.world()).config.models?.[r] ?? DEFAULT_MODELS[r]);
      // A test should say at once what is wrong, so nothing is tried again.
      const reply = await (ctx.llm ?? createLlm({ retries: 0 })).complete({ role: r, model: asked, prompt: "Reply with the single word: ready", maxTokens: 2000, effort: "low" });
      return { role: r, asked, provider: reply.provider, answeredBy: reply.model, reply: reply.text.trim().slice(0, 200), usage: reply.usage, ms: reply.ms };
    },
    text: (r) => `${r.answeredBy} (provider ${r.provider}) answered "${r.reply}" in ${r.ms} ms (${spendText(r.usage)})`,
  },
];
