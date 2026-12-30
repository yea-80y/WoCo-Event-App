/**
 * Reading HTML someone else wrote, in time that grows with its length.
 *
 * Patterns like `<meta[^>]+name=` look harmless and are not: on a page that repeats
 * `<meta ` and never closes it, each start scans to the end, so twice the page is four
 * times the work and half a megabyte holds the server's one thread for minutes. Every
 * function here moves forward only, and gives up for good at a tag that never ends.
 */

/** Lower-cases A-Z only. `toLowerCase` can change a string's length, and callers use the indexes. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

export interface OpenTag {
  /** Lower case. */
  name: string;
  /** Names in lower case, values as written. The first of a repeated name counts, as in a browser. */
  attrs: Map<string, string>;
  /** Index just past the closing `>`. */
  end: number;
}

const isSpace = (c: string | undefined) => c === " " || c === "\n" || c === "\t" || c === "\r" || c === "\f";
const isLetter = (c: string | undefined) => c !== undefined && /^[a-zA-Z]$/.test(c);

/** The opening tag at `html[at]`: null when it is not one, "unterminated" when the text ends inside it. */
export function readOpenTag(html: string, at: number): OpenTag | "unterminated" | null {
  if (html[at] !== "<" || !isLetter(html[at + 1])) return null;
  const n = html.length;
  let i = at + 1;
  const nameFrom = i;
  while (i < n && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">") i++;
  const name = html.slice(nameFrom, i).toLowerCase();
  const attrs = new Map<string, string>();

  while (i < n) {
    if (isSpace(html[i]) || html[i] === "/") { i++; continue; }
    if (html[i] === ">") return { name, attrs, end: i + 1 };

    const attrFrom = i++;
    while (i < n && !isSpace(html[i]) && html[i] !== "/" && html[i] !== ">" && html[i] !== "=") i++;
    const attr = html.slice(attrFrom, i).toLowerCase();
    while (isSpace(html[i])) i++;

    let value = "";
    if (html[i] === "=") {
      i++;
      while (isSpace(html[i])) i++;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close === -1) return "unterminated";
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        const valueFrom = i;
        while (i < n && !isSpace(html[i]) && html[i] !== ">") i++;
        value = html.slice(valueFrom, i);
      }
    }
    if (!attrs.has(attr)) attrs.set(attr, value);
  }
  return "unterminated";
}

/** `html` without any `<name ...>...</name>`. One that never closes, and what follows it, is left as it was. */
export function dropElement(html: string, name: string): string {
  const lower = asciiLower(html);
  const open = `<${name}`;
  const close = `</${name}>`;
  let out = "";
  let kept = 0;
  let i = 0;
  while ((i = lower.indexOf(open, i)) !== -1) {
    if (/[\w-]/.test(lower[i + open.length] ?? "")) { i += open.length; continue; } // <header> is not <head>
    const end = lower.indexOf(close, i + open.length);
    if (end === -1) break;
    out += html.slice(kept, i);
    i = kept = end + close.length;
  }
  return out + html.slice(kept);
}
