import { uploadSiteImage } from "../../api/sites.js";
import { compressImage, imgPreset } from "../../utils.js";
import { holdPhoto } from "./held-photos.svelte.js";

/** The same for the logo, which waits on this device until Publish. */
export async function addSiteLogo(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Please choose an image file");
  return holdPhoto(await compressImage(file, imgPreset.logo));
}

/** The reference to put in the site for a photo just added; throws words to show. */
export async function addSitePhoto(file: File, o: { canUpload: boolean; gatewayUrl?: string }): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Please choose an image file");
  const base64 = await compressImage(file, imgPreset.siteImage);
  if (!o.canUpload) return holdPhoto(base64);
  const res = await uploadSiteImage(base64, o.gatewayUrl);
  // Stripe no longer verified since the builder asked: keep the photo, Publish says what is needed.
  if (res.code === "STRIPE_VERIFICATION_REQUIRED") return holdPhoto(base64);
  if (!res.ok || !res.data) throw new Error(res.error ?? "Upload failed");
  return res.data.imageRef;
}
