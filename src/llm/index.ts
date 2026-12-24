// Language-model access. Code that needs a model takes an `LlmClient`, so a
// program that embeds kworld can pass its own. `createLlm` returns the real one, which
// sends each request to the provider named in the model reference, "<provider>/<model>"
// (see config.ts). A provider speaks one of two wire formats, the Anthropic Messages API
// or OpenAI chat completions, at whatever address it is given. Both go through xsai, a
// small library with one interface over several wire formats and no vendor SDK
// underneath; `modelForProvider`, `ask` and `listModels` below are the only places that
// know the wire. kworld records the tokens each call used and nothing about money: a
// gateway or tracing service in front of the provider does that better.

import { HttpError, XSAIError, generateText, type LanguageModel, type Message, type StreamTextOptions } from "@xsai/text";
import { chat } from "@xsai/text-chat";
import { messages } from "@xsai/text-messages";
import { KworldError } from "../core/types.ts";
import type { World } from "../core/world.ts";
import { KNOWN, parseModelRef, providerReady, readUserConfig, resolveProvider, userProviders, type Effort, type ModelRef, type Provider, type ProviderMap, type Role, type Usage } from "./config.ts";

export { EFFORTS, ROLES, type Effort, type Role } from "./config.ts";

export interface LlmRequest {
  role: Role;
  /** Model reference: "<provider>/<model>". */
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

/** The model a job uses in a world: the world's own choice, else the user's. */
export function modelFor(world: World, role: Role): string {
  const ref = world.config.models?.[role] ?? readUserConfig().models?.[role];
  if (!ref) throw new KworldError("llm.no_model", `no model is chosen for ${role}`, `Choose one in the console (Settings, Models) or with \`kworld setmodel ${role} <provider>/<model>\`.`);
  return ref;
}
/** The thinking effort of a job in a world, if the world or the user set one. */
export const effortFor = (world: World, role: Role): Effort | undefined => world.config.models?.effort?.[role] ?? readUserConfig().models?.effort?.[role];

const noKey = (p: Provider) =>
  new KworldError("llm.no_key", `no API key for the provider "${p.id}"`, `Set one in the console (Settings, Providers) or with \`kworld setprovider ${p.id} --key -\` (reads the key from standard input)${KNOWN[p.id]?.keyEnv ? `, or in ${KNOWN[p.id]!.keyEnv}` : ""}.`);

const MAX_TOKENS: Record<Role, number> = { ingest: 64000, agent: 8000, judge: 4000 };
// A whole chapter's claims file can take many minutes to write.
const TIMEOUT_MS = 30 * 60 * 1000;

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** The xsai model and the call options for one request. All wire details live here. */
function modelForProvider(req: LlmRequest, ref: ModelRef, p: Provider): { model: LanguageModel; options: StreamTextOptions } {
  if (!providerReady(p)) throw noKey(p);
  const user: Message = { role: "user", content: req.prompt };
  // Character decisions and questions to the judge are short, frequent calls: little thinking unless the world says otherwise.
  const effort = req.effort ?? (req.role === "ingest" ? undefined : "low");
  // Room for the reply (thinking counts as output) and the thinking effort. Not every server takes both:
  // one that rejects the request is asked once more without what it may not know (see `ask`).
  // The user's own headers can add to or replace what is sent (a gateway token, a different way to pass the key).
  const options = { headers: p.headers, maxOutputTokens: req.maxTokens ?? MAX_TOKENS[req.role], ...(effort ? { reasoningEffort: effort } : {}) };

  if (p.protocol === "anthropic") {
    // The system text is the same for every chapter of an ingest, so it is worth caching; the prompt after it varies.
    const system: Message[] = req.system ? [{ role: "system", content: [{ type: "text", text: req.system, providerMetadata: { messages: { cacheControl: { type: "ephemeral" } } } }] }] : [];
    // The base URL is the server's root, as with Anthropic's own tools; the API lives under /v1.
    // Anthropic answers a call that comes straight from a web page only when this header is sent; elsewhere it changes nothing.
    const headers = { "anthropic-dangerous-direct-browser-access": "true", ...p.headers };
    return { model: messages({ model: ref.model, baseURL: `${trimSlash(p.baseUrl).replace(/\/v1$/, "")}/v1/`, apiKey: p.apiKey }), options: { ...options, headers, input: [...system, user] } };
  }
  return { model: chat({ model: ref.model, baseURL: p.baseUrl, apiKey: p.apiKey }), options: { ...options, input: [...(req.system ? [{ role: "system", content: req.system } as Message] : []), user] } };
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

/** What a refusal by status means, in the server's own words. */
function statusError(status: number, body: string, p: Provider): KworldError {
  const name = `the provider "${p.id}"`;
  const said = serverMessage(body);
  if (status === 401 || status === 403) return new KworldError("llm.bad_key", `${name} rejected the API key: ${said}`, "Check the key in the console (Settings, Providers).");
  if (status === 429) return new KworldError("llm.rate_limited", `${name} is rate limiting this key: ${said}`, "Wait and try again.");
  return new KworldError("llm.api_error", `${name} answered ${status}: ${said}`, status === 404 ? `Check the base URL (${p.baseUrl}) and the model name.` : undefined);
}

// The published page calls the host straight from the browser, which only works when the host allows it.
const unreachable = (p: Provider, why: string) =>
  new KworldError("llm.unreachable", `cannot reach ${p.baseUrl}: ${why}`, typeof document === "undefined" ? "Check the network and the base URL." : `Check the base URL. This page calls the host straight from your browser, so the host must accept calls from a web page.${KNOWN[p.id]?.web ? ` ${KNOWN[p.id]!.web}` : ""}`);

function asKworldError(e: unknown, p: Provider): unknown {
  if (e instanceof HttpError) return statusError(e.status, e.body, p);
  if (e instanceof XSAIError) {
    if (e.code === "network-error") return unreachable(p, (e.cause as Error | undefined)?.message ?? e.message);
    return new KworldError("llm.api_error", `the provider "${p.id}": ${e.message}`);
  }
  if (e instanceof DOMException && e.name === "TimeoutError") return new KworldError("llm.timeout", `the provider "${p.id}" did not finish within ${TIMEOUT_MS / 60000} minutes`, "Send less text at a time.");
  return e;
}

/** The model ids a provider offers, as its own list says. */
export async function listModels(p: Provider): Promise<string[]> {
  if (!providerReady(p)) throw noKey(p);
  const anthropic = p.protocol === "anthropic";
  const url = anthropic ? `${trimSlash(p.baseUrl).replace(/\/v1$/, "")}/v1/models?limit=1000` : `${trimSlash(p.baseUrl)}/models`;
  const auth: Record<string, string> = anthropic ? { "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true", ...(p.apiKey ? { "x-api-key": p.apiKey } : {}) } : p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {};
  let res: Response;
  try {
    res = await fetch(url, { headers: { ...auth, ...p.headers }, signal: AbortSignal.timeout(30000) });
  } catch (e) {
    throw unreachable(p, (e as Error).message);
  }
  const body = await res.text();
  if (!res.ok) throw statusError(res.status, body, p);
  try {
    // Most hosts answer { data: [{ id }] }; some answer the list itself.
    const parsed = JSON.parse(body);
    const list: unknown[] = Array.isArray(parsed) ? parsed : (parsed.data ?? parsed.models ?? []);
    return list.map((m) => String((m as { id?: unknown })?.id ?? "").replace(/^models\//, "")).filter(Boolean).sort();
  } catch {
    throw new KworldError("llm.api_error", `the provider "${p.id}" did not answer ${url} with a list of models`, "Type the model's id by hand.");
  }
}

/** What a call used. It stays on the error when a call fails after the model has already answered. */
export interface Spent {
  provider: string;
  model: string;
  usage: Usage;
}

/** Providers and models that turned out not to take the optional settings. Later calls leave them out from the start. */
const plain = new Set<string>();

async function ask(req: LlmRequest, ref: ModelRef, p: Provider, retries: number): Promise<{ text: string; model: string; usage: Usage }> {
  const { model, options } = modelForProvider(req, ref, p);
  const key = `${p.id}/${ref.model}`;
  // The Messages API needs its token limit; chat completions can do without.
  const strip = () => {
    options.reasoningEffort = undefined;
    if (p.protocol === "openai") options.maxOutputTokens = undefined;
  };
  if (plain.has(key)) strip();
  let stripped = false;
  let failures = 0;
  while (true) {
    try {
      const out = await generateText(model, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (stripped) plain.add(key);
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
      // Servers differ in the optional settings they take (an effort setting they do not know, a token limit above
      // their own). After a "bad request", ask once more without them.
      if (e instanceof HttpError && e.status === 400 && !stripped && !plain.has(key)) {
        strip();
        stripped = true;
        continue;
      }
      const attempt = failures++;
      if (attempt >= retries || !RETRYABLE(e)) throw asKworldError(e, p);
      // The server's own waiting time when it names one, else 1s, 2s, 4s...
      const wait = e instanceof HttpError ? e.headers.get("retry-after") : null;
      await new Promise((done) => setTimeout(done, wait !== null && Number.isFinite(Number(wait)) ? Math.min(Number(wait), 60) * 1000 : 1000 * 2 ** attempt));
    }
  }
}

export interface LlmOptions {
  /**
   * The providers to use: hosts, keys and headers. A program that embeds kworld passes its own here
   * (a function is called for every request, so keys can change). Left out, the user's config file is read.
   */
  providers?: ProviderMap | (() => ProviderMap);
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
      const out = await ask(req, ref, provider, opts.retries ?? 2);
      return { ...out, provider: provider.id, ms: Date.now() - started };
    },
  };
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

/** "12,345 tokens in (10,000 cached), 678 out (200 thinking)". */
export function spendText(s: { input: number; output: number; cached?: number; reasoning?: number }): string {
  const n = (x: number) => x.toLocaleString("en-US");
  return `${n(s.input)} tokens in${s.cached ? ` (${n(s.cached)} cached)` : ""}, ${n(s.output)} out${s.reasoning ? ` (${n(s.reasoning)} thinking)` : ""}`;
}

/** Counts calls and tokens, and refuses the next call once `maxCalls` are used up. */
export function withBudget(client: LlmClient, maxCalls?: number): LlmClient & { spend: Spend } {
  const spend: Spend = { calls: 0, input: 0, output: 0, cached: 0, reasoning: 0 };
  const add = (usage: Usage) => {
    spend.calls++;
    spend.input += usage.input;
    spend.output += usage.output;
    spend.cached += usage.cached ?? 0;
    spend.reasoning += usage.reasoning ?? 0;
  };
  return {
    spend,
    async complete(req) {
      if (maxCalls !== undefined && spend.calls >= maxCalls) throw new KworldError("budget.exhausted", `the limit of ${maxCalls} model calls is used up`, "Raise the limit, or run fewer steps.");
      let reply: LlmReply;
      try {
        reply = await client.complete(req);
      } catch (e) {
        // A call that failed after the model answered (declined, cut off) still used tokens.
        const spent = (e as { spent?: Spent }).spent;
        if (spent) add(spent.usage);
        else spend.calls++;
        throw e;
      }
      add(reply.usage);
      return reply;
    },
  };
}
