// Language-model access. Code that needs a model takes an `LlmClient`, so tests
// and other programs can pass their own. `createLlm` returns the real one, which
// sends each request to the provider named in the model reference:
//   claude-sonnet-5-5 or anthropic/<model>   the Anthropic Messages API
//   openai/<model>                           any chat-completions server
// Both go through xsai, a small library with one interface over several wire
// formats and no vendor SDK underneath. Adding a provider means adding its
// adapter in `modelForProvider` below; nothing else in kworld knows the wire.
// Keys come from the environment or the per-user config file, never from a world.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError, XSAIError, generateText, type LanguageModel, type Message, type StreamTextOptions } from "@xsai/text";
import { chat } from "@xsai/text-chat";
import { messages } from "@xsai/text-messages";
import { contextText } from "../core/context.ts";
import type { JudgeDef, Proposal, StateView } from "../core/pack.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import type { World } from "../core/world.ts";
import { PROVIDERS, costOf, credentials, parseModelRef, type Credentials, type ModelRef, type ProviderId, type Usage } from "./config.ts";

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

/** Stands in for the network in tests. */
export type Fetcher = (request: Request) => Promise<Response>;

const noKey = (provider: ProviderId) =>
  new KworldError(
    "llm.no_key",
    `no API key for ${PROVIDERS[provider].name}`,
    `Set one in the console (Models tab), with \`kworld setkey ${provider} --key -\` (reads the key from standard input), or in ${PROVIDERS[provider].keyEnv[0]}.`,
  );

// Claude models that take an effort setting. Character decisions and rule checks are short, frequent calls: low effort.
const TAKES_EFFORT = /^claude-(fable|mythos|opus-5|opus-4-[5-8]|sonnet-5|sonnet-4-6|haiku-5)/;
// Claude models whose safety decline the API can retry on another model inside the same call.
const HAS_FALLBACK = /^claude-(fable-5|opus-5|sonnet-5-5)/;
const MAX_TOKENS: Record<Role, number> = { ingest: 64000, agent: 8000, judge: 4000 };
// A whole chapter's claims file can take many minutes to write.
const TIMEOUT_MS = 30 * 60 * 1000;

/** The xsai model and the call options for one request. All provider-specific wire details live here. */
function modelForProvider(req: LlmRequest, ref: ModelRef, cred: Credentials, fetcher?: Fetcher): { model: LanguageModel; options: StreamTextOptions } {
  const user: Message = { role: "user", content: req.prompt };
  if (ref.provider === "anthropic") {
    if (!cred.apiKey) throw noKey("anthropic");
    const fallback = HAS_FALLBACK.test(ref.model);
    const model = messages({
      model: ref.model,
      // The configured URL is the server's root, as with Anthropic's own tools; the API lives under /v1.
      baseURL: `${cred.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1/`,
      fetch: fetcher,
      // A key goes in x-api-key; a token (ANTHROPIC_AUTH_TOKEN, as gateways use) goes in Authorization.
      ...(cred.bearer ? { headers: { Authorization: `Bearer ${cred.apiKey}` } } : { apiKey: cred.apiKey }),
      ...(fallback ? { extraBody: { fallbacks: "default" } } : {}),
    });
    // The system text is the same for every chapter of an ingest, so it is worth caching; the prompt after it varies.
    const system: Message[] = req.system ? [{ role: "system", content: [{ type: "text", text: req.system, providerMetadata: { messages: { cacheControl: { type: "ephemeral" } } } }] }] : [];
    return {
      model,
      options: {
        input: [...system, user],
        maxOutputTokens: req.maxTokens ?? MAX_TOKENS[req.role],
        ...(req.role !== "ingest" && TAKES_EFFORT.test(ref.model) ? { reasoningEffort: "low" } : {}),
        ...(fallback ? { providerOptions: { messages: { betas: ["server-side-fallback-2026-07-01"] } } } : {}),
      },
    };
  }
  // A local server usually needs no key; the public API does.
  if (!cred.apiKey && cred.baseUrl === PROVIDERS.openai.defaultUrl) throw noKey("openai");
  return {
    model: chat({ model: ref.model, baseURL: cred.baseUrl, apiKey: cred.apiKey, fetch: fetcher }),
    options: { input: [...(req.system ? [{ role: "system", content: req.system } as Message] : []), user], ...(req.maxTokens ? { maxOutputTokens: req.maxTokens } : {}) },
  };
}

/** The server's own words from an error body, when it sent JSON with a message. */
function serverMessage(body: string): string {
  try {
    const parsed = JSON.parse(body);
    return String(parsed?.error?.message ?? parsed?.message ?? body).slice(0, 400);
  } catch {
    return body.slice(0, 400);
  }
}

const RETRYABLE = (e: unknown) => (e instanceof HttpError && (e.status === 408 || e.status === 409 || e.status === 429 || e.status >= 500)) || (e instanceof XSAIError && e.code === "network-error");

function asKworldError(e: unknown, provider: ProviderId, cred: Credentials): unknown {
  const name = PROVIDERS[provider].name;
  if (e instanceof HttpError) {
    const said = serverMessage(e.body);
    if (e.status === 401 || e.status === 403) return new KworldError("llm.bad_key", `${name} rejected the API key: ${said}`, "Check the key in the console's Models tab.");
    if (e.status === 429) return new KworldError("llm.rate_limited", `${name} is rate limiting this key: ${said}`, "Wait and try again.");
    return new KworldError("llm.api_error", `${name} answered ${e.status}: ${said}`);
  }
  if (e instanceof XSAIError) {
    if (e.code === "network-error") return new KworldError("llm.unreachable", `cannot reach ${cred.baseUrl}: ${(e.cause as Error | undefined)?.message ?? e.message}`, "Check the network and the base URL.");
    return new KworldError("llm.api_error", `${name}: ${e.message}`);
  }
  if (e instanceof DOMException && e.name === "TimeoutError") return new KworldError("llm.timeout", `${name} did not finish within ${TIMEOUT_MS / 60000} minutes`, "Split the source into smaller parts.");
  return e;
}

async function ask(req: LlmRequest, ref: ModelRef, fetcher: Fetcher | undefined, retries: number): Promise<{ text: string; model: string; usage: Usage }> {
  const cred = credentials(ref.provider);
  const { model, options } = modelForProvider(req, ref, cred, fetcher);
  for (let attempt = 0; ; attempt++) {
    try {
      const out = await generateText(model, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const answered = out.model ?? ref.model;
      if (out.reason === "refusal" || out.reason === "content-filter") throw new KworldError("llm.refused", `${answered} declined this request`, "Try another model for this role, or change the text sent.");
      if (out.reason === "length") throw new KworldError("llm.cut_off", `${answered} ran out of output room before finishing`, "Split the source into smaller parts.");
      return { text: out.text, model: answered, usage: { input: out.usage?.inputTokens ?? 0, output: out.usage?.outputTokens ?? 0 } };
    } catch (e) {
      if (e instanceof KworldError) throw e;
      if (attempt >= retries || !RETRYABLE(e)) throw asKworldError(e, ref.provider, cred);
      // The server's own waiting time when it names one, else 1s, 2s, 4s...
      const wait = e instanceof HttpError ? e.headers.get("retry-after") : null;
      await Bun.sleep(wait !== null && Number.isFinite(Number(wait)) ? Math.min(Number(wait), 60) * 1000 : 1000 * 2 ** attempt);
    }
  }
}

/**
 * The real client. `fetcher` replaces the network in tests; leave it out otherwise.
 * A request that fails for a passing reason (rate limit, overload, network) is tried again `retries` times.
 */
export function createLlm(fetcher?: Fetcher, retries = 2): LlmClient {
  return {
    async complete(req) {
      const ref = parseModelRef(req.model);
      const started = Date.now();
      const out = await ask(req, ref, fetcher, retries);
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
