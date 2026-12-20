// Operations behind the lab: model settings, the build history of a world, and
// saved runs. Like every operation they work the same from the CLI, over HTTP and
// as library calls.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseDocument } from "yaml";
import { checkWorld } from "../core/check.ts";
import { showValue, viewEvent } from "../core/context.ts";
import { listFiles } from "../core/files.ts";
import { appendJournal, buildOrder, readJournal } from "../core/journal.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import { addSourceText } from "../ingest/text.ts";
import { BUILT_IN, PROTOCOLS, PROVIDER_ID, configPath, parseModelRef, providerIds, providerReady, readUserConfig, resolveProvider, userProviders, writeUserConfig, type Protocol, type ProviderMap } from "../llm/config.ts";
import { DEFAULT_MODELS, EFFORTS, ROLES, createLlm, spendText, type Role } from "../llm/index.ts";
import type { Op } from "../ops.ts";

/** A provider as operations show it: where it points and whether it can be used. Never the key or a header's value. */
function providerView(id: string, map: ProviderMap) {
  const builtIn = id === "anthropic" || id === "openai";
  try {
    const p = resolveProvider(id, map);
    return { id, builtIn, protocol: p.protocol, baseUrl: p.baseUrl, keySet: !!p.apiKey, keyFrom: p.keyFrom, headers: Object.keys(p.headers), ready: providerReady(p), ...(builtIn ? { env: BUILT_IN[p.protocol].keyEnv[0] } : {}) };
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

/** Claims files in the order they entered the world, as paths relative to the world directory. */
function orderedFiles(worldDir: string): string[] {
  const files = listFiles(join(worldDir, "claims"), ".yaml").map((f) => relative(worldDir, f));
  return buildOrder(files, readJournal(worldDir));
}

const keyOf = (d: Diagnostic) => `${d.code}\u0000${d.file ?? ""}\u0000${d.message}`;

export const labOps: Op[] = [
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
    name: "setagents",
    summary: "Choose who decides for characters in a run: scripted (pack code) or model (a language model).",
    args: [{ name: "provider", summary: "scripted or model.", positional: true, required: true }],
    run(ctx, { provider }) {
      if (provider !== "scripted" && provider !== "model") throw new KworldError("run.bad_agents", `unknown agent provider "${provider}"`, "Use scripted or model.");
      editWorldFile(ctx.worldDir, (doc) => doc.setIn(["run", "agents", "provider"], provider));
      return { agents: provider };
    },
    text: (r) => `agents: ${r.agents}`,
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
  {
    name: "addsource",
    summary: "Save a text as sources/<work>/<name>.txt, ready for `ingest text <work>/<name>`.",
    args: [
      { name: "work", summary: "The work the text belongs to, e.g. a novel's short name.", positional: true, required: true },
      { name: "name", summary: "Name of this part, e.g. 011.", positional: true, required: true },
      { name: "file", summary: "Read the text from this file." },
      { name: "text", summary: "The text itself (used by the console)." },
    ],
    run(ctx, { work, name, file, text }) {
      const body = typeof text === "string" ? text : file ? readFileSync(String(file), "utf8") : "";
      return addSourceText(ctx.worldDir, String(work), String(name), body);
    },
    text: (r) => `Saved ${r.path}. Next: kworld ingest text ${r.id}`,
  },
  {
    name: "journal",
    summary: "Show the world's journal: what was added and ingested, in order, by whom and with what result.",
    args: [
      { name: "limit", summary: "Show only the last N entries.", type: "number" },
      { name: "id", summary: "Show one entry with the full exchange kept for it: what the model was sent and what it answered, call by call." },
    ],
    run(ctx, { limit, id }) {
      const all = readJournal(ctx.worldDir);
      if (id) {
        const entry = all.find((e) => e.id === id);
        if (!entry) throw new KworldError("journal.not_found", `no journal entry "${id}"`, "`kworld journal` lists them.");
        // The raw exchange is not committed with the world, so it can be missing on another computer.
        const rawPath = entry.raw ? join(ctx.worldDir, entry.raw) : null;
        return { ...entry, exchange: rawPath && existsSync(rawPath) ? JSON.parse(readFileSync(rawPath, "utf8")) : null };
      }
      return limit ? all.slice(-Number(limit)) : all;
    },
    text: (r) =>
      !Array.isArray(r)
        ? [
            `${r.at}  ${r.op}${r.kind ? ` ${r.kind}` : ""}  ${r.source ?? ""}${r.by ? `  by ${r.by}` : ""}${r.note ? `  (${r.note})` : ""}`,
            ...(r.steps ?? []).map((s: any) => `    ${s.ok ? "ok  " : "FAIL"} ${s.step}: ${s.note}`),
            ...(r.exchange?.exchanges ?? []).flatMap((x: any, i: number) => [`--- call ${i + 1}${x.step ? ` (${x.step})` : ""}: sent ---`, x.prompt, `--- call ${i + 1}: answered ---`, x.reply ?? `(no answer: ${x.error ?? "unknown"})`]),
            r.exchange ? "" : "No full exchange is kept for this entry.",
          ]
            .filter(Boolean)
            .join("\n")
        : r.length
        ? r
            .map((e: any) =>
              [
                `${e.at}  ${e.op}${e.kind ? ` ${e.kind}` : ""}  ${e.source ?? ""}${e.by ? `  by ${e.by}` : ""}${e.note ? `  (${e.note})` : ""}`,
                ...(e.steps ?? []).map((s: any) => `    ${s.ok ? "ok  " : "FAIL"} ${s.step}: ${s.note}`),
                e.result ? `    -> ${e.result.entities} names, ${e.result.claims} claims, ${e.result.events} events, ${e.result.errors} errors, ${e.result.warnings} warnings` : "",
              ]
                .filter(Boolean)
                .join("\n"),
            )
            .join("\n")
        : "The journal is empty: nothing was added through kworld yet.",
  },
  {
    name: "record",
    summary: "Write a journal entry for a claims file made outside kworld (by an agent or by hand), so the build history shows it.",
    args: [
      { name: "source", summary: "Source id of the claims file.", positional: true, required: true },
      { name: "by", summary: "Who made it, e.g. \"Claude (agent), skill ingest-chapter\"." },
      { name: "note", summary: "Anything worth keeping about how it was done." },
    ],
    async run(ctx, { source, by, note }) {
      const world = await ctx.world();
      const src = world.sources.get(String(source));
      if (!src?.file) throw new KworldError("source.not_found", `no source "${source}"`, "`kworld sources` lists them.");
      const mine = checkWorld(world).filter((d) => d.file === src.file && d.severity !== "info");
      const errors = mine.filter((d) => d.severity === "error").length;
      const counts = { entities: world.decisions.filter((d) => d.source === src.id).length, claims: world.claims.filter((c) => c.source === src.id).length, events: world.events.filter((e) => e.source === src.id).length };
      return appendJournal(ctx.worldDir, {
        op: "ingest",
        kind: "manual",
        source: src.id,
        file: src.file,
        by: by ?? src.wasAttributedTo ?? "unknown",
        steps: [{ step: "check", ok: !errors, note: errors ? `${errors} errors, ${mine.length - errors} warnings` : `no errors, ${mine.length} warnings; ${counts.entities} names, ${counts.claims} claims, ${counts.events} events` }],
        result: { ...counts, errors, warnings: mine.length - errors },
        ...(note ? { note: String(note) } : {}),
      });
    },
    text: (r) => `Recorded ${r.source} in the journal (${r.result.entities} names, ${r.result.claims} claims, ${r.result.events} events, ${r.result.errors} errors).`,
  },
  {
    name: "steps",
    summary: "List the sources in the order they entered the world, with what each one added, and the texts not ingested yet.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const journal = readJournal(ctx.worldDir);
      const all = checkWorld(world);
      const steps = orderedFiles(ctx.worldDir).map((file, i) => {
        const source = [...world.sources.values()].find((s) => s.file === file);
        const decisions = source ? world.decisions.filter((d) => d.source === source.id) : [];
        const mine = all.filter((d) => d.file === file);
        const tries = journal.filter((e) => e.op === "ingest" && e.file === file);
        const last = tries.at(-1);
        return {
          attempts: tries.length,
          failedAttempts: tries.filter((e) => e.note === "failed").length,
          n: i + 1,
          file,
          source: source?.id ?? null,
          title: source?.title ?? file,
          kind: source?.kind ?? null,
          by: last?.by ?? source?.wasAttributedTo ?? null,
          at: last?.at ?? source?.generatedAt ?? null,
          journalled: !!last,
          names: decisions.length,
          newEntities: decisions.filter((d) => d.how === "new entity").length,
          claims: source ? world.claims.filter((c) => c.source === source.id).length : 0,
          events: source ? world.events.filter((e) => e.source === source.id).length : 0,
          errors: mine.filter((d) => d.severity === "error").length,
          warnings: mine.filter((d) => d.severity === "warning").length,
        };
      });
      // Raw texts that have no claims file yet.
      const have = new Set(steps.map((s) => s.file));
      const pending = listFiles(join(ctx.worldDir, "sources"), ".txt")
        .map((f) => relative(join(ctx.worldDir, "sources"), f).replace(/\.txt$/, ""))
        .filter((id) => id.split("/").length === 2 && !have.has(join("claims", `${id}.yaml`)))
        .map((id) => ({ id, path: join("sources", `${id}.txt`), chars: statSync(join(ctx.worldDir, "sources", `${id}.txt`)).size, failed: journal.filter((e) => e.op === "ingest" && e.source === id && e.note === "failed").map((e) => e.id) }));
      // Findings that belong to no step: about world.yaml, a pack, or a file that is not in the build order.
      const loose = all.filter((d) => d.severity !== "info" && !(d.file && have.has(d.file)));
      return { steps, pending, loose, totals: { entities: world.entities.size, claims: world.claims.length, events: world.events.length } };
    },
    text: (r) =>
      [
        ...r.steps.map((s: any) => `${String(s.n).padStart(3)}  ${s.file}  +${s.newEntities} entities (${s.names} names), ${s.claims} claims, ${s.events} events${s.errors ? `, ${s.errors} errors` : ""}${s.by ? `  [${s.by}]` : ""}`),
        r.pending.length ? `Not ingested yet: ${r.pending.map((p: any) => p.id).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
  },
  {
    name: "step",
    summary: "Show what one step of the build changed: the world with the first N sources, compared with the first N-1.",
    args: [{ name: "n", summary: "Step number, from `kworld steps`.", positional: true, required: true, type: "number" }],
    async run(ctx, { n }) {
      const files = orderedFiles(ctx.worldDir);
      const at = Number(n);
      if (!(at >= 1 && at <= files.length)) throw new KworldError("step.out_of_range", `there are ${files.length} steps`, "`kworld steps` lists them.");
      const abs = (list: string[]) => list.map((f) => join(ctx.worldDir, f));
      const [before, after] = await Promise.all([World.load(ctx.worldDir, { files: abs(files.slice(0, at - 1)) }), World.load(ctx.worldDir, { files: abs(files.slice(0, at)) })]);
      const file = files[at - 1]!;
      const source = [...after.sources.values()].find((s) => s.file === file);
      const was = new Map(checkWorld(before).map((d) => [keyOf(d), d]));
      const now = new Map(checkWorld(after).map((d) => [keyOf(d), d]));
      const serious = (d: Diagnostic) => d.severity !== "info";
      const totals = (w: World) => ({ entities: w.entities.size, claims: w.claims.length, events: w.events.length });
      // What each claim of this source did to the world as it stood before the step.
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      const eventTitle = (id?: string) => (id ? after.events.find((e) => e.id === id)?.title : undefined);
      const mine = source ? after.claims.filter((c) => c.source === source.id) : [];
      const claims = mine.map((c) => {
        // A fact that an event of this source started is a change of state: it may have ended what held before.
        // Any other fact is a statement, compared with what the other sources state about the same thing.
        const prior = before.entities.has(c.subject) ? before.claims.filter((p) => p.subject === c.subject && p.prop === c.prop && !p.startedBy) : null;
        const effect = c.startedBy ? "event" : !prior ? "new entity" : !prior.length ? "new fact" : prior.some((p) => same(p.value, c.value)) ? "confirms" : after.registry.props.get(c.prop)?.many ? "adds" : "differs";
        const replaced = c.startedBy ? after.claims.filter((p) => p.subject === c.subject && p.prop === c.prop && p.endedBy === c.startedBy) : [];
        return {
          subject: c.subject,
          subjectName: after.entities.get(c.subject)?.names[0] ?? c.subject,
          prop: c.prop,
          value: c.value,
          text: showValue(after, c.value),
          effect,
          ...(effect === "differs" || effect === "adds" ? { was: [...new Set(prior!.map((p) => showValue(after, p.value)))] } : {}),
          ...(replaced.length ? { was: [...new Set(replaced.map((p) => showValue(after, p.value)))] } : {}),
          ...(c.startedBy ? { byEvent: eventTitle(c.startedBy) } : {}),
          quote: c.quote?.exact,
        };
      });
      const myEvents = new Set(source ? after.events.filter((e) => e.source === source.id).map((e) => e.id) : []);
      // Facts an event ended without putting another value in their place; the replaced ones are listed with what replaced them.
      const ended = after.claims
        .filter((c) => c.endedBy && myEvents.has(c.endedBy) && !mine.some((m) => m.startedBy === c.endedBy && m.subject === c.subject && m.prop === c.prop))
        .map((c) => ({ subject: c.subject, subjectName: after.entities.get(c.subject)?.names[0] ?? c.subject, prop: c.prop, text: showValue(after, c.value), source: c.source, byEvent: eventTitle(c.endedBy) }));
      const journal = readJournal(ctx.worldDir);
      const about = journal.filter((e) => e.file === file || (source && e.source === source.id));
      // Decisions made when this source was added (by the try that is in the world) and by a later `resolve`,
      // and decisions other sources' steps made about statements of this one.
      const keptAt = about.findLastIndex((e) => e.op === "ingest" && e.note !== "failed");
      const stamped = (entries: typeof journal) => entries.flatMap((e) => (e.resolved ?? []).map((d) => ({ ...d, at: e.at, entry: e.id, step: e.source })));
      const touches = (d: { values?: { claims: { source: string }[] }[] }) => !!source && !!d.values?.some((v) => v.claims.some((c) => c.source === source.id));
      return {
        n: at,
        of: files.length,
        file,
        source: source ?? null,
        journal: about,
        resolve: { own: stamped(about.slice(Math.max(keptAt, 0))), later: stamped(journal.filter((e) => !about.includes(e))).filter(touches) },
        before: totals(before),
        after: totals(after),
        names: source ? after.decisions.filter((d) => d.source === source.id) : [],
        newEntities: [...after.entities.values()].filter((e) => !before.entities.has(e.id)).map((e) => ({ id: e.id, name: e.names[0] ?? e.id, type: e.type })),
        events: source ? after.events.filter((e) => e.source === source.id).map((e) => viewEvent(after, e)) : [],
        claims: mine.length,
        update: { claims, ended },
        // Rules a model judges are part of the world's rules, but no step of the build runs them.
        judges: [...after.registry.judges.values()].map((j) => ({ id: j.id, summary: j.summary })),
        diagnostics: {
          // Everything the checker says about this step's own file.
          own: [...now.values()].filter((d) => d.file === file && serious(d)),
          added: [...now].filter(([k, d]) => !was.has(k) && serious(d)).map(([, d]) => d),
          gone: [...was].filter(([k, d]) => !now.has(k) && serious(d)).map(([, d]) => d),
        },
      };
    },
    text: (r) =>
      [
        `Step ${r.n} of ${r.of}: ${r.file}${r.source?.title ? `  (${r.source.title})` : ""}`,
        `World: ${r.before.entities} -> ${r.after.entities} entities, ${r.before.claims} -> ${r.after.claims} claims, ${r.before.events} -> ${r.after.events} events`,
        `Names: ${r.names.filter((d: any) => d.how === "new entity").length} new, ${r.names.filter((d: any) => d.how === "matched by name").length} matched by name, ${r.names.filter((d: any) => d.how === "explicit id").length} by id, ${r.names.filter((d: any) => d.how === "ambiguous name").length} unclear`,
        ...r.diagnostics.added.map((d: any) => `  new ${d.severity} ${d.code}: ${d.message}`),
        ...r.diagnostics.gone.map((d: any) => `  gone ${d.severity} ${d.code}: ${d.message}`),
      ].join("\n"),
  },
  {
    name: "runs",
    summary: "List saved runs, or show one with its log and frames.",
    args: [{ name: "id", summary: "Run id, to show that run.", positional: true }],
    run(ctx, { id }) {
      const dir = join(ctx.worldDir, "runs");
      const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
      if (id) {
        const at = join(dir, String(id).replace(/[\\/]/g, ""));
        if (!existsSync(join(at, "run.json"))) throw new KworldError("run.not_found", `no saved run "${id}"`, "`kworld runs` lists them.");
        return { ...JSON.parse(readFileSync(join(at, "run.json"), "utf8")), map: existsSync(join(at, "map.json")) ? JSON.parse(readFileSync(join(at, "map.json"), "utf8")) : null, frames: lines(join(at, "frames.jsonl")), log: lines(join(at, "log.jsonl")) };
      }
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => existsSync(join(dir, name, "run.json")))
        .map((name) => JSON.parse(readFileSync(join(dir, name, "run.json"), "utf8")))
        .sort((a, b) => String(b.startedAt ?? b.id).localeCompare(String(a.startedAt ?? a.id)));
    },
    text: (r) =>
      Array.isArray(r)
        ? r.map((x: any) => `${x.id}  seed ${x.seed}, ${x.steps} steps, ${x.provider}${x.events !== undefined ? `, ${x.events} events` : ""}`).join("\n") || "No saved runs."
        : `${r.id}: ${r.log.length} log entries, ${r.frames.length} frames`,
  },
];
