// The rules of a world, in layers. kworld starts every world with one layer (packs/common): a few
// general words, the kinds of calendar and a few common-sense checks. Everything else a world is held
// to, it learns from its sources: the `rules:` section of each claims file (see Rules, World.learn).

import type { CalendarDef, CalendarKind } from "./time.ts";
import type { Claim, EffectDraft, Entity, Severity, Value, WorldEvent } from "./types.ts";
import type { World } from "./world.ts";

// ---- schema (declarative) ----

export type ValueKind = "string" | "number" | "boolean" | "ref" | `ref:${string}`;

export interface PropDef {
  /** Entity types the property applies to; "*" for any. */
  on: string[] | "*";
  value: ValueKind;
  /** True when an entity can have several values at the same time. */
  many?: boolean;
  summary?: string;
}

export interface TypeDef {
  summary?: string;
  /** The type this one is a kind of: what holds for that type holds for this one. */
  is?: string;
}

export interface Schema {
  types?: Record<string, TypeDef>;
  eventTypes?: Record<string, { summary?: string }>;
  props?: Record<string, PropDef>;
}

/** One statement, in words, of how a world works. The models that extract, judge and run are given these. */
export interface Way {
  id: string;
  text: string;
}

/** What an infobox field of a wiki means. */
export interface WikiField {
  /** Property the field becomes. */
  prop?: string;
  /** refs: one claim per link; text: one claim per line; names: each line is another name of the entity; skip: nothing about the world. */
  kind?: "text" | "refs" | "names" | "skip";
  many?: boolean;
  /** Make a timeline event of this type from the first date in the field. */
  event?: string;
  /** Title of that event; {name} is the page title. */
  title?: string;
  /** What that event changes on the page's entity. */
  effect?: { prop: string; value: string | number | boolean };
}

/** How the infoboxes of wiki pages are read: learned from the first page that shows each kind and field. */
export interface WikiRules {
  /** Infobox kind -> the type of entity such a page is about. With `event`, the page itself goes on the timeline, dated by the field `date`. */
  infoboxes?: Record<string, { type: string; event?: string; date?: string }>;
  /** `<infobox kind>.<field>` -> what the field means. */
  fields?: Record<string, WikiField>;
}

/**
 * What one source teaches about the world itself, as the `rules:` section of its claims file: words the world
 * lacked, calendars it could not read, how the world works, and what moves it when it runs. A world's learned
 * rules are these sections of all its sources taken together (World.learn).
 */
export interface Rules extends Schema {
  calendars?: CalendarDef[];
  ways?: Way[];
  /** What characters of this world can do, each with how its outcome is decided, in words. */
  actions?: ActionDef[];
  /** What happens by itself as time passes, each with what it brings about, in words. */
  processes?: ProcessDef[];
  wiki?: WikiRules;
}

/** Id of the layer that holds what the sources taught. */
export const LEARNED = "learned";

// ---- views handed to pack code ----

/** The world as it stood just before one point of the timeline. Read-only. */
export interface StateView {
  order: number;
  now?: number;
  /** Winning value of a single-valued property, or the first value of a many-valued one. */
  value(subject: string, prop: string): Value | undefined;
  values(subject: string, prop: string): Value[];
  claims(subject: string, prop?: string): Claim[];
  /** Entities whose `prop` currently points at `target`. */
  referrers(prop: string, target: string): string[];
  entity(id: string): Entity | undefined;
  entities(type?: string): Entity[];
}

// ---- constraints ----

export type Trigger = "world" | "event" | `event:${string}` | "claim" | `claim:${string}`;

export interface CheckContext {
  world: World;
  /** State just before the event being checked (or the latest state for claim and world triggers). */
  state: StateView;
  event?: WorldEvent;
  claim?: Claim;
  params: Record<string, unknown>;
}

export interface Finding {
  message: string;
  subject?: string;
  /** Ids of the claims or events the finding rests on. For a rule on the whole world, the last one is where the finding is reported: give last the statement that made the world break the rule. */
  evidence?: string[];
  fix?: string;
  severity?: Severity;
}

export interface ConstraintDef {
  id: string;
  summary: string;
  on: Trigger[];
  severity?: Severity;
  /** Default parameters; a world can override them in `rules`. */
  params?: Record<string, unknown>;
  check(ctx: CheckContext): Finding | Finding[] | null | undefined | void;
}

// ---- what moves a world when it runs ----

/** What came of an action or a process: one event, with the lasting changes it makes. */
export interface Outcome {
  type: string;
  title: string;
  summary?: string;
  participants?: (string | { who: string; role?: string })[];
  place?: string;
  effects?: EffectDraft[];
}

/** Something a character can do. A model, the referee, settles what comes of it by `how`. */
export interface ActionDef {
  id: string;
  summary: string;
  /** Parameter names and the kind of value each takes. */
  params?: Record<string, ValueKind>;
  /** How the outcome is decided, in words. */
  how: string;
}

/** Something that happens by itself as time passes. The referee settles what it brings about by `how`. */
export interface ProcessDef {
  id: string;
  summary: string;
  /** Happens once every this many axis units. */
  every: number;
  /** What it brings about, in words. */
  how: string;
}

/** What a character chose to do. */
export interface Proposal {
  action: string;
  params?: Record<string, Value>;
  /** Free text: why the actor does this. Stored with the event. */
  reason?: string;
}

/** One layer of rules: what kworld starts every world with, or what a world's sources taught. */
export interface Pack {
  id: string;
  summary?: string;
  schema?: Schema;
  calendarKinds?: Record<string, CalendarKind>;
  calendars?: CalendarDef[];
  constraints?: ConstraintDef[];
  actions?: ActionDef[];
  processes?: ProcessDef[];
  ways?: Way[];
  wiki?: WikiRules;
}

/** Everything a world is held to: the layers taken together. */
export class Registry {
  packs: Pack[] = [];
  types = new Map<string, TypeDef & { pack: string }>();
  eventTypes = new Map<string, { summary?: string; pack: string }>();
  props = new Map<string, PropDef & { pack: string }>();
  calendarKinds = new Map<string, CalendarKind>();
  calendars = new Map<string, CalendarDef>();
  constraints = new Map<string, ConstraintDef & { pack: string }>();
  actions = new Map<string, ActionDef & { pack: string }>();
  processes = new Map<string, ProcessDef & { pack: string }>();
  ways = new Map<string, Way & { pack: string }>();
  wiki: Required<WikiRules> = { infoboxes: {}, fields: {} };
  /** For what the sources taught: the sources that declare it, by "<kind>:<id>" (kind as in a `rules:` section). */
  taughtBy = new Map<string, string[]>();

  /** True when `type` is `wanted` or a kind of it. */
  isA(type: string, wanted: string): boolean {
    const seen = new Set<string>();
    for (let t: string | undefined = type; t && !seen.has(t); t = this.types.get(t)?.is) {
      if (t === wanted) return true;
      seen.add(t);
    }
    return false;
  }

  add(pack: Pack) {
    this.packs.push(pack);
    const tag = { pack: pack.id };
    for (const [k, v] of Object.entries(pack.schema?.types ?? {})) this.types.set(k, { ...v, ...tag });
    for (const [k, v] of Object.entries(pack.schema?.eventTypes ?? {})) this.eventTypes.set(k, { ...v, ...tag });
    for (const [k, v] of Object.entries(pack.schema?.props ?? {})) this.props.set(k, { ...v, ...tag });
    for (const [k, v] of Object.entries(pack.calendarKinds ?? {})) this.calendarKinds.set(k, v);
    for (const c of pack.calendars ?? []) this.calendars.set(c.id, c);
    for (const c of pack.constraints ?? []) this.constraints.set(c.id, { ...c, ...tag });
    for (const a of pack.actions ?? []) this.actions.set(a.id, { ...a, ...tag });
    for (const p of pack.processes ?? []) this.processes.set(p.id, { ...p, ...tag });
    for (const w of pack.ways ?? []) this.ways.set(w.id, { ...w, ...tag });
    Object.assign(this.wiki.infoboxes, pack.wiki?.infoboxes);
    Object.assign(this.wiki.fields, pack.wiki?.fields);
  }
}
