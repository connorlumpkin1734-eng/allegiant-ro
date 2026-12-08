// Emails the customer their invoice again, marked paid, the first time a repair order becomes paid,
// however it got paid: online card (Stripe/Square webhook), Zelle (only when staff confirm it in the
// app — never when the customer just clicks "I've sent it"), or marked paid by hand (cash/check).
// It is the same invoice email the Send button sends (lib/invoice-email.ts), in its paid form.
//
// Callers: stripe-webhook, lib/square.ts recordSquarePayment, confirm-zelle-payment (right away),
// plus the paid-receipts scheduled function every minute as the backstop that catches ROs marked
// paid from the app itself and anything an immediate send missed.
//
// Once-only: repair_orders.paid_receipt_sent_at is claimed with a conditional update before
// sending, so two callers racing can't both send. A failed send releases the claim for a retry.

import { fromAddress } from "./email-from";
import { createInvoiceVideosLink, INVOICE_RO_SELECT, invoiceFigures, renderInvoiceEmail, type EstimateAuthorization, type InvoiceRepairOrder } from "./invoice-email";

type PaidRepairOrder = InvoiceRepairOrder & { status: string; paid_receipt_sent_at: string | null };

export type PaidReceiptContext = {
  supabaseUrl: string;
  serviceKey: string;
  resendKey: string;
  siteUrl: string;
};

export type PaidReceiptResult = "sent" | "already_sent" | "not_paid" | "no_email" | "not_found" | "failed";

export async function sendPaidReceipt(ctx: PaidReceiptContext, repairOrderId: string): Promise<PaidReceiptResult> {
  const serviceHeaders = { apikey: ctx.serviceKey, Authorization: `Bearer ${ctx.serviceKey}`, "Content-Type": "application/json" };
  const roResponse = await fetch(
    `${ctx.supabaseUrl}/rest/v1/repair_orders?select=${INVOICE_RO_SELECT},status,paid_receipt_sent_at&id=eq.${encodeURIComponent(repairOrderId)}&limit=1`,
    { headers: serviceHeaders }
  );
  const ro = (roResponse.ok ? await roResponse.json() as PaidRepairOrder[] : [])[0];
  if (!ro) return "not_found";
  if (!ro.paid || ro.status === "voided") return "not_paid";
  if (ro.paid_receipt_sent_at) return "already_sent";
  const customerEmail = (ro.customers?.email || "").trim();
  if (!customerEmail || !customerEmail.includes("@")) return "no_email";

  // Claim it before sending so a webhook and the minute sweep can't both send.
  const claimResponse = await fetch(
    `${ctx.supabaseUrl}/rest/v1/repair_orders?id=eq.${ro.id}&paid=is.true&paid_receipt_sent_at=is.null`,
    { method: "PATCH", headers: { ...serviceHeaders, Prefer: "return=representation" }, body: JSON.stringify({ paid_receipt_sent_at: new Date().toISOString() }) }
  );
  const claimed = claimResponse.ok ? (await claimResponse.json() as unknown[]).length > 0 : false;
  if (!claimed) return "already_sent";
  const release = () => fetch(`${ctx.supabaseUrl}/rest/v1/repair_orders?id=eq.${ro.id}`, {
    method: "PATCH", headers: serviceHeaders, body: JSON.stringify({ paid_receipt_sent_at: null }),
  }).catch(() => undefined);

  try {
    const [settingsResponse, authorizationResponse] = await Promise.all([
      fetch(`${ctx.supabaseUrl}/rest/v1/settings?select=*&owner_id=eq.${ro.owner_id}&limit=1`, { headers: serviceHeaders }),
      fetch(`${ctx.supabaseUrl}/rest/v1/estimate_authorizations?select=status,line_decisions&repair_order_id=eq.${ro.id}&order=sent_at.desc&limit=1`, { headers: serviceHeaders }),
    ]);
    const settings = (settingsResponse.ok ? await settingsResponse.json() as Array<Record<string, unknown>> : [])[0] || {};
    const estimateAuthorization = (authorizationResponse.ok ? await authorizationResponse.json() as EstimateAuthorization[] : [])[0] ?? null;

    const figures = invoiceFigures(ro, estimateAuthorization);
    const videosUrl = ctx.siteUrl
      ? await createInvoiceVideosLink({ supabaseUrl: ctx.supabaseUrl, serviceHeaders, siteUrl: ctx.siteUrl, ownerId: ro.owner_id, ro, items: figures.items, settings })
      : null;
    const { subject, html, text } = renderInvoiceEmail({ ro, settings, supabaseUrl: ctx.supabaseUrl, figures, payLinkUrl: null, payMethodsLabel: "", videosUrl });

    const businessName = (settings.business_name as string) || "Your repair shop";
    const replyTo = (settings.business_email as string) || undefined;
    const emailResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${ctx.resendKey}`, "Content-Type": "application/json", "Idempotency-Key": `paid-receipt-${ro.id}` },
      body: JSON.stringify({
        from: fromAddress(businessName, "invoices"),
        to: [customerEmail],
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject,
        text,
        html,
      }),
    });
    if (!emailResponse.ok) {
      await release();
      return "failed";
    }
    return "sent";
  } catch {
    await release();
    return "failed";
  }
}

/** For callers that only have process.env: returns null when email isn't configured. */
export function paidReceiptContextFromEnv(): PaidReceiptContext | null {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const siteUrl = process.env.URL || process.env.DEPLOY_PRIME_URL || "";
  if (!supabaseUrl || !serviceKey || !resendKey) return null;
  return { supabaseUrl, serviceKey, resendKey, siteUrl };
}

/** Best-effort wrapper for payment flows: never throws, so a receipt problem can't break a payment. */
export async function trySendPaidReceipt(repairOrderId: string): Promise<void> {
  try {
    const ctx = paidReceiptContextFromEnv();
    if (ctx) await sendPaidReceipt(ctx, repairOrderId);
  } catch {
    // The minute sweep (paid-receipts) will retry.
  }
}
