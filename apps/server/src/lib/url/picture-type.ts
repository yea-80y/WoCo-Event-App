import { sniffPhoto } from "../ticket/event-photo.js";

export type PictureType = "image/jpeg" | "image/png" | "image/gif" | "image/webp" | "image/avif";

const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));

/** What a picture is, from its first bytes; null for anything else, an SVG included: that one can hold a program. */
export function pictureType(bytes: Uint8Array): PictureType | null {
  const known = sniffPhoto(bytes);
  if (known) return known;
  if (bytes.length < 16) return null;
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  if (ascii(bytes, 4, 8) === "ftyp" && /^avi[fs]$/.test(ascii(bytes, 8, 12))) return "image/avif";
  return null;
}
