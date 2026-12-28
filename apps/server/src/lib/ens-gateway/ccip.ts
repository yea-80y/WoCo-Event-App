/**
 * EIP-3668 CCIP-Read gateway logic for `*.woco.eth` — pure, no Hono, no env.
 *
 * Durin's `L1Resolver` (contracts/src/durin/L1Resolver.sol) reverts
 * `OffchainLookup` pointing at this gateway, then accepts whatever comes back
 * as long as `SignatureVerifier.verify` recovers the address in `signer()`.
 * There is no second opinion: a signature from this key over ANY `result` is
 * authoritative resolution for ANY name under the parent. So every refusal
 * below is a security guard, not input hygiene — the invariant is that nothing
 * is signed until the request has been proved to be about a name this gateway
 * is actually allowed to answer for, and the answer has come from the pinned L2
 * registry rather than from the request.
 */
import {
  AbiCoder,
  FunctionFragment,
  Interface,
  SigningKey,
  concat,
  ensNormalize,
  getAddress,
  getBytes,
  hexlify,
  keccak256,
  namehash,
  toBeHex,
} from "ethers";
import type { ResponseMemo } from "./memo.js";
import { decodeSwarmContenthash, encodeSwarmContenthash } from "../sub-ens/swarm-contenthash.js";

// ---------------------------------------------------------------------------
// ABI surface
// ---------------------------------------------------------------------------

/**
 * The outer call the L1 resolver stuffs into `OffchainLookup.callData`
 * (L1Resolver.sol:231-237). Only the argument types matter for the selector;
 * the real interface returns `(bytes,uint64,bytes)`.
 */
const STUFFED_ABI = [
  "function stuffedResolveCall(bytes name, bytes data, uint64 targetChainId, address targetRegistryAddress) view returns (bytes)",
];
const STUFFED_INTERFACE = new Interface(STUFFED_ABI);
export const STUFFED_SELECTOR = STUFFED_INTERFACE.getFunction("stuffedResolveCall")!.selector;

/**
 * The record reads this gateway is willing to answer. Anything else — including
 * `resolve(bytes,bytes)` itself, which would let a caller nest a second layer,
 * and `name(bytes32)`/`ownerOf(uint256)`, which are registry surface rather than
 * resolver records — is refused before the L2 is touched.
 *
 * Every fragment here takes `bytes32 node` as its FIRST argument. `decodeInnerNode`
 * depends on that: the node is the first head word, and it is what gets checked
 * against `namehash(name)`.
 */
const INNER_ABI = [
  "function addr(bytes32 node) view returns (address)",
  "function addr(bytes32 node, uint256 coinType) view returns (bytes)",
  "function text(bytes32 node, string key) view returns (string)",
  "function contenthash(bytes32 node) view returns (bytes)",
  "function ABI(bytes32 node, uint256 contentTypes) view returns (uint256, bytes)",
];

/** Selectors are DERIVED from the fragments, never hand-typed — a typo'd hex constant
 *  would either open the allowlist or silently close a supported record. */
export const INNER_SELECTOR_ALLOWLIST: ReadonlySet<string> = new Set(
  new Interface(INNER_ABI).fragments
    .filter((f): f is FunctionFragment => f.type === "function")
    .map((f) => f.selector.toLowerCase()),
);

/** Derived like the allowlist: the one record the WoCo-built rule rewrites. */
export const CONTENTHASH_SELECTOR = new Interface(INNER_ABI).getFunction("contenthash")!.selector.toLowerCase();

// ---------------------------------------------------------------------------
// What a sub-name may show
// ---------------------------------------------------------------------------

/** Which branch answered a `contenthash` read. Counted on /api/health. */
export type ContenthashAnswer = "depth" | "empty" | "apex" | "built" | "foreign" | "scan";

/**
 * The door scanner's name, one label below the parent. WoCo's own app, published
 * to a feed only the platform key writes, so it is answered with that feed's
 * latest collection whatever the L2 holds - and never with anything else: it is
 * under the passkey RP ID like every other name. Answered before the L2 is read,
 * so it resolves whether or not the label is minted. `door` and `scanner` are
 * reserved on the registrar only so nobody else can hold them; they get no answer
 * of their own here.
 */
export const SCANNER_LABEL = "scan";

/**
 * The WoCo-built rule: no holder-authored page is ever served at a name, so this
 * gateway, the one road to a signature, never signs the holder's pointer as it
 * stands. It was made while the passkey RP ID was `woco.eth.limo`, when a browser
 * whose Public Suffix List predates 2026-09-01 let any page under it ask for the
 * user's passkey - whose PRF output IS the account. The RP ID has been
 * `auth.woco.eth.limo` since 2026-10-21, a sibling of every sub-name that no holder
 * page can claim (`@woco/shared/auth/passkey-rp`). Whether the rule is still needed
 * is an open decision; until it is taken, the rule stands:
 *
 *   - deeper than one label below the parent: nothing (a holder can mint
 *     `x.alice.woco.eth` and write its records, so depth is a rule of its own);
 *   - no record: nothing;
 *   - the app itself: the app;
 *   - a feed manifest the server deployed: the immutable collection it last
 *     baked there (name-targets.ts), never whatever the feed now says;
 *   - anything else, any codec: the app. A fallback, not a refusal - a refusal
 *     is not memoised, so one hostile pointer would put the RPC back in the
 *     firing line on every lookup, and eth.limo negative-caches it.
 *
 * With no apex configured, "the app" is nothing. `scan` never reaches this rule:
 * the handler answers it first (SCANNER_LABEL).
 */
export function contenthashPolicy(input: {
  depth: number;
  l2Contenthash: string;
  apexHash: string | null;
  lookupBuilt: (feedManifestHash: string) => string | null;
}): { contenthash: string; answer: ContenthashAnswer } {
  const app = input.apexHash ? hexlify(encodeSwarmContenthash(input.apexHash)) : "0x";
  if (input.depth !== 1) return { contenthash: "0x", answer: "depth" };
  const raw = (input.l2Contenthash || "0x").toLowerCase();
  if (raw === "0x") return { contenthash: "0x", answer: "empty" };
  const hash = decodeSwarmContenthash(raw);
  if (hash && input.apexHash && hash === input.apexHash.toLowerCase()) return { contenthash: app, answer: "apex" };
  const built = hash ? input.lookupBuilt(hash) : null;
  if (built) return { contenthash: hexlify(encodeSwarmContenthash(built)), answer: "built" };
  return { contenthash: app, answer: "foreign" };
}

// ---------------------------------------------------------------------------
// DNS wire-format names
// ---------------------------------------------------------------------------

const MAX_DNS_NAME_BYTES = 255;
const MAX_LABEL_BYTES = 63;

/**
 * Decode a DNS wire-format name (length-prefixed labels, 0x00 terminator).
 *
 * Strict on purpose. The decoded string is what the suffix check is run against,
 * so any leniency here is leniency about WHICH names this gateway will sign for.
 * A trailing-garbage tolerance in particular would let two different encodings
 * decode to the same name while hashing differently as `request`.
 */
export function dnsDecodeName(bytes: Uint8Array): string {
  if (bytes.length === 0) throw new Error("dns name: empty input");
  if (bytes.length > MAX_DNS_NAME_BYTES) {
    throw new Error(`dns name: ${bytes.length} bytes exceeds the ${MAX_DNS_NAME_BYTES}-byte limit`);
  }

  const labels: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let offset = 0;

  for (;;) {
    if (offset >= bytes.length) throw new Error("dns name: missing 0x00 terminator");
    const len = bytes[offset];
    if (len === 0) break;
    if (len > MAX_LABEL_BYTES) {
      throw new Error(`dns name: label of ${len} bytes exceeds the ${MAX_LABEL_BYTES}-byte limit`);
    }
    const end = offset + 1 + len;
    if (end > bytes.length) throw new Error("dns name: label length overruns the buffer");
    labels.push(decoder.decode(bytes.subarray(offset + 1, end)));
    offset = end;
  }

  if (offset !== bytes.length - 1) throw new Error("dns name: trailing bytes after terminator");
  if (labels.length === 0) throw new Error("dns name: empty label");

  return labels.join(".");
}

// ---------------------------------------------------------------------------
// Calldata decoding
// ---------------------------------------------------------------------------

export interface StuffedResolveCall {
  name: Uint8Array;
  data: string;
  targetChainId: bigint;
  targetRegistryAddress: string;
}

export function decodeStuffedResolveCall(calldata: string): StuffedResolveCall {
  if (calldata.slice(0, 10).toLowerCase() !== STUFFED_SELECTOR) {
    throw new Error(`unexpected selector ${calldata.slice(0, 10)} — expected stuffedResolveCall`);
  }
  const args = STUFFED_INTERFACE.decodeFunctionData("stuffedResolveCall", calldata);
  return {
    name: getBytes(args[0] as string),
    data: args[1] as string,
    targetChainId: args[2] as bigint,
    targetRegistryAddress: args[3] as string,
  };
}

/**
 * The `bytes32 node` the inner record read is about.
 *
 * The allowlist is the ONLY gate here, deliberately: the node is read as the
 * first head word rather than by re-decoding the fragment, so that removing the
 * allowlist check actually changes behaviour (a `name(bytes32)` carrying the
 * right node would sail through) instead of being silently caught a second time
 * by an ABI lookup. A malformed tail on an allowed selector is not a forgery
 * risk — it reverts at the L2 and comes back as a 502, unsigned.
 */
export function decodeInnerNode(data: string): string {
  const selector = data.slice(0, 10).toLowerCase();
  if (!INNER_SELECTOR_ALLOWLIST.has(selector)) {
    throw new Error(`inner selector ${selector} is not served by this gateway`);
  }
  if (data.length < 74) throw new Error("inner call truncated: no node word");
  return `0x${data.slice(10, 74).toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------

/**
 * Byte-exact mirror of `SignatureVerifier.makeSignatureHash`
 * (contracts/src/durin/lib/SignatureVerifier.sol):
 *
 *   v2:     keccak256(abi.encodePacked(hex"1900", target, uint256 chainId, expires, keccak256(request), keccak256(result)))
 *   legacy: keccak256(abi.encodePacked(hex"1900", target, expires, keccak256(request), keccak256(result)))
 *
 * `target` is the L1 resolver (`address(this)` at verify time), NOT this gateway.
 * `chainId` is the chain that resolver lives on: pass it for an L1Resolver v2
 * (audit 964 M-2), omit it only for the v1 resolver still live at 0x1720…,
 * which verifies the legacy preimage. The two preimages differ in length
 * (126 vs 94 bytes), so one key signing both cannot have either verify as the
 * other.
 */
export function makeSignatureHash(
  target: string,
  expires: bigint,
  request: Uint8Array | string,
  result: string,
  chainId: bigint | null = null,
): string {
  return keccak256(
    concat([
      "0x1900",
      getAddress(target), // 20 bytes
      ...(chainId === null ? [] : [toBeHex(chainId, 32)]), // uint256, big-endian
      toBeHex(expires, 8), // uint64, big-endian
      keccak256(request),
      keccak256(result),
    ]),
  );
}

/** `abi.encode(bytes result, uint64 expires, bytes sig)` — what `SignatureVerifier.verify` decodes. */
export function encodeGatewayResponse(result: string, expires: bigint, sig: string): string {
  return AbiCoder.defaultAbiCoder().encode(["bytes", "uint64", "bytes"], [result, expires, sig]);
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export interface CcipHandlerConfig {
  signerPrivateKey: string;
  /** Lowercased L1Resolver addresses whose `OffchainLookup` this gateway answers. */
  allowedSenders: string[];
  /**
   * Lowercased sender -> the chain it lives on, for every resolver that binds
   * the chain id into its signed hash (L1Resolver v2). A sender absent here is
   * signed in the legacy format (v1). Which format a sender verifies is fixed
   * by its bytecode, so it is configuration, never inferred from a request.
   */
  senderChainIds?: Record<string, number>;
  chainId: number;
  /**
   * The L2 registries this gateway reads and signs for, the minting registry
   * first. One outside a registry cutover; the outgoing and incoming pair
   * during one — see `loadEnsGatewayConfig`.
   */
  registryAddresses: string[];
  /** Lowercased 2LD, e.g. "woco.eth". Only names strictly BELOW it are served. */
  parentName: string;
  ttlSeconds: number;
}

export type ReadL2 = (registry: string, name: Uint8Array, data: string) => Promise<string>;

export interface CcipHandlerDeps {
  readL2: ReadL2;
  /**
   * Inputs to the WoCo-built rule (`contenthashPolicy`). Required, so no wiring can
   * forget it and fall back to signing the holder's pointer.
   */
  contenthash: {
    /** The app's own Swarm reference (SUB_ENS_APEX_CONTENTHASH), or null. */
    apexHash: () => string | null;
    /** The collection the server last deployed behind a feed manifest, or null. */
    lookupBuilt: (feedManifestHash: string) => string | null;
    /** The door scanner's latest collection (64-hex), or null when none is known. */
    scannerBuild: () => Promise<string | null>;
    onAnswer?: (answer: ContenthashAnswer) => void;
  };
  /** UNIX seconds. Injectable so tests can pin the expiry window. */
  now?: () => number;
  /**
   * Collapses repeat lookups so a flood costs one L2 read, not one per request
   * (#465 §2). Omit to disable memoisation entirely — the handler is correct
   * either way; the memo only changes how often the RPC is touched.
   */
  memo?: ResponseMemo<{ data: string }>;
  /** Injectable so the suite can assert on refusal logging instead of printing stacks. */
  logError?: (message: string, err: unknown) => void;
}

export interface CcipResult {
  status: number;
  body: { data: string } | { message: string };
  /** Only a signed 200 may be cached; every refusal is `no-store`. */
  cacheable: boolean;
}

export type CcipHandler = (senderParam: string, dataParam: string) => Promise<CcipResult>;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
/** Generous for a record read, small enough that nothing pathological reaches the ABI decoder. */
const MAX_CALLDATA_CHARS = 8192;

const refuse = (status: number, message: string): CcipResult => ({
  status,
  body: { message },
  cacheable: false,
});

export function createCcipHandler(config: CcipHandlerConfig, deps: CcipHandlerDeps): CcipHandler {
  const signingKey = new SigningKey(config.signerPrivateKey);
  const parent = config.parentName.toLowerCase();
  const allowedSenders = new Set(config.allowedSenders.map((s) => s.toLowerCase()));
  const registries = new Set(config.registryAddresses.map((r) => r.toLowerCase()));
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const memo = deps.memo;
  // ONE clock for both. The memo's freshness and the signature's deadline are
  // statements about the same instant, and letting them drift apart is how a
  // memo hit could outlive the signature it holds.
  const nowMs = () => now() * 1000;
  const logError = deps.logError ?? ((message, err) => console.error(message, err));
  const coder = AbiCoder.defaultAbiCoder();

  return async (senderParam, dataParam) => {
    // 1. Shape.
    if (!ADDRESS_RE.test(senderParam)) return refuse(400, "sender is not an address");
    if (!HEX_RE.test(dataParam)) return refuse(400, "data is not even-length hex");
    if (dataParam.length > MAX_CALLDATA_CHARS) return refuse(400, "data is too long");

    // 2. Which L1 resolver is asking. The signature is bound to `target == sender`,
    //    so an unpinned sender means signing a resolution usable by a resolver we
    //    do not control — i.e. handing someone else our signer.
    //
    //    NORMALISED ONCE, here, and every later use reads `sender` rather than
    //    the raw parameter. `ADDRESS_RE` admits mixed case, and `getAddress` at
    //    the signing step THROWS on a spelling that is mixed-case but not valid
    //    EIP-55 — so passing the raw parameter through made a caller able to
    //    turn a pinned-resolver request into an unhandled 500, having already
    //    paid for the L2 read, and to sidestep the memo write on the way out.
    //    Discarding the spelling is sound because it carries no information: the
    //    allowlist pins the address by VALUE, and `getAddress` emits the same 20
    //    bytes for every spelling of one address, so the signature is unchanged.
    const sender = senderParam.toLowerCase();
    if (!allowedSenders.has(sender)) {
      return refuse(403, "sender not served");
    }

    // 2b. Memo, consulted only now — after the two checks above, so the key is
    //     built from values the regexes have already constrained (which is what
    //     makes `|` a safe separator: neither side can contain it, so two
    //     different requests cannot spell the same key) and so an unpinned
    //     sender gets its 403 whatever the memo holds.
    //
    //     A HIT IS SOUND BY CONSTRUCTION: entries are written only on a signed
    //     200, so the exact bytes of this request from this exact sender have
    //     already passed every remaining check, and every one of those checks is
    //     a pure function of (sender, data) and process-immutable config. The
    //     one thing that does move is the signature's deadline, and the memo
    //     re-tests that on every read. A `contenthash` answer also depends on the
    //     deploy ledger (or, for `scan`, the scanner feed), so it can trail a new
    //     deploy by at most the memo window (MEMO_TTL_MS, 30 s) - never show a
    //     pointer the rule refused.
    //
    //     LOWERCASED, and that is load-bearing rather than tidy: the signature
    //     covers the request BYTES, so `0xAB…` and `0xab…` are the same request
    //     and must share an entry. Keying on the raw spelling would let a flood
    //     vary hex case to miss the memo on every request and put the RPC back
    //     in the firing line — the exact thing the memo exists to prevent.
    const memoKey = `${sender}|${dataParam.toLowerCase()}`;
    const memoed = memo?.get(memoKey, nowMs());
    if (memoed) return { status: 200, body: memoed, cacheable: true };

    // 3. Outer calldata.
    let call: StuffedResolveCall;
    try {
      call = decodeStuffedResolveCall(dataParam);
    } catch (err) {
      return refuse(400, `could not decode stuffedResolveCall: ${(err as Error).message}`);
    }

    // 4. Where the answer must come from. Both come from the REQUEST, so both are
    //    attacker-chosen until pinned: without this an attacker names their own
    //    contract on their own chain and this gateway signs whatever it returns.
    if (call.targetChainId !== BigInt(config.chainId)) return refuse(403, "registry not served");
    // Two registries only during a cutover. Which one a lookup names is fixed by
    // the L1 resolver at the time, and the signature binds the request that
    // names it, so an answer about one never verifies as an answer about the other.
    if (!registries.has(call.targetRegistryAddress.toLowerCase())) {
      return refuse(403, "registry not served");
    }

    // 5. Which name.
    let name: string;
    try {
      name = dnsDecodeName(call.name);
    } catch (err) {
      return refuse(400, `could not decode name: ${(err as Error).message}`);
    }
    // ONE parser for every check below AND for the node in step 6: namehash runs
    // ENS normalisation (UTS-46), so a check on a merely lower-cased name would
    // see a full-width dot as part of one label while its node is a deeper name's.
    let norm: string;
    try {
      norm = ensNormalize(name);
    } catch (err) {
      return refuse(400, `could not normalise name: ${(err as Error).message}`);
    }
    // The apex belongs to the L1 registry's own records, not to the L2 registry
    // this gateway reads. Given its own message so the refusal is legible in logs.
    if (norm === parent) return refuse(403, "apex is not served by this gateway");
    // Leading dot is load-bearing: `xwoco.eth` and `woco.eth.evil.eth` must both fail.
    if (!norm.endsWith(`.${parent}`)) return refuse(403, `only names under ${parent} are served`);
    const labels = norm.slice(0, norm.length - parent.length - 1).split(".");
    const depth = labels.length;

    // 6. Which record, and that the node the L2 will read really is this name's.
    //    Without the equality check the name is decorative: the L2 answers about
    //    `node`, so an attacker passes a served name and any node they like.
    let node: string;
    try {
      node = decodeInnerNode(call.data);
    } catch (err) {
      return refuse(400, (err as Error).message);
    }
    let expectedNode: string;
    try {
      expectedNode = namehash(norm).toLowerCase();
    } catch (err) {
      return refuse(400, `could not namehash ${norm}: ${(err as Error).message}`);
    }
    if (node !== expectedNode) return refuse(400, "node does not match name");
    const isContenthash = call.data.slice(0, 10).toLowerCase() === CONTENTHASH_SELECTOR;

    // 7. Read the pinned L2 registry. A failure is NOT an empty answer — signing
    //    "0x" over an RPC blip is a signed assertion that the record is unset.
    let result: string;
    if (isContenthash && depth !== 1) {
      // Answered without the L2: nothing below one label is ever shown.
      result = coder.encode(["bytes"], ["0x"]);
      deps.contenthash.onAnswer?.("depth");
    } else if (isContenthash && labels[0] === SCANNER_LABEL) {
      // Unknown is refused, never signed: "0x" would assert the scanner has no
      // page, and the app would be a page that is not the scanner.
      let scanner: string;
      try {
        const build = await deps.contenthash.scannerBuild();
        if (!build) return refuse(503, "the scanner's build is not known yet");
        scanner = hexlify(encodeSwarmContenthash(build));
      } catch (err) {
        logError(`[ens-gateway] scanner build unavailable for ${name}:`, err);
        return refuse(503, "the scanner's build is not known yet");
      }
      result = coder.encode(["bytes"], [scanner]);
      deps.contenthash.onAnswer?.("scan");
    } else {
      try {
        result = await deps.readL2(call.targetRegistryAddress, call.name, call.data);
      } catch (err) {
        // The message carries the cross-check detail (which endpoints, what they
        // each said) and may name our providers, so it goes to the log and NEVER
        // into the response — the caller learns only that the read failed.
        logError(`[ens-gateway] L2 read failed for ${name}:`, err);
        return refuse(502, "could not read the L2 registry");
      }
      if (isContenthash) {
        // The holder's pointer AUTHORISES; what is signed is what the rule says.
        let l2Contenthash: string;
        try {
          l2Contenthash = coder.decode(["bytes"], result)[0] as string;
        } catch {
          l2Contenthash = "0x00"; // undecodable: not a record we can vouch for -> the app
        }
        const decided = contenthashPolicy({
          depth,
          l2Contenthash,
          apexHash: deps.contenthash.apexHash(),
          lookupBuilt: deps.contenthash.lookupBuilt,
        });
        deps.contenthash.onAnswer?.(decided.answer);
        result = coder.encode(["bytes"], [decided.contenthash]);
      }
    }

    // 8. Sign. `request` is the RAW calldata bytes from the URL, because the L1
    //    resolver passes `callData` as `extraData` (L1Resolver.sol:242-248) and
    //    the verifier hashes `extraData` as `request` (L1Resolver.sol:186-189).
    const expires = BigInt(now() + config.ttlSeconds);
    const boundChain = config.senderChainIds?.[sender];
    const hash = makeSignatureHash(
      sender,
      expires,
      getBytes(dataParam),
      result,
      boundChain === undefined ? null : BigInt(boundChain),
    );
    const sig = signingKey.sign(hash).serialized;

    const body = { data: encodeGatewayResponse(result, expires, sig) };
    // Only a SIGNED 200 is ever stored. Memoising a refusal would pin a
    // transient RPC failure for the whole memo window — turning one bad second
    // at a provider into a guaranteed outage — and refusals cost no RPC call
    // anyway, so there is nothing to collapse.
    memo?.set(memoKey, body, expires, nowMs());

    return { status: 200, body, cacheable: true };
  };
}
