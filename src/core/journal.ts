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

export interface JournalEntry {
  id: string;
  at: string;
  /** new (world created), add (raw source added), ingest (claims file written), remove. */
  op: "new" | "add" | "ingest" | "remove";
  /** How an ingest was done: by code from a wiki page, by a model from text, or by hand. */
  kind?: "wiki" | "text" | "manual";
  source?: string;
  /** Claims file, relative to the world directory. */
  file?: string;
  /** Who did it: "code", a model id, or an agent's name. */
  by?: string;
  steps?: JournalStep[];
  result?: { entities: number; claims: number; events: number; errors: number; warnings: number };
  /** Model calls, tokens and estimated cost. `cached` is part of `input`, `reasoning` part of `output`; `unpriced` counts calls to models with no known price. */
  model?: { calls: number; input: number; output: number; cost: number; cached?: number; reasoning?: number; unpriced?: number };
  /** Path under journal/raw/ holding the full exchange with the model. */
  raw?: string;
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

export function appendJournal(worldDir: string, entry: Omit<JournalEntry, "id" | "at">, raw?: unknown): JournalEntry {
  const at = new Date().toISOString();
  const id = `j${at.replace(/[-:.TZ]/g, "").slice(0, 17)}`;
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
 * journal come in journal order. Files the journal does not know (written by
 * hand or before the journal existed) come first, hand-written ones last among
 * them, since they usually build on what the sources say.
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
