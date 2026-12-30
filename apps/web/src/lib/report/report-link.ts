/**
 * Where "Report this" goes. One page on the main app, whatever host the reported page is on: a
 * published website keeps the code it was published with, and a form in there could not be fixed.
 */

import type { ReportTargetKind } from "@woco/shared";
import { canonicalUrl } from "../sub-ens/host-label.js";

export const REPORT_LINK_LABEL = "Report this";

export function reportPath(kind: Exclude<ReportTargetKind, "other">, id: string): string {
  return `/report/${kind}/${encodeURIComponent(id)}`;
}

/** For a page that may be on another host (an organiser's website or domain). */
export function reportUrl(kind: Exclude<ReportTargetKind, "other">, id: string): string {
  return canonicalUrl(`#${reportPath(kind, id)}`);
}
