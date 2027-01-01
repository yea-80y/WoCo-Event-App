/**
 * A finished website sent to somebody and opened by them: it arrives whole with its photos, our
 * server never holds anything readable, and whatever a stranger seals in there is rebuilt first.
 * MUTATION: bind no number into a piece, send the design first, skip a picture's first bytes or
 * \`readSentSite\`, keep a photo before the rest are here, or leave half a website behind - each fails here.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { eachSiteImage, newSiteFromTemplate, type Site } from "@woco/shared";
import { SENT_SITE_LIMITS } from "@woco/shared/site/sent-site";
import { sentSecretIn, sentSiteKeys } from "@woco/shared/site/sent-site-keys";

const g = globalThis as Record<string, unknown>;
g.$state = <T>(v: T) => v;
URL.createObjectURL = () => "blob:x";

const photos = new Map<string, Blob>();
let diskFull = false;
g.indexedDB = {
  open() {
    const req: Record<string, any> = {};
    req.result = {
      close() {},
      transaction() {
        const tx: Record<string, any> = { error: new Error("full") };
        const done = (result: unknown) => { setTimeout(() => (diskFull ? tx.onabort?.() : tx.oncomplete?.())); return { result }; };
        tx.objectStore = () => ({
          put: (v: Blob, k: string) => { if (!diskFull) photos.set(k, v); return done(k); },
          get: (k: string) => done(photos.get(k)),
        });
        return tx;
      },
    };
    setTimeout(() => req.onsuccess?.());
    return req;
  },
};

const { holdBlob, isHeld } = await import("../src/lib/creator/builder/held-photos.svelte.js");
const { openSent, packSite, pictureTypeOf, sendSite, SentSiteError } = await import("../src/lib/creator/builder/sent-site.js");
const { openPiece, sealPiece } = await import("../src/lib/creator/builder/sent-box.js");
type Carrier = import("../src/lib/creator/builder/sent-site.js").SentCarrier;

const jpeg = (n: number, size = 400) => { const b = new Uint8Array(size).fill(n); b.set([0xff, 0xd8, 0xff, 0xe0]); return b; };
const png = (n: number) => { const b = new Uint8Array(300).fill(n); b.set([0x89, 0x50, 0x4e, 0x47]); return b; };
const blobOf = (b: Uint8Array) => new Blob([new Uint8Array(b)], { type: "image/jpeg" });

/** Stands for our server: pieces by id and number, in the order they came. */
function carrier(over: Partial<Carrier> = {}) {
  const pieces = new Map<string, string>(), order: number[] = [], dropped: string[] = [];
  const it: Carrier = {
    send: async (id, n, box) => {
      if (pieces.has(`${id}/${n}`)) return { ok: false, status: 409, code: "SENT_ALREADY" };
      pieces.set(`${id}/${n}`, box);
      order.push(n);
      return { ok: true, status: 200, data: { until: n === 0 ? 1_900_000_000_000 : null } };
    },
    fetch: async (id, n) => {
      const box = pieces.get(`${id}/${n}`);
      return box ? { ok: true, status: 200, data: { box } } : { ok: false, status: 410, code: "SENT_GONE" };
    },
    drop: async (id) => { dropped.push(id); },
    stored: async () => blobOf(png(7)),
    ...over,
  };
  return { it, pieces, order, dropped };
}

let ids = 0;
async function website(): Promise<Site> {
  const site = newSiteFromTemplate({ siteId: "s2-owned", ownerAddress: "0xabc", templateId: "pub-venue-v1", idGen: () => `i${++ids}` });
  const held = await holdBlob(blobOf(jpeg(1))), other = await holdBlob(blobOf(jpeg(2)));
  site.theme.brandName = "The Example Arms";
  site.theme.logoSwarmRef = "ab".repeat(32) as Site["theme"]["logoSwarmRef"];
  site.contact = { email: "owner@example.test" } as Site["contact"];
  site.subEnsLabel = "examplearms";
  site.pages[0]!.sections.push(
    { id: "g", type: "gallery", images: [{ ref: held, alt: "Bar" }, { ref: other, alt: "Garden" }, { ref: held, alt: "Bar again" }] } as never,
    { id: "c", type: "contactForm", emailTo: "owner@example.test" } as never,
  );
  return site;
}
const refsIn = (design: unknown) => { const out: string[] = []; eachSiteImage(design as Site, (r) => { out.push(r); }); return out; };
const refused = (why: RegExp, final?: boolean) => (err: unknown) => err instanceof SentSiteError && why.test(err.message) && (final === undefined || err.final === final);

beforeEach(() => { diskFull = false; photos.clear(); });

test("it arrives whole, each photo once, the design last, and is opened with nothing but the link", async () => {
  const site = await website(), c = carrier(), heard: string[] = [];
  const before = JSON.stringify(site);
  const sent = await sendSite(site, c.it, (done, of) => heard.push(`${done}/${of}`));
  assert.equal(JSON.stringify(site), before, "the sender's own copy is not touched");
  assert.equal(c.order.at(-1), 0);
  assert.deepEqual([...c.order].sort(), [0, 1, 2, 3]);
  assert.deepEqual([heard[0], heard.at(-1)], ["0/3", "3/3"]);
  assert.equal(sent.until, 1_900_000_000_000);

  const secret = sentSecretIn(`Hi! ${sent.link} x`)!;
  assert.equal(sentSiteKeys(secret).id, sent.id);
  const { design, partial } = await openSent(secret, c.it);
  assert.equal(partial, false);
  assert.equal(design.theme.brandName, "The Example Arms");
  const gallery = design.pages[0]!.sections.find((s) => s.type === "gallery")!;
  assert.ok(gallery.type === "gallery" && gallery.images.every((i) => isHeld(i.ref)) && gallery.images[0]!.ref === gallery.images[2]!.ref);
  const bar = photos.get(gallery.images[0]!.ref)!, logo = photos.get(design.theme.logoSwarmRef!)!;
  assert.deepEqual(new Uint8Array(await bar.arrayBuffer()), jpeg(1));
  assert.deepEqual([bar.type, logo.type], ["image/jpeg", "image/png"]);
});

test("nothing of the sender's account goes, and what is stored says nothing", async () => {
  const site = await website(), c = carrier();
  const sent = await sendSite(site, c.it);
  const { design } = await openSent(sentSecretIn(sent.link)!, c.it);
  for (const own of ["owner@example.test", "s2-owned", "0xabc", "examplearms"]) assert.ok(!JSON.stringify(design).includes(own), own);
  const stored = [...c.pieces].map(([k, v]) => k + Buffer.from(v, "base64").toString("latin1")).join("");
  assert.ok(!stored.includes("Example Arms") && !stored.includes(sentSecretIn(sent.link)!) && !stored.includes("JFIF"));
});

test("a piece opens with its own key and in its own place only", async () => {
  const a = sentSiteKeys("11".repeat(32)), b = sentSiteKeys("12".repeat(32));
  const box = await sealPiece(a.key, 2, jpeg(3));
  assert.deepEqual(await openPiece(a.key, 2, box), jpeg(3));
  assert.equal(await openPiece(a.key, 1, box), null);
  assert.equal(await openPiece(b.key, 2, box), null);
  assert.equal(await openPiece(a.key, 2, "not base64!"), null);
  assert.notEqual(box, await sealPiece(a.key, 2, jpeg(3)), "never sealed the same way twice");
  assert.ok(a.id !== b.id && !Buffer.from(a.key).toString("hex").includes(a.id));
});

test("an answer lost on the way does not lose the link", async () => {
  let lost = true;
  const c = carrier(), send = c.it.send;
  c.it.send = async (id, n, box) => { const r = await send(id, n, box); if (n === 0 && lost) { lost = false; throw new Error("offline"); } return r; };
  const sent = await sendSite(await website(), c.it);
  assert.ok(sent.until > Date.now() + 29 * 24 * 60 * 60_000);
  await openSent(sentSecretIn(sent.link)!, c.it);
});

test("what cannot be sent says why, and leaves nothing behind", async () => {
  const site = await website();
  const full = carrier();
  full.it.send = async () => ({ ok: false, status: 503, error: "WoCo can't take more websites" });
  await assert.rejects(sendSite(site, full.it), /can't take more/);
  assert.equal(full.dropped.length, 1);

  const empty = carrier();
  await assert.rejects(sendSite({ ...site, pages: [] }, empty.it), refused(/can't be sent: it has no home page/));
  assert.deepEqual(empty.order, []);

  const away = carrier({ stored: async () => { throw new Error("HTTP 500"); } });
  await assert.rejects(sendSite(site, away.it), refused(/could not be read just now/));

  const big = await website();
  big.pages[0]!.sections.push({ id: "b", type: "image", ref: await holdBlob(blobOf(jpeg(4, SENT_SITE_LIMITS.photoBytes + 1))), alt: "", layout: "full" } as never);
  await assert.rejects(sendSite(big, carrier().it), refused(/too big/));

  const gone = await website();
  gone.pages[0]!.sections.push({ id: "b", type: "image", ref: "held:not-here", alt: "", layout: "full" } as never);
  await assert.rejects(sendSite(gone, carrier().it), refused(/no longer on this device/));

  const many = await website();
  many.pages[0]!.sections.push({ id: "m", type: "gallery", images: Array.from({ length: 81 }, (_, i) => ({ ref: i.toString(16).padStart(64, "0"), alt: "" })) } as never);
  assert.throws(() => packSite(many), refused(/80 photos/));
});

test("a link that ran out, or was cut, is told apart from a bad connection", async () => {
  const c = carrier(), secret = "ab".repeat(32);
  await assert.rejects(openSent(secret, c.it), refused(/run out/, true));
  await assert.rejects(openSent(secret, carrier({ fetch: async () => ({ ok: false, status: 503 }) }).it), refused(/try again/, false));
  const other = await sendSite(await website(), c.it);
  const id = sentSiteKeys(secret).id;
  c.pieces.set(`${id}/0`, c.pieces.get(`${other.id}/0`)!);
  await assert.rejects(openSent(secret, c.it), refused(/not whole/, true));
  assert.throws(() => sentSiteKeys("ab"));
});

test("what a stranger seals in is rebuilt, and a file that is no picture is left out", async () => {
  const secret = "cd".repeat(32), { id, key } = sentSiteKeys(secret), c = carrier();
  const site = await website();
  const page = { slug: "/", title: "Home", sections: [
    { id: "x", type: "layout", rows: [{ id: "r", columns: [{ id: "c", width: 1, items: [{ id: "i", kind: "button", label: "Go", href: "javascript:alert(1)" }, { id: "j", kind: "script", text: "x" }] }] }] },
    { id: "g", type: "gallery", images: [{ ref: "photo:1", alt: "" }, { ref: "photo:2", alt: "" }, { ref: "https://tracker.example/x.png", alt: "" }] },
  ] };
  const svg = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
  const put = async (n: number, bytes: Uint8Array) => { await c.it.send(id, n, await sealPiece(key, n, bytes)); };
  await put(0, new TextEncoder().encode(JSON.stringify({ v: 1, photos: 2, templateId: "x", theme: site.theme, nav: [], pages: [page], siteId: "theirs", ownerAddress: "0xme" })));
  await put(1, jpeg(5));
  await put(2, svg);
  const { design, partial } = await openSent(secret, c.it);
  assert.equal(partial, true);
  assert.ok(!/javascript|script|tracker|theirs|0xme/.test(JSON.stringify(design)));
  assert.equal(refsIn(design).length, 1);
  assert.equal(photos.size, 4 - 1, "two of the sender's own, and the one picture");
  for (const b of [svg, new Uint8Array(4), new TextEncoder().encode("<!doctype html><html></html>")]) assert.equal(pictureTypeOf(b), null);
});

test("a design longer than anybody can send is not read", async () => {
  const secret = "ef".repeat(32), { id, key } = sentSiteKeys(secret), c = carrier(), site = await website();
  const small = { v: 1, photos: 0, templateId: "x", theme: site.theme, nav: [], pages: [{ slug: "/", title: "Home", sections: [] }] };
  const put = async (raw: unknown) => { c.pieces.clear(); await c.it.send(id, 0, await sealPiece(key, 0, new TextEncoder().encode(JSON.stringify(raw)))); };
  await put(small);
  assert.ok((await openSent(secret, c.it)).design);
  await put({ ...small, more: "x".repeat(SENT_SITE_LIMITS.designChars) });
  await assert.rejects(openSent(secret, c.it), refused(/not whole/, true));
});

test("no photo is kept until all have come, and a full browser says so", async () => {
  const c = carrier(), sent = await sendSite(await website(), c.it), secret = sentSecretIn(sent.link)!;
  photos.clear();
  const fetch = c.it.fetch;
  await assert.rejects(openSent(secret, { ...c.it, fetch: async (id, n) => (n === 3 ? { ok: false, status: 500 } : fetch(id, n)) }), refused(/try again/));
  assert.equal(photos.size, 0);
  diskFull = true;
  await assert.rejects(openSent(secret, c.it), refused(/Free up some space/));
});
