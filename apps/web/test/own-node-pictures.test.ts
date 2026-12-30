/**
 * Pictures on a page opened from the visitor's own Bee node: that node and the page's gateway are asked at the same
 * moment, and the first to have it is shown (own-node-pictures.ts). A small stand-in for the page; a real browser is
 * driven against a real node by hand.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ETHERNA_GATEWAY_URL as ETHERNA, WOCO_GATEWAY_URL as GW } from "@woco/shared";
import { pictureRef, watchPictures } from "../src/lib/swarm/own-node-pictures.js";

const NODE = "http://localhost:1633", A = "ab".repeat(32), B = "cd".repeat(32);
type Fn = (e: unknown) => void;
class El {
  style = { backgroundImage: "" }; dataset: Record<string, string> = {}; heard: string[] = [];
  private on = new Map<string, Set<Fn>>();
  querySelectorAll(): El[] { return []; }
  addEventListener(t: string, f: Fn) { this.on.set(t, (this.on.get(t) ?? new Set()).add(f)); }
  removeEventListener(t: string, f: Fn) { this.on.get(t)?.delete(f); }
  dispatchEvent(e: { type: string }) { this.heard.push(e.type); for (const f of [...(this.on.get(e.type) ?? [])]) f(e); }
}
let copies: Img[] = [];
class Img extends El {
  complete = false; naturalWidth = 0; loading = "eager"; onload?: () => void; onerror?: () => void;
  private url = "";
  constructor() { super(); copies.push(this); }
  get src() { return this.url; }
  set src(v: string) { this.url = v; }
  getAttribute() { return this.url; }
  removeAttribute() { this.url = ""; }
}
let near: { cb: (e: unknown[]) => void; gone: boolean }[] = [];
Object.assign(globalThis, {
  Element: El, HTMLElement: El, HTMLImageElement: Img, Image: Img,
  Event: class { constructor(readonly type: string) {} },
  IntersectionObserver: class { me; constructor(cb: (e: unknown[]) => void) { near.push(this.me = { cb, gone: false }); } observe() {} disconnect() { this.me.gone = true; } },
  MutationObserver: class { constructor(cb: (c: unknown[]) => void) { mutate = cb; } observe() {} },
});
let mutate: (c: unknown[]) => void;

function page(...els: El[]) {
  copies = []; near = [];
  let error!: Fn;
  watchPictures(NODE, { querySelectorAll: () => els, addEventListener: (_: string, f: Fn, capture: boolean) => { assert.equal(capture, true); error = f; } } as never);
  /** The gateway's copy failed. True when the picture's own handler hears of it. */
  const fails = (img: Img) => { let through = true; error({ target: img, stopImmediatePropagation: () => { through = false; } }); return through; };
  return { asked: () => copies.map((c) => c.src), own: (i = 0) => copies[i], fails, src: (img: Img) => mutate([{ type: "attributes", target: img }]) };
}
const pic = (src: string, more: Partial<Img> = {}) => Object.assign(new Img(), { src }, more);

test("only a picture asked of one of the two gateways is one of ours", () => {
  assert.equal(pictureRef(`${GW}/bytes/${A}`), A);
  assert.equal(pictureRef(`${ETHERNA}/bytes/${A}`), A);
  for (const other of [`${NODE}/bytes/${A}`, `https://evil.example/${GW}/bytes/${A}`, `${GW}/bzz/${A}`, `${GW}/bytes/${A}/x`, "data:x", "", null, undefined]) assert.equal(pictureRef(other), null, String(other));
});

test("the own node is asked at once, and its picture is shown when it is first", () => {
  const img = pic(`${GW}/bytes/${A}`), p = page(img);
  assert.deepEqual(p.asked(), [`${NODE}/bytes/${A}`]);
  assert.equal(img.src, `${GW}/bytes/${A}`, "the gateway's request goes on meanwhile");
  p.own().onload!();
  assert.equal(img.src, `${NODE}/bytes/${A}`);
});

test("the gateway's picture first: the own node's search is ended and changes nothing", () => {
  const img = pic(`${GW}/bytes/${A}`), p = page(img), copy = p.own(), done = copy.onload!;
  img.dispatchEvent({ type: "load" });
  assert.equal(copy.src, "");
  done();
  assert.equal(img.src, `${GW}/bytes/${A}`);
});

test("a picture already there, or not from Swarm, is left alone", () => {
  assert.deepEqual(page(pic(`${GW}/bytes/${A}`, { complete: true, naturalWidth: 9 }), pic("./logo.png")).asked(), []);
});

test("the gateway fails and the picture moves on to its next address: the own node is still in time", () => {
  const img = pic(`${GW}/bytes/${A}`), p = page(img);
  assert.equal(p.fails(img), true, "its own handler picks the next address at once");
  img.src = `${ETHERNA}/bytes/${A}`; p.src(img);
  assert.equal(p.asked().length, 1, "the same picture is not asked for twice");
  p.own().onload!();
  assert.equal(img.src, `${NODE}/bytes/${A}`);
});

test("a picture with one address only is not given up while the own node looks, and is when that has none", () => {
  const img = pic(`${GW}/bytes/${A}`, { dataset: { onlyAddress: "" } }), p = page(img);
  assert.equal(p.fails(img), false);
  p.own().onerror!();
  assert.deepEqual(img.heard, ["error"]);
  assert.equal(p.fails(img), true, "nobody is left to ask");
  const other = pic(`${GW}/bytes/${A}`, { dataset: { onlyAddress: "" } }), q = page(other);
  q.fails(other); q.own().onload!();
  assert.deepEqual([other.src, other.heard], [`${NODE}/bytes/${A}`, []]);
});

test("a picture further down the page is asked for when it comes near, or when its gateway fails", () => {
  const img = pic(`${GW}/bytes/${A}`, { loading: "lazy" }), p = page(img);
  assert.deepEqual(p.asked(), []);
  near[0].cb([{ isIntersecting: false }]);
  assert.deepEqual(p.asked(), []);
  near[0].cb([{ isIntersecting: true }]); near[0].cb([{ isIntersecting: true }]);
  assert.equal(p.asked().length, 1);
  const down = pic(`${GW}/bytes/${A}`, { loading: "lazy" }), q = page(down);
  q.fails(down);
  assert.equal(q.asked().length, 1);
  const done = pic(`${GW}/bytes/${A}`, { loading: "lazy" }); page(done);
  done.dispatchEvent({ type: "load" });
  assert.equal(near[0].gone, true, "one that has loaded is never asked for");
});

test("an element given another picture shows that one, whatever arrives late", () => {
  const img = pic(`${GW}/bytes/${A}`), p = page(img), late = p.own().onload!;
  img.src = `${GW}/bytes/${B}`; p.src(img);
  late();
  assert.equal(img.src, `${GW}/bytes/${B}`);
  p.own(1).onload!();
  assert.equal(img.src, `${NODE}/bytes/${B}`);
});

test("a background keeps the gateway's copy underneath, and is not touched when the own node has none", () => {
  const bg = `url("${GW}/bytes/${A}")`, hero = new El(), p = (hero.style.backgroundImage = bg, page(hero));
  p.own().onload!();
  assert.equal(hero.style.backgroundImage, `url("${NODE}/bytes/${A}"), ${bg}`);
  const other = new El(); other.style.backgroundImage = bg;
  page(other).own().onerror!();
  assert.equal(other.style.backgroundImage, bg);
});
