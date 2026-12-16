// What the console draws while a world runs: a map of places and who holds each,
// and one number per side over time. It is built from three properties, which a
// world can rename under `run.view` in world.yaml:
//   map      links neighbouring places       (default adjacentTo)
//   owner    says who holds a place           (default holder)
//   measure  a number that sides have         (default strength)
// A world without these simply gets an empty map or an empty chart.

import type { StateView } from "../core/pack.ts";
import { isRef } from "../core/types.ts";
import type { World } from "../core/world.ts";

export interface RunMap {
  places: { id: string; name: string }[];
  /** Pairs of neighbouring places. */
  links: [string, string][];
  props: { map: string; owner: string; measure: string };
}

export interface Frame {
  step: number;
  date: string;
  /** Place id to the id of whoever holds it. Places held by nobody are left out. */
  owners: Record<string, string>;
  /** Entity id to its `measure`. */
  measures: Record<string, number>;
  /** Names of the entities this frame mentions. */
  names: Record<string, string>;
}

const viewProps = (world: World) => ({ map: "adjacentTo", owner: "holder", measure: "strength", ...world.config.run?.view });

/** The places and their links. Taken once, at the start: the map does not change during a run. */
export function runMap(world: World, state: StateView): RunMap {
  const props = viewProps(world);
  const places = new Map<string, string>();
  const links = new Map<string, [string, string]>();
  for (const e of state.entities()) {
    const near = state.values(e.id, props.map).filter(isRef).map((v) => v.ref).filter((id) => world.entities.has(id));
    if (!near.length && !state.claims(e.id, props.owner).length) continue;
    places.set(e.id, e.names[0] ?? e.id);
    for (const other of near) {
      places.set(other, world.entities.get(other)!.names[0] ?? other);
      const pair: [string, string] = e.id < other ? [e.id, other] : [other, e.id];
      links.set(pair.join("\u0000"), pair);
    }
  }
  return { places: [...places].map(([id, name]) => ({ id, name })), links: [...links.values()], props };
}

export function frameOf(world: World, map: RunMap, state: StateView, step: number, now: number): Frame {
  const names: Record<string, string> = {};
  const name = (id: string) => (names[id] = world.entities.get(id)?.names[0] ?? id);
  const owners: Record<string, string> = {};
  for (const place of map.places) {
    const owner = state.value(place.id, map.props.owner);
    if (owner !== undefined && isRef(owner)) {
      owners[place.id] = owner.ref;
      name(owner.ref);
    }
  }
  const measures: Record<string, number> = {};
  for (const e of state.entities()) {
    const v = state.value(e.id, map.props.measure);
    if (typeof v === "number") {
      measures[e.id] = v;
      name(e.id);
    }
  }
  return { step, date: world.formatTime({ from: now, to: now }), owners, measures, names };
}
