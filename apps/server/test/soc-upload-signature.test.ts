/**
 * A client's chunk is stored only under its own signature (`uploadSignedSoc`): anything else is
 * refused before our bee, the gateway's list or a postage batch hears of it.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Wallet, getBytes, hexlify, keccak256 } from "ethers";
import { calculateCacAddress, encodeSpan, socSignDigest } from "@woco/shared";

const asked: string[] = [];
const net = createServer((req, res) => {
  asked.push(`${req.method} ${req.url?.split("?")[0]}`);
  req.resume().on("end", () => res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, reference: "ab".repeat(32) })));
});
let upload: typeof import("../src/lib/swarm/soc-upload.js").uploadSignedSoc;
before(async () => {
  await new Promise<void>((r) => net.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(net.address() as AddressInfo).port}`;
  Object.assign(process.env, { BEE_URL: base, PROXY_URL: base, UPLOAD_SECRET: "s", POSTAGE_BATCH_ID: "aa".repeat(32) });
  ({ uploadSignedSoc: upload } = await import("../src/lib/swarm/soc-upload.js"));
});
after(() => new Promise<void>((r) => (net.closeAllConnections(), net.close(() => r()))));

const bare = (b: Uint8Array | string) => hexlify(b).slice(2);
const [me, other] = [Wallet.createRandom(), Wallet.createRandom()];
async function wire(signer = me, identifier = new Uint8Array(32).fill(7)) {
  const payload = new TextEncoder().encode('{"title":"Friday Gig"}');
  const span = encodeSpan(payload.length);
  const signature = await signer.signMessage(getBytes(keccak256(socSignDigest(identifier, calculateCacAddress(span, payload)))));
  return { owner: bare(me.address), identifier: bare(identifier), signature: signature.slice(2), span: bare(span), payload: bare(payload) };
}

test("a chunk signed by its owner is stored; anybody else's signature, or none, goes nowhere", async () => {
  const sound = await wire();
  const refused = async (input: typeof sound, why: RegExp) => {
    asked.length = 0;
    await assert.rejects(upload(input), (e: Error & { status?: number }) => e.status === 400 && why.test(e.message));
    assert.deepEqual(asked, []);
  };
  await refused(await wire(other), /does not match owner/);
  await refused({ ...sound, signature: (await wire(me, new Uint8Array(32).fill(8))).signature }, /does not match owner/);
  await refused({ ...sound, payload: bare(new TextEncoder().encode('{"title":"Friday Giq"}')) }, /does not match owner/);
  await refused({ ...sound, signature: "00".repeat(65) }, /malformed/);
  await refused({ ...sound, signature: `${sound.signature.slice(0, 128)}1d` }, /malformed/);

  assert.equal((await upload(sound)).owner, sound.owner.toLowerCase());
  assert.ok(asked.some((a) => a.startsWith("POST /soc/")), asked.join());
});
