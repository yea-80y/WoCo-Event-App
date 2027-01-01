/** Locks and opens the pieces of a website sent to somebody (`@woco/shared/site/sent-site`). */
import { sentPieceLabel } from "@woco/shared/site/sent-site-keys";

const NONCE = 12;

const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);
const aes = (key: Uint8Array, use: "encrypt" | "decrypt") => crypto.subtle.importKey("raw", own(key), "AES-GCM", false, [use]);

export async function sealPiece(key: Uint8Array, n: number, bytes: Uint8Array): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: own(sentPieceLabel(n)) }, await aes(key, "encrypt"), own(bytes)));
  const out = new Uint8Array(NONCE + sealed.length);
  out.set(nonce);
  out.set(sealed, NONCE);
  return toBase64(out);
}

/** Null when it was not sealed with this key, or as another piece. */
export async function openPiece(key: Uint8Array, n: number, box: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const all = Uint8Array.from(atob(box), (c) => c.charCodeAt(0));
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, NONCE), additionalData: own(sentPieceLabel(n)) }, await aes(key, "decrypt"), all.slice(NONCE)));
  } catch {
    return null;
  }
}

/** In steps: a photo is too many arguments for one call. */
function toBase64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}
