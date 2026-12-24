// Ingest of plain text (a chapter, a story, any prose) by a language model.
// The model gets the format and rules an agent gets (skills/ingest-chapter/format.md),
// plus what the agent would look up with kworld commands: the vocabulary, the world's
// naming notes, the names already known and what the world has learned about itself.
// Its reply is a claims file, which may teach the world more (its `rules:`). The file is
// checked like any other; what the checker finds goes back to the model for a
// corrected file, a limited number of times, and the reply that checked best is
// kept. If that one still has errors, the try fails and the world stays as it was.
// Otherwise its open questions are settled (resolve.ts): close names, and properties
// that now have several values. Every step is journalled, a failed try too.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Document, isMap, parseDocument } from "yaml";
import { sourceReport, type SourceReport } from "../core/check.ts";
import { FORMAT_VERSION, listFiles } from "../core/files.ts";
import { appendJournal, type Decision, type JournalStep, type ModelCall } from "../core/journal.ts";
import { showValue } from "../core/context.ts";
import { KworldError, isRef, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import { effortFor, modelFor, spendText, withBudget, type LlmClient, type LlmReply, type Spend } from "../llm/index.ts";
import { resolveSources } from "./resolve.ts";
// The format and the rules, as the agent skill has them. They are part of the program, so the text travels with it.
import FORMAT from "../../skills/ingest-chapter/format.md" with { type: "text" };

/** Warnings the Resolve step settles with the judge model. They are not sent back to the model that extracts. */
const SETTLED_LATER = new Set(["conflict.values", "merge.ambiguous_name"]);
const forModel = (found: Diagnostic[]) => found.filter((d) => !SETTLED_LATER.has(d.code));

export interface TextIngestOptions {
  /** How many times the checker's findings may go back to the model for a corrected file (default 2). */
  repairs?: number;
  onStep?: (step: JournalStep) => void;
}

export interface TextIngestResult {
  source: string;
  file: string;
  /** Model calls made to extract: the first one and the repairs. */
  attempts: number;
  diagnostics: Diagnostic[];
  counts: { entities: number; claims: number; events: number };
  model: Spend;
  /** Questions the file raised and how they were settled. */
  resolved: Decision[];
}

/** "sanguoyanyi/011", "sources/sanguoyanyi/011.txt" or an absolute path all name the same source. */
export function locateText(worldDir: string, target: string): { id: string; work: string; name: string; textPath: string; claimsPath: string } {
  const inside = target.startsWith(worldDir) ? target.slice(worldDir.length + 1) : target;
  const parts = inside.replace(/^sources\//, "").replace(/\.txt$/, "").split("/");
  if (parts.length !== 2 || parts.some((p) => !p || p.startsWith("."))) {
    throw new KworldError("ingest.bad_target", `"${target}" does not name a source text`, "Give <work>/<name>, for the file sources/<work>/<name>.txt.");
  }
  const [work, name] = parts as [string, string];
  const textPath = join("sources", work, `${name}.txt`);
  if (!existsSync(join(worldDir, textPath))) throw new KworldError("ingest.no_text", `no file ${textPath} in this world`, "Add the text first: `kworld addsource`, or the Build tab of the console.");
  return { id: `${work}/${name}`, work, name, textPath, claimsPath: join("claims", work, `${name}.yaml`) };
}

/** The eras a calendar counts its years from, when it has any: a text names its dates by them. */
function eraNames(world: World, id: string): string | undefined {
  const def = world.registry.calendars.get(id) ?? (world.config.time?.calendarDefs ?? []).find((d) => d.id === id);
  const eras = Array.isArray(def?.eras) ? (def.eras as { name?: string }[]).map((e) => e?.name).filter(Boolean) : [];
  return eras.length ? `eras ${eras.join(", ")}` : undefined;
}

function systemPrompt(world: World): string {
  const reg = world.registry;
  const line = (name: string, summary?: string) => `- ${name}${summary ? `: ${summary}` : ""}`;
  return [
    "You turn one piece of prose into one kworld claims file: the people, places and things it mentions, the facts it states and the events it tells, in a fixed YAML format.",
    "The file goes into a world that is built from many such sources, so names must match what the world already uses and every recorded fact must be something this text says.",
    "",
    FORMAT.trim(),
    "",
    "## Vocabulary of this world",
    "",
    "Entity types:",
    ...[...reg.types].map(([k, v]) => line(v.is ? `${k} (a kind of ${v.is})` : k, v.summary)),
    "",
    "Event types:",
    ...[...reg.eventTypes].map(([k, v]) => line(k, v.summary)),
    "",
    "Properties (on which types; what value; `many` when several values can hold at once):",
    ...[...reg.props].map(([k, v]) => `- ${k} (${v.on === "*" ? "any type" : v.on.join(", ")}; ${v.value}${v.many ? "; many" : ""})${v.summary ? `: ${v.summary}` : ""}`),
    "",
    "## Calendars of this world",
    "Dates written in these are read. A date in any other calendar is not, until a source declares that calendar.",
    ...(world.calendars.size ? [...world.calendars.values()].map((c) => line(`${c.id} (${c.kind})`, eraNames(world, c.id))) : ["(none yet)"]),
    "",
    "## How this world works, as its sources have shown so far",
    ...(reg.ways.size ? [...reg.ways.values()].map((w) => line(w.id, w.text)) : ["(nothing yet)"]),
    "",
    "## What moves this world when it runs",
    "Actions its characters can take:",
    ...(reg.actions.size ? [...reg.actions.values()].map((a) => line(`${a.id}(${Object.keys(a.params ?? {}).join(", ")})`, a.summary)) : ["(none yet)"]),
    "What happens by itself:",
    ...(reg.processes.size ? [...reg.processes.values()].map((p) => line(`${p.id}, every ${p.every} days`, p.summary)) : ["(nothing yet)"]),
    "",
    "## Your reply",
    "Reply with the complete claims file in one ```yaml block and nothing else. You cannot run the validator; it is run on your reply, and you will be shown its findings if it has any.",
  ].join("\n");
}

/**
 * The state of the entities this text names, as the sources added so far leave it: the values of properties
 * that hold one value at a time and that events of this world change, and what points at the entity through
 * such a property (the places someone holds, the groups someone leads). An agent would look these up; a single
 * model call is given them, so it can tell a change from a repetition and close what a death or a defeat
 * leaves behind. Facts that never change (a native place, a courtesy name) are left out; while the world has
 * no events yet, nothing tells the two apart and every single-valued property is listed.
 */
export function knownState(world: World, text: string, room = 6000): string[] {
  const state = world.state();
  const changing = new Set(world.events.flatMap((e) => e.effects.map((fx) => fx.prop)));
  const single = (prop: string) => {
    const def = world.registry.props.get(prop);
    return !!def && !def.many && (!changing.size || changing.has(prop));
  };
  // For each entity, what points at it: property -> names of the entities whose value it is.
  const pointing = new Map<string, Map<string, string[]>>();
  for (const e of world.entities.values()) {
    for (const c of state.claims(e.id)) {
      if (!isRef(c.value) || !single(c.prop)) continue;
      if (!pointing.has(c.value.ref)) pointing.set(c.value.ref, new Map());
      const byProp = pointing.get(c.value.ref)!;
      byProp.set(c.prop, [...(byProp.get(c.prop) ?? []), e.names[0] ?? e.id]);
    }
  }
  const some = (names: string[], most = 8) => `${[...new Set(names)].slice(0, most).join(", ")}${new Set(names).size > most ? ` and ${new Set(names).size - most} more` : ""}`;
  const lines: string[] = [];
  let used = 0;
  for (const e of world.entities.values()) {
    if (!e.names.some((n) => n.length >= 2 && text.includes(n))) continue;
    const own = state.claims(e.id).filter((c) => single(c.prop)).map((c) => `${c.prop}: ${showValue(world, c.value)}`);
    const parts = [...new Set(own), ...[...(pointing.get(e.id) ?? [])].map(([prop, names]) => `${prop} of ${some(names)}`)];
    if (!parts.length) continue;
    const line = `- ${e.names[0]}: ${parts.join("; ")}`;
    if (used + line.length > room) break;
    used += line.length;
    lines.push(line);
  }
  return lines;
}

function userPrompt(world: World, at: ReturnType<typeof locateText>, text: string, title?: string, declared?: string): string {
  const notesPath = join(world.dir, "ingest-notes.md");
  const names = [...world.entities.values()].map((e) => `${e.id === e.names[0] ? "" : `${e.id} | `}${e.type} | ${e.names.join(", ")}`);
  const position = Number.parseInt(at.name, 10);
  const known = knownState(world, text);
  return [
    `# World: ${world.config.name}`,
    world.config.summary ?? "",
    "",
    existsSync(notesPath) ? `## Naming notes for this world\n${readFileSync(notesPath, "utf8").trim()}\n` : "",
    `## Names already in the world (${names.length})`,
    "Each line is: id (only when it differs from the first name) | type | names. Reuse these names for the same people, places and things.",
    names.length ? names.join("\n") : "(none yet: this is the first source)",
    "",
    ...(known.length
      ? [
          `## What the world says now about names that occur in this text (${known.length})`,
          "This is the state the sources added so far leave. Do not copy it into your file. When the text shows that one of these has changed or ended, record the event that changed it, with the effect.",
          ...known,
          "",
        ]
      : []),
    ...(declared
      ? ["## What the earlier extraction of this text declared", "The world no longer has these, since your file takes that one's place. Declare again each one that still fits, in the same words, so that other sources which use them still read.", "```yaml", declared, "```", ""]
      : []),
    "## The source header to use",
    "```yaml",
    `kworld: "${FORMAT_VERSION}"`,
    "source:",
    `  id: ${at.id}`,
    "  kind: chapter",
    title ? `  title: ${JSON.stringify(title)}` : "  title: <the text's own title, or a short one you give it>",
    `  work: ${at.work}`,
    ...(Number.isFinite(position) ? [`  position: ${position}`] : []),
    `  text: ${at.textPath}`,
    "```",
    "",
    "## The text",
    text,
  ]
    .filter((l, i, all) => l !== "" || all[i - 1] !== "")
    .join("\n");
}

const yamlOf = (reply: string) => (reply.match(/```ya?ml\s*\n([\s\S]*?)\n```/)?.[1] ?? reply).trim();

export async function ingestText(worldDir: string, target: string, client: LlmClient, opts: TextIngestOptions = {}): Promise<TextIngestResult> {
  const at = locateText(worldDir, target);
  const steps: JournalStep[] = [];
  // One record per model call, kept in the journal's raw file: what was sent, what came back, and what the checker
  // made of it. A call that failed has an `error` and no reply.
  const exchanges: ModelCall[] = [];
  const say = (step: string, ok: boolean, note: string, ms?: number) => {
    const s: JournalStep = { step, ok, note, ...(ms === undefined ? {} : { ms }) };
    steps.push(s);
    opts.onStep?.(s);
  };
  const llm = withBudget(client);

  const text = readFileSync(join(worldDir, at.textPath), "utf8");
  say("read", true, `${at.textPath}: ${text.length} characters`);

  const claimsAbs = join(worldDir, at.claimsPath);
  const previous = existsSync(claimsAbs) ? readFileSync(claimsAbs, "utf8") : null;
  // A source that is extracted again keeps the title it has: the text may not carry one, and a model makes one up.
  const kept = previous === null ? undefined : parseDocument(previous).getIn(["source", "title"]);
  const title = typeof kept === "string" && kept.trim() ? kept : undefined;
  const taught = previous === null ? undefined : parseDocument(previous).get("rules");
  const declared = isMap(taught) ? new Document({ rules: taught }).toString({ lineWidth: 0 }).trim() : undefined;
  // The names the model is told about are those of the rest of the world, without an older extraction of this same text.
  const before = await World.load(worldDir, { files: listFiles(join(worldDir, "claims"), ".yaml").filter((f) => f !== claimsAbs) });
  // Without its packs the world has no vocabulary to give the model: stop before spending anything.
  const broken = before.loadDiagnostics.find((d) => d.severity === "error" && d.code.startsWith("pack."));
  if (broken) throw new KworldError("ingest.packs_failed", broken.message, broken.fix);
  const model = modelFor(before, "ingest");
  const effort = effortFor(before, "ingest");
  const system = systemPrompt(before);
  const first = userPrompt(before, at, text, title, declared);
  say("prepare", true, `${before.entities.size} names already known, with the current state of those the text names; model ${model}${effort ? `, ${effort} effort` : ""}`);
  const raw = { system, effort: effort ?? null, exchanges };
  let answeredBy = model;
  /** Journals a try that put nothing into the world. */
  const failed = () => appendJournal(worldDir, { op: "ingest", kind: "text", source: at.id, file: at.claimsPath, by: answeredBy, steps, model: { ...llm.spend }, note: "failed" }, raw);

  // Ask, write the reply as the claims file, check it. What the checker finds goes back to the model, `repairs`
  // times at most, and the reply that checked best is the one that stays.
  interface Round {
    file: string;
    report: SourceReport;
  }
  const better = (a: Round, b: Round) => (a.report.errors !== b.report.errors ? a.report.errors < b.report.errors : forModel(a.report.found).length < forModel(b.report.found).length);
  const repairs = opts.repairs ?? 2;
  let best: Round | undefined;
  let onDisk = "";
  let prompt = first;
  for (let round = 0; ; round++) {
    const call: ModelCall = { step: round ? "repair" : "extract", model, prompt };
    exchanges.push(call);
    const started = Date.now();
    let reply: LlmReply;
    try {
      reply = await llm.complete({ role: "ingest", model, effort, system, prompt });
    } catch (e) {
      call.error = e instanceof KworldError ? `${e.code}: ${e.message}` : String(e);
      // A repair that cannot be had leaves the replies there are. Without any reply the world stays as it was.
      if (best) {
        say("repair", false, `${call.error}; the best reply so far is kept`);
        break;
      }
      say("failed", false, call.error);
      failed();
      throw e instanceof KworldError ? Object.assign(e, { model: { ...llm.spend } }) : e;
    }
    answeredBy = reply.model;
    Object.assign(call, { model: reply.model, reply: reply.text, usage: reply.usage, ms: Date.now() - started });
    say(call.step, true, `${reply.model} answered: ${spendText(reply.usage)}`, call.ms);

    // The reply becomes the claims file, with the header fields kworld is responsible for.
    const yaml = yamlOf(reply.text);
    const doc = parseDocument(yaml);
    // A reply that is no YAML map (prose, a refusal) is written as it is: the checker's errors on it go back to the model.
    const usable = !doc.errors.length && isMap(doc.contents);
    if (usable) {
      doc.set("kworld", FORMAT_VERSION);
      for (const [key, value] of Object.entries({ id: at.id, kind: "chapter", work: at.work, text: at.textPath, wasAttributedTo: `${reply.model} (model), skill ingest-chapter`, wasGeneratedBy: "kworld ingest text", generatedAt: new Date().toISOString().slice(0, 10), ...(title ? { title } : {}) })) {
        doc.setIn(["source", key], value);
      }
    }
    onDisk = usable ? doc.toString({ lineWidth: 0 }) : `${yaml}\n`;
    mkdirSync(dirname(claimsAbs), { recursive: true });
    writeFileSync(claimsAbs, onDisk);
    const now: Round = { file: onDisk, report: sourceReport(await World.load(worldDir), at.id, at.claimsPath) };
    say("check", !now.report.errors, now.report.note);
    call.check = { errors: now.report.errors, warnings: now.report.warnings, counts: now.report.counts, findings: now.report.found };
    if (!best || better(now, best)) best = now;

    // A file with errors gets everything back. One without gets the warnings it can do something about.
    const back = now.report.errors ? now.report.found : forModel(now.report.found);
    if (!back.length || round >= repairs) break;
    prompt = [
      first,
      "",
      "## Your previous reply",
      "```yaml",
      yaml,
      "```",
      "",
      "## What the validator found in it",
      ...back.map((d) => `- ${d.severity} ${d.code}${d.line ? ` (line ${d.line})` : ""}: ${d.message}${d.fix ? ` Fix: ${d.fix}` : ""}`),
      "",
      `Reply with the complete corrected file in one \`\`\`yaml block.${now.report.errors ? "" : " It has no errors: these are warnings. Correct what the text supports, as each fix suggests, and change nothing else."}`,
    ].join("\n");
  }
  const attempts = exchanges.length;
  // A file with errors does not enter the world: what was there before the try is put back.
  if (best.report.errors) {
    if (previous === null) rmSync(claimsAbs, { force: true });
    else writeFileSync(claimsAbs, previous);
    say("reject", false, `the best of ${attempts} replies still has ${best.report.errors} errors: nothing was added to the world`);
    failed();
    throw Object.assign(new KworldError("ingest.invalid", `the file ${answeredBy} wrote for ${at.id} still has ${best.report.errors} errors after ${attempts} replies`, "Nothing was added to the world. The replies are in the journal; try again, with more --repairs or another model"), { model: { ...llm.spend } });
  }
  if (onDisk !== best.file) {
    writeFileSync(claimsAbs, best.file);
    say("check", true, `an earlier reply checked better and is the one kept: ${best.report.note}`);
  }

  let report = best.report;
  const settled = await resolveSources(worldDir, [at.id], llm, { fresh: true, onStep: (s) => (steps.push(s), opts.onStep?.(s)) });
  const resolved = settled.decisions;
  exchanges.push(...settled.calls);
  if (settled.changed.length) report = sourceReport(await World.load(worldDir), at.id, at.claimsPath);

  appendJournal(
    worldDir,
    {
      op: "ingest",
      kind: "text",
      source: at.id,
      file: at.claimsPath,
      by: answeredBy,
      steps,
      result: { ...report.counts, errors: report.errors, warnings: report.warnings },
      model: { ...llm.spend },
      ...(resolved.length ? { resolved } : {}),
      ...(previous !== null ? { note: "replaced an earlier extraction of this source" } : {}),
    },
    raw,
  );
  return { source: at.id, file: at.claimsPath, attempts, diagnostics: report.found, counts: report.counts, model: { ...llm.spend }, resolved };
}

/** Saves raw text as a source, ready to be ingested. */
export function addSourceText(worldDir: string, work: string, name: string, text: string): { id: string; path: string } {
  const clean = (part: string, what: string) => {
    const out = part.trim().replace(/\.txt$/, "");
    if (!out || /[\\/]|^\./.test(out)) throw new KworldError("source.bad_name", `"${part}" cannot be used as a ${what}`, "Use a plain name without slashes.");
    return out;
  };
  const w = clean(work, "work name");
  const n = clean(basename(name), "source name");
  if (!text.trim()) throw new KworldError("source.empty", "the text is empty");
  const path = join("sources", w, `${n}.txt`);
  mkdirSync(join(worldDir, "sources", w), { recursive: true });
  const existed = existsSync(join(worldDir, path));
  writeFileSync(join(worldDir, path), text.endsWith("\n") ? text : `${text}\n`);
  appendJournal(worldDir, { op: "add", source: `${w}/${n}`, by: "user", note: `${existed ? "replaced" : "added"} ${path}, ${text.length} characters` });
  return { id: `${w}/${n}`, path };
}
