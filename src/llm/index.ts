// Language-model access. Code that needs a model takes an `LlmClient`, so tests
// and other programs can pass their own. `createLlm` returns the real one, which
// sends each request to the provider named in the model reference:
//   claude-sonnet-5-5         the provider `anthropic`
//   <provider>/<model>        any provider the user has set up (see config.ts)
// A provider speaks one of two wire formats, the Anthropic Messages API or
// OpenAI chat completions, at whatever address it is given. Both go through
// xsai, a small library with one interface over several wire formats and no
// vendor SDK underneath; `modelForProvider` below is the only place that knows
// the wire. kworld records the tokens each call used and nothing about money:
// a gateway or tracing service in front of the provider does that better.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError, XSAIError, generateText, type LanguageModel, type Message, type StreamTextOptions } from "@xsai/text";
import { chat } from "@xsai/text-chat";
import { messages } from "@xsai/text-messages";
import { contextText } from "../core/context.ts";
import type { JudgeDef, Proposal, StateView } from "../core/pack.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import type { World } from "../core/world.ts";
import { BUILT_IN, parseModelRef, providerReady, resolveProvider, userProviders, type ModelRef, type Provider, type ProviderMap, type Usage } from "./config.ts";

export type Role = "ingest" | "agent" | "judge";
export const ROLES: Role[] = ["ingest", "agent", "judge"];

/** How much the model thinks before it answers. More thinking reads a text more closely and writes many more tokens. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface LlmRequest {
  role: Role;
  /** Model reference: a bare Anthropic model id, or "<provider>/<model>". */
  model: string;
  system?: string;
  prompt: string;
  maxTokens?: number;
  /** Thinking effort. When absent: low for agent and judge calls, the model's own default for ingest. */
  effort?: Effort;
}

export interface LlmReply {
  text: string;
  /** The provider's name. */
  provider: string;
  /** The model that answered. It can differ from the one asked for when the provider falls back. */
  model: string;
  usage: Usage;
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
/** The thinking effort the world sets for a role, if it sets one. */
export const effortFor = (world: World, role: Role): Effort | undefined => world.config.models?.effort?.[role];

/** Stands in for the network in tests. */
export type Fetcher = (request: Request) => Promise<Response>;

const noKey = (p: Provider) =>
  new KworldError(
    "llm.no_key",
    `no API key for the provider "${p.id}"`,
    `Set one in the console (Settings, Providers) or with \`kworld setprovider ${p.id} --key -\` (reads the key from standard input)${p.id === p.protocol ? `, or in ${BUILT_IN[p.protocol].keyEnv[0]}` : ""}.`,
  );

// Claude models that take an effort setting.
const TAKES_EFFORT = /^claude-(fable|mythos|opus-5|opus-4-[5-8]|sonnet-5|sonnet-4-6|haiku-5)/;
// Claude models whose safety decline Anthropic's own API can retry on another model inside the same call.
const HAS_FALLBACK = /^claude-(fable-5|opus-5|sonnet-5-5)/;
const MAX_TOKENS: Record<Role, number> = { ingest: 64000, agent: 8000, judge: 4000 };
// A whole chapter's claims file can take many minutes to write.
const TIMEOUT_MS = 30 * 60 * 1000;

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** The xsai model and the call options for one request. All wire details live here. */
function modelForProvider(req: LlmRequest, ref: ModelRef, p: Provider, fetcher?: Fetcher): { model: LanguageModel; options: StreamTextOptions } {
  if (!providerReady(p)) throw noKey(p);
  const user: Message = { role: "user", content: req.prompt };
  // The user's own headers go last, so they can add to or replace what kworld sends (a gateway token, a different way to pass the key).
  const headers = { ...(p.bearer && p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}), ...p.headers };
  // Character decisions and rule checks are short, frequent calls: little thinking unless the world says otherwise.
  const brief = req.role !== "ingest";

  if (p.protocol === "anthropic") {
    // Only Anthropic's own address is known to take this; a gateway or another vendor's server may reject it.
    const fallback = HAS_FALLBACK.test(ref.model) && trimSlash(p.baseUrl) === BUILT_IN.anthropic.baseUrl;
    const effort = req.effort ?? (brief && TAKES_EFFORT.test(ref.model) ? "low" : undefined);
    const model = messages({
      model: ref.model,
      // The base URL is the server's root, as with Anthropic's own tools; the API lives under /v1.
      baseURL: `${trimSlash(p.baseUrl).replace(/\/v1$/, "")}/v1/`,
      fetch: fetcher,
      // A key goes in x-api-key; a token (ANTHROPIC_AUTH_TOKEN) goes in Authorization, set above.
      ...(p.bearer ? {} : { apiKey: p.apiKey }),
      ...(fallback ? { extraBody: { fallbacks: "default" } } : {}),
    });
    // The system text is the same for every chapter of an ingest, so it is worth caching; the prompt after it varies.
    const system: Message[] = req.system ? [{ role: "system", content: [{ type: "text", text: req.system, providerMetadata: { messages: { cacheControl: { type: "ephemeral" } } } }] }] : [];
    return {
      model,
      options: {
        input: [...system, user],
        headers,
        maxOutputTokens: req.maxTokens ?? MAX_TOKENS[req.role],
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(fallback ? { providerOptions: { messages: { betas: ["server-side-fallback-2026-07-01"] } } } : {}),
      },
    };
  }

  const effort = req.effort ?? (brief ? "low" : undefined);
  return {
    model: chat({ model: ref.model, baseURL: p.baseUrl, apiKey: p.apiKey, fetch: fetcher }),
    // Two optional settings: room for the reply (thinking counts as output on most servers, so a long reply
    // needs it) and the thinking effort. A server that rejects the request is asked once more without them (see `ask`).
    options: {
      input: [...(req.system ? [{ role: "system", content: req.system } as Message] : []), user],
      headers,
      maxOutputTokens: req.maxTokens ?? MAX_TOKENS[req.role],
      ...(effort ? { reasoningEffort: effort } : {}),
    },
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

function asKworldError(e: unknown, p: Provider): unknown {
  const name = `the provider "${p.id}"`;
  if (e instanceof HttpError) {
    const said = serverMessage(e.body);
    if (e.status === 401 || e.status === 403) return new KworldError("llm.bad_key", `${name} rejected the API key: ${said}`, "Check the key in the console (Settings, Providers).");
    if (e.status === 429) return new KworldError("llm.rate_limited", `${name} is rate limiting this key: ${said}`, "Wait and try again.");
    return new KworldError("llm.api_error", `${name} answered ${e.status}: ${said}`, e.status === 404 ? `Check the base URL (${p.baseUrl}) and the model name.` : undefined);
  }
  if (e instanceof XSAIError) {
    if (e.code === "network-error") return new KworldError("llm.unreachable", `cannot reach ${p.baseUrl}: ${(e.cause as Error | undefined)?.message ?? e.message}`, "Check the network and the base URL.");
    return new KworldError("llm.api_error", `${name}: ${e.message}`);
  }
  if (e instanceof DOMException && e.name === "TimeoutError") return new KworldError("llm.timeout", `${name} did not finish within ${TIMEOUT_MS / 60000} minutes`, "Send less text at a time.");
  return e;
}

/** What a call used. It stays on the error when a call fails after the model has already answered. */
export interface Spent {
  provider: string;
  model: string;
  usage: Usage;
}

async function ask(req: LlmRequest, ref: ModelRef, p: Provider, fetcher: Fetcher | undefined, retries: number): Promise<{ text: string; model: string; usage: Usage }> {
  const { model, options } = modelForProvider(req, ref, p, fetcher);
  let failures = 0;
  while (true) {
    try {
      const out = await generateText(model, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const answered = out.model ?? ref.model;
      const u = out.usage;
      const usage: Usage = { input: u?.inputTokens ?? 0, output: u?.outputTokens ?? 0, ...(u?.cacheReadInputTokens ? { cached: u.cacheReadInputTokens } : {}), ...(u?.reasoningTokens ? { reasoning: u.reasoningTokens } : {}) };
      // A declined or cut-off reply was still generated: the error carries what it used.
      const spent: Spent = { provider: p.id, model: answered, usage };
      if (out.reason === "refusal" || out.reason === "content-filter") {
        throw Object.assign(new KworldError("llm.refused", `${answered} declined this request`, "Try another model for this role, or change the text sent."), { spent });
      }
      if (out.reason === "length") {
        const used = `${usage.output} tokens${usage.reasoning ? `, ${usage.reasoning} of them thinking` : ""}`;
        throw Object.assign(new KworldError("llm.cut_off", `${answered} ran out of output room (${used})`, "Send less text at a time, or lower the thinking effort for this role."), { spent });
      }
      return { text: out.text, model: answered, usage };
    } catch (e) {
      if (e instanceof KworldError) throw e;
      // Chat-completions servers differ in the optional settings they take (a token limit above their own, an
      // effort setting they do not know). After a "bad request", ask once more with the required fields only.
      if (p.protocol === "openai" && e instanceof HttpError && e.status === 400 && (options.maxOutputTokens || options.reasoningEffort)) {
        options.maxOutputTokens = undefined;
        options.reasoningEffort = undefined;
        continue;
      }
      const attempt = failures++;
      if (attempt >= retries || !RETRYABLE(e)) throw asKworldError(e, p);
      // The server's own waiting time when it names one, else 1s, 2s, 4s...
      const wait = e instanceof HttpError ? e.headers.get("retry-after") : null;
      await Bun.sleep(wait !== null && Number.isFinite(Number(wait)) ? Math.min(Number(wait), 60) * 1000 : 1000 * 2 ** attempt);
    }
  }
}

export interface LlmOptions {
  /**
   * The providers to use: hosts, keys and headers. A program that embeds kworld passes its own here
   * (a function is called for every request, so keys can change). Left out, the user's config file is read.
   */
  providers?: ProviderMap | (() => ProviderMap);
  /** Replaces the network in tests. */
  fetch?: Fetcher;
  /** How many times a request that failed for a passing reason (rate limit, overload, network) is tried again. Default 2. */
  retries?: number;
}

/** The real client. */
export function createLlm(opts: LlmOptions = {}): LlmClient {
  return {
    async complete(req) {
      const map = typeof opts.providers === "function" ? opts.providers() : (opts.providers ?? userProviders());
      const ref = parseModelRef(req.model, map);
      const provider = resolveProvider(ref.provider, map);
      const started = Date.now();
      const out = await ask(req, ref, provider, opts.fetch, opts.retries ?? 2);
      return { ...out, provider: provider.id, ms: Date.now() - started };
    },
  };
}

export interface Budget {
  /** Most model calls. */
  maxCalls?: number;
}

export interface Spend {
  calls: number;
  /** All input tokens, cached ones included. */
  input: number;
  /** All output tokens, thinking included. */
  output: number;
  /** Of `input`, tokens the provider read from its cache. */
  cached: number;
  /** Of `output`, tokens spent on thinking. */
  reasoning: number;
}

export const noSpend = (): Spend => ({ calls: 0, input: 0, output: 0, cached: 0, reasoning: 0 });

export function addSpend(total: Spend, usage: Usage): Spend {
  total.calls++;
  total.input += usage.input;
  total.output += usage.output;
  total.cached += usage.cached ?? 0;
  total.reasoning += usage.reasoning ?? 0;
  return total;
}

/** "12,345 tokens in (10,000 cached), 678 out (200 thinking)". */
export function spendText(s: { input: number; output: number; cached?: number; reasoning?: number }): string {
  const n = (x: number) => x.toLocaleString("en-US");
  return `${n(s.input)} tokens in${s.cached ? ` (${n(s.cached)} cached)` : ""}, ${n(s.output)} out${s.reasoning ? ` (${n(s.reasoning)} thinking)` : ""}`;
}

/** Counts calls and tokens, and refuses the next call once the budget is used up. */
export function withBudget(client: LlmClient, budget: Budget = {}, onCall?: (req: LlmRequest, reply: LlmReply) => void): LlmClient & { spend: Spend } {
  const spend = noSpend();
  return {
    spend,
    async complete(req) {
      if (budget.maxCalls !== undefined && spend.calls >= budget.maxCalls) throw new KworldError("budget.exhausted", `the limit of ${budget.maxCalls} model calls is used up`, "Raise the limit, or run fewer steps.");
      let reply: LlmReply;
      try {
        reply = await client.complete(req);
      } catch (e) {
        // A call that failed after the model answered (declined, cut off) still used tokens.
        const spent = (e as { spent?: Spent }).spent;
        if (spent) addSpend(spend, spent.usage);
        else spend.calls++;
        throw e;
      }
      addSpend(spend, reply.usage);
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

/**
 * Runs the rules that a model judges. Findings are warnings in v1. Verdicts are
 * cached in judge.lock.json, keyed by rule and input, so a repeat check uses no tokens.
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
          effort: effortFor(world, "judge"),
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
