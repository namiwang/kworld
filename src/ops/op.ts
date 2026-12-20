// What an operation is. Each one is defined once and is reachable three ways: as a CLI command,
// as an HTTP call (POST /api/op/<name>) and as a library function (`runOp`).

import type { Diagnostic } from "../core/types.ts";
import type { World } from "../core/world.ts";
import type { LlmClient } from "../llm/index.ts";
import type { LogEntry, RunHandle } from "../run/engine.ts";

export interface OpArg {
  name: string;
  summary: string;
  type?: "string" | "number" | "boolean";
  /** Taken from the command line by position instead of as --name. */
  positional?: boolean;
  /** Positional that collects all remaining words. */
  rest?: boolean;
  required?: boolean;
}

export interface OpContext {
  worldDir: string;
  /** Loads the world from disk. Every call re-reads the files. */
  world(): Promise<World>;
  /** Receives run log entries as they happen. */
  onEntry?: (entry: LogEntry) => void;
  /** The model client. The real one is used when absent; tests and other programs pass their own. */
  llm?: LlmClient;
  /** Receives progress of long operations as it happens: ingest steps, a run's map and frames. */
  onEvent?: (name: string, data: unknown) => void;
  /** Receives the handle of a run this operation started, so the caller can pause, step or stop it. */
  onRun?: (handle: RunHandle) => void;
}

export interface Op {
  name: string;
  summary: string;
  args: OpArg[];
  run(ctx: OpContext, input: Record<string, any>): Promise<any> | any;
  /** Plain-text rendering for people. JSON is printed when absent. */
  text?(result: any): string;
  /** Exit code for the CLI when the operation ran but reports a failure. */
  failed?(result: any): boolean;
}

export const showDiagnostic = (d: Diagnostic) =>
  [
    `${d.severity.toUpperCase()} ${d.code}${d.file ? `  ${d.file}${d.line ? `:${d.line}` : ""}` : ""}`,
    `  ${d.message}`,
    d.evidence?.length ? `  evidence: ${d.evidence.join(", ")}` : "",
    d.fix ? `  fix: ${d.fix}` : "",
  ]
    .filter(Boolean)
    .join("\n");
