// Operations. Each one is defined once here and is reachable three ways: as a CLI
// command, as an HTTP call (POST /api/op/<name>) and as a library function.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYamlText } from "yaml";
import { DIAGNOSTIC_DOCS, checkWorld, hasErrors, ruleSetting } from "./core/check.ts";
import { contextText, entityCard, showValue, viewClaim, viewEvent } from "./core/context.ts";
import { relationGraph } from "./core/graph.ts";
import { FORMAT_VERSION, jsonSchemas } from "./core/files.ts";
import { KworldError, type Diagnostic } from "./core/types.ts";
import { World } from "./core/world.ts";
import { fetchWikiPage, loadWikiConfig, slug, writeWikiPage, type WikiPage } from "./ingest/wiki.ts";
import { DEFAULT_MODELS } from "./llm/index.ts";
import { startRun, type LogEntry } from "./run/engine.ts";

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

function stateAt(world: World, at?: string) {
  if (!at) return world.state();
  const t = world.parseTime(at);
  if (!t?.span) throw new KworldError("time.unparsed", `no calendar of this world can read "${at}"`, "`kworld time <text>` shows how dates are read.");
  return world.state(world.orderAt(t.span.from), t.span.from);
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
    ],
    run(_ctx, { dir, name }) {
      const root = resolve(dir);
      if (existsSync(join(root, "world.yaml"))) throw new KworldError("world.exists", `${root} already has a world.yaml`);
      mkdirSync(join(root, "claims", "authored"), { recursive: true });
      mkdirSync(join(root, "sources"), { recursive: true });
      const id = slug(root.split("/").pop() ?? "world") || "world";
      writeFileSync(join(root, "world.yaml"), NEW_WORLD(id, name ?? id));
      writeFileSync(join(root, "claims", "authored", "start.yaml"), NEW_CLAIMS);
      return { dir: root, files: ["world.yaml", "claims/authored/start.yaml"], next: `kworld validate --world ${dir}` };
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
    ],
    async run(ctx, { id, at }) {
      const world = await ctx.world();
      const state = stateAt(world, at);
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
    ],
    async run(ctx, { id, depth, limit, together, at }) {
      const world = await ctx.world();
      return { at: at ?? null, ...relationGraph(world, { center: id ? need(world, id).id : undefined, depth, limit, together }, stateAt(world, at)) };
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
    summary: "List what needs a person's or an agent's decision: conflicts, unclear names, and links to things not in the world yet.",
    args: [],
    async run(ctx) {
      const world = await ctx.world();
      const diags = checkWorld(world);
      const wanted = new Map<string, number>();
      for (const d of world.dangling) wanted.set(d.target, (wanted.get(d.target) ?? 0) + 1);
      return {
        conflicts: diags.filter((d) => d.code === "conflict.values"),
        names: diags.filter((d) => d.code.startsWith("merge.") || d.code === "ref.ambiguous"),
        notIngested: [...wanted].sort((a, b) => b[1] - a[1]).map(([target, links]) => ({ target, links })),
      };
    },
    text: (r) =>
      [
        `Conflicts: ${r.conflicts.length}`,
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
      return { text, calendar: t.calendar, span: t.span, as: Object.fromEntries([...world.calendars.values()].map((c) => [c.id, c.format(t.span!)])) };
    },
    text: (r) => [`"${r.text}" read by ${r.calendar}: axis ${r.span.from}..${r.span.to}`, ...Object.entries(r.as).map(([k, v]) => `  ${k}: ${v}`)].join("\n"),
  },
  {
    name: "ingest",
    summary: "Add sources. `ingest wiki <titles...>` fetches wiki pages and extracts them by code. `ingest chapter` needs a model or an agent.",
    args: [
      { name: "kind", summary: "wiki or chapter.", positional: true, required: true },
      { name: "targets", summary: "Page titles (wiki) or a text file (chapter).", positional: true, rest: true },
      { name: "offline", summary: "Wiki: re-extract from the raw pages already saved under sources/.", type: "boolean" },
    ],
    async run(ctx, { kind, targets, offline }) {
      if (kind === "chapter") {
        throw new KworldError(
          "llm.not_configured",
          "chapter ingest needs a language model, and this version ships no provider",
          "Have an agent follow skills/ingest-chapter/SKILL.md: it reads the chapter and writes the claims file, then `kworld validate` checks it.",
        );
      }
      if (kind !== "wiki") throw new KworldError("ingest.unknown_kind", `unknown ingest kind "${kind}"`, "Use wiki or chapter.");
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
      const world = await ctx.world();
      const ids = new Set(pages.map((p) => p.source));
      const files = new Set([...world.sources.values()].filter((s) => ids.has(s.id)).map((s) => s.file));
      const diagnostics = checkWorld(world).filter((d) => files.has(d.file) && d.severity !== "info");
      return { ok: !pages.some((p) => p.error) && !hasErrors(diagnostics), pages, diagnostics, notIngested: [...new Set(world.dangling.filter((d) => ids.has(d.source)).map((d) => d.target))] };
    },
    failed: (r) => !r.ok,
    text: (r) =>
      [
        ...r.pages.map((p: any) => (p.error ? `FAILED ${p.title}: ${p.error}` : `${p.title} -> ${p.type}, ${p.claims} claims, ${p.events} events  (${p.files[1]})`)),
        ...r.diagnostics.map(showDiagnostic),
        r.notIngested.length ? `Linked but not in the world yet: ${r.notIngested.slice(0, 30).join(", ")}${r.notIngested.length > 30 ? ", ..." : ""}` : "",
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
    ],
    async run(ctx, { steps, seed, start, policy }) {
      const world = await ctx.world();
      const errors = world.loadDiagnostics.filter((d) => d.severity === "error" && d.code.startsWith("pack."));
      if (errors.length) throw new KworldError("run.packs_failed", errors[0].message, errors[0].fix);
      const handle = startRun(world, { steps: steps ? Number(steps) : undefined, seed: seed !== undefined ? Number(seed) : undefined, start, policy });
      const dir = join(ctx.worldDir, "runs", handle.id);
      mkdirSync(dir, { recursive: true });
      const log: LogEntry[] = [];
      for await (const entry of handle.entries()) {
        log.push(entry);
        appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(entry)}\n`);
        ctx.onEntry?.(entry);
      }
      const models = { ...DEFAULT_MODELS, ...world.config.models };
      writeFileSync(join(dir, "run.json"), JSON.stringify({ id: handle.id, world: world.config.id, seed: seed ?? 1, steps: steps ?? 12, start: start ?? world.config.run?.start, provider: world.config.run?.agents?.provider ?? "scripted", models, modelCalls: 0 }, null, 2));
      return { id: handle.id, dir: join("runs", handle.id), entries: log.length, events: log.filter((e) => e.kind === "event").length, rejected: log.filter((e) => e.kind === "rejected").length, log };
    },
    text: (r) => `${r.log.map(showEntry).join("\n")}\nLog saved to ${r.dir}/log.jsonl`,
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

export function showEntry(e: LogEntry): string {
  const head = `[${String(e.step).padStart(3)}] ${e.date}`;
  if (e.kind === "start" || e.kind === "stop") return `${head}  ${e.kind.toUpperCase()}: ${e.message}`;
  if (e.kind === "event") return `${head}  ${e.title}${e.reason ? `  (${e.reason})` : ""}`;
  return `${head}  REJECTED ${e.actorName ?? e.action}: ${e.action}  ${e.diagnostics?.map((d) => d.message).join("; ")}`;
}

export const findOp = (name: string) => ops.find((o) => o.name === name);

export function makeContext(worldDir: string, onEntry?: (e: LogEntry) => void): OpContext {
  const dir = resolve(worldDir);
  return { worldDir: dir, world: () => World.load(dir), onEntry };
}

/** Library entry point: run an operation by name. */
export async function runOp(name: string, worldDir: string, input: Record<string, unknown> = {}) {
  const op = findOp(name);
  if (!op) throw new KworldError("op.unknown", `no operation "${name}"`);
  return op.run(makeContext(worldDir), input);
}

export { showValue };
