// The Fallout 4 pack: vocabulary for what the wiki's infoboxes hold, skirmish
// rules that read a leader's level from the wiki data, a radiation-storm process
// and scripted faction leaders.

import {
  definePack,
  definePolicy,
  defineProcess,
  defineResolver,
  type Outcome,
  type Proposal,
  type StateView,
} from "../../../src/core/pack.ts";
import type { EffectDraft } from "../../../src/core/types.ts";
import { isAlive, nameOf, numberOf, placesHeldBy, reachable, refOf, sideOf } from "../../../src/packs/common/index.ts";

const STRENGTH_CAP = 40;

const hostile = (state: StateView, a: string, b: string) =>
  state.values(a, "hostileTo").some((v) => refOf(v) === b) || state.values(b, "hostileTo").some((v) => refOf(v) === a);

/** The living leader of a side, if the side is an organisation with one. */
const leaderOf = (state: StateView, side: string) => {
  const leader = refOf(state.value(side, "leader"));
  return leader && isAlive(state, leader) ? leader : undefined;
};

/** A leader's level, as the wiki's infobox gives it ("50", "10x" and the like). Kept in the entity's payload. */
function leaderLevel(state: StateView, side: string): number {
  const leader = state.entity(side)?.type === "Person" ? side : leaderOf(state, side);
  const raw = leader ? state.entity(leader)?.payload.falloutwiki?.level : undefined;
  const n = Number.parseInt(String(raw ?? "").match(/\d+/)?.[0] ?? "", 10);
  return Number.isFinite(n) ? Math.min(n, 100) : 10;
}

const skirmish = defineResolver({
  id: "fallout.skirmish",
  action: "attack",
  resolve({ state, actor, params, rng }): Outcome {
    const place = refOf(params.place)!;
    const side = sideOf(state, actor);
    const defender = refOf(state.value(place, "holder"))!;
    const a = numberOf(state.value(side, "strength"), 1);
    const d = numberOf(state.value(defender, "strength"), 1);
    // A leader's level adds up to 50%. Defenders get 20% for holding the ground.
    const edge = (who: string) => 1 + leaderLevel(state, who) / 200;
    const wins = a * edge(side) * rng.between(0.6, 1.4) > d * edge(defender) * 1.2 * rng.between(0.6, 1.4);
    const aLeft = Math.max(1, Math.round(a * (wins ? rng.between(0.8, 0.95) : rng.between(0.6, 0.8))));
    const dLeft = Math.max(1, Math.round(d * (wins ? rng.between(0.5, 0.75) : rng.between(0.85, 0.95))));
    const effects: EffectDraft[] = [
      { subject: side, prop: "strength", value: aLeft },
      { subject: defender, prop: "strength", value: dLeft },
    ];
    if (wins) effects.push({ subject: place, prop: "holder", ref: side });
    return {
      type: "attack",
      title: wins
        ? `${nameOf(state, side)} drives ${nameOf(state, defender)} out of ${nameOf(state, place)}`
        : `${nameOf(state, defender)} holds ${nameOf(state, place)} against ${nameOf(state, side)}`,
      summary: `${nameOf(state, side)} strength ${a} to ${aLeft}; ${nameOf(state, defender)} strength ${d} to ${dLeft}`,
      participants: [{ who: actor, role: "attacker" }, { who: defender, role: "defender" }],
      place,
      effects,
    };
  },
});

const muster = defineResolver({
  id: "fallout.muster",
  action: "recruit",
  resolve({ state, actor, rng }): Outcome {
    const side = sideOf(state, actor);
    const before = numberOf(state.value(side, "strength"));
    const gain = Math.max(0, Math.min(STRENGTH_CAP - before, placesHeldBy(state, side).length + rng.int(0, 2)));
    return {
      type: "recruit",
      title: `${nameOf(state, side)} takes in recruits (+${gain})`,
      participants: [actor],
      effects: [{ subject: side, prop: "strength", value: before + gain }],
    };
  },
});

const radstorm = defineProcess({
  id: "fallout.radstorm",
  summary: "Now and then a radiation storm hits a place and weakens whoever holds it.",
  every: 14,
  run({ state, rng }) {
    if (!rng.chance(0.5)) return [];
    const place = rng.pick(state.entities("Place").filter((p) => refOf(state.value(p.id, "holder"))));
    if (!place) return [];
    const holder = refOf(state.value(place.id, "holder"))!;
    const before = numberOf(state.value(holder, "strength"));
    return [
      {
        type: "process",
        title: `A radiation storm rolls over ${place.names[0]}`,
        place: place.id,
        effects: before > 3 ? [{ subject: holder, prop: "strength", value: before - 1 }] : [],
      },
    ];
  },
});

const faction = definePolicy({
  id: "fallout.faction",
  summary: "Faction leaders settle empty places, attack hostile neighbours they outmatch, or take in recruits. Independent towns only defend.",
  actors: ({ state }) => {
    const out = new Set<string>();
    for (const org of state.entities("Organization")) {
      const leader = leaderOf(state, org.id);
      if (leader && numberOf(state.value(org.id, "strength")) > 0) out.add(leader);
    }
    return [...out];
  },
  decide({ state, actor, rng, note }): Proposal | null {
    const side = sideOf(state, actor);
    const mine = numberOf(state.value(side, "strength"));
    const reach = reachable(state, actor);
    const empty = reach.filter((p) => !refOf(state.value(p, "holder")));
    const targets = reach
      .map((place) => ({ place, holder: refOf(state.value(place, "holder")) }))
      .filter((t): t is { place: string; holder: string } => !!t.holder && t.holder !== side && hostile(state, side, t.holder))
      .map((t) => ({ ...t, theirs: numberOf(state.value(t.holder, "strength"), 1) }))
      .filter((t) => mine > t.theirs * 1.15)
      .sort((x, y) => x.theirs - y.theirs);

    // What the leader weighed, for the run's decision log. These lines change nothing about the choice.
    const names = (ids: string[]) => ids.map((id) => nameOf(state, id)).join(", ") || "none";
    note(`Acts for ${nameOf(state, side)}: strength ${mine} of at most ${STRENGTH_CAP}, holds ${names(placesHeldBy(state, side))}`);
    note(`In reach: ${names(reach)}; held by nobody: ${names(empty)}`);
    note(targets.length ? `Enemies it outmatches: ${targets.map((t) => `${nameOf(state, t.holder)} at ${nameOf(state, t.place)} (strength ${t.theirs})`).join(", ")}` : "No enemy in reach that it outmatches (needs 1.15 times their strength)");

    if (targets.length && rng.chance(0.35)) {
      return { action: "attack", params: { place: { ref: targets[0].place } }, reason: `${nameOf(state, targets[0].holder)} is an enemy and looks weak` };
    }
    if (empty.length && mine >= 4 && rng.chance(0.3)) {
      return { action: "claim", params: { place: { ref: rng.pick(empty)! } }, reason: "nobody holds it" };
    }
    if (placesHeldBy(state, side).length && mine < STRENGTH_CAP && rng.chance(0.35)) return { action: "recruit", reason: "building up" };
    return null;
  },
});

export default definePack({
  id: "fallout",
  summary: "Vocabulary for Fallout wiki data, skirmish rules, radiation storms and scripted faction leaders.",
  calendars: [{ id: "ce", kind: "gregorian" }],
  schema: {
    eventTypes: {
      historical: { summary: "An event that has its own wiki page." },
      founding: {},
      dissolution: {},
    },
    props: {
      race: { on: ["Person", "Creature"], value: "string" },
      foundAt: { on: "*", value: "ref:Place", many: true, summary: "Where the wiki says it can be found." },
      relative: { on: ["Person"], value: "ref:Person", many: true },
      // Wiki affiliations also name people and loose groups, so any entity is allowed.
      memberOf: { on: ["Person", "Creature"], value: "ref", many: true },
      leader: { on: ["Organization", "Place"], value: "ref" },
      owner: { on: ["Thing", "Place"], value: "ref", many: true },
      founder: { on: ["Organization", "Place"], value: "ref", many: true },
      presentIn: { on: ["Organization"], value: "ref:Place", many: true },
      faction: { on: ["Place"], value: "ref", many: true, summary: "Factions found at the place." },
      resident: { on: ["Place"], value: "ref", many: true },
      participant: { on: ["Event"], value: "ref", many: true },
      result: { on: ["Event"], value: "string", many: true },
    },
  },
  resolvers: [skirmish, muster],
  processes: [radstorm],
  policies: [faction],
});
