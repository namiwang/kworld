// Wiki ingest: fetch a MediaWiki page, read its infobox and links by code, and write a claims file.
// What an infobox kind and each of its fields mean is not written by anyone beforehand: the first page
// that shows a kind or a field has the ingest model say what it means, and that page's claims file
// records it (`rules.wiki`), with the words it needs. Every later page with the same fields is read
// without a model. The judge model settles what a page leaves open (resolve.ts).

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseDocument, parse as parseYamlText, stringify } from "yaml";
import { checkWorld, hasErrors, sourceReport, type SourceReport } from "../core/check.ts";
import { FORMAT_VERSION, listFiles, rulesDraft, type ClaimsFile } from "../core/files.ts";
import { appendJournal, type Decision, type JournalStep, type ModelCall } from "../core/journal.ts";
import { LEARNED, type Registry, type Rules, type WikiRules } from "../core/pack.ts";
import { KworldError, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import { effortFor, modelFor, spendText, withBudget, type LlmClient, type Spend } from "../llm/index.ts";
import { resolveSources, type ResolveResult } from "./resolve.ts";
import { forModel, yamlOf } from "./text.ts";

/** A wiki a world takes pages from: `wikis.<id>` in world.yaml. */
interface WikiSite {
  id: string;
  api: string;
  page: string;
  license?: string;
}

interface WikiPage {
  title: string;
  wikitext: string;
  revision?: string;
  redirectedFrom?: string;
}

async function fetchWikiPage(site: WikiSite, title: string): Promise<WikiPage> {
  // `origin=*` makes the wiki answer a web page too. A page cannot name itself, so only a program sends User-Agent.
  const url = `${site.api}?action=query&prop=revisions&rvprop=content%7Cids&rvslots=main&redirects=1&format=json&formatversion=2&origin=*&titles=${encodeURIComponent(title)}`;
  const res = await fetch(url, typeof document === "undefined" ? { headers: { "User-Agent": "kworld/0.1" } } : {});
  if (!res.ok) throw new KworldError("ingest.fetch_failed", `${site.api} answered ${res.status} for "${title}"`);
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

/** Builds a claims file from one wiki page by the mapping the world has learned. Pure: no network and no disk. */
function extractWikiPage(site: WikiSite, map: Required<WikiRules>, page: WikiPage, textPath: string, rules: Rules | undefined, valueOf: (prop: string) => string | undefined): ClaimsFile {
  const box = parseInfobox(page.wikitext);
  const kindCfg = box ? map.infoboxes[box.kind] : undefined;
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
    const spec = map.fields[`${box!.kind}.${field}`] ?? {};
    if (spec.kind === "skip") continue;
    const items = fieldItems(raw);
    // A field that is no property, name or event is kept as a note on the entity.
    if (!spec.prop && !spec.event && spec.kind !== "names") {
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
    // What the property takes decides how the field is read: links for a property that points at entities, text otherwise.
    const takes = valueOf(spec.prop);
    const refs = takes ? takes.startsWith("ref") : spec.kind === "refs";
    const many = spec.many ?? refs;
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
      if (refs) {
        for (const target of many ? item.links : item.links.slice(0, 1)) claims.push({ subject: key, prop: spec.prop, ref: target, soft: true, ...extra });
      } else if (takes === "number") {
        const n = Number.parseFloat(item.text.replace(/,/g, ""));
        if (Number.isFinite(n)) claims.push({ subject: key, prop: spec.prop, value: n, ...extra });
      } else if (item.text && takes !== "boolean") {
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
      id: `${site.id}/${slug(key)}`,
      kind: "wiki",
      title: key,
      work: site.id,
      text: textPath,
      url: site.page + encodeURIComponent(key.replace(/ /g, "_")),
      ...(site.license ? { license: site.license } : {}),
      ...(page.revision ? { revision: page.revision } : {}),
      wasGeneratedBy: "kworld ingest wiki (code extractor)",
      generatedAt: new Date().toISOString().slice(0, 10),
    },
    ...(rules && Object.keys(rules).length ? { rules: rules as ClaimsFile["rules"] } : {}),
    entities: [
      {
        key,
        id: slug(key),
        type: kindCfg?.type ?? "Concept",
        ...(names.length ? { names } : {}),
        ...(summary ? { summary } : {}),
        ...(Object.keys(payload).length ? { payload: { [site.id]: payload } } : {}),
      },
    ],
    ...(claims.length ? { claims } : {}),
    ...(events.length ? { events } : {}),
  };
}

// ---------------------------------------------------------------- what a page teaches

/** Two `rules:` sections as one. What the first says stands. */
function joinRules(a: Rules = {}, b: Rules = {}): Rules {
  const out: Rules = {};
  for (const k of ["types", "eventTypes", "props"] as const) if (a[k] || b[k]) (out[k] as object) = { ...b[k], ...a[k] };
  const wiki: WikiRules = {};
  for (const k of ["infoboxes", "fields"] as const) if (a.wiki?.[k] || b.wiki?.[k]) (wiki[k] as object) = { ...b.wiki?.[k], ...a.wiki?.[k] };
  return { ...b, ...a, ...out, ...(Object.keys(wiki).length ? { wiki } : {}) };
}

/**
 * What another world learned that reading this page takes: the meaning of its infobox and fields, and the
 * learned words those use. A page taken from that world brings this along, so it reads here as it reads there.
 */
function rulesFor(reg: Registry, box: ReturnType<typeof parseInfobox>): Rules {
  if (!box) return {};
  const out = { types: {}, eventTypes: {}, props: {}, wiki: { infoboxes: {}, fields: {} } } as { [K in "types" | "eventTypes" | "props"]: Record<string, object> } & { wiki: Required<WikiRules> };
  const learned = (def?: { pack: string }) => def?.pack === LEARNED;
  const type = (id?: string) => {
    for (let t = id; t && !(t in out.types) && learned(reg.types.get(t)); t = reg.types.get(t)?.is) {
      const { pack: _, ...def } = reg.types.get(t)!;
      out.types[t] = def;
    }
  };
  const eventType = (id?: string) => {
    if (id && learned(reg.eventTypes.get(id))) out.eventTypes[id] = { ...(reg.eventTypes.get(id)!.summary ? { summary: reg.eventTypes.get(id)!.summary } : {}) };
  };
  const prop = (id?: string) => {
    const def = id ? reg.props.get(id) : undefined;
    if (!id || !def || !learned(def)) return;
    const { pack: _, ...rest } = def;
    out.props[id] = rest;
    for (const t of def.on === "*" ? [] : def.on) type(t);
    if (def.value.startsWith("ref:")) type(def.value.slice(4));
  };
  const kind = reg.wiki.infoboxes[box.kind];
  if (kind) {
    out.wiki.infoboxes[box.kind] = kind;
    type(kind.type);
    eventType(kind.event);
  }
  for (const field of box.fields.keys()) {
    const spec = reg.wiki.fields[`${box.kind}.${field}`];
    if (!spec) continue;
    out.wiki.fields[`${box.kind}.${field}`] = spec;
    prop(spec.prop);
    prop(spec.effect?.prop);
    eventType(spec.event);
  }
  const { wiki, ...words } = out;
  return { ...Object.fromEntries(Object.entries(words).filter(([, v]) => Object.keys(v).length)), ...(Object.keys(wiki.infoboxes).length || Object.keys(wiki.fields).length ? { wiki } : {}) };
}

const LEARN_SYSTEM = (world: World, more: Rules) => {
  const reg = world.registry;
  const line = (name: string, summary?: string) => `- ${name}${summary ? `: ${summary}` : ""}`;
  const types = { ...Object.fromEntries(reg.types), ...more.types } as Record<string, { summary?: string; is?: string } | null>;
  const eventTypes = { ...Object.fromEntries(reg.eventTypes), ...more.eventTypes } as Record<string, { summary?: string } | null>;
  const props = { ...Object.fromEntries(reg.props), ...more.props } as Record<string, { on: string[] | "*"; value: string; many?: boolean; summary?: string }>;
  return [
    "You teach kworld how to read the infoboxes of a wiki.",
    "kworld reads wiki pages by code. The kind of a page's infobox says what type of entity the page is about, and each field of the infobox becomes a property of that entity, another name for it, an event on the timeline, or nothing. You are shown the fields of one page that the world has not met yet. Say what each one means. Every later page with the same fields is then read without you, so describe the field, not this one page.",
    "",
    "## Your reply",
    "One ```yaml block and nothing else:",
    "```yaml",
    "rules:",
    "  wiki:",
    "    infoboxes:  # only when asked for the infobox kind",
    "      character: { type: Person }                         # pages with this infobox are about an entity of this type",
    "      battle: { type: Event, event: battle, date: date }  # the page itself is something that happened: it goes on the timeline as an event of this type, dated by the field named in `date`",
    "    fields:     # one entry for every field you are shown; the key is <infobox kind>.<field>, written as one key",
    "      character.affiliation: { prop: memberOf, kind: refs }           # one fact per page the field links to",
    "      character.headquarters: { prop: location, kind: refs, many: false }  # only the first link counts",
    "      character.role: { prop: occupation, kind: text, many: true }    # one fact per line of text; without `many`, only the first line",
    "      character.aliases: { kind: names }                              # each line is another name of the entity",
    '      character.born: { event: birth, title: "{name} is born", effect: { prop: alive, value: true } }   # an event at the first date in the field',
    '      character.died: { event: death, title: "{name} dies", effect: { prop: alive, value: false } }',
    "      character.height: {}                                            # kept as a note on the entity, not as a fact",
    "      character.image: { kind: skip }                                 # nothing about the world",
    "  # Words the vocabulary below lacks. Leave a section out when it has nothing.",
    "  types:",
    '    Sect: { is: Organization, summary: "A school that trains its members in one art." }',
    "  eventTypes:",
    '    dissolution: { summary: "A group ceases to exist." }',
    "  props:",
    '    founder: { on: [Organization], value: "ref:Person", many: true, summary: "Who founded it." }',
    "```",
    "- Put every `summary` in double quotes. An entry has only the keys shown above.",
    "- The world is the fiction itself. A field about the work as a product says nothing about the world: which games, books or episodes something appears in, actors, designers, pictures, captions, ids of a game engine or a database. Skip those.",
    "- Use a word the vocabulary has when it fits. Declare a new type, event type or property only when none fits. Write new words the way the vocabulary writes its own: types `LikeThis`, properties and event types `likeThis`.",
    "- A property says what its value is: `string`, `number`, `boolean`, `ref` (another entity) or `ref:<Type>`. That decides how a field is read: for a `ref` property each page the field links to is a fact, for the others the text is.",
    "- `on` lists the entity types a property is for; leave it out when any type can have it. A property the vocabulary has can be given to one more type by declaring it again with that type in `on`.",
    "- `many: true` on a property when one entity can have several values at the same time.",
    "- A field that says the same thing in another infobox kind becomes the same property.",
    "",
    "## Vocabulary of this world",
    "Entity types:",
    ...Object.entries(types).map(([k, v]) => line(v?.is ? `${k} (a kind of ${v.is})` : k, v?.summary)),
    "Event types:",
    ...Object.entries(eventTypes).map(([k, v]) => line(k, v?.summary)),
    "Properties (on which types; what value; `many` when several values can hold at once):",
    ...Object.entries(props).map(([k, v]) => `- ${k} (${v.on === "*" || !v.on ? "any type" : v.on.join(", ")}; ${v.value}${v.many ? "; many" : ""})${v.summary ? `: ${v.summary}` : ""}`),
  ].join("\n");
};

const learnReply = rulesDraft.pick({ types: true, eventTypes: true, props: true, wiki: true });
/** The parts of a reply that are read, without sections left empty. */
const saidIn = (reply: unknown) => Object.fromEntries(Object.entries((reply ?? {}) as Record<string, unknown>).filter(([k, v]) => k in learnReply.shape && v !== null));

// ---------------------------------------------------------------- the whole step

export interface WikiIngestResult {
  ok: boolean;
  pages: ({ title: string; source: string; type: string; claims: number; events: number; files: [string, string]; model?: Spend; resolved?: Decision[] } | { title: string; error: string })[];
  diagnostics: Diagnostic[];
  /** Pages these ones link to that are not in the world. */
  notIngested: string[];
}

/** A page as a world saved it: the raw text, with the title and revision its claims file notes. */
function savedPage(worldDir: string, site: string, title: string): WikiPage {
  const name = slug(title);
  const old = parseYamlText(readFileSync(join(worldDir, "claims", site, `${name}.yaml`), "utf8"));
  const plain = old.source.title.replace(/\s*\([^)]*\)$/, "");
  return { title: old.source.title, wikitext: readFileSync(join(worldDir, "sources", site, `${name}.wikitext`), "utf8"), revision: old.source.revision, redirectedFrom: old.entities?.[0]?.names?.find((n: string) => n !== plain) };
}

interface Written {
  title: string;
  source: string;
  type: string;
  files: [string, string];
  steps: JournalStep[];
  calls: ModelCall[];
  system?: string;
  by: string;
}

/**
 * Reads one page into the world. When its infobox has a kind or fields the world has not met, the ingest model
 * says what they mean first; what the checker finds in the file that results goes back to the model, twice at most.
 * A page that cannot be read leaves the world as it was.
 */
async function readPage(worldDir: string, site: WikiSite, page: WikiPage, carried: Rules | undefined, llm: LlmClient, begun: JournalStep, say: (step: JournalStep) => void): Promise<Written> {
  const name = slug(page.title);
  const files: [string, string] = [join("sources", site.id, `${name}.wikitext`), join("claims", site.id, `${name}.yaml`)];
  const claimsAbs = join(worldDir, files[1]);
  const source = `${site.id}/${name}`;
  const steps: JournalStep[] = [];
  const calls: ModelCall[] = [];
  const note = (step: string, ok: boolean, text: string, ms?: number) => {
    const s: JournalStep = { step, ok, note: text, ...(ms === undefined ? {} : { ms }) };
    steps.push(s);
    say(s);
  };
  steps.push(begun);
  say(begun);

  const previous = existsSync(claimsAbs) ? readFileSync(claimsAbs, "utf8") : null;
  // An earlier extraction of this page keeps what it taught; a page taken from another world brings what that world learned.
  const own = joinRules((previous ? (parseDocument(previous).toJS()?.rules as Rules | undefined) : undefined) ?? {}, carried);
  const before = await World.load(worldDir, { files: listFiles(join(worldDir, "claims"), ".yaml").filter((f) => f !== claimsAbs) });
  const mapOf = (rules: Rules): Required<WikiRules> => ({ infoboxes: { ...rules.wiki?.infoboxes, ...before.registry.wiki.infoboxes }, fields: { ...rules.wiki?.fields, ...before.registry.wiki.fields } });
  const box = parseInfobox(page.wikitext);
  const known = mapOf(own);
  const newKind = !!box && !known.infoboxes[box.kind];
  const unseen = box ? [...box.fields.keys()].filter((f) => !known.fields[`${box.kind}.${f}`]) : [];

  mkdirSync(dirname(claimsAbs), { recursive: true });
  mkdirSync(dirname(join(worldDir, files[0])), { recursive: true });
  writeFileSync(join(worldDir, files[0]), page.wikitext);
  let type = "";
  const write = async (rules: Rules): Promise<SourceReport> => {
    const file = extractWikiPage(site, mapOf(rules), page, files[0], rules, (prop) => before.registry.props.get(prop)?.value ?? rules.props?.[prop]?.value);
    type = file.entities?.[0]?.type ?? "";
    writeFileSync(claimsAbs, stringify(file, { lineWidth: 0 }));
    const report = sourceReport(await World.load(worldDir), source, files[1]);
    note("code", !report.errors, `infobox and links by what the world knows of this wiki: ${type}, ${report.counts.claims} claims, ${report.counts.events} events`);
    return report;
  };
  const undo = () => (previous === null ? rmSync(claimsAbs, { force: true }) : writeFileSync(claimsAbs, previous));

  if (!box || (!newKind && !unseen.length)) {
    const report = await write(own);
    if (report.errors) {
      undo();
      throw new KworldError("ingest.invalid", `the file made from "${page.title}" has ${report.errors} errors: ${report.found.find((d) => d.severity === "error")?.message}`);
    }
    return { title: page.title, source, type, files, steps, calls, by: "code" };
  }

  const model = modelFor(before, "ingest");
  const effort = effortFor(before, "ingest");
  const system = LEARN_SYSTEM(before, own);
  const have = Object.entries(known.fields).filter(([k, v]) => k.startsWith(`${box.kind}.`) && (v.prop || v.event || v.kind === "names"));
  const short = (raw: string) => (raw.length > 240 ? `${raw.slice(0, 240)}…` : raw).replace(/\n/g, " ");
  const first = [
    `# Wiki: ${site.id} (${site.page})`,
    `## Page: ${page.title}`,
    leadParagraph(page.wikitext, box.end) ?? "",
    "",
    `## Infobox kind: ${box.kind}`,
    newKind ? "The world has not met this kind of infobox: say under `infoboxes` what such a page is about." : `Known: ${box.kind} -> ${JSON.stringify(known.infoboxes[box.kind])}. Leave \`infoboxes\` out.`,
    ...(have.length ? ["", "## Fields of this kind the world already reads", ...have.map(([k, v]) => `- ${k}: ${JSON.stringify(v)}`)] : []),
    "",
    `## Fields to explain (${unseen.length}), each with its raw value on this page`,
    ...unseen.map((f) => `- ${box.kind}.${f} = ${short(box.fields.get(f)!)}`),
  ].join("\n");
  let by = model;
  let prompt = first;
  let report: SourceReport | undefined;
  let kept: Rules = own;
  let soFar: Rules = {};
  for (let round = 0; round <= 2; round++) {
    const call: ModelCall = { step: round ? "repair" : "extract", model, prompt };
    calls.push(call);
    const started = Date.now();
    let text: string;
    try {
      const reply = await llm.complete({ role: "ingest", model, effort, system, prompt });
      by = reply.model;
      text = reply.text;
      Object.assign(call, { model: reply.model, reply: reply.text, usage: reply.usage, ms: Date.now() - started });
      note(call.step, true, `${reply.model} said what ${newKind ? `infobox "${box.kind}" and ` : ""}${unseen.length} fields mean: ${spendText(reply.usage)}`, call.ms);
    } catch (e) {
      call.error = e instanceof KworldError ? `${e.code}: ${e.message}` : String(e);
      note(call.step, false, call.error);
      if (report && !report.errors) break;
      undo();
      appendJournal(worldDir, { op: "ingest", kind: "wiki", source, file: files[1], by, steps, note: "failed" }, { system, effort: effort ?? null, exchanges: calls });
      throw e;
    }
    let problems: string[];
    let parsed: ReturnType<typeof learnReply.safeParse> | undefined;
    try {
      parsed = learnReply.safeParse(saidIn(parseYamlText(yamlOf(text))?.rules));
      problems = parsed.success ? [] : parsed.error.issues.map((i) => `rules.${i.path.join(".")}: ${i.message}`);
    } catch (e) {
      problems = [`the reply is not YAML: ${(e as Error).message}`];
    }
    if (parsed?.success) {
      // A corrected reply may hold only what it corrects: the rest stands as said before.
      const said = (soFar = joinRules(parsed.data as Rules, soFar));
      if (newKind && !said.wiki?.infoboxes?.[box.kind]) problems.push(`rules.wiki.infoboxes has no entry for "${box.kind}"`);
      const missing = unseen.filter((f) => !said.wiki?.fields?.[`${box.kind}.${f}`]);
      if (missing.length) problems.push(`rules.wiki.fields has no entry for: ${missing.map((f) => `${box.kind}.${f}`).join(", ")}`);
      if (!problems.length) {
        kept = joinRules(own, said);
        report = await write(kept);
        const back = report.errors ? report.found : forModel(report.found);
        problems = back.map((d) => `${d.severity} ${d.code}: ${d.message}${d.fix ? ` Fix: ${d.fix}` : ""}`);
        call.check = { errors: report.errors, warnings: report.warnings, counts: report.counts, findings: report.found };
        note("check", !report.errors, report.note);
      }
    }
    if (!problems.length) break;
    if (!call.check) note("check", false, problems.join("; "));
    prompt = [first, "", "## Your previous reply", "```yaml", yamlOf(text), "```", "", "## What is wrong with it", "The file kworld made from the page by your reply was checked.", ...problems.map((p) => `- ${p}`), "", "Reply with the complete corrected `rules:` block in one ```yaml block."].join("\n");
  }
  if (!report || report.errors) {
    undo();
    note("reject", false, "no reply gave a file without errors: nothing was added to the world");
    appendJournal(worldDir, { op: "ingest", kind: "wiki", source, file: files[1], by, steps, note: "failed" }, { system, effort: effort ?? null, exchanges: calls });
    throw new KworldError("ingest.invalid", `${by} could not say how to read the infobox of "${page.title}"`, "Nothing was added to the world. The replies are in the journal; try again, or with another model.");
  }
  return { title: page.title, source, type, files, steps, calls, system, by };
}

/**
 * Adds wiki pages to the world: fetch each one (with `offline`, read the saved copy, and without titles every
 * saved copy; with `from`, take the copy another world saved, with what that world learned about reading it),
 * extract it by code, have the judge model settle what it leaves open, and journal it.
 * A page of a kind the world knows, that raises no question, asks no model.
 */
export async function ingestWiki(worldDir: string, titles: string[], client: LlmClient, opts: { offline?: boolean; from?: string; onStep?: (title: string, step: JournalStep) => void } = {}): Promise<WikiIngestResult> {
  const theirs = opts.from ? await World.load(opts.from) : undefined;
  const config = (await World.load(worldDir)).config;
  const wikis = { ...theirs?.config.wikis, ...config.wikis };
  const id = Object.keys(theirs?.config.wikis ?? {})[0] ?? Object.keys(wikis)[0];
  if (!id) throw new KworldError("ingest.no_wiki", theirs ? `"${theirs.config.name}" takes no pages from a wiki` : "this world names no wiki", 'Name it in world.yaml: wikis: { <id>: { api: "https://<site>/api.php", page: "https://<site>/wiki/", license: "..." } }.');
  const site: WikiSite = { id, ...wikis[id] };
  // A wiki that comes with a page taken from another world is noted in this world's file.
  if (!config.wikis?.[id]) {
    const doc = parseDocument(readFileSync(join(worldDir, "world.yaml"), "utf8"));
    doc.setIn(["wikis", id], wikis[id]);
    writeFileSync(join(worldDir, "world.yaml"), doc.toString({ lineWidth: 0 }));
  }
  const dir = join(opts.from ?? worldDir, "sources", id);
  if ((opts.offline || theirs) && !titles.length && existsSync(dir)) titles = readdirSync(dir).filter((f) => f.endsWith(".wikitext")).map((f) => f.replace(/\.wikitext$/, ""));
  if (!titles.length) throw new KworldError("ingest.no_targets", "give at least one page title");

  const failed: { title: string; error: string }[] = [];
  const written: (Written & { settled: ResolveResult; spend: Spend })[] = [];
  for (const title of titles) {
    try {
      const page = theirs ? savedPage(opts.from!, id, title) : opts.offline ? savedPage(worldDir, id, title) : await fetchWikiPage(site, title);
      const begun: JournalStep = theirs
        ? { step: "read", ok: true, note: `page "${page.title}" as ${theirs.config.name} saved it` }
        : opts.offline
          ? { step: "read", ok: true, note: `saved page sources/${id}/${slug(page.title)}.wikitext` }
          : { step: "fetch", ok: true, note: `page "${page.title}" from ${id}` };
      const llm = withBudget(client);
      const say = (step: JournalStep) => opts.onStep?.(page.title, step);
      const w = await readPage(worldDir, site, page, theirs ? rulesFor(theirs.registry, parseInfobox(page.wikitext)) : undefined, llm, begun, say);
      const settled = await resolveSources(worldDir, [w.source], llm, { fresh: true, onStep: say });
      written.push({ ...w, settled, spend: { ...llm.spend } });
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
    const exchanges = [...p.calls, ...p.settled.calls];
    appendJournal(
      worldDir,
      {
        op: "ingest",
        kind: "wiki",
        source: p.source,
        file: p.files[1],
        by: p.by,
        steps: [...p.steps.filter((s) => s.step !== "check" || p.calls.length), ...(p.calls.length ? [] : [{ step: "check", ok: !report.errors, note: report.note }]), ...p.settled.steps],
        result: { ...report.counts, errors: report.errors, warnings: report.warnings },
        ...(p.spend.calls ? { model: p.spend } : {}),
        ...(decisions.length ? { resolved: decisions } : {}),
      },
      exchanges.length ? { ...(p.system ? { system: p.system } : {}), exchanges } : undefined,
    );
    return { title: p.title, source: p.source, type: p.type, claims: report.counts.claims, events: report.counts.events, files: p.files, ...(p.spend.calls ? { model: p.spend } : {}), ...(decisions.length ? { resolved: decisions } : {}) };
  });
  const ids = new Set(written.map((p) => p.source));
  return { ok: !failed.length && !hasErrors(diagnostics), pages: [...pages, ...failed], diagnostics, notIngested: [...new Set(world.dangling.filter((d) => ids.has(d.source)).map((d) => d.target))] };
}
