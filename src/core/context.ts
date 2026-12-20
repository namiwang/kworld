// Text views of the world for agents and for the console: an entity card, and a
// compact briefing that fits a character budget.

import type { StateView } from "./pack.ts";
import { isRef, type Claim, type Entity, type Value, type WorldEvent } from "./types.ts";
import type { World } from "./world.ts";

export const showValue = (world: World, v: Value): string => (isRef(v) ? (world.entities.get(v.ref)?.names[0] ?? v.ref) : String(v));

export interface ClaimView {
  id: string;
  prop: string;
  value: Value;
  text: string;
  qualifiers?: Record<string, Value>;
  from?: string;
  to?: string;
  source: string;
  status: string;
  rank: string;
  quote?: string;
  startedBy?: string;
  endedBy?: string;
}

export function viewClaim(world: World, c: Claim): ClaimView {
  return {
    id: c.id,
    prop: c.prop,
    value: c.value,
    text: showValue(world, c.value),
    qualifiers: c.qualifiers,
    from: c.from?.text ?? (c.from?.span ? world.formatTime(c.from.span) : undefined),
    to: c.to?.text ?? (c.to?.span ? world.formatTime(c.to.span) : undefined),
    source: c.source,
    status: c.status,
    rank: c.rank,
    quote: c.quote?.exact,
    startedBy: c.startedBy,
    endedBy: c.endedBy,
  };
}

export interface EventView {
  id: string;
  order: number;
  type: string;
  title: string;
  summary?: string;
  date: string;
  dateText?: string;
  inferred?: boolean;
  participants: { id: string; name: string; role?: string }[];
  place?: { id: string; name: string };
  /** The entity the event is about, when it names one that is not a participant. */
  about?: { id: string; name: string };
  source: string;
  status: string;
  quote?: string;
  effects: string[];
  /** The same effects in parts, for a page that links the entities: what the event set, added or ended. */
  changes: { subject: string; name: string; prop: string; op: "set" | "add" | "end"; value?: unknown; text?: string }[];
}

export function viewEvent(world: World, e: WorldEvent): EventView {
  const name = (id: string) => world.entities.get(id)?.names[0] ?? id;
  return {
    id: e.id,
    order: e.order,
    type: e.type,
    title: e.title,
    summary: e.summary,
    date: world.formatTime(e.time.span),
    dateText: e.time.text,
    inferred: e.time.inferred,
    participants: e.participants.map((p) => ({ id: p.id, name: name(p.id), role: p.role })),
    place: e.place ? { id: e.place, name: name(e.place) } : undefined,
    about: e.about ? { id: e.about, name: name(e.about) } : undefined,
    source: e.source,
    status: e.status,
    quote: e.quote?.exact,
    effects: e.effects.map((fx) => `${name(fx.subject)}.${fx.prop} ${fx.op === "end" ? "ends" : `${fx.op === "add" ? "+=" : "="} ${fx.value === undefined ? "" : showValue(world, fx.value)}`}`),
    changes: e.effects.map((fx) => ({ subject: fx.subject, name: name(fx.subject), prop: fx.prop, op: fx.op, ...(fx.op === "end" || fx.value === undefined ? {} : { value: fx.value, text: showValue(world, fx.value) }) })),
  };
}

export interface EntityCard {
  entity: Entity;
  /** Claims that hold at the chosen point. */
  state: ClaimView[];
  /** Claims that held earlier and were ended. */
  past: ClaimView[];
  /** Other entities whose claims point here. */
  referrers: { id: string; name: string; prop: string }[];
  events: EventView[];
}

export function entityCard(world: World, id: string, state: StateView = world.state()): EntityCard {
  const entity = world.entities.get(id)!;
  const current = state.claims(id);
  const ids = new Set(current.map((c) => c.id));
  const past = world.claims.filter((c) => c.subject === id && !ids.has(c.id) && (c.fromOrder === undefined || c.fromOrder < state.order));
  const referrers: EntityCard["referrers"] = [];
  for (const c of world.claims) {
    if (isRef(c.value) && c.value.ref === id && c.subject !== id && state.claims(c.subject, c.prop).includes(c)) {
      referrers.push({ id: c.subject, name: world.entities.get(c.subject)?.names[0] ?? c.subject, prop: c.prop });
    }
  }
  const events = world.eventsOf(id).filter((e) => e.order < state.order);
  return {
    entity,
    state: current.map((c) => viewClaim(world, c)),
    past: past.map((c) => viewClaim(world, c)),
    referrers,
    events: events.map((e) => viewEvent(world, e)),
  };
}

/**
 * A briefing about one entity, cut to `budget` characters. Facts come first, then
 * the most recent events, so that the cut removes the oldest history.
 */
export function contextText(world: World, id: string, budget = 2000, state: StateView = world.state()): string {
  const card = entityCard(world, id, state);
  const e = card.entity;
  const head = [
    `# ${e.names[0]} (${e.id}), ${e.type}`,
    e.names.length > 1 ? `Also called: ${e.names.slice(1).join(", ")}` : "",
    e.summary ?? "",
    state.now !== undefined ? `As of: ${world.formatTime({ from: state.now, to: state.now })}` : "",
    "",
    "## State",
    ...card.state.map((c) => `- ${c.prop}: ${c.text}${c.from ? ` (since ${c.from})` : ""}`),
    ...(card.referrers.length ? ["", "## Pointed at by", ...card.referrers.map((r) => `- ${r.name}: ${r.prop}`)] : []),
    "",
    "## Events, newest first",
  ]
    .filter((line, i, all) => line !== "" || all[i - 1] !== "")
    .join("\n");
  let out = head;
  for (const ev of [...card.events].reverse()) {
    const line = `\n- ${ev.date}${ev.inferred ? " (about)" : ""}: ${ev.title}${ev.summary ? `. ${ev.summary}` : ""}`;
    if (out.length + line.length > budget) break;
    out += line;
  }
  return out.length > budget ? out.slice(0, budget) : out;
}
