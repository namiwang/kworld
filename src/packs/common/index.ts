// kworld.common: what every world starts with. A few general words, the kinds of calendar, a few
// common-sense checks, and one action for anything a character wants to do. Nothing here knows what kind
// of world it is in: the rest a world learns from its sources. A world can switch a check off or change
// its parameters under `rules:` in world.yaml.

import { declared } from "../../calendars/declared.ts";
import { gregorian } from "../../calendars/gregorian.ts";
import { regnal } from "../../calendars/regnal.ts";
import type { ConstraintDef, Finding, Pack, StateView } from "../../core/pack.ts";
import { isRef } from "../../core/types.ts";

const nameOf = (state: StateView, id: string) => state.entity(id)?.names[0] ?? id;
const violation = (message: string, extra: Omit<Finding, "message"> = {}): Finding => ({ message, ...extra });

const noActionAfterDeath: ConstraintDef = {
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
};

const containmentAcyclic: ConstraintDef = {
  id: "common.containment_acyclic",
  summary: "No place contains itself, directly or through other places.",
  on: ["world"],
  check({ state }) {
    const findings = [];
    const inside = (id: string) => {
      const v = state.value(id, "containedIn");
      return isRef(v) ? v.ref : undefined;
    };
    for (const place of state.entities("Place")) {
      const seen = new Set<string>([place.id]);
      for (let cur = inside(place.id); cur; cur = inside(cur)) {
        if (seen.has(cur)) {
          findings.push(violation(`${place.names[0]} is contained in itself through ${nameOf(state, cur)}`, { subject: place.id }));
          break;
        }
        seen.add(cur);
      }
    }
    return findings;
  },
};

const noSelfReference: ConstraintDef = {
  id: "common.no_self_reference",
  summary: "A relation does not point from an entity to itself.",
  on: ["claim"],
  severity: "warning",
  check({ claim }) {
    return isRef(claim!.value) && claim!.value.ref === claim!.subject
      ? violation(`${claim!.subject} has ${claim!.prop} pointing at itself`, { subject: claim!.subject, evidence: [claim!.id] })
      : null;
  },
};

export const common: Pack = {
  id: "kworld.common",
  summary: "What every world starts with: a few general words, the kinds of calendar and common-sense checks.",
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
      move: {},
      meeting: {},
      founding: {},
    },
    props: {
      alive: { on: ["Person", "Creature"], value: "boolean", summary: "False from the moment of death." },
      gender: { on: ["Person"], value: "string" },
      location: { on: ["Person", "Thing", "Organization", "Creature"], value: "ref:Place", summary: "Where it is now." },
      memberOf: { on: ["Person"], value: "ref:Organization", many: true, summary: "A group the subject belongs to." },
      leader: { on: ["Organization", "Place"], value: "ref:Person", summary: "Who leads it: the subject is the group or the place, the value its leader." },
      containedIn: { on: ["Place"], value: "ref:Place", summary: "The larger place the subject lies in." },
      parent: { on: ["Person"], value: "ref:Person", many: true, summary: "A parent of the subject." },
      spouse: { on: ["Person"], value: "ref:Person", many: true },
      sibling: { on: ["Person"], value: "ref:Person", many: true },
      occupation: { on: ["Person"], value: "string", many: true },
      owner: { on: ["Thing", "Creature", "Place"], value: "ref", summary: "Who owns it: the subject is what is owned, the value its owner." },
      description: { on: "*", value: "string", many: true },
      sameAs: { on: "*", value: "string", many: true, summary: "Id of the same thing elsewhere, e.g. a Wikidata id." },
    },
  },
  constraints: [noActionAfterDeath, containmentAcyclic, noSelfReference],
  // For anything a character wants to do. What a world's characters usually do, its sources teach it.
  actions: [
    {
      id: "act",
      summary: "Do something no other action covers, said in your own words.",
      params: { what: "string" },
      how: "From how this world works and the state it is in: whether it can be done at all, how well it goes, and what it changes.",
    },
  ],
};
