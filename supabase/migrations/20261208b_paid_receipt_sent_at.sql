-- When the customer's "Paid" invoice email went out (lib/paid-receipt.ts). Null = not sent yet.
-- Repair orders that were already paid before this feature are stamped so nobody gets a surprise
-- receipt for an old payment.
alter table public.repair_orders add column if not exists paid_receipt_sent_at timestamptz;

update public.repair_orders
set paid_receipt_sent_at = coalesce(paid_at, now())
where paid is true and paid_receipt_sent_at is null;

create index if not exists repair_orders_paid_receipt_pending_idx
  on public.repair_orders (paid_at)
  where paid is true and paid_receipt_sent_at is null;
