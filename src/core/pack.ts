// Packs. A pack adds schema, calendars, constraints, actions, resolvers,
// processes and agent policies. Packs load in order and a later pack replaces an
// earlier definition that has the same id.

import type { Rng } from "./rng.ts";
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

/**
 * What one source teaches about the world itself, as the `rules:` section of its claims file: words the world
 * lacked, calendars it could not read, how the world works, and what moves it when it runs. A world's learned
 * rules are these sections of all its sources taken together (World.learn).
 */
export interface Rules extends Schema {
  calendars?: CalendarDef[];
  ways?: Way[];
  /** What characters of this world can do, each with how its outcome is decided, in words. */
  actions?: (Pick<ActionDef, "id" | "summary" | "params"> & { how: string })[];
  /** What happens by itself as time passes, each with what it brings about, in words. */
  processes?: (Pick<ProcessDef, "id" | "summary" | "every"> & { how: string })[];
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

// ---- actions, resolvers, processes, policies ----

export interface Outcome {
  type: string;
  title: string;
  summary?: string;
  participants?: (string | { who: string; role?: string })[];
  place?: string;
  effects?: EffectDraft[];
}

export interface ActionContext {
  world: World;
  state: StateView;
  actor: string;
  params: Record<string, Value>;
  rng: Rng;
  now: number;
}

export interface ActionDef {
  id: string;
  summary: string;
  /** Parameter names and the kind of value each takes. */
  params?: Record<string, ValueKind>;
  /** Preconditions. Return a finding to refuse the action. */
  pre?(ctx: Omit<ActionContext, "rng">): Finding | null | undefined | void;
  /** What happens. A resolver registered for this action replaces it. */
  resolve?(ctx: ActionContext): Outcome | Outcome[];
  /** How the outcome is decided, in words. An action without code is settled by a model that follows this. */
  how?: string;
}

export interface ResolverDef {
  id: string;
  /** Id of the action whose outcome this resolver computes. */
  action: string;
  resolve(ctx: ActionContext): Outcome | Outcome[];
}

export interface ProcessDef {
  id: string;
  summary: string;
  /** Run once every this many axis units. */
  every: number;
  run?(ctx: { world: World; state: StateView; rng: Rng; now: number }): Outcome[];
  /** What it brings about, in words. A process without code is settled by a model that follows this. */
  how?: string;
}

export interface Proposal {
  action: string;
  params?: Record<string, Value>;
  /** Free text: why the actor does this. Stored with the event. */
  reason?: string;
}

/** A scripted agent: code that decides what each actor does. Stands in for a model. */
export interface PolicyDef {
  id: string;
  summary: string;
  /** Who acts this step. */
  actors(ctx: { world: World; state: StateView }): string[];
  /** `note` records, for the run's decision log, what the policy weighed: call it with a short sentence. */
  decide(ctx: { world: World; state: StateView; actor: string; rng: Rng; now: number; note(text: string): void }): Proposal | null;
}

export interface Pack {
  id: string;
  summary?: string;
  schema?: Schema;
  calendarKinds?: Record<string, CalendarKind>;
  calendars?: CalendarDef[];
  constraints?: ConstraintDef[];
  actions?: ActionDef[];
  resolvers?: ResolverDef[];
  processes?: ProcessDef[];
  policies?: PolicyDef[];
  ways?: Way[];
}

export const definePack = (pack: Pack): Pack => pack;
export const defineConstraint = (c: ConstraintDef): ConstraintDef => c;
export const defineAction = (a: ActionDef): ActionDef => a;
export const defineResolver = (r: ResolverDef): ResolverDef => r;
export const defineProcess = (p: ProcessDef): ProcessDef => p;
export const definePolicy = (p: PolicyDef): PolicyDef => p;

export const violation = (message: string, extra: Omit<Finding, "message"> = {}): Finding => ({ message, ...extra });

/** Everything the loaded packs define, with later packs overriding earlier ones by id. */
export class Registry {
  packs: Pack[] = [];
  types = new Map<string, TypeDef & { pack: string }>();
  eventTypes = new Map<string, { summary?: string; pack: string }>();
  props = new Map<string, PropDef & { pack: string }>();
  calendarKinds = new Map<string, CalendarKind>();
  calendars = new Map<string, CalendarDef>();
  constraints = new Map<string, ConstraintDef & { pack: string }>();
  actions = new Map<string, ActionDef & { pack: string }>();
  /** Keyed by action id: the last resolver registered for an action wins. */
  resolvers = new Map<string, ResolverDef & { pack: string }>();
  processes = new Map<string, ProcessDef & { pack: string }>();
  policies = new Map<string, PolicyDef & { pack: string }>();
  ways = new Map<string, Way & { pack: string }>();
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
    for (const r of pack.resolvers ?? []) this.resolvers.set(r.action, { ...r, ...tag });
    for (const p of pack.processes ?? []) this.processes.set(p.id, { ...p, ...tag });
    for (const p of pack.policies ?? []) this.policies.set(p.id, { ...p, ...tag });
    for (const w of pack.ways ?? []) this.ways.set(w.id, { ...w, ...tag });
  }
}
