// Language-model access. Code that needs a model takes an `LlmClient`, so tests
// and other programs can pass their own. `createLlm` returns the real one, which
// sends each request to the provider named in the model reference:
//   claude-sonnet-5-5 or anthropic/<model>   Anthropic, through the official SDK
//   openai/<model>                           any chat-completions server
// Keys come from the environment or the per-user config file, never from a world.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { contextText } from "../core/context.ts";
import type { JudgeDef, Proposal, StateView } from "../core/pack.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import type { World } from "../core/world.ts";
import { PROVIDERS, costOf, credentials, parseModelRef, type ProviderId, type Usage } from "./config.ts";

export type Role = "ingest" | "agent" | "judge";
export const ROLES: Role[] = ["ingest", "agent", "judge"];

export interface LlmRequest {
  role: Role;
  /** Model reference: a bare Anthropic model id, or "<provider>/<model>". */
  model: string;
  system?: string;
  prompt: string;
  maxTokens?: number;
}

export interface LlmReply {
  text: string;
  provider: ProviderId;
  /** The model that answered. It can differ from the one asked for when the provider falls back. */
  model: string;
  usage: Usage;
  /** Estimated cost in US dollars; null when the model's price is not known. */
  cost: number | null;
  ms: number;
}

export interface LlmClient {
  complete(req: LlmRequest): Promise<LlmReply>;
}

export const DEFAULT_MODELS: Record<Role, string> = {
  ingest: "claude-sonnet-5-5",
  agent: "claude-haiku-5-5",
  judge: "claude-haiku-5-5",
};

export const modelFor = (world: World, role: Role): string => world.config.models?.[role] ?? DEFAULT_MODELS[role];

const noKey = (provider: ProviderId) =>
  new KworldError(
    "llm.no_key",
    `no API key for ${PROVIDERS[provider].name}`,
    `Set one in the console (Models tab), with \`kworld setkey ${provider} --key -\` (reads the key from standard input), or in ${PROVIDERS[provider].keyEnv[0]}.`,
  );

// Models that take `output_config.effort`. Character decisions and rule checks are short, frequent calls: low effort.
const TAKES_EFFORT = /^claude-(fable|mythos|opus-5|opus-4-[5-8]|sonnet-5|sonnet-4-6|haiku-5)/;
// Models whose safety decline the API can retry on another model inside the same call.
const HAS_FALLBACK = /^claude-(fable-5|opus-5|sonnet-5-5)/;
const MAX_TOKENS: Record<Role, number> = { ingest: 64000, agent: 8000, judge: 4000 };

async function askAnthropic(req: LlmRequest, model: string, fetcher?: typeof fetch): Promise<{ text: string; model: string; usage: Usage }> {
  const cred = credentials("anthropic");
  // Without a key of our own the SDK still looks for its own credentials (for example a profile from `ant auth login`).
  const client = new Anthropic({ ...(cred.apiKey ? { apiKey: cred.apiKey } : {}), baseURL: cred.baseUrl, ...(fetcher ? { fetch: fetcher, maxRetries: 0 } : {}) });
  const params = {
    model,
    max_tokens: req.maxTokens ?? MAX_TOKENS[req.role],
    // The system text is the same for every chapter of an ingest, so it is worth caching; the prompt after it varies.
    ...(req.system ? { system: [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const } }] } : {}),
    messages: [{ role: "user" as const, content: req.prompt }],
    ...(req.role !== "ingest" && TAKES_EFFORT.test(model) ? { output_config: { effort: "low" as const } } : {}),
  };
  try {
    // Streamed, because a whole chapter's claims file can take longer than a plain request may stay open.
    const message = HAS_FALLBACK.test(model)
      ? await client.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" }).finalMessage()
      : await client.messages.stream(params).finalMessage();
    if (message.stop_reason === "refusal") {
      throw new KworldError("llm.refused", `${message.model} declined this request${message.stop_details?.category ? ` (${message.stop_details.category})` : ""}`, "Try another model for this role, or change the text sent.");
    }
    if (message.stop_reason === "max_tokens") {
      throw new KworldError("llm.cut_off", `${message.model} ran out of output room before finishing`, "Split the source into smaller parts.");
    }
    let text = "";
    for (const block of message.content) if (block.type === "text") text += block.text;
    const u = message.usage;
    return { text, model: message.model, usage: { input: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens } };
  } catch (e) {
    if (e instanceof KworldError) throw e;
    if (e instanceof Anthropic.AuthenticationError) throw cred.apiKey ? new KworldError("llm.bad_key", "Anthropic rejected the API key", "Check the key in the console's Models tab.") : noKey("anthropic");
    if (e instanceof Anthropic.RateLimitError) throw new KworldError("llm.rate_limited", "Anthropic is rate limiting this key", "Wait and try again.");
    if (e instanceof Anthropic.APIConnectionError) throw new KworldError("llm.unreachable", `cannot reach ${cred.baseUrl}`, "Check the network and the base URL.");
    if (e instanceof Anthropic.APIError) throw new KworldError("llm.api_error", `Anthropic answered ${e.status ?? "an error"}: ${e.message}`);
    // The SDK throws a plain error when it finds no credentials at all.
    if (!cred.apiKey) throw noKey("anthropic");
    throw e;
  }
}

async function askOpenAi(req: LlmRequest, model: string, fetcher: typeof fetch): Promise<{ text: string; model: string; usage: Usage }> {
  const cred = credentials("openai");
  // A local server usually needs no key; the public API does.
  if (!cred.apiKey && cred.baseUrl === PROVIDERS.openai.defaultUrl) throw noKey("openai");
  let res: Response;
  try {
    res = await fetcher(`${cred.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cred.apiKey ? { authorization: `Bearer ${cred.apiKey}` } : {}) },
      body: JSON.stringify({ model, messages: [...(req.system ? [{ role: "system", content: req.system }] : []), { role: "user", content: req.prompt }] }),
      signal: AbortSignal.timeout(15 * 60 * 1000),
    });
  } catch (e) {
    throw new KworldError("llm.unreachable", `cannot reach ${cred.baseUrl}: ${(e as Error).message}`, "Check the network and the base URL.");
  }
  const body = (await res.json().catch(() => null)) as any;
  if (res.status === 401 || res.status === 403) throw new KworldError("llm.bad_key", `${cred.baseUrl} rejected the API key`, "Check the key in the console's Models tab.");
  if (res.status === 429) throw new KworldError("llm.rate_limited", `${cred.baseUrl} is rate limiting this key`, "Wait and try again.");
  if (!res.ok || !body?.choices?.length) throw new KworldError("llm.api_error", `${cred.baseUrl} answered ${res.status}: ${body?.error?.message ?? "no reply in the response"}`);
  const choice = body.choices[0];
  if (choice.finish_reason === "length") throw new KworldError("llm.cut_off", `${model} ran out of output room before finishing`, "Split the source into smaller parts.");
  return { text: choice.message?.content ?? "", model: body.model ?? model, usage: { input: body.usage?.prompt_tokens ?? 0, output: body.usage?.completion_tokens ?? 0 } };
}

/** The real client. `fetcher` replaces the network in tests; leave it out otherwise. */
export function createLlm(fetcher?: typeof fetch): LlmClient {
  return {
    async complete(req) {
      const ref = parseModelRef(req.model);
      const started = Date.now();
      const out = ref.provider === "anthropic" ? await askAnthropic(req, ref.model, fetcher) : await askOpenAi(req, ref.model, fetcher ?? fetch);
      return { ...out, provider: ref.provider, cost: costOf(out.model, out.usage), ms: Date.now() - started };
    },
  };
}

export interface Budget {
  /** Most model calls. */
  maxCalls?: number;
  /** Most estimated spend, in US dollars. */
  maxCost?: number;
}

export interface Spend {
  calls: number;
  input: number;
  output: number;
  /** Estimated US dollars; calls to models with no known price add nothing. */
  cost: number;
}

/** Counts calls, tokens and cost, and refuses the next call once the budget is used up. */
export function withBudget(client: LlmClient, budget: Budget = {}, onCall?: (req: LlmRequest, reply: LlmReply) => void): LlmClient & { spend: Spend } {
  const spend: Spend = { calls: 0, input: 0, output: 0, cost: 0 };
  return {
    spend,
    async complete(req) {
      if (budget.maxCalls !== undefined && spend.calls >= budget.maxCalls) throw new KworldError("budget.exhausted", `the limit of ${budget.maxCalls} model calls is used up`, "Raise the limit, or run fewer steps.");
      if (budget.maxCost !== undefined && spend.cost >= budget.maxCost) throw new KworldError("budget.exhausted", `the spending limit of $${budget.maxCost} is used up`, "Raise the limit.");
      spend.calls++;
      const reply = await client.complete(req);
      spend.input += reply.usage.input;
      spend.output += reply.usage.output;
      spend.cost += reply.cost ?? 0;
      onCall?.(req, reply);
      return reply;
    },
  };
}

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
    "## Actions you can take",
    JSON.stringify(actions, null, 2),
    "",
    'Reply with one JSON object: {"action": "<id>", "params": {...}, "reason": "<one sentence>"}.',
    'Reference parameters take an entity id as {"ref": "<id>"}. Reply {"action": null, "reason": "..."} to do nothing.',
  ].join("\n");
  const reply = await llm.complete({ role: "agent", model: modelFor(world, "agent"), system: AGENT_SYSTEM, prompt });
  const match = reply.text.match(/\{[\s\S]*\}/);
  if (!match) return { proposal: null, prompt, reply, problem: "the reply holds no JSON object" };
  try {
    const parsed = JSON.parse(match[0]) as Partial<Proposal> & { action: string | null };
    return { proposal: parsed.action ? { action: parsed.action, params: parsed.params, reason: parsed.reason } : null, prompt, reply };
  } catch {
    return { proposal: null, prompt, reply, problem: "the JSON in the reply does not parse" };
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
        const reply = await llm.complete({
          role: "judge",
          model: modelFor(world, "judge"),
          system: 'You check one change to a world against one rule. Reply "OK" or "VIOLATION: <reason>".',
          prompt: `${judge.prompt}\n\nChange:\n${input}`,
        });
        verdict = reply.text.trim();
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
