import { notifyError } from "../../lib/platform-alert";
import { createInvoiceVideosLink, generateToken, hashToken, INVOICE_RO_SELECT, invoiceFigures, renderInvoiceEmail, type EstimateAuthorization, type InvoiceRepairOrder } from "../../lib/invoice-email";
// Emails a repair order's invoice to the customer — fully self-service when the shop has a
// payment method connected:
//  - If the shop has connected Stripe and finished onboarding (stripe_charges_enabled), and the
//    invoice is unpaid, this creates a fresh Stripe Checkout session on the shop's own connected
//    account and includes a "Pay now" button in the email (card, Apple Pay, Google Pay all ride
//    on this one link) — same flow as the "Collect payment" button, just delivered by email
//    instead of a link the shop copies themselves.
//  - If the shop has a Zelle recipient set in Settings, this also generates a one-time Zelle
//    claim link (same token/hash pattern as request-zelle-payment.ts) and includes a "Pay via
//    Zelle" button alongside the Stripe one. Nothing about Zelle is ever auto-confirmed — a human
//    still has to click "Confirm payment received" in the app after checking the bank account.
//  - Both are skipped during the free trial (settings.subscription_status === "trialing"), same
//    rule as create-payment-session.ts and request-zelle-payment.ts — an emailed invoice must not
//    be able to hand out a live pay link the in-app buttons are themselves blocked from creating.
//  - If the shop has neither connected, the email still sends with the itemized invoice and
//    balance due, just without a payment button. The shop collects payment however they normally
//    do and marks the invoice paid in the app.
// The charged/shown total mirrors authorizedLineItems()/repairOrderTotal() in app/page.tsx:
// declined jobs are excluded unless the shop separately recorded authorization for them
// (invoice_overrides). Keep this in sync with that logic and with create-payment-session.ts /
// request-zelle-payment.ts.

import { pickRecipient } from "../../lib/shop-caller";
import { alertsFrom, fromAddress } from "../../lib/email-from";
import { activeCardProcessor, cardMethodsLabel } from "../../lib/square";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

// Best-effort alert email to Connor when this function throws an uncaught exception — otherwise a
// bug or an upstream outage (Stripe/Supabase/Resend down) fails silently with nobody finding out
// until a shop or customer complains. Never lets the alert itself break the real response.


type RepairOrderRow = InvoiceRepairOrder & { created_at: string };

async function handler(request: Request): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publicKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const resendKey = process.env.RESEND_API_KEY;
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  const siteUrl = process.env.URL || process.env.DEPLOY_PRIME_URL || new URL(request.url).origin;
  const missing = [
    ["NEXT_PUBLIC_SUPABASE_URL", supabaseUrl],
    ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", publicKey],
    ["SUPABASE_SERVICE_ROLE_KEY", serviceKey],
    ["RESEND_API_KEY", resendKey],
  ].filter(([, value]) => !value).map(([key]) => key);
  if (missing.length) {
    return json({ error: `Invoice email is missing Netlify variable${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}.` }, 500);
  }
  if (!supabaseUrl || !publicKey || !serviceKey || !resendKey) {
    return json({ error: "Invoice email configuration could not be loaded." }, 500);
  }

  const authHeader = request.headers.get("authorization") || "";
  const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: publicKey, Authorization: authHeader },
  });
  if (!userResponse.ok) return json({ error: "Sign in again before emailing the invoice." }, 401);
  const caller = await userResponse.json() as { id: string };
  const body = await request.json().catch(() => ({})) as { repairOrderId?: string; toEmail?: string; byText?: boolean };
  // "Text it" makes the same pay link but sends no email: the shop texts it from its own phone.
  const byText = body.byText === true;
  if (!body.repairOrderId) return json({ error: "Missing repair order." }, 400);

  const serviceHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" };

  // Resolve the caller to a shop (owner_id): either the owner themselves, or staff (advisor/admin)
  // acting on behalf of their shop. Same permission rule as collecting payment.
  let ownerId = caller.id;
  const settingsSelfResponse = await fetch(`${supabaseUrl}/rest/v1/settings?select=owner_id&owner_id=eq.${caller.id}&limit=1`, { headers: serviceHeaders });
  const isOwner = settingsSelfResponse.ok && (await settingsSelfResponse.json() as unknown[]).length > 0;
  if (!isOwner) {
    const staffResponse = await fetch(
      `${supabaseUrl}/rest/v1/staff?select=owner_id,role,is_admin&auth_user_id=eq.${caller.id}&active=eq.true&limit=1`,
      { headers: serviceHeaders }
    );
    const staffRows = staffResponse.ok ? await staffResponse.json() as Array<{ owner_id: string; role: string; is_admin: boolean }> : [];
    const staff = staffRows[0];
    if (!staff || (staff.role !== "service_advisor" && !staff.is_admin)) {
      return json({ error: "Only the shop owner or a service advisor can email an invoice." }, 403);
    }
    ownerId = staff.owner_id;
  }

  const settingsResponse = await fetch(`${supabaseUrl}/rest/v1/settings?select=*&owner_id=eq.${ownerId}&limit=1`, { headers: serviceHeaders });
  const settings = (settingsResponse.ok ? await settingsResponse.json() as Array<Record<string, unknown>> : [])[0] || {};

  const roResponse = await fetch(
    `${supabaseUrl}/rest/v1/repair_orders?select=${INVOICE_RO_SELECT}&id=eq.${encodeURIComponent(body.repairOrderId)}&owner_id=eq.${ownerId}`,
    { headers: serviceHeaders }
  );
  const roRows = roResponse.ok ? await roResponse.json() as RepairOrderRow[] : [];
  const ro = roRows[0];
  if (!ro) return json({ error: "Repair order not found." }, 404);
  // The Send panel can send to a different address than the one on file.
  let customerEmail = (ro.customers?.email ?? "").trim();
  if (!byText) {
    const recipient = pickRecipient(body.toEmail, ro.customers?.email);
    if ("error" in recipient) return json({ error: recipient.error }, 400);
    customerEmail = recipient.email;
  }

  const authorizationResponse = await fetch(
    `${supabaseUrl}/rest/v1/estimate_authorizations?select=status,line_decisions&repair_order_id=eq.${encodeURIComponent(ro.id)}&order=sent_at.desc&limit=1`,
    { headers: serviceHeaders }
  );
  const authorizationRows = authorizationResponse.ok ? await authorizationResponse.json() as EstimateAuthorization[] : [];
  const estimateAuthorization = authorizationRows[0] ?? null;
  const figures = invoiceFigures(ro, estimateAuthorization);
  const { items, total } = figures;

  const videosUrl = await createInvoiceVideosLink({ supabaseUrl, serviceHeaders, siteUrl, ownerId, ro, items, settings });

  const businessName = (settings.business_name as string) || "Your repair shop";
  // Shared platform sending domain: every shop sends from the same verified address (so we're not
  // starting sender reputation from zero per tenant), but the display name is the shop's own name,
  // and Reply-To routes the customer's reply to the shop's real inbox, not this platform mailbox.
  const fromEmail = fromAddress(businessName, "invoices");
  const replyToEmail = (settings.business_email as string) || undefined;
  const stripeAccountId = settings.stripe_account_id as string | null;
  const stripeChargesEnabled = Boolean(settings.stripe_charges_enabled);
  const zelleRecipient = settings.zelle_recipient as string | null;
  // No customer payment processing during the free trial, full stop — matches the same rule in
  // create-payment-session.ts and request-zelle-payment.ts. An emailed invoice must not be able to
  // hand out a live pay link that the in-app buttons are themselves blocked from creating.
  const trialBlocked = settings.subscription_status === "trialing";

  // One "pay this invoice" link: the customer chooses card/bank (Stripe) or Zelle on the public /pay
  // page, which creates the actual Stripe session / Zelle request only when they choose. Nothing
  // here ever marks the invoice paid. If recording the link fails, send the invoice without it
  // rather than blocking the email.
  const cardProcessor = activeCardProcessor({ stripe_account_id: stripeAccountId, stripe_charges_enabled: stripeChargesEnabled, square_location_id: settings.square_location_id as string | null, card_processor: settings.card_processor as string | null });
  const canPayByCard = Boolean(cardProcessor);
  const canPayByZelle = Boolean(zelleRecipient);
  let payLinkUrl: string | null = null;
  if (!ro.paid && total > 0 && !trialBlocked && (canPayByCard || canPayByZelle)) {
    try {
      const token = generateToken();
      const linkInsert = await fetch(`${supabaseUrl}/rest/v1/payment_links`, {
        method: "POST",
        headers: { ...serviceHeaders, Prefer: "return=minimal" },
        body: JSON.stringify({ owner_id: ownerId, repair_order_id: ro.id, token_hash: await hashToken(token) }),
      });
      if (linkInsert.ok) payLinkUrl = new URL(`/pay?token=${token}`, siteUrl).toString();
    } catch {
      payLinkUrl = null;
    }
  }
  const payMethodsLabel = [canPayByCard && cardMethodsLabel(cardProcessor), canPayByZelle && "Zelle"].filter(Boolean).join(" or ");

  if (byText) {
    // Texted pay links get the same "opened / not opened yet" tracking as emailed ones.
    if (payLinkUrl) {
      await fetch(`${supabaseUrl}/rest/v1/rpc/record_document_sent`, {
        method: "POST", headers: serviceHeaders, body: JSON.stringify({ p_repair_order_id: ro.id, p_owner_id: ownerId, p_kind: "invoice" }),
      }).catch(() => undefined);
    }
    const customerName = (ro.customers?.name || "").trim();
    return json({
      message: "Invoice text ready.",
      payUrl: payLinkUrl,
      paid: Boolean(ro.paid),
      total,
      vehicle: [ro.vehicles?.year, ro.vehicles?.make, ro.vehicles?.model].filter(Boolean).join(" "),
      businessName: businessName,
      customerFirstName: customerName.split(/\s+/)[0] || "",
    });
  }

  const { subject, html, text } = renderInvoiceEmail({ ro, settings, supabaseUrl, figures, payLinkUrl, payMethodsLabel, videosUrl });

  const emailResponse = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: fromEmail,
      to: [customerEmail],
      ...(replyToEmail ? { reply_to: replyToEmail } : {}),
      subject,
      text,
      html,
    }),
  });
  if (!emailResponse.ok) {
    return json({ error: `Resend rejected the email: ${await emailResponse.text()}` }, 502);
  }

  // Only an invoice with a pay link can be tracked: opening that link is the "viewed" signal.
  if (payLinkUrl) {
    await fetch(`${supabaseUrl}/rest/v1/rpc/record_document_sent`, {
      method: "POST", headers: serviceHeaders, body: JSON.stringify({ p_repair_order_id: ro.id, p_owner_id: ownerId, p_kind: "invoice" }),
    }).catch(() => undefined);
  }
  return json({ message: `Invoice emailed to ${customerEmail}.`, payLinkIncluded: Boolean(payLinkUrl) });
}

export default async (request: Request) => {
  try {
    return await handler(request);
  } catch (error) {
    await notifyError("send-invoice", error, request);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
};
