/** Pages and pictures of the organiser's old website, through our server: a browser may not read another site itself. */
import { authPost } from "../../api/client.js";
import { openPage, type FetchedPage } from "./events-on-page.js";
import { OldWebsiteError, patient } from "./patient.js";

async function ask<T>(what: "page" | "picture", url: string): Promise<T> {
  const res = await authPost<T>(`/api/old-website/${what}`, { url }, undefined, { timeoutMs: 20_000 });
  if (res.ok && res.data) return res.data;
  throw new OldWebsiteError(res.error ?? "That website could not be read", res.status === 429 || res.status === 503);
}

export async function fetchOldPage(url: string): Promise<FetchedPage> {
  const page = await ask<{ url: string; html: string }>("page", url);
  return openPage(page.html, page.url);
}

export async function fetchOldPicture(url: string, wanted: () => boolean): Promise<File> {
  const { type, base64 } = await patient(() => ask<{ type: string; base64: string }>("picture", url), wanted);
  return new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], "picture", { type });
}
