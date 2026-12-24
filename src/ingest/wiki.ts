// Wiki ingest by code: fetch a MediaWiki page, read its infobox and links, and
// write a claims file. What each infobox field means is declared as data in the
// world's ingest.yaml, so a new wiki needs a mapping, not new code. A model is
// asked only to settle what a page leaves open (resolve.ts).

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYamlText, stringify } from "yaml";
import { z } from "zod";
import { checkWorld, hasErrors, sourceReport } from "../core/check.ts";
import { FORMAT_VERSION, type ClaimsFile } from "../core/files.ts";
import { appendJournal, type Decision, type JournalStep } from "../core/journal.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import { withBudget, type LlmClient, type Spend } from "../llm/index.ts";
import { resolveSources, type ResolveResult } from "./resolve.ts";

const fieldSpec = z.strictObject({
  prop: z.string().optional().describe("Property the field becomes."),
  kind: z.enum(["text", "refs", "names"]).optional().describe("refs: one claim per link; text: one claim per line of text; names: each line is another name of the entity."),
  many: z.boolean().optional(),
  event: z.string().optional().describe("Make a timeline event of this type from the first year in the field."),
  title: z.string().optional().describe("Title of that event; {name} is the page title."),
  effect: z.strictObject({ prop: z.string(), value: z.union([z.string(), z.number(), z.boolean()]) }).optional().describe("What that event changes on the page's entity."),
});

const wikiConfigSchema = z.strictObject({
  site: z.strictObject({
    id: z.string().describe("Work id, also the folder name under sources/ and claims/."),
    api: z.string(),
    page: z.string().describe("Base URL of a page; the title is appended."),
    license: z.string(),
  }),
  infoboxes: z.record(z.string(), z.strictObject({ type: z.string(), event: z.string().optional(), date: z.string().optional() })),
  fields: z.record(z.string(), fieldSpec).describe("Keyed by field name, or by `<infobox kind>.<field>` when a field means different things in different infoboxes."),
  ignore: z.array(z.string()).optional(),
  start: z.array(z.string()).optional().describe("Page titles to begin with. The console offers them until they are in the world."),
});
type WikiConfig = z.infer<typeof wikiConfigSchema>;

function loadWikiConfig(worldDir: string): WikiConfig {
  const path = join(worldDir, "ingest.yaml");
  if (!existsSync(path)) throw new KworldError("ingest.no_config", `no ingest.yaml in ${worldDir}`, "Wiki ingest needs a mapping from infobox fields to properties. See worlds/fallout4/ingest.yaml.");
  const parsed = wikiConfigSchema.safeParse(parseYamlText(readFileSync(path, "utf8"))?.wiki);
  if (!parsed.success) throw new KworldError("ingest.bad_config", `ingest.yaml: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

/** The pages the mapping names to begin with that are not in the world yet. None when the world has no mapping. */
export function pagesToStart(world: World): string[] {
  if (!existsSync(join(world.dir, "ingest.yaml"))) return [];
  const cfg = loadWikiConfig(world.dir);
  return (cfg.start ?? []).filter((title) => !world.sources.has(`${cfg.site.id}/${slug(title)}`));
}

interface WikiPage {
  title: string;
  wikitext: string;
  revision?: string;
  redirectedFrom?: string;
}

async function fetchWikiPage(cfg: WikiConfig, title: string): Promise<WikiPage> {
  // `origin=*` makes the wiki answer a web page too. A page cannot name itself, so only a program sends User-Agent.
  const url = `${cfg.site.api}?action=query&prop=revisions&rvprop=content%7Cids&rvslots=main&redirects=1&format=json&formatversion=2&origin=*&titles=${encodeURIComponent(title)}`;
  const res = await fetch(url, typeof document === "undefined" ? { headers: { "User-Agent": "kworld/0.1" } } : {});
  if (!res.ok) throw new KworldError("ingest.fetch_failed", `${cfg.site.api} answered ${res.status} for "${title}"`);
  const json = (await res.json()) as { query?: { pages?: { title: string; missing?: boolean; revisions?: { revid: number; slots: { main: { content: string } } }[] }[]; redirects?: { from: string; to: string }[] } };
  const page = json.query?.pages?.[0];
  if (!page || page.missing || !page.revisions?.length) throw new KworldError("ingest.page_missing", `the wiki has no page "${title}"`);
  return {
    title: page.title,
    wikitext: page.revisions[0].slots.main.content,
    revision: String(page.revisions[0].revid),
    redirectedFrom: json.query?.redirects?.[0]?.from,
  };
}

export const slug = (title: string) => title.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// ---------------------------------------------------------------- wikitext

/** Splits `s` at top-level `sep`, treating {{..}}, [[..]] and <ref>..</ref> as opaque. */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith("{{", i) || s.startsWith("[[", i)) {
      depth++;
      i++;
    } else if (s.startsWith("}}", i) || s.startsWith("]]", i)) {
      depth = Math.max(0, depth - 1);
      i++;
    } else if (s.startsWith("<ref", i)) {
      const selfClose = s.indexOf("/>", i);
      const open = s.indexOf(">", i);
      const close = s.indexOf("</ref>", i);
      if (selfClose >= 0 && selfClose < open + 1) i = selfClose + 1;
      else if (close >= 0) i = close + 5;
    } else if (depth === 0 && s[i] === sep) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

/** Finds the first `{{Infobox ...}}` and returns its kind and raw `name = value` fields. */
function parseInfobox(wikitext: string): { kind: string; fields: Map<string, string>; end: number } | null {
  const m = wikitext.match(/\{\{\s*Infobox[ _]+/i);
  if (!m || m.index === undefined) return null;
  let depth = 0;
  let end = -1;
  for (let i = m.index; i < wikitext.length; i++) {
    if (wikitext.startsWith("{{", i)) {
      depth++;
      i++;
    } else if (wikitext.startsWith("}}", i)) {
      depth--;
      i++;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  const parts = splitTop(wikitext.slice(m.index + 2, end - 2), "|");
  const kind = parts[0].replace(/^\s*Infobox[ _]+/i, "").trim().toLowerCase();
  const fields = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (name && value) fields.set(name, value);
  }
  return { kind, fields, end };
}

interface CleanItem {
  text: string;
  links: string[];
  /** Text in trailing brackets, e.g. "formerly" or "2282-2288". */
  note?: string;
}

const linkTarget = (t: string) => t.split("#")[0].replace(/_/g, " ").trim();

/** Turns wikitext into plain text and collects link targets. */
function cleanWikitext(raw: string): { text: string; links: string[] } {
  const links: string[] = [];
  let s = raw
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref[^>]*\/>/g, "")
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/g, "");
  // Templates, innermost first. Tooltip keeps its visible text; others are dropped.
  for (let i = 0; i < 20 && /\{\{[^{}]*\}\}/.test(s); i++) {
    s = s.replace(/\{\{([^{}]*)\}\}/g, (_, body: string) => {
      const parts = body.split("|");
      const name = parts[0].trim().toLowerCase();
      if (name === "tooltip" || name === "small" || name === "nowrap") return parts[1] ?? "";
      return "";
    });
  }
  s = s.replace(/\[\[(?:File|Image|Category):[^\]]*\]\]/gi, "");
  s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_, target: string, label?: string) => {
    const t = linkTarget(target);
    if (t && !target.startsWith("#")) links.push(t);
    return label ?? target;
  });
  s = s
    .replace(/\[https?:\/\/\S+\s+([^\]]+)\]/g, "$1")
    .replace(/'{2,}/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  return { text: s, links: [...new Set(links)] };
}

/** Splits a field value into its lines (<br>, <hr>, list markers) and cleans each one. */
function fieldItems(raw: string): CleanItem[] {
  const pieces = raw
    .replace(/<ref[^>]*\/>/g, "")
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/g, "")
    .split(/<br\s*\/?>|<hr\s*\/?>|\n\s*[*:#]+|\n/i);
  const items: CleanItem[] = [];
  for (const piece of pieces) {
    const { text, links } = cleanWikitext(piece.replace(/^\s*[*:#]+/, ""));
    if (!text) continue;
    const note = text.match(/\(([^()]*)\)\s*$/)?.[1];
    items.push({ text: note ? text.replace(/\s*\([^()]*\)\s*$/, "").trim() || text : text, links, note });
  }
  return items;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** Reads the first date in English text and returns it in EDTF, or undefined. */
function toEdtf(text: string): string | undefined {
  const full = text.match(/([A-Z][a-z]+)\s+(\d{1,2}),?\s+(\d{4})/);
  if (full && MONTHS.includes(full[1].toLowerCase())) {
    return `${full[3]}-${String(MONTHS.indexOf(full[1].toLowerCase()) + 1).padStart(2, "0")}-${full[2].padStart(2, "0")}`;
  }
  return text.match(/\b(\d{4})\b/)?.[1];
}

/** The first paragraph of prose after the infobox. */
function leadParagraph(wikitext: string, from: number): string | undefined {
  const body = wikitext.slice(from).replace(/<ref[^>]*\/>/g, "").replace(/<ref[^>]*>[\s\S]*?<\/ref>/g, "");
  for (const para of body.split(/\n\s*\n|\n(?===)/)) {
    const t = para.trim();
    if (!t || t.startsWith("==") || t.startsWith("{|") || t.startsWith("__")) continue;
    const { text } = cleanWikitext(t);
    if (text.length > 40) return text.length > 500 ? `${text.slice(0, 497)}...` : text;
  }
  return undefined;
}

// ---------------------------------------------------------------- extraction

const PRESENTATION = /^(image|label|map marker|local map|icon|caption|games|mentions|image desc)/;

/** Builds a claims file from one wiki page. Pure: no network and no disk. */
function extractWikiPage(cfg: WikiConfig, page: WikiPage, textPath: string): ClaimsFile {
  const box = parseInfobox(page.wikitext);
  const kindCfg = box ? cfg.infoboxes[box.kind] : undefined;
  const key = page.title;
  const plainName = key.replace(/\s*\([^)]*\)$/, "");
  // A title with a disambiguating suffix keeps it: "The Institute (location)" must not answer to "The Institute".
  const names = [page.redirectedFrom].filter((n): n is string => !!n && n !== key);
  const payload: Record<string, unknown> = {};
  const claims: NonNullable<ClaimsFile["claims"]> = [];
  const events: NonNullable<ClaimsFile["events"]> = [];

  // A short piece of the raw field that still occurs in the page, used as the quote.
  const quoteFor = (field: string) => {
    const raw = box!.fields.get(field)!;
    const line = raw.split(/\n|<ref/)[0].trim();
    return line.length >= 3 && page.wikitext.includes(line) ? line.slice(0, 120) : undefined;
  };

  for (const [field, raw] of box?.fields ?? []) {
    if (PRESENTATION.test(field) || cfg.ignore?.includes(field)) continue;
    const spec = cfg.fields[`${box!.kind}.${field}`] ?? cfg.fields[field];
    const items = fieldItems(raw);
    if (!spec) {
      const text = items.map((i) => (i.note ? `${i.text} (${i.note})` : i.text)).join("; ");
      if (text) payload[field] = text.length > 300 ? `${text.slice(0, 297)}...` : text;
      continue;
    }
    const quote = quoteFor(field);
    if (spec.event) {
      const when = toEdtf(items.map((i) => `${i.text} ${i.note ?? ""}`).join(" "));
      if (when) {
        events.push({
          type: spec.event,
          title: (spec.title ?? `{name}: ${field}`).replace("{name}", plainName),
          time: when,
          about: key,
          ...(spec.effect ? { effects: [{ subject: key, ...spec.effect }] } : {}),
          ...(quote ? { quote } : {}),
        });
      }
    }
    if (spec.kind === "names") {
      for (const item of items) if (item.text && item.text.length <= 40 && !names.includes(item.text) && item.text !== key) names.push(item.text);
      continue;
    }
    if (!spec.prop) continue;
    const many = spec.many ?? spec.kind === "refs";
    const usable = many ? items : items.slice(0, 1);
    for (const item of usable) {
      const range = item.note?.match(/(\d{4})\s*[-–]\s*(\d{4})/);
      const outdated = /\b(former|formerly|previously|optional|deceased|destroyed)\b/i.test(item.note ?? "");
      const extra = {
        ...(item.note && !range ? { qualifiers: { note: item.note } } : {}),
        ...(range ? { from: range[1], to: range[2] } : {}),
        ...(outdated ? { rank: "deprecated" as const } : {}),
        ...(quote ? { quote } : {}),
      };
      if (spec.kind === "refs") {
        for (const target of item.links) claims.push({ subject: key, prop: spec.prop, ref: target, soft: true, ...extra });
      } else if (item.text) {
        claims.push({ subject: key, prop: spec.prop, value: item.text, ...extra });
      }
    }
  }

  const categories = [...page.wikitext.matchAll(/\[\[Category:([^\]|]+)/g)].map((m) => m[1].trim());
  if (categories.length) payload.categories = categories;
  if (box) payload.infobox = box.kind;

  if (kindCfg?.event && box) {
    const dateField = box.fields.get(kindCfg.date ?? "date");
    const when = dateField ? toEdtf(cleanWikitext(dateField).text) : undefined;
    events.unshift({ type: kindCfg.event, title: plainName, ...(when ? { time: when } : {}), about: key, ...(dateField && quoteFor(kindCfg.date ?? "date") ? { quote: quoteFor(kindCfg.date ?? "date") } : {}) });
  }

  const summary = leadParagraph(page.wikitext, box?.end ?? 0);
  return {
    kworld: FORMAT_VERSION,
    source: {
      id: `${cfg.site.id}/${slug(key)}`,
      kind: "wiki",
      title: key,
      work: cfg.site.id,
      text: textPath,
      url: cfg.site.page + encodeURIComponent(key.replace(/ /g, "_")),
      license: cfg.site.license,
      ...(page.revision ? { revision: page.revision } : {}),
      wasGeneratedBy: "kworld ingest wiki (code extractor)",
      generatedAt: new Date().toISOString().slice(0, 10),
    },
    entities: [
      {
        key,
        id: slug(key),
        type: kindCfg?.type ?? "Concept",
        ...(names.length ? { names } : {}),
        ...(summary ? { summary } : {}),
        ...(Object.keys(payload).length ? { payload: { [cfg.site.id]: payload } } : {}),
      },
    ],
    ...(claims.length ? { claims } : {}),
    ...(events.length ? { events } : {}),
  };
}

/** Saves the raw page and its claims file into the world. Returns their paths, relative to the world. */
function writeWikiPage(worldDir: string, cfg: WikiConfig, page: WikiPage): { text: string; claims: string; file: ClaimsFile } {
  const name = slug(page.title);
  const text = join("sources", cfg.site.id, `${name}.wikitext`);
  const claims = join("claims", cfg.site.id, `${name}.yaml`);
  const file = extractWikiPage(cfg, page, text);
  for (const p of [text, claims]) mkdirSync(dirname(join(worldDir, p)), { recursive: true });
  writeFileSync(join(worldDir, text), page.wikitext);
  writeFileSync(join(worldDir, claims), stringify(file, { lineWidth: 0 }));
  return { text, claims, file };
}

// ---------------------------------------------------------------- the whole step

export interface WikiIngestResult {
  ok: boolean;
  pages: ({ title: string; source: string; type: string; claims: number; events: number; files: [string, string]; model?: Spend; resolved?: Decision[] } | { title: string; error: string })[];
  diagnostics: Diagnostic[];
  /** Pages these ones link to that are not in the world. */
  notIngested: string[];
}

/** A page as it was saved by an earlier ingest: the raw text, with the title and revision its claims file notes. */
function savedPage(worldDir: string, cfg: WikiConfig, title: string): WikiPage {
  const name = slug(title);
  const old = parseYamlText(readFileSync(join(worldDir, "claims", cfg.site.id, `${name}.yaml`), "utf8"));
  const plain = old.source.title.replace(/\s*\([^)]*\)$/, "");
  return { title: old.source.title, wikitext: readFileSync(join(worldDir, "sources", cfg.site.id, `${name}.wikitext`), "utf8"), revision: old.source.revision, redirectedFrom: old.entities?.[0]?.names?.find((n: string) => n !== plain) };
}

/**
 * Adds wiki pages to the world: fetch each one (or, with `offline`, read the saved copy; without titles, every
 * saved copy), extract it by code, have the judge model settle what it leaves open, and journal it.
 * A page that raises no question asks no model.
 */
export async function ingestWiki(worldDir: string, titles: string[], client: LlmClient, opts: { offline?: boolean; onStep?: (title: string, step: JournalStep) => void } = {}): Promise<WikiIngestResult> {
  const cfg = loadWikiConfig(worldDir);
  const dir = join(worldDir, "sources", cfg.site.id);
  if (opts.offline && !titles.length && existsSync(dir)) titles = readdirSync(dir).filter((f) => f.endsWith(".wikitext")).map((f) => f.replace(/\.wikitext$/, ""));
  if (!titles.length) throw new KworldError("ingest.no_targets", "give at least one page title");

  const failed: { title: string; error: string }[] = [];
  const written: { title: string; source: string; type: string; files: [string, string]; settled: ResolveResult; spend: Spend }[] = [];
  for (const title of titles) {
    try {
      const page = opts.offline ? savedPage(worldDir, cfg, title) : await fetchWikiPage(cfg, title);
      const w = writeWikiPage(worldDir, cfg, page);
      const llm = withBudget(client);
      const settled = await resolveSources(worldDir, [w.file.source.id], llm, { fresh: true, onStep: (step) => opts.onStep?.(page.title, step) });
      written.push({ title: page.title, source: w.file.source.id, type: w.file.entities?.[0]?.type ?? "", files: [w.text, w.claims], settled, spend: { ...llm.spend } });
    } catch (e) {
      failed.push({ title, error: e instanceof KworldError ? e.message : String(e) });
    }
  }

  const world = await World.load(worldDir);
  const all = checkWorld(world);
  const diagnostics: Diagnostic[] = [];
  const pages = written.map((p) => {
    const report = sourceReport(world, p.source, p.files[1], all);
    diagnostics.push(...report.found);
    const decisions = p.settled.decisions;
    appendJournal(
      worldDir,
      {
        op: "ingest",
        kind: "wiki",
        source: p.source,
        file: p.files[1],
        by: "code",
        steps: [
          { step: opts.offline ? "read" : "fetch", ok: true, note: opts.offline ? `saved page ${p.files[0]}` : `page "${p.title}" from ${cfg.site.id}` },
          { step: "extract", ok: true, note: `infobox and links by the mapping in ingest.yaml: ${p.type}, ${report.counts.claims} claims, ${report.counts.events} events` },
          { step: "check", ok: !report.errors, note: report.note },
          ...p.settled.steps,
        ],
        result: { ...report.counts, errors: report.errors, warnings: report.warnings },
        ...(p.spend.calls ? { model: p.spend } : {}),
        ...(decisions.length ? { resolved: decisions } : {}),
      },
      p.settled.calls.length ? { exchanges: p.settled.calls } : undefined,
    );
    return { title: p.title, source: p.source, type: p.type, claims: report.counts.claims, events: report.counts.events, files: p.files, ...(p.spend.calls ? { model: p.spend } : {}), ...(decisions.length ? { resolved: decisions } : {}) };
  });
  const ids = new Set(written.map((p) => p.source));
  return { ok: !failed.length && !hasErrors(diagnostics), pages: [...pages, ...failed], diagnostics, notIngested: [...new Set(world.dangling.filter((d) => ids.has(d.source)).map((d) => d.target))] };
}
