// Time. The core knows no calendar: a world has one linear axis of numbers, and a
// point in time is a span on it. Calendars are plugins that turn text into spans and back.

import type { Span } from "./types.ts";

export interface ParsedTime {
  span: Span;
  approx?: boolean;
}

export interface Calendar {
  id: string;
  kind: string;
  /** Returns null when the text is not a date in this calendar. */
  parse(text: string): ParsedTime | null;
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

export const spanOf = (from: number, to: number = from): Span => ({ from, to });
export const within = (inner: Span, outer: Span) => inner.from >= outer.from && inner.to <= outer.to;
export const overlaps = (a: Span, b: Span) => a.from <= b.to && b.from <= a.to;

/** Small seeded random generator (mulberry32), so runs can be replayed. */
export function makeRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    /** A number in [min, max). */
    between: (min: number, max: number) => min + next() * (max - min),
    int: (min: number, max: number) => Math.floor(min + next() * (max - min + 1)),
    pick: <T>(items: readonly T[]): T | undefined => (items.length ? items[Math.floor(next() * items.length)] : undefined),
    chance: (p: number) => next() < p,
  };
}
export type Rng = ReturnType<typeof makeRng>;
