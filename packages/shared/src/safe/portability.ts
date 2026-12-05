/**
 * The Safe accounts' portability envelope (Base + Safe move, 5b3): how a passkey CARRIED to an
 * existing account (added, linked, or the email upgrade's) finds that account and its identity seed
 * on a device that has never seen it. The Kernel's envelope (`swarm/soc.ts`, topic
 * `woco/recovery/portability/v1`) carries a preserved Kernel address; a Safe build never reads or
 * writes it.
 *
 * Same keys as the Kernel's: the chunk owner and the X-Wing recipient derive from the passkey's PRF
 * output (`crypto/passkey-prf.ts`), so only the passkey holder can write it and open it. What changes:
 *   - its own topic, so no Kernel envelope can sit at a Safe envelope's address;
 *   - its own AAD role ("safe-portability"), so a Kernel bundle never opens as a Safe one even if
 *     its bytes were put there;
 *   - its own wrapper and bundle versions, one sequence with the Kernel's (2), so neither parses
 *     as the other;
 *   - the sealed secrets are exactly `{ account, identitySeed, chainId }`. The chain id makes an
 *     envelope for another chain a refusal by its own content.
 *
 * A CANDIDATE ONLY: the account it names is used after the chain lists this passkey's key as an
 * owner of it, and nothing from it is stored before that (Fable 5b3 Q6).
 *
 * EVERY LABEL HERE IS FROZEN: change one and every carried passkey's next device finds nothing.
 */

/** Content-feed topic of the envelope. FROZEN. */
export const SAFE_PORTABILITY_TOPIC = "woco/recovery/portability/v2";

/** The wrapper `{ v, envelope }` version. FROZEN. */
export const SAFE_PORTABILITY_WRAPPER_VERSION = 3 as const;

/** The sealed bundle's version. FROZEN. */
export const SAFE_PORTABILITY_BUNDLE_VERSION = 3 as const;

/** The secrets a Safe envelope seals, and nothing else. */
export const SAFE_PORTABILITY_SECRET_KEYS = Object.freeze(["account", "chainId", "identitySeed"] as const);
