// Operations for connections: what the user saved to call a model (outside every world), and which one each job of a world uses.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { KworldError } from "../core/types.ts";
import { EFFORTS, KNOWN, PROTOCOLS, ROLES, configPath, connectionName, connectionReady, defaultConnection, readUserConfig, resolveConnection, writeUserConfig, type ConnectionConfig, type ConnectionMap, type Effort, type Protocol, type Role } from "../llm/config.ts";
import { connectionFor, createLlm, listModels, spendText } from "../llm/index.ts";
import type { Op } from "./op.ts";

/** A connection as operations show it. Never the key or a header's value. */
function view(name: string, map: ConnectionMap, main?: string) {
  const saved = map[name]!;
  const base = { name, provider: saved.provider ?? null, model: saved.model, effort: saved.effort ?? null, default: name === main, headers: Object.keys(saved.headers ?? {}) };
  try {
    const c = resolveConnection(name, map);
    return { ...base, protocol: c.protocol, baseUrl: c.baseUrl, keySet: !!c.apiKey, keyFrom: c.keyFrom, ready: connectionReady(c) };
  } catch (e) {
    return { ...base, protocol: saved.protocol ?? null, baseUrl: saved.baseUrl ?? "", keySet: !!saved.apiKey, keyFrom: null, ready: false, problem: (e as Error).message };
  }
}

const WHERE = [
  { name: "provider", summary: `A provider kworld knows by name (${Object.keys(KNOWN).join(", ")}), or "other" for any other host, which needs --url and --protocol.`, positional: true, required: true },
  { name: "url", summary: "For another host: its base URL. Anthropic protocol: the server's root, before /v1/messages. OpenAI protocol: the part before /chat/completions." },
  { name: "protocol", summary: "For another host: anthropic (Messages API) or openai (chat completions)." },
  { name: "key", summary: "The API key, or - to read it from standard input. Left out: the key already saved for this provider, else the provider's usual environment variable." },
  { name: "header", summary: 'One extra header for every request, as "Name: value" (a gateway token, a tracing id). "Name:" removes it.' },
] as const;

/** The connection that the arguments describe. A key and headers that are not given are those already saved for it, or for another connection to the same provider. */
async function draft(map: ConnectionMap, input: Record<string, any>): Promise<ConnectionConfig> {
  const id = String(input.provider ?? "").trim();
  const c: ConnectionConfig = { model: String(input.model ?? "").trim() };
  if (KNOWN[id]) c.provider = id;
  else if (id === "other") {
    if (!PROTOCOLS.includes(input.protocol)) throw new KworldError("connections.bad_protocol", `another host needs a protocol${input.protocol ? `, and "${input.protocol}" is not one` : ""}`, `Use ${PROTOCOLS.join(" (the Messages API) or ")} (chat completions).`);
    c.protocol = input.protocol as Protocol;
    c.baseUrl = String(input.url ?? "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\/./.test(c.baseUrl)) throw new KworldError("connections.bad_url", "another host needs its base URL", "For example https://example.com/v1.");
  } else throw new KworldError("connections.unknown_provider", `kworld does not know a provider "${id}"`, `Known by name: ${Object.keys(KNOWN).join(", ")}. For any other host: other, with --url and --protocol.`);
  if (input.effort !== undefined && input.effort !== "default") {
    if (!EFFORTS.includes(input.effort)) throw new KworldError("connections.bad_effort", `unknown effort "${input.effort}"`, `Use ${EFFORTS.join(", ")}, or default.`);
    c.effort = input.effort as Effort;
  }
  const same = map[connectionName(c)] ?? Object.values(map).find((o) => o.provider === c.provider && o.baseUrl === c.baseUrl);
  const key = (input.key === "-" ? await Bun.stdin.text() : String(input.key ?? "")).trim() || same?.apiKey;
  if (key) c.apiKey = key;
  const headers = { ...same?.headers };
  if (input.header !== undefined) {
    const cut = String(input.header).indexOf(":");
    const name = (cut < 0 ? String(input.header) : String(input.header).slice(0, cut)).trim();
    const value = cut < 0 ? "" : String(input.header).slice(cut + 1).trim();
    if (!name || /\s/.test(name)) throw new KworldError("connections.bad_header", `"${input.header}" is not a header`, 'Write it as "Name: value".');
    if (value) headers[name] = value;
    else delete headers[name];
  }
  if (Object.keys(headers).length) c.headers = headers;
  return c;
}

export const connectionOps: Op[] = [
  {
    name: "connections",
    summary: "Show your connections (provider, model, whether a key is set), which one each job of this world uses, and the providers kworld knows by name. Keys and header values are never shown.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const config = readUserConfig();
      const map = config.connections ?? {};
      const main = defaultConnection(config);
      return {
        configFile: configPath(),
        protocols: PROTOCOLS,
        efforts: EFFORTS,
        connections: Object.keys(map).map((name) => view(name, map, main)),
        // What each job uses here: the world's own choice when the user has that connection, else the default.
        jobs: ROLES.map((role) => {
          const own = world.config.connections?.[role] ?? null;
          const uses = own && map[own] ? own : (main ?? null);
          return { role, uses, own, ready: !!uses && view(uses, map).ready };
        }),
        providers: Object.entries(KNOWN).map(([id, k]) => ({ id, name: k.name, needsKey: !!k.keyEnv, ...(k.keyEnv ? { env: k.keyEnv } : {}), ...(k.keys ? { keys: k.keys } : {}), ...(k.web ? { web: k.web } : {}) })),
        budget: world.config.run?.budget ?? {},
      };
    },
    text: (r) =>
      [
        "Connections:",
        ...r.connections.map((c: any) => `  ${c.name}${c.default ? "  (default)" : ""}  ${c.keySet ? `key from ${c.keyFrom}` : c.ready ? "no key needed" : "no key"}${c.provider ? "" : `, ${c.protocol} protocol at ${c.baseUrl}`}${c.headers.length ? `, headers: ${c.headers.join(", ")}` : ""}${c.problem ? `  [${c.problem}]` : ""}`),
        ...(r.connections.length ? [] : ["  none. Add one: kworld connect <provider> <model> --key -"]),
        "In this world:",
        ...r.jobs.map((j: any) => `  ${j.role.padEnd(7)} ${j.uses ?? "no connection"}${j.own && j.own === j.uses ? "  (this world's choice)" : j.own ? `  (the world asks for ${j.own}, which you do not have)` : ""}`),
        `Providers known by name: ${r.providers.map((p: any) => p.id).join(", ")}`,
        `Kept in ${r.configFile}, never in a world.`,
      ].join("\n"),
  },
  {
    name: "connect",
    summary: "Save a connection: a provider, your key for it and one of its models, kept in your user config (outside any world). The first one is your default. Saving the same provider and model again changes that connection (a new key, say).",
    args: [
      WHERE[0],
      { name: "model", summary: "The model's id at that provider.", positional: true, required: true },
      ...WHERE.slice(1),
      { name: "effort", summary: `Thinking effort: ${EFFORTS.join(", ")}. Without it, agent and judge calls use low and ingest uses the model's own default.` },
      { name: "default", summary: "Make this the connection every job uses unless a world says otherwise.", type: "boolean" },
    ],
    async run(_ctx, input) {
      const config = readUserConfig();
      const map = (config.connections ??= {});
      const c = await draft(map, input);
      if (!c.model) throw new KworldError("connections.no_model", "a connection needs a model", "Give the model's id at that provider; `kworld listmodels <provider>` lists them.");
      const name = connectionName(c);
      map[name] = c;
      if (input.default === true || input.default === "true") config.default = name;
      writeUserConfig(config);
      return { connection: view(name, map, defaultConnection(config)), configFile: configPath() };
    },
    text: (r) => `${r.connection.name}${r.connection.default ? " (default)" : ""}: ${r.connection.keySet ? `key from ${r.connection.keyFrom}` : r.connection.ready ? "no key needed" : "no key yet"}\nSaved in ${r.configFile}`,
  },
  {
    name: "disconnect",
    summary: "Forget a connection and its key.",
    args: [{ name: "name", summary: "The connection's name, as `kworld connections` shows it.", positional: true, required: true }],
    run(_ctx, { name }) {
      const config = readUserConfig();
      if (!config.connections?.[name]) throw new KworldError("llm.no_connection", `there is no connection "${name}"`, `Saved: ${Object.keys(config.connections ?? {}).join(", ") || "none"}.`);
      delete config.connections[name];
      if (config.default === name) delete config.default;
      writeUserConfig(config);
      return { removed: name, default: defaultConnection(config) ?? null };
    },
    text: (r) => `${r.removed}: forgotten${r.default ? `. The default is ${r.default}.` : ""}`,
  },
  {
    name: "use",
    summary: "Choose which connection a job of this world uses (ingest, agent, judge, or all), written into its world.yaml; without a connection the job goes back to your default. `use default <connection>` chooses your default, for every world.",
    args: [
      { name: "job", summary: "ingest, agent, judge, all, or default.", positional: true, required: true },
      { name: "connection", summary: "The connection's name, as `kworld connections` shows it.", positional: true },
    ],
    run(ctx, { job, connection }) {
      const config = readUserConfig();
      const name = connection ? String(connection).trim() : undefined;
      if (name && !config.connections?.[name]) throw new KworldError("llm.no_connection", `there is no connection "${name}"`, `Saved: ${Object.keys(config.connections ?? {}).join(", ") || "none"}.`);
      if (job === "default") {
        if (!name) throw new KworldError("connections.no_name", "say which connection is the default", "kworld use default <connection>");
        config.default = name;
        writeUserConfig(config);
        return { job, connection: name };
      }
      const roles: Role[] = job === "all" ? ROLES : [job];
      if (!roles.every((r) => ROLES.includes(r))) throw new KworldError("connections.unknown_job", `unknown job "${job}"`, `Use ${ROLES.join(", ")}, all, or default.`);
      // world.yaml is changed in place and keeps its comments.
      const path = join(ctx.worldDir, "world.yaml");
      const doc = parseDocument(readFileSync(path, "utf8"));
      const own: Record<string, string> = { ...doc.toJS()?.connections };
      for (const r of roles) {
        if (name) own[r] = name;
        else delete own[r];
      }
      if (Object.keys(own).length) doc.set("connections", own);
      else doc.delete("connections");
      writeFileSync(path, doc.toString({ lineWidth: 0 }));
      return { job, connection: name ?? null };
    },
    text: (r) => (r.job === "default" ? `Your default is ${r.connection}.` : `${r.job} in this world: ${r.connection ?? "your default"}`),
  },
  {
    name: "listmodels",
    summary: "List the models a provider offers, as its own list says. This also shows that the provider can be reached, and at most providers that the key is accepted.",
    args: [...WHERE],
    async run(_ctx, input) {
      const c = await draft(readUserConfig().connections ?? {}, input);
      return { models: await listModels(resolveConnection("draft", { draft: c })) };
    },
    text: (r) => (r.models.length ? r.models.join("\n") : "The provider lists no models."),
  },
  {
    name: "testconnection",
    summary: "Send one very small request through a connection, to check the provider, the key and the model's id. This uses a few tokens.",
    args: [{ name: "name", summary: "The connection's name. Left out: the one this world's agent job uses.", positional: true }],
    async run(ctx, { name }) {
      const connection = name ? String(name).trim() : connectionFor(await ctx.world(), "agent");
      // A test should say at once what is wrong, so nothing is tried again.
      const reply = await (ctx.llm ?? createLlm({ retries: 0 })).complete({ role: "agent", connection, prompt: "Reply with the single word: ready", maxTokens: 2000 });
      return { connection, provider: reply.provider, answeredBy: reply.model, reply: reply.text.trim().slice(0, 200), usage: reply.usage, ms: reply.ms };
    },
    text: (r) => `${r.answeredBy} (${r.provider}) answered "${r.reply}" in ${r.ms} ms (${spendText(r.usage)})`,
  },
];
