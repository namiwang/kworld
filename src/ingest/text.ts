// Ingest of plain text (a chapter, a story, any prose) by a language model.
// The model gets the same instructions an agent gets (skills/ingest-chapter), plus
// what the agent would look up with kworld commands: the vocabulary, the world's
// naming notes and the names already known. Its reply is a claims file. The file is
// checked like any other; if the checker finds errors, they go back to the model
// for a corrected file, a limited number of times. The warnings of a file without
// errors go back once, and the correction is kept only if it is valid and has fewer
// of them. A file without errors then has
// its open questions settled (resolve.ts): close names, and properties that now
// have several values. Every step is journalled.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { checkWorld } from "../core/check.ts";
import { FORMAT_VERSION, listFiles } from "../core/files.ts";
import { appendJournal, type Decision, type JournalEntry, type JournalStep, type ModelCall } from "../core/journal.ts";
import { showValue } from "../core/context.ts";
import { KworldError, isRef, type Diagnostic } from "../core/types.ts";
import { World } from "../core/world.ts";
import type { Usage } from "../llm/config.ts";
import { effortFor, modelFor, spendText, withBudget, type LlmClient, type Spend } from "../llm/index.ts";
import { resolveSources } from "./resolve.ts";

/** Warnings the Resolve step settles with the judge model. They are not sent back to the model that extracts. */
const SETTLED_LATER = new Set(["conflict.values", "merge.ambiguous_name"]);
const forModel = (found: Diagnostic[]) => found.filter((d) => !SETTLED_LATER.has(d.code));

const SKILL = join(import.meta.dir, "..", "..", "skills", "ingest-chapter", "SKILL.md");

export interface TextIngestOptions {
  /** How many times errors may be sent back for a corrected file (default 2). With 0 nothing goes back, warnings neither. */
  repairs?: number;
  onStep?: (step: JournalStep) => void;
}

/** One model call of an ingest, as kept in journal/raw/. */
export type CallRecord = ModelCall;

export interface TextIngestResult {
  ok: boolean;
  source: string;
  file: string;
  attempts: number;
  steps: JournalStep[];
  diagnostics: Diagnostic[];
  counts: { entities: number; claims: number; events: number };
  model: Spend;
  /** Questions the file raised and how they were settled. */
  resolved: Decision[];
  journal: JournalEntry;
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

function systemPrompt(world: World): string {
  const skill = readFileSync(SKILL, "utf8");
  // The agent version of the skill starts with steps that run commands. A single model call has no tools,
  // so those steps are replaced by the data they would fetch; the format and the rules are used as written.
  const body = skill.slice(skill.indexOf("## File format"));
  const reg = world.registry;
  const line = (name: string, summary?: string) => `- ${name}${summary ? `: ${summary}` : ""}`;
  return [
    "You turn one piece of prose into one kworld claims file: the people, places and things it mentions, the facts it states and the events it tells, in a fixed YAML format.",
    "The file goes into a world that is built from many such sources, so names must match what the world already uses and every recorded fact must be something this text says.",
    "",
    body,
    "",
    "## Vocabulary of this world",
    "Use only these. `kworld schema` and `kworld list`, which the text above mentions, are not available to you: their output is given here and in the message.",
    "",
    "Entity types:",
    ...[...reg.types].map(([k, v]) => line(k, v.summary)),
    "",
    "Event types:",
    ...[...reg.eventTypes].map(([k, v]) => line(k, v.summary)),
    "",
    "Properties (on which types; what value; `many` when several values can hold at once):",
    ...[...reg.props].map(([k, v]) => `- ${k} (${v.on === "*" ? "any type" : v.on.join(", ")}; ${v.value}${v.many ? "; many" : ""})${v.summary ? `: ${v.summary}` : ""}`),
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

function userPrompt(world: World, at: ReturnType<typeof locateText>, text: string, title?: string): string {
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
  const exchanges: CallRecord[] = [];
  const say = (step: string, ok: boolean, note: string, ms?: number) => {
    const s: JournalStep = { step, ok, note, ...(ms === undefined ? {} : { ms }) };
    steps.push(s);
    opts.onStep?.(s);
  };
  const llm = withBudget(client, {});

  const text = readFileSync(join(worldDir, at.textPath), "utf8");
  say("read", true, `${at.textPath}: ${text.length} characters`);

  const claimsAbs = join(worldDir, at.claimsPath);
  const previous = existsSync(claimsAbs) ? readFileSync(claimsAbs, "utf8") : null;
  // A source that is extracted again keeps the title it has: the text may not carry one, and a model makes one up.
  const kept = previous === null ? undefined : parseDocument(previous).getIn(["source", "title"]);
  const title = typeof kept === "string" && kept.trim() ? kept : undefined;
  // The names the model is told about are those of the rest of the world, without an older extraction of this same text.
  const before = await World.load(worldDir, { files: listFiles(join(worldDir, "claims"), ".yaml").filter((f) => f !== claimsAbs) });
  // Without its packs the world has no vocabulary to give the model: stop before spending anything.
  const broken = before.loadDiagnostics.find((d) => d.severity === "error" && d.code.startsWith("pack."));
  if (broken) throw new KworldError("ingest.packs_failed", broken.message, broken.fix);
  const model = modelFor(before, "ingest");
  const effort = effortFor(before, "ingest");
  const system = systemPrompt(before);
  const first = userPrompt(before, at, text, title);
  say("prepare", true, `${before.entities.size} names already known, with the current state of those the text names; model ${model}${effort ? `, ${effort} effort` : ""}`);

  let prompt = first;
  let written = false;
  let found: Diagnostic[] = [];
  let attempts = 0;
  let counts = { entities: 0, claims: 0, events: 0 };
  let answeredBy = model;
  const repairs = opts.repairs ?? 2;
  let errorRounds = 0;
  // A reply without errors that still has warnings goes back once more. `good` is that reply, kept in case the
  // correction is no better.
  let good: { file: string; found: Diagnostic[]; counts: typeof counts } | null = null;
  const keep = (why: string) => {
    writeFileSync(claimsAbs, good!.file);
    found = good!.found;
    counts = good!.counts;
    say("check", true, `kept the reply before it, ${why}: no errors, ${found.length} warnings; ${counts.entities} names, ${counts.claims} claims, ${counts.events} events`);
  };
  try {
    while (true) {
      attempts++;
      const started = Date.now();
      const call: CallRecord = { step: attempts === 1 ? "extract" : "repair", model, prompt };
      exchanges.push(call);
      const reply = await llm.complete({ role: "ingest", model, effort, system, prompt });
      answeredBy = reply.model;
      Object.assign(call, { model: reply.model, reply: reply.text, usage: reply.usage, ms: Date.now() - started });
      say(attempts === 1 ? "extract" : "repair", true, `${reply.model} answered: ${spendText(reply.usage)}`, Date.now() - started);

      // Write the reply as the claims file, with the header fields kworld is responsible for.
      const yaml = yamlOf(reply.text);
      const doc = parseDocument(yaml);
      if (!doc.errors.length && doc.contents) {
        doc.set("kworld", FORMAT_VERSION);
        for (const [key, value] of Object.entries({ id: at.id, kind: "chapter", work: at.work, text: at.textPath, wasAttributedTo: `${reply.model} (model), skill ingest-chapter`, wasGeneratedBy: "kworld ingest text", generatedAt: new Date().toISOString().slice(0, 10), ...(title ? { title } : {}) })) {
          doc.setIn(["source", key], value);
        }
      }
      mkdirSync(dirname(claimsAbs), { recursive: true });
      const fileText = doc.errors.length ? `${yaml}\n` : doc.toString({ lineWidth: 0 });
      writeFileSync(claimsAbs, fileText);
      written = true;

      const world = await World.load(worldDir);
      found = checkWorld(world).filter((d) => d.file === at.claimsPath && d.severity !== "info");
      const errors = found.filter((d) => d.severity === "error");
      counts = {
        entities: world.decisions.filter((d) => d.source === at.id).length,
        claims: world.claims.filter((c) => c.source === at.id).length,
        events: world.events.filter((e) => e.source === at.id).length,
      };
      say("check", !errors.length, errors.length ? `${errors.length} errors, ${found.length - errors.length} warnings` : `no errors, ${found.length} warnings; ${counts.entities} names, ${counts.claims} claims, ${counts.events} events`);
      call.check = { errors: errors.length, warnings: found.length - errors.length, counts, findings: found };

      // What goes back to the model, if anything: errors up to `repairs` times, then the warnings of a valid file once.
      let tail: string;
      if (good) {
        // This reply answered the warnings. It replaces the one before it only when it is valid and has fewer of them.
        if (errors.length) keep(`the correction has ${errors.length} errors`);
        else if (forModel(found).length >= forModel(good.found).length) keep("the correction has as many warnings");
        break;
      } else if (errors.length) {
        if (errorRounds++ >= repairs) break;
        tail = "Reply with the complete corrected file in one ```yaml block.";
      } else if (forModel(found).length && repairs > 0) {
        good = { file: fileText, found, counts };
        tail = "Reply with the complete corrected file in one ```yaml block. It has no errors: these are warnings. Correct what the text supports, as each fix suggests, and change nothing else.";
      } else break;
      prompt = [
        first,
        "",
        "## Your previous reply",
        "```yaml",
        yaml,
        "```",
        "",
        "## What the validator found in it",
        ...(good ? forModel(found) : found).map((d) => `- ${d.severity} ${d.code}${d.line ? ` (line ${d.line})` : ""}: ${d.message}${d.fix ? ` Fix: ${d.fix}` : ""}`),
        "",
        tail,
      ].join("\n");
    }
  } catch (e) {
    say("failed", false, e instanceof KworldError ? `${e.code}: ${e.message}` : String(e));
    const open = exchanges.at(-1);
    if (open && open.reply === undefined) open.error = e instanceof KworldError ? `${e.code}: ${e.message}` : String(e);
    // A call that failed leaves the world as it was.
    if (!written && previous !== null) writeFileSync(claimsAbs, previous);
    const journal = appendJournal(worldDir, { op: "ingest", kind: "text", source: at.id, file: at.claimsPath, by: answeredBy, steps, model: { ...llm.spend }, note: "failed" }, { system, effort: effort ?? null, exchanges });
    if (e instanceof KworldError) throw Object.assign(e, { journal: journal.id, model: { ...llm.spend } });
    throw e;
  }

  // A file with errors is not settled: its names and values are not reliable yet.
  let resolved: Decision[] = [];
  if (!found.some((d) => d.severity === "error")) {
    const settled = await resolveSources(worldDir, [at.id], llm, { fresh: true, onStep: (s) => (steps.push(s), opts.onStep?.(s)) });
    resolved = settled.decisions;
    exchanges.push(...settled.calls);
    if (settled.changed.length) {
      const world = await World.load(worldDir);
      found = checkWorld(world).filter((d) => d.file === at.claimsPath && d.severity !== "info");
      counts = {
        entities: world.decisions.filter((d) => d.source === at.id).length,
        claims: world.claims.filter((c) => c.source === at.id).length,
        events: world.events.filter((e) => e.source === at.id).length,
      };
    }
  }

  const errors = found.filter((d) => d.severity === "error").length;
  const journal = appendJournal(
    worldDir,
    {
      op: "ingest",
      kind: "text",
      source: at.id,
      file: at.claimsPath,
      by: answeredBy,
      steps,
      result: { ...counts, errors, warnings: found.length - errors },
      model: { ...llm.spend },
      ...(resolved.length ? { resolved } : {}),
      ...(previous !== null ? { note: "replaced an earlier extraction of this source" } : {}),
    },
    { system, effort: effort ?? null, exchanges },
  );
  return { ok: !errors, source: at.id, file: at.claimsPath, attempts, steps, diagnostics: found, counts, model: { ...llm.spend }, resolved, journal };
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
