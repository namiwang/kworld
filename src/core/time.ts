// Time. The core knows no calendar: a world has one linear axis of numbers, and a
// point in time is a span on it. Calendars are plugins that turn text into spans and back.

import type { Span } from "./types.ts";

export interface Calendar {
  id: string;
  kind: string;
  /** Returns null when the text is not a date in this calendar. */
  parse(text: string): Span | null;
  format(span: Span): string;
}

/** Data that declares a calendar: `{ id, kind, ...options }`. */
export interface CalendarDef {
  id: string;
  kind: string;
  [option: string]: unknown;
}

/** Builds a calendar from its declaration. `get` looks up calendars declared earlier. */
export type CalendarKind = (def: CalendarDef, get: (id: string) => Calendar) => Calendar;

/** Stands for "no bound" in a span. Kept finite so spans survive JSON. */
export const OPEN = 1e15;
