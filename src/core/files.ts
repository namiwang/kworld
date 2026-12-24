// File formats: world.yaml and claims files. Schemas are zod objects, so the same
// definitions validate files and are published as JSON Schema (`kworld schema`).

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { LineCounter, isMap, isSeq, parseDocument } from "yaml";
import { z } from "zod";
import type { Rules } from "./pack.ts";
import type { Changeset, Diagnostic } from "./types.ts";

export const FORMAT_VERSION = "0.1";

const value = z.union([z.string(), z.number(), z.boolean(), z.object({ ref: z.string() })]);
const time = z.union([z.string(), z.object({ text: z.string(), calendar: z.string().optional() })]);
const rank = z.enum(["preferred", "normal", "deprecated"]);

const entityDraft = z.strictObject({
  key: z.string().describe("Name used for this entity inside this file."),
  id: z.string().optional().describe("Stable world-wide id. Give it when the name alone is ambiguous."),
  type: z.string(),
  names: z.array(z.string()).optional().describe("Other names: courtesy names, titles, nicknames."),
  summary: z.string().optional(),
  payload: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

const claimDraft = z.strictObject({
  id: z.string().optional(),
  subject: z.string(),
  prop: z.string(),
  value: value.optional(),
  ref: z.string().optional().describe("Shorthand for value: { ref }."),
  qualifiers: z.record(z.string(), value).optional(),
  from: time.optional(),
  to: time.optional(),
  rank: rank.optional(),
  quote: z.string().optional().describe("Words copied from the source text that support the claim."),
  soft: z.boolean().optional(),
});

const effectDraft = z.strictObject({
  subject: z.string(),
  prop: z.string(),
  value: value.optional(),
  ref: z.string().optional(),
  qualifiers: z.record(z.string(), value).optional(),
  op: z.enum(["set", "add", "end"]).optional(),
});

const eventDraft = z.strictObject({
  id: z.string().optional().describe("Id local to this file, e.g. e1."),
  type: z.string(),
  title: z.string(),
  summary: z.string().optional(),
  time: time.optional().describe("The date as written in the source. Leave out when the source gives none."),
  participants: z.array(z.union([z.string(), z.strictObject({ who: z.string(), role: z.string().optional() })])).optional(),
  place: z.string().optional(),
  about: z.string().optional(),
  effects: z.array(effectDraft).optional().describe("Facts that start or stop holding because of this event."),
  quote: z.string().optional(),
});

const sourceMeta = z.strictObject({
  id: z.string(),
  kind: z.enum(["chapter", "wiki", "authored", "run"]),
  title: z.string().optional(),
  work: z.string().optional(),
  position: z.number().optional(),
  text: z.string().optional().describe("Path of the raw text, relative to the world directory."),
  url: z.string().optional(),
  license: z.string().optional(),
  revision: z.string().optional(),
  wasAttributedTo: z.string().optional(),
  wasGeneratedBy: z.string().optional(),
  generatedAt: z.string().optional(),
});

const valueKind = z.string().regex(/^(string|number|boolean|ref(:.+)?)$/).describe("string, number, boolean, ref, or ref:<Type>.");
// A word may be declared with nothing after it (`duel:`).
const word = z.strictObject({ summary: z.string().optional() }).nullable();
const rulesDraft = z
  .strictObject({
    types: z
      .record(z.string(), z.strictObject({ summary: z.string().optional(), is: z.string().optional().describe("The type this one is a kind of.") }).nullable())
      .optional()
      .describe("Entity types the world lacked."),
    eventTypes: z.record(z.string(), word).optional().describe("Event types the world lacked."),
    props: z
      .record(
        z.string(),
        z.strictObject({
          on: z.union([z.array(z.string()), z.literal("*")]).default("*").describe("Entity types the property is for; left out for any."),
          value: valueKind,
          many: z.boolean().optional().describe("True when an entity can have several values at the same time."),
          summary: z.string().optional(),
        }),
      )
      .optional()
      .describe("Properties the world lacked."),
    calendars: z.array(z.looseObject({ id: z.string(), kind: z.string() })).optional().describe("Calendars the source dates things by: { id, kind, ...what the kind needs }."),
    ways: z.array(z.strictObject({ id: z.string(), text: z.string() })).optional().describe("How this world works, one statement each. A later source replaces a statement by reusing its id."),
    actions: z
      .array(z.strictObject({ id: z.string(), summary: z.string(), params: z.record(z.string(), valueKind).optional().describe("Parameter names and the kind of value each takes."), how: z.string().describe("How the outcome is decided.") }))
      .optional()
      .describe("What characters of this world can do. A later source replaces an action by reusing its id."),
    processes: z
      .array(z.strictObject({ id: z.string(), summary: z.string(), every: z.number().positive().describe("Happens once every this many days."), how: z.string().describe("What it brings about.") }))
      .optional()
      .describe("What happens in this world by itself as time passes."),
  })
  .describe("What this source teaches about the world itself.");

export const claimsFileSchema = z.strictObject({
  kworld: z.string(),
  source: sourceMeta,
  rules: rulesDraft.optional(),
  entities: z.array(entityDraft).optional(),
  claims: z.array(claimDraft).optional(),
  events: z.array(eventDraft).optional(),
});

const effortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);
const ruleSetting = z.union([
  z.boolean(),
  z.strictObject({
    enabled: z.boolean().optional(),
    severity: z.enum(["error", "warning", "info"]).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
]);

export const worldFileSchema = z.strictObject({
  kworld: z.string(),
  id: z.string(),
  name: z.string(),
  summary: z.string().optional(),
  language: z.string().optional(),
  license: z.string().optional(),
  packs: z.array(z.string()).describe("Pack ids (built in) or paths to pack directories, in load order."),
  trust: z.array(z.string()).optional().describe("Local packs whose code this world allows to run."),
  time: z
    .strictObject({
      calendars: z.array(z.string()).describe("Calendars tried, in order, when a date names none."),
      display: z.string().optional(),
      calendarDefs: z.array(z.record(z.string(), z.unknown())).optional(),
    })
    .optional(),
  sources: z
    .strictObject({
      ranking: z.array(z.string()).optional().describe("Works or source ids, most trusted first."),
    })
    .optional(),
  rules: z.record(z.string(), ruleSetting).optional(),
  models: z
    .strictObject({
      ingest: z.string().optional(),
      agent: z.string().optional(),
      judge: z.string().optional(),
      effort: z
        .strictObject({ ingest: effortLevel.optional(), agent: effortLevel.optional(), judge: effortLevel.optional() })
        .optional()
        .describe("Thinking effort per role. Without it: low for agent and judge, the model's own default for ingest. More effort reads a text more closely and writes many more tokens."),
    })
    .optional()
    .describe('Model per role (ingest, agent, judge): a Claude model id, or "<provider>/<model>" where the provider is anthropic, openai or one the user has set up. Keys and hosts are never written here.'),
  run: z
    .strictObject({
      start: z.string().optional(),
      step: z.number().optional(),
      policy: z.string().optional(),
      actors: z.number().optional().describe("How many characters act in a run that has no scripted policy: the living ones that took part in the most events (default 5)."),
      agents: z.strictObject({ provider: z.string().describe("scripted (pack code decides) or model (a language model decides).") }).optional(),
      budget: z
        .strictObject({ maxSteps: z.number().optional(), maxModelCalls: z.number().optional().describe("Most model calls in one run (default 200).") })
        .optional(),
      view: z
        .strictObject({
          map: z.string().optional().describe("Property that links neighbouring places (default adjacentTo)."),
          owner: z.string().optional().describe("Property that says who holds a place (default holder)."),
          measure: z.string().optional().describe("Numeric property charted over a run (default strength)."),
        })
        .optional(),
    })
    .optional(),
});

export type WorldConfig = z.infer<typeof worldFileSchema>;
export type ClaimsFile = z.infer<typeof claimsFileSchema>;

export const jsonSchemas = () => ({
  "world.yaml": z.toJSONSchema(worldFileSchema),
  "claims file": z.toJSONSchema(claimsFileSchema),
});

interface Parsed<T> {
  data?: T;
  diagnostics: Diagnostic[];
  /** Line of each item in the top-level lists, by list name and index. */
  lines: Record<string, number[]>;
}

/** Parses YAML and checks it against a schema. Problems come back as diagnostics with file and line. */
export function parseYaml<T>(text: string, schema: z.ZodType<T>, file: string): Parsed<T> {
  const diagnostics: Diagnostic[] = [];
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter });
  const lines: Record<string, number[]> = {};
  for (const e of doc.errors) {
    diagnostics.push({ code: "file.syntax", severity: "error", message: e.message.split("\n")[0], file, line: e.linePos?.[0]?.line });
  }
  if (doc.errors.length) return { diagnostics, lines };

  const lineAt = (path: PropertyKey[]): number | undefined => {
    for (let n = path.length; n >= 0; n--) {
      const node = doc.getIn(path.slice(0, n) as (string | number)[], true) as { range?: [number, number, number] } | undefined;
      if (node?.range) return lineCounter.linePos(node.range[0]).line;
    }
    return undefined;
  };
  if (isMap(doc.contents)) {
    for (const pair of doc.contents.items) {
      const key = String((pair.key as { value?: unknown })?.value);
      if (isSeq(pair.value)) {
        lines[key] = pair.value.items.map((item) => {
          const r = (item as { range?: [number, number, number] }).range;
          return r ? lineCounter.linePos(r[0]).line : 0;
        });
      }
    }
  }

  const result = schema.safeParse(doc.toJS());
  if (!result.success) {
    for (const issue of result.error.issues) {
      diagnostics.push({
        code: "file.shape",
        severity: "error",
        message: `${issue.path.join(".") || "(top level)"}: ${issue.message}`,
        file,
        line: lineAt(issue.path),
        fix: "Run `kworld schema` to see the file format.",
      });
    }
    return { diagnostics, lines };
  }
  return { data: result.data, diagnostics, lines };
}

export function listFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(ext)) out.push(p);
    }
  };
  try {
    walk(dir);
  } catch {
    /* directory does not exist: no files */
  }
  return out;
}

/** Reads one claims file into a changeset. */
export function readClaimsFile(worldDir: string, path: string): { changeset?: Changeset; diagnostics: Diagnostic[] } {
  const file = relative(worldDir, path);
  const parsed = parseYaml(readFileSync(path, "utf8"), claimsFileSchema, file);
  if (!parsed.data) return { diagnostics: parsed.diagnostics };
  const d = parsed.data;
  const withLines = <T extends object>(items: T[] | undefined, key: string): (T & { line?: number })[] =>
    (items ?? []).map((item, i) => ({ ...item, line: parsed.lines[key]?.[i] }));
  return {
    diagnostics: parsed.diagnostics,
    changeset: {
      source: { ...d.source, file },
      status: d.source.kind === "authored" ? "authored" : d.source.kind === "run" ? "generated" : "source",
      entities: withLines(d.entities, "entities"),
      claims: withLines(d.claims, "claims"),
      events: withLines(d.events, "events"),
      ...(d.rules ? { rules: d.rules as Rules } : {}),
    },
  };
}
