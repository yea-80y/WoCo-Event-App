/** The two emails a payer gets about reselling a ticket. Service messages about their own order. */

import { companyFooterHtml, companyFooterText } from "../email/company-footer.js";
import { formatAmount, plainTitle } from "../stripe/cancellation-notice.js";

export interface ResaleEmail {
  subject: string;
  html: string;
  text: string;
}

export interface ResaleEmailInput {
  title: string;
  seriesName: string;
  edition: number;
  unitPriceMinor: number;
  currency: string;
  closesAtMs: number;
  link: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function compose(subject: string, lines: string[], button: string, link: string, after: string[]): ResaleEmail {
  const p = (l: string, dim = false) => `<p style="margin:0 0 16px;color:${dim ? "#9a9a94" : "#e8e8e4"};font-size:${dim ? 13 : 15}px;line-height:1.6;">${esc(l)}</p>`;
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#1a1a1a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:40px 16px;">
    <table width="100%" style="max-width:480px;margin:0 auto;background:#222;border:1px solid #333;border-radius:8px;">
      <tr><td style="padding:32px 28px;">
        ${lines.map((l) => p(l)).join("\n        ")}
        <p style="margin:0 0 20px;"><a href="${esc(link)}" style="display:inline-block;padding:12px 20px;background:#C7F23A;color:#0B0B09;font-size:14px;font-weight:600;text-decoration:none;border-radius:4px;">${esc(button)}</a></p>
        ${after.map((l) => p(l, true)).join("\n        ")}
      </td></tr>
    </table>
    <div style="max-width:480px;margin:0 auto;text-align:center;">${companyFooterHtml("#6a6a64")}</div>
  </td></tr></table>
</body>
</html>`;
  return { subject, html, text: `${[...lines, `${button}: ${link}`, ...after].join("\n\n")}\n${companyFooterText()}` };
}

function said(i: ResaleEmailInput) {
  const event = plainTitle(i.title) || "your event";
  const type = plainTitle(i.seriesName);
  return {
    event,
    ticket: `${type ? `${type} ` : ""}ticket #${i.edition}`,
    price: formatAmount(i.unitPriceMinor, i.currency) ?? "the ticket price",
    closes: new Date(i.closesAtMs).toLocaleString("en-GB", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" }) + " UTC",
  };
}

export function confirmEmail(i: ResaleEmailInput): ResaleEmail {
  const s = said(i);
  return compose(
    `Confirm: resell your ticket for ${s.event}?`,
    [
      `Someone with your ticket for ${s.event} asked to put ${s.ticket} up for resale. If that was you, confirm below.`,
      `If it sells, ${s.price} goes back to the card that paid for it, and this ticket stops working. The booking fee isn't returned. If it doesn't sell, you keep your ticket.`,
    ],
    "Yes, put it up for resale",
    i.link,
    ["This link works for 15 minutes. If you didn't ask for this, do nothing: your ticket stays yours."],
  );
}

export function listedEmail(i: ResaleEmailInput): ResaleEmail {
  const s = said(i);
  return compose(
    `Your ticket for ${s.event} is up for resale`,
    [
      `${s.ticket[0].toUpperCase()}${s.ticket.slice(1)} for ${s.event} is up for resale. We'll email you if it sells.`,
      `Until then it's still your ticket and still works. Resale closes at ${s.closes}; if nobody has bought it by then, you keep it.`,
    ],
    "Take it down",
    i.link,
    [`If it sells, ${s.price} goes back to the card that paid for it, usually within 5 to 10 working days.`],
  );
}
