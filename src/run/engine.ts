// The run time. It copies the world at a start time, then moves time forward step by step: what
// happens by itself happens, each of the world's main characters chooses an action, and a referee
// settles what comes of it. Characters and referee are language models (agent.ts) that go by what the
// world learned from its sources. Every outcome goes through the same check-then-commit path as any
// other change. The seed fixes the rolls the referee is given; the models' own choices are not repeatable.

import { applyChangeset } from "../core/check.ts";
import { entityCard } from "../core/context.ts";
import type { Outcome, Proposal, StateView } from "../core/pack.ts";
import { connectionFor, spendText, withBudget, type LlmClient, type LlmReply, type Spend } from "../llm/index.ts";
import { cast, modelDecide, modelRule, type Matter, type Ruling } from "./agent.ts";
import { makeRng } from "../core/rng.ts";
import { KworldError, type Changeset, type Diagnostic, type Source, type Value } from "../core/types.ts";
import type { World } from "../core/world.ts";

export interface RunOptions {
  steps?: number;
  seed?: number;
  /** Date text read by the world's calendars. Defaults to `run.start` in world.yaml, then to the end of the timeline. */
  start?: string;
  /** Days a step takes. Defaults to `run.step` in world.yaml, then to the usual gap between the events the sources tell. */
  step?: number;
  /** The model client: characters and referee are models. */
  llm?: LlmClient;
  /** Start paused: nothing happens until `control.step()` or `control.resume()`. */
  paused?: boolean;
  /** Called after each step, with the state the world is then in and who acted. */
  onStep?: (step: number, state: StateView, now: number, actors: string[]) => void;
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

/** Everything behind one actor's turn: what it saw, what it chose and what came of it. */
export interface Decision {
  /** The actor's own facts at that moment, as "property: value" lines. */
  saw: string[];
  proposal: Proposal | null;
  /** The exchange with the model that decided for the character. */
  model: Exchange;
  /** The roll the referee was given, 0 to 1. */
  roll?: number;
  /** The exchange with the referee. */
  ruling?: Exchange;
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
  /** For what a process brought about: the exchange with the referee. */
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
}

export function startRun(base: World, opts: RunOptions = {}): RunHandle {
  const cfg = base.config.run ?? {};
  const seed = opts.seed ?? 1;
  // Without a setting, a step is as long as the world's sources usually let pass between two events.
  const told = base.events;
  const stepSize = opts.step ?? cfg.step ?? Math.max(1, Math.round(told.length > 1 ? (told[told.length - 1]!.key - told[0]!.key) / (told.length - 1) : 1));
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
  if (!opts.llm) throw new KworldError("llm.not_configured", "a run needs a model: its characters and its referee are models", "Add a connection: `kworld connect <provider> <model> --key -`.");
  const llm = withBudget(opts.llm, cfg.budget?.maxModelCalls ?? 200);

  const id = `run-s${seed}-${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}`;
  const source: Source = { id: `run/${id}`, kind: "run", title: `Run ${id}`, wasGeneratedBy: `kworld run, seed ${seed}`, generatedAt: new Date().toISOString() };
  const rng = makeRng(seed);
  const name = (eid: string) => world.entities.get(eid)?.names[0] ?? eid;
  const date = () => world.formatTime({ from: now, to: now });
  const stateNow = () => world.state(Number.POSITIVE_INFINITY, now);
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
  const exchange = (r: { prompt: string; reply: LlmReply; problem?: string }, role: "agent" | "judge"): Exchange => ({ ref: connectionFor(world, role), answeredBy: r.reply.model, prompt: r.prompt, reply: r.reply.text, input: r.reply.usage.input, output: r.reply.usage.output, cached: r.reply.usage.cached, reasoning: r.reply.usage.reasoning, ms: r.reply.ms, problem: r.problem });

  async function* entries(): AsyncGenerator<LogEntry> {
    const entry = (step: number, e: Omit<LogEntry, "n" | "step" | "now" | "date">): LogEntry => ({ n: ++n, step, now, date: date(), ...e });
    yield entry(0, { kind: "start", message: `seed ${seed}, ${steps} steps of ${stepSize}, starting at ${date()}` });
    const lastRun = new Map<string, number>();
    let committed = 0;
    let rejected = 0;
    let ended = "";
    let lastStep = 0;
    /** No key, a rejected key or a used-up budget will not get better on the next call: the run ends and says why. */
    const orEnd = async <T>(call: Promise<T>): Promise<T | null> => {
      try {
        return await call;
      } catch (e) {
        if (!(e instanceof KworldError)) throw e;
        ended = `stopped: ${e.message}${e.hint ? `. ${e.hint}` : ""}`;
        return null;
      }
    };
    const rule = (matter: Matter): Promise<Ruling | null> => orEnd(modelRule(llm, world, stateNow(), matter));
    const effectsOf = (r: ReturnType<typeof commit>) => (r.events[0]?.effects ?? []).map((fx) => `${name(fx.subject)}.${fx.prop} = ${fx.value === undefined ? "(ended)" : typeof fx.value === "object" ? name(fx.value.ref) : fx.value}`);

    mark();
    opts.onStep?.(0, stateNow(), now, []);

    steps: for (let step = 1; step <= steps; step++) {
      await gate();
      if (stopped) {
        ended = "stopped by request";
        break;
      }
      lastStep = step;
      now += stepSize;

      // What happens by itself.
      for (const proc of world.registry.processes.values()) {
        if (world.config.rules?.[proc.id] === false) continue;
        if (now - (lastRun.get(proc.id) ?? now - stepSize * step) < proc.every) continue;
        lastRun.set(proc.id, now);
        const r = await rule({ id: proc.id, summary: proc.summary, how: proc.how, roll: rng.next(), now });
        if (!r) break steps;
        for (const outcome of r.outcomes) {
          const c = commit(outcome);
          if (c.ok) committed++;
          else rejected++;
          yield entry(step, { ...(c.ok ? { kind: "event", effects: effectsOf(c), eventId: c.events[0]?.id } : { kind: "rejected", diagnostics: c.diagnostics }), action: proc.id, title: outcome.title, ruling: exchange(r, "judge") });
        }
      }

      // The world's main characters at this moment, each in turn.
      const actors = cast(world, stateNow(), cfg.actors ?? 5, "Person");
      for (const actor of actors) {
        const state = stateNow();
        const d = await orEnd(modelDecide(llm, world, state, actor));
        if (!d) break steps;
        const decision: Decision = { saw: entityCard(world, actor, state).state.map((c) => `${c.prop}: ${c.text}`), proposal: d.proposal, model: exchange(d, "agent"), outcomes: [] };
        const proposal = d.proposal;
        const base = { actor, actorName: name(actor), action: proposal?.action, params: proposal?.params, reason: proposal?.reason };
        const out: LogEntry[] = [];
        const refuse = (diag: Diagnostic) => {
          rejected++;
          decision.outcomes.push({ title: proposal?.action ?? "", ok: false, effects: [], diagnostics: [diag] });
          out.push(entry(step, { kind: "rejected", ...base, diagnostics: [diag] }));
        };
        const action = proposal ? world.registry.actions.get(proposal.action) : undefined;
        if (proposal && !action) refuse({ code: "action.unknown", severity: "error", message: `no action "${proposal.action}"`, fix: "`kworld rules` lists the actions." });
        else if (proposal && action) {
          decision.roll = rng.next();
          const r = await rule({ id: action.id, summary: action.summary, how: action.how, actor, params: proposal.params ?? {}, reason: proposal.reason, roll: decision.roll, now });
          if (!r) break steps;
          decision.ruling = exchange(r, "judge");
          if (r.refused) refuse({ code: `action.${action.id}.refused`, severity: "error", message: r.refused });
          for (const outcome of r.outcomes) {
            const c = commit(outcome, proposal.reason);
            const effects = c.ok ? effectsOf(c) : [];
            decision.outcomes.push({ title: outcome.title, ok: c.ok, effects, diagnostics: c.ok ? [] : c.diagnostics });
            if (c.ok) committed++;
            else rejected++;
            out.push(entry(step, c.ok ? { kind: "event", ...base, title: outcome.title, eventId: c.events[0]?.id, effects } : { kind: "rejected", ...base, title: outcome.title, diagnostics: c.diagnostics }));
          }
        }
        yield entry(step, { kind: "decision", ...base, decision });
        yield* out;
      }
      mark();
      opts.onStep?.(step, stateNow(), now, actors);
    }
    done = true;
    yield entry(lastStep, { kind: "stop", message: `${ended ? `${ended}; ` : ""}${committed} events committed, ${rejected} proposals rejected, ${llm.spend.calls} model calls (${spendText(llm.spend)}), ended at ${date()}` });
  }

  const stateAfter = (step: number) => (marks[step] ? world.state(marks[step].order, marks[step].now) : undefined);
  return { id, world, entries, control, spend: llm.spend, stateAfter };
}
