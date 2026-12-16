// Operations behind the lab: model settings, the build history of a world, and
// saved runs. Like every operation they work the same from the CLI, over HTTP and
// as library calls.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseDocument } from "yaml";
import { checkWorld } from "../core/check.ts";
import { viewEvent } from "../core/context.ts";
import { listFiles } from "../core/files.ts";
import { appendJournal, buildOrder, readJournal } from "../core/journal.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import { addSourceText } from "../ingest/text.ts";
import { PROVIDERS, configPath, credentials, parseModelRef, priceOf, readUserConfig, writeUserConfig, type ProviderId } from "../llm/config.ts";
import { DEFAULT_MODELS, ROLES, createLlm, noSpend, spendText, type Role, type Spend } from "../llm/index.ts";
import type { Op } from "../ops.ts";

const providerId = (text: string): ProviderId => {
  if (text !== "anthropic" && text !== "openai") throw new KworldError("models.unknown_provider", `unknown provider "${text}"`, "Use anthropic or openai.");
  return text;
};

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
    summary: "Show which model each role uses and whether a key is set for its provider. Keys are never shown.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const providers = (Object.keys(PROVIDERS) as ProviderId[]).map((id) => {
        const cred = credentials(id);
        return { id, name: PROVIDERS[id].name, note: PROVIDERS[id].note, keySet: !!cred.apiKey, keyFrom: cred.from, baseUrl: cred.baseUrl, env: PROVIDERS[id].keyEnv[0] };
      });
      return {
        configFile: configPath(),
        providers,
        roles: ROLES.map((role) => {
          const ref = world.config.models?.[role] ?? DEFAULT_MODELS[role];
          const { provider, model } = parseModelRef(ref);
          const cred = credentials(provider);
          return { role, ref, provider, model, fromWorld: world.config.models?.[role] !== undefined, price: priceOf(model), ready: !!cred.apiKey || (provider === "openai" && cred.baseUrl !== PROVIDERS.openai.defaultUrl) };
        }),
        agents: world.config.run?.agents?.provider ?? "scripted",
        budget: world.config.run?.budget ?? {},
      };
    },
    text: (r) =>
      [
        ...r.roles.map((x: any) => `${x.role.padEnd(7)} ${x.ref}${x.fromWorld ? "" : "  (default)"}  ${x.ready ? "ready" : "no key"}${x.price ? `  $${x.price.input}/$${x.price.output} per million tokens in/out` : ""}`),
        `agents  ${r.agents}`,
        ...r.providers.map((p: any) => `${p.name}: ${p.keySet ? `key from ${p.keyFrom}` : `no key (set ${p.env}, or use setkey)`}, ${p.baseUrl}`),
        `Keys are kept in ${r.configFile}, never in a world.`,
      ].join("\n"),
  },
  {
    name: "setkey",
    summary: "Save or remove a provider's API key in your user config (outside any world). `--key -` reads it from standard input.",
    args: [
      { name: "provider", summary: "anthropic or openai.", positional: true, required: true },
      { name: "key", summary: "The key, or - to read it from standard input." },
      { name: "url", summary: "Base URL, for an OpenAI-compatible server or a proxy." },
      { name: "remove", summary: "Forget the saved key and URL for this provider.", type: "boolean" },
    ],
    async run(_ctx, { provider, key, url, remove }) {
      const id = providerId(provider);
      const config = readUserConfig();
      config.providers ??= {};
      if (remove) delete config.providers[id];
      else {
        const value = key === "-" ? (await Bun.stdin.text()).trim() : typeof key === "string" ? key.trim() : undefined;
        if (!value && !url) throw new KworldError("models.nothing_to_set", "give --key or --url");
        config.providers[id] = { ...config.providers[id], ...(value ? { apiKey: value } : {}), ...(url !== undefined ? { baseUrl: String(url).trim() || undefined } : {}) };
      }
      writeUserConfig(config);
      const cred = credentials(id);
      return { provider: id, keySet: !!cred.apiKey, keyFrom: cred.from, baseUrl: cred.baseUrl, configFile: configPath() };
    },
    text: (r) => `${r.provider}: ${r.keySet ? `key set (from ${r.keyFrom})` : "no key"}, ${r.baseUrl}\nSaved in ${r.configFile}`,
  },
  {
    name: "setmodel",
    summary: "Choose the model for a role (ingest, agent or judge) in this world's world.yaml.",
    args: [
      { name: "role", summary: "ingest, agent or judge.", positional: true, required: true },
      { name: "model", summary: 'A Claude model id, or "<provider>/<model>" (anthropic or openai). Leave out to go back to the default.', positional: true },
    ],
    run(ctx, { role, model }) {
      if (!ROLES.includes(role)) throw new KworldError("models.unknown_role", `unknown role "${role}"`, `Use ${ROLES.join(", ")}.`);
      editWorldFile(ctx.worldDir, (doc) => (model ? doc.setIn(["models", role], String(model).trim()) : doc.deleteIn(["models", role])));
      return { role, model: model ?? DEFAULT_MODELS[role as Role], default: !model };
    },
    text: (r) => `${r.role}: ${r.model}${r.default ? " (default)" : ""}`,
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
    summary: "Send one very small request to a role's model, to check the key and the model name. This costs a few tokens.",
    args: [{ name: "role", summary: "ingest, agent or judge (default agent).", positional: true }],
    async run(ctx, { role }) {
      const r: Role = role ?? "agent";
      if (!ROLES.includes(r)) throw new KworldError("models.unknown_role", `unknown role "${r}"`, `Use ${ROLES.join(", ")}.`);
      const world = await ctx.world();
      const model = world.config.models?.[r] ?? DEFAULT_MODELS[r];
      const reply = await (ctx.llm ?? createLlm()).complete({ role: r, model, prompt: "Reply with the single word: ready", maxTokens: 2000 });
      return { role: r, asked: model, answeredBy: reply.model, reply: reply.text.trim().slice(0, 200), usage: reply.usage, cost: reply.cost, ms: reply.ms };
    },
    text: (r) => `${r.answeredBy} answered "${r.reply}" in ${r.ms} ms (${spendText({ ...r.usage, cost: r.cost })})`,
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
    args: [{ name: "limit", summary: "Show only the last N entries.", type: "number" }],
    run(ctx, { limit }) {
      const all = readJournal(ctx.worldDir);
      return limit ? all.slice(-Number(limit)) : all;
    },
    text: (r) =>
      r.length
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
        const last = journal.filter((e) => e.op === "ingest" && e.file === file).pop();
        return {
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
        .map((id) => ({ id, path: join("sources", `${id}.txt`), chars: statSync(join(ctx.worldDir, "sources", `${id}.txt`)).size }));
      return { steps, pending, totals: { entities: world.entities.size, claims: world.claims.length, events: world.events.length } };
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
      return {
        n: at,
        of: files.length,
        file,
        source: source ?? null,
        journal: readJournal(ctx.worldDir).filter((e) => e.file === file || (source && e.source === source.id)),
        before: totals(before),
        after: totals(after),
        names: source ? after.decisions.filter((d) => d.source === source.id) : [],
        newEntities: [...after.entities.values()].filter((e) => !before.entities.has(e.id)).map((e) => ({ id: e.id, name: e.names[0] ?? e.id, type: e.type })),
        events: source ? after.events.filter((e) => e.source === source.id).map((e) => viewEvent(after, e)) : [],
        claims: source ? after.claims.filter((c) => c.source === source.id).length : 0,
        diagnostics: {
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
  {
    name: "setprice",
    summary: "Set a model's price in your user config, in US dollars per million tokens, so its calls show a cost. kworld knows list prices for Claude models only.",
    args: [
      { name: "model", summary: "Model id as the provider reports it, e.g. kimi-for-coding.", positional: true, required: true },
      { name: "input", summary: "Price of a million input tokens.", positional: true },
      { name: "output", summary: "Price of a million output tokens.", positional: true },
      { name: "cached", summary: "Price of a million input tokens read from the provider's cache (default: a tenth of the input price)." },
      { name: "remove", summary: "Forget this model's price.", type: "boolean" },
    ],
    run(_ctx, { model, input, output, cached, remove }) {
      const id = String(model).replace(/^(anthropic|openai)\//, "");
      const config = readUserConfig();
      config.prices ??= {};
      if (remove) delete config.prices[id];
      else {
        const num = (value: unknown, what: string) => {
          const n = Number(value);
          if (value === undefined || value === "" || !Number.isFinite(n) || n < 0) throw new KworldError("models.bad_price", `the ${what} price must be a number, in US dollars per million tokens`);
          return n;
        };
        config.prices[id] = { input: num(input, "input"), output: num(output, "output"), ...(cached === undefined ? {} : { cached: num(cached, "cached") }) };
      }
      writeUserConfig(config);
      return { model: id, price: priceOf(id), configFile: configPath() };
    },
    text: (r) => `${r.model}: ${r.price ? `$${r.price.input} in, $${r.price.output} out${r.price.cached === undefined ? "" : `, $${r.price.cached} cached in`} per million tokens` : "no price"}\nSaved in ${r.configFile}`,
  },
  {
    name: "cost",
    summary: "Show what model calls have used in this world (ingest and runs), and estimate the texts not ingested yet from what the ingested ones took.",
    args: [
      { name: "model", summary: "Price the estimate for this model instead of the world's ingest model." },
      { name: "chars", summary: "Estimate for this many characters of text, e.g. a whole book not added yet, instead of the texts waiting." },
    ],
    async run(ctx, { model, chars }) {
      const world = await ctx.world();
      const journal = readJournal(ctx.worldDir);
      const sum = (into: Spend, m: Partial<Spend> & { calls: number; input: number; output: number; cost: number }) => {
        into.calls += m.calls;
        into.input += m.input;
        into.output += m.output;
        into.cached += m.cached ?? 0;
        into.reasoning += m.reasoning ?? 0;
        into.cost += m.cost;
        into.unpriced += m.unpriced ?? 0;
        return into;
      };
      const charsOf = (id: string) => {
        const path = join(ctx.worldDir, "sources", `${id}.txt`);
        return existsSync(path) ? [...readFileSync(path, "utf8")].length : 0;
      };

      // Ingest: every model-made entry counts towards what was spent; only the ones that worked say what a text takes.
      const ingests = journal.filter((e) => e.op === "ingest" && e.model?.calls);
      const ingest = { entries: ingests.length, failed: ingests.filter((e) => e.note === "failed").length, spend: noSpend() };
      const measured = { sources: 0, chars: 0, calls: 0, input: 0, output: 0 };
      const sources = ingests.map((e) => {
        sum(ingest.spend, e.model!);
        const chars = e.source ? charsOf(e.source) : 0;
        if (e.note !== "failed" && chars) {
          measured.sources++;
          measured.chars += chars;
          measured.calls += e.model!.calls;
          measured.input += e.model!.input;
          measured.output += e.model!.output;
        }
        return { source: e.source, by: e.by, at: e.at, failed: e.note === "failed", chars, ...e.model! };
      });

      // Runs.
      const runsDir = join(ctx.worldDir, "runs");
      const runs = { count: 0, spend: noSpend() };
      for (const name of existsSync(runsDir) ? readdirSync(runsDir) : []) {
        const path = join(runsDir, name, "run.json");
        if (!existsSync(path)) continue;
        const saved = JSON.parse(readFileSync(path, "utf8"));
        if (!saved.model?.calls) continue;
        runs.count++;
        sum(runs.spend, saved.model);
      }
      const perDecision = runs.spend.calls ? { input: Math.round(runs.spend.input / runs.spend.calls), output: Math.round(runs.spend.output / runs.spend.calls) } : null;

      // Texts with no claims file yet, priced from this world's own measurements.
      const have = new Set(listFiles(join(ctx.worldDir, "claims"), ".yaml").map((f) => relative(ctx.worldDir, f)));
      const waiting = listFiles(join(ctx.worldDir, "sources"), ".txt")
        .map((f) => relative(join(ctx.worldDir, "sources"), f).replace(/\.txt$/, ""))
        .filter((id) => id.split("/").length === 2 && !have.has(join("claims", `${id}.yaml`)));
      const pendingChars = waiting.reduce((n, id) => n + charsOf(id), 0);
      const ref = String(model ?? world.config.models?.ingest ?? DEFAULT_MODELS.ingest);
      const price = priceOf(parseModelRef(ref).model);
      const asked = chars === undefined ? null : Number(chars);
      if (asked !== null && (!Number.isFinite(asked) || asked <= 0)) throw new KworldError("cost.bad_chars", `"${chars}" is not a number of characters`);
      const estimateFor = (count: number) => {
        if (!measured.chars || !count) return null;
        const input = Math.round((measured.input / measured.chars) * count);
        const output = Math.round((measured.output / measured.chars) * count);
        return { chars: count, input, output, cost: price ? (input * price.input + output * price.output) / 1e6 : null };
      };
      return {
        ingest,
        sources,
        runs: { ...runs, perDecision },
        total: sum(sum(noSpend(), ingest.spend), runs.spend),
        measured: measured.chars ? { ...measured, inputPerChar: measured.input / measured.chars, outputPerChar: measured.output / measured.chars } : null,
        pending: { texts: waiting.length, chars: pendingChars, model: ref, price, estimate: estimateFor(pendingChars) },
        ...(asked === null ? {} : { asked: estimateFor(asked) ?? { chars: asked, input: null, output: null, cost: null } }),
      };
    },
    text: (r) => {
      const n = (x: number) => Math.round(x).toLocaleString("en-US");
      const est = r.pending.estimate;
      const priced = (e: any) => `about ${n(e.input)} tokens in, ${n(e.output)} out${e.cost === null ? ` (no price set for ${r.pending.model}; \`kworld setprice\`)` : `, about $${e.cost.toFixed(2)} with ${r.pending.model}`}`;
      return [
        `Ingest: ${r.ingest.entries} model extraction(s)${r.ingest.failed ? `, ${r.ingest.failed} failed` : ""}: ${r.ingest.spend.calls} calls, ${spendText(r.ingest.spend)}`,
        ...r.sources.map((s: any) => `  ${s.source}  ${s.by}${s.failed ? "  FAILED" : ""}  ${n(s.chars)} characters, ${s.calls} call(s), ${spendText(s)}`),
        `Runs: ${r.runs.count} with model characters: ${r.runs.spend.calls} calls, ${spendText(r.runs.spend)}${r.runs.perDecision ? `  (per decision about ${n(r.runs.perDecision.input)} in, ${n(r.runs.perDecision.output)} out)` : ""}`,
        `Total: ${r.total.calls} calls, ${spendText(r.total)}`,
        r.measured ? `Measured: a text takes about ${r.measured.inputPerChar.toFixed(2)} tokens in and ${r.measured.outputPerChar.toFixed(2)} out per character (from ${r.measured.sources} extraction(s), repairs included).` : "Measured: no model extraction has finished in this world yet, so there is nothing to estimate from.",
        r.pending.texts ? `Not ingested yet: ${r.pending.texts} text(s), ${n(r.pending.chars)} characters${est ? `: ${priced(est)}` : ""}` : "Not ingested yet: nothing.",
        r.asked ? `For ${n(r.asked.chars)} characters: ${r.asked.input === null ? "nothing to estimate from yet" : priced(r.asked)}` : "",
        est || r.asked?.input ? "An estimate from this world's own average. Input grows as the list of known names grows; a model that thinks more writes more output." : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
];
