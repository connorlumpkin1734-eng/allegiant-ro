// "Paid" invoice email to the customer. Sent ONCE per repair order, the first time it becomes paid,
// however it got paid: online card (Stripe/Square webhook), Zelle (only when staff confirm it in the
// app — never when the customer just clicks "I've sent it"), or marked paid by hand (cash/check).
//
// Callers: stripe-webhook, lib/square.ts recordSquarePayment, confirm-zelle-payment (right away),
// plus the paid-receipts scheduled function every minute as the backstop that catches ROs marked
// paid from the app itself and anything an immediate send missed.
//
// Once-only: repair_orders.paid_receipt_sent_at is claimed with a conditional update before
// sending, so two callers racing can't both send. A failed send releases the claim for a retry.
// The totals mirror send-invoice.ts / authorizedLineItems() in app/page.tsx — keep them in sync.

import { amountBlock, brandFromSettings, escapeHtml, lineTable, money, renderCustomerEmail, renderCustomerText, totalsTable, type LineRow } from "./customer-email";
import { fromAddress } from "./email-from";

type LineItem = {
  description: string;
  quantity: number;
  unit_price: number;
  taxable: boolean;
  service_group_id: string | null;
  service_group_title: string | null;
  sort_order: number;
  job_status?: string | null;
};
type InvoiceOverrides = Record<string, unknown>;
type EstimateAuthorization = { status: string; line_decisions: Record<string, "approved" | "declined"> | null };
type PaymentRow = { amount: number | string | null; status: string; processor: string | null; payment_method_type: string | null; created_at: string };
type RepairOrderRow = {
  id: string;
  owner_id: string;
  ro_number: number;
  tax_rate: number;
  paid: boolean;
  status: string;
  paid_receipt_sent_at: string | null;
  invoice_overrides: InvoiceOverrides | null;
  customers: { name: string | null; email: string | null } | null;
  vehicles: { year: number | null; make: string | null; model: string | null } | null;
  line_items: LineItem[];
  payments: PaymentRow[];
};

export type PaidReceiptContext = {
  supabaseUrl: string;
  serviceKey: string;
  resendKey: string;
};

export type PaidReceiptResult = "sent" | "already_sent" | "not_paid" | "no_email" | "not_found" | "failed";

function hasAuthorizationResponse(authorization: EstimateAuthorization | null | undefined): authorization is EstimateAuthorization {
  return Boolean(
    authorization
      && ["approved", "partially_approved", "declined"].includes(authorization.status)
      && Object.keys(authorization.line_decisions ?? {}).length > 0
  );
}

// Mirrors authorizedLineItems() in app/page.tsx and send-invoice.ts.
function authorizedLineItems(items: LineItem[], authorization: EstimateAuthorization | null | undefined, overrides: InvoiceOverrides = {}): LineItem[] {
  const billable = items.filter((item) => item.job_status !== "pending_review" && item.job_status !== "declined");
  if (!hasAuthorizationResponse(authorization)) return billable;
  const decisions = authorization.line_decisions ?? {};
  const hasApprovedService = Object.values(decisions).includes("approved")
    || billable.some((item) => item.service_group_id && (overrides[item.service_group_id] || item.job_status === "authorized"));
  return billable.filter((item) =>
    item.service_group_id
      ? item.job_status === "authorized" || decisions[item.service_group_id] === "approved" || Boolean(overrides[item.service_group_id])
      : hasApprovedService
  );
}

function paidByLabel(payments: PaymentRow[]): string {
  const succeeded = payments.filter((payment) => payment.status === "succeeded");
  const labels = new Set<string>();
  for (const payment of succeeded) {
    if (payment.processor === "zelle") labels.add("Zelle");
    else if (payment.processor === "stripe" || payment.processor === "square") {
      labels.add(payment.payment_method_type === "us_bank_account" ? "bank transfer" : "card");
    } else if (payment.processor === "manual") {
      const method = (payment.payment_method_type || "").toLowerCase();
      labels.add(method === "cash" || method === "check" || method === "card" ? method : "payment");
    }
  }
  labels.delete("payment");
  return [...labels].join(" and ");
}

export async function sendPaidReceipt(ctx: PaidReceiptContext, repairOrderId: string): Promise<PaidReceiptResult> {
  const headers = { apikey: ctx.serviceKey, Authorization: `Bearer ${ctx.serviceKey}`, "Content-Type": "application/json" };
  const roResponse = await fetch(
    `${ctx.supabaseUrl}/rest/v1/repair_orders?select=id,owner_id,ro_number,tax_rate,paid,status,paid_receipt_sent_at,invoice_overrides,customers(name,email),vehicles(year,make,model),line_items(description,quantity,unit_price,taxable,service_group_id,service_group_title,sort_order,job_status),payments(amount,status,processor,payment_method_type,created_at)&id=eq.${encodeURIComponent(repairOrderId)}&limit=1`,
    { headers }
  );
  const ro = (roResponse.ok ? await roResponse.json() as RepairOrderRow[] : [])[0];
  if (!ro) return "not_found";
  if (!ro.paid || ro.status === "voided") return "not_paid";
  if (ro.paid_receipt_sent_at) return "already_sent";
  const customerEmail = (ro.customers?.email || "").trim();
  if (!customerEmail || !customerEmail.includes("@")) return "no_email";

  // Claim it before sending so a webhook and the minute sweep can't both send.
  const claimResponse = await fetch(
    `${ctx.supabaseUrl}/rest/v1/repair_orders?id=eq.${ro.id}&paid=is.true&paid_receipt_sent_at=is.null`,
    { method: "PATCH", headers: { ...headers, Prefer: "return=representation" }, body: JSON.stringify({ paid_receipt_sent_at: new Date().toISOString() }) }
  );
  const claimed = claimResponse.ok ? (await claimResponse.json() as unknown[]).length > 0 : false;
  if (!claimed) return "already_sent";
  const release = () => fetch(`${ctx.supabaseUrl}/rest/v1/repair_orders?id=eq.${ro.id}`, {
    method: "PATCH", headers, body: JSON.stringify({ paid_receipt_sent_at: null }),
  }).catch(() => undefined);

  try {
    const [settingsResponse, authorizationResponse] = await Promise.all([
      fetch(`${ctx.supabaseUrl}/rest/v1/settings?select=*&owner_id=eq.${ro.owner_id}&limit=1`, { headers }),
      fetch(`${ctx.supabaseUrl}/rest/v1/estimate_authorizations?select=status,line_decisions&repair_order_id=eq.${ro.id}&order=sent_at.desc&limit=1`, { headers }),
    ]);
    const settings = (settingsResponse.ok ? await settingsResponse.json() as Array<Record<string, unknown>> : [])[0] || {};
    const authorization = (authorizationResponse.ok ? await authorizationResponse.json() as EstimateAuthorization[] : [])[0] ?? null;

    const allItems = [...(ro.line_items || [])].sort((a, b) => a.sort_order - b.sort_order);
    const items = authorizedLineItems(allItems, authorization, ro.invoice_overrides ?? {});
    const subtotal = items.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unit_price), 0);
    const taxableAmount = items.reduce((sum, item) => sum + (item.taxable ? Number(item.quantity) * Number(item.unit_price) : 0), 0);
    const tax = Math.max(0, taxableAmount) * (Number(ro.tax_rate) / 100);
    const total = subtotal + tax;
    const declinedShown = (hasAuthorizationResponse(authorization) && Object.values(authorization.line_decisions ?? {}).includes("declined"))
      || allItems.some((item) => item.job_status === "declined");

    const brand = brandFromSettings(settings, ctx.supabaseUrl);
    const roLabel = `#${String(ro.ro_number).padStart(4, "0")}`;
    const vehicle = [ro.vehicles?.year, ro.vehicles?.make, ro.vehicles?.model].filter(Boolean).join(" ");
    const vehicleText = vehicle || "vehicle";
    const firstName = (ro.customers?.name || "").trim().split(/\s+/)[0] || "there";
    const paidBy = paidByLabel(ro.payments || []);

    const jobs = new Map<string, { title: string; total: number }>();
    const otherRows: LineRow[] = [];
    for (const item of items) {
      const amount = Number(item.quantity) * Number(item.unit_price);
      if (item.service_group_id) {
        const job = jobs.get(item.service_group_id) ?? { title: item.service_group_title?.trim() || item.description, total: 0 };
        job.total += amount;
        jobs.set(item.service_group_id, job);
      } else {
        otherRows.push({ label: item.description || (amount < 0 ? "Discount" : "Charge"), amount: money(amount) });
      }
    }
    const groups = [
      { heading: "Work performed", rows: [...jobs.values()].map((job) => ({ label: job.title, amount: money(job.total) })) },
      ...(otherRows.length ? [{ heading: "Other charges", rows: otherRows }] : []),
    ].filter((group) => group.rows.length);

    const html = renderCustomerEmail({
      brand,
      preheader: `Payment received for your ${vehicleText}. Thanks for your business!`,
      documentLabel: `Invoice ${roLabel}`,
      vehicle,
      greeting: `Hi ${firstName},`,
      intro: `We received your payment${paidBy ? ` by ${escapeHtml(paidBy)}` : ""}. Thanks for trusting us with your ${escapeHtml(vehicleText)}! Here&#039;s your paid invoice for your records.`,
      body: [
        amountBlock("Paid in full", money(total), "#15803d", "Thank you!"),
        lineTable(groups, brand.primaryColor),
        totalsTable([
          { label: "Subtotal", amount: money(subtotal) },
          ...(tax > 0 ? [{ label: `Tax (${Number(ro.tax_rate)}%)`, amount: money(tax) }] : []),
          { label: "Total paid", amount: money(total), strong: true },
        ]),
      ].join(""),
      finePrint: declinedShown ? "Services you declined aren&#039;t included in this total." : undefined,
    });
    const text = renderCustomerText([
      `Hi ${firstName},`,
      "",
      `We received your payment${paidBy ? ` by ${paidBy}` : ""}. Here's your paid invoice for your ${vehicleText} (Invoice ${roLabel}).`,
      "",
      ...[...jobs.values()].map((job) => `- ${job.title}: ${money(job.total)}`),
      ...otherRows.map((row) => `- ${row.label}: ${row.amount}`),
      "",
      tax > 0 ? `Tax: ${money(tax)}` : "",
      `Total paid: ${money(total)}`,
      declinedShown ? "\nServices you declined aren't included in this total." : "",
      "",
      "Thanks for your business!",
    ], brand);

    const replyTo = (settings.business_email as string) || undefined;
    const emailResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${ctx.resendKey}`, "Content-Type": "application/json", "Idempotency-Key": `paid-receipt-${ro.id}` },
      body: JSON.stringify({
        from: fromAddress(brand.name, "invoices"),
        to: [customerEmail],
        ...(replyTo ? { reply_to: replyTo } : {}),
        subject: `Paid: Invoice ${roLabel} from ${brand.name}`,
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
  if (!supabaseUrl || !serviceKey || !resendKey) return null;
  return { supabaseUrl, serviceKey, resendKey };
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
