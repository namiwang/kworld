// Model providers and model choices: which servers kworld can send model requests to,
// with what key, and which model does each job. Everyone brings their own. A provider is
// a name, a wire protocol, a base URL, a key and optional extra headers, so any host
// works: a vendor's API, a company gateway, a logging proxy, a local server.
//
// The hosts in `KNOWN` need only a key. Any other host can be added under a name of the
// user's choice.
//
// A program that uses kworld as a library passes its providers to `createLlm`. The CLI and
// the console read providers and the user's own model choices from a per-user file (mode
// 0600). A world may choose its own model for a job (world.yaml, `models`); it names a
// provider and never holds a key or a host: worlds are shared and committed.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { KworldError } from "../core/types.ts";

/** The wire format a server speaks: the Anthropic Messages API, or OpenAI chat completions. */
export type Protocol = "anthropic" | "openai";
export const PROTOCOLS: Protocol[] = ["anthropic", "openai"];

/** The jobs a model does. */
export type Role = "ingest" | "agent" | "judge";
export const ROLES: Role[] = ["ingest", "agent", "judge"];

/** How much the model thinks before it answers. More thinking reads a text more closely and writes many more tokens. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/** A provider as the user writes it down. */
export interface ProviderConfig {
  /** Needed for a host of your own; a known host has its own. */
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
}

/** A host kworld knows by name: picking it and giving a key is all the setup there is. */
export interface KnownProvider {
  name: string;
  protocol: Protocol;
  baseUrl: string;
  /** The environment variable its key is usually kept in. Absent for a server on this computer, which needs none. */
  keyEnv?: string;
  /** The page where a key is made. */
  keys?: string;
  /** What the host needs before it answers a call that comes from a web page. */
  web?: string;
}

// Every address here answered on 2026-12-24, and every remote one accepted a call from a web page.
export const KNOWN: Record<string, KnownProvider> = {
  anthropic: { name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com", keyEnv: "ANTHROPIC_API_KEY", keys: "https://platform.claude.com/settings/keys" },
  openai: { name: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", keys: "https://platform.openai.com/api-keys" },
  google: { name: "Google Gemini", protocol: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyEnv: "GEMINI_API_KEY", keys: "https://aistudio.google.com/apikey" },
  openrouter: { name: "OpenRouter", protocol: "openai", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", keys: "https://openrouter.ai/settings/keys" },
  deepseek: { name: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com", keyEnv: "DEEPSEEK_API_KEY", keys: "https://platform.deepseek.com/api_keys" },
  moonshot: { name: "Moonshot AI (Kimi)", protocol: "openai", baseUrl: "https://api.moonshot.ai/v1", keyEnv: "MOONSHOT_API_KEY", keys: "https://platform.kimi.ai/console/api-keys" },
  "moonshot-cn": { name: "Moonshot AI (Kimi), China", protocol: "openai", baseUrl: "https://api.moonshot.cn/v1", keyEnv: "MOONSHOT_API_KEY", keys: "https://platform.kimi.com/console/api-keys" },
  siliconflow: { name: "SiliconFlow", protocol: "openai", baseUrl: "https://api.siliconflow.com/v1", keyEnv: "SILICONFLOW_API_KEY", keys: "https://cloud.siliconflow.com/account/ak" },
  "siliconflow-cn": { name: "SiliconFlow, China", protocol: "openai", baseUrl: "https://api.siliconflow.cn/v1", keyEnv: "SILICONFLOW_CN_API_KEY", keys: "https://cloud.siliconflow.cn/account/ak" },
  alibaba: { name: "Alibaba Model Studio", protocol: "openai", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", keyEnv: "DASHSCOPE_API_KEY", keys: "https://modelstudio.console.alibabacloud.com/" },
  "alibaba-cn": { name: "Alibaba Model Studio, China", protocol: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", keyEnv: "DASHSCOPE_API_KEY", keys: "https://bailian.console.aliyun.com/" },
  volcengine: { name: "Volcengine Ark (Doubao)", protocol: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", keyEnv: "ARK_API_KEY", keys: "https://console.volcengine.com/ark" },
  groq: { name: "Groq", protocol: "openai", baseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY", keys: "https://console.groq.com/keys" },
  mistral: { name: "Mistral", protocol: "openai", baseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY", keys: "https://console.mistral.ai/api-keys" },
  xai: { name: "xAI (Grok)", protocol: "openai", baseUrl: "https://api.x.ai/v1", keyEnv: "XAI_API_KEY", keys: "https://console.x.ai/" },
  ollama: { name: "Ollama, on this computer", protocol: "openai", baseUrl: "http://localhost:11434/v1", web: "Ollama answers a web page only when it was started with OLLAMA_ORIGINS set to this page's address." },
  lmstudio: { name: "LM Studio, on this computer", protocol: "openai", baseUrl: "http://localhost:1234/v1", web: "Turn on CORS in LM Studio's server settings so that it answers a web page." },
};

/** A provider name is part of a model reference ("<provider>/<model>"), so it is one plain word. */
export const PROVIDER_ID = /^[a-z][a-z0-9_-]*$/;

export interface UserConfig {
  providers?: ProviderMap;
  /** The user's model for each job as "<provider>/<model>", and how much each thinks. A world can choose its own. */
  models?: Partial<Record<Role, string>> & { effort?: Partial<Record<Role, Effort>> };
}

export const configPath = () => join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "kworld", "config.json");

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

/** The providers that are set up: those saved, and the known ones whose key is in the environment. */
export const providerIds = (map: ProviderMap): string[] => [...new Set([...Object.keys(map), ...Object.entries(KNOWN).filter(([, k]) => k.keyEnv && process.env[k.keyEnv]).map(([id]) => id)])];

const unknownProvider = (id: string, message: string, map: ProviderMap) =>
  new KworldError("llm.unknown_provider", message, `Set up: ${providerIds(map).join(", ") || "none"}. Known by name: ${Object.keys(KNOWN).join(", ")}. Add one in the console (Settings, Providers) or with \`kworld setprovider ${id} --protocol openai --url <base url> --key -\`.`);

/** One provider with its defaults filled in. A saved value wins over the environment, so what the console shows is what is used. */
export function resolveProvider(id: string, map: ProviderMap): Provider {
  const saved = map[id];
  const known = KNOWN[id];
  if (!saved && !known) throw unknownProvider(id, `no provider "${id}" is set up`, map);
  const protocol = saved?.protocol ?? known?.protocol;
  if (protocol !== "anthropic" && protocol !== "openai") throw new KworldError("llm.bad_provider", `provider "${id}" has no protocol`, "Set it to anthropic (Messages API) or openai (chat completions).");
  const baseUrl = saved?.baseUrl || known?.baseUrl;
  if (!baseUrl) throw new KworldError("llm.bad_provider", `provider "${id}" has no base URL`, `Set one: \`kworld setprovider ${id} --url <base url>\`.`);
  const envKey = (known?.keyEnv && process.env[known.keyEnv]) || undefined;
  return { id, protocol, baseUrl, apiKey: saved?.apiKey || envKey, headers: saved?.headers ?? {}, keyFrom: saved?.apiKey ? "config" : envKey ? "environment" : null };
}

/** Can a request be sent at all? A known host at its own address needs a key; another host may not (a local server, a gateway that holds the key). */
export function providerReady(p: Provider): boolean {
  if (p.apiKey) return true;
  const names = Object.keys(p.headers).map((h) => h.toLowerCase());
  if (names.includes("authorization") || names.includes("x-api-key")) return true;
  const known = KNOWN[p.id];
  return !(known?.keyEnv && p.baseUrl.replace(/\/+$/, "") === known.baseUrl);
}

export interface ModelRef {
  provider: string;
  model: string;
}

/** A model is written "<provider>/<model>". The model id may itself hold slashes ("gateway/vendor/model"): only the first part is the provider. */
export function parseModelRef(ref: string, map: ProviderMap): ModelRef {
  const cut = ref.indexOf("/");
  if (cut <= 0 || cut === ref.length - 1) throw new KworldError("llm.bad_model", `"${ref}" does not say which provider the model is at`, "Write a model as <provider>/<model>.");
  const head = ref.slice(0, cut);
  if (!map[head] && !KNOWN[head]) throw unknownProvider(head, `"${ref}" names the provider "${head}", which is not set up`, map);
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
