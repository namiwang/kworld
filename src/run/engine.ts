// The run time. It copies the world at a start time, then moves time forward step
// by step: pack processes run, each actor proposes an action, and every outcome goes
// through the same check-then-commit path as any other change. With the same seed a
// run gives the same log.

import { applyChangeset } from "../core/check.ts";
import type { Outcome, Proposal, StateView } from "../core/pack.ts";
import { makeRng, type Rng } from "../core/time.ts";
import { KworldError, type Changeset, type Diagnostic, type Source, type Value } from "../core/types.ts";
import type { World } from "../core/world.ts";

export interface RunOptions {
  steps?: number;
  seed?: number;
  /** Date text read by the world's calendars. Defaults to `run.start` in world.yaml. */
  start?: string;
  policy?: string;
  /** Replaces the scripted policy's decision, e.g. with a model-backed agent. */
  decide?: (ctx: { world: World; state: StateView; actor: string; rng: Rng; now: number }) => Promise<Proposal | null> | Proposal | null;
}

export interface LogEntry {
  n: number;
  step: number;
  now: number;
  date: string;
  kind: "start" | "event" | "rejected" | "stop";
  actor?: string;
  actorName?: string;
  action?: string;
  params?: Record<string, Value>;
  reason?: string;
  title?: string;
  eventId?: string;
  effects?: string[];
  diagnostics?: Diagnostic[];
  message?: string;
}

export interface RunHandle {
  id: string;
  /** The world the run mutates. The loaded world is left untouched. */
  world: World;
  entries(): AsyncGenerator<LogEntry>;
}

export function startRun(base: World, opts: RunOptions = {}): RunHandle {
  const cfg = base.config.run ?? {};
  const seed = opts.seed ?? 1;
  const stepSize = cfg.step ?? 1;
  const steps = Math.min(opts.steps ?? 12, cfg.budget?.maxSteps ?? Number.POSITIVE_INFINITY);
  const startText = opts.start ?? cfg.start;

  let now: number;
  if (startText) {
    const t = base.parseTime(startText);
    if (!t?.span) throw new KworldError("run.bad_start", `no calendar of this world can read the start date "${startText}"`);
    now = t.span.from;
  } else {
    now = base.events.length ? base.events[base.events.length - 1].key : 0;
  }
  const world = base.snapshotAt(now);

  const policyId = opts.policy ?? cfg.policy;
  const policy = policyId ? world.registry.policies.get(policyId) : [...world.registry.policies.values()][0];
  if (!policy) {
    throw new KworldError("run.no_policy", "no agent policy is available", "Add a policy to a pack and name it under `run.policy` in world.yaml.");
  }
  const provider = cfg.agents?.provider ?? "scripted";
  if (provider !== "scripted" && !opts.decide) {
    throw new KworldError("llm.not_configured", `agent provider "${provider}" needs a language model, and this version ships none`, "Set `run.agents.provider: scripted`.");
  }

  const id = `run-s${seed}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
  const source: Source = { id: `run/${id}`, kind: "run", title: `Run ${id}`, wasGeneratedBy: `kworld run, policy ${policy.id}, seed ${seed}`, generatedAt: new Date().toISOString() };
  const rng = makeRng(seed);
  const name = (eid: string) => world.entities.get(eid)?.names[0] ?? eid;
  const date = () => world.formatTime({ from: now, to: now });
  let n = 0;
  let eventCount = 0;

  const commit = (outcome: Outcome, reason?: string) => {
    const cs: Changeset = {
      source,
      status: "generated",
      entities: [],
      claims: [],
      events: [{ id: `e${++eventCount}`, type: outcome.type, title: outcome.title, summary: outcome.summary ?? reason, participants: outcome.participants, place: outcome.place, effects: outcome.effects, span: { from: now, to: now } }],
    };
    return applyChangeset(world, cs, now);
  };

  async function* entries(): AsyncGenerator<LogEntry> {
    const entry = (step: number, e: Omit<LogEntry, "n" | "step" | "now" | "date">): LogEntry => ({ n: ++n, step, now, date: date(), ...e });
    yield entry(0, { kind: "start", message: `seed ${seed}, policy ${policy!.id}, ${steps} steps of ${stepSize}, starting at ${date()}` });
    const lastRun = new Map<string, number>();
    let committed = 0;
    let rejected = 0;

    for (let step = 1; step <= steps; step++) {
      now += stepSize;

      for (const proc of world.registry.processes.values()) {
        if (world.config.rules?.[proc.id] === false) continue;
        if (now - (lastRun.get(proc.id) ?? now - stepSize * step) < proc.every) continue;
        lastRun.set(proc.id, now);
        for (const outcome of proc.run({ world, state: world.state(Number.POSITIVE_INFINITY, now), rng, now })) {
          const r = commit(outcome);
          if (r.ok) committed++;
          else rejected++;
          yield entry(step, r.ok ? { kind: "event", action: proc.id, title: outcome.title, eventId: r.events[0]?.id } : { kind: "rejected", action: proc.id, title: outcome.title, diagnostics: r.diagnostics });
        }
      }

      for (const actor of policy!.actors({ world, state: world.state(Number.POSITIVE_INFINITY, now) })) {
        const state = world.state(Number.POSITIVE_INFINITY, now);
        const ctx = { world, state, actor, rng, now };
        const proposal = opts.decide ? await opts.decide(ctx) : policy!.decide(ctx);
        if (!proposal) continue;
        const base = { actor, actorName: name(actor), action: proposal.action, params: proposal.params, reason: proposal.reason };
        const action = world.registry.actions.get(proposal.action);
        if (!action) {
          rejected++;
          yield entry(step, { kind: "rejected", ...base, diagnostics: [{ code: "action.unknown", severity: "error", message: `no action "${proposal.action}"`, fix: "`kworld rules` lists the actions." }] });
          continue;
        }
        const params = proposal.params ?? {};
        const refused = action.pre?.({ world, state, actor, params, now });
        if (refused) {
          rejected++;
          yield entry(step, { kind: "rejected", ...base, diagnostics: [{ code: `action.${action.id}.pre`, severity: "error", message: refused.message, fix: refused.fix }] });
          continue;
        }
        const resolve = world.registry.resolvers.get(action.id)?.resolve ?? action.resolve;
        if (!resolve) {
          rejected++;
          yield entry(step, { kind: "rejected", ...base, diagnostics: [{ code: "action.no_resolver", severity: "error", message: `action "${action.id}" has no resolver` }] });
          continue;
        }
        const result = resolve({ world, state, actor, params, rng, now });
        for (const outcome of Array.isArray(result) ? result : [result]) {
          const r = commit(outcome, proposal.reason);
          if (r.ok) {
            committed++;
            const ev = r.events[0];
            yield entry(step, { kind: "event", ...base, title: outcome.title, eventId: ev?.id, effects: ev?.effects.map((fx) => `${name(fx.subject)}.${fx.prop} = ${fx.value === undefined ? "(ended)" : typeof fx.value === "object" ? name(fx.value.ref) : fx.value}`) });
          } else {
            rejected++;
            yield entry(step, { kind: "rejected", ...base, title: outcome.title, diagnostics: r.diagnostics });
          }
        }
      }
    }
    yield entry(steps, { kind: "stop", message: `${committed} events committed, ${rejected} proposals rejected, ended at ${date()}` });
  }

  return { id, world, entries };
}
