// Regnal years (年号) layered on top of a base calendar with a `yearSpan`-like year.
// Declared as data: a list of era names and the base-calendar year each one starts in.
//
// The lunisolar year is not computed. A lunar month is mapped to a window of the
// Gregorian year wide enough to contain it, so the result is a span, not a day:
// lunar month m falls somewhere between the 21st of Gregorian month m and the
// 20th of Gregorian month m + 2.

import type { Calendar, CalendarDef, CalendarKind } from "../core/time.ts";
import type { Span } from "../core/types.ts";
import { civil, dayNumber } from "./gregorian.ts";

export interface Era {
  name: string;
  /** Year of the base calendar in which year 1 of the era falls. */
  start: number;
  /** Last base-calendar year of the era. Defaults to the year before the next era starts. */
  end?: number;
}

const DIGITS: Record<string, number> = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

export function fromChineseNumber(s: string): number | null {
  if (s === "元" || s === "正") return 1;
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0;
  let current = 0;
  for (const ch of s) {
    if (ch === "十") {
      total += (current || 1) * 10;
      current = 0;
    } else if (ch === "百") {
      total += (current || 1) * 100;
      current = 0;
    } else if (ch in DIGITS) current = DIGITS[ch];
    else return null;
  }
  return total + current;
}

export function toChineseNumber(n: number): string {
  if (n === 1) return "元";
  const d = "〇一二三四五六七八九";
  if (n < 10) return d[n];
  if (n < 20) return "十" + (n % 10 ? d[n % 10] : "");
  if (n < 100) return d[Math.floor(n / 10)] + "十" + (n % 10 ? d[n % 10] : "");
  return String(n);
}

const SEASON_MONTHS: Record<string, [number, number]> = { 春: [1, 3], 夏: [4, 6], 秋: [7, 9], 冬: [10, 12] };

/** Window of days that contains lunar months `first`..`last` of the year that starts in `year`. */
function lunarWindow(year: number, first: number, last: number): Span {
  const startMonth = first; // Gregorian month `first`, day 21
  const endMonth = last + 2; // Gregorian month `last + 2`, day 20
  const from = dayNumber(year + Math.floor((startMonth - 1) / 12), ((startMonth - 1) % 12) + 1, 21);
  const to = dayNumber(year + Math.floor((endMonth - 1) / 12), ((endMonth - 1) % 12) + 1, 20);
  return { from, to };
}

export const regnal: CalendarKind = (def: CalendarDef): Calendar => {
  const eras = [...((def.eras as Era[]) ?? [])].sort((a, b) => a.start - b.start);
  if (!eras.length || eras.some((e) => typeof e?.name !== "string" || !e.name || typeof e.start !== "number")) {
    throw new Error(`calendar ${def.id}: a regnal calendar needs \`eras\`, each with a name and the year it starts in: [{ name: 建安, start: 196 }]`);
  }
  const names = eras.map((e) => e.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `^(${names.join("|")})(元|[〇一二三四五六七八九十百]+|\\d+)年(?:(春|夏|秋|冬))?(?:闰?(正|[一二三四五六七八九十]+|\\d+)月)?`,
  );
  const endOf = (era: Era) => era.end ?? (eras.find((e) => e.start > era.start)?.start ?? era.start + 200) - 0;

  return {
    id: def.id,
    kind: "regnal",
    parse(text: string): Span | null {
      const m = text.trim().match(pattern);
      if (!m) return null;
      const era = eras.find((e) => e.name === m[1])!;
      const n = fromChineseNumber(m[2]);
      if (!n) return null;
      const year = era.start + n - 1;
      if (m[4]) {
        const month = fromChineseNumber(m[4]);
        if (!month || month > 12) return null;
        return lunarWindow(year, month, month);
      }
      if (m[3]) {
        const [a, b] = SEASON_MONTHS[m[3]];
        return lunarWindow(year, a, b);
      }
      return lunarWindow(year, 1, 12);
    },
    format(span: Span): string {
      const label = (day: number) => {
        // Day 21 of January or later belongs to that Gregorian year's lunar year.
        const { y, m, d } = civil(day);
        const year = m === 1 && d < 21 ? y - 1 : y;
        const era = [...eras].reverse().find((e) => e.start <= year && year <= endOf(e));
        return era ? `${era.name}${toChineseNumber(year - era.start + 1)}年` : `${year}年`;
      };
      const a = label(span.from);
      // Step back over the tail of the window that reaches into the next Gregorian year.
      const b = label(Math.max(span.from, span.to - 51));
      return a === b ? a : `${a}至${b}`;
    },
  };
};
