// Where model credentials live. Keys are never read from or written to a world:
// worlds are shared and committed. A key comes from the environment or from a
// per-user file outside any world (mode 0600).

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { KworldError } from "../core/types.ts";

export type ProviderId = "anthropic" | "openai";

export const PROVIDERS: Record<ProviderId, { name: string; keyEnv: string[]; urlEnv: string; defaultUrl: string; note: string }> = {
  anthropic: {
    name: "Anthropic",
    keyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    urlEnv: "ANTHROPIC_BASE_URL",
    defaultUrl: "https://api.anthropic.com",
    note: "Claude models, through the Messages API.",
  },
  openai: {
    name: "OpenAI-compatible",
    keyEnv: ["OPENAI_API_KEY"],
    urlEnv: "OPENAI_BASE_URL",
    defaultUrl: "https://api.openai.com/v1",
    note: "Any server that speaks the chat completions API, including local ones. Set the base URL for anything other than OpenAI.",
  },
};

/** US dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
  /** Input tokens read from the provider's cache; a tenth of `input` when not given. */
  cached?: number;
}

export interface UserConfig {
  providers?: Partial<Record<ProviderId, { apiKey?: string; baseUrl?: string }>>;
  /** Prices for models kworld has no list price for, by model id as the provider reports it. They win over the built-in list. */
  prices?: Record<string, Price>;
}

export const configPath = () => process.env.KWORLD_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "kworld", "config.json");

export function readUserConfig(): UserConfig {
  const path = configPath();
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as UserConfig;
  } catch {
    throw new KworldError("config.unreadable", `${path} is not valid JSON`, "Fix or delete the file.");
  }
}

export function writeUserConfig(config: UserConfig) {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export interface Credentials {
  apiKey?: string;
  baseUrl: string;
  /** Where the key was found. */
  from: "user config" | "environment" | null;
  /** The key is a token to send as `Authorization: Bearer` (it came from ANTHROPIC_AUTH_TOKEN). */
  bearer?: boolean;
}

/** The saved key wins over the environment, so what the lab shows is what is used. */
export function credentials(provider: ProviderId): Credentials {
  const saved = readUserConfig().providers?.[provider] ?? {};
  const spec = PROVIDERS[provider];
  const envName = spec.keyEnv.find((name) => process.env[name]);
  const envKey = envName ? process.env[envName] : undefined;
  return {
    apiKey: saved.apiKey || envKey,
    baseUrl: saved.baseUrl || process.env[spec.urlEnv] || spec.defaultUrl,
    from: saved.apiKey ? "user config" : envKey ? "environment" : null,
    bearer: !saved.apiKey && envName === "ANTHROPIC_AUTH_TOKEN",
  };
}

export interface ModelRef {
  provider: ProviderId;
  model: string;
}

/** "openai/gpt-x" names a provider; a bare name is an Anthropic model. */
export function parseModelRef(ref: string): ModelRef {
  const cut = ref.indexOf("/");
  const head = cut > 0 ? ref.slice(0, cut) : "";
  if (head === "anthropic" || head === "openai") return { provider: head, model: ref.slice(cut + 1) };
  return { provider: "anthropic", model: ref };
}

/** US dollars per million tokens (input, output, cached input), for the cost shown next to a call. Unknown models show tokens only. */
const PRICES: [RegExp, number, number, number?][] = [
  [/^claude-fable-5-2|^claude-mythos-5-2/, 8, 40, 0.2],
  [/^claude-fable-5|^claude-mythos-5/, 10, 50],
  [/^claude-opus-5-5/, 4, 20, 0.2],
  [/^claude-opus-(5|4-[5-8])/, 5, 25],
  [/^claude-sonnet-5-5/, 2, 10, 0.1],
  [/^claude-sonnet-5/, 2, 10],
  [/^claude-sonnet-4/, 3, 15],
  [/^claude-haiku-5-5/, 0.1, 0.5],
  [/^claude-haiku-4-5/, 1, 5],
];

/** A model's price: the user's own entry first (with or without the provider prefix), then the built-in list. */
export const priceOf = (model: string): Price | null => {
  const own = readUserConfig().prices ?? {};
  const bare = model.replace(/^(anthropic|openai)\//, "");
  const mine = own[model] ?? own[bare];
  if (mine) return mine;
  const row = PRICES.find(([re]) => re.test(bare));
  return row ? { input: row[1], output: row[2], ...(row[3] === undefined ? {} : { cached: row[3] }) } : null;
};

export interface Usage {
  /** All input tokens, including those read from the provider's cache. */
  input: number;
  /** All output tokens, including those spent on thinking. */
  output: number;
  /** Of `input`, the tokens read from the cache (cheaper). Absent when the provider does not say. */
  cached?: number;
  /** Of `output`, the tokens spent on thinking. Absent when the provider does not say. */
  reasoning?: number;
}

/**
 * Cost in US dollars, or null when the model's price is not known. An estimate from list prices:
 * cached input counts at its lower price; the surcharge some providers add for writing to the cache does not count.
 */
export function costOf(model: string, usage: Usage): number | null {
  const price = priceOf(model);
  if (!price) return null;
  const cached = Math.min(usage.cached ?? 0, usage.input);
  return ((usage.input - cached) * price.input + cached * (price.cached ?? price.input / 10) + usage.output * price.output) / 1e6;
}
