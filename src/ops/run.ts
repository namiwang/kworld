// Operations that run a world and read saved runs.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KworldError } from "../core/types.ts";
import { connectionFor, createLlm } from "../llm/index.ts";
import { startRun, type LogEntry } from "../run/engine.ts";
import { frameOf, type Frame } from "../run/view.ts";
import type { Op } from "./op.ts";

/** One log entry as a line of text. Decision entries are shown only when `trace` is set; otherwise they give "". */
export function showEntry(e: LogEntry, trace = false): string {
  const head = `[${String(e.step).padStart(3)}] ${e.date}`;
  if (e.kind === "start" || e.kind === "stop") return `${head}  ${e.kind.toUpperCase()}: ${e.message}`;
  if (e.kind === "event") return `${head}  ${e.title}${e.reason ? `  (${e.reason})` : ""}${e.effects?.length ? `  -> ${e.effects.join("; ")}` : ""}`;
  if (e.kind === "decision") {
    if (!trace || !e.decision) return "";
    const d = e.decision;
    const used = (x: { answeredBy: string; input: number; output: number; problem?: string }) => `${x.answeredBy}: ${x.input} tokens in, ${x.output} out${x.problem ? `; ${x.problem}` : ""}`;
    return [
      `${head}  ${e.actorName} decides: ${d.proposal ? `${d.proposal.action} ${JSON.stringify(d.proposal.params ?? {})}` : "nothing"}${d.proposal?.reason ? `  "${d.proposal.reason}"` : ""}`,
      `        character model ${used(d.model)}`,
      d.ruling ? `        referee model ${used(d.ruling)}; roll ${d.roll?.toFixed(2)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return `${head}  REJECTED ${e.actorName ?? e.action}: ${e.action}  ${e.diagnostics?.map((d) => d.message).join("; ")}`;
}

export const runOps: Op[] = [
  {
    name: "run",
    summary: "Let the world run by itself from a start date: its main characters act, each decided by the agent model, and the judge model, as referee, settles what comes of it by what the world learned. Watch only. The log is saved under runs/.",
    args: [
      { name: "steps", summary: "Number of steps (default 12).", type: "number" },
      { name: "seed", summary: "Seed of the rolls the referee is given (default 1).", type: "number" },
      { name: "start", summary: "Start date; defaults to run.start in world.yaml, then to the end of the timeline." },
      { name: "step", summary: "Days a step takes; defaults to run.step in world.yaml, then to the usual gap between the events the sources tell.", type: "number" },
      { name: "paused", summary: "Start paused (for callers that steer the run step by step).", type: "boolean" },
      { name: "trace", summary: "Print every decision: what each actor saw, weighed and chose.", type: "boolean" },
    ],
    async run(ctx, { steps, seed, start, step, paused }) {
      const world = await ctx.world();
      // Without a connection to a model there is nothing to run: say so before anything starts.
      const models = { agent: connectionFor(world, "agent"), judge: connectionFor(world, "judge") };
      const frames: Frame[] = [];
      let out = "";
      const handle = startRun(world, {
        steps: steps ? Number(steps) : undefined,
        seed: seed !== undefined && seed !== "" ? Number(seed) : undefined,
        start: start || undefined,
        step: step !== undefined && step !== "" ? Number(step) : undefined,
        llm: ctx.llm ?? createLlm(),
        paused: paused === true || paused === "true",
        onStep(step, state, now, actors) {
          const frame = frameOf(handle.world, state, step, now, actors, frames.at(-1));
          frames.push(frame);
          appendFileSync(join(out, "frames.jsonl"), `${JSON.stringify(frame)}\n`);
          ctx.onEvent?.("frame", frame);
        },
      });
      out = join(ctx.worldDir, "runs", handle.id);
      mkdirSync(out, { recursive: true });
      ctx.onRun?.(handle);
      const startedAt = new Date().toISOString();
      const log: LogEntry[] = [];
      for await (const entry of handle.entries()) {
        log.push(entry);
        appendFileSync(join(out, "log.jsonl"), `${JSON.stringify(entry)}\n`);
        ctx.onEntry?.(entry);
      }
      const events = log.filter((e) => e.kind === "event").length;
      const rejected = log.filter((e) => e.kind === "rejected").length;
      const stepsRun = frames.length ? frames[frames.length - 1]!.step : 0;
      writeFileSync(
        join(out, "run.json"),
        JSON.stringify({ id: handle.id, world: world.config.id, startedAt, seed: seed ?? 1, steps: stepsRun, start: start || world.config.run?.start, models, model: handle.spend, events, rejected }, null, 2),
      );
      return { id: handle.id, dir: join("runs", handle.id), entries: log.length, events, rejected, model: handle.spend, log, frames: frames.length };
    },
    text: (r) => `${r.log.map((e: LogEntry) => showEntry(e)).filter(Boolean).join("\n")}\nLog saved to ${r.dir}/log.jsonl`,
  },
  {
    name: "runs",
    summary: "List saved runs, or show one with its log and frames.",
    args: [{ name: "id", summary: "Run id, to show that run.", positional: true }],
    run(ctx, { id }) {
      const dir = join(ctx.worldDir, "runs");
      const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
      if (id) {
        const at = join(dir, String(id).replace(/[\\/]/g, ""));
        if (!existsSync(join(at, "run.json"))) throw new KworldError("run.not_found", `no saved run "${id}"`, "`kworld runs` lists them.");
        return { ...JSON.parse(readFileSync(join(at, "run.json"), "utf8")), frames: lines(join(at, "frames.jsonl")), log: lines(join(at, "log.jsonl")) };
      }
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => existsSync(join(dir, name, "run.json")))
        .map((name) => JSON.parse(readFileSync(join(dir, name, "run.json"), "utf8")))
        .sort((a, b) => String(b.startedAt ?? b.id).localeCompare(String(a.startedAt ?? a.id)));
    },
    text: (r) =>
      Array.isArray(r)
        ? r.map((x: any) => `${x.id}  seed ${x.seed}, ${x.steps} steps${x.events !== undefined ? `, ${x.events} events` : ""}`).join("\n") || "No saved runs."
        : `${r.id}: ${r.log.length} log entries, ${r.frames.length} frames`,
  },
];
