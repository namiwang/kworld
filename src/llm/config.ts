// Connections: what kworld needs to call one model. Everyone brings their own.
//
// A provider is somebody else's service (Anthropic, DeepSeek, a gateway of your company, a
// server on this computer). A connection is what a user saves to use one: the provider,
// their key for it, and one of its models. Its name says what it is, "<provider>/<model>".
// The providers in `KNOWN` need only a key; any other host gives a protocol and a base URL.
//
// A program that uses kworld as a library passes its connections to `createLlm`. The CLI
// and the console keep them in a per-user file (mode 0600), with which one is the default.
// A world may say which connection a job uses (world.yaml, `connections`) by name; it
// never holds a key or a host: worlds are shared and committed.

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

/** A connection as it is saved. */
export interface ConnectionConfig {
  /** A provider kworld knows by name. Absent for a host of your own, which gives `protocol` and `baseUrl`. */
  provider?: string;
  protocol?: Protocol;
  /** Anthropic protocol: the server's root (requests go to <baseUrl>/v1/messages). OpenAI protocol: the address that ends before /chat/completions. */
  baseUrl?: string;
  /** The model's id at that provider. */
  model: string;
  apiKey?: string;
  /** Sent with every request, after kworld's own: gateway tokens, routing or tracing headers. Values are treated as secrets. */
  headers?: Record<string, string>;
  /** Thinking effort. Without it: low for agent and judge calls, the model's own default for ingest. */
  effort?: Effort;
}

export type ConnectionMap = Record<string, ConnectionConfig>;

/** A connection ready to use. */
export interface Connection {
  name: string;
  /** The provider as messages name it: a known provider's id, or the host of the base URL. */
  provider: string;
  protocol: Protocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  headers: Record<string, string>;
  effort?: Effort;
  /** Where the key was found. */
  keyFrom: "config" | "environment" | null;
}

/** A provider kworld knows by name: picking it and giving a key is all the setup there is. */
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

export interface UserConfig {
  connections?: ConnectionMap;
  /** The connection every job uses unless a world says otherwise. Without one, the first. */
  default?: string;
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

const hostOf = (url = "") => url.replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");

/** A connection's name says what it is, so the same provider, model and effort is the same connection. */
export const connectionName = (c: ConnectionConfig) => `${c.provider ?? hostOf(c.baseUrl)}/${c.model}${c.effort ? ` (${c.effort})` : ""}`;

/** The connection used when nothing else is said: the one marked as default, else the first. */
export const defaultConnection = (config: UserConfig): string | undefined => (config.default && config.connections?.[config.default] ? config.default : Object.keys(config.connections ?? {})[0]);

/** One connection with its provider's values filled in. A saved key wins over the environment, so what the console shows is what is used. */
export function resolveConnection(name: string, map: ConnectionMap): Connection {
  const saved = map[name];
  if (!saved) throw new KworldError("llm.no_connection", `there is no connection "${name}"`, `Saved: ${Object.keys(map).join(", ") || "none"}. Add one in the console (Settings) or with \`kworld connect <provider> <model> --key -\`.`);
  const known = saved.provider ? KNOWN[saved.provider] : undefined;
  const protocol = saved.protocol ?? known?.protocol;
  const baseUrl = saved.baseUrl || known?.baseUrl;
  if ((protocol !== "anthropic" && protocol !== "openai") || !baseUrl) throw new KworldError("llm.bad_connection", `the connection "${name}" names ${saved.provider ? `the provider "${saved.provider}", which kworld does not know` : "no provider"}, and has no protocol and base URL of its own`, "Remove it and add it again.");
  const envKey = (known?.keyEnv && process.env[known.keyEnv]) || undefined;
  return { name, provider: saved.provider ?? hostOf(baseUrl), protocol, baseUrl, model: saved.model, apiKey: saved.apiKey || envKey, headers: saved.headers ?? {}, effort: saved.effort, keyFrom: saved.apiKey ? "config" : envKey ? "environment" : null };
}

/** Can a request be sent at all? A known provider that issues keys needs one; another host may not (a local server, a gateway that holds the key). */
export function connectionReady(c: Connection): boolean {
  if (c.apiKey) return true;
  const names = Object.keys(c.headers).map((h) => h.toLowerCase());
  return names.includes("authorization") || names.includes("x-api-key") || !KNOWN[c.provider]?.keyEnv;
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
