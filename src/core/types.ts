// Core data types. Everything else in kworld reads or writes these.

/** A stretch of the world's time axis, in axis units, both ends included. */
export type Span = { from: number; to: number };

/** A point in world time: the date as written, the calendar that reads it, and the resolved span. */
export interface TimeRef {
  text?: string;
  calendar?: string;
  span?: Span;
  /** The span was not stated by the source; it was filled in from neighbouring events. */
  inferred?: boolean;
  /** The source marked the date as approximate or uncertain. */
  approx?: boolean;
}

export type Ref = { ref: string };
export type Value = string | number | boolean | Ref;

export const isRef = (v: unknown): v is Ref =>
  typeof v === "object" && v !== null && typeof (v as Ref).ref === "string";

/** Points a claim at the source text. Same fields as a W3C Web Annotation TextQuoteSelector. */
export interface Quote {
  exact: string;
  prefix?: string;
  suffix?: string;
}

/** Where a fact came from: a source text, a person writing by hand, or a run. */
export type Status = "source" | "authored" | "generated";
/** Same meaning as Wikibase statement ranks. */
export type Rank = "preferred" | "normal" | "deprecated";
export type Severity = "error" | "warning" | "info";

export interface Source {
  id: string;
  kind: "chapter" | "wiki" | "authored" | "run";
  title?: string;
  /** The larger work this source belongs to, e.g. a novel. */
  work?: string;
  /** Position inside the work (chapter number). */
  position?: number;
  /** Path of the raw text, relative to the world directory. */
  text?: string;
  url?: string;
  license?: string;
  revision?: string;
  /** PROV terms: who or what produced the claims file, and when. */
  wasAttributedTo?: string;
  wasGeneratedBy?: string;
  generatedAt?: string;
  /** Path of the claims file, relative to the world directory. */
  file?: string;
}

export interface Entity {
  id: string;
  type: string;
  names: string[];
  summary?: string;
  /** Type-specific fields, namespaced by pack id. */
  payload: Record<string, Record<string, unknown>>;
  sources: string[];
}

export interface Claim {
  id: string;
  subject: string;
  prop: string;
  value: Value;
  qualifiers?: Record<string, Value>;
  /** World time during which the claim holds. */
  from?: TimeRef;
  to?: TimeRef;
  /** Events that started and ended the claim, and their place in the timeline. */
  startedBy?: string;
  endedBy?: string;
  fromOrder?: number;
  toOrder?: number;
  source: string;
  status: Status;
  rank: Rank;
  quote?: Quote;
  /** Record time: when the claim entered the world data. */
  recordedAt?: string;
  knowers?: string[];
  file?: string;
  line?: number;
  /** Place in the `claims:` list of its file, for claims a file states (not those an event started). */
  index?: number;
}

export interface Effect {
  subject: string;
  prop: string;
  value?: Value;
  qualifiers?: Record<string, Value>;
  /** set: replace the current value; add: add one more value; end: stop the current value. */
  op: "set" | "add" | "end";
}

export interface Participant {
  id: string;
  role?: string;
}

export interface WorldEvent {
  id: string;
  type: string;
  title: string;
  summary?: string;
  time: TimeRef;
  /** Place in the world's timeline, 0-based. Recomputed on every load. */
  order: number;
  /** Position on the time axis used for sorting. Inside one work, narrative order wins over loose dates. */
  key: number;
  participants: Participant[];
  place?: string;
  /** Entity that stands for this event when other sources refer to it by name. */
  about?: string;
  parent?: string;
  after?: string[];
  effects: Effect[];
  source: string;
  status: Status;
  quote?: Quote;
  file?: string;
  line?: number;
}

export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  /** Rule id, when a pack rule produced the diagnostic. */
  rule?: string;
  file?: string;
  line?: number;
  subject?: string;
  /** Claim or event ids that support the diagnostic. */
  evidence?: string[];
  fix?: string;
}

// ---- Drafts: the same things as written in a claims file, before names are resolved. ----

export interface EntityDraft {
  key: string;
  id?: string;
  type: string;
  names?: string[];
  summary?: string;
  payload?: Record<string, Record<string, unknown>>;
  line?: number;
}

export type TimeDraft = string | { text: string; calendar?: string };
export type QuoteDraft = string | Quote;

export interface ClaimDraft {
  id?: string;
  subject: string;
  prop: string;
  value?: Value;
  /** Shorthand for `value: { ref: ... }`. */
  ref?: string;
  qualifiers?: Record<string, Value>;
  from?: TimeDraft;
  to?: TimeDraft;
  rank?: Rank;
  quote?: QuoteDraft;
  knowers?: string[];
  /** A soft claim that points at an unknown entity is kept as text instead of failing. */
  soft?: boolean;
  line?: number;
}

export interface EffectDraft {
  subject: string;
  prop: string;
  value?: Value;
  ref?: string;
  qualifiers?: Record<string, Value>;
  op?: "set" | "add" | "end";
}

export interface EventDraft {
  id?: string;
  type: string;
  title: string;
  summary?: string;
  time?: TimeDraft;
  after?: string[];
  parent?: string;
  participants?: (string | { who: string; role?: string })[];
  place?: string;
  about?: string;
  effects?: EffectDraft[];
  quote?: QuoteDraft;
  /** Set by the run time: the resolved span, so no calendar parsing is needed. */
  span?: Span;
  line?: number;
}

/** One unit of change. Ingest, runs and hand edits all go through this shape. */
export interface Changeset {
  source: Source;
  status: Status;
  entities: EntityDraft[];
  claims: ClaimDraft[];
  events: EventDraft[];
}

/** A record of how one mention in a source was matched to an entity. */
export interface MergeDecision {
  source: string;
  key: string;
  entity: string;
  how: "explicit id" | "matched by name" | "new entity" | "ambiguous name";
  detail?: string;
}

export class KworldError extends Error {
  constructor(
    public code: string,
    message: string,
    public hint?: string,
  ) {
    super(message);
  }
}
