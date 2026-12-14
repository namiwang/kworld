// Language-model access. This version defines the interface and the prompts but
// ships no provider: nothing in kworld calls a model unless a client is passed in.
// Code that needs a model takes an `LlmClient`, so a provider can be added later
// without touching callers.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contextText } from "../core/context.ts";
import type { JudgeDef, Proposal, StateView } from "../core/pack.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import type { World } from "../core/world.ts";

export type Role = "ingest" | "agent" | "judge";

export interface LlmRequest {
  role: Role;
  model: string;
  system?: string;
  prompt: string;
}

export interface LlmClient {
  complete(req: LlmRequest): Promise<string>;
}

export const DEFAULT_MODELS: Record<Role, string> = {
  ingest: "claude-sonnet-5-5",
  agent: "claude-haiku-5-5",
  judge: "claude-haiku-5-5",
};

export const modelFor = (world: World, role: Role): string => world.config.models?.[role] ?? DEFAULT_MODELS[role];

/** Returns the configured client. No provider exists yet, so this always refuses. */
export function createLlm(_world: World): LlmClient {
  throw new KworldError(
    "llm.not_configured",
    "this version of kworld ships no language-model provider",
    "Use scripted agents (`run.agents.provider: scripted`), and run ingest through an agent with the skills in ./skills.",
  );
}

/** Counts calls and stops when the run's budget is used up. */
export function withBudget(client: LlmClient, maxCalls: number): LlmClient & { calls: number } {
  const wrapped = {
    calls: 0,
    async complete(req: LlmRequest) {
      if (wrapped.calls >= maxCalls) throw new KworldError("budget.exhausted", `model call budget of ${maxCalls} is used up`);
      wrapped.calls++;
      return client.complete(req);
    },
  };
  return wrapped;
}

/** An agent that asks a model what the actor does. The reply must be one JSON object. */
export async function modelDecide(llm: LlmClient, world: World, state: StateView, actor: string): Promise<Proposal | null> {
  const actions = [...world.registry.actions.values()].map((a) => ({ action: a.id, summary: a.summary, params: a.params ?? {} }));
  const prompt = [
    contextText(world, actor, 3000, state),
    "",
    "## Actions you can take",
    JSON.stringify(actions, null, 2),
    "",
    'Reply with one JSON object: {"action": "<id>", "params": {...}, "reason": "<one sentence>"}.',
    'Reference parameters take an entity id as {"ref": "<id>"}. Reply {"action": null} to do nothing.',
  ].join("\n");
  const reply = await llm.complete({
    role: "agent",
    model: modelFor(world, "agent"),
    system: "You decide the next action of one character in a simulated world. Stay in character and use only the listed actions.",
    prompt,
  });
  const match = reply.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as Partial<Proposal> & { action: string | null };
    return parsed.action ? { action: parsed.action, params: parsed.params, reason: parsed.reason } : null;
  } catch {
    return null;
  }
}

/**
 * Runs the rules that a model judges. Findings are warnings in v1. Verdicts are
 * cached in judge.lock.json, keyed by rule and input, so a repeat check costs nothing.
 */
export async function runJudges(world: World, llm: LlmClient, items: { kind: "event" | "claim"; name: string; id: string; data: unknown }[]): Promise<Diagnostic[]> {
  const lockPath = join(world.dir, "judge.lock.json");
  const lock: Record<string, string> = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};
  const out: Diagnostic[] = [];
  let dirty = false;
  for (const judge of world.registry.judges.values() as IterableIterator<JudgeDef>) {
    if (world.config.rules?.[judge.id] === false) continue;
    for (const item of items) {
      if (!judge.on.some((t) => t === item.kind || t === `${item.kind}:${item.name}`)) continue;
      const input = JSON.stringify(item.data);
      const key = `${judge.id}:${Bun.hash(judge.prompt + input).toString(16)}`;
      let verdict = lock[key];
      if (verdict === undefined) {
        verdict = (
          await llm.complete({
            role: "judge",
            model: modelFor(world, "judge"),
            system: 'You check one change to a world against one rule. Reply "OK" or "VIOLATION: <reason>".',
            prompt: `${judge.prompt}\n\nChange:\n${input}`,
          })
        ).trim();
        lock[key] = verdict;
        dirty = true;
      }
      if (verdict.toUpperCase().startsWith("VIOLATION")) {
        out.push({ code: judge.id, rule: judge.id, severity: "warning", message: verdict.replace(/^VIOLATION:?\s*/i, ""), evidence: [item.id] });
      }
    }
  }
  if (dirty) writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  return out;
}
