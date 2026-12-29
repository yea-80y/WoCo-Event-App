/**
 * Whether bytes start the way a JPEG, PNG or WebP file must. The app sends a JPEG (it redraws
 * the chosen picture on a canvas first); PNG and WebP are accepted so the route does not depend
 * on that step. A start check, not a decoder: it keeps arbitrary files out of the avatar route,
 * and `servesAsPage` is what keeps a file that starts like a picture from being a page as well.
 */
export function isAvatarPicture(b: Uint8Array): boolean {
  const at = (offset: number, ...sig: number[]) => sig.every((v, i) => b[offset + i] === v);
  const ascii = (offset: number, s: string) => at(offset, ...[...s].map((ch) => ch.charCodeAt(0)));
  return (
    at(0, 0xff, 0xd8, 0xff) ||
    at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) ||
    (ascii(0, "RIFF") && ascii(8, "WEBP"))
  );
}
