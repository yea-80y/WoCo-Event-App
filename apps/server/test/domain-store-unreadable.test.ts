/**
 * The custom-domain registry (`.data/domains.json`) also says who last held each disconnected name. Read as empty when
 * damaged, the next write would erase that, and a record left pointing here could be claimed without the proof. So an
 * unreadable file fails every domain request and is never written; a missing file is simply no domains.
 *
 * MUTATION: treat an unreadable file as empty, or keep the failed load for good, and a case goes red.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OTHER = "0x" + "c3".repeat(20);
const ORG = "0x" + "a1".repeat(20);
let file: string;
let svc: typeof import("../src/lib/domains/service.js");

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), "woco-domain-store-"));
  process.chdir(dir);
  mkdirSync(join(dir, ".data"));
  file = join(dir, ".data", "domains.json");
  writeFileSync(file, '{"v":1,"domains":[],"released":[{"hostname":"gone.test","ownerAddr'); // cut short mid-write
  svc = await import("../src/lib/domains/service.js");
});

test("an unreadable registry fails every domain request and is never written over", async () => {
  const before = readFileSync(file, "utf8");
  await assert.rejects(svc.claimNeed("gone.test", ORG));
  await assert.rejects(svc.proofRecordFor("gone.test", ORG));
  await assert.rejects(svc.getDomainByHostname("gone.test"));
  assert.equal(readFileSync(file, "utf8"), before);
});

test("an unreadable registry serves no custom domain: a 503, never the app or a 500", async () => {
  const { Hono } = await import("hono");
  const { customDomainProxy } = await import("../src/middleware/custom-domain.js");
  const app = new Hono();
  app.use("*", customDomainProxy);
  app.get("*", (c) => c.text("app"));
  const r = await app.request("https://gone.test/", { headers: { host: "gone.test" } });
  assert.equal(r.status, 503);
  const api = await app.request("https://events-api.woco-net.com/", { headers: { host: "events-api.woco-net.com" } });
  assert.equal(await api.text(), "app", "our own hosts never read the registry");
});

test("once the file is restored, the next request reads it (a failed load is not kept)", async () => {
  writeFileSync(file, JSON.stringify({ v: 1, domains: [], released: [{ hostname: "gone.test", ownerAddress: OTHER, releasedAt: "2026-12-28T00:00:00Z" }] }));
  assert.equal(await svc.claimNeed("gone.test", ORG), "proof");
});
