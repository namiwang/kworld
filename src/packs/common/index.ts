// kworld.common: the built-in pack. It holds the shared vocabulary, the calendar
// kinds, a few common-sense rules and four generic actions. A world can switch any
// rule off or change its parameters under `rules:` in world.yaml, and a later pack
// can replace any definition by reusing its id.

import { declared } from "../../calendars/declared.ts";
import { gregorian } from "../../calendars/gregorian.ts";
import { regnal } from "../../calendars/regnal.ts";
import {
  defineAction,
  defineConstraint,
  definePack,
  violation,
  type ActionContext,
  type Outcome,
  type StateView,
} from "../../core/pack.ts";
import { isRef, type Value } from "../../core/types.ts";

// ---- helpers shared with other packs ----

export const refOf = (v: Value | undefined): string | undefined => (isRef(v) ? v.ref : undefined);
export const numberOf = (v: Value | undefined, fallback = 0): number => (typeof v === "number" ? v : fallback);

/**
 * The side an actor acts for. In order: itself when it holds land of its own; the
 * organisation it leads when that organisation holds land; whoever it serves; any
 * organisation it leads; itself.
 */
export function sideOf(state: StateView, actor: string): string {
  if (state.referrers("holder", actor).length) return actor;
  const led = state.referrers("leader", actor).filter((id) => state.entity(id)?.type === "Organization");
  const landed = led.find((id) => state.referrers("holder", id).length);
  return landed ?? refOf(state.value(actor, "allegiance")) ?? led[0] ?? actor;
}

export const placesHeldBy = (state: StateView, side: string): string[] => state.referrers("holder", side);

/** Adjacency is stored one way and read both ways. */
export function neighbours(state: StateView, place: string): string[] {
  const out = new Set<string>();
  for (const v of state.values(place, "adjacentTo")) if (isRef(v)) out.add(v.ref);
  for (const id of state.referrers("adjacentTo", place)) out.add(id);
  return [...out];
}

export const isAlive = (state: StateView, id: string) => state.value(id, "alive") !== false;
export const nameOf = (state: StateView, id: string) => state.entity(id)?.names[0] ?? id;

/** Places a side can reach: neighbours of the places it holds and of the actor's own location. */
export function reachable(state: StateView, actor: string): string[] {
  const side = sideOf(state, actor);
  const bases = new Set(placesHeldBy(state, side));
  const here = refOf(state.value(actor, "location"));
  if (here) bases.add(here);
  const out = new Set<string>();
  for (const b of bases) for (const n of neighbours(state, b)) if (!bases.has(n) || n === here) out.add(n);
  return [...out];
}

// ---- constraints ----

const noActionAfterDeath = defineConstraint({
  id: "common.no_action_after_death",
  summary: "Nobody takes part in an event after their death.",
  on: ["event"],
  params: { passiveRoles: ["mentioned", "deceased", "mourned", "buried", "victim", "topic"] },
  check({ event, state, params }) {
    const passive = params.passiveRoles as string[];
    return event!.participants
      .filter((p) => !passive.includes(p.role ?? "") && state.value(p.id, "alive") === false)
      .map((p) => {
        const death = state.claims(p.id, "alive").find((c) => c.value === false);
        return violation(`${nameOf(state, p.id)} takes part in "${event!.title}" after their death`, {
          subject: p.id,
          evidence: death ? [death.id] : [],
          fix: `Check that the right person is named, give the participant one of the passive roles (${passive.join(", ")}), or switch this rule off for worlds where the dead can act.`,
        });
      });
  },
});

const childWithinParent = defineConstraint({
  id: "common.child_within_parent",
  summary: "A detailed event lies inside the time of the event it belongs to.",
  on: ["event"],
  check({ event, world }) {
    const parent = event!.parent ? world.event(event!.parent) : undefined;
    const a = event!.time.span;
    const b = parent?.time.span;
    if (!a || !b || event!.time.inferred || parent!.time.inferred) return null;
    if (a.from >= b.from && a.to <= b.to) return null;
    return violation(`"${event!.title}" (${world.formatTime(a)}) is outside its parent "${parent!.title}" (${world.formatTime(b)})`, {
      evidence: [parent!.id],
    });
  },
});

const containmentAcyclic = defineConstraint({
  id: "common.containment_acyclic",
  summary: "No place contains itself, directly or through other places.",
  on: ["world"],
  check({ state }) {
    const findings = [];
    for (const place of state.entities("Place")) {
      const seen = new Set<string>([place.id]);
      let cur = refOf(state.value(place.id, "containedIn"));
      while (cur) {
        if (seen.has(cur)) {
          findings.push(violation(`${place.names[0]} is contained in itself through ${nameOf(state, cur)}`, { subject: place.id }));
          break;
        }
        seen.add(cur);
        cur = refOf(state.value(cur, "containedIn"));
      }
    }
    return findings;
  },
});

const noSelfReference = defineConstraint({
  id: "common.no_self_reference",
  summary: "A relation does not point from an entity to itself.",
  on: ["claim"],
  severity: "warning",
  check({ claim }) {
    return isRef(claim!.value) && claim!.value.ref === claim!.subject
      ? violation(`${claim!.subject} has ${claim!.prop} pointing at itself`, { subject: claim!.subject, evidence: [claim!.id] })
      : null;
  },
});

// ---- generic actions ----

const move = defineAction({
  id: "move",
  summary: "Go to a neighbouring place.",
  params: { to: "ref:Place" },
  pre({ state, actor, params }) {
    const to = refOf(params.to);
    const here = refOf(state.value(actor, "location"));
    if (!to || !state.entity(to)) return violation("move needs a place to go to");
    if (!isAlive(state, actor)) return violation(`${nameOf(state, actor)} is dead`);
    if (here && !neighbours(state, here).includes(to)) {
      return violation(`${nameOf(state, to)} is not next to ${nameOf(state, here)}`, { fix: "Move one neighbouring place at a time." });
    }
    return null;
  },
  resolve({ state, actor, params }): Outcome {
    const to = refOf(params.to)!;
    return {
      type: "move",
      title: `${nameOf(state, actor)} travels to ${nameOf(state, to)}`,
      participants: [actor],
      place: to,
      effects: [{ subject: actor, prop: "location", ref: to }],
    };
  },
});

const claim = defineAction({
  id: "claim",
  summary: "Take control of a reachable place that nobody holds.",
  params: { place: "ref:Place" },
  pre({ state, actor, params }) {
    const place = refOf(params.place);
    if (!place || !state.entity(place)) return violation("claim needs a place");
    if (!isAlive(state, actor)) return violation(`${nameOf(state, actor)} is dead`);
    const holder = refOf(state.value(place, "holder"));
    if (holder) return violation(`${nameOf(state, place)} is already held by ${nameOf(state, holder)}`, { fix: "Use the attack action." });
    if (!reachable(state, actor).includes(place)) return violation(`${nameOf(state, place)} is out of reach`);
    return null;
  },
  resolve({ state, actor, params }): Outcome {
    const place = refOf(params.place)!;
    const side = sideOf(state, actor);
    return {
      type: "claim",
      title: `${nameOf(state, side)} takes control of ${nameOf(state, place)}`,
      participants: [actor],
      place,
      effects: [{ subject: place, prop: "holder", ref: side }],
    };
  },
});

const recruit = defineAction({
  id: "recruit",
  summary: "Raise strength. Needs at least one held place.",
  pre({ state, actor }) {
    if (!isAlive(state, actor)) return violation(`${nameOf(state, actor)} is dead`);
    if (!placesHeldBy(state, sideOf(state, actor)).length) return violation(`${nameOf(state, sideOf(state, actor))} holds no place to recruit from`);
    return null;
  },
  resolve({ state, actor, rng }): Outcome {
    const side = sideOf(state, actor);
    const before = numberOf(state.value(side, "strength"));
    const gain = Math.round(before * rng.between(0.05, 0.15)) + 1;
    return {
      type: "recruit",
      title: `${nameOf(state, side)} gathers strength (+${gain})`,
      participants: [actor],
      effects: [{ subject: side, prop: "strength", value: before + gain }],
    };
  },
});

/** Shared precondition and default outcome of an attack. Domain packs replace the outcome with a resolver. */
export function attackPre({ state, actor, params }: Pick<ActionContext, "state" | "actor" | "params">) {
  const place = refOf(params.place);
  if (!place || !state.entity(place)) return violation("attack needs a place");
  if (!isAlive(state, actor)) return violation(`${nameOf(state, actor)} is dead`);
  const side = sideOf(state, actor);
  const holder = refOf(state.value(place, "holder"));
  if (!holder) return violation(`${nameOf(state, place)} has no holder`, { fix: "Use the claim action." });
  if (holder === side) return violation(`${nameOf(state, side)} already holds ${nameOf(state, place)}`);
  if (!reachable(state, actor).includes(place)) return violation(`${nameOf(state, place)} is out of reach`);
  return null;
}

const attack = defineAction({
  id: "attack",
  summary: "Attack a reachable place held by another side.",
  params: { place: "ref:Place" },
  pre: attackPre,
  resolve({ state, actor, params, rng }): Outcome {
    const place = refOf(params.place)!;
    const side = sideOf(state, actor);
    const holder = refOf(state.value(place, "holder"))!;
    const a = numberOf(state.value(side, "strength"), 1);
    const d = numberOf(state.value(holder, "strength"), 1);
    const wins = a * rng.between(0.7, 1.3) > d * 1.2 * rng.between(0.7, 1.3);
    return {
      type: "attack",
      title: wins
        ? `${nameOf(state, side)} takes ${nameOf(state, place)} from ${nameOf(state, holder)}`
        : `${nameOf(state, holder)} holds ${nameOf(state, place)} against ${nameOf(state, side)}`,
      participants: [{ who: actor, role: "attacker" }, { who: holder, role: "defender" }],
      place,
      effects: [
        { subject: side, prop: "strength", value: Math.max(1, Math.round(a * (wins ? 0.85 : 0.6))) },
        { subject: holder, prop: "strength", value: Math.max(1, Math.round(d * (wins ? 0.6 : 0.9))) },
        ...(wins ? [{ subject: place, prop: "holder", ref: side }] : []),
      ],
    };
  },
});

export const common = definePack({
  id: "kworld.common",
  summary: "Shared vocabulary, calendar kinds, common-sense rules and generic actions.",
  calendarKinds: { gregorian, regnal, declared },
  schema: {
    types: {
      Person: { summary: "A person or person-like character." },
      Organization: { summary: "A faction, state, company, school or other group." },
      Place: { summary: "A location of any size." },
      Thing: { summary: "An object." },
      Creature: { summary: "A kind of animal or monster." },
      Event: { summary: "A named happening that sources refer to." },
      Concept: { summary: "An idea, technology, title or anything else that has a name." },
    },
    eventTypes: {
      event: { summary: "Anything that happened." },
      birth: {},
      death: {},
      battle: {},
      move: {},
      meeting: {},
      appointment: { summary: "Someone receives an office or title." },
      alliance: {},
      founding: {},
      claim: {},
      recruit: {},
      attack: {},
      process: { summary: "Produced by a pack process." },
    },
    props: {
      alive: { on: ["Person", "Creature"], value: "boolean", summary: "False from the moment of death." },
      gender: { on: ["Person"], value: "string" },
      location: { on: ["Person", "Thing", "Organization", "Creature"], value: "ref:Place", summary: "Where it is now." },
      allegiance: { on: ["Person"], value: "ref", summary: "Whom the person serves." },
      memberOf: { on: ["Person"], value: "ref:Organization", many: true },
      leader: { on: ["Organization", "Place"], value: "ref:Person" },
      holder: { on: ["Place"], value: "ref", summary: "Who controls the place." },
      containedIn: { on: ["Place"], value: "ref:Place" },
      adjacentTo: { on: ["Place"], value: "ref:Place", many: true, summary: "Neighbouring place. Qualifier `days` gives travel time." },
      headquarters: { on: ["Organization"], value: "ref:Place" },
      parent: { on: ["Person"], value: "ref:Person", many: true },
      spouse: { on: ["Person"], value: "ref:Person", many: true },
      sibling: { on: ["Person"], value: "ref:Person", many: true },
      hostileTo: { on: "*", value: "ref", many: true },
      alliedWith: { on: "*", value: "ref", many: true },
      office: { on: ["Person"], value: "string", summary: "Office or title currently held." },
      occupation: { on: ["Person"], value: "string", many: true },
      strength: { on: "*", value: "number", summary: "Rough power of a side, used by the generic attack action." },
      owner: { on: ["Thing"], value: "ref" },
      description: { on: "*", value: "string", many: true },
      sameAs: { on: "*", value: "string", many: true, summary: "Id of the same thing elsewhere, e.g. a Wikidata id." },
    },
  },
  constraints: [noActionAfterDeath, childWithinParent, containmentAcyclic, noSelfReference],
  actions: [move, claim, recruit, attack],
});
