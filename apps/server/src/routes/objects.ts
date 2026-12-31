import { Hono, type Context, type Next } from "hono";
import type { AppEnv } from "../types.js";
import { requireAuth, requireAuthEvenIfBlocked } from "../middleware/auth.js";
import type {
  ObjectCategory, ObjectDirectoryEntry, Hex0x, Hex64, SignedManifestV2, EditionV1Body,
} from "@woco/shared";
import { validateSignedManifestV2, FEATURES } from "@woco/shared";
import { verifyAndPinIssuerBinding } from "../lib/issuer/binding.js";
import {
  getCreatorObjectDirectory,
  setCreatorObjectCategories,
  upsertCreatorObject,
} from "../lib/object/directory.js";
import { getOnChainHolding } from "../lib/object/holdings.js";
import { issueObjectType, validateIssuedCount, validateObjectIssuance, type IssuableObjectKind } from "../lib/object/issuance.js";
import { refuseUnlessVerifiedOrganiser } from "../lib/stripe/verification.js";
import { SlidingWindowLimiter } from "../lib/http/rate-limit.js";
import { clientIp } from "../lib/http/client-ip.js";
import { failureSentence } from "../lib/http/error-class.js";

/** Upper bound on directly-minted object supply. One on-chain registration covers
 *  the whole batch and no edition body is uploaded any more (#263), so this is a
 *  sanity bound on a client-supplied number, not a cost control - the cost
 *  control is MINT_BUDGET below. Each body still travels in the request and is
 *  hashed into the Merkle tree, which is what keeps it finite. */
const MAX_OBJECT_SUPPLY = 10_000;

/**
 * Minting budget (#263). A chain-rail mint is one on-chain registration paid by
 * the sponsor wallet, so it is bounded per account AND per client IP: accounts
 * cost nothing to create, IPs do. Sized for an organiser setting up a handful
 * of badges in a sitting (owner decision 2026-09-22: 5 per account per day).
 * Exported for the test; the route is not reachable without a signed session.
 */
export const MINT_BUDGET = {
  perAccount: { limit: 5, windowMs: 24 * 60 * 60_000 },
  perIp: { limit: 10, windowMs: 24 * 60 * 60_000 },
} as const;
const mintByAccount = new SlidingWindowLimiter([MINT_BUDGET.perAccount]);
const mintByIp = new SlidingWindowLimiter([MINT_BUDGET.perIp]);

/**
 * object layer routes (Step 4) — the creator object manager + the public holdings
 * read. Write surfaces are auth-gated and owner-stamped from the verified
 * parentAddress (same trust model as events/sites/shops). Issuance of object
 * types still flows through event creation; the directory is populated by a
 * fire-and-forget upsert there (no dedicated create endpoint yet).
 */
export const objectsRouter = new Hono<AppEnv>();

/** GET /api/objects/mine — the caller's object directory (types + categories). */
objectsRouter.get("/mine", requireAuthEvenIfBlocked, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  try {
    const directory = await getCreatorObjectDirectory(parentAddress);
    return c.json({ ok: true, data: directory });
  } catch (err) {
    console.error("[objectEntry] GET /mine failed:", err);
    return c.json({ ok: false, error: "Failed to read object directory" }, 500);
  }
});

/**
 * POST /api/objects — mint a standalone `badge`/`collectible` type.
 *
 * The client builds + signs the manifest with its derived issuing key and
 * uploads the artwork, then posts the signed manifest + edition bodies + the
 * issuer binding (PoP). The server verifies + pins the binding, validates the
 * manifest against the bodies (which it does not upload - #263),
 * sponsor-registers on-chain, and writes the directory entry. Owner is the
 * verified parentAddress (never from the body).
 *
 * Gated on a Stripe-verified organiser and a daily budget - see MINT_BUDGET.
 */
/** FEATURES.badgesAllowed. Ahead of requireAuth, so a probe learns "off" rather
 *  than "unauthorised" - a 401 would read as "sign in and try again". */
async function badgeGate(c: Context<AppEnv>, next: Next) {
  if (!FEATURES.badgesAllowed) {
    return c.json({ ok: false, error: "Badges and collectibles are not available yet" }, 403);
  }
  await next();
}

objectsRouter.post("/", badgeGate, requireAuth, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase() as Hex0x;

  const ip = clientIp(c);
  if (!mintByAccount.peek(parentAddress) || !mintByIp.peek(ip)) {
    return c.json(
      {
        ok: false,
        error: "You've reached today's limit for creating badges and collectibles. Try again tomorrow.",
        code: "RATE_LIMITED",
      },
      429,
    );
  }
  // Same gate as marketing sending: a Stripe-verified organiser
  // (charges_enabled). Checked before anything is parsed or pinned, so an
  // unverified account writes nothing.
  const unverified = await refuseUnlessVerifiedOrganiser(
    parentAddress,
    "Connect and verify a Stripe account to create badges and collectibles. It's free and verifies your identity.",
  );
  if (unverified) return c.json(unverified, 403);

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const b = body as {
    kind?: unknown;
    name?: unknown;
    description?: unknown;
    categoryId?: unknown;
    supply?: unknown;
    signedManifest?: unknown;
    editionBodies?: unknown;
    issuerBinding?: unknown;
    image?: unknown;
    holdingSource?: unknown;
    certLogOwner?: unknown;
  };

  if (b.kind !== "badge" && b.kind !== "collectible") {
    return c.json({ ok: false, error: "kind must be 'badge' or 'collectible'" }, 400);
  }
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name) {
    return c.json({ ok: false, error: "name is required" }, 400);
  }
  if (
    typeof b.supply !== "number" ||
    !Number.isInteger(b.supply) ||
    b.supply < 1 ||
    b.supply > MAX_OBJECT_SUPPLY
  ) {
    return c.json({ ok: false, error: `supply must be an integer 1..${MAX_OBJECT_SUPPLY}` }, 400);
  }
  if (!b.signedManifest || typeof b.signedManifest !== "object") {
    return c.json({ ok: false, error: "signedManifest is required" }, 400);
  }
  // Closed-schema dispatch: a legacy `woco.manifest.v1` payload fails HERE,
  // whole — the v1 cutoff on this rail (full signature verification runs in
  // issueObjectType; this shape pass lets the binding check compare identities).
  if (!validateSignedManifestV2(b.signedManifest)) {
    return c.json({ ok: false, error: "signedManifest is not a valid woco.manifest.v2" }, 400);
  }
  if (!Array.isArray(b.editionBodies)) {
    return c.json({ ok: false, error: "editionBodies must be an array" }, 400);
  }
  // Proof of possession over the VERIFIED parent, checked and pinned before
  // anything is written (#345 class). See lib/issuer/binding.ts.
  {
    const verdict = verifyAndPinIssuerBinding(
      parentAddress,
      b.issuerBinding,
      [b.signedManifest.body.issuer],
      "object-mint",
    );
    if (!verdict.ok) {
      return c.json({ ok: false, error: verdict.error }, 400);
    }
  }
  if (b.image !== undefined && typeof b.image !== "string") {
    return c.json({ ok: false, error: "image must be a Swarm ref string" }, 400);
  }
  if (b.holdingSource !== undefined && b.holdingSource !== "chain" && b.holdingSource !== "cert") {
    return c.json({ ok: false, error: "holdingSource must be 'chain' or 'cert'" }, 400);
  }
  const certSourced = b.holdingSource === "cert";
  // Without this the badge is mintable and its certificate log unfindable —
  // the identifier is derivable from the manifest by anyone, but the owner
  // half of a chunk address appears in no public artifact.
  if (certSourced && (typeof b.certLogOwner !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(b.certLogOwner))) {
    return c.json(
      { ok: false, error: "a certificate badge needs certLogOwner (the issuer's content-feed address)" },
      400,
    );
  }
  if (certSourced && b.kind !== "badge") {
    return c.json({ ok: false, error: "only a badge can record holdings as certificates" }, 400);
  }

  // The client-input checks run BEFORE the budget is charged: a mismatched
  // manifest is the caller's bug to fix, not five of their five daily mints
  // (issueObjectType runs the same function, so the rules have one home).
  const valid = validateObjectIssuance({
    supply: b.supply,
    signedManifest: b.signedManifest as SignedManifestV2,
    editionBodies: b.editionBodies as EditionV1Body[],
    certSourced,
  });
  if (!valid.ok) return c.json({ ok: false, error: valid.error }, 400);

  // Charged here, once every free check has passed and the next step spends:
  // a refused request costs the caller nothing, a mint that then fails still
  // counts (its upload and transaction may already have happened).
  mintByAccount.record(parentAddress);
  mintByIp.record(ip);

  try {
    const entry = await issueObjectType({
      creatorAddress: parentAddress,
      kind: b.kind as IssuableObjectKind,
      name: name.slice(0, 120),
      ...(typeof b.description === "string" && b.description.trim()
        ? { description: b.description.trim().slice(0, 400) }
        : {}),
      ...(typeof b.categoryId === "string" && b.categoryId ? { categoryId: b.categoryId } : {}),
      supply: b.supply,
      ...(certSourced
        ? { holdingSource: "cert" as const, certLogOwner: (b.certLogOwner as string).toLowerCase() as Hex0x }
        : {}),
      signedManifest: b.signedManifest as SignedManifestV2,
      editionBodies: b.editionBodies as EditionV1Body[],
      ...(b.image ? { image: b.image as Hex64 } : {}),
    });
    return c.json({ ok: true, data: entry });
  } catch (err) {
    console.error("[objectEntry] POST / (mint) failed:", err);
    // The class, never the text: the chain rail registers through a keyed RPC
    // URL, and ethers puts that URL in its error messages (#540).
    return c.json({ ok: false, error: failureSentence(`Could not create this ${b.kind}`, err) }, 500);
  }
});

/** PUT /api/objects/categories — replace the caller's object category list. */
objectsRouter.put("/categories", requireAuth, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const raw = (body as { categories?: unknown })?.categories;
  if (!Array.isArray(raw)) {
    return c.json({ ok: false, error: "categories must be an array" }, 400);
  }
  const categories: ObjectCategory[] = [];
  for (const item of raw) {
    const cat = item as Partial<ObjectCategory>;
    if (typeof cat?.id !== "string" || typeof cat?.label !== "string") {
      return c.json({ ok: false, error: "each category needs id + label" }, 400);
    }
    categories.push({
      id: cat.id,
      label: cat.label,
      sortIndex: typeof cat.sortIndex === "number" ? cat.sortIndex : 0,
    });
  }

  try {
    // One attempt: when bee cannot read the directory yet the change is retried
    // without this request (#942), and the manager shows it once written.
    await setCreatorObjectCategories(parentAddress, categories).firstAttempt;
    return c.json({ ok: true, data: { categories } });
  } catch (err) {
    console.error("[objectEntry] PUT /categories failed:", err);
    return c.json({ ok: false, error: "Failed to write categories" }, 500);
  }
});

/**
 * PUT /api/objects/:manifestRef — patch the mutable display layer of one object type.
 * Only updates fields that live in the directory entry (name, image, description,
 * categoryId) — the signed manifest is never touched, so no re-signing needed.
 */
objectsRouter.put("/:manifestRef", requireAuth, async (c) => {
  const parentAddress = (c.get("parentAddress") as string).toLowerCase();
  const manifestRef = c.req.param("manifestRef");

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const patch = body as {
    name?: string;
    description?: string;
    image?: string;
    categoryId?: string | null;
    issuedCount?: number;
  };

  let dir;
  try {
    dir = await getCreatorObjectDirectory(parentAddress);
  } catch (err) {
    console.error("[objectEntry] PUT /:manifestRef — directory read failed:", err);
    return c.json({ ok: false, error: "Failed to read object directory" }, 500);
  }

  const existing = dir.objects.find(
    (p) => p.manifestRef.toLowerCase() === manifestRef.toLowerCase(),
  );
  if (!existing) {
    return c.json({ ok: false, error: "object not found in your directory" }, 404);
  }

  // Certificate badges only, clamped, then trusted inside the bounds — the
  // reasoning lives with the check in `validateIssuedCount`.
  if (patch.issuedCount !== undefined) {
    const verdict = validateIssuedCount(existing, patch.issuedCount);
    if (!verdict.ok) return c.json({ ok: false, error: verdict.error }, 400);
  }

  const updated: ObjectDirectoryEntry = {
    ...existing,
    ...(typeof patch.name === "string" && patch.name.trim()
      ? { name: patch.name.trim() }
      : {}),
    ...(typeof patch.description === "string"
      ? { description: patch.description.trim() || undefined }
      : {}),
    ...(patch.image !== undefined ? { image: patch.image || undefined } : {}),
    ...("categoryId" in patch
      ? { categoryId: patch.categoryId ?? undefined }
      : {}),
    ...(patch.issuedCount !== undefined ? { issuedCount: patch.issuedCount } : {}),
    updatedAt: new Date().toISOString(),
  };

  try {
    await upsertCreatorObject(parentAddress, updated).firstAttempt;
    return c.json({ ok: true, data: updated });
  } catch (err) {
    console.error("[objectEntry] PUT /:manifestRef — upsert failed:", err);
    return c.json({ ok: false, error: "Failed to update object" }, 500);
  }
});

/** One lookup can read every slot of an event, and nobody signs in for it. */
export const HOLDINGS_READS = [{ limit: 20, windowMs: 60_000 }, { limit: 200, windowMs: 60 * 60_000 }] as const;
const holdingsReads = new SlidingWindowLimiter(HOLDINGS_READS);

/**
 * GET /api/objects/holdings — public read of a wallet's trustless on-chain holding
 * of one object type. Used by the client to preview "you hold N" / whether a gate
 * passes. Holdings are public on-chain, so no auth; all params required.
 *   ?holder=0x..&onChainEventId=0x..&chainId=421614&manifestRef=0x..
 */
objectsRouter.get("/holdings", async (c) => {
  const holder = c.req.query("holder");
  const onChainEventId = c.req.query("onChainEventId");
  const manifestRef = c.req.query("manifestRef");
  const chainIdRaw = c.req.query("chainId");
  const chainId = chainIdRaw ? Number(chainIdRaw) : NaN;

  if (!holder || !onChainEventId || !manifestRef || !Number.isFinite(chainId)) {
    return c.json(
      { ok: false, error: "holder, onChainEventId, manifestRef, chainId required" },
      400,
    );
  }

  if (!holdingsReads.allow(clientIp(c))) {
    return c.json({ ok: false, error: "Too many lookups - please try again in a minute." }, 429);
  }

  try {
    const holding = await getOnChainHolding({
      holder: holder as Hex0x,
      onChainEventId,
      chainId,
      manifestRef,
    });
    return c.json({ ok: true, data: holding });
  } catch (err) {
    console.error("[objectEntry] GET /holdings failed:", err);
    // PUBLIC route, and the read goes through the keyed RPC URL - the class,
    // never the text (#540).
    return c.json({ ok: false, error: failureSentence("Could not read holdings", err) }, 502);
  }
});
