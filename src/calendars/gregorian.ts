// Earth's Gregorian calendar (proleptic). Axis unit: one day; day 0 is 0001-01-01.
// Date syntax is a subset of EDTF (ISO 8601-2): years, months, days, intervals with
// open ends, unspecified digits (228X, 22XX), and the ? ~ % marks for uncertain dates.

import type { Calendar, CalendarKind, ParsedTime } from "../core/time.ts";
import { OPEN } from "../core/time.ts";
import type { Span } from "../core/types.ts";

const EPOCH_SHIFT = 719162; // days from 0001-01-01 to 1970-01-01

/** Days since 0001-01-01 for a civil date (Howard Hinnant's algorithm). */
export function dayNumber(y: number, m: number, d: number): number {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468 + EPOCH_SHIFT;
}

export function civil(day: number): { y: number; m: number; d: number } {
  const z = day - EPOCH_SHIFT + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: yoe + era * 400 + (m <= 2 ? 1 : 0), m, d };
}

const daysIn = (y: number, m: number) => dayNumber(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, 1) - dayNumber(y, m, 1);
export const yearSpan = (y: number): Span => ({ from: dayNumber(y, 1, 1), to: dayNumber(y, 12, 31) });

function parseOne(text: string): Span | null {
  let m: RegExpMatchArray | null;
  if ((m = text.match(/^(-?\d{1,6})$/))) return yearSpan(Number(m[1]));
  if ((m = text.match(/^(-?\d{2})XX$/))) {
    const y = Number(m[1]) * 100;
    return { from: dayNumber(y, 1, 1), to: dayNumber(y + 99, 12, 31) };
  }
  if ((m = text.match(/^(-?\d{3})X$/))) {
    const y = Number(m[1]) * 10;
    return { from: dayNumber(y, 1, 1), to: dayNumber(y + 9, 12, 31) };
  }
  if ((m = text.match(/^(-?\d{1,6})-(\d{2})$/))) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) return null;
    return { from: dayNumber(y, mo, 1), to: dayNumber(y, mo, daysIn(y, mo)) };
  }
  if ((m = text.match(/^(-?\d{1,6})-(\d{2})-(\d{2})$/))) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return null;
    const n = dayNumber(y, mo, d);
    return { from: n, to: n };
  }
  return null;
}

export function parseEdtf(input: string): ParsedTime | null {
  let text = input.trim();
  let approx = false;
  const strip = (s: string) => {
    const m = s.match(/^(.*?)[?~%]$/);
    if (m) approx = true;
    return m ? m[1] : s;
  };
  if (text.includes("/")) {
    const [a, b, ...rest] = text.split("/");
    if (rest.length) return null;
    const open = (s: string) => s === ".." || s === "";
    const from = open(a) ? null : parseOne(strip(a));
    const to = open(b) ? null : parseOne(strip(b));
    if ((!open(a) && !from) || (!open(b) && !to) || (!from && !to)) return null;
    return { span: { from: from ? from.from : -OPEN, to: to ? to.to : OPEN }, approx: approx || undefined };
  }
  text = strip(text);
  const span = parseOne(text);
  return span ? { span, approx: approx || undefined } : null;
}

const pad = (n: number, w: number) => (n < 0 ? "-" : "") + String(Math.abs(n)).padStart(w, "0");
const iso = (day: number) => {
  const { y, m, d } = civil(day);
  return `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;
};

export function formatEdtf(span: Span): string {
  if (span.from <= -OPEN && span.to >= OPEN) return "..";
  if (span.from <= -OPEN) return `../${iso(span.to)}`;
  if (span.to >= OPEN) return `${iso(span.from)}/..`;
  if (span.from === span.to) return iso(span.from);
  const a = civil(span.from);
  const b = civil(span.to);
  if (a.y === b.y && a.m === 1 && a.d === 1 && b.m === 12 && b.d === 31) return pad(a.y, 4);
  if (a.y === b.y && a.m === b.m && a.d === 1 && b.d === daysIn(b.y, b.m)) return `${pad(a.y, 4)}-${pad(a.m, 2)}`;
  return `${iso(span.from)}/${iso(span.to)}`;
}

export const gregorian: CalendarKind = (def): Calendar => ({
  id: def.id,
  kind: "gregorian",
  parse: parseEdtf,
  format: formatEdtf,
});
