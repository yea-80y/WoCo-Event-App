/**
 * Dates and times as people write them on a page: "Sat 30 Jan 27", "January 6, 2027 | 19:00",
 * "Thu 4 - Sat 13 Feb". Read word by word, never by one long pattern: the page is a stranger's,
 * and the work must grow with its length and no faster.
 */

export interface Today {
  /** `YYYY-MM-DD` on this device: a date without a year is the next one there is. */
  day: string;
  /** The page's own language, for its month and day names. English is always read too. */
  lang?: string;
}

export interface WrittenDate {
  /** `YYYY-MM-DD`. */
  day: string;
  from: number;
  to: number;
  /** The first of a run of days: "4 - 13 Feb". */
  runs?: true;
}
export interface WrittenTime { time: string; from: number; to: number }

interface Word { text: string; from: number; to: number; number: number | null }
interface Names { months: Map<string, number>; weekdays: Map<string, number>; monthFirst: boolean }

const DAY = 86_400_000;
const utc = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d);
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const plain = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const namesFor = new Map<string, Names>();
/** English is written out here: browsers shorten it differently ("Sep", "Sept"). Another language's names are the browser's own. */
function namesIn(lang: string | undefined): Names {
  const key = lang ?? "";
  const known = namesFor.get(key);
  if (known) return known;
  const names: Names = { months: new Map(), weekdays: new Map(), monthFirst: /^en-us\b/i.test(key) };
  /** A name whole, or cut short anywhere it still means one thing. Two letters are a word of their own somewhere: "do", "ma". */
  const learn = (into: Map<string, number>, all: string[]) => all.forEach((name, n) => {
    for (let end = name.length; end >= 3; end--) {
      const word = name.slice(0, end);
      if (!into.has(word) && !all.some((other, o) => o !== n && other.startsWith(word))) into.set(word, n);
    }
  });
  learn(names.months, MONTHS);
  learn(names.weekdays, WEEKDAYS);
  if (lang && !/^en\b/i.test(lang)) {
    try {
      const letters = (s: string) => plain(s).replace(/[^\p{L}]/gu, "");
      for (const style of ["long", "short"] as const) {
        const month = new Intl.DateTimeFormat(lang, { month: style, day: "numeric", timeZone: "UTC" });
        const alone = new Intl.DateTimeFormat(lang, { month: style, timeZone: "UTC" });
        const weekday = new Intl.DateTimeFormat(lang, { weekday: style, timeZone: "UTC" });
        learn(names.months, MONTHS.map((_, m) => letters(month.formatToParts(utc(2027, m + 1, 4)).find((p) => p.type === "month")?.value ?? "")));
        learn(names.months, MONTHS.map((_, m) => letters(alone.format(utc(2027, m + 1, 4)))));
        learn(names.weekdays, WEEKDAYS.map((_, d) => letters(weekday.format(utc(2027, 8, 1 + d)))));
      }
    } catch { /* a language tag that is none */ }
  }
  namesFor.set(key, names);
  return names;
}

/** Runs of letters and runs of digits, each with where it stands. */
function wordsOf(text: string): Word[] {
  const out: Word[] = [];
  for (const m of text.matchAll(/\p{Nd}+|[\p{L}\p{M}]+/gu)) {
    const digits = /^\d{1,4}$/.test(m[0]);
    out.push({ text: digits ? m[0] : plain(m[0]), from: m.index, to: m.index + m[0].length, number: digits ? Number(m[0]) : null });
  }
  return out;
}

const ORDINALS = new Set(["st", "nd", "rd", "th"]);
const realDay = (y: number, m: number, d: number): boolean => m >= 1 && m <= 12 && d >= 1 && new Date(utc(y, m, d)).getUTCDate() === d;

/** Without a year it is the one its weekday falls in, else the next there is; one just gone is over, not next year's. */
function yearFor(m: number, d: number, weekday: number | undefined, today: number): number | null {
  const now = new Date(today).getUTCFullYear();
  const years = [now, now + 1, now - 1, now + 2].filter((y) => realDay(y, m, d) && (weekday === undefined || new Date(utc(y, m, d)).getUTCDay() === weekday));
  return years.find((y) => utc(y, m, d) >= today && utc(y, m, d) < today + 300 * DAY) ?? years.find((y) => utc(y, m, d) < today && utc(y, m, d) > today - 65 * DAY) ?? years[0] ?? null;
}

export function datesIn(text: string, today: Today): WrittenDate[] {
  const { months, weekdays, monthFirst } = namesIn(today.lang);
  const now = Date.parse(`${today.day}T00:00:00Z`), thisYear = Number(today.day.slice(0, 4));
  const words = wordsOf(text);
  const out: WrittenDate[] = [];
  const gap = (a: number, b: number): string => (words[a] && words[b] ? text.slice(words[a]!.to, words[b]!.from) : "\0");
  const near = (a: number, b: number): boolean => gap(a, b).length <= 3;
  const isDay = (w: Word | undefined): w is Word & { number: number } => w !== undefined && w.number !== null && w.text.length <= 2 && w.number >= 1 && w.number <= 31;
  /** "19" of "19:00" and "7" of "7pm" are hours. */
  const isHour = (i: number): boolean => (/^[:.]$/.test(gap(i, i + 1)) && words[i + 1]?.text.length === 2 && words[i + 1]!.number !== null) || ["am", "pm"].includes(words[i + 1]?.text ?? "");
  const afterOrdinal = (i: number): number => (ORDINALS.has(words[i + 1]?.text ?? "") && gap(i, i + 1) === "" ? i + 2 : i + 1);
  const year = (i: number): number | null => {
    const w = words[i];
    if (!w || w.number === null || !near(i - 1, i)) return null;
    if (w.text.length === 4) return w.number >= 1990 && w.number <= 2100 ? w.number : null;
    return w.text.length === 2 && 2000 + w.number >= thisYear - 1 && 2000 + w.number <= thisYear + 3 && !isHour(i) ? 2000 + w.number : null;
  };
  const weekdayBefore = (i: number): number | undefined => {
    const near1 = weekdays.get(words[i - 1]?.text ?? "");
    return near1 !== undefined && near(i - 1, i) ? near1 : undefined;
  };
  const add = (m: number, d: number, y: number | null, first: number, last: number): boolean => {
    const weekday = weekdayBefore(first);
    const real = y ?? yearFor(m, d, weekday, now);
    if (real === null || !realDay(real, m, d)) return false;
    out.push({ day: iso(utc(real, m, d)), from: words[weekday === undefined ? first : first - 1]!.from, to: words[last]!.to });
    return true;
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w.number !== null) {
      // 2027-01-30, 30/01/2027, 30.01.27
      const [b, c] = [words[i + 1], words[i + 2]];
      const sep = gap(i, i + 1);
      if (b?.number == null || c?.number == null || !/^[-/.]$/.test(sep) || gap(i + 1, i + 2) !== sep) continue;
      if (w.text.length === 4 && b.text.length === 2 && c.text.length === 2) {
        if (add(b.number, c.number, w.number, i, i + 2)) i += 2;
      } else if (w.text.length <= 2 && b.text.length <= 2 && (c.text.length === 4 || (c.text.length === 2 && sep !== "-"))) {
        const y = c.text.length === 4 ? c.number : 2000 + c.number;
        const swap = b.number > 12 || (monthFirst && w.number <= 12);
        if (y >= thisYear - 1 && y <= thisYear + 3 && add(swap ? w.number : b.number, swap ? b.number : w.number, y, i, i + 2)) i += 2;
      }
      continue;
    }
    const named = months.get(w.text);
    if (named === undefined) continue;
    const m = named + 1;

    // "30th January 2027", "30 de enero de 2027"
    let before = i - 1;
    while (before > 0 && words[before]!.number === null && i - before <= 2 && (ORDINALS.has(words[before]!.text) || words[before]!.text.length === 2)) before--;
    const taken = out.at(-1)?.to ?? -1;
    if (isDay(words[before]) && words[before]!.from >= taken && gap(before, before + 1).length <= 3 && near(i - 1, i)) {
      const y0 = i + 1, y = year(y0) ?? (words[y0]?.text.length === 2 && words[y0]!.number === null ? year(y0 + 1) : null);
      const last = y === null ? i : year(y0) === null ? y0 + 1 : y0;
      if (add(m, words[before]!.number!, y, before, last)) {
        startOfRun(before, m, words[before]!.number!);
        i = last;
        continue;
      }
    }
    // "January 30th, 2027", "Jan 30"
    if (isDay(words[i + 1]) && near(i, i + 1) && !isHour(i + 1)) {
      const next = afterOrdinal(i + 1), y = year(next);
      const last = y === null ? next - 1 : next;
      const first = i;
      if (add(m, words[i + 1]!.number!, y, first, last)) i = last;
    }
  }
  return out;

  /** "Thu 4 - Sat 13 Feb": the run begins on the 4th, and its month is said only once. */
  function startOfRun(dayAt: number, m: number, d: number): void {
    const end = out.at(-1)!;
    let i = dayAt - 1;
    if (weekdays.has(words[i]?.text ?? "")) i--;
    if (ORDINALS.has(words[i]?.text ?? "")) i--;
    const between = text.slice(words[i]?.to ?? 0, end.from);
    const start = words[i];
    if (!isDay(start) || (out.at(-2)?.to ?? -1) > start.from || between.length > 6 || !/^(?:st|nd|rd|th)?\s*[-–—]\s*$/.test(between)) return;
    const [y, sm] = start.number <= d ? [Number(end.day.slice(0, 4)), m] : m === 1 ? [Number(end.day.slice(0, 4)) - 1, 12] : [Number(end.day.slice(0, 4)), m - 1];
    if (!realDay(y, sm, start.number)) return;
    out.splice(-1, 0, { day: iso(utc(y, sm, start.number)), from: start.from, to: start.to, runs: true });
  }
}

/** "19:30", "7.30pm", "7pm", "20h30", "20 Uhr". A bare "19.50" is as likely a price, so it is not a time. */
export function timesIn(text: string): WrittenTime[] {
  const out: WrittenTime[] = [];
  for (const m of text.matchAll(/(?<![\d.:,£$€])(\d{1,2})(?:([:.h])(\d{2})|(h)\b)?(?![\d:])(?:(\s?[ap]\.?m\b)|(\s?uhr\b))?/gi)) {
    const [whole, h, sep, min, bare, half, uhr] = m;
    // "2h" is how long it lasts, "20h" when it starts.
    if (!half && !uhr && sep !== ":" && !(h!.length === 2 && (bare || /h/i.test(sep ?? "")))) continue;
    let hour = Number(h);
    if (half) {
      if (hour < 1 || hour > 12) continue;
      hour = (hour % 12) + (/p/i.test(half) ? 12 : 0);
    }
    if (hour > 23 || Number(min ?? 0) > 59) continue;
    // "8.30 - 3am": the half of the day is said once, at the end.
    const open = half ? /(?<![\d.:,£$€])(\d{1,2})(?:[.:](\d\d))?\s?[-–—]\s?$/.exec(text.slice(Math.max(0, m.index - 12), m.index)) : null;
    if (open && Number(open[1]) >= 1 && Number(open[1]) <= 12 && Number(open[2] ?? 0) < 60) {
      const h12 = Number(open[1]) % 12, end = Number(h) % 12, late = /p/i.test(half!);
      const from = h12 + ((late ? h12 <= end : h12 > end) ? 12 : 0);
      out.push({ time: `${String(from).padStart(2, "0")}:${open[2] ?? "00"}`, from: m.index - open[0].length, to: m.index });
    }
    out.push({ time: `${String(hour).padStart(2, "0")}:${min ?? "00"}`, from: m.index, to: m.index + whole.length });
  }
  return out;
}
