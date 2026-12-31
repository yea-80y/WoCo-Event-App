import type { PageElement, PageNode } from "../../src/lib/creator/reader/page-cards.js";

const VOID = new Set(["img", "br", "hr", "input", "meta", "source"]);

/** Well-formed HTML as the elements a browser would make of it: enough for pages written in a test. */
export function pageElement(html: string): PageElement {
  type El = PageElement & { childNodes: PageNode[] };
  const element = (tagName: string, attributes: { name: string; value: string }[]): El => ({
    nodeType: 1, tagName: tagName.toUpperCase(), childNodes: [], attributes,
    getAttribute: (name) => attributes.find((a) => a.name === name)?.value ?? null,
  });
  const body = element("body", []), open: El[] = [body];
  for (const m of html.matchAll(/<\/([a-z0-9]+)>|<([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g)) {
    if (m[1]) { if (open.pop()!.tagName !== m[1].toUpperCase()) throw new Error(`not well-formed: ${m[0]}`); }
    else if (m[2]) {
      const el = element(m[2], [...m[3]!.matchAll(/([a-z-]+)(?:="([^"]*)")?/g)].map((a) => ({ name: a[1]!, value: a[2] ?? "" })));
      open.at(-1)!.childNodes.push(el);
      if (!VOID.has(m[2])) open.push(el);
    } else open.at(-1)!.childNodes.push({ nodeType: 3, nodeValue: m[4]! });
  }
  if (open.length !== 1) throw new Error("not well-formed: something is left open");
  return body;
}
