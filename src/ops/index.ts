// Every operation of kworld, and the entry points that run one.

import { resolve } from "node:path";
import { KworldError } from "../core/types.ts";
import { World } from "../core/world.ts";
import type { LogEntry } from "../run/engine.ts";
import { buildOps } from "./build.ts";
import { connectionOps } from "./connections.ts";
import type { Op, OpContext } from "./op.ts";
import { runOps } from "./run.ts";
import { worldOps } from "./world.ts";

export type { Op, OpArg, OpContext } from "./op.ts";
export { showEntry } from "./run.ts";

export const ops: Op[] = [...worldOps, ...buildOps, ...runOps, ...connectionOps];

export const findOp = (name: string) => ops.find((o) => o.name === name);

export function makeContext(worldDir: string, onEntry?: (e: LogEntry) => void, extra: Partial<OpContext> = {}): OpContext {
  const dir = resolve(worldDir);
  return { worldDir: dir, world: () => World.load(dir), onEntry, ...extra };
}

/** Library entry point: run an operation by name. */
export async function runOp(name: string, worldDir: string, input: Record<string, unknown> = {}, extra: Partial<OpContext> = {}) {
  const op = findOp(name);
  if (!op) throw new KworldError("op.unknown", `no operation "${name}"`);
  return op.run(makeContext(worldDir, undefined, extra), input);
}
