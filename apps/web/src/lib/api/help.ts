/** "Need a hand?" (`routes/help.ts`): open to somebody who has not signed in. */
import type { HelpRequest } from "@woco/shared/help/help-request";
import { post } from "./http.js";

export const askForHelp = (request: HelpRequest) => post<{ website: boolean }>("/api/help", request, undefined, { timeoutMs: 30_000 });

/** One sealed piece of the website they have so far. */
export const sendHelpPiece = (id: string, n: number, box: string) =>
  post<{ until: number | null }>(`/api/help/website/${id}/${n}`, { box }, undefined, { timeoutMs: 120_000 });
