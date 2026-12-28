/**
 * "Your domain is live": the email an organiser gets the first time their custom domain works, so they need not
 * keep the builder open while DNS changes travel (minutes, sometimes hours).
 *
 * Sent to the email on the organiser's Stripe account, read at send time and kept nowhere - every domain belongs to a
 * Stripe-verified organiser (routes/domains.ts), and it is how WoCo already reaches them. Once per domain
 * (`notifiedAt`, service.ts), never for the www partner.
 */

import { companyFooterHtml, companyFooterText } from "../email/company-footer.js";
import type { DomainEntry } from "./service.js";

export interface LiveNoticeDeps {
  organiserEmail(ownerAddress: string): Promise<string | null>;
  send(msg: { to: string; subject: string; html: string; text: string }, context: Record<string, string>): Promise<void>;
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function buildLiveNotice(hostname: string, partner: string | null): { subject: string; html: string; text: string } {
  const url = `https://${hostname}`;
  const subject = `${hostname} is live`;
  const lead = `Your page is now live at ${hostname}, with a secure connection.`;
  const also = partner ? `Visitors who type ${partner} are sent there too.` : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#1a1a1a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:40px 16px;">
    <table width="100%" style="max-width:480px;margin:0 auto;background:#222;border:1px solid #333;border-radius:8px;">
      <tr><td style="padding:32px 28px;">
        <p style="margin:0 0 16px;color:#e8e8e4;font-size:16px;line-height:1.6;">${escHtml(lead)}</p>
        ${also ? `<p style="margin:0 0 24px;color:#9a9a94;font-size:14px;line-height:1.6;">${escHtml(also)}</p>` : ""}
        <a href="${escHtml(url)}"
           style="display:inline-block;padding:12px 20px;background:#C7F23A;color:#0B0B09;
                  font-size:14px;font-weight:600;text-decoration:none;border-radius:4px;">
          Visit ${escHtml(hostname)}
        </a>
      </td></tr>
    </table>
    <div style="max-width:480px;margin:0 auto;text-align:center;">${companyFooterHtml("#6a6a64")}</div>
  </td></tr></table>
</body>
</html>`;
  const text = `${lead}${also ? `\n\n${also}` : ""}

${url}
${companyFooterText()}`;
  return { subject, html, text };
}

/** The notifier service.ts calls. Never throws: a notice that fails is logged, never retried into a stream. */
export function createLiveNotifier(deps: LiveNoticeDeps, partnerOf: (hostname: string) => Promise<string | null>) {
  return async (entry: DomainEntry): Promise<void> => {
    try {
      const to = (await deps.organiserEmail(entry.ownerAddress))?.trim();
      if (!to) return;
      const msg = buildLiveNotice(entry.hostname, await partnerOf(entry.hostname).catch(() => null));
      await deps.send({ to, ...msg }, { kind: "domain-live" });
    } catch (err) {
      console.error("[domains] live notice not sent:", err instanceof Error ? err.name : "unknown");
    }
  };
}
