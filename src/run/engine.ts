// The run time. It copies the world at a start time, then moves time forward step
// by step: processes run, each actor proposes an action, and every outcome goes
// through the same check-then-commit path as any other change. Code settles what has
// code (a pack's actions, resolvers and processes); what a world learned from its
// sources has only words, and a model, the referee, settles it by them. With the same
// seed a run on code alone gives the same log.

import { applyChangeset } from "../core/check.ts";
import { entityCard } from "../core/context.ts";
import type { Outcome, Proposal, StateView } from "../core/pack.ts";
import { modelFor, spendText, withBudget, type LlmClient, type Spend } from "../llm/index.ts";
import { cast, modelDecide, modelRule, type Matter, type Ruling } from "./agent.ts";
import { makeRng, type Rng } from "../core/rng.ts";
import { KworldError, type Changeset, type Diagnostic, type Source, type Value } from "../core/types.ts";
import type { World } from "../core/world.ts";

export interface RunOptions {
  steps?: number;
  seed?: number;
  /** Date text read by the world's calendars. Defaults to `run.start` in world.yaml. */
  start?: string;
  policy?: string;
  /** "scripted" (pack code decides) or "model" (a language model decides). Defaults to `run.agents.provider`. */
  agents?: string;
  /** The model client for model-backed agents. */
  llm?: LlmClient;
  /** Start paused: nothing happens until `control.step()` or `control.resume()`. */
  paused?: boolean;
  /** Called after each step, with the state the world is then in. */
  onStep?: (step: number, state: StateView, now: number) => void;
}

/** One call to the random source while an action was resolved. */
export interface Roll {
  fn: string;
  args: string;
  result: unknown;
}

/** One exchange with a model: what it was sent and what it answered. */
export interface Exchange {
  ref: string;
  answeredBy: string;
  prompt: string;
  reply: string;
  input: number;
  output: number;
  cached?: number;
  reasoning?: number;
  ms: number;
  problem?: string;
}

/** Everything behind one actor's turn: what it saw, what it weighed, what it chose and what came of it. */
export interface Decision {
  by: "scripted" | "model";
  policy: string;
  /** The actor's own facts at that moment, as "property: value" lines. */
  saw: string[];
  /** What a scripted policy weighed, in its own words. */
  notes: string[];
  proposal: Proposal | null;
  /** The exchange with the model, for model-backed agents. */
  model?: Exchange;
  /** The exchange with the referee model, when it settled the outcome. */
  ruling?: Exchange;
  /** The action's precondition: passed, or why it refused. */
  pre?: { ok: boolean; message?: string };
  resolver?: string;
  rolls: Roll[];
  outcomes: { title: string; ok: boolean; effects: string[]; diagnostics: Diagnostic[] }[];
}

export interface LogEntry {
  n: number;
  step: number;
  now: number;
  date: string;
  kind: "start" | "event" | "rejected" | "decision" | "stop";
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
  /** For `decision` entries. */
  decision?: Decision;
  /** For what a process brought about when the referee model settled it. */
  ruling?: Exchange;
}

export interface RunControl {
  pause(): void;
  resume(): void;
  /** Run one more step, then pause again. */
  step(): void;
  stop(): void;
  readonly state: "running" | "paused" | "done";
}

export interface RunHandle {
  id: string;
  /** The world the run mutates. The loaded world is left untouched. */
  world: World;
  entries(): AsyncGenerator<LogEntry>;
  control: RunControl;
  /** Model calls and the tokens they used so far. */
  spend: Spend;
  /** The state as it was after a step that has already run (0 = the start). */
  stateAfter(step: number): StateView | undefined;
  agents: "scripted" | "model";
}

/** Wraps the random source so every draw made through it is written down. The draws themselves are unchanged. */
function recording(rng: Rng, rolls: Roll[]): Rng {
  const show = (v: unknown) => (Array.isArray(v) ? `${v.length} options` : String(v));
  const wrap = <F extends (...args: any[]) => any>(fn: string, f: F) =>
    ((...args: any[]) => {
      const result = f(...args);
      rolls.push({ fn, args: args.map(show).join(", "), result });
      return result;
    }) as F;
  return { next: wrap("next", rng.next), between: wrap("between", rng.between), int: wrap("int", rng.int), pick: wrap("pick", rng.pick), chance: wrap("chance", rng.chance) };
}

export function startRun(base: World, opts: RunOptions = {}): RunHandle {
  const cfg = base.config.run ?? {};
  const seed = opts.seed ?? 1;
  // Without a setting, a step is as long as the world's sources usually let pass between two events.
  const told = base.events;
  const stepSize = cfg.step ?? Math.max(1, Math.round(told.length > 1 ? (told[told.length - 1]!.key - told[0]!.key) / (told.length - 1) : 1));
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
  const script = policyId ? world.registry.policies.get(policyId) : [...world.registry.policies.values()][0];
  if (policyId && !script) throw new KworldError("run.no_policy", `no agent policy "${policyId}"`, "`kworld rules` lists the policies.");
  const asked = opts.agents ?? cfg.agents?.provider ?? (script ? "scripted" : "model");
  if (asked !== "scripted" && asked !== "model") {
    throw new KworldError("run.bad_agents", `unknown agent provider "${asked}"`, "Use scripted or model.");
  }
  const provider: "scripted" | "model" = asked;
  if (provider === "scripted" && !script) {
    throw new KworldError("run.no_policy", "this world has no scripted policy: its characters are decided by a model", "Run with --agents model.");
  }
  // Who acts: the ones a scripted policy names, or else the world's main characters at that moment.
  const policy = { id: script?.id ?? "main characters", actors: (state: StateView) => script?.actors({ world, state }) ?? cast(world, state, cfg.actors ?? 5, "Person") };
  if (provider === "model" && !opts.llm) {
    throw new KworldError("llm.not_configured", "model-backed agents need a model client", "Pass `llm`, or set `run.agents.provider: scripted`.");
  }
  const llm = withBudget(opts.llm ?? { complete: () => Promise.reject(new KworldError("llm.not_configured", "no model client")) }, cfg.budget?.maxModelCalls ?? 200);

  const id = `run-s${seed}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
  const source: Source = { id: `run/${id}`, kind: "run", title: `Run ${id}`, wasGeneratedBy: `kworld run, ${policy.id}, seed ${seed}`, generatedAt: new Date().toISOString() };
  const rng = makeRng(seed);
  const name = (eid: string) => world.entities.get(eid)?.names[0] ?? eid;
  const date = () => world.formatTime({ from: now, to: now });
  let n = 0;
  let eventCount = 0;

  // Pause, single step and stop. The run checks these between steps.
  let paused = opts.paused ?? false;
  let credit = 0;
  let stopped = false;
  let done = false;
  let wake: (() => void) | null = null;
  const nudge = () => (wake?.(), (wake = null));
  const control: RunControl = {
    pause: () => (paused = true),
    resume: () => ((paused = false), nudge()),
    step: () => ((paused = true), credit++, nudge()),
    stop: () => ((stopped = true), nudge()),
    get state() {
      return done ? "done" : paused && credit === 0 ? "paused" : "running";
    },
  };
  const gate = async () => {
    while (paused && credit === 0 && !stopped) await new Promise<void>((r) => (wake = r));
    if (paused && credit > 0) credit--;
  };
  // Where the event list and the clock stood after each step, so any past step's state can be read back.
  const marks: { order: number; now: number }[] = [];
  const mark = () => marks.push({ order: world.events.length, now });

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
    yield entry(0, { kind: "start", message: `seed ${seed}, ${script ? "policy " : ""}${policy.id}, ${steps} steps of ${stepSize}, starting at ${date()}` });
    const exchange = (r: { prompt: string; reply: Ruling["reply"]; problem?: string }, role: "agent" | "judge"): Exchange => ({ ref: modelFor(world, role), answeredBy: r.reply.model, prompt: r.prompt, reply: r.reply.text, input: r.reply.usage.input, output: r.reply.usage.output, cached: r.reply.usage.cached, reasoning: r.reply.usage.reasoning, ms: r.reply.ms, problem: r.problem });
    /** Has the referee settle something that has no code. Null when no model can be reached: the run ends, and `ended` says why. */
    const rule = async (matter: Matter): Promise<Ruling | null> => {
      try {
        return await modelRule(llm, world, world.state(Number.POSITIVE_INFINITY, now), matter);
      } catch (e) {
        if (!(e instanceof KworldError)) throw e;
        ended = `stopped: ${e.message}${e.hint ? `. ${e.hint}` : ""}`;
        return null;
      }
    };
    const lastRun = new Map<string, number>();
    let committed = 0;
    let rejected = 0;
    let ended = "";

    mark();
    opts.onStep?.(0, world.state(Number.POSITIVE_INFINITY, now), now);
    let lastStep = 0;

    steps: for (let step = 1; step <= steps; step++) {
      await gate();
      if (stopped) {
        ended = "stopped by request";
        break;
      }
      lastStep = step;
      now += stepSize;

      for (const proc of world.registry.processes.values()) {
        if (world.config.rules?.[proc.id] === false) continue;
        if (now - (lastRun.get(proc.id) ?? now - stepSize * step) < proc.every) continue;
        // A process in words is the referee's to settle; a run on scripts alone leaves it out.
        if (!proc.run && provider !== "model") continue;
        lastRun.set(proc.id, now);
        let ruling: Exchange | undefined;
        let outcomes: Outcome[];
        if (proc.run) outcomes = proc.run({ world, state: world.state(Number.POSITIVE_INFINITY, now), rng, now });
        else {
          const r = await rule({ id: proc.id, summary: proc.summary, how: proc.how, roll: rng.next(), now });
          if (!r) break steps;
          ruling = exchange(r, "judge");
          outcomes = r.outcomes;
        }
        for (const outcome of outcomes) {
          const r = commit(outcome);
          if (r.ok) committed++;
          else rejected++;
          yield entry(step, { ...(r.ok ? { kind: "event", action: proc.id, title: outcome.title, eventId: r.events[0]?.id } : { kind: "rejected", action: proc.id, title: outcome.title, diagnostics: r.diagnostics }), ...(ruling ? { ruling } : {}) });
        }
      }

      for (const actor of policy.actors(world.state(Number.POSITIVE_INFINITY, now))) {
        const state = world.state(Number.POSITIVE_INFINITY, now);
        const decision: Decision = {
          by: provider,
          policy: policy.id,
          saw: entityCard(world, actor, state).state.map((c) => `${c.prop}: ${c.text}`),
          notes: [],
          proposal: null,
          rolls: [],
          outcomes: [],
        };
        const who = { actor, actorName: name(actor) };
        const out: LogEntry[] = [];

        if (provider === "model") {
          try {
            const d = await modelDecide(llm, world, state, actor);
            decision.proposal = d.proposal;
            decision.model = exchange(d, "agent");
          } catch (e) {
            // No key, a rejected key or a used-up budget will not get better on the next actor: end the run and say why.
            if (!(e instanceof KworldError)) throw e;
            ended = `stopped: ${e.message}${e.hint ? `. ${e.hint}` : ""}`;
            break steps;
          }
        } else {
          decision.proposal = script!.decide({ world, state, actor, rng: recording(rng, decision.rolls), now, note: (text) => decision.notes.push(text) });
        }

        const proposal = decision.proposal;
        const base = { ...who, action: proposal?.action, params: proposal?.params, reason: proposal?.reason };
        const refuse = (d: Diagnostic) => {
          rejected++;
          decision.outcomes.push({ title: proposal?.action ?? "", ok: false, effects: [], diagnostics: [d] });
          out.push(entry(step, { kind: "rejected", ...base, diagnostics: [d] }));
        };
        const action = proposal ? world.registry.actions.get(proposal.action) : undefined;
        if (proposal && !action) {
          refuse({ code: "action.unknown", severity: "error", message: `no action "${proposal.action}"`, fix: "`kworld rules` lists the actions." });
        } else if (proposal && action) {
          const params = proposal.params ?? {};
          const refused = action.pre?.({ world, state, actor, params, now });
          decision.pre = refused ? { ok: false, message: refused.message } : { ok: true };
          const resolver = world.registry.resolvers.get(action.id);
          const resolve = resolver?.resolve ?? action.resolve;
          if (refused) refuse({ code: `action.${action.id}.pre`, severity: "error", message: refused.message, fix: refused.fix });
          else if (!resolve && provider !== "model") refuse({ code: "action.no_resolver", severity: "error", message: `action "${action.id}" has no code: a model settles it`, fix: "Run with --agents model." });
          else {
            let result: Outcome | Outcome[];
            if (resolve) {
              decision.resolver = resolver?.id ?? action.id;
              result = resolve({ world, state, actor, params, rng: recording(rng, decision.rolls), now });
            } else {
              // No code: the referee settles it by the action's own words, with one draw of luck.
              decision.resolver = "the referee model";
              const r = await rule({ id: action.id, summary: action.summary, how: action.how, actor, params, reason: proposal.reason, roll: recording(rng, decision.rolls).next(), now });
              if (!r) break steps;
              decision.ruling = exchange(r, "judge");
              if (r.refused) refuse({ code: `action.${action.id}.refused`, severity: "error", message: r.refused });
              result = r.outcomes;
            }
            for (const outcome of Array.isArray(result) ? result : [result]) {
              const r = commit(outcome, proposal.reason);
              const effects = r.ok ? (r.events[0]?.effects ?? []).map((fx) => `${name(fx.subject)}.${fx.prop} = ${fx.value === undefined ? "(ended)" : typeof fx.value === "object" ? name(fx.value.ref) : fx.value}`) : [];
              decision.outcomes.push({ title: outcome.title, ok: r.ok, effects, diagnostics: r.ok ? [] : r.diagnostics });
              if (r.ok) {
                committed++;
                out.push(entry(step, { kind: "event", ...base, title: outcome.title, eventId: r.events[0]?.id, effects }));
              } else {
                rejected++;
                out.push(entry(step, { kind: "rejected", ...base, title: outcome.title, diagnostics: r.diagnostics }));
              }
            }
          }
        }
        yield entry(step, { kind: "decision", ...base, decision });
        yield* out;
      }
      mark();
      opts.onStep?.(step, world.state(Number.POSITIVE_INFINITY, now), now);
    }
    done = true;
    const calls = llm.spend.calls ? `, ${llm.spend.calls} model calls (${spendText(llm.spend)})` : "";
    yield entry(lastStep, { kind: "stop", message: `${ended ? `${ended}; ` : ""}${committed} events committed, ${rejected} proposals rejected${calls}, ended at ${date()}` });
  }

  const stateAfter = (step: number) => (marks[step] ? world.state(marks[step].order, marks[step].now) : undefined);
  return { id, world, entries, control, spend: llm.spend, stateAfter, agents: provider };
}
