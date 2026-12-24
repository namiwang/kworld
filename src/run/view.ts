// What the console shows of a run besides its log: after every step, the state of everyone and
// everything the run has touched so far, with what that step changed marked. It assumes nothing
// about what kind of world it is.

import { entityCard } from "../core/context.ts";
import type { StateView } from "../core/pack.ts";
import type { World } from "../core/world.ts";

export interface Frame {
  step: number;
  date: string;
  /** Those who acted in this step, then whoever else the run's events have involved so far. */
  cast: { id: string; name: string; type: string; acts: boolean; state: { prop: string; text: string; changed: boolean }[] }[];
}

export function frameOf(world: World, state: StateView, step: number, now: number, actors: string[], before?: Frame): Frame {
  const ids = new Set(actors);
  for (const e of world.events) {
    if (e.status !== "generated") continue;
    for (const p of e.participants) ids.add(p.id);
    for (const fx of e.effects) ids.add(fx.subject);
  }
  const was = new Map((before?.cast ?? []).map((c) => [c.id, new Set(c.state.map((s) => `${s.prop}\u0000${s.text}`))]));
  return {
    step,
    date: world.formatTime({ from: now, to: now }),
    cast: [...ids]
      .filter((id) => world.entities.has(id))
      .map((id) => {
        const e = world.entities.get(id)!;
        const seen = was.get(id);
        return { id, name: e.names[0] ?? id, type: e.type, acts: actors.includes(id), state: entityCard(world, id, state).state.map((c) => ({ prop: c.prop, text: c.text, changed: !!before && !seen?.has(`${c.prop}\u0000${c.text}`) })) };
      }),
  };
}
