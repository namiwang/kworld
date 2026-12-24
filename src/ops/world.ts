// Operations that look at a world: what it holds, what it is held to, and its state at any moment.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DIAGNOSTIC_DOCS, checkWorld, hasErrors, ruleSetting } from "../core/check.ts";
import { contextText, entityCard, viewEvent } from "../core/context.ts";
import { relationGraph } from "../core/graph.ts";
import { LEARNED, type PropDef, type WikiField, type WikiRules } from "../core/pack.ts";
import { jsonSchemas } from "../core/files.ts";
import { readJournal } from "../core/journal.ts";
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
  "A world runs by models: its most active living characters each choose an action, and a referee settles what comes of it by the action's words, with a seeded roll. Ingest and runs never write or run code of their own.",
];

/**
 * The rules of a world, layer by layer: what kworld itself always does, the few things every world starts
 * with, what this world's sources taught it, and what its own world.yaml sets. What the sources taught names
 * the sources it came from.
 */
/** What the world knows of reading a wiki, one line per infobox kind and field. */
export function wikiLines(wiki: WikiRules): { id: string; text: string }[] {
  const field = (f: WikiField) =>
    f.kind === "skip"
      ? "says nothing about the world"
      : [f.kind === "names" ? "other names of the entity" : "", f.prop ? `property ${f.prop}, ${f.kind === "refs" ? "one fact per linked page" : "as text"}${f.many === false ? ", first only" : ""}` : "", f.event ? `a ${f.event} event at its date${f.effect ? `, which sets ${f.effect.prop} to ${f.effect.value}` : ""}` : ""].filter(Boolean).join("; ") || "kept as a note";
  return [
    ...Object.entries(wiki.infoboxes ?? {}).map(([id, b]) => ({ id, text: `a page with this infobox is about an entity of type ${b.type}${b.event ? `, and goes on the timeline as an event of type ${b.event}` : ""}` })),
    ...Object.entries(wiki.fields ?? {}).map(([id, f]) => ({ id, text: field(f) })),
  ];
}

function ruleLayers(world: World) {
  const r = world.registry;
  const layers = r.packs.map((p) => {
    // `taught` is the name of the kind in a `rules:` section.
    const tag = <T extends { id: string }>(items: T[], taught: string) => items.map((x) => ({ ...x, ...(p.id === LEARNED ? { from: r.taughtBy.get(`${taught}:${x.id}`) ?? [] } : {}) }));
    const named = (o: Record<string, object | null> | undefined) => Object.entries(o ?? {}).map(([id, v]) => ({ id, ...v }));
    return {
      id: p.id,
      kind: "pack" as const,
      learned: p.id === LEARNED,
      summary: p.summary ?? "",
      types: tag(named(p.schema?.types) as { id: string; summary?: string; is?: string }[], "types"),
      eventTypes: tag(named(p.schema?.eventTypes) as { id: string; summary?: string }[], "eventTypes"),
      // The types a property is for are those in effect: a source can add to them.
      props: tag((named(p.schema?.props) as ({ id: string } & PropDef)[]).map((x) => ({ ...x, on: r.props.get(x.id)?.on ?? x.on })), "props"),
      calendarKinds: Object.keys(p.calendarKinds ?? {}),
      calendars: tag((p.calendars ?? []).map((c) => ({ id: c.id, kindOf: c.kind, eras: Array.isArray(c.eras) ? (c.eras as { name: string }[]).map((e) => e.name) : [] })), "calendars"),
      ways: tag(p.ways ?? [], "ways"),
      constraints: (p.constraints ?? []).map((c) => ({ id: c.id, summary: c.summary, on: c.on, ...ruleSetting(world, c) })),
      actions: tag((p.actions ?? []).map((a) => ({ ...a, params: a.params ?? {} })), "actions"),
      processes: tag(p.processes ?? [], "processes"),
      wiki: wikiLines(p.wiki ?? {}).map((x) => ({ ...x, from: r.taughtBy.get(`${x.id.includes(".") ? "fields" : "infoboxes"}:${x.id}`) ?? [] })),
    };
  });
  // `rules:` in world.yaml switches checks and processes.
  const known = new Set([...r.constraints.keys(), ...r.processes.keys()]);
  return [
    {
      id: "kworld",
      kind: "core" as const,
      summary: "Built into kworld. Holds for every world; no world can change it.",
      principles: CORE_PRINCIPLES,
      checks: Object.entries(DIAGNOSTIC_DOCS).map(([id, summary]) => ({ id, summary })),
    },
    ...layers,
    {
      id: world.config.id,
      kind: "world" as const,
      name: world.config.name,
      summary: "This world's own settings, in its world.yaml.",
      language: world.config.language ?? null,
      license: world.config.license ?? null,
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
    summary: "Summarise the world: what it holds, its calendars and run settings.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const byType: Record<string, number> = {};
      for (const e of world.entities.values()) byType[e.type] = (byType[e.type] ?? 0) + 1;
      const first = world.events[0];
      const last = world.events[world.events.length - 1];
      // What it was built from: how many sources of each kind each work gave.
      const built = new Map<string, { work: string; kind: string; sources: number }>();
      for (const s of world.sources.values()) {
        const key = `${s.work ?? s.id.split("/")[0]}\u0000${s.kind}`;
        const have = built.get(key) ?? { work: s.work ?? s.id.split("/")[0]!, kind: s.kind, sources: 0 };
        built.set(key, { ...have, sources: have.sources + 1 });
      }
      const learned = world.registry.packs.find((p) => p.id === LEARNED);
      const runs = join(ctx.worldDir, "runs");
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
        calendars: [...world.calendars.keys()],
        run: world.config.run ?? {},
        built: [...built.values()],
        learned: {
          words: Object.keys(learned?.schema?.types ?? {}).length + Object.keys(learned?.schema?.eventTypes ?? {}).length + Object.keys(learned?.schema?.props ?? {}).length,
          calendars: learned?.calendars?.length ?? 0,
          ways: learned?.ways?.length ?? 0,
          actions: learned?.actions?.length ?? 0,
          processes: learned?.processes?.length ?? 0,
          infoboxes: Object.keys(learned?.wiki?.infoboxes ?? {}).length,
        },
        runs: existsSync(runs) ? readdirSync(runs).filter((name) => existsSync(join(runs, name, "run.json"))).length : 0,
        changedAt: readJournal(ctx.worldDir).at(-1)?.at ?? null,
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
        `Calendars: ${r.calendars.join(", ")}`,
        `Built from: ${r.built.map((b: any) => `${b.work} (${b.sources} of kind ${b.kind})`).join(", ") || "nothing yet"}`,
        `Learned: ${r.learned.words} words, ${r.learned.calendars} calendars, ${r.learned.ways} statements of how it works, ${r.learned.actions} actions, ${r.learned.processes} processes, ${r.learned.infoboxes} kinds of infobox`,
        `Saved runs: ${r.runs}`,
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
    summary: "Show the world's vocabulary: its types, properties, event types and calendars. --formats adds the file formats as JSON Schema.",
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
    summary: "Show what the world is held to, layer by layer: what kworld always does, what every world starts with, what this world's sources taught it (words, calendars, how it works, actions, processes), and what world.yaml sets.",
    args: [],
    async run(ctx) {
      return { layers: ruleLayers(await ctx.world()) };
    },
    text: (r) => {
      const packs = r.layers.filter((l: any) => l.kind === "pack");
      const all = (key: string) => packs.flatMap((l: any) => l[key]);
      const from = (x: any) => (x.from?.length ? `  [${x.from.join(", ")}]` : "");
      const learned = packs.find((l: any) => l.learned);
      const words = learned ? [...learned.types, ...learned.eventTypes, ...learned.props, ...learned.calendars] : [];
      return [
        `Learned from sources: ${words.length} words${words.length ? ` (${words.map((x: any) => x.id).join(", ")})` : ""}`,
        "How this world works:",
        ...all("ways").map((w: any) => `  ${w.id}: ${w.text}${from(w)}`),
        "Checks:",
        ...all("constraints").map((c: any) => `  ${c.enabled ? "on " : "off"} ${c.severity.padEnd(7)} ${c.id}: ${c.summary}`),
        "Actions:",
        ...all("actions").map((a: any) => `  ${a.id}(${Object.keys(a.params).join(", ")}): ${a.summary}  Outcome: ${a.how}${from(a)}`),
        "Processes:",
        ...all("processes").map((x: any) => `  ${x.id} every ${x.every}: ${x.summary}  Brings about: ${x.how}${from(x)}`),
        ...(all("wiki").length ? ["Reading wiki pages:", ...all("wiki").map((x: any) => `  ${x.id}: ${x.text}${from(x)}`)] : []),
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
      if (a) return { code, kind: "action", pack: a.pack, text: `${a.summary} Outcome: ${a.how}`, params: a.params ?? {} };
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
