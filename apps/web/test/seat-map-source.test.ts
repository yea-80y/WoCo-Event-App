/**
 * Where the seat map reads (src/lib/seating/seat-map-source.ts): ledger, endpoint and block
 * source from ONE chain, and a load that throws reaches the screen as a problem.
 *
 * MUTATION: take the endpoint from another chain than the ledger's and "one chain" goes red;
 * drop the try/catch in seatMapFor and "a load that throws" goes red (it rejects).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { seatLedgerSource, seatMapFor } from "../src/lib/seating/seat-map-source.js";
import type { SeriesSummary } from "@woco/shared";
import { ascending } from "./order.ts";

test("Arbitrum (this build's ledger chain): today's ledger and endpoint", () => {
  assert.deepEqual(seatLedgerSource(), {
    ledger: { chainId: 42161, address: "0x5cd8394ef7a4e50403ff72d6addd4582332a6050" },
    rpcUrls: ["https://arb1.arbitrum.io/rpc"],
  });
});

test("one chain for ledger and endpoint: Base's own ledger, never Arbitrum's; a chain with none has no source", () => {
  assert.equal(seatLedgerSource(8453)?.ledger.address, "0x8f5794fe12067930d7de07da5d0e71d5d98d30b8");
  assert.equal(seatLedgerSource(1), null);
});

test("one chain for ledger and endpoint: a Base ledger is read through Base", () => {
  const BASE_LEDGER = `0x${"ba".repeat(20)}`;
  const seen: number[] = [];
  const ledgerOf = (id: number) => (seen.push(id), id === 8453 ? BASE_LEDGER : null);
  // Every endpoint, in order: the loader falls through them.
  assert.deepEqual(seatLedgerSource(8453, ledgerOf), {
    ledger: { chainId: 8453, address: BASE_LEDGER },
    rpcUrls: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
  });
  assert.deepEqual(seen, [8453]);
  // A ledger on a chain with no endpoint: no source.
  assert.equal(seatLedgerSource(1, () => BASE_LEDGER), null);
});

const SRC = (p: string) => readFileSync(new URL(p, import.meta.url), "utf-8");

test("the thumbnail never leaves a rejection behind", () => {
  const s = SRC("../src/lib/components/seating/SeatedSeries.svelte");
  assert.match(s, /try \{\s*const r = await seatMapFor\(eventId, series, apiUrl\);[\s\S]*?\} catch \(e\) \{\s*console\.warn\("\[seats\] thumbnail not drawn:", e\);/);
});

test("the seat screens show copy, never a raw error, and read the ledger's own chain", () => {
  const s = SRC("../src/lib/creator/seating/SeatsPanel.svelte");
  assert.match(s, /problem = shownMessage\(e, "Your seats couldn't be loaded just now\."\);/);
  // After the ledger took the move: the panel closes (its button would sign the move again) and a
  // "Moved." already shown stays; before it: the screen's own copy or the fallback.
  assert.match(s, /\} catch \(e\) \{\s*if \(sent\) \{[^}]*?moving = null;\s*moveTarget = null;\s*picks = \[\];\s*if \(movePhase\.phase !== "done"\) movePhase = \{ phase: "done", text: "Moved\. This screen couldn't be updated - reload the page to see it\." \};\s*\} else \{\s*movePhase = \{ phase: "failed", text: shownMessage\(e, "Couldn't change the seat just now\. Nothing was moved\."\) \};/);
  // "sent" is set once the ledger took the move, after both outcomes that did not move return.
  const run = s.slice(s.indexOf("async function runMove"), s.indexOf("function selectRow"));
  const declared = run.indexOf("let sent = false;");
  assert.ok(declared >= 0 && declared < run.indexOf("try {"));
  const unconfirmed = run.indexOf('if (out.phase === "unconfirmed")');
  const setAt = run.indexOf("sent = true;");
  assert.ok(unconfirmed > 0);
  ascending("sent only past the unconfirmed return, before the refresh", run.indexOf("return;", unconfirmed), setAt, run.indexOf("void map.refresh(true);"));
  assert.match(s, /rpcUrls: src\.rpcUrls, apiUrl,/);
  assert.doesNotMatch(s, /e instanceof Error && e\.message \? e\.message/);
  assert.match(s, /data\.liveMulticall\(ledger\)/);
  assert.match(s, /data\.liveMulticall\(view\.target\)/);
  assert.match(s, /const src = seatLedgerSource\(\);/);
  const d = SRC("../src/lib/creator/dashboard/Dashboard.svelte");
  assert.match(d, /const ledger = seatLedgerSource\(\)\?\.ledger;\s*const call = ledger \? await data\.liveMulticall\(ledger\) : null;/);
});

const seated = {
  seriesId: "s1", name: "Stalls", totalSupply: 10, seating: { planRef: "p" },
  onChainEventId: `0x${"7e".repeat(32)}`, swarmManifestRef: "ab".repeat(32),
} as unknown as SeriesSummary;

test("the loader gets every endpoint of the chain (it falls through them)", () => {
  assert.match(SRC("../src/lib/seating/seat-map-source.ts"), /gatewayUrl: WOCO_GATEWAY_URL, rpcUrls: src\.rpcUrls, apiUrl,/);
});

test("a load that throws reads as unavailable, and is tried again next time", async () => {
  let calls = 0;
  const boom = () => {
    calls++;
    throw new Error("no block source for chain 1");
  };
  assert.deepEqual(await seatMapFor("ev-throw", seated, "", boom), { ok: false, problem: "unavailable" });
  assert.deepEqual(await seatMapFor("ev-throw", seated, "", boom), { ok: false, problem: "unavailable" });
  assert.equal(calls, 2);
});

test("no source: not seated here", async () => {
  assert.deepEqual(await seatMapFor("ev-none", seated, "", () => null), { ok: false, problem: "not-seated" });
});
