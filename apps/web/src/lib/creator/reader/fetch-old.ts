/** Pages and pictures of the organiser's old website, through our server: a browser may not read another site itself. */
import { authPost } from "../../api/client.js";
import { openPage, type FetchedPage } from "./events-on-page.js";

/** Its words are for the person: which website did not answer, or that they asked for too much at once. */
export class OldWebsiteError extends Error {
  constructor(message: string, readonly busy: boolean) {
    super(message);
    this.name = "OldWebsiteError";
  }
}

async function ask<T>(what: "page" | "picture", url: string): Promise<T> {
  const res = await authPost<T>(`/api/old-website/${what}`, { url }, undefined, { timeoutMs: 20_000 });
  if (res.ok && res.data) return res.data;
  throw new OldWebsiteError(res.error ?? "That website could not be read", res.status === 429 || res.status === 503);
}

export async function fetchOldPage(url: string): Promise<FetchedPage> {
  const page = await ask<{ url: string; html: string }>("page", url);
  return openPage(page.html, page.url);
}

export async function fetchOldPicture(url: string): Promise<File> {
  const { type, base64 } = await ask<{ type: string; base64: string }>("picture", url);
  return new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], "picture", { type });
}
