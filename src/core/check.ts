// The checker. Schema-level checks come from the declarations in packs; code rules
// are pack constraints.

import type { CheckContext, ConstraintDef, Finding, PropDef, Trigger } from "./pack.ts";
import { isRef, type Changeset, type Claim, type Diagnostic, type Severity, type Value, type WorldEvent } from "./types.ts";
import type { Staged, World } from "./world.ts";

/** What each diagnostic code means and how to fix it. Printed by `kworld explain`. */
export const DIAGNOSTIC_DOCS: Record<string, string> = {
  "file.syntax": "The file is not valid YAML. Fix the syntax at the given line.",
  "file.shape": "The file does not follow the format. `kworld schema` prints the format as JSON Schema.",
  "pack.untrusted": "A local pack is code. It is loaded only when world.yaml lists it under `trust:`.",
  "pack.load_failed": "The pack's pack.ts could not be imported. The message carries the import error.",
  "source.duplicate": "Two claims files declare the same source id. Each source needs its own id.",
  "merge.ambiguous_name": "A name in a claims file matches several entities of the same type. Add `id:` to the entity in that file.",
  "merge.type_mismatch": "A file declares an entity with a type that differs from the type the entity already has.",
  "ref.unresolved": "A name does not match any entity. Declare the entity in the same file or use an existing id.",
  "ref.ambiguous": "A name matches several entities. Use the id.",
  "ref.dangling": "A soft claim points at something that is not in the world yet. Ingesting that page or chapter resolves it.",
  "claim.no_value": "A claim needs `value:` or `ref:`.",
  "schema.unknown_type": "The entity type is not a word of this world. Use one that is (`kworld schema`), or declare it under `rules.types` in the claims file that needs it.",
  "schema.unknown_prop": "The property is not a word of this world. Use one that is (`kworld schema`), or declare it under `rules.props` in the claims file that needs it.",
  "schema.unknown_event_type": "The event type is not a word of this world. Use one that is (`kworld schema`), or declare it under `rules.eventTypes` in the claims file that needs it.",
  "calendar.unknown_kind": "A calendar is declared with a kind kworld has no code for.",
  "calendar.invalid": "A calendar's declaration lacks what its kind needs. The message says what.",
  "schema.prop_domain": "The property is declared for other entity types than the one it is used on.",
  "schema.value_type": "The value has the wrong kind for the property (string, number, boolean or ref).",
  "schema.ref_type": "The property expects a reference to another type of entity.",
  "quote.not_found": "The quoted words do not occur in the source text. Copy them exactly from the source.",
  "time.unparsed": "No calendar of the world could read the date text, so the event was placed by its neighbours. Give a date only when the source states one.",
  "conflict.values": "Sources give different values for a property that holds one value at a time, and nothing has settled which one holds. Ingest settles this when it adds a source; `kworld resolve` does it for sources already in the world.",
  "rule.failed": "A pack rule threw an error while running.",
};

const ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export const hasErrors = (ds: Diagnostic[]) => ds.some((d) => d.severity === "error");

export function sortDiagnostics(ds: Diagnostic[]): Diagnostic[] {
  return [...ds].sort(
    (a, b) => ORDER[a.severity] - ORDER[b.severity] || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0),
  );
}

export interface RuleSetting {
  enabled: boolean;
  severity: Severity;
  params: Record<string, unknown>;
}

/** A rule's setting for this world: the pack's default, changed by `rules:` in world.yaml. */
export function ruleSetting(world: World, rule: Pick<ConstraintDef, "id" | "severity" | "params">): RuleSetting {
  const base: RuleSetting = { enabled: true, severity: rule.severity ?? "error", params: { ...rule.params } };
  const s = world.config.rules?.[rule.id];
  if (s === undefined) return base;
  if (typeof s === "boolean") return { ...base, enabled: s };
  return { enabled: s.enabled ?? true, severity: s.severity ?? base.severity, params: { ...base.params, ...s.params } };
}

const kindOf = (v: Value) => (isRef(v) ? "ref" : typeof v);

function checkClaimSchema(world: World, c: Claim, out: Diagnostic[]) {
  const at = { file: c.file, line: c.line, subject: c.subject, evidence: [c.id] };
  const def: (PropDef & { pack: string }) | undefined = world.registry.props.get(c.prop);
  if (!def) {
    out.push({ code: "schema.unknown_prop", severity: "warning", message: `unknown property "${c.prop}"`, ...at, fix: "Use a property of the world's vocabulary, or declare this one under `rules.props` in this file." });
    return;
  }
  const subject = world.entities.get(c.subject);
  if (subject && def.on !== "*" && !def.on.some((t) => world.registry.isA(subject.type, t))) {
    out.push({ code: "schema.prop_domain", severity: "warning", message: `"${c.prop}" is for ${def.on.join(", ")}, but ${c.subject} is a ${subject.type}`, ...at });
  }
  const want = def.value.startsWith("ref") ? "ref" : def.value;
  const got = kindOf(c.value);
  if (want === "ref" && got === "string") {
    out.push({ code: "ref.dangling", severity: "info", message: `${c.subject} ${c.prop} points at "${c.value}", which is not in the world yet`, ...at });
  } else if (want !== got) {
    out.push({ code: "schema.value_type", severity: "error", message: `"${c.prop}" takes a ${want}, got a ${got}`, ...at });
  } else if (isRef(c.value) && def.value.includes(":")) {
    const wantType = def.value.split(":")[1];
    const target = world.entities.get(c.value.ref);
    if (target && !world.registry.isA(target.type, wantType)) {
      out.push({ code: "schema.ref_type", severity: "warning", message: `"${c.prop}" points at a ${wantType}, but ${target.id} is a ${target.type}`, ...at });
    }
  }
}

function checkQuote(world: World, item: { quote?: string; source: string; file?: string; line?: number; id: string }, out: Diagnostic[]) {
  if (!item.quote) return;
  const text = world.sourceText(item.source);
  if (text === null || text.includes(item.quote)) return;
  out.push({
    code: "quote.not_found",
    severity: "warning",
    message: `quote not found in the source text: "${item.quote.slice(0, 40)}"`,
    file: item.file,
    line: item.line,
    evidence: [item.id],
    fix: "Copy the words exactly as they appear in the source.",
  });
}

function checkEventSchema(world: World, e: WorldEvent, out: Diagnostic[]) {
  if (!world.registry.eventTypes.has(e.type)) {
    out.push({ code: "schema.unknown_event_type", severity: "warning", message: `unknown event type "${e.type}"`, file: e.file, line: e.line, evidence: [e.id], fix: "Use an event type of the world's vocabulary, or declare this one under `rules.eventTypes` in this file." });
  }
  if (e.time.text && (!e.time.span || e.time.inferred)) {
    out.push({ code: "time.unparsed", severity: "info", message: `no calendar could read the date "${e.time.text}"`, file: e.file, line: e.line, evidence: [e.id] });
  }
}

function matches(trigger: Trigger, kind: "world" | "event" | "claim", name?: string) {
  if (trigger === kind) return true;
  const [k, n] = trigger.split(":");
  return k === kind && n === name;
}

function runConstraints(world: World, kind: "world" | "event" | "claim", item: WorldEvent | Claim | undefined, out: Diagnostic[]) {
  const name = kind === "event" ? (item as WorldEvent).type : kind === "claim" ? (item as Claim).prop : undefined;
  for (const rule of world.registry.constraints.values()) {
    if (!rule.on.some((t) => matches(t, kind, name))) continue;
    const setting = ruleSetting(world, rule);
    if (!setting.enabled) continue;
    const order = kind === "event" && (item as WorldEvent).order >= 0 ? (item as WorldEvent).order : undefined;
    const ctx: CheckContext = {
      world,
      state: world.state(order ?? Number.POSITIVE_INFINITY, kind === "event" ? (item as WorldEvent).key : undefined),
      event: kind === "event" ? (item as WorldEvent) : undefined,
      claim: kind === "claim" ? (item as Claim) : undefined,
      params: setting.params,
    };
    let findings: Finding[] = [];
    try {
      const r = rule.check(ctx);
      findings = r ? (Array.isArray(r) ? r : [r]) : [];
    } catch (e) {
      out.push({ code: "rule.failed", severity: "warning", rule: rule.id, message: `rule ${rule.id} threw: ${(e as Error).message}` });
    }
    for (const f of findings) {
      // A rule on the whole world has no item of its own. Its finding is reported where the last claim or event
      // of its evidence is written: the statement that made the world break the rule.
      const at = item ?? originOf(world, f.evidence);
      out.push({
        code: rule.id,
        rule: rule.id,
        severity: f.severity ?? setting.severity,
        message: f.message,
        file: at?.file,
        line: at?.line,
        subject: f.subject,
        evidence: f.evidence,
        fix: f.fix,
      });
    }
  }
}

/** The claim or event that the last usable id of `evidence` names. An effect's claim is written in its event. */
function originOf(world: World, evidence?: string[]): { file?: string; line?: number } | undefined {
  for (const id of [...(evidence ?? [])].reverse()) {
    const claim = world.claims.find((c) => c.id === id);
    const hit = (claim?.file ? claim : undefined) ?? world.events.find((e) => e.id === (claim?.startedBy ?? id));
    if (hit?.file) return hit;
  }
  return undefined;
}

export interface ValueConflict {
  subject: string;
  prop: string;
  /** The claims that disagree, grouped by the value they state. */
  values: Claim[][];
  /** The claims marked preferred state one value: the question was answered, and reads return that value. */
  settled: boolean;
}

const valueKey = (v: Value) => (isRef(v) ? `ref:${v.ref}` : `${typeof v}:${v}`);

/**
 * Properties that hold one value at a time and have several stated values for one entity. Facts that events
 * start or end, facts with dates and former values are history, not disagreement. The world's ranking of its
 * sources is a decision already made, so only the claims of the most trusted sources count, and with them any
 * claim marked preferred, since that one wins a read whatever its source.
 */
export function valueConflicts(world: World): ValueConflict[] {
  const groups = new Map<string, Claim[]>();
  for (const c of world.claims) {
    if (c.startedBy || c.endedBy || c.rank === "deprecated" || c.from?.span || c.to?.span) continue;
    const def = world.registry.props.get(c.prop);
    if (!def || def.many) continue;
    const key = `${c.subject}\u0000${c.prop}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(c);
  }
  const tier = (c: Claim) => world.tier(world.sources.get(c.source));
  const out: ValueConflict[] = [];
  for (const all of groups.values()) {
    const best = Math.min(...all.map(tier));
    const members = all.filter((c) => tier(c) === best || c.rank === "preferred");
    const byValue = new Map<string, Claim[]>();
    for (const c of members) byValue.set(valueKey(c.value), [...(byValue.get(valueKey(c.value)) ?? []), c]);
    const chosen = new Set(members.filter((c) => c.rank === "preferred").map((c) => valueKey(c.value)));
    if (byValue.size > 1) out.push({ subject: members[0]!.subject, prop: members[0]!.prop, values: [...byValue.values()], settled: chosen.size === 1 });
  }
  return out;
}

function findConflicts(world: World, out: Diagnostic[]) {
  const show = (v: Value) => (isRef(v) ? v.ref : String(v));
  for (const q of valueConflicts(world)) {
    if (q.settled) continue;
    const claims = q.values.flat();
    const winner = world.state().value(q.subject, q.prop);
    out.push({
      code: "conflict.values",
      severity: "warning",
      message: `${q.subject} has ${q.values.length} values for "${q.prop}": ${claims.map((x) => `${show(x.value)} (${x.source})`).join("; ")}. Reads return ${winner === undefined ? "none" : show(winner)}.`,
      subject: q.subject,
      file: claims[0]!.file,
      line: claims[0]!.line,
      evidence: claims.map((x) => x.id),
      fix: "Run `kworld resolve` to have the judge model settle it. By hand: mark the current value `rank: preferred` or a former one `rank: deprecated`, give the claims dates, or rank the sources under `sources.ranking` in world.yaml.",
    });
  }
}

/** Checks the whole world. */
export function checkWorld(world: World): Diagnostic[] {
  const out: Diagnostic[] = [...world.loadDiagnostics];
  for (const e of world.entities.values()) {
    if (!world.registry.types.has(e.type)) {
      const src = world.sources.get(e.sources[0]);
      out.push({ code: "schema.unknown_type", severity: "error", message: `${e.id} has unknown type "${e.type}"`, subject: e.id, file: src?.file, fix: "Use a type of the world's vocabulary, or declare this one under `rules.types` in this file." });
    }
  }
  for (const c of world.claims) {
    checkClaimSchema(world, c, out);
    if (!c.startedBy) checkQuote(world, c, out);
    runConstraints(world, "claim", c, out);
  }
  for (const e of world.events) {
    checkEventSchema(world, e, out);
    checkQuote(world, e, out);
    runConstraints(world, "event", e, out);
  }
  findConflicts(world, out);
  runConstraints(world, "world", undefined, out);
  return sortDiagnostics(out);
}

export interface SourceReport {
  /** Names the source declares, and the claims and events it put into the world. */
  counts: { entities: number; claims: number; events: number };
  /** What the checker says about the source's file, notes left out. */
  found: Diagnostic[];
  errors: number;
  warnings: number;
  /** The same in a line of text, for a journal step. */
  note: string;
}

/** What one source put into the world and what the checker says about its file. */
export function sourceReport(world: World, sourceId: string, file = world.sources.get(sourceId)?.file, all = checkWorld(world)): SourceReport {
  const found = all.filter((d) => file !== undefined && d.file === file && d.severity !== "info");
  const errors = found.filter((d) => d.severity === "error").length;
  const warnings = found.length - errors;
  const counts = {
    entities: world.decisions.filter((d) => d.source === sourceId).length,
    claims: world.claims.filter((c) => c.source === sourceId).length,
    events: world.events.filter((e) => e.source === sourceId).length,
  };
  const note = errors ? `${errors} errors, ${warnings} warnings` : `no errors, ${warnings} warnings; ${counts.entities} names, ${counts.claims} claims, ${counts.events} events`;
  return { counts, found, errors, warnings, note };
}

/** Checks events and claims that are staged but not yet committed. */
export function checkStaged(world: World, staged: Staged): Diagnostic[] {
  const out: Diagnostic[] = [...staged.diagnostics];
  for (const c of staged.claims) {
    checkClaimSchema(world, c, out);
    runConstraints(world, "claim", c, out);
  }
  for (const e of staged.events) {
    checkEventSchema(world, e, out);
    runConstraints(world, "event", e, out);
    for (const fx of e.effects) {
      if (fx.value === undefined) continue;
      const probe: Claim = { id: `${e.id}/effect`, subject: fx.subject, prop: fx.prop, value: fx.value, source: e.source, status: e.status, rank: "normal" };
      checkClaimSchema(world, probe, out);
    }
  }
  return sortDiagnostics(out);
}

export interface ApplyResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  events: WorldEvent[];
}

/**
 * How a run changes the world: stage the change, check it, then commit or reject.
 * A change with any error-level diagnostic is rejected and leaves the world as it was.
 */
export function applyChangeset(world: World, cs: Changeset, now: number): ApplyResult {
  const staged = world.stage(cs, now);
  const diagnostics = checkStaged(world, staged);
  if (hasErrors(diagnostics)) return { ok: false, diagnostics, events: [] };
  world.commit(staged);
  return { ok: true, diagnostics, events: staged.events };
}
