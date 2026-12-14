// A made-up calendar declared as data: months, an optional leap rule and optional eras.
// Axis unit: one day. `epoch` is the axis value of day 1, month 1, year 1 (default 0).
//
// Date syntax: `[Era ]Y`, `[Era ]Y-M` or `[Era ]Y-M-D`; M is a month number or a month name.

import type { Calendar, CalendarDef, CalendarKind, ParsedTime } from "../core/time.ts";
import type { Span } from "../core/types.ts";

interface Month {
  name: string;
  days: number;
}
interface Leap {
  /** A leap year is every `every`-th year. */
  every: number;
  /** 1-based month that gets the extra days. */
  month: number;
  days?: number;
}
interface DeclaredEra {
  name: string;
  /** Year 1 of the era is this absolute year. */
  start: number;
}

export const declared: CalendarKind = (def: CalendarDef): Calendar => {
  const months = (def.months as Month[]) ?? [];
  const leap = def.leap as Leap | undefined;
  const eras = [...((def.eras as DeclaredEra[]) ?? [])].sort((a, b) => a.start - b.start);
  const epoch = (def.epoch as number) ?? 0;
  if (!months.length) throw new Error(`calendar ${def.id}: needs at least one month`);

  const baseYear = months.reduce((n, m) => n + m.days, 0);
  const isLeap = (y: number) => !!leap && y % leap.every === 0;
  const monthDays = (y: number, m: number) => months[m - 1].days + (isLeap(y) && leap!.month === m ? (leap!.days ?? 1) : 0);
  const yearDays = (y: number) => baseYear + (isLeap(y) ? (leap!.days ?? 1) : 0);
  const leapsBefore = (y: number) => (leap ? Math.floor((y - 1) / leap.every) : 0);
  const yearStart = (y: number) => epoch + (y - 1) * baseYear + leapsBefore(y) * (leap?.days ?? 1);
  const monthStart = (y: number, m: number) => {
    let n = yearStart(y);
    for (let i = 1; i < m; i++) n += monthDays(y, i);
    return n;
  };

  const monthIndex = (s: string) => {
    if (/^\d+$/.test(s)) return Number(s);
    const i = months.findIndex((m) => m.name.toLowerCase() === s.toLowerCase());
    return i < 0 ? 0 : i + 1;
  };

  const toDate = (day: number) => {
    let y = Math.max(1, Math.floor((day - epoch) / (baseYear + 1)) + 1);
    while (yearStart(y + 1) <= day) y++;
    while (yearStart(y) > day) y--;
    let m = 1;
    while (m < months.length && monthStart(y, m + 1) <= day) m++;
    return { y, m, d: day - monthStart(y, m) + 1 };
  };
  const eraLabel = (y: number) => {
    const era = [...eras].reverse().find((e) => e.start <= y);
    return era ? `${era.name} ${y - era.start + 1}` : String(y);
  };

  return {
    id: def.id,
    kind: "declared",
    parse(text: string): ParsedTime | null {
      let rest = text.trim();
      let offset = 0;
      const era = eras.find((e) => rest.toLowerCase().startsWith(e.name.toLowerCase() + " "));
      if (era) {
        rest = rest.slice(era.name.length).trim();
        offset = era.start - 1;
      } else if (eras.length && !/^-?\d/.test(rest)) return null;
      const m = rest.match(/^(-?\d+)(?:-([^-]+?))?(?:-(\d+))?$/);
      if (!m) return null;
      const y = Number(m[1]) + offset;
      if (!m[2]) return { span: { from: yearStart(y), to: yearStart(y) + yearDays(y) - 1 } };
      const mo = monthIndex(m[2]);
      if (mo < 1 || mo > months.length) return null;
      if (!m[3]) return { span: { from: monthStart(y, mo), to: monthStart(y, mo) + monthDays(y, mo) - 1 } };
      const d = Number(m[3]);
      if (d < 1 || d > monthDays(y, mo)) return null;
      const n = monthStart(y, mo) + d - 1;
      return { span: { from: n, to: n } };
    },
    format(span: Span): string {
      const a = toDate(span.from);
      const b = toDate(span.to);
      const full = (x: { y: number; m: number; d: number }) => `${eraLabel(x.y)}-${months[x.m - 1].name}-${x.d}`;
      if (span.from === span.to) return full(a);
      if (a.y === b.y && span.from === yearStart(a.y) && span.to === yearStart(a.y) + yearDays(a.y) - 1) return eraLabel(a.y);
      if (a.y === b.y && a.m === b.m && a.d === 1 && b.d === monthDays(b.y, b.m)) return `${eraLabel(a.y)}-${months[a.m - 1].name}`;
      return `${full(a)} to ${full(b)}`;
    },
  };
};
