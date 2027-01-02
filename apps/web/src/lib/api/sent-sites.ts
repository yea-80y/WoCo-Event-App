/** A finished website on its way to somebody else, one sealed piece at a time (`routes/sent-sites.ts`). */
import { authDelete, authPost, get } from "./client.js";

export const sendPiece = (id: string, n: number, box: string) =>
  authPost<{ until: number | null }>(`/api/sent-sites/${id}/${n}`, { box }, undefined, { timeoutMs: 120_000 });

export const fetchPiece = (id: string, n: number, key = "") => get<{ box: string }>(`/api/sent-sites/${id}/${n}${key ? `?key=${key}` : ""}`, undefined, { timeoutMs: 120_000 });

export const turnOffSent = (id: string) => authDelete<void>(`/api/sent-sites/${id}`);
