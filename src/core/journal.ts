// The world's journal: an append-only record of how the world was built, one JSON
// object per line in `journal.jsonl`. Claims files say what is true; the journal
// says what was done, in what order, by whom and with what result. It is part of
// the world and is committed with it. Full model input and output are large, so
// they go to `journal/raw/`, which is not committed; the journal points at them.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface JournalStep {
  /** What was done: fetch, read, extract, write, check, repair. */
  step: string;
  ok: boolean;
  note: string;
  ms?: number;
}

/** One model call of an ingest, as kept in journal/raw/. A call that failed has an `error` and no reply. */
export interface ModelCall {
  step: "extract" | "repair" | "resolve";
  model: string;
  prompt: string;
  /** The instructions of this call, when they differ from the ones the entry starts with. */
  system?: string;
  reply?: string;
  usage?: { input: number; output: number; cached?: number; reasoning?: number };
  ms?: number;
  error?: string;
  /** What the checker found in the file written from this reply. */
  check?: { errors: number; warnings: number; counts: { entities: number; claims: number; events: number }; findings: unknown[] };
}

/** What was decided about one stated value: see src/ingest/resolve.ts. */
export type Verdict = "current" | "former" | "also" | "wrong" | "undecided";

/**
 * One question that adding a source raised, and how it was settled. The world's files hold only the result;
 * this record holds what was weighed, including statements that were removed.
 */
export interface Decision {
  kind: "name" | "value";
  /** The source whose addition raised the question. */
  source: string;
  /** value: the entity the property belongs to. name: the existing entity chosen, absent when it stays a new one. */
  subject?: string;
  /** The entity's name (value), or the name the source introduced (name). */
  name: string;
  prop?: string;
  /** The result in a few words. */
  outcome: string;
  reason: string;
  /** The model that decided. */
  by: string;
  /** False when the answer could not be used and nothing was changed. */
  settled: boolean;
  values?: { text: string; verdict: Verdict; claims: { id: string; source: string; quote?: string }[] }[];
  /** name: the existing entities it could have been. */
  candidates?: string[];
}

export interface JournalEntry {
  id: string;
  at: string;
  /** new (world created), add (raw source added), ingest (claims file written), resolve (open questions of a source settled later). */
  op: "new" | "add" | "ingest" | "resolve";
  /** How an ingest was done: by code from a wiki page, by a model from text, or by hand. */
  kind?: "wiki" | "text" | "manual";
  source?: string;
  /** Claims file, relative to the world directory. */
  file?: string;
  /** Who did it: "code", a model id, or an agent's name. */
  by?: string;
  steps?: JournalStep[];
  result?: { entities: number; claims: number; events: number; errors: number; warnings: number };
  /** Model calls and the tokens they used. `cached` is part of `input`, `reasoning` (thinking) part of `output`. */
  model?: { calls: number; input: number; output: number; cached?: number; reasoning?: number };
  /** Path under journal/raw/ holding the full exchange with the model. */
  raw?: string;
  /** Questions this step raised and how they were settled. */
  resolved?: Decision[];
  note?: string;
}

const pathOf = (worldDir: string) => join(worldDir, "journal.jsonl");

export function readJournal(worldDir: string): JournalEntry[] {
  const path = pathOf(worldDir);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as JournalEntry);
}

let lastStamp = "";
let sameStamp = 0;

export function appendJournal(worldDir: string, entry: Omit<JournalEntry, "id" | "at">, raw?: unknown): JournalEntry {
  const at = new Date().toISOString();
  // The id is the time to the millisecond; entries written within the same one get a number after it.
  const stamp = at.replace(/[-:.TZ]/g, "").slice(0, 17);
  sameStamp = stamp === lastStamp ? sameStamp + 1 : 0;
  lastStamp = stamp;
  const id = `j${stamp}${sameStamp ? `-${sameStamp}` : ""}`;
  const full: JournalEntry = { id, at, ...entry };
  if (raw !== undefined) {
    mkdirSync(join(worldDir, "journal", "raw"), { recursive: true });
    full.raw = join("journal", "raw", `${id}.json`);
    writeFileSync(join(worldDir, full.raw), JSON.stringify(raw, null, 2));
  }
  appendFileSync(pathOf(worldDir), `${JSON.stringify(full)}\n`);
  return full;
}

/**
 * The order in which the claims files entered the world. Files named in the
 * journal come in journal order. Files the journal does not know (made outside
 * kworld) come first, hand-written ones last among them, since they usually
 * build on what the sources say.
 */
export function buildOrder(files: string[], journal: JournalEntry[]): string[] {
  const first = new Map<string, number>();
  journal.forEach((e, i) => {
    if (e.op === "ingest" && e.file && !first.has(e.file)) first.set(e.file, i);
  });
  const authored = (f: string) => f.split("/")[1] === "authored";
  return [...files].sort((a, b) => {
    const ja = first.get(a);
    const jb = first.get(b);
    if (ja !== undefined || jb !== undefined) return (ja ?? -1) - (jb ?? -1);
    return Number(authored(a)) - Number(authored(b)) || (a < b ? -1 : a > b ? 1 : 0);
  });
}
