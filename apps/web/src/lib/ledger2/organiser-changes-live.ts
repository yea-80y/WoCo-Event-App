/** Live wiring for `organiser-changes.ts`: viem reads on the ledger's chain, the organiser key, the relay. */

import type { Ledger2Action, Ledger2RelayRequest, Ledger2RelayResult, Ledger2Target } from "@woco/shared/ticket/ledger2-terms";
import type { Ledger2ClientIO, SeriesRead } from "./organiser-changes.js";
import { ShownError } from "../shown-error.js";

const READ_ABI = [
  "function getEvent(bytes32 eventId) view returns (uint64 totalSupply, uint64 nextSlot, address organiser, bytes32 manifestRef)",
  "function getEventStatus(bytes32 eventId) view returns (uint64 eventEndTs, bool cancelled)",
  "function getOrganiserKey(bytes32 eventId) view returns (address)",
  "function getRegisteredSupply(bytes32 eventId) view returns (uint64)",
  "function termsNonces(bytes32 eventId) view returns (uint256)",
  "function isSeated(bytes32 eventId) view returns (bool)",
  "function setSupplyDigest(bytes32 eventId, uint64 supply, uint256 issuedAt, uint256 deadline) view returns (bytes32)",
  "function extendSalesEndDigest(bytes32 eventId, uint64 eventEndTs, uint256 issuedAt, uint256 deadline) view returns (bytes32)",
  "function cancelEventDigest(bytes32 eventId, uint256 issuedAt, uint256 deadline) view returns (bytes32)",
  "function revokeSignaturesDigest(bytes32 eventId, uint256 issuedAt, uint256 deadline) view returns (bytes32)",
  "function reseatBearerDigest(bytes32 eventId, uint256 slot, uint256 toSeat, uint256 issuedAt, uint256 deadline) view returns (bytes32)",
  "function slotOwner(bytes32 eventId, uint256 slot) view returns (address)",
  "function transferNonces(bytes32 eventId, uint256 slot) view returns (uint256)",
  "function seatOf(bytes32 eventId, uint256 slot) view returns (uint256)",
  "function seatNonces(bytes32 eventId, uint256 seat) view returns (uint256)",
  "error EventNotFound()",
] as const;

/** Reads on the chain `deployment()` names: the ledger's. */
async function client() {
  const [{ createPublicClient, http, fallback, parseAbi }, { LEDGER_CHAIN_ID, organiserChainRpcs, viemChain }] = await Promise.all([
    import("viem"),
    import("../chain/read-rpc.js"),
  ]);
  const { call } = await organiserChainRpcs(LEDGER_CHAIN_ID);
  if (call.length === 0) throw new ShownError("Your event's tickets can't be read on this network.");
  const transports = call.map((url) => http(url, { timeout: 20_000 }));
  return {
    pc: createPublicClient({ chain: await viemChain(LEDGER_CHAIN_ID), transport: transports.length === 1 ? transports[0]! : fallback(transports) }),
    abi: parseAbi(READ_ABI),
  };
}

type Hex = `0x${string}`;

export const liveLedger2ClientIO: Ledger2ClientIO = {
  async deployment(): Promise<Ledger2Target | null> {
    const [{ ownLedger2Deployment }, { LEDGER_CHAIN_ID }] = await Promise.all([
      import("../keyring/organiser-event-scan.js"),
      import("../chain/read-rpc.js"),
    ]);
    const d = await ownLedger2Deployment();
    return d ? { chainId: LEDGER_CHAIN_ID, address: d.address.toLowerCase(), version: d.version } : null;
  },

  async readSeries(ledger, ids) {
    if (ids.length === 0) return [];
    const [{ pc, abi }, { BaseError }] = await Promise.all([client(), import("viem")]);
    const address = ledger as Hex;
    const fns = ["getEvent", "getEventStatus", "getOrganiserKey", "getRegisteredSupply", "termsNonces", "isSeated"] as const;
    const res = await pc.multicall({
      contracts: ids.flatMap((id) => fns.map((functionName) => ({ address, abi, functionName, args: [id as Hex] }))),
      allowFailure: true,
    });
    const notFound = (e: unknown) =>
      e instanceof BaseError && !!e.walk((x) => (x as { data?: { errorName?: string } }).data?.errorName === "EventNotFound");
    const n = fns.length;
    return ids.map((_, i): SeriesRead | null => {
      const [ev, status, key, registered, nonce, seated] = res.slice(i * n, i * n + n);
      if (ev!.status === "failure" && notFound(ev!.error)) return null;
      for (const r of [ev, status, key, registered, nonce, seated]) {
        if (r!.status !== "success") throw new ShownError("Couldn't read your event's tickets just now.");
      }
      const [totalSupply, nextSlot, organiser] = ev!.result as readonly [bigint, bigint, string, string];
      const [eventEndTs, cancelled] = status!.result as readonly [bigint, boolean];
      return {
        organiser: organiser.toLowerCase(),
        organiserKey: (key!.result as string).toLowerCase(),
        totalSupply: Number(totalSupply),
        nextSlot: Number(nextSlot),
        registeredSupply: Number(registered!.result as bigint),
        eventEndTs: Number(eventEndTs),
        cancelled,
        termsNonce: nonce!.result as bigint,
        seated: seated!.result === true,
      };
    });
  },

  async chainNow() {
    const { pc } = await client();
    const b = await pc.getBlock({ blockTag: "latest" });
    return Number(b.timestamp);
  },

  async chainDigest(ledger: string, a: Ledger2Action) {
    const { pc, abi } = await client();
    const address = ledger as Hex;
    const id = a.eventId as Hex;
    const w = [BigInt(a.issuedAt), BigInt(a.deadline)] as const;
    switch (a.kind) {
      case "setSupply":
        return pc.readContract({ address, abi, functionName: "setSupplyDigest", args: [id, BigInt(a.supply), ...w] });
      case "extendSalesEnd":
        return pc.readContract({ address, abi, functionName: "extendSalesEndDigest", args: [id, BigInt(a.eventEndTs), ...w] });
      case "cancel":
        return pc.readContract({ address, abi, functionName: "cancelEventDigest", args: [id, ...w] });
      case "revoke":
        return pc.readContract({ address, abi, functionName: "revokeSignaturesDigest", args: [id, ...w] });
      case "reseatBearer":
        return pc.readContract({ address, abi, functionName: "reseatBearerDigest", args: [id, BigInt(a.slot), a.toSeat, ...w] });
      default:
        throw new Error("a two-party seat move is not signed here");
    }
  },

  async slots(ledger, eventId, slots) {
    const { pc, abi } = await client();
    const address = ledger as Hex;
    const fns = ["slotOwner", "transferNonces", "seatOf"] as const;
    const res = await pc.multicall({
      contracts: slots.flatMap((slot) => fns.map((functionName) => ({ address, abi, functionName, args: [eventId as Hex, BigInt(slot)] }))),
      allowFailure: false,
    });
    const out = new Map<number, { owner: string; transferNonce: bigint; seat: bigint }>();
    slots.forEach((slot, i) => {
      out.set(slot, {
        owner: (res[i * 3] as string).toLowerCase(),
        transferNonce: res[i * 3 + 1] as bigint,
        // The view answers NO_SEAT itself; 0 is seat 0.
        seat: res[i * 3 + 2] as bigint,
      });
    });
    return out;
  },

  async seatNonces(ledger, eventId, seats) {
    const { pc, abi } = await client();
    const res = await pc.multicall({
      contracts: seats.map((seat) => ({ address: ledger as Hex, abi, functionName: "seatNonces" as const, args: [eventId as Hex, seat] })),
      allowFailure: false,
    });
    return new Map(seats.map((seat, i) => [seat, res[i] as bigint]));
  },

  async organiserKey() {
    const { auth } = await import("../auth/auth-store.svelte.js");
    await auth.ensureOrganiserUnlock();
    const secrets = await auth.getAccountSecrets({ toSeal: true });
    if (!secrets) throw new ShownError("This device can't confirm changes to your events right now - sign in again and retry.");
    const { deriveOrganiserKey } = await import("@woco/shared/crypto/organiser-key");
    return deriveOrganiserKey(secrets.current);
  },

  async relay(eventId: string, request: Ledger2RelayRequest): Promise<Ledger2RelayResult> {
    const [{ authPost }, { apiError }] = await Promise.all([import("../api/client.js"), import("../api/errors.js")]);
    let resp;
    try {
      resp = await authPost<Ledger2RelayResult>(`/api/events/${encodeURIComponent(eventId)}/ledger2/relay`, request as unknown as Record<string, unknown>);
    } catch {
      throw Object.assign(new Error("network"), { code: "network" });
    }
    if (!resp.ok || !resp.data) throw apiError(resp, "Couldn't save the change");
    return resp.data;
  },

  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
