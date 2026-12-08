// Every minute: email the "Paid" invoice to customers whose repair order became paid and hasn't had
// one yet. This is the catch-all for ROs marked paid from the app (cash, check, "Close RO & mark
// paid") and a retry for any online payment whose immediate send failed. Online card payments and
// confirmed Zelle payments also send right away from their own flows; lib/paid-receipt.ts makes
// sure each RO only ever gets one.
//
// Only looks back 2 days, so marking an old RO paid for bookkeeping doesn't email a customer about
// a payment from months ago, and ROs with no customer email aren't re-checked forever.

import { paidReceiptContextFromEnv, sendPaidReceipt } from "../../lib/paid-receipt";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

async function handler(): Promise<Response> {
  const ctx = paidReceiptContextFromEnv();
  if (!ctx) return json({ error: "Paid receipts are not configured." }, 500);
  const headers = { apikey: ctx.serviceKey, Authorization: `Bearer ${ctx.serviceKey}` };

  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const response = await fetch(
    `${ctx.supabaseUrl}/rest/v1/repair_orders?select=id&paid=is.true&status=neq.voided&paid_receipt_sent_at=is.null`
      + `&paid_at=gte.${encodeURIComponent(since)}&order=paid_at.asc&limit=50`,
    { headers }
  );
  if (!response.ok) return json({ error: `Could not load paid repair orders: ${await response.text()}` }, 500);
  const rows = await response.json() as Array<{ id: string }>;

  const results: Record<string, number> = {};
  for (const row of rows) {
    const result = await sendPaidReceipt(ctx, row.id);
    results[result] = (results[result] ?? 0) + 1;
  }
  return json({ checked: rows.length, results });
}

export default async () => {
  try {
    return await handler();
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Paid receipts failed." }, 500);
  }
};

export const config = {
  schedule: "* * * * *",
};
