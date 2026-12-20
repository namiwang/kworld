// Operations. Each one is defined once here and is reachable three ways: as a CLI
// command, as an HTTP call (POST /api/op/<name>) and as a library function.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYamlText } from "yaml";
import { DIAGNOSTIC_DOCS, checkWorld, hasErrors, ruleSetting } from "./core/check.ts";
import { contextText, entityCard, showValue, viewClaim, viewEvent } from "./core/context.ts";
import { relationGraph } from "./core/graph.ts";
import { FORMAT_VERSION, jsonSchemas } from "./core/files.ts";
import { appendJournal, buildOrder, readJournal, type Decision, type JournalStep } from "./core/journal.ts";
import { KworldError, type Diagnostic } from "./core/types.ts";
import { World } from "./core/world.ts";
import { fetchWikiPage, loadWikiConfig, slug, writeWikiPage, type WikiPage } from "./ingest/wiki.ts";
import { findNameCases, findValueCases, resolveSources } from "./ingest/resolve.ts";
import { ingestText } from "./ingest/text.ts";
import { DEFAULT_MODELS, createLlm, spendText, withBudget, type LlmClient, type Spend } from "./llm/index.ts";
import { labOps } from "./ops/lab.ts";
import { startRun, type LogEntry, type RunHandle } from "./run/engine.ts";
import { frameOf, runMap, type Frame } from "./run/view.ts";

export interface OpArg {
  name: string;
  summary: string;
  type?: "string" | "number" | "boolean";
  /** Taken from the command line by position instead of as --name. */
  positional?: boolean;
  /** Positional that collects all remaining words. */
  rest?: boolean;
  required?: boolean;
}

export interface OpContext {
  worldDir: string;
  /** Loads the world from disk. Every call re-reads the files. */
  world(): Promise<World>;
  /** Receives run log entries as they happen. */
  onEntry?: (entry: LogEntry) => void;
  /** The model client. The real one is used when absent; tests and other programs pass their own. */
  llm?: LlmClient;
  /** Receives progress of long operations as it happens: ingest steps, a run's map and frames. */
  onEvent?: (name: string, data: unknown) => void;
  /** Receives the handle of a run this operation started, so the caller can pause, step or stop it. */
  onRun?: (handle: RunHandle) => void;
}

export interface Op {
  name: string;
  summary: string;
  args: OpArg[];
  run(ctx: OpContext, input: Record<string, any>): Promise<any> | any;
  /** Plain-text rendering for people. JSON is printed when absent. */
  text?(result: any): string;
  /** Exit code for the CLI when the operation ran but reports a failure. */
  failed?(result: any): boolean;
}

const count = (ds: Diagnostic[]) => ({
  error: ds.filter((d) => d.severity === "error").length,
  warning: ds.filter((d) => d.severity === "warning").length,
  info: ds.filter((d) => d.severity === "info").length,
});

const showDecision = (d: Decision) => `  ${d.settled ? "" : "OPEN "}${d.kind} ${d.name}${d.prop ? `.${d.prop}` : ""}: ${d.outcome}${d.reason ? `  (${d.reason})` : ""}  [${d.source}, ${d.by}]`;

const showDiagnostic = (d: Diagnostic) =>
  [
    `${d.severity.toUpperCase()} ${d.code}${d.file ? `  ${d.file}${d.line ? `:${d.line}` : ""}` : ""}`,
    `  ${d.message}`,
    d.evidence?.length ? `  evidence: ${d.evidence.join(", ")}` : "",
    d.fix ? `  fix: ${d.fix}` : "",
  ]
    .filter(Boolean)
    .join("\n");

function need(world: World, idOrName: string) {
  const e = world.entity(idOrName);
  if (e) return e;
  const several = world.namesakes(idOrName);
  throw new KworldError(
    several.length > 1 ? "entity.ambiguous" : "entity.not_found",
    several.length > 1 ? `"${idOrName}" could be any of: ${several.join(", ")}` : `no entity "${idOrName}"`,
    several.length > 1 ? "Use one of the ids." : "`kworld list --q <text>` searches names.",
  );
}

function stateAt(world: World, at?: string, order?: number | string) {
  // `order` is a place in the timeline: the state after that many events.
  if (order !== undefined && order !== null && order !== "") {
    const n = Math.max(0, Math.floor(Number(order)));
    if (Number.isNaN(n)) throw new KworldError("time.bad_order", `"${order}" is not a number of events`, "`kworld events` numbers the timeline.");
    return n >= world.events.length ? world.state() : world.state(n);
  }
  if (!at) return world.state();
  const t = world.parseTime(at);
  if (!t?.span) throw new KworldError("time.unparsed", `no calendar of this world can read "${at}"`, "`kworld time <text>` shows how dates are read.");
  return world.state(world.orderAt(t.span.from), t.span.from);
}

/** What a claims file is always held to and how a world is always built, whatever its packs say. */
const CORE_PRINCIPLES = [
  "One claims file per source. Entity pages, the timeline and every state are compiled from those files.",
  "A name in a file is the entity of that type that already has the name; a name no entity has makes a new entity.",
  "When a source is added, the judge model settles what it leaves open: a new name close to a known one, and a property that holds one value but has several stated. The answer is written to the files at once.",
  "Among several stated values the preferred one wins, then the source that ranks higher in this world.",
  "Events are ordered by their dates; inside one work the order of telling wins over loose dates.",
  "Code of a pack runs only when world.yaml lists the pack under trust. Ingest never writes code.",
];

/**
 * The rules of a world, layer by layer: what kworld itself always does, what each pack adds in load order,
 * and what the world's own world.yaml sets. A definition replaced by a later layer says so.
 */
function ruleLayers(world: World) {
  const r = world.registry;
  const last = new Map<string, string>();
  const packLayers = r.packs.map((p) => {
    const tag = <T extends { id: string }>(kind: string, items: T[]) =>
      items.map((x) => {
        const replaces = last.get(`${kind}:${x.id}`);
        last.set(`${kind}:${x.id}`, p.id);
        return { ...x, kind, ...(replaces ? { replaces } : {}) } as T & { kind: string; replaces?: string; replacedBy?: string };
      });
    const named = (o: Record<string, object> | undefined) => Object.entries(o ?? {}).map(([id, v]) => ({ id, ...v }));
    return {
      id: p.id,
      kind: "pack" as const,
      builtIn: p.id.startsWith("kworld."),
      summary: p.summary ?? "",
      types: tag("type", named(p.schema?.types)),
      eventTypes: tag("eventType", named(p.schema?.eventTypes)),
      props: tag("prop", named(p.schema?.props)),
      calendarKinds: Object.keys(p.calendarKinds ?? {}),
      calendars: tag("calendar", (p.calendars ?? []).map((c) => ({ id: c.id, kindOf: c.kind }))),
      constraints: tag("rule", (p.constraints ?? []).map((c) => ({ id: c.id, summary: c.summary, on: c.on, by: "code", ...ruleSetting(world, c) }))),
      judges: tag("rule", (p.judges ?? []).map((j) => ({ id: j.id, summary: j.summary, on: j.on, by: "model", enabled: world.config.rules?.[j.id] !== false, severity: "warning" as const, params: {} }))),
      actions: tag("action", (p.actions ?? []).map((a) => ({ id: a.id, summary: a.summary, params: a.params ?? {} }))),
      resolvers: tag("resolver", (p.resolvers ?? []).map((x) => ({ id: x.action, name: x.id }))),
      processes: tag("process", (p.processes ?? []).map((x) => ({ id: x.id, summary: x.summary, every: x.every }))),
      policies: tag("policy", (p.policies ?? []).map((x) => ({ id: x.id, summary: x.summary }))),
      hooks: tag("hook", (p.hooks ?? []).map((x) => ({ id: x.id, on: x.on }))),
    };
  });
  for (const layer of packLayers) {
    for (const list of [layer.types, layer.eventTypes, layer.props, layer.calendars, layer.constraints, layer.judges, layer.actions, layer.resolvers, layer.processes, layer.policies, layer.hooks]) {
      for (const x of list) if (last.get(`${x.kind}:${x.id}`) !== layer.id) x.replacedBy = last.get(`${x.kind}:${x.id}`);
    }
  }
  const known = new Set([...r.constraints.keys(), ...r.judges.keys()]);
  return [
    {
      id: "kworld",
      kind: "core" as const,
      summary: "Built into kworld. Holds for every world; no pack and no world can change it.",
      principles: CORE_PRINCIPLES,
      checks: Object.entries(DIAGNOSTIC_DOCS).map(([id, summary]) => ({ id, summary })),
    },
    ...packLayers,
    {
      id: world.config.id,
      kind: "world" as const,
      name: world.config.name,
      summary: "This world's own settings, in its world.yaml.",
      packs: world.config.packs ?? [],
      trust: world.config.trust ?? [],
      ranking: world.config.sources?.ranking ?? [],
      calendars: [...world.calendars.values()].map((c) => ({ id: c.id, kindOf: c.kind })),
      calendarOrder: world.config.time?.calendars ?? [],
      display: world.config.time?.display ?? null,
      settings: Object.entries(world.config.rules ?? {}).map(([id, setting]) => ({ id, setting, known: known.has(id) })),
      run: world.config.run ?? {},
    },
  ];
}

const NEW_WORLD = (id: string, name: string) => `kworld: "${FORMAT_VERSION}"
id: ${id}
name: ${name}
packs:
  - kworld.common
time:
  calendars: [ce]
  calendarDefs:
    - id: ce
      kind: gregorian
`;

const NEW_CLAIMS = `kworld: "${FORMAT_VERSION}"
source:
  id: authored/start
  kind: authored
  title: First notes
entities:
  - key: Ada
    type: Person
    summary: The first person in this world.
  - key: Harbour Town
    type: Place
claims:
  - subject: Ada
    prop: location
    ref: Harbour Town
events:
  - id: e1
    type: birth
    title: Ada is born
    time: "1970"
    participants: [Ada]
    place: Harbour Town
    effects:
      - { subject: Ada, prop: alive, value: true }
`;

export const ops: Op[] = [
  {
    name: "new",
    summary: "Create a new world directory with a world.yaml and one example claims file.",
    args: [
      { name: "dir", summary: "Directory to create.", positional: true, required: true },
      { name: "name", summary: "Display name of the world." },
      { name: "blank", summary: "Create no example claims file: start from an empty world.", type: "boolean" },
    ],
    run(_ctx, { dir, name, blank }) {
      const root = resolve(dir);
      if (existsSync(join(root, "world.yaml"))) throw new KworldError("world.exists", `${root} already has a world.yaml`);
      mkdirSync(join(root, "claims", "authored"), { recursive: true });
      mkdirSync(join(root, "sources"), { recursive: true });
      const id = slug(root.split("/").pop() ?? "world") || "world";
      writeFileSync(join(root, "world.yaml"), NEW_WORLD(id, name ?? id));
      if (!blank) writeFileSync(join(root, "claims", "authored", "start.yaml"), NEW_CLAIMS);
      writeFileSync(join(root, ".gitignore"), "runs/\njournal/raw/\njudge.lock.json\n");
      appendJournal(root, { op: "new", by: "user", note: `world "${name ?? id}" created${blank ? ", empty" : " with an example claims file"}` });
      return { dir: root, id, files: ["world.yaml", ...(blank ? [] : ["claims/authored/start.yaml"])], next: `kworld validate --world ${dir}` };
    },
    text: (r) => `Created ${r.dir}\n  ${r.files.join("\n  ")}\nNext: ${r.next}`,
  },
  {
    name: "overview",
    summary: "Summarise the world: what it holds, its packs, calendars and run settings.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const byType: Record<string, number> = {};
      for (const e of world.entities.values()) byType[e.type] = (byType[e.type] ?? 0) + 1;
      const first = world.events[0];
      const last = world.events[world.events.length - 1];
      return {
        id: world.config.id,
        name: world.config.name,
        summary: world.config.summary,
        license: world.config.license,
        language: world.config.language,
        trust: world.config.trust ?? [],
        ranking: world.config.sources?.ranking ?? [],
        display: world.config.time?.display ?? null,
        totals: { sources: world.sources.size, entities: world.entities.size, claims: world.claims.length, events: world.events.length },
        entitiesByType: byType,
        timeline: first ? { from: world.formatTime(first.time.span), to: world.formatTime(last.time.span) } : null,
        counts: count(checkWorld(world)),
        packs: world.registry.packs.map((p) => p.id),
        calendars: [...world.calendars.keys()],
        run: world.config.run ?? {},
        models: { ...DEFAULT_MODELS, ...world.config.models },
      };
    },
    text: (r) =>
      [
        `${r.name} (${r.id})`,
        r.summary ?? "",
        `${r.totals.sources} sources, ${r.totals.entities} entities, ${r.totals.claims} claims, ${r.totals.events} events`,
        `Entities: ${Object.entries(r.entitiesByType).map(([k, v]) => `${v} ${k}`).join(", ")}`,
        r.timeline ? `Timeline: ${r.timeline.from} to ${r.timeline.to}` : "Timeline: empty",
        `Checks: ${r.counts.error} errors, ${r.counts.warning} warnings, ${r.counts.info} notes`,
        `Packs: ${r.packs.join(", ")}`,
        `Calendars: ${r.calendars.join(", ")}`,
      ]
        .filter(Boolean)
        .join("\n"),
  },
  {
    name: "validate",
    summary: "Check the whole world. Exit code 1 when there are errors.",
    args: [{ name: "severity", summary: "Lowest severity to list: error, warning or info (default info)." }],
    async run(ctx, { severity }) {
      const world = await ctx.world();
      const all = checkWorld(world);
      const floor = severity === "error" ? 0 : severity === "warning" ? 1 : 2;
      const rank = { error: 0, warning: 1, info: 2 };
      return {
        ok: !hasErrors(all),
        world: world.config.id,
        totals: { sources: world.sources.size, entities: world.entities.size, claims: world.claims.length, events: world.events.length },
        counts: count(all),
        diagnostics: all.filter((d) => rank[d.severity] <= floor),
      };
    },
    failed: (r) => !r.ok,
    text: (r) =>
      [
        ...r.diagnostics.map(showDiagnostic),
        `${r.world}: ${r.totals.sources} sources, ${r.totals.entities} entities, ${r.totals.claims} claims, ${r.totals.events} events`,
        `${r.counts.error} errors, ${r.counts.warning} warnings, ${r.counts.info} notes`,
      ].join("\n"),
  },
  {
    name: "schema",
    summary: "Show the types, properties and calendars the loaded packs declare. --formats adds the file formats as JSON Schema.",
    args: [{ name: "formats", summary: "Include the JSON Schema of world.yaml and claims files.", type: "boolean" }],
    async run(ctx, { formats }) {
      const world = await ctx.world();
      const r = world.registry;
      return {
        types: Object.fromEntries([...r.types].map(([k, v]) => [k, v])),
        eventTypes: Object.fromEntries([...r.eventTypes].map(([k, v]) => [k, v])),
        props: Object.fromEntries([...r.props].map(([k, v]) => [k, v])),
        calendars: [...world.calendars.values()].map((c) => ({ id: c.id, kind: c.kind })),
        ...(formats ? { formats: jsonSchemas() } : {}),
      };
    },
    text: (r) =>
      [
        "Entity types:",
        ...Object.entries<any>(r.types).map(([k, v]) => `  ${k}${v.summary ? `: ${v.summary}` : ""}  [${v.pack}]`),
        "Event types:",
        `  ${Object.keys(r.eventTypes).join(", ")}`,
        "Properties:",
        ...Object.entries<any>(r.props).map(([k, v]) => `  ${k}: ${v.value}${v.many ? " (many)" : ""} on ${v.on === "*" ? "any" : v.on.join("|")}${v.summary ? `. ${v.summary}` : ""}  [${v.pack}]`),
        "Calendars:",
        ...r.calendars.map((c: any) => `  ${c.id} (${c.kind})`),
        ...(r.formats ? ["File formats (JSON Schema):", JSON.stringify(r.formats, null, 2)] : []),
      ].join("\n"),
  },
  {
    name: "rules",
    summary: "List the rules, actions, processes and policies the loaded packs define, with this world's settings.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const r = world.registry;
      return {
        packs: r.packs.map((p) => ({ id: p.id, summary: p.summary })),
        layers: ruleLayers(world),
        constraints: [...r.constraints.values()].map((c) => ({ id: c.id, kind: "code", pack: c.pack, on: c.on, summary: c.summary, ...ruleSetting(world, c) })),
        judges: [...r.judges.values()].map((j) => ({ id: j.id, kind: "model", pack: j.pack, on: j.on, summary: j.summary, enabled: world.config.rules?.[j.id] !== false, severity: "warning" })),
        actions: [...r.actions.values()].map((a) => ({ id: a.id, pack: a.pack, summary: a.summary, params: a.params ?? {}, resolver: r.resolvers.get(a.id)?.id ?? `${a.id} (built in)` })),
        processes: [...r.processes.values()].map((p) => ({ id: p.id, pack: p.pack, summary: p.summary, every: p.every })),
        policies: [...r.policies.values()].map((p) => ({ id: p.id, pack: p.pack, summary: p.summary })),
        hooks: [...r.hooks.values()].map((h) => ({ id: h.id, pack: h.pack, on: h.on })),
      };
    },
    text: (r) =>
      [
        `Packs: ${r.packs.map((p: any) => p.id).join(", ")}`,
        "Rules:",
        ...[...r.constraints, ...r.judges].map((c: any) => `  ${c.enabled ? "on " : "off"} ${c.severity.padEnd(7)} ${c.id} (${c.kind}): ${c.summary}`),
        "Actions:",
        ...r.actions.map((a: any) => `  ${a.id}(${Object.keys(a.params).join(", ")}): ${a.summary}  resolver: ${a.resolver}`),
        "Processes:",
        ...r.processes.map((p: any) => `  ${p.id} every ${p.every}: ${p.summary}`),
        "Policies:",
        ...r.policies.map((p: any) => `  ${p.id}: ${p.summary}`),
      ].join("\n"),
  },
  {
    name: "explain",
    summary: "Explain a diagnostic code, a rule or an action.",
    args: [{ name: "code", summary: "Diagnostic code, rule id or action id.", positional: true, required: true }],
    async run(ctx, { code }) {
      if (DIAGNOSTIC_DOCS[code]) return { code, kind: "diagnostic", text: DIAGNOSTIC_DOCS[code] };
      const world = await ctx.world();
      const c = world.registry.constraints.get(code);
      if (c) return { code, kind: "rule", pack: c.pack, text: c.summary, on: c.on, setting: ruleSetting(world, c), howToChange: `In world.yaml: rules: { "${code}": false } switches it off; { severity: warning } or { params: {...} } tune it.` };
      const a = world.registry.actions.get(code);
      if (a) return { code, kind: "action", pack: a.pack, text: a.summary, params: a.params ?? {} };
      throw new KworldError("explain.unknown", `nothing is known about "${code}"`, "`kworld rules` lists rules and actions.");
    },
    text: (r) => `${r.code} (${r.kind})\n${r.text}${r.howToChange ? `\n${r.howToChange}` : ""}`,
  },
  {
    name: "list",
    summary: "List entities, optionally filtered by type or by text in their names.",
    args: [
      { name: "type", summary: "Entity type." },
      { name: "q", summary: "Text to find in names." },
    ],
    async run(ctx, { type, q }) {
      const world = await ctx.world();
      const needle = q ? String(q).toLowerCase() : undefined;
      return [...world.entities.values()]
        .filter((e) => (!type || e.type === type) && (!needle || e.names.some((n) => n.toLowerCase().includes(needle)) || e.id.includes(needle)))
        .map((e) => ({ id: e.id, type: e.type, names: e.names, sources: e.sources.length, summary: e.summary }));
    },
    text: (r) => r.map((e: any) => `${e.id}  ${e.type}  ${e.names.join(" / ")}`).join("\n"),
  },
  {
    name: "show",
    summary: "Show one entity: its state, past state, events and sources. --at gives the state at a date.",
    args: [
      { name: "id", summary: "Entity id or a name only one entity has.", positional: true, required: true },
      { name: "at", summary: "Date, as read by the world's calendars." },
      { name: "order", summary: "Instead of a date: the state after this many events of the timeline.", type: "number" },
    ],
    async run(ctx, { id, at, order }) {
      const world = await ctx.world();
      const state = stateAt(world, at, order);
      return { at: at ?? null, ...entityCard(world, need(world, id).id, state) };
    },
    text: (r) =>
      [
        `${r.entity.names[0]} (${r.entity.id}), ${r.entity.type}${r.at ? `, as of ${r.at}` : ""}`,
        r.entity.names.length > 1 ? `Also called: ${r.entity.names.slice(1).join(", ")}` : "",
        r.entity.summary ?? "",
        "State:",
        ...r.state.map((c: any) => `  ${c.prop}: ${c.text}${c.from ? `  since ${c.from}` : ""}  [${c.source}]`),
        r.past.length ? "Earlier:" : "",
        ...r.past.map((c: any) => `  ${c.prop}: ${c.text}${c.from ? `  ${c.from}` : ""}${c.to ? ` to ${c.to}` : ""}  [${c.source}]`),
        "Events:",
        ...r.events.map((e: any) => `  ${e.date}${e.inferred ? " (about)" : ""}  ${e.title}  [${e.id}]`),
      ]
        .filter(Boolean)
        .join("\n"),
  },
  {
    name: "graph",
    summary: "Show how entities are related: who points at whom, around one entity or for the whole world.",
    args: [
      { name: "id", summary: "Entity id or name to start from. Without it, the best-connected entities are shown.", positional: true },
      { name: "depth", summary: "Steps to follow from the entity (default 1).", type: "number" },
      { name: "limit", summary: "Most entities to return (default 60).", type: "number" },
      { name: "together", summary: "Also link entities that share at least this many events.", type: "number" },
      { name: "at", summary: "Date, as read by the world's calendars." },
      { name: "order", summary: "Instead of a date: the state after this many events of the timeline.", type: "number" },
    ],
    async run(ctx, { id, depth, limit, together, at, order }) {
      const world = await ctx.world();
      return { at: at ?? null, ...relationGraph(world, { center: id ? need(world, id).id : undefined, depth, limit, together }, stateAt(world, at, order)) };
    },
    text: (r) => {
      const name = new Map<string, string>(r.nodes.map((n: any) => [n.id, n.name]));
      return [
        `${r.nodes.length} entities, ${r.edges.length} relations${r.omitted ? `, ${r.omitted} more entities left out (raise --limit)` : ""}`,
        ...r.edges.map((e: any) => `  ${name.get(e.from)} ${e.both ? "<" : ""}-${e.prop}${e.count ? ` ×${e.count}` : ""}-> ${name.get(e.to)}`),
      ].join("\n");
    },
  },
  {
    name: "events",
    summary: "List the timeline, optionally for one entity.",
    args: [
      { name: "entity", summary: "Entity id or name." },
      { name: "limit", summary: "Show only the last N events.", type: "number" },
    ],
    async run(ctx, { entity, limit }) {
      const world = await ctx.world();
      let events = entity ? world.eventsOf(need(world, entity).id) : world.events;
      if (limit) events = events.slice(-Number(limit));
      return events.map((e) => viewEvent(world, e));
    },
    text: (r) => r.map((e: any) => `${String(e.order).padStart(4)}  ${e.date}${e.inferred ? " (about)" : ""}  ${e.title}  [${e.source}]`).join("\n"),
  },
  {
    name: "sources",
    summary: "List the sources of the world and what each one contributed.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const diags = checkWorld(world);
      return [...world.sources.values()].map((s) => ({
        ...s,
        entities: world.drafts.get(s.id)?.entities.length ?? 0,
        claims: world.claims.filter((c) => c.source === s.id).length,
        events: world.events.filter((e) => e.source === s.id).length,
        counts: count(diags.filter((d) => d.file === s.file)),
      }));
    },
    text: (r) => r.map((s: any) => `${s.id}  ${s.kind}  ${s.entities} entities, ${s.claims} claims, ${s.events} events  ${s.counts.error}E ${s.counts.warning}W`).join("\n"),
  },
  {
    name: "source",
    summary: "Show one source: its raw text, what was extracted from it, how names were matched, and its diagnostics.",
    args: [{ name: "id", summary: "Source id.", positional: true, required: true }],
    async run(ctx, { id }) {
      const world = await ctx.world();
      const source = world.sources.get(id);
      if (!source) throw new KworldError("source.not_found", `no source "${id}"`, "`kworld sources` lists them.");
      return {
        source,
        text: world.sourceText(id),
        extracted: world.drafts.get(id) ?? null,
        decisions: world.decisions.filter((d) => d.source === id),
        dangling: world.dangling.filter((d) => d.source === id),
        events: world.events.filter((e) => e.source === id).map((e) => viewEvent(world, e)),
        claims: world.claims.filter((c) => c.source === id).map((c) => ({ subject: c.subject, ...viewClaim(world, c) })),
        diagnostics: checkWorld(world).filter((d) => d.file === source.file),
      };
    },
    text: (r) =>
      [
        `${r.source.id}: ${r.source.title ?? ""}`,
        "Names:",
        ...r.decisions.map((d: any) => `  ${d.key} -> ${d.entity}  (${d.how}${d.detail ? `: ${d.detail}` : ""})`),
        "Events:",
        ...r.events.map((e: any) => `  ${e.date}${e.inferred ? " (about)" : ""}  ${e.title}`),
        `Claims: ${r.claims.length}`,
        ...r.diagnostics.map(showDiagnostic),
      ].join("\n"),
  },
  {
    name: "review",
    summary: "Show what the build decided where sources were unclear or disagreed, and what is still open: conflicts, unclear names, and links to things not in the world yet. `kworld resolve` settles open conflicts and names.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const diags = checkWorld(world);
      const wanted = new Map<string, number>();
      for (const d of world.dangling) wanted.set(d.target, (wanted.get(d.target) ?? 0) + 1);
      return {
        decided: readJournal(ctx.worldDir).flatMap((e) => (e.resolved ?? []).map((d) => ({ ...d, at: e.at, entry: e.id }))),
        conflicts: diags.filter((d) => d.code === "conflict.values"),
        names: diags.filter((d) => d.code.startsWith("merge.") || d.code === "ref.ambiguous"),
        notIngested: [...wanted].sort((a, b) => b[1] - a[1]).map(([target, links]) => ({ target, links })),
      };
    },
    text: (r) =>
      [
        `Decided while building: ${r.decided.length}`,
        ...r.decided.map(showDecision),
        `Open conflicts: ${r.conflicts.length}`,
        ...r.conflicts.map(showDiagnostic),
        `Unclear names: ${r.names.length}`,
        ...r.names.map(showDiagnostic),
        `Linked but not in the world: ${r.notIngested.length}`,
        ...r.notIngested.slice(0, 40).map((n: any) => `  ${n.links}x  ${n.target}`),
      ].join("\n"),
  },
  {
    name: "context",
    summary: "Print a briefing about one entity that fits a character budget. Made for agent prompts.",
    args: [
      { name: "id", summary: "Entity id or name.", positional: true, required: true },
      { name: "budget", summary: "Maximum number of characters (default 2000).", type: "number" },
      { name: "at", summary: "Date, as read by the world's calendars." },
    ],
    async run(ctx, { id, budget, at }) {
      const world = await ctx.world();
      return { text: contextText(world, need(world, id).id, Number(budget ?? 2000), stateAt(world, at)) };
    },
    text: (r) => r.text,
  },
  {
    name: "time",
    summary: "Show how the world's calendars read a date.",
    args: [
      { name: "text", summary: "The date as written.", positional: true, required: true },
      { name: "calendar", summary: "Calendar id; all of the world's calendars are tried when absent." },
    ],
    async run(ctx, { text, calendar }) {
      const world = await ctx.world();
      const t = world.parseTime(calendar ? { text, calendar } : text);
      if (!t?.span) throw new KworldError("time.unparsed", `no calendar of this world can read "${text}"`, `Calendars: ${[...world.calendars.keys()].join(", ")}`);
      // How many events of the timeline have happened by the start and by the end of that date.
      return { text, calendar: t.calendar, span: t.span, order: world.orderAt(t.span.from), orderEnd: world.orderAt(t.span.to), as: Object.fromEntries([...world.calendars.values()].map((c) => [c.id, c.format(t.span!)])) };
    },
    text: (r) => [`"${r.text}" read by ${r.calendar}: axis ${r.span.from}..${r.span.to}`, ...Object.entries(r.as).map(([k, v]) => `  ${k}: ${v}`)].join("\n"),
  },
  {
    name: "ingest",
    summary: "Add sources. `ingest wiki <titles...>` fetches wiki pages and extracts them by code. `ingest text <work>/<name>...` has the ingest model extract sources/<work>/<name>.txt.",
    args: [
      { name: "kind", summary: "wiki or text.", positional: true, required: true },
      { name: "targets", summary: "Page titles (wiki), or <work>/<name> of saved texts (text).", positional: true, rest: true },
      { name: "offline", summary: "Wiki: re-extract from the raw pages already saved under sources/.", type: "boolean" },
      { name: "repairs", summary: "Text: how many times checker errors go back to the model for a corrected file (default 2).", type: "number" },
    ],
    async run(ctx, { kind, targets, offline, repairs }) {
      if (kind === "text" || kind === "chapter") {
        const list: string[] = Array.isArray(targets) ? targets : targets ? String(targets).split(";").map((t) => t.trim()).filter(Boolean) : [];
        if (!list.length) throw new KworldError("ingest.no_targets", "give at least one <work>/<name>", "`kworld steps` lists the texts not ingested yet.");
        const llm = ctx.llm ?? createLlm();
        const pages: any[] = [];
        const diagnostics: Diagnostic[] = [];
        for (const target of list) {
          ctx.onEvent?.("source", { target });
          try {
            const r = await ingestText(ctx.worldDir, target, llm, { repairs: repairs === undefined ? undefined : Number(repairs), onStep: (step: JournalStep) => ctx.onEvent?.("step", { target, ...step }) });
            pages.push({ title: r.source, source: r.source, type: "text", claims: r.counts.claims, events: r.counts.events, files: [join("sources", `${r.source}.txt`), r.file], attempts: r.attempts, model: r.model, ...(r.resolved.length ? { resolved: r.resolved } : {}) });
            diagnostics.push(...r.diagnostics);
          } catch (e) {
            // What the failed attempt used is still reported: a cut-off reply was paid for.
            const used = (e as { model?: Spend }).model;
            pages.push({ title: target, error: e instanceof KworldError ? `${e.message}.${e.hint ? ` ${e.hint}` : ""}` : String(e), ...(used?.calls ? { model: used } : {}) });
            // A missing or rejected key fails every remaining text the same way.
            if (e instanceof KworldError && /^llm\.(no_key|bad_key)|^budget\./.test(e.code)) break;
          }
        }
        return { ok: !pages.some((p) => p.error) && !hasErrors(diagnostics), pages, diagnostics, notIngested: [] };
      }
      if (kind !== "wiki") throw new KworldError("ingest.unknown_kind", `unknown ingest kind "${kind}"`, "Use wiki or text.");
      const cfg = loadWikiConfig(ctx.worldDir);
      const dir = join(ctx.worldDir, "sources", cfg.site.id);
      let titles: string[] = Array.isArray(targets) ? targets : targets ? [targets] : [];
      if (offline && !titles.length) titles = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".wikitext")).map((f) => f.replace(/\.wikitext$/, "")) : [];
      if (!titles.length) throw new KworldError("ingest.no_targets", "give at least one page title");
      const pages: any[] = [];
      for (const title of titles) {
        try {
          let page: WikiPage;
          if (offline) {
            const name = slug(title);
            const old = parseYamlText(readFileSync(join(ctx.worldDir, "claims", cfg.site.id, `${name}.yaml`), "utf8"));
            page = { title: old.source.title, wikitext: readFileSync(join(dir, `${name}.wikitext`), "utf8"), revision: old.source.revision, redirectedFrom: old.entities?.[0]?.names?.find((n: string) => n !== old.source.title.replace(/\s*\([^)]*\)$/, "")) };
          } else {
            page = await fetchWikiPage(cfg, title);
          }
          const written = writeWikiPage(ctx.worldDir, cfg, page);
          pages.push({ title: page.title, source: written.file.source.id, type: written.file.entities?.[0]?.type, claims: written.file.claims?.length ?? 0, events: written.file.events?.length ?? 0, files: [written.text, written.claims] });
        } catch (e) {
          pages.push({ title, error: e instanceof KworldError ? e.message : String(e) });
        }
      }
      // Each page's open questions are settled before it is journalled. A page without any asks no model.
      const settled = new Map<string, { result: Awaited<ReturnType<typeof resolveSources>>; spend: Spend }>();
      for (const p of pages) {
        if (p.error) continue;
        const llm = withBudget(ctx.llm ?? createLlm());
        const result = await resolveSources(ctx.worldDir, [p.source], llm, { fresh: true, onStep: (step: JournalStep) => ctx.onEvent?.("step", { target: p.title, ...step }) });
        settled.set(p.source, { result, spend: { ...llm.spend } });
      }
      const world = await ctx.world();
      for (const p of pages) if (!p.error) p.claims = world.drafts.get(p.source)?.claims.length ?? p.claims;
      const ids = new Set(pages.map((p) => p.source));
      const files = new Set([...world.sources.values()].filter((s) => ids.has(s.id)).map((s) => s.file));
      const diagnostics = checkWorld(world).filter((d) => files.has(d.file) && d.severity !== "info");
      for (const p of pages) {
        if (p.error) continue;
        const file = world.sources.get(p.source)?.file;
        const mine = diagnostics.filter((d) => d.file === file);
        const errors = mine.filter((d) => d.severity === "error").length;
        const after = settled.get(p.source);
        if (after?.result.decisions.length) p.resolved = after.result.decisions;
        appendJournal(
          ctx.worldDir,
          {
          op: "ingest",
          kind: "wiki",
          source: p.source,
          file,
          by: "code",
          steps: [
            { step: offline ? "read" : "fetch", ok: true, note: offline ? `saved page ${p.files[0]}` : `page "${p.title}" from ${cfg.site.id}` },
            { step: "extract", ok: true, note: `infobox and links by the mapping in ingest.yaml: ${p.type}, ${p.claims} claims, ${p.events} events` },
            { step: "check", ok: !errors, note: errors ? `${errors} errors, ${mine.length - errors} warnings` : `no errors, ${mine.length} warnings` },
            ...(after?.result.steps ?? []),
          ],
          result: { entities: world.decisions.filter((d) => d.source === p.source).length, claims: p.claims, events: p.events, errors, warnings: mine.length - errors },
          ...(after?.spend.calls ? { model: after.spend } : {}),
          ...(after?.result.decisions.length ? { resolved: after.result.decisions } : {}),
          },
          after?.result.calls.length ? { exchanges: after.result.calls } : undefined,
        );
      }
      return { ok: !pages.some((p) => p.error) && !hasErrors(diagnostics), pages, diagnostics, notIngested: [...new Set(world.dangling.filter((d) => ids.has(d.source)).map((d) => d.target))] };
    },
    failed: (r) => !r.ok,
    text: (r) =>
      [
        ...r.pages.map((p: any) => (p.error ? `FAILED ${p.title}: ${p.error}${p.model ? `  Used: ${spendText(p.model)}` : ""}` : [`${p.title} -> ${p.type}, ${p.claims} claims, ${p.events} events  (${p.files[1]})${p.model ? `  ${p.attempts} attempt(s), ${spendText(p.model)}` : ""}`, ...(p.resolved ?? []).map(showDecision)].join("\n"))),
        ...r.diagnostics.map(showDiagnostic),
        r.notIngested.length ? `Linked but not in the world yet: ${r.notIngested.slice(0, 30).join(", ")}${r.notIngested.length > 30 ? ", ..." : ""}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
  },
  {
    name: "resolve",
    summary: "Settle what sources already in the world leave open: entities that may be one and the same under close names, and properties with several stated values. The judge model decides, the claims files are rewritten, and the journal notes each decision. Ingest does this for every source it adds.",
    args: [
      { name: "sources", summary: "Source ids. Without any, the whole world is searched.", positional: true, rest: true },
      { name: "dry", summary: "Only list the open questions: ask no model and change nothing.", type: "boolean" },
    ],
    async run(ctx, { sources, dry }) {
      const given: string[] = Array.isArray(sources) ? sources : sources ? String(sources).split(";").map((t) => t.trim()).filter(Boolean) : [];
      const world = await ctx.world();
      for (const id of given) if (!world.sources.has(id)) throw new KworldError("source.not_found", `no source "${id}"`, "`kworld sources` lists them.");
      const questions = () => [...(given.length ? given : [...world.sources.keys()]).flatMap((id) => findNameCases(world, id)), ...findValueCases(world, { sources: given.length ? given : undefined })];
      const open = questions();
      if (dry === true || dry === "true") {
        return {
          ok: true,
          dry: true,
          open: open.length,
          questions: open.map((q) =>
            q.kind === "name"
              ? { kind: q.kind, source: q.source, name: q.key, candidates: q.candidates.map((c) => c.id) }
              : { kind: q.kind, source: q.source, subject: q.subject, name: world.entities.get(q.subject)?.names[0] ?? q.subject, prop: q.prop, values: q.options.map((o) => o.text) },
          ),
          sources: [],
          decisions: [],
        };
      }
      // One journal entry per source that raised questions, in the order the sources entered the world.
      const raised = new Set(open.map((q) => q.source));
      const fileOf = (id: string) => world.sources.get(id)?.file ?? "";
      const order = buildOrder([...raised].map(fileOf), readJournal(ctx.worldDir));
      const done: any[] = [];
      for (const id of [...raised].sort((a, b) => order.indexOf(fileOf(a)) - order.indexOf(fileOf(b)))) {
        const llm = withBudget(ctx.llm ?? createLlm());
        ctx.onEvent?.("source", { target: id });
        const r = await resolveSources(ctx.worldDir, [id], llm, { onStep: (step: JournalStep) => ctx.onEvent?.("step", { target: id, ...step }) });
        if (!r.decisions.length && !r.calls.length) continue;
        const entry = appendJournal(
          ctx.worldDir,
          { op: "resolve", source: id, file: fileOf(id), by: r.decisions[0]?.by ?? r.calls[0]?.model, steps: r.steps, model: { ...llm.spend }, ...(r.decisions.length ? { resolved: r.decisions } : {}) },
          r.calls.length ? { exchanges: r.calls } : undefined,
        );
        done.push({ source: id, journal: entry.id, decisions: r.decisions, changed: r.changed, model: { ...llm.spend }, failed: r.steps.some((s) => !s.ok) });
        // A model that cannot be reached fails every remaining source the same way.
        if (!r.decisions.length) break;
      }
      const after = await ctx.world();
      const left = [...(given.length ? given : [...after.sources.keys()]).flatMap((id) => findNameCases(after, id)), ...findValueCases(after, { sources: given.length ? given : undefined })].length;
      return { ok: !done.some((d) => d.failed), dry: false, open: left, questions: [], sources: done, decisions: done.flatMap((d) => d.decisions) };
    },
    failed: (r) => !r.ok,
    text: (r) =>
      r.dry
        ? [`Open questions: ${r.open}`, ...r.questions.map((q: any) => (q.kind === "name" ? `  name ${q.name} (${q.source}): the same as one of ${q.candidates.join(", ")}?` : `  value ${q.name}.${q.prop} (${q.source}): ${q.values.join(" | ")}`))].join("\n")
        : [
            ...r.sources.flatMap((s: any) => [`${s.source}: ${s.decisions.length} question(s), ${spendText(s.model)}${s.changed.length ? `; rewrote ${s.changed.join(", ")}` : ""}`, ...s.decisions.map(showDecision)]),
            r.sources.length ? "" : "Nothing to settle.",
            `Still open: ${r.open}`,
          ]
            .filter(Boolean)
            .join("\n"),
  },
  {
    name: "run",
    summary: "Let the world run by itself from a start date. Watch only. The log is saved under runs/.",
    args: [
      { name: "steps", summary: "Number of steps (default 12).", type: "number" },
      { name: "seed", summary: "Random seed (default 1). The same seed gives the same run.", type: "number" },
      { name: "start", summary: "Start date; defaults to run.start in world.yaml." },
      { name: "policy", summary: "Agent policy id; defaults to run.policy in world.yaml." },
      { name: "agents", summary: "scripted or model; defaults to run.agents.provider in world.yaml." },
      { name: "paused", summary: "Start paused (for callers that steer the run step by step).", type: "boolean" },
      { name: "trace", summary: "Print every decision: what each actor saw, weighed and chose.", type: "boolean" },
    ],
    async run(ctx, { steps, seed, start, policy, agents, paused }) {
      const world = await ctx.world();
      const errors = world.loadDiagnostics.filter((d) => d.severity === "error" && d.code.startsWith("pack."));
      if (errors.length) throw new KworldError("run.packs_failed", errors[0].message, errors[0].fix);
      const provider = agents || world.config.run?.agents?.provider || "scripted";
      const frames: Frame[] = [];
      let map: ReturnType<typeof runMap> | undefined;
      let out = "";
      const handle = startRun(world, {
        steps: steps ? Number(steps) : undefined,
        seed: seed !== undefined && seed !== "" ? Number(seed) : undefined,
        start: start || undefined,
        policy: policy || undefined,
        agents: provider,
        llm: provider === "model" ? (ctx.llm ?? createLlm()) : undefined,
        paused: paused === true || paused === "true",
        onStep(step, state, now) {
          if (!map) {
            map = runMap(handle.world, state);
            writeFileSync(join(out, "map.json"), JSON.stringify(map));
            ctx.onEvent?.("map", map);
          }
          const frame = frameOf(handle.world, map, state, step, now);
          frames.push(frame);
          appendFileSync(join(out, "frames.jsonl"), `${JSON.stringify(frame)}\n`);
          ctx.onEvent?.("frame", frame);
        },
      });
      out = join(ctx.worldDir, "runs", handle.id);
      mkdirSync(out, { recursive: true });
      ctx.onRun?.(handle);
      const startedAt = new Date().toISOString();
      const log: LogEntry[] = [];
      for await (const entry of handle.entries()) {
        log.push(entry);
        appendFileSync(join(out, "log.jsonl"), `${JSON.stringify(entry)}\n`);
        ctx.onEntry?.(entry);
      }
      const models = { ...DEFAULT_MODELS, ...world.config.models };
      const events = log.filter((e) => e.kind === "event").length;
      const rejected = log.filter((e) => e.kind === "rejected").length;
      const stepsRun = frames.length ? frames[frames.length - 1]!.step : 0;
      writeFileSync(
        join(out, "run.json"),
        JSON.stringify({ id: handle.id, world: world.config.id, startedAt, seed: seed ?? 1, steps: stepsRun, start: start || world.config.run?.start, provider, models, model: handle.spend, events, rejected }, null, 2),
      );
      return { id: handle.id, dir: join("runs", handle.id), entries: log.length, events, rejected, model: handle.spend, log, frames: frames.length };
    },
    text: (r) => `${r.log.map((e: LogEntry) => showEntry(e)).filter(Boolean).join("\n")}\nLog saved to ${r.dir}/log.jsonl`,
  },
  {
    name: "skills",
    summary: "List the agent skills that ship with kworld.",
    args: [],
    run() {
      const dir = join(dirname(import.meta.dir), "skills");
      return readdirSync(dir)
        .filter((name) => existsSync(join(dir, name, "SKILL.md")))
        .map((name) => {
          const head = readFileSync(join(dir, name, "SKILL.md"), "utf8").match(/^---\n([\s\S]*?)\n---/);
          const meta = head ? parseYamlText(head[1]) : {};
          return { name: meta.name ?? name, description: meta.description ?? "", path: join(dir, name, "SKILL.md") };
        });
    },
    text: (r) => r.map((s: any) => `${s.name}\n  ${s.description}\n  ${s.path}`).join("\n"),
  },
];

/** One log entry as a line of text. Decision entries are shown only when `trace` is set; otherwise they give "". */
export function showEntry(e: LogEntry, trace = false): string {
  const head = `[${String(e.step).padStart(3)}] ${e.date}`;
  if (e.kind === "start" || e.kind === "stop") return `${head}  ${e.kind.toUpperCase()}: ${e.message}`;
  if (e.kind === "event") return `${head}  ${e.title}${e.reason ? `  (${e.reason})` : ""}`;
  if (e.kind === "decision") {
    if (!trace || !e.decision) return "";
    const d = e.decision;
    return [
      `${head}  ${e.actorName} decides (${d.by}): ${d.proposal ? `${d.proposal.action} ${JSON.stringify(d.proposal.params ?? {})}` : "nothing"}${d.proposal?.reason ? `  "${d.proposal.reason}"` : ""}`,
      ...d.notes.map((n) => `        weighed: ${n}`),
      d.model ? `        model ${d.model.answeredBy}: ${d.model.input} tokens in, ${d.model.output} out${d.model.problem ? `; ${d.model.problem}` : ""}` : "",
      d.pre && !d.pre.ok ? `        refused: ${d.pre.message}` : "",
      d.rolls.length ? `        rolls: ${d.rolls.map((r) => `${r.fn}(${r.args}) = ${typeof r.result === "number" ? Number(r.result.toFixed(3)) : r.result}`).join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return `${head}  REJECTED ${e.actorName ?? e.action}: ${e.action}  ${e.diagnostics?.map((d) => d.message).join("; ")}`;
}

export const findOp = (name: string) => ops.find((o) => o.name === name);

export function makeContext(worldDir: string, onEntry?: (e: LogEntry) => void, extra: Partial<OpContext> = {}): OpContext {
  const dir = resolve(worldDir);
  return { worldDir: dir, world: () => World.load(dir), onEntry, ...extra };
}

/** Library entry point: run an operation by name. */
export async function runOp(name: string, worldDir: string, input: Record<string, unknown> = {}, extra: Partial<OpContext> = {}) {
  const op = findOp(name);
  if (!op) throw new KworldError("op.unknown", `no operation "${name}"`);
  return op.run(makeContext(worldDir, undefined, extra), input);
}

ops.push(...labOps);

export { showValue };
