// Model providers: which servers kworld can send model requests to, and with
// what key. Everyone brings their own: a provider is a name, a wire protocol, a
// base URL, a key and optional extra headers, so any host works: the vendor's
// API, a company gateway, a logging proxy, a local server.
//
// Two providers exist without setup, `anthropic` and `openai`, at the vendors'
// own addresses and with keys from the usual environment variables. Any number
// of others can be added under a name of the user's choice.
//
// A program that uses kworld as a library passes its providers to `createLlm`.
// The CLI and the console read them from a per-user file (mode 0600). Keys and
// header values are never read from or written to a world: worlds are shared and
// committed.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { KworldError } from "../core/types.ts";

/** The wire format a server speaks: the Anthropic Messages API, or OpenAI chat completions. */
export type Protocol = "anthropic" | "openai";
export const PROTOCOLS: Protocol[] = ["anthropic", "openai"];

/** A provider as the user writes it down. */
export interface ProviderConfig {
  /** Needed for a provider of your own; `anthropic` and `openai` have theirs. */
  protocol?: Protocol;
  /** Anthropic protocol: the server's root (requests go to <baseUrl>/v1/messages). OpenAI protocol: the address that ends before /chat/completions. */
  baseUrl?: string;
  apiKey?: string;
  /** Sent with every request, after kworld's own: gateway tokens, routing or tracing headers. Values are treated as secrets. */
  headers?: Record<string, string>;
}

export type ProviderMap = Record<string, ProviderConfig>;

/** A provider ready to use. */
export interface Provider {
  id: string;
  protocol: Protocol;
  baseUrl: string;
  apiKey?: string;
  headers: Record<string, string>;
  /** Where the key was found. */
  keyFrom: "config" | "environment" | null;
  /** The key is a token to send as `Authorization: Bearer` (it came from ANTHROPIC_AUTH_TOKEN). */
  bearer?: boolean;
}

/** The two providers that exist without setup. */
export const BUILT_IN: Record<Protocol, { baseUrl: string; keyEnv: string[]; urlEnv: string }> = {
  anthropic: { baseUrl: "https://api.anthropic.com", keyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], urlEnv: "ANTHROPIC_BASE_URL" },
  openai: { baseUrl: "https://api.openai.com/v1", keyEnv: ["OPENAI_API_KEY"], urlEnv: "OPENAI_BASE_URL" },
};
const isBuiltIn = (id: string): id is Protocol => id === "anthropic" || id === "openai";

/** A provider name is part of a model reference ("<provider>/<model>"), so it is one plain word. */
export const PROVIDER_ID = /^[a-z][a-z0-9_-]*$/;

export interface UserConfig {
  providers?: ProviderMap;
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

/** Where providers come from when a caller does not pass its own: the user's file. */
export const userProviders = (): ProviderMap => readUserConfig().providers ?? {};

/** The names that can be used in a model reference: the built-in two and the configured ones. */
export const providerIds = (map: ProviderMap): string[] => [...new Set(["anthropic", "openai", ...Object.keys(map)])];

/**
 * One provider with its defaults filled in. A configured value wins over the environment, so what the
 * lab shows is what is used; the environment is only looked at for the two built-in providers.
 */
export function resolveProvider(id: string, map: ProviderMap): Provider {
  const saved = map[id];
  if (!saved && !isBuiltIn(id)) {
    throw new KworldError("llm.unknown_provider", `no provider "${id}" is set up`, `Known providers: ${providerIds(map).join(", ")}. Add one in the console (Settings, Providers) or with \`kworld setprovider ${id} --protocol openai --url <base url> --key -\`.`);
  }
  const protocol = saved?.protocol ?? (isBuiltIn(id) ? id : undefined);
  if (protocol !== "anthropic" && protocol !== "openai") throw new KworldError("llm.bad_provider", `provider "${id}" has no protocol`, "Set it to anthropic (Messages API) or openai (chat completions).");
  const base = isBuiltIn(id) ? BUILT_IN[id] : undefined;
  const envName = base?.keyEnv.find((name) => process.env[name]);
  const envKey = envName ? process.env[envName] : undefined;
  const baseUrl = saved?.baseUrl || (base ? process.env[base.urlEnv] || base.baseUrl : "");
  if (!baseUrl) throw new KworldError("llm.bad_provider", `provider "${id}" has no base URL`, `Set one: \`kworld setprovider ${id} --url <base url>\`.`);
  return {
    id,
    protocol,
    baseUrl,
    apiKey: saved?.apiKey || envKey,
    headers: saved?.headers ?? {},
    keyFrom: saved?.apiKey ? "config" : envKey ? "environment" : null,
    bearer: !saved?.apiKey && envName === "ANTHROPIC_AUTH_TOKEN",
  };
}

/** Can a request be sent at all? The vendors' own addresses need a key; another host may not (a local server, a gateway that holds the key). */
export function providerReady(p: Provider): boolean {
  if (p.apiKey) return true;
  const names = Object.keys(p.headers).map((h) => h.toLowerCase());
  if (names.includes("authorization") || names.includes("x-api-key")) return true;
  return p.baseUrl.replace(/\/+$/, "") !== BUILT_IN[p.protocol].baseUrl;
}

export interface ModelRef {
  provider: string;
  model: string;
}

/**
 * "<provider>/<model>" names a provider; a name without a slash is an Anthropic model.
 * A model id may itself hold slashes ("gateway/vendor/model"): only the first part is the provider.
 */
export function parseModelRef(ref: string, map: ProviderMap): ModelRef {
  const cut = ref.indexOf("/");
  if (cut < 0) return { provider: "anthropic", model: ref };
  const head = ref.slice(0, cut);
  if (!providerIds(map).includes(head)) {
    throw new KworldError("llm.unknown_provider", `"${ref}" names the provider "${head}", which is not set up`, `Known providers: ${providerIds(map).join(", ")}. Add one in the console (Settings, Providers) or with \`kworld setprovider ${head} --protocol openai --url <base url> --key -\`.`);
  }
  return { provider: head, model: ref.slice(cut + 1) };
}

export interface Usage {
  /** All input tokens, including those read from the provider's cache. */
  input: number;
  /** All output tokens, including those spent on thinking. */
  output: number;
  /** Of `input`, the tokens read from the cache. Absent when the provider does not say. */
  cached?: number;
  /** Of `output`, the tokens spent on thinking. Absent when the provider does not say. */
  reasoning?: number;
}
