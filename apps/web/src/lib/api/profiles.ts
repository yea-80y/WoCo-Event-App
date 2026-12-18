import type { PointerRequest, UserProfile, UpdateProfileRequest } from "@woco/shared";
import { profileBindOutcome, type ProfileBindOutcome, type ProfileBindWarning } from "../sub-ens/pointer-policy.js";
import { profileDataContentTopic, profileAvatarContentTopic, mergeProfileText, validateLabel } from "@woco/shared";
import { authPost, authGet, get } from "./client.js";
import { apiError } from "./errors.js";
import { auth } from "../auth/auth-store.svelte.js";
import { readContentFeed, readContentFeedResult } from "../swarm/content-feed.js";
import { FEED_ROUTES } from "../swarm/gateways.js";
import { retryOnceIfInconclusive, type LateRetry } from "../swarm/late-retry.js";
import { writeProfileAvatar, writeProfileData } from "./profile-save.js";
import { logFeedToManifest } from "../manifest/feed-log.js";
import { cacheGet, cacheSet, cacheDel, cacheKey, TTL } from "../cache/cache.js";
import type { ProfileNameStatus } from "../sub-ens/rename.js";

// ---------------------------------------------------------------------------
// In-memory cache — profile data changes rarely
// ---------------------------------------------------------------------------

const profileCache = new Map<string, { profile: UserProfile | null; fetchedAt: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

function cacheHit(address: string): UserProfile | null | undefined {
  const entry = profileCache.get(address.toLowerCase());
  if (!entry) return undefined;
  if (Date.now() - entry.fetchedAt > CACHE_TTL) {
    profileCache.delete(address.toLowerCase());
    return undefined;
  }
  return entry.profile;
}

function cacheStore(address: string, profile: UserProfile | null) {
  profileCache.set(address.toLowerCase(), { profile, fetchedAt: Date.now() });
  if (profile) cacheDel(cacheKey.profileMiss(address));
}

/** Invalidate cache for an address (after update). */
export function invalidateProfileCache(address: string) {
  profileCache.delete(address.toLowerCase());
  cacheDel(cacheKey.profileMiss(address));
}

// ---------------------------------------------------------------------------
// Miss suppression — a profile that doesn't exist must not cost a request storm.
//
// Every lookup of a never-published profile fans out into several failed
// fetches (SOC version probes → gateway 403 + server 404 fallback, then the
// legacy server read), and the browser prints each one to the console. Two
// layers keep repeats off the wire:
//   1. inFlight — concurrent components (UserAvatar / CreatorChip / EventDetail)
//      asking for the same address share ONE lookup.
//   2. localStorage negative cache (TTL.PROFILE_MISS) — survives reloads and
//      navigation, unlike the in-memory Map.
// The negative record stores the signer it was probed with: a hinted read can
// find a client-owned profile a hint-less read cannot, so a stronger-signer
// call re-probes instead of trusting a weaker miss.
// ---------------------------------------------------------------------------

const inFlight = new Map<string, Promise<UserProfile | null>>();

interface ProfileMiss {
  /** Content-feed signer the miss was recorded with (lowercase), or null. */
  s: string | null;
}

// ---------------------------------------------------------------------------
// Client-owned feed (Phase B) read — gateway-direct SOC, no server.
// ---------------------------------------------------------------------------

/**
 * Read a client-owned profile straight from the gateway as the data + avatar
 * SOCs owned by `signer`. Mirrors the server's two-feed merge. Returns null when
 * neither SOC exists (e.g. the user has no client-owned profile / not propagated
 * yet) so the caller can fall back to the legacy server read.
 */
async function readClientProfile(address: string, signer: string): Promise<UserProfile | null> {
  const addr = address.toLowerCase() as UserProfile["address"];
  const [data, avatar] = await Promise.all([
    readContentFeed<UserProfile>(signer, profileDataContentTopic(addr), { route: FEED_ROUTES.profile }).catch(() => null),
    readContentFeed<{ v: 1; avatarRef: string }>(signer, profileAvatarContentTopic(addr), { route: FEED_ROUTES.profile })
      .catch(() => null),
  ]);

  let profile: UserProfile | null = data ?? null;
  if (avatar?.avatarRef) {
    if (profile) profile.avatarRef = avatar.avatarRef;
    else profile = { v: 1, address: addr, avatarRef: avatar.avatarRef, updatedAt: new Date().toISOString() };
  }
  return profile;
}

/**
 * The name in `address`'s own profile, read from its feed under `signer` thoroughly: the profile name
 * "Your domains" checks on the chain (`sub-ens/own-names-source.ts`). A profile that could not be read
 * is "unknown", never "no name". A head from an inconclusive scan is taken as it is: at worst an older
 * label is the one checked, and the chain still decides whether it is shown.
 */
export async function readOwnProfileLabel(
  address: string,
  signer: string,
): Promise<{ status: "found"; label: string | null } | { status: "unknown" }> {
  const read = await readContentFeedResult<UserProfile>(signer, profileDataContentTopic(address), {
    route: FEED_ROUTES.profile,
    thorough: true,
  }).catch(() => null);
  if (!read || read.status === "unavailable") return { status: "unknown" };
  if (read.status === "absent") return { status: "found", label: null };
  const label = read.value?.subEnsLabel?.toLowerCase();
  return { status: "found", label: label && validateLabel(label) === null ? label : null };
}

// ---------------------------------------------------------------------------
// API calls
// ---------------------------------------------------------------------------

/**
 * Fetch a user's profile (public, unauthenticated).
 *
 * Phase B: a client-owned profile is a SOC owned by the user's content-feed
 * signer. Reads resolve that signer WITHOUT a registry: self-reads derive it
 * locally; reads of someone else's profile use `signerHint` carried alongside the
 * reference (e.g. an event's `creatorFeedSigner`, the SAME signer that owns the
 * organiser's profile). With a signer we read gateway-direct; otherwise (legacy
 * platform-signed profile, or no carrier) we fall back to the server read.
 */
export async function getProfile(address: string, signerHint?: string): Promise<UserProfile | null> {
  const addr = address.toLowerCase();
  const cached = cacheHit(addr);
  if (cached !== undefined) return cached;

  // Share one lookup across concurrent callers. Keyed per hint (not just per
  // address) so a hinted read never inherits the weaker result of a hint-less
  // one that happened to start first.
  // ...and per signer revision: a read that started before this device knew its own signer must not answer one
  // started after.
  const flightKey = `${addr}|${signerHint?.toLowerCase() ?? ""}|${auth.feedSignerRevision}`;
  const pending = inFlight.get(flightKey);
  if (pending) return pending;

  const lookup = fetchProfileUncached(addr, signerHint).finally(() => inFlight.delete(flightKey));
  inFlight.set(flightKey, lookup);
  return lookup;
}

async function fetchProfileUncached(addr: string, signerHint?: string): Promise<UserProfile | null> {
  // Resolve the content-feed signer ADDRESS: explicit hint, or our own signer
  // when reading our own profile (no carrier needed for self). The self path uses
  // the no-prompt address resolver — a passive avatar read must never trigger a
  // passkey PRF prompt.
  let signer: string | null | undefined = signerHint;
  if (!signer && auth.parent && addr === auth.parent.toLowerCase()) {
    signer = await auth.getContentFeedSignerAddress();
  }
  const signerLc = signer?.toLowerCase() ?? null;
  // Our own profile with no signer yet (a device just linked, or keys not confirmed): a profile the account's
  // signer owns cannot be seen from here, so "none" is not an answer - nothing negative is remembered.
  const inconclusive = !signerLc && !!auth.parent && addr === auth.parent.toLowerCase() && (auth.kind === "passkey" || auth.kind === "web3auth");

  // Honour a recorded miss unless this call carries a signer the miss lacked.
  const miss = cacheGet<ProfileMiss>(cacheKey.profileMiss(addr));
  if (miss && (!signerLc || miss.s === signerLc)) {
    if (!inconclusive) cacheStore(addr, null);
    return null;
  }

  if (signer) {
    try {
      const profile = await readClientProfile(addr, signer);
      if (profile) {
        cacheStore(addr, profile);
        return profile;
      }
    } catch {
      // fall through to the legacy server read
    }
  }

  try {
    const resp = await get<UserProfile | null>(`/api/profile/${addr}`);
    const profile = resp.ok ? (resp.data ?? null) : null;
    // Inconclusive: not even a profile found here is kept - an older server copy must not stand in for the
    // account's own feed once the signer arrives (Fable sign-off 12-07).
    if (!inconclusive) cacheStore(addr, profile);
    // Record the confirmed miss (both rails said "no profile") so repeat visits
    // within the TTL are request-free. Transport errors land in catch — a flaky
    // network must not suppress a real profile.
    if (!profile && resp.ok && !inconclusive) {
      cacheSet<ProfileMiss>(cacheKey.profileMiss(addr), { s: signerLc }, TTL.PROFILE_MISS);
    }
    return profile;
  } catch {
    return null;
  }
}

/**
 * When may this account change its profile name?
 *
 * Asked BEFORE the name picker opens: the cooldown is enforced at BIND time, so
 * without this the user mints a name on-chain and only then learns they cannot
 * bind it. Returns null when the read itself failed — the caller treats that as
 * "allow" (`canOpenRename`), because the server refuses the bind for real and a
 * flaky read must not strand anyone.
 */
export async function getProfileNameStatus(): Promise<ProfileNameStatus | null> {
  const resp = await authGet<ProfileNameStatus>("/api/profile/name-status");
  return resp.ok && resp.data ? resp.data : null;
}

/**
 * A bind that SUCCEEDED but is worth saying out loud. `points_at_site` means
 * the name already resolves to a site of the holder's and keeps doing so — not
 * a failure, so it must not render as one. `pointer` is an ask for the HOLDER
 * to sign: the name is empty and should open the app (registrar v2.2 — the
 * server never writes a pointer itself).
 */
export type { ProfileBindWarning, ProfileBindOutcome } from "../sub-ens/pointer-policy.js";

/**
 * Update the authenticated user's profile.
 *
 * Phase B: when the user owns a content-feed signer, the profile data feed is a
 * SOC the CLIENT signs — the server never writes it. We self-read the existing
 * feed, merge the updates, and sign + upload the SOC (server only stamps). The
 * sub-ENS label still goes through a server ownership check (`/verify-label`)
 * before it is bound. Legacy users (external wallet, no client signer) keep the
 * old server-write path.
 */
export async function updateProfile(
  updates: UpdateProfileRequest,
  onBind?: (outcome: ProfileBindOutcome) => void,
  /**
   * `lateRetry`: when the base read cannot say, ask once more after bee's skip
   * list has expired instead of failing at once (#943). Only the feed read and
   * write are retried - never the name calls above them.
   */
  opts: { lateRetry?: LateRetry } = {},
): Promise<UserProfile | null> {
  const signer = await auth.getContentFeedSigner();
  const parent = auth.parent?.toLowerCase();

  if (!signer || !parent) {
    const resp = await authPost<UserProfile>("/api/profile", updates as Record<string, unknown>);
    if (resp.ok && resp.data) {
      // This route puts `warning` / `pointer` at the TOP LEVEL of the envelope;
      // the Phase B route below nests them under `data`. Both reach us —
      // `safeJson` spreads the whole body — so read them where each is sent.
      const outcome = profileBindOutcome(resp as { warning?: unknown; pointer?: unknown });
      if (outcome) onBind?.(outcome);
      cacheStore(resp.data.address, resp.data);
      return resp.data;
    }
    throw apiError(resp, "Failed to update profile");
  }

  const addr = parent as UserProfile["address"];

  // Bind a sub-ENS label only after the server confirms on-chain ownership.
  // An explicit `null` is an UNBIND: tell the server so the name ledger stops
  // treating the label as this account's profile name, then write the feed
  // without it. Distinct from `undefined`, which carries the current name
  // forward — that distinction is why a bound name could not be removed before.
  const unbinding = updates.subEnsLabel === null;
  if (unbinding) {
    const res = await authPost<{ ok: boolean }>("/api/profile/unbind-name", {});
    if (!res.ok) throw apiError(res, "Couldn't remove the domain");
  }
  let verifiedLabel: string | undefined;
  if (updates.subEnsLabel !== undefined && updates.subEnsLabel !== null && updates.subEnsLabel !== "") {
    const res = await authPost<{ label: string; warning?: ProfileBindWarning; pointer?: PointerRequest }>(
      "/api/profile/verify-label",
      { subEnsLabel: updates.subEnsLabel },
    );
    if (!res.ok || !res.data) throw apiError(res, "You do not own that name");
    verifiedLabel = res.data.label;
    const outcome = profileBindOutcome(res.data);
    if (outcome) onBind?.(outcome);
  }

  // Self-read the existing data feed to carry forward unedited fields, then write
  // at the version that read proved next (`writeProfileData`, #943).
  //
  // This is a read-modify-write, so it MUST NOT merge against an unknown base. The
  // lenient read returns null for "no profile yet" AND "couldn't read it", and every
  // carry-forward below is `updates.x ?? existing?.x` — so one transient fault used
  // to write a profile with the user's bio, website, both socials and their VERIFIED
  // sub-ENS label silently blanked, and report success (#171). The label is the one
  // the user cannot simply retype; it was bound by a verification step.
  //
  // Only a definitive "no profile here" may proceed with an empty base: the read is
  // THOROUGH (a gate refusal would otherwise read as absent - #171 again) and
  // `profileSaveBase` decides what may be merged onto.
  //
  // ROUTED to Etherna, where the write lands: our bee sees an Etherna write minutes
  // later, so a second save inside that window would otherwise merge onto the
  // version BEFORE the first save and revert it (#651).
  const save = async (): Promise<UserProfile> => {
    // Re-checked on a late retry: the person may have switched account while it waited.
    if (auth.parent?.toLowerCase() !== parent) throw new Error("You switched account while saving, so nothing was changed.");
    return writeProfileData({
      signer,
      topic: profileDataContentTopic(addr),
      route: FEED_ROUTES.profile,
      build: (existing) => ({
        v: 1,
        address: addr,
        ...mergeProfileText(updates, existing),
        // Carry forward the bound name unless this call set a freshly-verified one
        // — or explicitly removed it, which `??` alone cannot express.
        subEnsLabel: unbinding ? undefined : (verifiedLabel ?? existing?.subEnsLabel),
        updatedAt: new Date().toISOString(),
      }),
    });
  };
  // Profile data is user content: the Etherna gateway signal routes the stamp
  // to the user's own batch when they have one, the shared Etherna platform
  // batch otherwise (#48). Reads are batch-agnostic (computed chunk address).
  const profile = opts.lateRetry ? await retryOnceIfInconclusive(save, opts.lateRetry) : await save();

  void logFeedToManifest({ kind: "profile", topic: profileDataContentTopic(addr) });

  cacheStore(addr, profile);
  return profile;
}

/** Upload avatar for the authenticated user. Returns the Swarm ref. */
export async function uploadAvatar(
  imageDataUrl: string,
  /** `lateRetry`: as for {@link updateProfile} - only the feed write is retried, never the image upload. */
  opts: { lateRetry?: LateRetry } = {},
): Promise<string> {
  const signer = await auth.getContentFeedSigner();
  const parent = auth.parent?.toLowerCase();

  // Legacy (external wallet, no client signer): server uploads + writes the feed.
  if (!signer || !parent) {
    const resp = await authPost<{ avatarRef: string }>("/api/profile/avatar", { image: imageDataUrl });
    if (resp.ok && resp.data) return resp.data.avatarRef;
    throw new Error(resp.error ?? "Failed to upload avatar");
  }

  // Phase B: server only stamps the image bytes (clientOwned skips its feed write);
  // the client signs the avatar feed SOC itself.
  const resp = await authPost<{ avatarRef: string }>("/api/profile/avatar", {
    image: imageDataUrl,
    clientOwned: true,
  });
  if (!resp.ok || !resp.data) throw new Error(resp.error ?? "Failed to upload avatar");
  const avatarRef = resp.data.avatarRef;

  const point = async (): Promise<void> => {
    if (auth.parent?.toLowerCase() !== parent) throw new Error("You switched account while saving, so your photo wasn't changed.");
    return writeProfileAvatar({ signer, topic: profileAvatarContentTopic(parent), route: FEED_ROUTES.profile, avatarRef });
  };
  if (opts.lateRetry) await retryOnceIfInconclusive(point, opts.lateRetry);
  else await point();

  // Log the NEW image ref as the entry's only ref — the manifest merge moves a
  // previously-logged avatar ref to trash (displaced → dies with the old batch).
  void logFeedToManifest({
    kind: "avatar",
    topic: profileAvatarContentTopic(parent),
    refs: [avatarRef],
  });

  // Patch the cache with the new ref so navigating back doesn't trigger a
  // gateway re-read before the SOC has propagated (which would blank the avatar).
  const cached = cacheHit(parent);
  cacheStore(
    parent,
    cached
      ? { ...cached, avatarRef }
      : { v: 1, address: parent as UserProfile["address"], avatarRef, updatedAt: new Date().toISOString() },
  );

  return avatarRef;
}
