/**
 * The owner's statement naming an account's organiser key (ledger version 3). The bytes are FROZEN: change one and
 * every owner's signature names nobody.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet, getBytes, verifyMessage } from "ethers";
import { buildOrganiserKeyOwnerMessage, recoverOrganiserKeyOwner, signOrganiserKeyOwnership, type OrganiserKeyOwnerStatement } from "../src/index.js";

const S: OrganiserKeyOwnerStatement = {
  chainId: 8453,
  ledger: "0x8f5794fe12067930d7de07da5d0e71d5d98d30b8",
  account: "0x" + "a1".repeat(20),
  gen: 0,
  key: "0x" + "c1".repeat(20),
};
const OWNER = new Wallet("0x" + "11".repeat(32));

test("the message is frozen, byte for byte", () => {
  assert.equal(
    buildOrganiserKeyOwnerMessage(S),
    "woco-organiser-key-owner-v1\n8453\n0x8f5794fe12067930d7de07da5d0e71d5d98d30b8\n" +
      "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1\n0\n0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1",
  );
});

test("an ordinary personal signature: ethers makes and reads the same one", async () => {
  const sig = signOrganiserKeyOwnership(getBytes(OWNER.privateKey), S);
  assert.equal(sig, await OWNER.signMessage(buildOrganiserKeyOwnerMessage(S)));
  assert.equal(verifyMessage(buildOrganiserKeyOwnerMessage(S), sig), OWNER.address);
  assert.equal(recoverOrganiserKeyOwner(S, sig), OWNER.address.toLowerCase());
});

test("a signature speaks for its own five values only", () => {
  const sig = signOrganiserKeyOwnership(getBytes(OWNER.privateKey), S);
  const other = "0x" + "77".repeat(20);
  for (const change of [{ chainId: 42161 }, { ledger: other }, { account: other }, { gen: 1 }, { key: other }]) {
    assert.notEqual(recoverOrganiserKeyOwner({ ...S, ...change }, sig), OWNER.address.toLowerCase(), JSON.stringify(change));
  }
});

test("values that would write two statements the same way are refused, and reading never throws", () => {
  for (const bad of [{ key: S.key.toUpperCase() }, { ledger: S.ledger + "\n0" }, { account: "" }, { chainId: 0 }, { chainId: 1.5 }, { gen: -1 }, { gen: 0.5 }]) {
    assert.throws(() => buildOrganiserKeyOwnerMessage({ ...S, ...bad }), /owner statement/, JSON.stringify(bad));
    assert.equal(recoverOrganiserKeyOwner({ ...S, ...bad }, "0x" + "00".repeat(65)), null);
  }
  for (const sig of [undefined, null, 5, "", "0x", {}, "0x" + "00".repeat(65)]) assert.equal(recoverOrganiserKeyOwner(S, sig), null);
});
