// A character decided by a language model: what it is told and how its reply is read.

import { contextText } from "../core/context.ts";
import type { Proposal, StateView } from "../core/pack.ts";
import { KworldError } from "../core/types.ts";
import type { World } from "../core/world.ts";
import { effortFor, modelFor, type LlmClient, type LlmReply, type Spent } from "../llm/index.ts";

export interface ModelDecision {
  proposal: Proposal | null;
  /** What was sent and what came back, for the run's decision record. */
  prompt: string;
  reply: LlmReply;
  /** Why the reply gave no usable action, when it did not. */
  problem?: string;
}

const AGENT_SYSTEM = "You decide the next action of one character in a simulated world. Stay in character and use only the listed actions.";

/** An agent that asks a model what the actor does. The reply must hold one JSON object. */
export async function modelDecide(llm: LlmClient, world: World, state: StateView, actor: string): Promise<ModelDecision> {
  const actions = [...world.registry.actions.values()].map((a) => ({ action: a.id, summary: a.summary, params: a.params ?? {} }));
  const prompt = [
    contextText(world, actor, 3000, state),
    "",
    ...(world.registry.ways.size ? ["## How this world works", ...[...world.registry.ways.values()].map((w) => `- ${w.text}`), ""] : []),
    "## Actions you can take",
    JSON.stringify(actions, null, 2),
    "",
    'Reply with one JSON object: {"action": "<id>", "params": {...}, "reason": "<one sentence>"}.',
    'Reference parameters take an entity id as {"ref": "<id>"}. Reply {"action": null, "reason": "..."} to do nothing.',
  ].join("\n");
  let reply: LlmReply;
  try {
    reply = await llm.complete({ role: "agent", model: modelFor(world, "agent"), effort: effortFor(world, "agent"), system: AGENT_SYSTEM, prompt });
  } catch (e) {
    // A declined or cut-off reply is this one actor's problem: it does nothing this step and the run goes on.
    // Anything else (no key, a used-up budget, an unreachable server) would fail the next actor the same way.
    const spent = (e as { spent?: Spent }).spent;
    if (!(e instanceof KworldError) || !spent || !/^llm\.(cut_off|refused)$/.test(e.code)) throw e;
    return { proposal: null, prompt, reply: { text: "", provider: spent.provider, model: spent.model, usage: spent.usage, ms: 0 }, problem: e.message };
  }
  const match = reply.text.match(/\{[\s\S]*\}/);
  if (!match) return { proposal: null, prompt, reply, problem: "the reply holds no JSON object" };
  try {
    const parsed = JSON.parse(match[0]) as Partial<Proposal> & { action: string | null };
    return { proposal: parsed.action ? { action: parsed.action, params: parsed.params, reason: parsed.reason } : null, prompt, reply };
  } catch {
    return { proposal: null, prompt, reply, problem: "the JSON in the reply does not parse" };
  }
}
