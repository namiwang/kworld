// Operations that look at a world: what it holds, what it is held to, and its state at any moment.

import { DIAGNOSTIC_DOCS, checkWorld, hasErrors, ruleSetting } from "../core/check.ts";
import { contextText, entityCard, viewEvent } from "../core/context.ts";
import { relationGraph } from "../core/graph.ts";
import { LEARNED } from "../core/pack.ts";
import { jsonSchemas } from "../core/files.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import { showDiagnostic, type Op } from "./op.ts";

const count = (ds: Diagnostic[]) => ({
  error: ds.filter((d) => d.severity === "error").length,
  warning: ds.filter((d) => d.severity === "warning").length,
  info: ds.filter((d) => d.severity === "info").length,
});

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
  "A source can teach the world about itself: words its vocabulary lacks, a calendar, how the world works, what its characters do and what happens by itself. A word belongs to the first source that declares it; a statement, an action or a process is replaced by a later one with the same id.",
  "In a run, code settles what has code. An action or a process that a source taught has only words: a model, the referee, settles it by them, and its outcome is checked like any other change.",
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
    // `taught` is the name of the kind in a `rules:` section: for what the sources taught, the sources that declare it.
    const tag = <T extends { id: string }>(kind: string, items: T[], taught?: string) =>
      items.map((x) => {
        const replaces = last.get(`${kind}:${x.id}`);
        last.set(`${kind}:${x.id}`, p.id);
        const from = p.id === LEARNED && taught ? r.taughtBy.get(`${taught}:${x.id}`) : undefined;
        return { ...x, kind, ...(replaces ? { replaces } : {}), ...(from ? { from } : {}) } as T & { kind: string; replaces?: string; replacedBy?: string; from?: string[] };
      });
    const named = (o: Record<string, object> | undefined) => Object.entries(o ?? {}).map(([id, v]) => ({ id, ...v }));
    return {
      id: p.id,
      kind: "pack" as const,
      builtIn: p.id.startsWith("kworld."),
      learned: p.id === LEARNED,
      summary: p.summary ?? "",
      types: tag("type", named(p.schema?.types), "types"),
      eventTypes: tag("eventType", named(p.schema?.eventTypes), "eventTypes"),
      props: tag("prop", named(p.schema?.props), "props"),
      calendarKinds: Object.keys(p.calendarKinds ?? {}),
      calendars: tag("calendar", (p.calendars ?? []).map((c) => ({ id: c.id, kindOf: c.kind })), "calendars"),
      ways: tag("way", p.ways ?? [], "ways"),
      constraints: tag("rule", (p.constraints ?? []).map((c) => ({ id: c.id, summary: c.summary, on: c.on, ...ruleSetting(world, c) }))),
      actions: tag("action", (p.actions ?? []).map((a) => ({ id: a.id, summary: a.summary, params: a.params ?? {}, ...(a.how ? { how: a.how } : {}), code: !!a.resolve })), "actions"),
      resolvers: tag("resolver", (p.resolvers ?? []).map((x) => ({ id: x.action, name: x.id }))),
      processes: tag("process", (p.processes ?? []).map((x) => ({ id: x.id, summary: x.summary, every: x.every, ...(x.how ? { how: x.how } : {}) })), "processes"),
      policies: tag("policy", (p.policies ?? []).map((x) => ({ id: x.id, summary: x.summary }))),
    };
  });
  for (const layer of packLayers) {
    for (const list of [layer.types, layer.eventTypes, layer.props, layer.calendars, layer.ways, layer.constraints, layer.actions, layer.resolvers, layer.processes, layer.policies]) {
      for (const x of list) if (last.get(`${x.kind}:${x.id}`) !== layer.id) x.replacedBy = last.get(`${x.kind}:${x.id}`);
    }
  }
  // `rules:` in world.yaml switches rules and processes.
  const known = new Set([...r.constraints.keys(), ...r.processes.keys()]);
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
      language: world.config.language ?? null,
      license: world.config.license ?? null,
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

export const worldOps: Op[] = [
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
        totals: { sources: world.sources.size, entities: world.entities.size, claims: world.claims.length, events: world.events.length },
        entitiesByType: byType,
        timeline: first ? { from: world.formatTime(first.time.span), to: world.formatTime(last.time.span) } : null,
        counts: count(checkWorld(world)),
        packs: world.registry.packs.map((p) => p.id).filter((id) => id !== LEARNED),
        calendars: [...world.calendars.keys()],
        run: world.config.run ?? {},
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
    summary: "Show what the world is held to, layer by layer: what kworld always does, what each pack adds (vocabulary, rules, actions, processes, policies), what the sources taught, and what world.yaml sets.",
    args: [],
    async run(ctx) {
      return { layers: ruleLayers(await ctx.world()) };
    },
    text: (r) => {
      const packs = r.layers.filter((l: any) => l.kind === "pack");
      // What holds once every pack is loaded: a definition that a later pack replaced is left out.
      const live = (key: string) => packs.flatMap((l: any) => l[key].filter((x: any) => !x.replacedBy));
      const outcome = new Map<string, string>(live("resolvers").map((x: any) => [x.id, x.name]));
      const learned = packs.find((l: any) => l.learned);
      const words = learned ? [...learned.types, ...learned.eventTypes, ...learned.props, ...learned.calendars] : [];
      return [
        `Packs: ${packs.filter((p: any) => !p.learned).map((p: any) => p.id).join(", ")}`,
        `Learned from sources: ${words.length} words${words.length ? ` (${words.map((x: any) => x.id).join(", ")})` : ""}`,
        "How this world works:",
        ...live("ways").map((w: any) => `  ${w.id}: ${w.text}${w.from ? `  [${w.from.join(", ")}]` : ""}`),
        "Rules:",
        ...live("constraints").map((c: any) => `  ${c.enabled ? "on " : "off"} ${c.severity.padEnd(7)} ${c.id}: ${c.summary}`),
        "Actions:",
        ...live("actions").map((a: any) => `  ${a.id}(${Object.keys(a.params).join(", ")}): ${a.summary}${outcome.has(a.id) ? `  outcome by ${outcome.get(a.id)}` : a.code ? "" : `  outcome by the referee model: ${a.how ?? ""}`}`),
        "Processes:",
        ...live("processes").map((x: any) => `  ${x.id} every ${x.every}: ${x.summary}${x.how ? `  by the referee model: ${x.how}` : ""}`),
        "Policies:",
        ...live("policies").map((x: any) => `  ${x.id}: ${x.summary}`),
      ].join("\n");
    },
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
        .filter((e) => (!type || world.registry.isA(e.type, type)) && (!needle || e.names.some((n) => n.toLowerCase().includes(needle)) || e.id.includes(needle)))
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
];
