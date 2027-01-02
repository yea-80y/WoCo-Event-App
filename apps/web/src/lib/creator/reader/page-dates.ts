/**
 * Dates and times as people write them on a page: "Sat 30 Jan 27", "January 6, 2027 | 19:00",
 * "Thu 4 - Sat 13 Feb". Read word by word, never by one long pattern: the page is a stranger's,
 * and the work must grow with its length and no faster. A wrong day sends people to a closed door,
 * so what could be two days is given back as `unsure`, with both for the organiser to choose from.
 */

export interface Today {
  /** `YYYY-MM-DD` on this device: a date without a year is the next one there is. */
  day: string;
  /** The page's own language, for its month and day names. English is always read too. */
  lang?: string;
}

export interface WrittenDate {
  /** `YYYY-MM-DD`; empty when it is `unsure`. */
  day: string;
  from: number;
  to: number;
  /** The first of a run of days: "4 - 13 Feb". */
  runs?: true;
  /** No year was written: this one was worked out. */
  yearless?: true;
  /** A date, but of which day the page does not say: "05/02/2027", "Night 2 - 12 Feb". */
  unsure?: true;
  /** The days an unsure one could be, where the page's words offer any. */
  days?: string[];
  /** Only which number is the month is in doubt, and then for every date the page writes so. The day first, in `days`. */
  order?: true;
  /** Perhaps no date, or no longer the day: whatever else is written near it is believed first. */
  weak?: true;
}
export interface WrittenTime { time: string; from: number; to: number }

/** Put into the text where one element meets the next on a line, so that a number ending a name is not taken for the day beside it. A blank to every pattern. */
export const EDGE = "\u2009";

interface Word {
  text: string;
  from: number;
  to: number;
  number: number | null;
  /** What stands between the word before and this one, edges left out. */
  gap: string;
  line: boolean;
  /** The first word of an element, or of a line. */
  opens: boolean;
  /** In another element than the word before, or on another line. */
  edge: boolean;
}
interface Names { months: Map<string, number>; weekdays: Map<string, number> }

const DAY = 86_400_000;
const utc = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d);
const iso = (y: number, m: number, d: number): string => new Date(utc(y, m, d)).toISOString().slice(0, 10);
const plain = (s: string): string => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const namesFor = new Map<string, Names>();
/** English is written out here: browsers shorten it differently ("Sep", "Sept"). Another language's names are the browser's own. */
function namesIn(lang: string | undefined): Names {
  const key = lang ?? "";
  const known = namesFor.get(key);
  if (known) return known;
  const names: Names = { months: new Map(), weekdays: new Map() };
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

/** Runs of letters and runs of digits, each with what stands before it. */
function wordsOf(text: string): Word[] {
  const out: Word[] = [];
  let last = 0;
  for (const m of text.matchAll(/\p{Nd}+|[\p{L}\p{M}]+/gu)) {
    const digits = /^\d{1,4}$/.test(m[0]), between = text.slice(last, m.index);
    last = m.index + m[0].length;
    out.push({
      text: digits ? m[0] : plain(m[0]), from: m.index, to: last, number: digits ? Number(m[0]) : null,
      gap: between.replaceAll(EDGE, "").slice(0, 12), line: between.includes("\n"), opens: between.endsWith(EDGE) || between.includes("\n"), edge: out.length === 0 || between.includes(EDGE) || between.includes("\n"),
    });
  }
  return out;
}

const ORDINALS = new Set(["st", "nd", "rd", "th"]);
const HOURS = new Set(["am", "pm", "uhr", "h", "hrs"]);
/** What joins the days of a run. */
export const JOINS = /^\s*(?:[-–—&+,/]|to|and|until|till|bis|und|au|et|al|y|e)\s*$/i;
/** Between a name and the day: punctuation, but not the hyphen inside "U-18". */
const PARTS = /[,:;|()[\]•·–—@!?&+]|\s[-/]|[-/]\s/;
const LEADS = new Set(["from", "on", "the", "runs", "vom", "du", "del", "dal"]);
/** What a month goes on with in "6 February at 7pm", in a few languages. No name goes on so. */
const AT = new Set(["at", "from", "um", "om", "kl", "a"]);

const realDay = (y: number, m: number, d: number): boolean => m >= 1 && m <= 12 && d >= 1 && new Date(utc(y, m, d)).getUTCDate() === d;
const fallsOn = (y: number, m: number, d: number): number => new Date(utc(y, m, d)).getUTCDay();

/**
 * Without a year it is the next there is, and one just gone is over, not next year's. A weekday
 * chooses within the year to come; one that fits no day of it is an old list's.
 */
function yearFor(m: number, d: number, weekday: number | undefined, today: number): number | null {
  const now = new Date(today).getUTCFullYear();
  const fits = (y: number): boolean => realDay(y, m, d) && (weekday === undefined || fallsOn(y, m, d) === weekday);
  const ahead = (weekday === undefined ? 300 : 365) * DAY;
  for (const y of [now, now + 1]) if (fits(y) && utc(y, m, d) >= today && utc(y, m, d) < today + ahead) return y;
  for (let y = now; y > now - 7; y--) if (fits(y) && utc(y, m, d) < today) return y;
  return null;
}

export function datesIn(text: string, today: Today): WrittenDate[] {
  const { months, weekdays } = namesIn(today.lang);
  const now = Date.parse(`${today.day}T00:00:00Z`), thisYear = Number(today.day.slice(0, 4));
  const words = wordsOf(text);
  const out: WrittenDate[] = [];
  const said = (i: number): string => words[i]?.text ?? "";
  const near = (i: number): boolean => (words[i]?.gap.length ?? 9) <= 3;
  const blank = (i: number): boolean => /^\s*$/.test(words[i]?.gap ?? "-");
  const isDay = (i: number): boolean => {
    const w = words[i];
    return w !== undefined && w.number !== null && w.text.length <= 2 && w.number >= 1 && w.number <= 31 && !/[£$€¥]/.test(w.gap)
      && !(/^[:.]$/.test(w.gap) && words[i - 1]?.number != null);
  };
  /** "19" of "19:00", "7" of "7pm", "8" of "8 - 11pm". */
  const isHour = (i: number): boolean => (words[i + 1]?.number != null && ((/^[:.]$/.test(words[i + 1]!.gap) && said(i + 1).length === 2) || (/^\s?[-–—]\s?$/.test(words[i + 1]!.gap) && HOURS.has(said(i + 2)))))
    || HOURS.has(said(i + 1)) || (/^[ap]$/.test(said(i + 1)) && said(i + 2) === "m");
  const ordinal = (i: number): boolean => ORDINALS.has(said(i + 1)) && words[i + 1]!.gap === "";
  const after = (i: number): number => (ordinal(i) ? i + 2 : i + 1);
  /** Not the last of the words before it: "Maroon 5", "The Summer of 69". */
  const apart = (i: number): boolean => words[i]!.edge || PARTS.test(words[i]!.gap) || weekdays.has(said(i - 1)) || LEADS.has(said(i - 1)) || ordinal(i);
  /** The weekday written before `i`: in the same element, or alone in one of its own. "Empire of the Sun" beside a date is no Sunday. */
  const weekdayBefore = (i: number): number | undefined => {
    const day = weekdays.get(said(i - 1));
    return day !== undefined && near(i) && (!words[i]!.edge || words[i - 1]!.edge || PARTS.test(words[i - 1]!.gap)) ? day : undefined;
  };

  /** The year at `i`, of the day before it. Two digits are as often how many, or how a name begins: "9 Jan 28 Years Later". */
  const yearAt = (i: number, m: number, d: number, weekday: number | undefined): number | null | "unsure" => {
    const w = words[i];
    if (!w || w.number === null || !near(i)) return null;
    if (w.text.length === 4) return w.number >= 1990 && w.number <= 2100 ? w.number : null;
    const y = 2000 + w.number, next = words[i + 1];
    if (w.text.length !== 2 || y < thisYear - 1 || y > thisYear + 3 || !realDay(y, m, d) || isHour(i) || w.line || !/^\s*['’]?$/.test(w.gap)) return null;
    if (next && months.has(next.text) && !next.edge) return null;
    if (/['’]/.test(w.gap)) return y;
    if (weekday !== undefined) return fallsOn(y, m, d) === weekday ? y : null;
    return !next || next.edge || /\S/.test(next.gap) || y === yearFor(m, d, undefined, now) ? y : "unsure";
  };
  const dayOf = (m: number, d: number, y: number | null, weekday?: number): string | null => {
    const real = y ?? yearFor(m, d, weekday, now);
    return real === null || !realDay(real, m, d) ? null : iso(real, m, d);
  };
  const add = (m: number, d: number, y: number | null, first: number, last: number, weekday = weekdayBefore(first)): boolean => {
    const day = dayOf(m, d, y, weekday);
    if (day === null) return false;
    out.push({ day, from: words[weekday === undefined ? first : first - 1]!.from, to: words[last]!.to, ...(y === null ? { yearless: true } : {}) });
    return true;
  };
  const doubt = (first: number, last: number, days: (string | null)[], more: Pick<WrittenDate, "weak" | "order"> = {}): void => {
    out.push({ day: "", from: words[first]!.from, to: words[last]!.to, unsure: true, days: [...new Set(days.filter((d) => d !== null))], ...more });
  };
  /** The month at `i` begins a name: "Marc Almond", "May Day Special", "June's Night". */
  const runsOn = (i: number): boolean => {
    const next = words[i + 1];
    return next !== undefined && !next.edge && next.number === null && /^(?:\s*|['’-])$/.test(next.gap) && !weekdays.has(next.text) && !AT.has(next.text);
  };

  /** 30/01/2027, 30.01.27, with nothing yet of which is the month. */
  const numeric = (i: number): { a: number; b: number; y: number } | null => {
    const [a, b, c] = [words[i], words[i + 1], words[i + 2]];
    if (a?.number == null || b?.number == null || c?.number == null || !/^[-/.]$/.test(b.gap) || c.gap !== b.gap || a.text.length > 2 || b.text.length > 2) return null;
    if (c.text.length !== 4 && !(c.text.length === 2 && b.gap !== "-")) return null;
    const y = c.text.length === 4 ? c.number : 2000 + c.number;
    return y >= thisYear - 1 && y <= thisYear + 3 ? { a: a.number, b: b.number, y } : null;
  };
  // Which comes first the page shows by its own dates: no month is a 13th. Half the web says it is American and is not.
  const orders = new Set<"day" | "month">(today.lang && !/^en(?:-(?:us|ca|ph))?$/i.test(today.lang) ? ["day"] : []);
  for (let i = 0; i < words.length; i++) {
    const n = numeric(i);
    if (!n) continue;
    if (n.a > 12 && n.a <= 31 && n.b <= 12) orders.add("day");
    if (n.b > 12 && n.b <= 31 && n.a <= 12) orders.add("month");
    i += 2;
  }
  const order = orders.size === 1 ? [...orders][0]! : null;

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w.number !== null) {
      const [b, c] = [words[i + 1], words[i + 2]];
      if (w.text.length === 4 && b?.number != null && c?.number != null && b.text.length === 2 && c.text.length === 2 && /^[-/.]$/.test(b.gap) && c.gap === b.gap) {
        if (add(b.number, c.number, w.number, i, i + 2)) i += 2;
        continue;
      }
      const n = numeric(i);
      if (!n) continue;
      const weekday = weekdayBefore(i);
      const ways = [{ m: n.b, d: n.a, way: "day" }, { m: n.a, d: n.b, way: "month" }].filter((x) => realDay(n.y, x.m, x.d));
      const one = ways.length < 2 || n.a === n.b ? ways[0]
        : ways.find((x) => fallsOn(n.y, x.m, x.d) === weekday) ?? ways.find((x) => x.way === order);
      if (one) add(one.m, one.d, n.y, i, i + 2, weekday);
      else if (ways.length > 0) doubt(i, i + 2, ways.map((x) => iso(n.y, x.m, x.d)), { order: true });
      else continue;
      i += 2;
      continue;
    }
    const named = months.get(w.text);
    if (named === undefined) continue;
    const m = named + 1;

    // "30th January 2027", "30 de enero de 2027"
    let before = i - 1;
    while (before > 0 && words[before]!.number === null && i - before <= 2 && (ORDINALS.has(said(before)) || said(before).length === 2)) before--;
    let across = false;
    for (let k = before + 1; k <= i; k++) across ||= words[k]!.edge;
    // "Maroon 5" and, in the next element, "January 9": that five is the band's.
    const dayMonth = isDay(before) && words[before]!.from >= (out.at(-1)?.to ?? -1) && near(before + 1) && near(i) && (!across || apart(before));

    // "January 30th, 2027", "Jan 30"
    const on = i + 1;
    const its = isDay(on) && near(on) && !isHour(on) && !numeric(on) && (!words[on]!.edge || apart(i)) ? whoseDay(i, on) : "next";
    const monthDay = its !== "next";

    if (dayMonth) {
      const d = words[before]!.number!, weekday = weekdayBefore(before), y0 = i + 1;
      let y = yearAt(y0, m, d, weekday), last = y === null ? i : y0;
      if (y === null && said(y0).length === 2 && words[y0]!.number === null && said(y0 + 1).length === 4) { y = yearAt(y0 + 1, m, d, weekday); if (y !== null) last = y0 + 1; }
      // A badge or a tile beside a name, "18+" and "Jan Akkerman": the block may say its day in full further on. "15<sup>th</sup> May Doors 7pm" is neither.
      if (across && y === null && runsOn(i) && !(ordinal(before) && !words[i]!.opens)) { doubt(before, i, [blank(after(before)) ? dayOf(m, d, null, weekday) : null], { weak: true }); continue; }
      // "S Club 7 March 5, 2027": the year says which of the two numbers is the day.
      const full = monthDay && y === null && said(after(on)).length === 4 && yearAt(after(on), m, words[on]!.number!, undefined) !== null;
      const other = monthDay && y === null && (full || (across && !words[on]!.edge) || (!apart(before) && across === words[on]!.edge));
      if (y === "unsure") { doubt(before, last, [dayOf(m, d, null, weekday), dayOf(m, d, 2000 + words[y0]!.number!)]); i = last; continue; }
      if (other && !full && !across) { doubt(before, last, [dayOf(m, d, null, weekday), dayOf(m, words[on]!.number!, null)]); i = last; continue; }
      if (!other && add(m, d, y, before, last, weekday)) {
        startOfRun(before, m, d);
        i = last;
        continue;
      }
    }
    if (typeof its === "object") {
      doubt(i, after(on) - 1, [dayOf(m, words[on]!.number!, null), dayOf(its.or, words[on]!.number!, null)]);
      i = after(on) - 1;
    } else if (monthDay) {
      const d = words[on]!.number!, weekday = weekdayBefore(i);
      let last = after(on) - 1, tail = last;
      while (isDay(tail + 1) && /^\s?[-–—&+,/]\s?$/.test(words[tail + 1]!.gap) && !isHour(tail + 1)) tail = after(tail + 1) - 1;
      // "January 22 - 28, 2027"
      let y = tail > last && said(tail + 1).length === 4 ? yearAt(tail + 1, m, d, weekday) : null;
      if (y !== null) last = tail + 1;
      else { y = yearAt(last + 1, m, d, weekday); if (y !== null) last++; else if (tail > last && (tail + 1 >= words.length || words[tail + 1]!.edge || !blank(tail + 1))) last = tail; }
      if (y === "unsure") doubt(i, last, [dayOf(m, d, null, weekday), dayOf(m, d, 2000 + words[last]!.number!)]);
      else if (!add(m, d, y, i, last, weekday)) continue;
      i = last;
    }
  }
  yearsOfRuns();
  return out;

  /** Whose is the day after the month at `i`, where another month follows it? "Imelda May 12 June" is the next one's, "Jan 9 Marc Almond" may be either's. */
  function whoseDay(i: number, day: number): "this" | "next" | { or: number } {
    // "mar. 12 janv.", "mar, 12 de enero": a Tuesday, and not March.
    const tuesday = weekdays.has(said(i));
    let next = after(day);
    if (!months.has(said(next)) && isDay(next) && /^\s?[-–—]\s?$/.test(words[next]!.gap)) next = after(next);
    if (tuesday && words[next]?.number === null && said(next).length === 2) next++;
    if (!months.has(said(next)) || !blank(next)) return "this";
    const [d, then] = [words[day]!, words[next]!];
    if (tuesday || (words[next + 1]?.number != null && said(next + 1).length === 4)) return "next";
    if (months.get(said(next)) === months.get(said(i))) return d.edge ? "next" : "this";
    if (then.edge && (!d.edge || runsOn(next))) return "this";
    if (d.line && !then.edge) return "next";
    if (weekdayBefore(i) !== undefined) return "this";
    return runsOn(next) || (apart(i) && !d.edge) ? { or: months.get(said(next))! + 1 } : "next";
  }

  /** "Thu 4 - Sat 13 Feb", "4, 5 & 6 Feb": it begins on the first, and the month is said only once. */
  function startOfRun(dayAt: number, m: number, d: number): void {
    const end = out.at(-1)!;
    let first = dayAt;
    for (;;) {
      let k = first - 1;
      if (weekdays.has(said(k))) k--;
      const next = k + 1;
      if (JOINS.test(` ${said(k)} `) && words[k]!.number === null) k--;
      if (ORDINALS.has(said(k)) && words[k]!.gap === "") k--;
      if (!isDay(k) || (out.at(-2)?.to ?? -1) > words[k]!.from) break;
      const between = text.slice(words[ordinal(k) ? k + 1 : k]!.to, words[next]!.from);
      if (between.length > 12 || !JOINS.test(between)) break;
      if (!apart(k)) {
        // "S Club 7, 9 Jan" is a name and a day. "S Club 7 - 9 Jan" may be that or three days of S Club.
        if (between.includes(",") || words[k + 1]!.edge) break;
        const y = Number(end.day.slice(0, 4)), n = words[k]!.number!;
        out.splice(-1, 1, { day: "", from: words[k]!.from, to: end.to, unsure: true, days: [...(n < d ? [iso(y, m, n)] : []), end.day] });
        return;
      }
      first = k;
    }
    if (first === dayAt) return;
    const n = words[first]!.number!, y = Number(end.day.slice(0, 4));
    const [sy, sm] = n <= d ? [y, m] : m === 1 ? [y - 1, 12] : [y, m - 1];
    if (!realDay(sy, sm, n)) return;
    out.splice(-1, 0, { day: iso(sy, sm, n), from: words[first]!.from, to: words[first]!.to, runs: true, ...(end.yearless ? { yearless: true } : {}) });
  }

  /** "5 Mar - 7 Mar 2028": the year is said only once as well. */
  function yearsOfRuns(): void {
    for (let i = out.length - 2; i >= 0; i--) {
      const [a, b] = [out[i]!, out[i + 1]!];
      if (!a.yearless || b.yearless || b.unsure || b.from - a.to > 12 || !JOINS.test(text.slice(a.to, b.from))) continue;
      const [m, d] = [Number(a.day.slice(5, 7)), Number(a.day.slice(8))];
      const y = Number(b.day.slice(0, 4)) - (a.day.slice(5) > b.day.slice(5) ? 1 : 0);
      if (realDay(y, m, d)) out[i] = { day: iso(y, m, d), from: a.from, to: a.to, ...(a.runs ? { runs: true } : {}) };
    }
  }
}

/** "19:30", "7.30pm", "7pm", "20h30", "20 Uhr". A bare "19.50" is as likely a price, and a bare "7:30" as likely the morning, so neither is a time. */
export function timesIn(text: string): WrittenTime[] {
  const out: WrittenTime[] = [];
  const by24 = /(?<![\d.:,£$€])(?:1[3-9]|2[0-3]):[0-5]\d(?![\d:])/.test(text);
  for (const m of text.matchAll(/(?<![\d.:,£$€])(\d{1,2})(?:([:.h])(\d{2})|(h)\b)?(?![\d:])(?:(\s?[ap]\.?m\b)|(\s?uhr\b))?/gi)) {
    const [whole, h, sep, min, bare, half, uhr] = m;
    // "2h" is how long it lasts, "20h" when it starts.
    if (!half && !uhr && sep !== ":" && !(h!.length === 2 && (bare || /h/i.test(sep ?? "")))) continue;
    if (!half && !uhr && sep === ":" && (h!.length === 1 || ((h === "10" || h === "11") && !by24))) continue;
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
