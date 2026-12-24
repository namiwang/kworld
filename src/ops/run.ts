// Operations that run a world and read saved runs.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KworldError } from "../core/types.ts";
import { DEFAULT_MODELS, createLlm } from "../llm/index.ts";
import { startRun, type LogEntry } from "../run/engine.ts";
import { frameOf, runMap, type Frame } from "../run/view.ts";
import type { Op } from "./op.ts";

/** One log entry as a line of text. Decision entries are shown only when `trace` is set; otherwise they give "". */
export function showEntry(e: LogEntry, trace = false): string {
  const head = `[${String(e.step).padStart(3)}] ${e.date}`;
  if (e.kind === "start" || e.kind === "stop") return `${head}  ${e.kind.toUpperCase()}: ${e.message}`;
  if (e.kind === "event") return `${head}  ${e.title}${e.reason ? `  (${e.reason})` : ""}`;
  if (e.kind === "decision") {
    if (!trace || !e.decision) return "";
    const d = e.decision;
    return [
      `${head}  ${e.actorName} decides (${d.by}): ${d.proposal ? `${d.proposal.action} ${JSON.stringify(d.proposal.params ?? {})}` : "nothing"}${d.proposal?.reason ? `  "${d.proposal.reason}"` : ""}`,
      ...d.notes.map((n) => `        weighed: ${n}`),
      d.model ? `        model ${d.model.answeredBy}: ${d.model.input} tokens in, ${d.model.output} out${d.model.problem ? `; ${d.model.problem}` : ""}` : "",
      d.ruling ? `        settled by the referee model ${d.ruling.answeredBy}: ${d.ruling.input} tokens in, ${d.ruling.output} out${d.ruling.problem ? `; ${d.ruling.problem}` : ""}` : "",
      d.pre && !d.pre.ok ? `        refused: ${d.pre.message}` : "",
      d.rolls.length ? `        rolls: ${d.rolls.map((r) => `${r.fn}(${r.args}) = ${typeof r.result === "number" ? Number(r.result.toFixed(3)) : r.result}`).join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return `${head}  REJECTED ${e.actorName ?? e.action}: ${e.action}  ${e.diagnostics?.map((d) => d.message).join("; ")}`;
}

export const runOps: Op[] = [
  {
    name: "run",
    summary: "Let the world run by itself from a start date. Watch only. The log is saved under runs/.",
    args: [
      { name: "steps", summary: "Number of steps (default 12).", type: "number" },
      { name: "seed", summary: "Random seed (default 1). The same seed gives the same run.", type: "number" },
      { name: "start", summary: "Start date; defaults to run.start in world.yaml." },
      { name: "policy", summary: "Agent policy id; defaults to run.policy in world.yaml." },
      { name: "agents", summary: "scripted or model; defaults to run.agents.provider in world.yaml." },
      { name: "paused", summary: "Start paused (for callers that steer the run step by step).", type: "boolean" },
      { name: "trace", summary: "Print every decision: what each actor saw, weighed and chose.", type: "boolean" },
    ],
    async run(ctx, { steps, seed, start, policy, agents, paused }) {
      const world = await ctx.world();
      const errors = world.loadDiagnostics.filter((d) => d.severity === "error" && d.code.startsWith("pack."));
      if (errors.length) throw new KworldError("run.packs_failed", errors[0].message, errors[0].fix);
      // A world with no scripted policy has its characters decided by a model.
      const provider = agents || world.config.run?.agents?.provider || (world.registry.policies.size ? "scripted" : "model");
      const frames: Frame[] = [];
      let map: ReturnType<typeof runMap> | undefined;
      let out = "";
      const handle = startRun(world, {
        steps: steps ? Number(steps) : undefined,
        seed: seed !== undefined && seed !== "" ? Number(seed) : undefined,
        start: start || undefined,
        policy: policy || undefined,
        agents: provider,
        llm: provider === "model" ? (ctx.llm ?? createLlm()) : undefined,
        paused: paused === true || paused === "true",
        onStep(step, state, now) {
          if (!map) {
            map = runMap(handle.world, state);
            writeFileSync(join(out, "map.json"), JSON.stringify(map));
            ctx.onEvent?.("map", map);
          }
          const frame = frameOf(handle.world, map, state, step, now);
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
      const models = { ...DEFAULT_MODELS, ...world.config.models };
      const events = log.filter((e) => e.kind === "event").length;
      const rejected = log.filter((e) => e.kind === "rejected").length;
      const stepsRun = frames.length ? frames[frames.length - 1]!.step : 0;
      writeFileSync(
        join(out, "run.json"),
        JSON.stringify({ id: handle.id, world: world.config.id, startedAt, seed: seed ?? 1, steps: stepsRun, start: start || world.config.run?.start, provider, models, model: handle.spend, events, rejected }, null, 2),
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
        return { ...JSON.parse(readFileSync(join(at, "run.json"), "utf8")), map: existsSync(join(at, "map.json")) ? JSON.parse(readFileSync(join(at, "map.json"), "utf8")) : null, frames: lines(join(at, "frames.jsonl")), log: lines(join(at, "log.jsonl")) };
      }
      if (!existsSync(dir)) return [];
      return readdirSync(dir)
        .filter((name) => existsSync(join(dir, name, "run.json")))
        .map((name) => JSON.parse(readFileSync(join(dir, name, "run.json"), "utf8")))
        .sort((a, b) => String(b.startedAt ?? b.id).localeCompare(String(a.startedAt ?? a.id)));
    },
    text: (r) =>
      Array.isArray(r)
        ? r.map((x: any) => `${x.id}  seed ${x.seed}, ${x.steps} steps, ${x.provider}${x.events !== undefined ? `, ${x.events} events` : ""}`).join("\n") || "No saved runs."
        : `${r.id}: ${r.log.length} log entries, ${r.frames.length} frames`,
  },
];
