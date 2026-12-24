// The world in memory: loads world.yaml, packs and claims files, matches names,
// builds the timeline and answers questions about the state at any point.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { common } from "../packs/common/index.ts";
import { FORMAT_VERSION, listFiles, parseYaml, readClaimsFile, worldFileSchema, type WorldConfig } from "./files.ts";
import { LEARNED, Registry, type Pack, type StateView } from "./pack.ts";
import type { Calendar, CalendarDef } from "./time.ts";
import {
  KworldError,
  isRef,
  type Changeset,
  type Claim,
  type Diagnostic,
  type Effect,
  type Entity,
  type EntityDraft,
  type MergeDecision,
  type Source,
  type Span,
  type TimeDraft,
  type TimeRef,
  type Value,
  type WorldEvent,
} from "./types.ts";

const BUILT_IN: Record<string, Pack> = { "kworld.common": common };
/** Where the code of a world's own pack comes from: its file. A page that carries its packs with it (src/web) replaces this. */
export const packCode = { load: (worldDir: string, entry: string): Promise<{ default: Pack }> => import(join(worldDir, entry, "pack.ts")) };
const norm = (s: string) => s.trim().toLowerCase();
const sameValue = (a: Value | undefined, b: Value | undefined) => (isRef(a) && isRef(b) ? a.ref === b.ref : a === b);

export interface Dangling {
  source: string;
  subject: string;
  prop: string;
  target: string;
}

/** Events and claims resolved against the world but not yet part of it. */
export interface Staged {
  source: Source;
  events: WorldEvent[];
  claims: Claim[];
  diagnostics: Diagnostic[];
}

export class World {
  config: WorldConfig = { kworld: FORMAT_VERSION, id: "unloaded", name: "unloaded", packs: [] };
  registry = new Registry();
  calendars = new Map<string, Calendar>();
  sources = new Map<string, Source>();
  entities = new Map<string, Entity>();
  claims: Claim[] = [];
  events: WorldEvent[] = [];
  /** What each claims file contained, before names were resolved. */
  drafts = new Map<string, Changeset>();
  decisions: MergeDecision[] = [];
  dangling: Dangling[] = [];
  /** Problems found while reading files and matching names. */
  loadDiagnostics: Diagnostic[] = [];

  private alias = new Map<string, Set<string>>();
  private local = new Map<string, Map<string, string>>();
  private bySubject = new Map<string, Claim[]>();
  private byProp = new Map<string, Claim[]>();
  private eventIndex = new Map<string, WorldEvent>();
  private textCache = new Map<string, string | null>();
  private usual?: string;
  /** Claims file of the source that first declared a calendar. */
  private calendarFile = new Map<string, string>();

  constructor(public dir: string) {}

  // ---------------------------------------------------------------- loading

  /** `files` loads only these claims files, in this order: the world as it stood when only they had been added. */
  static async load(dir: string, opts: { files?: string[] } = {}): Promise<World> {
    const world = new World(resolve(dir));
    const path = join(world.dir, "world.yaml");
    if (!existsSync(path)) {
      throw new KworldError("world.not_found", `no world.yaml in ${world.dir}`, "Run `kworld new <dir>` or pass --world <dir>.");
    }
    const parsed = parseYaml(readFileSync(path, "utf8"), worldFileSchema, "world.yaml");
    world.loadDiagnostics.push(...parsed.diagnostics);
    if (!parsed.data) return world;
    world.config = parsed.data;
    await world.loadPacks();

    const sets: Changeset[] = [];
    for (const file of opts.files ?? listFiles(join(world.dir, "claims"), ".yaml")) {
      const r = readClaimsFile(world.dir, file);
      world.loadDiagnostics.push(...r.diagnostics);
      if (r.changeset) sets.push(r.changeset);
    }
    world.learn(sets);
    world.buildCalendars();
    world.ingestAll(sets);
    return world;
  }

  /**
   * Gathers what the sources teach about the world itself (the `rules:` section of each claims file) into one
   * more layer, loaded after the packs. Sources are read in their order in the world. A word belongs to
   * the first that declares it: a pack's definition stands, and a later source that declares the word again
   * only widens the types a property is for. A calendar's eras add up over sources. A statement of how the
   * world works, an action or a process is replaced by a later one with the same id: that is how the world's
   * picture of itself gets sharper.
   */
  private learn(sets: Changeset[]) {
    const r = this.registry;
    const learned = { id: LEARNED, summary: "What the sources of this world have taught about it.", schema: { types: {}, eventTypes: {}, props: {} }, calendars: [], ways: [], actions: [], processes: [] } as Required<Pick<Pack, "id" | "summary" | "calendars" | "ways" | "actions" | "processes">> & { schema: Required<NonNullable<Pack["schema"]>> };
    const by = (kind: string, id: string, source: string) => r.taughtBy.set(`${kind}:${id}`, [...(r.taughtBy.get(`${kind}:${id}`) ?? []), source]);
    for (const cs of [...sets].sort((a, b) => this.bySource(a.source, b.source) || a.source.id.localeCompare(b.source.id))) {
      const rules = cs.rules;
      if (!rules) continue;
      const src = cs.source.id;
      for (const kind of ["types", "eventTypes"] as const) {
        for (const [id, def] of Object.entries(rules[kind] ?? {})) {
          if (r[kind].has(id)) continue;
          learned.schema[kind][id] ??= def ?? {};
          by(kind, id, src);
        }
      }
      for (const [id, def] of Object.entries(rules.props ?? {})) {
        if (r.props.has(id)) continue;
        const have = learned.schema.props[id];
        if (!have) learned.schema.props[id] = { ...def };
        else if (have.on !== "*") have.on = def.on === "*" ? "*" : [...new Set([...have.on, ...def.on])];
        by("props", id, src);
      }
      for (const def of rules.calendars ?? []) {
        if (r.calendars.has(def.id)) continue;
        const have = learned.calendars.find((c) => c.id === def.id);
        if (!have) {
          learned.calendars.push({ ...def });
          this.calendarFile.set(def.id, cs.source.file ?? "");
        } else if (Array.isArray(have.eras) && Array.isArray(def.eras)) {
          const more: { name?: string }[] = def.eras;
          have.eras = [...have.eras.filter((e: { name?: string }) => !more.some((d) => d?.name === e?.name)), ...more];
        }
        by("calendars", def.id, src);
      }
      // Statements, actions and processes: the later wording takes the place of the earlier one.
      for (const kind of ["ways", "actions", "processes"] as const) {
        const list = learned[kind] as { id: string }[];
        for (const def of rules[kind] ?? []) {
          if (r[kind].has(def.id)) continue;
          const at = list.findIndex((x) => x.id === def.id);
          if (at < 0) list.push({ ...def });
          else list[at] = { ...def };
          by(kind, def.id, src);
        }
      }
    }
    if (r.taughtBy.size) r.add(learned);
  }

  private async loadPacks() {
    for (const entry of this.config.packs) {
      if (BUILT_IN[entry]) {
        this.registry.add(BUILT_IN[entry]);
        continue;
      }
      // A local pack is code. It runs only when the world lists it under `trust`.
      if (!(this.config.trust ?? []).includes(entry)) {
        this.loadDiagnostics.push({
          code: "pack.untrusted",
          severity: "error",
          message: `pack "${entry}" is not trusted, so its code was not loaded`,
          file: "world.yaml",
          fix: `Review the pack's code, then add "${entry}" to trust: in world.yaml.`,
        });
        continue;
      }
      try {
        this.registry.add((await packCode.load(this.dir, entry)).default);
      } catch (e) {
        this.loadDiagnostics.push({
          code: "pack.load_failed",
          severity: "error",
          message: `pack "${entry}" failed to load: ${(e as Error).message}`,
          file: "world.yaml",
        });
      }
    }
  }

  private buildCalendars() {
    const defs = [...this.registry.calendars.values(), ...((this.config.time?.calendarDefs ?? []) as CalendarDef[])];
    for (const def of defs) {
      // A calendar a source declared is that source's to get right: the finding is reported in its file.
      const file = this.calendarFile.get(def.id) ?? "world.yaml";
      const kind = this.registry.calendarKinds.get(def.kind);
      if (!kind) {
        this.loadDiagnostics.push({ code: "calendar.unknown_kind", severity: "error", message: `calendar "${def.id}" has unknown kind "${def.kind}"`, file, fix: `Use one of: ${[...this.registry.calendarKinds.keys()].join(", ")}.` });
        continue;
      }
      try {
        this.calendars.set(def.id, kind(def, (id) => this.calendar(id)));
      } catch (e) {
        this.loadDiagnostics.push({ code: "calendar.invalid", severity: "error", message: (e as Error).message, file });
      }
    }
  }

  /** Adds every source at once: names first, then claims and events, then the timeline. */
  ingestAll(sets: Changeset[]) {
    const ordered = [...sets].sort((a, b) => this.bySource(a.source, b.source) || a.source.id.localeCompare(b.source.id));
    const fresh: Changeset[] = [];
    for (const cs of ordered) {
      if (this.sources.has(cs.source.id)) {
        this.loadDiagnostics.push({ code: "source.duplicate", severity: "error", message: `two claims files use the source id "${cs.source.id}"`, file: cs.source.file });
        continue;
      }
      this.drafts.set(cs.source.id, cs);
      this.declare(cs, this.loadDiagnostics);
      fresh.push(cs);
    }
    const staged = fresh.map((cs) => this.stageRest(cs, this.loadDiagnostics));
    this.buildTimeline(staged);
    for (const s of staged) for (const c of s.claims) this.addClaim(c);
    for (const e of this.events) this.applyEffects(e);
  }

  /**
   * How much a source is trusted; lower is more. `sources.ranking` lists source ids, works, or source
   * kinds (such as `authored`), and a source has the place of the first of these that is listed.
   * Sources the ranking does not name share the last place.
   */
  tier(src: Source | undefined): number {
    const ranking = this.config.sources?.ranking ?? [];
    for (const key of src ? [src.id, src.work, src.id.split("/")[0], src.kind] : []) {
      const at = key ? ranking.indexOf(key) : -1;
      if (at >= 0) return at;
    }
    return ranking.length;
  }

  /** Orders sources: the more trusted first, then by position in their work. */
  private bySource(a: Source | undefined, b: Source | undefined): number {
    return this.tier(a) - this.tier(b) || (a?.position ?? 0) - (b?.position ?? 0);
  }

  // ---------------------------------------------------------------- name matching

  /** Registers the source of a changeset and matches the entities it declares. */
  private declare(cs: Changeset, sink: Diagnostic[]) {
    if (!this.sources.has(cs.source.id)) this.sources.set(cs.source.id, cs.source);
    const local = this.local.get(cs.source.id) ?? new Map<string, string>();
    this.local.set(cs.source.id, local);
    for (const d of cs.entities) {
      const id = this.matchEntity(cs.source, d, sink);
      for (const n of [d.key, ...(d.names ?? [])]) if (!local.has(n)) local.set(n, id);
    }
  }

  private matchEntity(src: Source, d: EntityDraft, sink: Diagnostic[]): string {
    const names = [...new Set([d.key, ...(d.names ?? [])].map((n) => n.trim()).filter(Boolean))];
    let entity: Entity | undefined;
    let how: MergeDecision["how"] = "new entity";
    let detail: string | undefined;

    if (d.id) {
      entity = this.entities.get(d.id);
      how = "explicit id";
      if (entity && !this.kin(entity.type, d.type)) {
        sink.push({
          code: "merge.type_mismatch",
          severity: "warning",
          message: `"${d.key}" is declared as ${d.type}, but ${entity.id} is already a ${entity.type}`,
          file: src.file,
          line: d.line,
          subject: entity.id,
        });
      }
    } else {
      const candidates = new Set<string>();
      let matchedName = "";
      for (const n of names) {
        for (const id of this.alias.get(norm(n)) ?? []) {
          if (this.kin(this.entities.get(id)!.type, d.type)) {
            candidates.add(id);
            matchedName ||= n;
          }
        }
      }
      if (candidates.size === 1) {
        entity = this.entities.get([...candidates][0]);
        how = "matched by name";
        detail = matchedName;
      } else if (candidates.size > 1) {
        // Prefer the candidate whose main name is this key; otherwise take the first and flag it.
        const exact = [...candidates].filter((id) => norm(this.entities.get(id)!.names[0]) === norm(d.key));
        entity = this.entities.get(exact.length === 1 ? exact[0] : [...candidates][0]);
        how = "ambiguous name";
        detail = [...candidates].join(", ");
        sink.push({
          code: "merge.ambiguous_name",
          severity: "warning",
          message: `"${d.key}" matches several entities (${detail}); used ${entity!.id}`,
          file: src.file,
          line: d.line,
          subject: entity!.id,
          fix: "Add `id:` to this entity to say which one is meant.",
        });
      }
    }

    if (!entity) {
      // An id that no entity has yet makes a new entity with that id: the file names it, it does not point at one.
      if (d.id) {
        how = "new entity";
        detail = "with the id the file gives";
      }
      entity = { id: d.id ?? this.newId(d.key, d.type), type: d.type, names: [], payload: {}, sources: [] };
      this.entities.set(entity.id, entity);
    }
    // A source that knows more exactly what the entity is says so: a Sect that was an Organization so far.
    if (entity.type !== d.type && this.registry.isA(d.type, entity.type)) entity.type = d.type;
    for (const n of names) {
      if (!entity.names.includes(n)) entity.names.push(n);
      const key = norm(n);
      if (!this.alias.has(key)) this.alias.set(key, new Set());
      this.alias.get(key)!.add(entity.id);
    }
    if (d.summary && !entity.summary) entity.summary = d.summary;
    for (const [ns, fields] of Object.entries(d.payload ?? {})) entity.payload[ns] = { ...entity.payload[ns], ...fields };
    if (!entity.sources.includes(src.id)) entity.sources.push(src.id);
    this.decisions.push({ source: src.id, key: d.key, entity: entity.id, how, detail });
    return entity.id;
  }

  /** Two types that can name one and the same entity: the same type, or one a kind of the other. */
  kin(a: string, b: string): boolean {
    return this.registry.isA(a, b) || this.registry.isA(b, a);
  }

  private newId(key: string, type: string): string {
    const ascii = /^[\x20-\x7e]+$/.test(key);
    let id = ascii
      ? key.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
      : key.trim().replace(/\s+/g, "_");
    if (!id) id = type.toLowerCase();
    if (this.entities.has(id)) id = `${id}-${type.toLowerCase()}`;
    let n = 2;
    const base = id;
    while (this.entities.has(id)) id = `${base}-${n++}`;
    return id;
  }

  /** Finds the entity a name refers to: this file's own names first, then ids, then a unique alias. */
  resolveMention(sourceId: string | undefined, mention: string): string | undefined {
    const local = sourceId ? this.local.get(sourceId)?.get(mention) : undefined;
    if (local) return local;
    if (this.entities.has(mention)) return mention;
    const ids = this.alias.get(norm(mention));
    return ids?.size === 1 ? [...ids][0] : undefined;
  }

  /** Looks an entity up by id or by a name that only one entity has. */
  entity(idOrName: string): Entity | undefined {
    const id = this.resolveMention(undefined, idOrName);
    return id ? this.entities.get(id) : undefined;
  }

  /** All entities that carry this name. */
  namesakes(name: string): string[] {
    return [...(this.alias.get(norm(name)) ?? [])];
  }

  // ---------------------------------------------------------------- staging claims and events

  private unresolved(src: Source, mention: string, line: number | undefined, sink: Diagnostic[]) {
    const several = this.namesakes(mention);
    sink.push({
      code: several.length > 1 ? "ref.ambiguous" : "ref.unresolved",
      severity: "error",
      message: several.length > 1 ? `"${mention}" could be any of: ${several.join(", ")}` : `"${mention}" is not a known entity`,
      file: src.file,
      line,
      fix: several.length > 1 ? "Use the entity id instead of the name." : "Declare it under `entities:` in this file, or use the id of an existing entity.",
    });
  }

  private resolveValue(
    src: Source,
    raw: { value?: Value; ref?: string; soft?: boolean },
    where: { subject: string; prop: string; line?: number },
    sink: Diagnostic[],
  ): Value | undefined {
    const target = raw.ref ?? (isRef(raw.value) ? raw.value.ref : undefined);
    if (target === undefined) return raw.value;
    const id = this.resolveMention(src.id, target);
    if (id) return { ref: id };
    if (raw.soft) {
      this.dangling.push({ source: src.id, subject: where.subject, prop: where.prop, target });
      return target;
    }
    this.unresolved(src, target, where.line, sink);
    return undefined;
  }

  parseTime(draft: TimeDraft | undefined): TimeRef | undefined {
    if (draft === undefined) return undefined;
    const text = typeof draft === "string" ? draft : draft.text;
    const named = typeof draft === "string" ? undefined : draft.calendar;
    // The calendars the world lists go first, in its order; then any other it has, such as one a source declared.
    const tryIds = named ? [named] : [...new Set([...(this.config.time?.calendars ?? []), ...this.calendars.keys()])];
    for (const id of tryIds) {
      const span = this.calendars.get(id)?.parse(text);
      if (span) return { text, calendar: id, span };
    }
    return { text, ...(named ? { calendar: named } : {}) };
  }

  /** Resolves the claims and events of a changeset. `now` gives run-time events their time. */
  private stageRest(cs: Changeset, sink: Diagnostic[], now?: number): Staged {
    const src = cs.source;
    const staged: Staged = { source: src, events: [], claims: [], diagnostics: sink };

    cs.claims.forEach((d, i) => {
      const subject = this.resolveMention(src.id, d.subject);
      if (!subject) return this.unresolved(src, d.subject, d.line, sink);
      const value = this.resolveValue(src, d, { subject, prop: d.prop, line: d.line }, sink);
      if (value === undefined) {
        if (d.value === undefined && d.ref === undefined) {
          sink.push({ code: "claim.no_value", severity: "error", message: `claim ${d.prop} on ${subject} has no value`, file: src.file, line: d.line });
        }
        return;
      }
      staged.claims.push({
        id: d.id ?? `${src.id}#c${i + 1}`,
        subject,
        prop: d.prop,
        value,
        ...(d.qualifiers ? { qualifiers: d.qualifiers } : {}),
        from: this.parseTime(d.from),
        to: this.parseTime(d.to),
        source: src.id,
        status: cs.status,
        rank: d.rank ?? "normal",
        quote: d.quote,
        file: src.file,
        line: d.line,
        index: i,
      });
    });

    cs.events.forEach((d, i) => {
      const id = `${src.id}#${d.id ?? `e${i + 1}`}`;
      const participants = (d.participants ?? []).flatMap((p) => {
        const who = typeof p === "string" ? p : p.who;
        const pid = this.resolveMention(src.id, who);
        if (!pid) {
          this.unresolved(src, who, d.line, sink);
          return [];
        }
        return [{ id: pid, ...(typeof p === "string" || !p.role ? {} : { role: p.role }) }];
      });
      let place: string | undefined;
      if (d.place) {
        place = this.resolveMention(src.id, d.place);
        if (!place) this.unresolved(src, d.place, d.line, sink);
      }
      let about: string | undefined;
      if (d.about) {
        about = this.resolveMention(src.id, d.about);
        if (!about) this.unresolved(src, d.about, d.line, sink);
      }
      const effects: Effect[] = (d.effects ?? []).flatMap((e) => {
        const subject = this.resolveMention(src.id, e.subject);
        if (!subject) {
          this.unresolved(src, e.subject, d.line, sink);
          return [];
        }
        const value = this.resolveValue(src, e, { subject, prop: e.prop, line: d.line }, sink);
        const many = this.registry.props.get(e.prop)?.many ?? false;
        const op = e.op ?? (many ? "add" : "set");
        if (value === undefined && op !== "end") return [];
        return [{ subject, prop: e.prop, value, ...(e.qualifiers ? { qualifiers: e.qualifiers } : {}), op }];
      });
      const time: TimeRef = d.span ? { span: d.span, text: d.time as string | undefined } : (this.parseTime(d.time) ?? {});
      staged.events.push({
        id,
        type: d.type,
        title: d.title,
        summary: d.summary,
        time,
        order: -1,
        key: now ?? Number.NaN,
        participants,
        place,
        about,
        effects,
        source: src.id,
        status: cs.status,
        quote: d.quote,
        file: src.file,
        line: d.line,
      });
    });
    return staged;
  }

  // ---------------------------------------------------------------- timeline

  /**
   * Orders all events on the time axis. Inside one work, narrative order is kept:
   * an event sorts at its own date or at the previous event's position, whichever
   * is later. An event dated wholly before that position is a flashback and sorts
   * at its own date. Events with no date take the position of their neighbours.
   */
  private buildTimeline(staged: Staged[]) {
    const byWork = new Map<string, WorldEvent[]>();
    for (const s of staged) {
      const work = s.source.work ?? s.source.id;
      if (!byWork.has(work)) byWork.set(work, []);
      byWork.get(work)!.push(...s.events);
    }
    const all: WorldEvent[] = [];
    for (const events of byWork.values()) {
      let running = Number.NEGATIVE_INFINITY;
      for (const e of events) {
        const span = e.time.span;
        if (span && span.to < running) e.key = span.from;
        else if (span) running = e.key = Math.max(span.from, running);
        else e.key = running;
      }
      // Events before the first dated one take that one's position.
      const first = events.find((e) => Number.isFinite(e.key));
      for (const e of events) {
        if (Number.isFinite(e.key)) break;
        e.key = first ? first.key : 0;
      }
      // Give undated events a span: from their position to the end of the next dated event.
      let nextTo: number | undefined;
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i];
        if (e.time.span) nextTo = Math.max(e.time.span.to, e.key);
        else if (first) e.time = { ...e.time, span: { from: e.key, to: Math.max(nextTo ?? e.key, e.key) }, inferred: true };
      }
      all.push(...events);
    }
    const index = new Map(all.map((e, i) => [e, i]));
    all.sort((a, b) => a.key - b.key || this.bySource(this.sources.get(a.source), this.sources.get(b.source)) || index.get(a)! - index.get(b)!);
    this.events = all;
    this.eventIndex.clear();
    all.forEach((e, i) => {
      e.order = i;
      this.eventIndex.set(e.id, e);
    });
  }

  private addClaim(c: Claim) {
    this.claims.push(c);
    if (!this.bySubject.has(c.subject)) this.bySubject.set(c.subject, []);
    this.bySubject.get(c.subject)!.push(c);
    if (!this.byProp.has(c.prop)) this.byProp.set(c.prop, []);
    this.byProp.get(c.prop)!.push(c);
  }

  /** Turns an event's effects into claims, closing the claims they replace. */
  private applyEffects(e: WorldEvent) {
    e.effects.forEach((fx, i) => {
      if (fx.op === "set" || fx.op === "end") {
        for (const c of this.bySubject.get(fx.subject) ?? []) {
          if (c.prop !== fx.prop || c.toOrder !== undefined || c.to) continue;
          if (c.fromOrder !== undefined && c.fromOrder >= e.order) continue;
          if (fx.op === "end" && fx.value !== undefined && !sameValue(c.value, fx.value)) continue;
          c.toOrder = e.order;
          c.to = e.time;
          c.endedBy = e.id;
        }
      }
      if (fx.op === "end" || fx.value === undefined) return;
      this.addClaim({
        id: `${e.id}/${i + 1}`,
        subject: fx.subject,
        prop: fx.prop,
        value: fx.value,
        ...(fx.qualifiers ? { qualifiers: fx.qualifiers } : {}),
        from: e.time,
        startedBy: e.id,
        fromOrder: e.order,
        source: e.source,
        status: e.status,
        rank: "normal",
        quote: e.quote,
        file: e.file,
        line: e.line,
      });
    });
  }

  // ---------------------------------------------------------------- write path at run time

  /** Resolves a changeset against the world without adding it, so it can be checked first. */
  stage(cs: Changeset, now: number): Staged {
    const sink: Diagnostic[] = [];
    this.declare(cs, sink);
    const staged = this.stageRest(cs, sink, now);
    for (const e of staged.events) {
      e.time = { ...e.time, span: e.time.span ?? { from: now, to: now } };
      e.key = now;
    }
    return staged;
  }

  /** Adds staged events and claims to the world. Call after the checker accepted them. */
  commit(staged: Staged) {
    for (const c of staged.claims) this.addClaim(c);
    for (const e of staged.events) {
      e.order = this.events.length;
      this.events.push(e);
      this.eventIndex.set(e.id, e);
      this.applyEffects(e);
    }
  }

  // ---------------------------------------------------------------- queries

  event(id: string): WorldEvent | undefined {
    return this.eventIndex.get(id);
  }

  calendar(id: string): Calendar {
    const c = this.calendars.get(id);
    if (!c) throw new KworldError("calendar.unknown", `no calendar "${id}" in this world`);
    return c;
  }

  formatTime(span: Span | undefined, calendarId?: string): string {
    if (!span) return "";
    const id = calendarId ?? this.config.time?.display ?? this.usualCalendar() ?? this.config.time?.calendars?.[0] ?? [...this.calendars.keys()][0];
    const cal = id ? this.calendars.get(id) : undefined;
    return cal ? cal.format(span) : `${span.from}..${span.to}`;
  }

  /** The calendar most of the sources' dates are written in: the one a reader of this world expects to see. */
  private usualCalendar(): string | undefined {
    if (this.usual === undefined) {
      const count = new Map<string, number>();
      for (const e of this.events) if (e.status !== "generated" && e.time.calendar && !e.time.inferred) count.set(e.time.calendar, (count.get(e.time.calendar) ?? 0) + 1);
      this.usual = [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
    }
    return this.usual || undefined;
  }

  /** Number of events that happened at or before this point of the time axis. */
  orderAt(t: number): number {
    let lo = 0;
    let hi = this.events.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.events[mid].key <= t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Orders the claims that answer one question: a preferred one first, then the more trusted source, then the later change. */
  private byRank = (a: Claim, b: Claim): number =>
    Number(b.rank === "preferred") - Number(a.rank === "preferred") || this.bySource(this.sources.get(a.source), this.sources.get(b.source)) || (b.fromOrder ?? -1) - (a.fromOrder ?? -1);

  /**
   * The world just before the event at `order` (default: after the last event).
   * `now` also filters claims that carry their own dates instead of events.
   */
  state(order: number = Number.POSITIVE_INFINITY, now?: number): StateView {
    const at = now ?? (Number.isFinite(order) ? this.events[order]?.key : undefined);
    const valid = (c: Claim) => {
      if (c.rank === "deprecated") return false;
      if (c.fromOrder !== undefined && c.fromOrder >= order) return false;
      if (c.toOrder !== undefined && c.toOrder < order) return false;
      if (c.fromOrder === undefined && c.from?.span && at !== undefined && c.from.span.from > at) return false;
      if (c.toOrder === undefined && c.to?.span && (at === undefined || c.to.span.to < at)) return false;
      return true;
    };
    const claims = (subject: string, prop?: string) =>
      (this.bySubject.get(subject) ?? []).filter((c) => (!prop || c.prop === prop) && valid(c));
    const ranked = (subject: string, prop: string) => claims(subject, prop).sort(this.byRank);
    return {
      order,
      now: at,
      claims,
      value: (subject, prop) => ranked(subject, prop)[0]?.value,
      values: (subject, prop) => {
        const out: Value[] = [];
        for (const c of ranked(subject, prop)) if (!out.some((v) => sameValue(v, c.value))) out.push(c.value);
        return out;
      },
      referrers: (prop, target) => [
        ...new Set((this.byProp.get(prop) ?? []).filter((c) => isRef(c.value) && c.value.ref === target && valid(c)).map((c) => c.subject)),
      ],
      entity: (id) => this.entities.get(id),
      entities: (type) => [...this.entities.values()].filter((e) => !type || this.registry.isA(e.type, type)),
    };
  }

  /** A copy of the world as it stood at time `t`: later events are dropped and the claims they ended are reopened. */
  snapshotAt(t: number): World {
    const cut = this.orderAt(t);
    const w = new World(this.dir);
    w.config = this.config;
    w.registry = this.registry;
    w.calendars = this.calendars;
    w.usual = this.usualCalendar() ?? "";
    w.sources = new Map(this.sources);
    w.entities = new Map([...this.entities].map(([id, e]) => [id, { ...e, names: [...e.names] }]));
    w.alias = new Map([...this.alias].map(([k, v]) => [k, new Set(v)]));
    w.local = this.local;
    w.drafts = this.drafts;
    w.events = this.events.slice(0, cut);
    for (const e of w.events) w.eventIndex.set(e.id, e);
    for (const c of this.claims) {
      if (c.fromOrder !== undefined && c.fromOrder >= cut) continue;
      if (c.fromOrder === undefined && c.from?.span && c.from.span.from > t) continue;
      const copy = { ...c };
      if (copy.toOrder !== undefined && copy.toOrder >= cut) {
        delete copy.toOrder;
        delete copy.to;
        delete copy.endedBy;
      }
      w.addClaim(copy);
    }
    return w;
  }

  /** Raw text of a source, or null when it has none on disk. */
  sourceText(sourceId: string): string | null {
    if (this.textCache.has(sourceId)) return this.textCache.get(sourceId)!;
    const src = this.sources.get(sourceId);
    let text: string | null = null;
    if (src?.text) {
      const path = join(this.dir, src.text);
      if (existsSync(path)) text = readFileSync(path, "utf8");
    }
    this.textCache.set(sourceId, text);
    return text;
  }

  eventsOf(entityId: string): WorldEvent[] {
    return this.events.filter((e) => e.place === entityId || e.about === entityId || e.participants.some((p) => p.id === entityId));
  }
}
