/**
 * What every link an AI prepares has in common: words from someone unknown, cleaned and cut to
 * size; parts we do not read, named; and the link itself found in what a person pasted.
 */

// Characters that print as nothing or turn the text round them about: what the organiser reads
// must be what is there. The joiners U+200C and U+200D stay - Persian and emoji are written with them.
const UNSEEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]|[\u{e0000}-\u{e007f}]/gu;

// Something a person can see. Other scripts have blanks and joiners of their own, which would pass as a title.
const VISIBLE = /[^\p{Z}\p{Cc}\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** What sites and chat apps add to any link they pass on. */
const DECORATION = /^utm_|clid$/;

export function cleanText(raw: string, max: number, multiline = false): { text: string; cut: boolean } {
  const lines = raw.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(UNSEEN, "");
  const all = (multiline ? lines : lines.replace(/\n/g, " ")).trim();
  if (!VISIBLE.test(all)) return { text: "", cut: false };
  if (all.length <= max) return { text: all, cut: false };
  // Never half of a character made of two units.
  return { text: all.slice(0, max).replace(/[\ud800-\udbff]$/, "").trim(), cut: true };
}

/** A link's own words inside a sentence of ours: they must not end the quotation and carry on as WoCo. */
export const named = (text: string): string => `"${text.replace(/["\u201c\u201d]/g, "'")}"`;

/**
 * Names the parts of a link that nothing reads. A field under a name of its own, or the rest of
 * a title cut at a bare "&", would otherwise just vanish. Null when there are none.
 */
export function partsNotRead(params: URLSearchParams, reads: (name: string) => boolean): string | null {
  const others = [...new Set(params.keys())]
    .filter((k) => !reads(k) && !DECORATION.test(k))
    .flatMap((k) => cleanText(k, 30).text || []);
  if (others.length === 0) return null;
  return `The link also had parts WoCo does not read: ${others.slice(0, 5).map(named).join(", ")}${others.length > 5 ? " and more" : ""}.`;
}

/**
 * What a link to `route` says, in something a person pasted, or null when it holds none. Reads
 * the text only: the address before the `#` is not checked, and never opened. `broken` = a space
 * ended the link while its fields went on, so opening it would lose them without a word.
 */
export function linkFieldsIn(pasted: string, route: string, fields: readonly string[]): { query: string; broken: boolean } | null {
  const text = pasted.trim();
  const at = text.indexOf(`#${route}?`);
  if (at < 0) return null;
  const from = text.slice(at + route.length + 2);
  let query = from.split(/[\s<>"]/, 1)[0]!;
  // As far as the next address, which has fields of its own.
  const after = from.slice(query.length).split(/(?:^|[\s(<"[])https?:/, 1)[0]!;
  const broken = fields.some((f) => after.includes(`&${f}=`));
  // Written as its own title, [https://...](https://...), the link stands there twice.
  const twin = query.indexOf(`#${route}?`);
  if (twin >= 0 && query.lastIndexOf("](", twin) >= 0) query = query.slice(0, query.lastIndexOf("](", twin));
  // Copied with an AI's whole message, the link sits in brackets: [Open your event](https://...).
  const bracketed = text[text.lastIndexOf("http", at) - 1] === "(" && query.includes(")");
  return { query: bracketed ? query.slice(0, query.lastIndexOf(")")) : query, broken };
}
