// The customer's invoice email, shared by send-invoice.ts (the Send button) and lib/paid-receipt.ts
// (sent automatically once an RO becomes paid), so a paid invoice looks exactly like the invoice
// the customer already got, just marked paid.
// The charged/shown total mirrors authorizedLineItems()/repairOrderTotal() in app/page.tsx:
// declined jobs are excluded unless the shop separately recorded authorization for them
// (invoice_overrides). Keep this in sync with that logic and with create-payment-session.ts /
// request-zelle-payment.ts.

import { balanceAfterPayments, type PaymentAmountRow } from "./payments-received";
import { amountBlock, brandFromSettings, emailButton, escapeHtml, lineTable, money, renderCustomerEmail, renderCustomerText, totalsTable, type LineRow } from "./customer-email";

export type InvoiceLineItem = {
  description: string;
  quantity: number;
  unit_price: number;
  taxable: boolean;
  service_group_id: string | null;
  service_group_title: string | null;
  sort_order: number;
  job_status?: string | null;
};
export type InvoiceOverrides = Record<string, { note: string; recorded_at: string; recorded_by: string }>;
export type EstimateAuthorization = {
  status: string;
  line_decisions: Record<string, "approved" | "declined"> | null;
};
export type InvoiceRepairOrder = {
  id: string;
  owner_id: string;
  ro_number: number;
  tax_rate: number;
  paid: boolean;
  invoice_overrides: InvoiceOverrides | null;
  customers: { name: string | null; email: string | null } | null;
  vehicles: { year: number | null; make: string | null; model: string | null; vin?: string | null } | null;
  line_items: InvoiceLineItem[];
  payments: PaymentAmountRow[];
};

/** The select= used to load an InvoiceRepairOrder. */
export const INVOICE_RO_SELECT = "id,owner_id,ro_number,tax_rate,created_at,paid,invoice_overrides,customers(name,email),vehicles(year,make,model,vin),line_items(description,quantity,unit_price,taxable,service_group_id,service_group_title,sort_order,job_status),payments(amount,status)";

// Mirrors hasAuthorizationResponse() in app/page.tsx.
export function hasAuthorizationResponse(authorization: EstimateAuthorization | null | undefined): authorization is EstimateAuthorization {
  return Boolean(
    authorization
      && ["approved", "partially_approved", "declined"].includes(authorization.status)
      && Object.keys(authorization.line_decisions ?? {}).length > 0
  );
}

// Mirrors authorizedLineItems() in app/page.tsx.
export function authorizedLineItems(
  items: InvoiceLineItem[],
  authorization: EstimateAuthorization | null | undefined,
  overrides: InvoiceOverrides = {}
): InvoiceLineItem[] {
  // Pending technician requests are never billed; jobs authorized at write-up always are.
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

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function generateToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export { hashToken };

/** Everything about this invoice the email needs, computed once. */
export function invoiceFigures(ro: InvoiceRepairOrder, estimateAuthorization: EstimateAuthorization | null) {
  const wasAdjustedForDeclines = (hasAuthorizationResponse(estimateAuthorization)
    && Object.values(estimateAuthorization.line_decisions ?? {}).includes("declined"))
    || (ro.line_items || []).some((item) => item.job_status === "declined");
  const allItems = [...(ro.line_items || [])].sort((a, b) => a.sort_order - b.sort_order);
  const items = authorizedLineItems(allItems, estimateAuthorization, ro.invoice_overrides ?? {});
  const subtotal = items.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unit_price), 0);
  const taxableAmount = items.reduce((sum, item) => sum + (item.taxable ? Number(item.quantity) * Number(item.unit_price) : 0), 0);
  const tax = Math.max(0, taxableAmount) * (Number(ro.tax_rate) / 100);
  const invoiceTotal = subtotal + tax;
  // Payments already received (a deposit, a part payment at the counter) come off what we ask for.
  // A paid invoice shows its full total; an unpaid one shows what is still owed.
  const { received, balance } = balanceAfterPayments(invoiceTotal, ro.payments);
  const total = ro.paid ? invoiceTotal : balance;
  const partPaid = !ro.paid && received > 0;
  return { items, subtotal, tax, invoiceTotal, received, total, partPaid, wasAdjustedForDeclines };
}

// Video clips can't play inside an email, so when this invoice has any (for services that are on
// it), save a frozen snapshot behind a token-gated link and add a "Watch your repair videos"
// button. Best-effort: if anything here fails the invoice still sends.
export async function createInvoiceVideosLink(args: {
  supabaseUrl: string;
  serviceHeaders: Record<string, string>;
  siteUrl: string;
  ownerId: string;
  ro: InvoiceRepairOrder;
  items: InvoiceLineItem[];
  settings: Record<string, unknown>;
}): Promise<string | null> {
  const { supabaseUrl, serviceHeaders, siteUrl, ownerId, ro, items, settings } = args;
  try {
    const invoiceGroupIds = new Set(items.map((item) => item.service_group_id).filter((id): id is string => Boolean(id)));
    const videoResponse = await fetch(
      `${supabaseUrl}/rest/v1/estimate_videos?select=service_group_id,storage_key,content_type,caption,sort_order&repair_order_id=eq.${encodeURIComponent(ro.id)}&order=sort_order.asc`,
      { headers: serviceHeaders }
    );
    const allVideos = videoResponse.ok ? await videoResponse.json() as Array<{ service_group_id: string; storage_key: string; content_type: string | null; caption: string | null }> : [];
    const invoiceVideos = allVideos.filter((video) => invoiceGroupIds.has(video.service_group_id));
    if (invoiceVideos.length === 0) return null;
    const groupTitles = new Map(items.filter((item) => item.service_group_id).map((item) => [item.service_group_id as string, item.service_group_title || "Repair video"]));
    const videoToken = generateToken();
    const videoTokenHash = await hashToken(videoToken);
    const shareInsert = await fetch(`${supabaseUrl}/rest/v1/video_share_links`, {
      method: "POST",
      headers: serviceHeaders,
      body: JSON.stringify({
        owner_id: ownerId,
        repair_order_id: ro.id,
        token_hash: videoTokenHash,
        snapshot: {
          roNumber: ro.ro_number,
          customerName: ro.customers?.name || "Customer",
          vehicle: [ro.vehicles?.year, ro.vehicles?.make, ro.vehicles?.model].filter(Boolean).join(" "),
          businessName: (settings.business_name as string) || "Your repair shop",
          businessAddress: (settings.business_address as string) || "",
          businessPhone: (settings.business_phone as string) || "",
          businessEmail: (settings.business_email as string) || "",
          logoUrl: settings.logo_path ? `${supabaseUrl}/storage/v1/object/public/shop-branding/${settings.logo_path as string}` : null,
          primaryColor: (settings.primary_color as string) || "#2459a9",
          accentColor: (settings.accent_color as string) || "#b5222d",
          secondaryColor: (settings.secondary_color as string) || "#10264d",
          videos: invoiceVideos.map((video) => ({
            storage_key: video.storage_key,
            content_type: video.content_type,
            caption: video.caption,
            group_title: groupTitles.get(video.service_group_id) || "Repair video",
          })),
        },
      }),
    });
    return shareInsert.ok ? new URL(`/repair-videos/?token=${videoToken}`, siteUrl).toString() : null;
  } catch {
    return null;
  }
}

/** Subject, HTML and plain text of the invoice email. A paid RO renders as the paid invoice. */
export function renderInvoiceEmail(args: {
  ro: InvoiceRepairOrder;
  settings: Record<string, unknown>;
  supabaseUrl: string;
  figures: ReturnType<typeof invoiceFigures>;
  payLinkUrl: string | null;
  payMethodsLabel: string;
  videosUrl: string | null;
}): { subject: string; html: string; text: string } {
  const { ro, settings, supabaseUrl, figures, payLinkUrl, payMethodsLabel, videosUrl } = args;
  const { items, subtotal, tax, invoiceTotal, received, total, partPaid, wasAdjustedForDeclines } = figures;
  const roNumberLabel = `#${String(ro.ro_number).padStart(4, "0")}`;
  const brand = brandFromSettings(settings, supabaseUrl);
  const vehicle = [ro.vehicles?.year, ro.vehicles?.make, ro.vehicles?.model].filter(Boolean).join(" ");
  const vehicleText = vehicle || "vehicle";
  const firstName = (ro.customers?.name || "").trim().split(/\s+/)[0] || "there";

  // One row per job (labor and parts added together), then fees/discounts on their own.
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

  const emailBody = [
    ro.paid
      ? amountBlock("Paid in full", money(total), "#15803d", "Thank you!")
      : amountBlock("Balance due", money(total), brand.primaryColor, payLinkUrl ? `Pay online by ${payMethodsLabel}` : ""),
    payLinkUrl ? `<div style="margin:0 0 26px">${emailButton("Pay now", payLinkUrl, brand.accentColor)}</div>` : "",
    lineTable(groups, brand.primaryColor),
    totalsTable([
      { label: "Subtotal", amount: money(subtotal) },
      ...(tax > 0 ? [{ label: `Tax (${Number(ro.tax_rate)}%)`, amount: money(tax) }] : []),
      ...(partPaid
        ? [
            { label: "Invoice total", amount: money(invoiceTotal) },
            { label: "Paid so far", amount: `-${money(received)}` },
            { label: "Balance due", amount: money(total), strong: true },
          ]
        : [{ label: ro.paid ? "Total paid" : "Total due", amount: money(total), strong: true }]),
    ]),
  ].join("");

  const html = renderCustomerEmail({
    brand,
    preheader: ro.paid
      ? `Your paid invoice for your ${vehicleText}. Thanks for your business!`
      : `${money(total)} due for the work on your ${vehicleText}.${payLinkUrl ? " Pay online in a minute." : ""}`,
    documentLabel: `Invoice ${roNumberLabel}`,
    vehicle,
    greeting: `Hi ${firstName},`,
    intro: ro.paid
      ? `Thanks for trusting us with your ${escapeHtml(vehicleText)}. Here&#039;s a copy of your paid invoice for your records.`
      : `Your ${escapeHtml(vehicleText)} is all set. Here&#039;s your invoice for the work we did.`,
    body: emailBody,
    secondaryButton: videosUrl ? { label: "Watch your repair videos", url: videosUrl } : undefined,
    finePrint: [
      !ro.paid && !payLinkUrl ? "Give us a call to arrange payment." : "",
      wasAdjustedForDeclines ? "Services you declined aren&#039;t included in this total." : "",
      videosUrl ? "Your technician recorded video of the work on your vehicle." : "",
    ].filter(Boolean).join(" ") || undefined,
    fallbackUrl: payLinkUrl ?? videosUrl ?? undefined,
  });

  const text = renderCustomerText([
    `Hi ${firstName},`,
    "",
    ro.paid ? `Here's a copy of your paid invoice for your ${vehicleText} (Invoice ${roNumberLabel}).` : `Your invoice for your ${vehicleText} is ready (Invoice ${roNumberLabel}).`,
    "",
    ...[...jobs.values()].map((job) => `- ${job.title}: ${money(job.total)}`),
    ...otherRows.map((row) => `- ${row.label}: ${row.amount}`),
    "",
    partPaid ? `Invoice total: ${money(invoiceTotal)}\nPaid so far: ${money(received)}` : "",
    `${ro.paid ? "Paid" : "Balance due"}: ${money(total)}`,
    payLinkUrl ? `\nPay now (${payMethodsLabel}): ${payLinkUrl}` : "",
    videosUrl ? `\nWatch your repair videos: ${videosUrl}` : "",
    wasAdjustedForDeclines ? "\nServices you declined aren't included in this total." : "",
  ], brand);

  const subject = ro.paid
    ? `Paid invoice for your ${vehicleText} from ${brand.name}`
    : `Your invoice from ${brand.name}: ${money(total)} due`;
  return { subject, html, text };
}
