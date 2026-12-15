"use client";

import { type CSSProperties, type Dispatch, FormEvent, type SetStateAction, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session, User } from "@supabase/supabase-js";
import { MultipointInspection } from "@/components/MultipointInspection";
import { ExpensesReport } from "@/components/ExpensesReport";
import { supabase } from "@/lib/supabase";

type View = "dashboard" | "editor" | "customers" | "customer_profile" | "settings" | "document" | "inspection" | "reports" | "my_stats";
type DocumentMode = "estimate" | "work_order" | "invoice";
type WorkspaceTab = "work_order" | "invoice";
type DocumentType = "estimate" | "repair_order" | "invoice";
type ItemType = "labor" | "part" | "fee" | "discount";

type DocumentTemplate = "standard" | "clean" | "bold" | "classic" | "modern" | "elegant";
type UiTheme = "light" | "dark" | "system";

// Layout choices for the shop's customer-facing estimates and invoices. Each maps to a tpl-* CSS class
// (see "Document templates" at the bottom of globals.css); "standard" is the original look, no class rules.
const DOCUMENT_TEMPLATES: Array<{ id: DocumentTemplate; name: string; blurb: string }> = [
  { id: "standard", name: "Standard", blurb: "The original layout: navy table headers and a colored summary banner." },
  { id: "clean", name: "Clean", blurb: "Minimal and light. Hairline rules, lots of white space." },
  { id: "bold", name: "Bold", blurb: "Full-width brand header band, solid banner, condensed headings." },
  { id: "classic", name: "Classic", blurb: "Boxed sections and a ruled grid, like a traditional shop invoice." },
  { id: "modern", name: "Modern", blurb: "Rounded soft cards and tinted headers." },
  { id: "elegant", name: "Elegant", blurb: "Serif type with a double rule. Quiet and formal." },
];

// Light or dark, chosen per person from the account menu ("system" follows the device). The
// resolved light/dark goes on <html data-theme>; layout.tsx applies it before first paint.
const UI_THEMES: Array<{ id: UiTheme; name: string }> = [
  { id: "light", name: "Light" },
  { id: "dark", name: "Dark" },
  { id: "system", name: "Match my device" },
];
/** Older saved themes map onto the new pair: the dark ones become Dark, the light ones Light. */
function normalizeUiTheme(value: unknown): UiTheme | null {
  if (value === "light" || value === "dark" || value === "system") return value;
  if (value === "midnight" || value === "graphite" || value === "ocean" || value === "forest") return "dark";
  if (value === "sand") return "light";
  return null;
}
function resolvedUiTheme(theme: UiTheme): "light" | "dark" {
  if (theme !== "system") return theme;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

type Settings = {
  id?: string;
  owner_id?: string;
  business_name: string;
  business_address: string;
  business_phone: string;
  business_email: string;
  /** Optional, free text ("Mon–Fri 8–6, Sat 9–1"); shown in the footer of customer emails. */
  business_hours: string | null;
  default_labor_rate: number;
  default_parts_markup: number;
  sales_tax_rate: number;
  invoice_footer: string;
  primary_color: string;
  accent_color: string;
  secondary_color: string;
  document_template: DocumentTemplate;
  logo_path: string | null;
  team_features_enabled: boolean;
  techs_can_price: boolean;
  /** Whether service advisors (not admins) may change the labor rate on a single line. */
  advisors_can_change_labor_rate: boolean;
  /** Mileage in is required to open an RO, mileage out to close it. */
  require_mileage?: boolean;
  /** Lets the owner sign in as e.g. "allegiantauto" instead of typing their email. Stored lowercase. */
  owner_username?: string | null;
  /** Parts pricing: one flat markup, or a cost-based matrix. */
  parts_pricing_mode: PartsPricingMode;
  parts_matrix: MatrixPoint[];
  /** Sliding blends smoothly between matrix rows; off = classic steps. */
  parts_matrix_sliding: boolean;
  /** How technicians get work: every RO, their team's ROs, or only ROs assigned to them. */
  tech_work_mode: TechWorkMode;
  stripe_account_id: string | null;
  stripe_account_type: "express" | "standard" | null;
  stripe_onboarding_complete: boolean;
  stripe_charges_enabled: boolean;
  stripe_payouts_enabled: boolean;
  // The shop's own Square account (OAuth), the other card processor. Set by the server only.
  square_merchant_id?: string | null;
  square_location_id?: string | null;
  square_location_name?: string | null;
  /** Which connected processor invoices use for card payments. */
  card_processor?: "stripe" | "square" | null;
  // Manual, no-API payment method: customer pays the shop directly via Zelle, and a staff member
  // confirms receipt themselves. See request-zelle-payment.ts / confirm-zelle-payment.ts.
  zelle_recipient: string | null;
  // Platform billing: Connor charging this shop to use the software (separate from the shop's own
  // Stripe Connect account above, which is for THEIR customers' payments).
  subscription_status: "trialing" | "active" | "past_due" | "canceled" | "exempt";
  plan_price_cents: number | null;
  trial_ro_limit: number;
  trial_ro_created_count: number;
  subscription_current_period_end: string | null;
  // Set the moment Stripe first reports a failed charge; cleared on recovery. Drives the 7-day
  // read-only grace period — mirrors owner_can_write() in Postgres (see migration
  // 20261001_past_due_grace_period.sql).
  subscription_past_due_since: string | null;
  is_platform_admin: boolean;
};

type StaffRole = "technician" | "service_advisor";
type Team = { id: string; name: string };
type StaffMember = {
  id: string;
  auth_user_id: string | null;
  name: string;
  email: string;
  username: string | null;
  employee_id: string | null;
  role: StaffRole;
  team_id: string | null;
  can_view_all_work: boolean;
  is_admin: boolean;
  active: boolean;
  /** Lead technician: sees all of their team's ROs and assigns their team's techs. */
  is_team_lead?: boolean;
};

/** City/state/zip line. A state on its own (the form defaults to TX) isn't an address, so it shows nothing. */
function cityStateZip(customer: Pick<Customer, "city" | "state" | "zip_code"> | null | undefined): string {
  if (!customer || (!customer.city?.trim() && !customer.zip_code?.trim())) return "";
  return [customer.city, customer.state, customer.zip_code].filter((part) => part?.trim()).join(", ");
}
/** One-line address, or "" when there's no real address (state alone doesn't count). */
function addressText(customer: Pick<Customer, "address_line_1" | "address_line_2" | "city" | "state" | "zip_code"> | null | undefined): string {
  if (!customer) return "";
  return [customer.address_line_1, customer.address_line_2, cityStateZip(customer)].filter((part) => part?.trim()).join(", ");
}

type Customer = {
  id: string;
  archived_at: string | null;
  name: string;
  address_line_1: string | null;
  address_line_2: string | null;
  city: string | null;
  state: string | null;
  zip_code: string | null;
  phone: string | null;
  email: string | null;
  notes: string | null;
};

type Vehicle = {
  id: string;
  customer_id: string;
  year: number | null;
  make: string | null;
  model: string | null;
  trim: string | null;
  engine: string | null;
  vin: string | null;
  license_plate: string | null;
  plate_state: string | null;
  color: string | null;
  notes: string | null;
  vin_data?: Record<string, unknown> | null;
};

type LineItem = {
  id: string;
  item_type: ItemType;
  description: string;
  quantity: number;
  unit_cost: number | null;
  markup_percent: number | null;
  unit_price: number;
  /** Part price was typed by hand (markup or price), so shop pricing no longer fills it in. */
  price_manual?: boolean;
  taxable: boolean;
  sort_order: number;
  service_group_id: string | null;
  service_group_title: string | null;
  technician_story: string | null;
  work_performed: string | null;
  internal_notes: string | null;
  // Superseded by concern lines; kept so older data still loads.
  service_concern: string | null;
  // Concern lines: the job's line (A, B, C…), its status, and an optional short note for this job.
  concern_line_id: string | null;
  job_status: JobStatus | null;
  job_note: string | null;
  /** Where the job stands on the shop floor (see JOB_PROGRESS). */
  job_progress?: JobProgress;
  /** The tech who recommended this repair (set by the database when a tech adds it). */
  recommended_by?: string | null;
  created_at?: string;
};

/** declined = the customer said no (in person or by phone): kept on record, never billed. */
type JobStatus = "authorized" | "needs_approval" | "pending_review" | "declined";
// Shop-floor progress of a job. To add a step later (e.g. "waiting_parts"), add it here and to the
// line_items_job_progress_check constraint in the database.
const JOB_PROGRESS = [
  { value: "not_started", label: "Not started" },
  { value: "in_progress", label: "In progress" },
  { value: "waiting_parts", label: "Waiting on parts" },
  { value: "done", label: "Done" },
] as const;
type JobProgress = (typeof JOB_PROGRESS)[number]["value"];

/** A saved job ("Front brakes — pads & rotors") a shop drops onto an RO in one click. */
type CannedItem = { item_type: ItemType; description: string; quantity: number; unit_cost: number | null; unit_price: number; price_manual?: boolean; taxable: boolean };
type CannedJob = { id: string; owner_id: string; name: string; items: CannedItem[]; updated_at?: string };

function cannedItemsFrom(items: LineItem[]): CannedItem[] {
  return items.map((item) => ({
    item_type: item.item_type,
    description: item.description,
    quantity: Number(item.quantity) || 0,
    unit_cost: item.item_type === "part" ? Number(item.unit_cost ?? 0) : null,
    unit_price: Number(item.unit_price) || 0,
    price_manual: item.item_type === "part" ? Boolean(item.price_manual) : undefined,
    taxable: Boolean(item.taxable),
  }));
}

/** Short "2.5 hr labor · 3 parts" summary of a canned job. */
function cannedSummary(items: CannedItem[]): string {
  const hours = items.filter((item) => item.item_type === "labor").reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  const parts = items.filter((item) => item.item_type === "part").length;
  const other = items.length - parts - items.filter((item) => item.item_type === "labor").length;
  return [
    hours ? `${Math.round(hours * 10) / 10} hr labor` : "",
    parts ? `${parts} part${parts === 1 ? "" : "s"}` : "",
    other ? `${other} other` : "",
  ].filter(Boolean).join(" · ") || "Empty";
}

/** A job the customer turned down on an earlier visit, still not done since. */
type DeclinedJob = {
  key: string;
  roId: string;
  roNumber: number | string | null;
  date: string;
  title: string;
  priority: LinePriority | null;
  total: number;
  items: LineItem[];
};

const normalizeJobTitle = (value: string | null | undefined) => (value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Declined work on this vehicle from earlier ROs, newest first. A job drops off once the same job
 * (by name) shows up again on a later RO, or on the RO you're looking at, and wasn't declined there.
 */
function declinedWorkFor(repairOrders: RepairOrder[], vehicleId: string, current?: { id?: string | null; createdAt?: string | null; titles?: string[] }): DeclinedJob[] {
  if (!vehicleId) return [];
  const cutoff = current?.createdAt ? new Date(current.createdAt).getTime() : Number.POSITIVE_INFINITY;
  const history = repairOrders
    .filter((ro) => ro.vehicle_id === vehicleId && ro.id !== current?.id && ro.status !== "voided")
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const declined: DeclinedJob[] = [];
  const doneLater = new Set((current?.titles ?? []).map(normalizeJobTitle).filter(Boolean));
  for (const ro of history) {
    const created = new Date(ro.created_at).getTime();
    const decisions = ro.latest_estimate_authorization?.line_decisions ?? {};
    const groups = new Map<string, LineItem[]>();
    for (const item of ro.line_items ?? []) {
      if (!item.service_group_id) continue;
      groups.set(item.service_group_id, [...(groups.get(item.service_group_id) ?? []), item]);
    }
    const wasDeclined = (groupId: string, first: LineItem) =>
      first.job_status === "declined"
      || (decisions[groupId] === "declined" && first.job_status !== "authorized" && !ro.invoice_overrides?.[groupId]);
    if (created < cutoff) {
      groups.forEach((rows, groupId) => {
        const first = rows[0];
        const title = first.service_group_title?.trim() || "Recommended service";
        const key = normalizeJobTitle(title);
        if (!wasDeclined(groupId, first) || doneLater.has(key) || declined.some((job) => normalizeJobTitle(job.title) === key)) return;
        const line = (ro.concern_lines ?? []).find((entry) => entry.id === first.concern_line_id);
        declined.push({
          key: `${ro.id}:${groupId}`,
          roId: ro.id,
          roNumber: ro.ro_number,
          date: ro.created_at,
          title,
          priority: normalizePriority(line?.priority),
          total: rows.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unit_price), 0),
          items: [...rows].sort((a, b) => a.sort_order - b.sort_order),
        });
      });
    }
    // Anything this RO went ahead with no longer counts as declined on older visits.
    groups.forEach((rows, groupId) => {
      if (!wasDeclined(groupId, rows[0])) doneLater.add(normalizeJobTitle(rows[0].service_group_title));
    });
  }
  return declined;
}

// ---- RO stages ---------------------------------------------------------------------------------
// Where an RO stands, worked out from what's already recorded, so nobody picks a status from a
// dropdown: Write-up → Waiting on customer → In the shop → Ready for advisor → Invoiced → Paid.
type RoStage = "write_up" | "waiting" | "in_shop" | "ready" | "invoiced" | "paid" | "voided";
const RO_STAGES: Array<{ id: Exclude<RoStage, "voided">; label: string }> = [
  { id: "write_up", label: "Write-up" },
  { id: "waiting", label: "Waiting on customer" },
  { id: "in_shop", label: "In the shop" },
  { id: "ready", label: "Ready for advisor" },
  { id: "invoiced", label: "Invoiced" },
  { id: "paid", label: "Paid" },
];
const RO_STAGE_LABEL: Record<RoStage, string> = {
  write_up: "Write-up", waiting: "Waiting on customer", in_shop: "In the shop",
  ready: "Ready for advisor", invoiced: "Invoiced", paid: "Paid", voided: "Voided",
};
type StageInput = {
  status: "open" | "completed" | "voided";
  paid: boolean;
  work_complete_at?: string | null;
  items: Array<Pick<LineItem, "service_group_id" | "job_status">>;
  authorizationStatus?: EstimateAuthorization["status"] | null;
  decisions?: Record<string, "approved" | "declined"> | null;
  overrides?: InvoiceOverrides | null;
};
function roStage(input: StageInput): RoStage {
  if (input.status === "voided") return "voided";
  if (input.paid) return "paid";
  if (input.status === "completed") return "invoiced";
  if (input.work_complete_at) return "ready";
  const decisions = input.decisions ?? {};
  const workable = input.items.some((item) => item.service_group_id && (
    item.job_status === "authorized" || decisions[item.service_group_id] === "approved" || Boolean(input.overrides?.[item.service_group_id])
  ));
  if (workable) return "in_shop";
  if (input.authorizationStatus === "sent") return "waiting";
  return "write_up";
}
function stageOfRo(ro: RepairOrder): RoStage {
  const authorization = ro.latest_estimate_authorization;
  return roStage({
    status: ro.status,
    paid: ro.paid,
    work_complete_at: ro.work_complete_at,
    items: ro.line_items ?? [],
    authorizationStatus: authorization?.status ?? (ro.estimate_status === "sent" ? "sent" : null),
    decisions: authorization?.line_decisions,
    overrides: ro.invoice_overrides,
  });
}
/** Tech recommendations still waiting for the advisor to price them. */
function pendingRecommendationCount(items: Array<Pick<LineItem, "service_group_id" | "job_status">>): number {
  return new Set(items.filter((item) => item.job_status === "pending_review" && item.service_group_id).map((item) => item.service_group_id)).size;
}

/** A customer tapped "I sent it" on a Zelle payment and the shop hasn't confirmed it yet. */
function zelleAwaitingConfirm(ro: Pick<RepairOrder, "paid" | "payments">) {
  return !ro.paid && (ro.payments ?? []).some((payment) => payment.processor === "zelle" && payment.status === "processing");
}

// Any not-yet-confirmed Zelle payment for this RO, with the button that marks it paid. Shown on
// the RO screen and the invoice preview so staff see it the moment they open the RO. RLS already
// scopes the lookup to the caller's own shop (owner, admin or advisor).
function ZelleConfirmBanner({ roId, refreshKey, onPaid }: { roId: string; refreshKey?: unknown; onPaid: () => void }) {
  const [pending, setPending] = useState<{ id: string; amount: number; status: string } | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void supabase
      .from("payments")
      .select("id,amount,status")
      .eq("repair_order_id", roId)
      .eq("processor", "zelle")
      .in("status", ["pending", "processing"])
      .order("created_at", { ascending: false })
      .limit(1)
      .then(({ data }) => {
        if (cancelled) return;
        const row = data?.[0] as { id: string; amount: number; status: string } | undefined;
        setPending(row ? { id: row.id, amount: Number(row.amount), status: row.status } : null);
      });
    return () => { cancelled = true; };
  }, [roId, refreshKey]);

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setError("");
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again.");
      const response = await fetch("/.netlify/functions/confirm-zelle-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ paymentId: pending.id, note }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error || "Could not confirm the payment.");
      setPending(null);
      onPaid();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not confirm the payment.");
    } finally {
      setBusy(false);
    }
  }

  if (!pending) return null;
  const amount = pending.amount.toLocaleString("en-US", { style: "currency", currency: "usd" });
  return (
    <div className="no-print notice notice-warn" style={{ margin: "0 0 16px", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
      <span style={{ flex: "1 1 100%" }}>
        {pending.status === "processing"
          ? <>Customer says they sent <strong>{amount}</strong> by Zelle. Check your bank app, then confirm. <strong>It isn&apos;t marked paid until you do.</strong></>
          : <>A Zelle payment for <strong>{amount}</strong> is waiting on the customer. Once the money is in your bank, you can confirm it here.</>}
      </span>
      <input
        placeholder="Optional note (e.g. last 4 of transfer)"
        value={note}
        onChange={(event) => setNote(event.target.value)}
        style={{ flex: "1 1 220px", minWidth: 180 }}
      />
      <button type="button" className="button success" disabled={busy} onClick={() => void confirm()}>
        {busy ? "Confirming…" : "Confirm payment received"}
      </button>
      {error && <span style={{ flex: "1 1 100%", color: "var(--danger-text)" }}>{error}</span>}
    </div>
  );
}

function StageTrack({ stage, solo = false }: { stage: RoStage; solo?: boolean }) {
  if (stage === "voided") return <div className="stage-track voided" aria-label="RO stage">Voided</div>;
  // One-person shop: there's no tech handing the car to an advisor, so that step is left out.
  const stages = solo ? RO_STAGES.filter((entry) => entry.id !== "ready") : RO_STAGES;
  const currentIndex = stages.findIndex((entry) => entry.id === (solo && stage === "ready" ? "in_shop" : stage));
  return (
    <ol className="stage-track" aria-label="RO stage">
      {stages.map((entry, index) => {
        // Paid is the finish line: once reached it shows as done (✓), not as a step still in progress.
        const done = index < currentIndex || (entry.id === "paid" && index === currentIndex);
        return (
        <li key={entry.id} className={done ? `done${index === currentIndex ? " current" : ""}` : index === currentIndex ? "current" : "todo"} aria-current={index === currentIndex ? "step" : undefined}>
          {done && <span aria-hidden="true">✓ </span>}{entry.label}
        </li>
        );
      })}
    </ol>
  );
}

type TechWorkMode = "open" | "team" | "technician";
type PartsPricingMode = "flat" | "matrix";
/** One row of the parts matrix: a part costing `cost` gets `markup` percent. */
type MatrixPoint = { cost: number; markup: number };

const MATRIX_PRESETS: Array<{ id: string; name: string; blurb: string; points: MatrixPoint[] }> = [
  {
    id: "conservative",
    name: "Conservative",
    blurb: "Lighter markups. Competitive on price.",
    points: [{ cost: 0, markup: 100 }, { cost: 10, markup: 80 }, { cost: 50, markup: 60 }, { cost: 150, markup: 45 }, { cost: 500, markup: 30 }, { cost: 1000, markup: 25 }],
  },
  {
    id: "standard",
    name: "Standard",
    blurb: "A typical independent-shop matrix.",
    points: [{ cost: 0, markup: 200 }, { cost: 10, markup: 150 }, { cost: 50, markup: 100 }, { cost: 150, markup: 70 }, { cost: 500, markup: 45 }, { cost: 1000, markup: 30 }],
  },
  {
    id: "aggressive",
    name: "Aggressive",
    blurb: "Dealer-level markups on small parts.",
    points: [{ cost: 0, markup: 300 }, { cost: 10, markup: 200 }, { cost: 50, markup: 130 }, { cost: 150, markup: 85 }, { cost: 500, markup: 55 }, { cost: 1000, markup: 40 }],
  },
];

/** Clean up matrix rows: valid numbers only, sorted by cost, one row per cost. */
function normalizeMatrix(points: MatrixPoint[] | null | undefined): MatrixPoint[] {
  const clean = (points ?? [])
    .map((point) => ({ cost: Number(point.cost), markup: Number(point.markup) }))
    .filter((point) => Number.isFinite(point.cost) && point.cost >= 0 && Number.isFinite(point.markup))
    .sort((a, b) => a.cost - b.cost);
  return clean.filter((point, index) => index === 0 || point.cost !== clean[index - 1].cost);
}

/**
 * Markup % for a part cost from the matrix.
 * Stepped: the row with the highest cost at or below the part cost.
 * Sliding: a straight line between the two rows around the part cost, so price never drops as cost rises.
 */
function matrixMarkup(cost: number, rawPoints: MatrixPoint[], sliding: boolean): number {
  const points = normalizeMatrix(rawPoints);
  if (!points.length) return 0;
  if (cost <= points[0].cost) return points[0].markup;
  const last = points[points.length - 1];
  if (cost >= last.cost) return last.markup;
  const upperIndex = points.findIndex((point) => point.cost > cost);
  const lower = points[upperIndex - 1];
  const upper = points[upperIndex];
  if (!sliding) return lower.markup;
  const share = (cost - lower.cost) / (upper.cost - lower.cost);
  return lower.markup + (upper.markup - lower.markup) * share;
}

/** The shop's markup % for a part at this cost, from whichever pricing mode is on. */
function shopPartMarkup(cost: number, settings: Settings): number {
  if (settings.parts_pricing_mode === "matrix" && normalizeMatrix(settings.parts_matrix).length) {
    return Math.round(matrixMarkup(cost, settings.parts_matrix, settings.parts_matrix_sliding) * 100) / 100;
  }
  return Number(settings.default_parts_markup || 0);
}

function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

// ---- Pop-up messages -------------------------------------------------------------------------
// Messages used to land in a box at the top of the page, so you had to scroll up to find out a
// save failed. Now every message also pops up where you're looking: green success fades on its
// own, red errors stay until closed.
type ToastKind = "success" | "error" | "info";
type Toast = { id: number; text: string; kind: ToastKind };
/**
 * Set by a screen that's holding edits nobody has saved. Anything a person clicks to leave that
 * screen (top bar, Back, an alert) asks it first; it returns false to stay put.
 */
let unsavedGuard: (() => boolean) | null = null;
function okToLeave(): boolean { return unsavedGuard ? unsavedGuard() : true; }
/** While `dirty`, warn before leaving the screen or closing the tab. */
function useUnsavedGuard(dirty: boolean, what: string) {
  useEffect(() => {
    if (!dirty) return;
    const guard = () => window.confirm(`You have changes to ${what} that aren't saved yet.\n\nOK: leave and lose them.\nCancel: stay here so you can save.`);
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    unsavedGuard = guard;
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      if (unsavedGuard === guard) unsavedGuard = null;
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [dirty, what]);
}

let toastList: Toast[] = [];
let toastSeq = 0;
const toastListeners = new Set<(toasts: Toast[]) => void>();
function emitToasts() { toastListeners.forEach((listener) => listener(toastList)); }
/** Wipe every pop-up — used when someone signs in or out, so the last screen's messages don't follow them. */
function clearToasts() {
  toastList = [];
  emitToasts();
}
function dismissToast(id: number) {
  toastList = toastList.filter((toast) => toast.id !== id);
  emitToasts();
}
const ERRORISH = /(could not|couldn't|can't|cannot|didn't|did not|nothing changed|refused|error|failed|missing|required|needs? |add the|add at least|before |invalid|expired|too many|not allowed|only the|doesn't look|denied|rejected|isn't|wasn't|should be|\benter (the|at least|a|an)\b|write the|choose |pick a)/i;
const SUCCESSISH = /\b(emailed|sent|saved|copied|recorded|approved|updated|added|removed|deleted|archived|restored|confirmed|ready|marked|reopened|notified|done|complete|turned|decoded|changed|connected)\b/i;
function guessToastKind(text: string): ToastKind {
  // Judge by the first sentence: "VIN decoded. Review the fields before saving." is a success with
  // a tip, not an error, even though the tip contains "before".
  const first = text.split(/(?<=[.!?])\s/)[0];
  if (!ERRORISH.test(first) && SUCCESSISH.test(first)) return "success";
  if (ERRORISH.test(text)) return "error";
  return SUCCESSISH.test(text) ? "success" : "info";
}
function notify(text: string, kind: ToastKind = guessToastKind(text)) {
  if (!text.trim()) return;
  const toast = { id: ++toastSeq, text, kind };
  // A success means whatever went wrong before is sorted out, so old errors go away.
  // A new error replaces the last one too, so stale problems don't pile up.
  const keep = kind === "success" || kind === "error" ? toastList.filter((entry) => entry.kind !== "error") : toastList;
  toastList = [...keep.filter((entry) => entry.text !== text).slice(-3), toast];
  emitToasts();
  if (kind !== "error") window.setTimeout(() => dismissToast(toast.id), 5000);
}
function Toaster() {
  const [toasts, setToasts] = useState<Toast[]>(toastList);
  useEffect(() => {
    toastListeners.add(setToasts);
    return () => { toastListeners.delete(setToasts); };
  }, []);
  if (!toasts.length) return null;
  return (
    <div className="toast-region no-print" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast toast-${toast.kind}`} role={toast.kind === "error" ? "alert" : undefined}>
          <span className="toast-icon" aria-hidden="true">{toast.kind === "error" ? "!" : toast.kind === "success" ? "✓" : "i"}</span>
          <span className="toast-text">{toast.text}</span>
          <button type="button" className="toast-close" aria-label="Close message" onClick={() => dismissToast(toast.id)}>×</button>
        </div>
      ))}
    </div>
  );
}
/** Like useState("") for a component's message, but every message also pops up. */
function useToastMessage(kind?: ToastKind): [string, (text: string) => void] {
  const [message, setMessageState] = useState("");
  const setMessage = useCallback((text: string) => {
    setMessageState(text);
    if (text) notify(text, kind);
  }, [kind]);
  return [message, setMessage];
}
/** Scroll to the field that has the problem, put the cursor in it and outline it in red. */
function focusProblem(selector: string) {
  window.setTimeout(() => {
    const field = document.querySelector<HTMLElement>(selector);
    if (!field) return;
    field.scrollIntoView({ behavior: "smooth", block: "center" });
    field.classList.add("field-problem");
    field.focus({ preventScroll: true });
    const clear = () => {
      field.classList.remove("field-problem");
      field.removeEventListener("input", clear);
      // They're fixing it: the error it pointed at has done its job.
      toastList = toastList.filter((toast) => toast.kind !== "error");
      emitToasts();
    };
    field.addEventListener("input", clear);
    // The red outline fades after a few seconds; the error message stays until they type in the field.
    window.setTimeout(() => { field.classList.remove("field-problem"); }, 6000);
  }, 50);
}

/** "money" always shows two decimals (12.50); "plain" shows only what's needed (1, 2.5, 12.75). */
function formatNumberBox(value: number | null | undefined, format: "money" | "plain", maxDecimals: number): string {
  if (value == null || !Number.isFinite(Number(value))) return "";
  const number = Number(value);
  if (format === "money") return number.toFixed(2);
  return String(Number(number.toFixed(maxDecimals)));
}

/**
 * A plain box for typing a number: no up/down arrows, the mouse wheel never changes it, a number pad
 * on phones, and it doesn't reformat while you type. It tidies up when you click out of it.
 */
function NumberInput({
  value,
  onChange,
  format = "plain",
  maxDecimals = 2,
  allowNegative = false,
  emptyValue = 0,
  disabled,
  placeholder,
  style,
  className,
  ariaLabel,
}: {
  value: number | null | undefined;
  onChange: (value: number) => void;
  format?: "money" | "plain";
  maxDecimals?: number;
  allowNegative?: boolean;
  /** What an empty box means once you click out (usually 0). */
  emptyValue?: number;
  disabled?: boolean;
  placeholder?: string;
  style?: CSSProperties;
  className?: string;
  ariaLabel?: string;
}) {
  const [focused, setFocused] = useState(false);
  const [text, setText] = useState(() => formatNumberBox(value, format, maxDecimals));
  // When not being typed in, the box follows the value (e.g. price recalculated from cost).
  useEffect(() => {
    if (!focused) setText(formatNumberBox(value, format, maxDecimals));
  }, [value, focused, format, maxDecimals]);
  const pattern = allowNegative ? /^-?\d*\.?\d*$/ : /^\d*\.?\d*$/;
  return (
    <input
      type="text"
      inputMode="decimal"
      autoComplete="off"
      className={className}
      style={style}
      aria-label={ariaLabel}
      placeholder={placeholder}
      disabled={disabled}
      value={text}
      onFocus={(event) => {
        setFocused(true);
        event.target.select();
      }}
      onChange={(event) => {
        const next = event.target.value.replace(/[$,\s%]/g, "");
        if (!pattern.test(next)) return;
        setText(next);
        const parsed = Number(next);
        if (next !== "" && next !== "-" && next !== "." && next !== "-." && Number.isFinite(parsed)) onChange(parsed);
      }}
      onBlur={() => {
        setFocused(false);
        const parsed = Number(text);
        const final = text === "" || text === "-" || text === "." || !Number.isFinite(parsed) ? emptyValue : parsed;
        if (final !== Number(value)) onChange(final);
        setText(formatNumberBox(final, format, maxDecimals));
      }}
    />
  );
}

// Dealer-style line kinds. "customer" = customer concern (needs diagnosis).
type LineKind = "request" | "customer" | "inspection";
const LINE_KIND_LABEL: Record<LineKind, string> = {
  request: "Customer request",
  customer: "Customer concern",
  inspection: "Technician recommendation",
};
/** Requests (oil change, tire rotation…) have nothing to diagnose, so no Cause. */
function lineHasCause(kind: LineKind): boolean {
  return kind !== "request";
}

type LinePriority = "safety" | "soon" | "later";
/** Shop-side names; the customer sees CUSTOMER_PRIORITY_LABEL. */
const PRIORITY_LABEL: Record<LinePriority, string> = { safety: "Safety", soon: "Soon", later: "Can wait" };
const CUSTOMER_PRIORITY_LABEL: Record<LinePriority, string> = { safety: "Safety — fix now", soon: "Needs attention soon", later: "Can wait" };
function normalizePriority(value: unknown): LinePriority | null {
  return value === "safety" || value === "soon" || value === "later" ? value : null;
}

type ConcernLine = {
  id: string;
  sort_order: number;
  kind: LineKind;
  /** How urgent the repair is; null = not set. Shown to the customer on the estimate. */
  priority?: LinePriority | null;
  concern: string | null;
  cause: string | null;
  correction: string | null;
};

// Fields every line of a service job carries (a job is all line items sharing service_group_id).
type JobFields = Pick<LineItem,
  "service_group_id" | "service_group_title" | "technician_story" | "work_performed" | "internal_notes"
  | "service_concern" | "concern_line_id" | "job_status" | "job_note" | "job_progress">;

const NO_JOB: JobFields = {
  service_group_id: null, service_group_title: null, technician_story: null, work_performed: null,
  internal_notes: null, service_concern: null, concern_line_id: null, job_status: null, job_note: null,
};

function jobFieldsOf(item: LineItem | null | undefined): JobFields {
  if (!item) return NO_JOB;
  return {
    service_group_id: item.service_group_id, service_group_title: item.service_group_title,
    technician_story: item.technician_story, work_performed: item.work_performed, internal_notes: item.internal_notes,
    service_concern: item.service_concern, concern_line_id: item.concern_line_id ?? null,
    job_status: item.job_status ?? null, job_note: item.job_note ?? null,
    job_progress: item.job_progress ?? "not_started",
  };
}

/** Pending advisor review = a technician's request that hasn't been priced/approved yet: never billed or sent. */
function isPendingReview(item: { job_status?: JobStatus | null }): boolean {
  return item.job_status === "pending_review";
}

function lineLetter(index: number): string {
  let n = index;
  let letters = "";
  do { letters = String.fromCharCode(65 + (n % 26)) + letters; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return letters;
}

type EstimatePhoto = {
  id: string;
  repair_order_id: string;
  service_group_id: string;
  storage_path: string;
  caption: string | null;
  sort_order: number;
  created_at: string;
  signed_url?: string;
};

type EstimateVideo = {
  id: string;
  repair_order_id: string;
  service_group_id: string;
  storage_key: string;
  content_type: string | null;
  caption: string | null;
  sort_order: number;
  created_at: string;
  signed_url?: string;
};

type InvoiceOverrides = Record<string, { note: string; recorded_at: string; recorded_by: string }>;

type RepairOrder = {
  invoice_overrides?: InvoiceOverrides;
  /** Set when the tech marks all approved work done; cleared if more work is approved. */
  work_complete_at?: string | null;
  /** Staff member who wrote the RO; null means the owner. */
  service_advisor_id?: string | null;
  /** Goes up on any change to the RO or its lines; used to catch two people overwriting each other. */
  edit_version?: number;
  id: string;
  ro_number: number;
  customer_id: string;
  vehicle_id: string;
  document_type: DocumentType;
  status: "open" | "completed" | "voided";
  mileage_in: number | null;
  mileage_out: number | null;
  customer_concern: string | null;
  notes: string | null;
  paid: boolean;
  paid_at: string | null;
  tax_rate: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  completed_at: string | null;
  estimate_status?: "not_sent" | "sent" | "approved" | "partially_approved" | "declined";
  estimate_sent_at?: string | null;
  estimate_responded_at?: string | null;
  customers?: Customer | null;
  vehicles?: Vehicle | null;
  line_items?: LineItem[];
  concern_lines?: ConcernLine[];
  team_id?: string | null;
  repair_order_technicians?: Array<{ staff_id: string; staff?: { name: string } | null }>;
  teams?: { name: string } | null;
  /** Just enough to spot a Zelle payment the shop still has to confirm. Advisors/owners only (RLS). */
  payments?: Array<{ processor: string; status: string; amount?: number | string; payment_method_type?: string | null; created_at?: string }>;
  latest_estimate_authorization?: EstimateAuthorization | null;
};

type DocumentView = {
  kind: "estimate" | "invoice";
  sent_at: string | null;
  first_viewed_at: string | null;
  last_viewed_at: string | null;
  view_count: number;
};

/** "2:31 PM" today, "Tue 2:31 PM" this week, "Nov 3, 2:31 PM" otherwise. */
function shortWhen(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (date.toDateString() === now.toDateString()) return `today ${time}`;
  if (now.getTime() - date.getTime() < 6 * 86400000) return `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

type EstimateAuthorization = {
  id: string;
  repair_order_id: string;
  status: "sent" | "approved" | "partially_approved" | "declined" | "superseded";
  line_decisions: Record<string, "approved" | "declined"> | null;
  approved_total: number | null;
  customer_name?: string | null;
  signature_data?: string | null;
  consent_accepted?: boolean | null;
  responded_at: string | null;
  sent_at: string;
  estimate_snapshot: {
    items?: Array<{
      description?: string;
      quantity?: number;
      unit_price?: number;
      taxable?: boolean;
      service_group_id?: string | null;
      service_group_title?: string | null;
      technician_story?: string | null;
      job_note?: string | null;
      concern_line_id?: string | null;
    }>;
  };
};

type AuthorizationDecisionSummary = {
  approved: string[];
  declined: string[];
};

type DeclinedEstimateGroup = {
  id: string;
  title: string;
  recommendation: string;
  items: Array<{
    description: string;
    quantity: number;
    unit_price: number;
  }>;
};

type CustomerForm = {
  name: string;
  address_line_1: string;
  address_line_2: string;
  city: string;
  state: string;
  zip_code: string;
  phone: string;
  email: string;
  notes: string;
};

type VehicleForm = {
  year: string;
  make: string;
  model: string;
  trim: string;
  engine: string;
  vin: string;
  license_plate: string;
  plate_state: string;
  color: string;
  notes: string;
  vin_data: Record<string, unknown> | null;
};

// {shop} in the document footer prints the shop's name from Settings.
const DEFAULT_INVOICE_FOOTER =
  "Thank you for choosing {shop}. Payment is due upon completion of services. Please retain this document for your records.";

function shopName(settings: Pick<Settings, "business_name">): string {
  return settings.business_name?.trim() || "our shop";
}

function fillShopName(text: string | null | undefined, settings: Pick<Settings, "business_name">): string {
  return (text ?? "").replace(/\{shop\}/gi, shopName(settings));
}

const defaultSettings: Settings = {
  // New shops start blank and are prompted to enter their own name (see the setup notice).
  business_name: "",
  business_address: "",
  business_phone: "",
  business_email: "",
  business_hours: null,
  default_labor_rate: 100,
  default_parts_markup: 15,
  sales_tax_rate: 0,
  invoice_footer: DEFAULT_INVOICE_FOOTER,
  primary_color: "#2459a9",
  accent_color: "#b5222d",
  secondary_color: "#10264d",
  document_template: "standard",
  logo_path: null,
  team_features_enabled: false,
  techs_can_price: true,
  advisors_can_change_labor_rate: false,
  require_mileage: false,
  parts_pricing_mode: "flat",
  parts_matrix: MATRIX_PRESETS[1].points,
  parts_matrix_sliding: true,
  tech_work_mode: "open",
  stripe_account_id: null,
  stripe_account_type: null,
  stripe_onboarding_complete: false,
  stripe_charges_enabled: false,
  stripe_payouts_enabled: false,
  zelle_recipient: null,
  subscription_status: "trialing",
  plan_price_cents: null,
  trial_ro_limit: 5,
  trial_ro_created_count: 0,
  subscription_current_period_end: null,
  subscription_past_due_since: null,
  is_platform_admin: false,
};

function logoPublicUrl(logoPath: string | null | undefined) {
  if (!logoPath) return null;
  const { data } = supabase.storage.from("shop-branding").getPublicUrl(logoPath);
  return data.publicUrl;
}

const blankCustomer: CustomerForm = {
  name: "",
  address_line_1: "",
  address_line_2: "",
  city: "",
  state: "TX",
  zip_code: "",
  phone: "",
  email: "",
  notes: "",
};

const blankVehicle: VehicleForm = {
  year: "",
  make: "",
  model: "",
  trim: "",
  engine: "",
  vin: "",
  license_plate: "",
  plate_state: "TX",
  color: "",
  notes: "",
  vin_data: null,
};

/** A payment the shop has actually received (online ones land here on their own; counter ones are recorded by hand). */
type ReceivedPayment = {
  id: string; processor: string; payment_method_type: string | null; amount: number | string;
  status: string; confirmation_note: string | null; created_at: string;
};
const COUNTER_METHODS = [
  { value: "cash", label: "Cash" },
  { value: "check", label: "Check" },
  { value: "card", label: "Card" },
  { value: "other", label: "Other" },
] as const;
type CounterMethod = (typeof COUNTER_METHODS)[number]["value"];
function paymentMethodLabel(payment: { processor: string; payment_method_type?: string | null }): string {
  if (payment.processor === "manual") {
    return COUNTER_METHODS.find((method) => method.value === payment.payment_method_type)?.label ?? "Payment";
  }
  if (payment.processor === "zelle") return "Zelle";
  if (payment.payment_method_type === "us_bank_account") return "Bank transfer (online)";
  return "Card (online)";
}
const toCents = (value: number | string | null | undefined) => Math.round(Number(value || 0) * 100);
/** What has been received on an RO, in dollars. Only payments that went through count. */
function receivedTotal(payments: Array<{ status: string; amount?: number | string }> | null | undefined): number {
  return (payments ?? []).reduce((sum, payment) => sum + (payment.status === "succeeded" ? toCents(payment.amount) : 0), 0) / 100;
}
/** Invoice total minus what's been received, never below zero. */
function balanceDue(total: number, received: number): number {
  return Math.max(0, toCents(total) - toCents(received)) / 100;
}

function money(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  }).format(Number.isFinite(value) ? value : 0);
}

function padRo(value: number | string | null | undefined): string {
  return String(value ?? "").padStart(4, "0");
}

function extractVin(value: string): string | null {
  return value.toUpperCase().match(/[A-HJ-NPR-Z0-9]{17}/)?.[0] ?? null;
}

function statusLabel(status: RepairOrder["status"]): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

function hasAuthorizationResponse(
  authorization: EstimateAuthorization | null | undefined
): authorization is EstimateAuthorization {
  return Boolean(
    authorization
      && ["approved", "partially_approved", "declined"].includes(authorization.status)
      && Object.keys(authorization.line_decisions ?? {}).length > 0
  );
}

// What gets billed. Mirrored in the payment/invoice Netlify functions — keep them in sync.
//  - Pending advisor review (a technician's unpriced request): never billed.
//  - Authorized at write-up: always billed, no estimate approval needed.
//  - Needs customer approval: billed only if approved (or separately authorized) once the
//    customer has responded; before any response, everything else is billed as before.
function authorizedLineItems<T extends { service_group_id: string | null; job_status?: JobStatus | null }>(
  items: T[],
  authorization: EstimateAuthorization | null | undefined,
  overrides: InvoiceOverrides = {}
): T[] {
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

function calculateLineItemTotals(
  items: Array<Pick<LineItem, "quantity" | "unit_price" | "taxable">>,
  taxRate: number
) {
  const subtotal = items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
  const taxableSubtotal = items.reduce(
    (sum, item) => sum + (item.taxable ? item.quantity * item.unit_price : 0),
    0
  );
  const tax = Math.max(0, taxableSubtotal) * (taxRate / 100);
  return { subtotal, taxableSubtotal, tax, total: subtotal + tax };
}

function repairOrderTotal(ro: RepairOrder): number {
  const items = authorizedLineItems(ro.line_items ?? [], ro.latest_estimate_authorization, ro.invoice_overrides);
  return calculateLineItemTotals(items, Number(ro.tax_rate)).total;
}

/**
 * Jobs the shop approved after the customer's online answer: the job itself was set to Approved
 * (e.g. the customer declined, then called back and said yes) or authorization was recorded
 * separately on the invoice. These count as approved everywhere, not as declined.
 */
function laterApprovedJobs(items: Array<Pick<LineItem, "service_group_id" | "job_status">> | null | undefined, overrides?: Record<string, unknown> | null): Set<string> {
  const ids = new Set<string>();
  for (const item of items ?? []) {
    if (item.service_group_id && item.job_status === "authorized") ids.add(item.service_group_id);
  }
  for (const id of Object.keys(overrides ?? {})) if (overrides?.[id]) ids.add(id);
  return ids;
}

function authorizationDecisionSummary(
  authorization: EstimateAuthorization | null | undefined,
  laterApproved: Set<string> = new Set()
): AuthorizationDecisionSummary {
  const decisions = authorization?.line_decisions ?? {};
  const jobTitles = new Map<string, string>();

  for (const item of authorization?.estimate_snapshot?.items ?? []) {
    if (item.service_group_id && !jobTitles.has(item.service_group_id)) {
      jobTitles.set(item.service_group_id, item.service_group_title || "Service job");
    }
  }

  return {
    approved: [...jobTitles]
      .filter(([id]) => decisions[id] === "approved" || (decisions[id] === "declined" && laterApproved.has(id)))
      .map(([id, title]) => (decisions[id] === "declined" ? `${title} (approved later)` : title)),
    declined: [...jobTitles]
      .filter(([id]) => decisions[id] === "declined" && !laterApproved.has(id))
      .map(([, title]) => title),
  };
}

function compactDecisionTitles(titles: string[]): string {
  if (titles.length <= 2) return titles.join(", ");
  return `${titles.slice(0, 2).join(", ")} +${titles.length - 2} more`;
}

function declinedEstimateGroups(
  authorization: EstimateAuthorization | null | undefined
): DeclinedEstimateGroup[] {
  const decisions = authorization?.line_decisions ?? {};
  const groups = new Map<string, DeclinedEstimateGroup>();

  for (const item of authorization?.estimate_snapshot?.items ?? []) {
    const groupId = item.service_group_id;
    if (!groupId || decisions[groupId] !== "declined") continue;

    let group = groups.get(groupId);
    if (!group) {
      group = {
        id: groupId,
        title: item.service_group_title || "Recommended service",
        recommendation: item.job_note || (item.concern_line_id ? "" : item.technician_story || ""),
        items: [],
      };
      groups.set(groupId, group);
    }

    group.items.push({
      description: item.description || "Service item",
      quantity: Number(item.quantity || 0),
      unit_price: Number(item.unit_price || 0),
    });
  }

  return [...groups.values()];
}

function valueOrNull(value: string): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Odometer as typed: "45,120" or "45120 mi" → 45120. Blank → null; anything else → NaN (invalid). */
function parseMiles(value: string): number | null {
  const cleaned = value.replace(/[,\s]/g, "").replace(/mi(les)?$/i, "");
  if (!cleaned) return null;
  return /^\d+$/.test(cleaned) ? Number(cleaned) : Number.NaN;
}

function numberOrNull(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function emptyLine(type: ItemType, settings: Settings, index: number, job: JobFields = NO_JOB): LineItem {
  const base = { id: crypto.randomUUID(), item_type: type, sort_order: index, ...job };
  if (type === "labor") {
    return { ...base, description: "", quantity: 1, unit_cost: null, markup_percent: null, unit_price: settings.default_labor_rate, taxable: false };
  }
  if (type === "part") {
    return { ...base, description: "", quantity: 1, unit_cost: 0, markup_percent: shopPartMarkup(0, settings), unit_price: 0, price_manual: false, taxable: true };
  }
  return {
    ...base,
    description: type === "fee" ? "Shop supplies" : "Discount",
    quantity: 1, unit_cost: null, markup_percent: null, unit_price: 0, taxable: type === "fee",
  };
}

/** Which lines were folded on the RO last open in the editor, so a save doesn't spring them all back. */
let lineFoldMemory: { roId: string; collapsed: string[] } | null = null;

/**
 * A filled-in example RO for a shop's first look around: one request, one concern, one tech
 * recommendation, priced with the shop's own labor rate and parts pricing. Never saved.
 */
function sampleRoDraft(settings: Settings): { customerForm: CustomerForm; vehicleForm: VehicleForm; mileageIn: string; concernLines: ConcernLine[]; items: LineItem[] } {
  const lines: Array<{ kind: LineKind; priority: LinePriority | null; concern: string; cause: string; job: string; status: JobStatus; hours: number; parts: Array<[string, number, number]> }> = [
    { kind: "request", priority: null, concern: "Customer requests oil and filter change.", cause: "", job: "Synthetic oil and filter change", status: "authorized", hours: 0.5, parts: [["5W-20 full synthetic oil (qt)", 5, 6], ["Oil filter", 1, 8]] },
    { kind: "customer", priority: "safety", concern: "Customer states grinding noise from the front when braking.", cause: "Front pads measured 2 mm and both front rotors are scored.", job: "Front brake pads and rotors", status: "needs_approval", hours: 1.8, parts: [["Front brake pad set", 1, 48], ["Front brake rotor", 2, 62]] },
    { kind: "inspection", priority: "later", concern: "Replace cabin air filter", cause: "Filter is packed with leaves and debris.", job: "Replace cabin air filter", status: "needs_approval", hours: 0.3, parts: [["Cabin air filter", 1, 14]] },
  ];
  const concernLines: ConcernLine[] = [];
  const items: LineItem[] = [];
  lines.forEach((line, order) => {
    const lineId = crypto.randomUUID();
    concernLines.push({ id: lineId, sort_order: order, kind: line.kind, priority: line.priority, concern: line.concern, cause: line.cause, correction: "" });
    const job: JobFields = { ...NO_JOB, service_group_id: crypto.randomUUID(), service_group_title: line.job, concern_line_id: lineId, job_status: line.status };
    items.push({ ...emptyLine("labor", settings, items.length, job), description: line.job, quantity: line.hours });
    line.parts.forEach(([description, quantity, cost]) => {
      const markup = shopPartMarkup(cost, settings);
      items.push({ ...emptyLine("part", settings, items.length, job), description, quantity, unit_cost: cost, markup_percent: markup, unit_price: roundCents(cost * (1 + Number(markup || 0) / 100)) });
    });
  });
  return {
    customerForm: { ...blankCustomer, name: "Sample Customer", phone: "214-555-0100" },
    vehicleForm: { ...blankVehicle, year: "2015", make: "Toyota", model: "Camry", trim: "LE", engine: "2.5L 4 cyl" },
    mileageIn: "88450",
    concernLines,
    items,
  };
}

export default function HomePage() {
  const [session, setSession] = useState<Session | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [platformAdminChecked, setPlatformAdminChecked] = useState(false);
  const [isPlatformAdminAccount, setIsPlatformAdminAccount] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setAuthLoading(false);
    });

    let lastAuthUserId: string | null | undefined;
    const { data: listener } = supabase.auth.onAuthStateChange((event, nextSession) => {
      // A typo'd password earlier ("Invalid login credentials") shouldn't still be showing once you're in.
      // Only on a real sign-in/out (the session's user changes), not the SIGNED_IN that repeats on tab focus.
      if ((event === "SIGNED_IN" || event === "SIGNED_OUT") && lastAuthUserId !== (nextSession?.user.id ?? null)) clearToasts();
      lastAuthUserId = nextSession?.user.id ?? null;
      setSession(nextSession);
      setAuthLoading(false);
    });

    return () => listener.subscription.unsubscribe();
  }, []);

  // A god-mode / platform-operator login is never tied to a shop. Check that FIRST, before any
  // shop data ever loads, so this kind of account can never end up auto-creating a blank shop
  // for itself (see RepairOrderApp's loadData) and never sees shop screens at all.
  useEffect(() => {
    if (!session) {
      setPlatformAdminChecked(false);
      setIsPlatformAdminAccount(false);
      return;
    }
    let cancelled = false;
    supabase
      .from("platform_admins")
      .select("id")
      .eq("id", session.user.id)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled) return;
        setIsPlatformAdminAccount(Boolean(data));
        setPlatformAdminChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [session]);

  if (authLoading || (session && !platformAdminChecked)) {
    return <div className="center-screen">Loading ROrunner…</div>;
  }

  if (!session) {
    return <AuthScreen />;
  }

  if (isPlatformAdminAccount) {
    return <><UpdateBanner /><PlatformAdminOnlyApp /></>;
  }

  return <><UpdateBanner /><RepairOrderApp user={session.user} /></>;
}

// Shows "a new version is available" when a newer deploy is live than the one this tab loaded.
// Checks every 5 minutes and whenever the tab regains focus. It never reloads on its own, so
// nobody loses an RO they're in the middle of writing.
const CURRENT_BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID ?? "";

function UpdateBanner() {
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    if (!CURRENT_BUILD_ID || CURRENT_BUILD_ID.startsWith("local-")) return;
    let stopped = false;

    async function check() {
      if (stopped || document.visibilityState !== "visible") return;
      try {
        const response = await fetch(`/version.json?t=${Date.now()}`, { cache: "no-store" });
        if (!response.ok) return;
        const body = await response.json() as { buildId?: string };
        if (body.buildId && body.buildId !== "unknown" && body.buildId !== CURRENT_BUILD_ID) setUpdateReady(true);
      } catch {
        // Offline or mid-deploy: try again next time.
      }
    }

    const timer = window.setInterval(() => void check(), 5 * 60 * 1000);
    const onVisible = () => void check();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    void check();
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, []);

  if (!updateReady) return null;
  return (
    <div className="update-banner no-print" role="status">
      <span>A new version of the app is available. Save any work in progress, then refresh to update.</span>
      <button type="button" className="button small primary" onClick={() => window.location.reload()}>Refresh now</button>
    </div>
  );
}

// The entire screen for a god-mode / platform-operator login: no shop chrome, no repair orders, no
// customers — just the cross-tenant admin panel and a way to sign out.
function PlatformAdminOnlyApp() {
  return (
    <div className="app-shell">
      <header className="topbar no-print">
        <img className="platform-logo" src="/rorunner-logo-white.png" alt="ROrunner" />
        <span className="topbar-logo-text">Platform Admin</span>
        <nav />
        <button className="button secondary" onClick={() => void signOutEverywhere()}>
          Sign out
        </button>
      </header>
      <Toaster />
      <main className="main-area">
        <PlatformAdminPanel />
      </main>
    </div>
  );
}

function AuthScreen() {
  const [mode, setMode] = useState<"login" | "signup" | "forgot">("login");
  const [identifier, setIdentifier] = useState(""); // shop owner's email (signup), or username/email (login, forgot)
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useToastMessage();
  const [busy, setBusy] = useState(false);

  // Lightweight, privacy-light visit counter for the god-mode traffic view: a random id generated
  // and stored in this browser's localStorage (never a name/email/account) so repeat visits from the
  // same browser can be told apart from new ones. Skipped entirely for a browser already tagged as
  // belonging to a paying shop (see RepairOrderApp), so those don't inflate "traffic."
  useEffect(() => {
    try {
      if (localStorage.getItem("arc_known_paying_shop") === "1") return;
      let visitorId = localStorage.getItem("arc_visitor_id");
      if (!visitorId) {
        visitorId = crypto.randomUUID();
        localStorage.setItem("arc_visitor_id", visitorId);
      }
      fetch("/.netlify/functions/track-visit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visitorId }),
      }).catch(() => {});
    } catch {
      // localStorage can be unavailable (private browsing, etc.) — just skip tracking silently.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Owners and staff can sign in with a username instead of their email. A username never gets
  // turned into an email in the browser: the server checks the password and hands back a session.
  async function usernameRequest(payload: Record<string, string>) {
    const response = await fetch("/.netlify/functions/username-sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { ok: response.ok, body: await response.json().catch(() => ({})) as { access_token?: string; refresh_token?: string; error?: string; message?: string } };
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    const typed = identifier.trim();
    const isEmail = typed.includes("@");

    if (mode === "forgot") {
      // Same message either way — don't reveal whether a username/email has an account.
      const genericMessage = "If that account exists, a password reset link is on its way. Check your inbox.";
      const redirectTo = `${window.location.origin}/reset-password`;
      try {
        if (isEmail) {
          const { error } = await supabase.auth.resetPasswordForEmail(typed, { redirectTo });
          setMessage(error && !/not found|invalid/i.test(error.message) ? error.message : genericMessage);
        } else {
          await usernameRequest({ action: "reset", username: typed, redirectTo });
          setMessage(genericMessage);
        }
      } catch {
        setMessage(genericMessage);
      }
      setBusy(false);
      return;
    }

    if (mode === "signup") {
      if (password !== confirmPassword) {
        setMessage("The two passwords don't match. Type them again.");
        setBusy(false);
        return;
      }
      const result = await supabase.auth.signUp({ email: identifier.trim(), password });
      if (result.error) {
        setMessage(result.error.message);
      } else if (!result.data.session) {
        // Supabase answers the same way for a brand-new email and one that's already registered
        // (so nobody can probe which emails have accounts), so the message has to cover both.
        setMessage("Check your email for a link to confirm your account, then sign in. Already have an account with this email? Sign in instead, or use Forgot password.");
      }
      setBusy(false);
      return;
    }

    // login
    if (isEmail) {
      const result = await supabase.auth.signInWithPassword({ email: typed, password });
      if (result.error) setMessage(result.error.message);
      setBusy(false);
      return;
    }
    try {
      const { ok, body } = await usernameRequest({ action: "sign-in", username: typed, password });
      if (!ok || !body.access_token || !body.refresh_token) {
        setMessage(body.error || "Invalid login credentials.");
      } else {
        const { error } = await supabase.auth.setSession({ access_token: body.access_token, refresh_token: body.refresh_token });
        if (error) setMessage(error.message);
      }
    } catch {
      setMessage("Couldn't reach the server. Check your connection and try again.");
    }
    setBusy(false);
  }

  return (
    <main className="auth-shell">
      <section className="auth-card">
        {/* The product's own logo; each shop's logo shows inside the app and on their documents. */}
        <img className="login-logo logo-on-dark" src="/rorunner-logo-white.png" alt="ROrunner" />
        <img className="login-logo logo-on-light" src="/rorunner-logo.png" alt="ROrunner" />
        <p className="muted">Repair orders, estimates and invoices for independent shops.</p>
        <form onSubmit={submit} className="stack">
          <label>
            {mode === "signup" ? "Email" : "Username or email"}
            <input
              type={mode === "signup" ? "email" : "text"}
              value={identifier}
              onChange={(event) => setIdentifier(event.target.value)}
              required
              autoComplete={mode === "signup" ? "email" : "username"}
            />
          </label>
          {mode !== "forgot" && (
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                minLength={6}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
              />
            </label>
          )}
          {mode === "signup" && (
            <label>
              Confirm password
              <input
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
                minLength={6}
                autoComplete="new-password"
              />
              {confirmPassword && confirmPassword !== password && (
                <span className="password-mismatch">Doesn't match yet</span>
              )}
            </label>
          )}
          {mode === "signup" && (
            <p className="muted" style={{ fontSize: 13, marginTop: -4 }}>
              Try it free — no card required. New shops can create up to 5 repair orders at no cost;
              subscribing afterward unlocks unlimited repair orders and payment processing.
            </p>
          )}
          {message && <div className="notice">{message}</div>}
          <button className="button primary" disabled={busy} type="submit">
            {busy
              ? "Working…"
              : mode === "login"
                ? "Sign in"
                : mode === "signup"
                  ? "Create account"
                  : "Send reset link"}
          </button>
        </form>
        {mode === "login" && (
          <button
            className="button link-button"
            type="button"
            onClick={() => {
              setMode("forgot");
              setMessage("");
            }}
            style={{ marginTop: 4 }}
          >
            Forgot password?
          </button>
        )}
        <button
          className="button link-button"
          type="button"
          onClick={() => {
            setMode(mode === "login" ? "signup" : "login");
            setMessage("");
          }}
        >
          {mode === "login" ? "Create account" : "Back to sign in"}
        </button>
        {mode === "signup" && (
          <p className="muted" style={{ fontSize: 12, marginTop: 10, textAlign: "center" }}>
            By creating an account, you agree to our{" "}
            <a href="/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a> and{" "}
            <a href="/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>.
          </p>
        )}
      </section>
      <footer style={{ textAlign: "center", marginTop: 18, fontSize: 12 }}>
        <a href="/help" target="_blank" rel="noopener noreferrer" style={{ color: "#8493a6" }}>Help</a>
        {" · "}
        <a href="/terms" target="_blank" rel="noopener noreferrer" style={{ color: "#8493a6" }}>Terms</a>
        {" · "}
        <a href="/privacy" target="_blank" rel="noopener noreferrer" style={{ color: "#8493a6" }}>Privacy</a>
      </footer>
    </main>
  );
}

/** Owner changes the email they sign in with. Supabase emails a confirmation link to the new
 *  address (and, with secure email change on, the old one); nothing changes until it's clicked. */
function ChangeEmailModal({ currentEmail, onClose }: { currentEmail: string; onClose: () => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useToastMessage();
  const [sentTo, setSentTo] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage("");
    const next = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next)) { setMessage("Enter a valid email address."); return; }
    if (next === currentEmail.toLowerCase()) { setMessage("That's already your sign-in email."); return; }
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ email: next }, { emailRedirectTo: window.location.origin });
    setBusy(false);
    if (error) { setMessage(error.message); return; }
    setSentTo(next);
  }

  return (
    <div className="vin-scanner-backdrop" role="dialog" aria-modal="true" aria-label="Change sign-in email">
      <div className="vin-scanner-modal" style={{ maxWidth: 440 }}>
        <h2 style={{ marginTop: 0 }}>Change sign-in email</h2>
        {sentTo ? (
          <>
            <p>We sent a confirmation link to <strong>{sentTo}</strong>. Your sign-in email changes once you click it.</p>
            <p className="muted">You may also get a link at {currentEmail || "your current email"}. If so, click both.</p>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="button" className="button primary" onClick={onClose}>Done</button>
            </div>
          </>
        ) : (
          <form onSubmit={submit} className="stack">
            <p className="muted" style={{ marginTop: -6 }}>
              Currently <strong>{currentEmail}</strong>. This is only the email you sign in with. Your shop&apos;s business email (on estimates and invoices) is in Settings → Shop.
            </p>
            <label>
              New email
              <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
            </label>
            {message && <div className="notice">{message}</div>}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" className="button secondary" onClick={onClose} disabled={busy}>Cancel</button>
              <button type="submit" className="button primary" disabled={busy}>{busy ? "Sending…" : "Send confirmation"}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

function ChangePasswordModal({
  onClose,
  forced,
  onSuccess,
}: {
  onClose: () => void;
  forced?: boolean;
  onSuccess?: () => Promise<void> | void;
}) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useToastMessage();
  const [done, setDone] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setMessage("");
    if (password.length < 6) {
      setMessage("Password must be at least 6 characters.");
      return;
    }
    if (password !== confirm) {
      setMessage("Passwords don't match.");
      return;
    }
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password });
    if (error) {
      setBusy(false);
      setMessage(error.message);
      return;
    }
    if (onSuccess) await onSuccess();
    setBusy(false);
    setDone(true);
  }

  return (
    <div className="vin-scanner-backdrop" role="dialog" aria-modal="true" aria-label="Change password">
      <div className="vin-scanner-modal" style={{ maxWidth: 420 }}>
        <h2 style={{ marginTop: 0 }}>{forced ? "Set your password" : "Change password"}</h2>
        {forced && !done && (
          <p className="muted" style={{ marginTop: -6 }}>
            You&apos;re signing in with a temporary password. Set your own before continuing.
          </p>
        )}
        {done ? (
          <>
            <p>Your password has been updated.</p>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="button" className="button primary" onClick={onClose}>Done</button>
            </div>
          </>
        ) : (
          <form onSubmit={submit} className="stack">
            <label>
              New password
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                minLength={6}
                required
                autoComplete="new-password"
              />
            </label>
            <label>
              Confirm new password
              <input
                type="password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                minLength={6}
                required
                autoComplete="new-password"
              />
            </label>
            {message && <div className="notice">{message}</div>}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              {!forced && <button type="button" className="button secondary" onClick={onClose} disabled={busy}>Cancel</button>}
              <button type="submit" className="button primary" disabled={busy}>{busy ? "Saving…" : "Save password"}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/** Sign out, and if the server refuses (expired or already-ended session) still clear this
 *  browser's saved login. supabase-js keeps the local session when the sign-out request errors. */
async function signOutEverywhere() {
  const { error } = await supabase.auth.signOut();
  if (!error) return;
  // The server no longer knows this session (e.g. "session_not_found"), so the normal sign-out
  // refuses and leaves the saved login behind. Drop it from this browser and start fresh.
  try {
    Object.keys(window.localStorage).filter((key) => key.startsWith("sb-") && key.includes("auth-token")).forEach((key) => window.localStorage.removeItem(key));
  } catch {
    // Storage blocked; the reload below still lands on the sign-in screen once the token fails.
  }
  window.location.reload();
}

// Mirrors the DB's owner_can_write() RLS check (see migration
// 20261001_past_due_grace_period.sql), purely for UX (friendly messaging/disabled buttons) — the
// real enforcement lives in Postgres and doesn't depend on this being correct. Shared by
// RepairOrderApp and the repair-order editor so the 7-day past_due grace period only has one place
// to get right on the client.
function shopCanWrite(settings: Settings): boolean {
  if (settings.subscription_status === "active" || settings.subscription_status === "exempt") return true;
  if (settings.subscription_status === "trialing") return settings.trial_ro_created_count < settings.trial_ro_limit;
  if (settings.subscription_status === "past_due") {
    return Boolean(
      settings.subscription_past_due_since
        && Date.now() - new Date(settings.subscription_past_due_since).getTime() < 7 * 24 * 60 * 60 * 1000
    );
  }
  return false;
}

// Days left in the past_due grace period (null when not applicable). Rounds up so "a few hours
// left" still reads as "1 day left" rather than "0 days left".
function pastDueDaysLeft(settings: Settings): number | null {
  if (settings.subscription_status !== "past_due" || !settings.subscription_past_due_since) return null;
  const elapsedMs = Date.now() - new Date(settings.subscription_past_due_since).getTime();
  const remainingMs = 7 * 24 * 60 * 60 * 1000 - elapsedMs;
  return Math.max(0, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
}

type CurrentStaff = {
  id: string;
  name?: string | null;
  username?: string | null;
  email?: string | null;
  owner_id: string;
  role: StaffRole;
  team_id: string | null;
  can_view_all_work: boolean;
  is_admin: boolean;
  must_change_password: boolean;
  is_team_lead?: boolean;
};

function RepairOrderApp({ user }: { user: User }) {
  const [view, setView] = useState<View>("dashboard");
  const [currentStaff, setCurrentStaff] = useState<CurrentStaff | null>(null);
  const [staffResolved, setStaffResolved] = useState(false);
  const isOwner = !currentStaff;
  const isAdminAccess = isOwner || Boolean(currentStaff?.is_admin);
  const isTechnicianOnly = Boolean(currentStaff) && currentStaff!.role === "technician" && !currentStaff!.is_admin;
  const isAdvisorOnly = Boolean(currentStaff) && currentStaff!.role === "service_advisor" && !currentStaff!.is_admin;
  // A lead tech runs their team's board: sees all of the team's work and hands it out.
  const leadTeamId = isTechnicianOnly && currentStaff?.is_team_lead ? currentStaff.team_id : null;
  const ownerId = currentStaff?.owner_id ?? user.id;
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  // Browser tab shows the shop's own name.
  useEffect(() => {
    const name = settings.business_name?.trim();
    document.title = name ? `${name} · ROrunner` : "ROrunner";
  }, [settings.business_name]);
  const canWrite = shopCanWrite(settings);

  // Color theme: per person. The saved choice is applied before first paint by a script in layout.tsx
  // (from localStorage); here we keep the picker in sync and load the choice saved to their account,
  // so it follows them to other devices.
  const [uiTheme, setUiTheme] = useState<UiTheme>("light");
  function applyUiTheme(next: UiTheme) {
    setUiTheme(next);
    document.documentElement.setAttribute("data-theme", resolvedUiTheme(next));
    try {
      localStorage.setItem("ui-theme", next);
    } catch {
      // Private mode / blocked storage: the theme still applies for this session.
    }
  }
  function changeUiTheme(next: UiTheme) {
    applyUiTheme(next);
    // ui_mode, not the older ui_theme column, so this choice never changes the current app's theme.
    void supabase.from("user_preferences").upsert({ user_id: user.id, ui_mode: next, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  }
  useEffect(() => {
    try {
      const stored = normalizeUiTheme(localStorage.getItem("ui-theme"));
      if (stored) applyUiTheme(stored);
    } catch {
      // Ignore — falls back to the default theme.
    }
    void supabase.from("user_preferences").select("ui_theme,ui_mode").maybeSingle().then(({ data }) => {
      const saved = normalizeUiTheme(data?.ui_mode) ?? normalizeUiTheme(data?.ui_theme);
      if (saved) applyUiTheme(saved);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // "Match my device" follows the phone/computer as it switches between light and dark.
  useEffect(() => {
    if (uiTheme !== "system" || !window.matchMedia) return;
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const follow = () => document.documentElement.setAttribute("data-theme", query.matches ? "dark" : "light");
    query.addEventListener?.("change", follow);
    return () => query.removeEventListener?.("change", follow);
  }, [uiTheme]);

  // Tag this browser once we know it belongs to a paying shop, so future landing-page visits from it
  // don't count toward the god-mode traffic counter (that counter is meant to track prospective
  // traffic, not an existing customer's browser reloading the login screen).
  useEffect(() => {
    if (settings.subscription_status !== "active" && settings.subscription_status !== "exempt") return;
    try {
      localStorage.setItem("arc_known_paying_shop", "1");
    } catch {
      // Ignore — this is purely a nice-to-have for the traffic counter.
    }
  }, [settings.subscription_status]);

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [repairOrders, setRepairOrders] = useState<RepairOrder[]>([]);
  const [selectedRo, setSelectedRo] = useState<RepairOrder | null>(null);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [editingRo, setEditingRo] = useState<RepairOrder | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  // "See a sample" on an empty RO list opens the new-RO screen filled in with an example.
  const [sampleMode, setSampleMode] = useState(false);
  const [newContext, setNewContext] = useState<{ customerId: string; vehicleId: string }>({ customerId: "", vehicleId: "" });
  const [documentMode, setDocumentMode] = useState<DocumentMode>("work_order");
  const [documentReturnView, setDocumentReturnView] = useState<"dashboard" | "customer_profile" | "editor">("dashboard");
  const [inspectionReturnView, setInspectionReturnView] = useState<"dashboard" | "customer_profile" | "editor" | "document">("dashboard");
  const [editorTab, setEditorTab] = useState<WorkspaceTab>("work_order");
  // Which document the editor's switcher shows, and whether the next document opened should print.
  const [editorDocMode, setEditorDocMode] = useState<DocumentMode>("estimate");
  const [autoPrint, setAutoPrint] = useState(false);
  // After Close & invoice the editor reopens with the Send invoice panel up.
  const [pendingSend, setPendingSend] = useState<"estimate" | "invoice" | null>(null);
  const [editorReturnView, setEditorReturnView] = useState<"dashboard" | "customer_profile">("dashboard");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useToastMessage("error");
  const [showPasswordChange, setShowPasswordChange] = useState(false);
  const [showEmailChange, setShowEmailChange] = useState(false);
  const [reportsTab, setReportsTab] = useState<ReportsTab>("sales");
  // "Finish later" on the first-run shop setup; remembered for this browser session only.
  const [setupSkipped, setSetupSkipped] = useState(() => {
    try { return sessionStorage.getItem("shop-setup-skipped") === "1"; } catch { return false; }
  });
  const [stripeOAuthCode, setStripeOAuthCode] = useState<string | null>(null);
  const [stripeReturnPending, setStripeReturnPending] = useState(false);

  async function loadData(showLoading = true) {
    if (showLoading) setLoading(true);
    setError("");

    const [settingsResult, customersResult, vehiclesResult, roResult, authorizationsResult] = await Promise.all([
      supabase.from("settings").select("*").maybeSingle(),
      supabase.from("customers").select("*").order("name"),
      supabase.from("vehicles").select("*").order("year", { ascending: false }),
      supabase
        .from("repair_orders")
        .select("*, customers(*), vehicles(*), line_items(*), concern_lines(*), repair_order_technicians(staff_id, staff(name)), teams(name), payments(processor, status, amount, payment_method_type, created_at)")
        .order("created_at", { ascending: false }),
      supabase
        .from("estimate_authorizations")
        .select("id, repair_order_id, status, line_decisions, approved_total, responded_at, sent_at, estimate_snapshot")
        .order("sent_at", { ascending: false }),
    ]);

    const firstError =
      settingsResult.error || customersResult.error || vehiclesResult.error || roResult.error || authorizationsResult.error;

    if (firstError) {
      setError(firstError.message);
      if (showLoading) setLoading(false);
      return;
    }

    let loadedSettings = settingsResult.data as Settings | null;
    if (!loadedSettings && isOwner) {
      // A brand-new shop's first sign-in can run this twice at once (initial load + sign-in event).
      // Whichever gets there second must not fail on the row the first one just created.
      const { error: insertError } = await supabase
        .from("settings")
        .upsert({ ...defaultSettings, owner_id: user.id }, { onConflict: "owner_id", ignoreDuplicates: true });
      const { data, error: readError } = insertError
        ? { data: null, error: insertError }
        : await supabase.from("settings").select("*").eq("owner_id", user.id).maybeSingle();
      if (readError) {
        setError(readError.message);
      } else {
        loadedSettings = data as Settings | null;
      }
    }

    const latestAuthorizationByRo = new Map<string, EstimateAuthorization>();
    for (const authorization of (authorizationsResult.data ?? []) as EstimateAuthorization[]) {
      if (!latestAuthorizationByRo.has(authorization.repair_order_id)) latestAuthorizationByRo.set(authorization.repair_order_id, authorization);
    }
    const loadedRos = ((roResult.data ?? []) as RepairOrder[]).map((ro) => ({
      ...ro,
      line_items: [...(ro.line_items ?? [])].sort((a, b) => a.sort_order - b.sort_order),
      latest_estimate_authorization: latestAuthorizationByRo.get(ro.id) ?? null,
    }));

    setSettings(loadedSettings ?? defaultSettings);
    setCustomers((customersResult.data ?? []) as Customer[]);
    setVehicles((vehiclesResult.data ?? []) as Vehicle[]);
    setRepairOrders(loadedRos);

    if (selectedCustomer) {
      const refreshed = ((customersResult.data ?? []) as Customer[]).find((customer) => customer.id === selectedCustomer.id);
      setSelectedCustomer(refreshed ?? null);
    }

    if (showLoading) setLoading(false);
  }

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    supabase
      .from("staff")
      .select("id, owner_id, role, team_id, can_view_all_work, is_admin, must_change_password, name, username, email, is_team_lead")
      .eq("auth_user_id", user.id)
      .maybeSingle()
      .then(({ data }) => {
        if (cancelled) return;
        const staffRow = (data as CurrentStaff | null) ?? null;
        setCurrentStaff(staffRow);
        setStaffResolved(true);
        if (staffRow?.must_change_password) setShowPasswordChange(true);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);

  useEffect(() => {
    // A staff login should never land on an owner-only screen — bounce back to the dashboard.
    if (staffResolved && !isAdminAccess && (view === "settings" || view === "reports")) {
      setView("dashboard");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staffResolved, isAdminAccess, view]);

  // Remember which main tab you were on across a page refresh (kept in the URL hash, e.g. #reports).
  // Restoring happens once on load; the effect below keeps the hash in step with later tab changes.
  useEffect(() => {
    const saved = window.location.hash.slice(1);
    if (saved === "customers" || saved === "reports" || saved === "settings") setView(saved);
    if (saved === "my-stats") setView("my_stats");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const viewHashSkipFirst = useRef(true);
  useEffect(() => {
    if (viewHashSkipFirst.current) {
      viewHashSkipFirst.current = false;
      return;
    }
    if (view === "dashboard" || view === "customers" || view === "reports" || view === "settings" || view === "my_stats") {
      const next = view === "dashboard" ? window.location.pathname + window.location.search : view === "my_stats" ? "#my-stats" : `#${view}`;
      window.history.replaceState({}, "", next);
    }
  }, [view]);

  useEffect(() => {
    // Landing back here after Stripe onboarding (Express account link, or Standard OAuth) —
    // jump straight to Settings so the Payments panel can pick up where it left off, and strip
    // the query string so a page refresh doesn't try to redeem the same one-time code twice.
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const stripeOAuth = params.get("stripe_oauth");
    const stripeReturn = params.get("stripe");
    const billingReturn = params.get("billing");
    if (stripeOAuth && code) {
      setStripeOAuthCode(code);
      setView("settings");
      window.history.replaceState({}, "", window.location.pathname);
    } else if (stripeReturn === "return" || stripeReturn === "refresh") {
      setStripeReturnPending(true);
      setView("settings");
      window.history.replaceState({}, "", window.location.pathname);
    } else if (billingReturn === "success" || billingReturn === "canceled") {
      billingWelcomePending = billingReturn === "success";
      // The subscription webhook usually beats the redirect back here, but re-load once more in
      // case it hasn't — the window-focus refresh below would otherwise be the only backstop.
      setView("settings");
      window.history.replaceState({}, "", window.location.pathname);
      window.setTimeout(() => void loadData(false), 1500);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--blue", settings.primary_color);
    root.style.setProperty("--red", settings.accent_color);
    root.style.setProperty("--navy", settings.secondary_color);
  }, [settings.primary_color, settings.accent_color, settings.secondary_color]);

  useEffect(() => {
    const refreshWhenReturning = () => {
      if (document.visibilityState === "visible" && view !== "editor") void loadData(false);
    };
    window.addEventListener("focus", refreshWhenReturning);
    document.addEventListener("visibilitychange", refreshWhenReturning);
    return () => {
      window.removeEventListener("focus", refreshWhenReturning);
      document.removeEventListener("visibilitychange", refreshWhenReturning);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // Opening an RO clears your alerts about it.
  function markRoAlertsRead(id: string) {
    if (!settings.team_features_enabled) return;
    // Supabase queries only run once awaited or .then()'d, so a bare `void` never sent this.
    void supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("repair_order_id", id).is("read_at", null)
      .then(({ error }) => {
        if (error) console.warn("Could not clear alerts:", error.message);
        else window.dispatchEvent(new Event(ALERTS_CHANGED_EVENT));
      });
  }

  async function openDocument(
    id: string,
    mode: DocumentMode = "work_order",
    returnView: "dashboard" | "customer_profile" | "editor" = "dashboard"
  ) {
    setError("");
    markRoAlertsRead(id);
    const [roResult, authorizationResult] = await Promise.all([
      supabase
        .from("repair_orders")
        .select("*, customers(*), vehicles(*), line_items(*), concern_lines(*), repair_order_technicians(staff_id, staff(name)), teams(name), payments(processor, status, amount, payment_method_type, created_at)")
        .eq("id", id)
        .single(),
      supabase
        .from("estimate_authorizations")
        .select("id, repair_order_id, status, line_decisions, approved_total, customer_name, signature_data, consent_accepted, responded_at, sent_at, estimate_snapshot")
        .eq("repair_order_id", id)
        .order("sent_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (roResult.error || authorizationResult.error) {
      setError((roResult.error || authorizationResult.error)?.message || "Could not open the repair order.");
      return;
    }

    const loaded = roResult.data as RepairOrder;
    loaded.line_items = [...(loaded.line_items ?? [])].sort((a, b) => a.sort_order - b.sort_order);
    loaded.latest_estimate_authorization = authorizationResult.data as EstimateAuthorization | null;
    setSelectedRo(loaded);
    setDocumentMode(mode);
    setDocumentReturnView(returnView);
    setView("document");
  }

  async function editDocument(
    id: string,
    returnView: "dashboard" | "customer_profile" = "dashboard",
    tab: WorkspaceTab = "work_order",
    docMode?: DocumentMode
  ) {
    setError("");
    markRoAlertsRead(id);
    if (docMode) setEditorDocMode(docMode);
    else if (tab === "invoice") setEditorDocMode("invoice");
    else setEditorDocMode((current) => (current === "invoice" ? "estimate" : current));
    const [roResult, authorizationResult] = await Promise.all([
      supabase
        .from("repair_orders")
        .select("*, customers(*), vehicles(*), line_items(*), concern_lines(*), repair_order_technicians(staff_id, staff(name)), teams(name), payments(processor, status, amount, payment_method_type, created_at)")
        .eq("id", id)
        .single(),
      supabase
        .from("estimate_authorizations")
        .select("id, repair_order_id, status, line_decisions, approved_total, customer_name, responded_at, sent_at, estimate_snapshot")
        .eq("repair_order_id", id)
        .order("sent_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (roResult.error || authorizationResult.error) {
      setError((roResult.error || authorizationResult.error)?.message || "Could not open the repair order.");
      return;
    }

    const loaded = roResult.data as RepairOrder;
    loaded.line_items = [...(loaded.line_items ?? [])].sort((a, b) => a.sort_order - b.sort_order);
    loaded.latest_estimate_authorization = authorizationResult.data as EstimateAuthorization | null;
    setEditingRo(loaded);
    setEditorVersion((current) => current + 1);
    setNewContext({ customerId: loaded.customer_id, vehicleId: loaded.vehicle_id });
    setEditorReturnView(returnView);
    setEditorTab(tab);
    setView("editor");
  }

  async function openInspection(
    id: string,
    returnView: "dashboard" | "customer_profile" | "editor" | "document" = "dashboard"
  ) {
    setError("");
    const { data, error: fetchError } = await supabase
      .from("repair_orders")
      .select("*, customers(*), vehicles(*), line_items(*), concern_lines(*), repair_order_technicians(staff_id, staff(name)), teams(name), payments(processor, status, amount, payment_method_type, created_at)")
      .eq("id", id)
      .single();

    if (fetchError) {
      setError(fetchError.message);
      return;
    }

    const loaded = data as RepairOrder;
    loaded.line_items = [...(loaded.line_items ?? [])].sort((a, b) => a.sort_order - b.sort_order);
    setSelectedRo(loaded);
    setInspectionReturnView(returnView);
    setView("inspection");
  }

  function startNew(customerId = "", vehicleId = "", returnView: "dashboard" | "customer_profile" = "dashboard", asSample = false) {
    setSampleMode(asSample);
    setEditingRo(null);
    setEditorVersion((current) => current + 1);
    setNewContext({ customerId, vehicleId });
    setEditorReturnView(returnView);
    setEditorTab("work_order");
    setEditorDocMode("estimate");
    setView("editor");
  }

  function openCustomer(customer: Customer) {
    setSelectedCustomer(customer);
    setView("customer_profile");
  }

  async function refreshCurrentDocument(id: string) {
    await loadData();
    if (view === "document" && selectedRo?.id === id) {
      await openDocument(id, documentMode, documentReturnView);
    }
  }

  async function toggleVoid(ro: RepairOrder) {
    const reopening = ro.status === "voided";
    const verb = reopening ? "reopen" : "void";
    if (!reopening && !window.confirm(`Void RO #${padRo(ro.ro_number)}? The record will stay in your history and can be reopened later.`)) {
      return;
    }

    setError("");
    const { error: updateError } = await supabase
      .from("repair_orders")
      .update({ status: reopening ? "open" : "voided" })
      .eq("id", ro.id);

    if (updateError) {
      setError(`Could not ${verb} RO #${padRo(ro.ro_number)}: ${updateError.message}`);
      return;
    }

    await refreshCurrentDocument(ro.id);
  }

  async function updateRoStatus(ro: RepairOrder, status: "open" | "completed") {
    if (ro.status === status) return;

    setError("");
    const { error: updateError } = await supabase
      .from("repair_orders")
      .update({ status })
      .eq("id", ro.id);

    if (updateError) {
      setError(`Could not update RO #${padRo(ro.ro_number)} status: ${updateError.message}`);
      return;
    }

    await loadData();
  }

  async function updateRoPaidStatus(ro: RepairOrder, paid: boolean): Promise<boolean> {
    if (ro.paid === paid) return true;

    setError("");
    const { error: updateError } = await supabase
      .from("repair_orders")
      .update({
        paid,
        paid_at: paid ? ro.paid_at || new Date().toISOString() : null,
      })
      .eq("id", ro.id);

    if (updateError) {
      setError(`Could not update RO #${padRo(ro.ro_number)} payment status: ${updateError.message}`);
      return false;
    }

    await loadData();
    return true;
  }

  async function toggleArchiveRo(ro: RepairOrder) {
    if (!canWrite) {
      setError("This shop's access is read-only right now — go to Settings to resolve billing before archiving repair orders.");
      return;
    }
    const restoring = Boolean(ro.archived_at);
    if (!restoring && !window.confirm(`Archive RO #${padRo(ro.ro_number)}? It will be hidden from the normal dashboard but can be restored.`)) {
      return;
    }

    setError("");
    const { error: updateError } = await supabase
      .from("repair_orders")
      .update({ archived_at: restoring ? null : new Date().toISOString() })
      .eq("id", ro.id);

    if (updateError) {
      setError(`Could not ${restoring ? "restore" : "archive"} RO #${padRo(ro.ro_number)}: ${updateError.message}`);
      return;
    }

    await refreshCurrentDocument(ro.id);
  }

  async function deleteRo(ro: RepairOrder) {
    if (!canWrite) {
      setError("This shop's access is read-only right now — go to Settings to resolve billing before deleting repair orders.");
      return;
    }
    const confirmed = window.confirm(
      `Permanently delete RO #${padRo(ro.ro_number)}?\n\nThis also deletes its line items, inspection, photos and estimate approvals, and cannot be undone. (ROs with recorded payments can't be deleted — void or archive those instead.)`
    );
    if (!confirmed) return;

    setError("");
    // Look up the RO's photo files first; the database rows go with the RO, the files are removed after.
    const { data: photoRows } = await supabase.from("estimate_photos").select("storage_path").eq("repair_order_id", ro.id);
    const { error: deleteError } = await supabase.from("repair_orders").delete().eq("id", ro.id);
    if (!deleteError) {
      const paths = (photoRows ?? []).map((photo) => photo.storage_path as string).filter(Boolean);
      if (paths.length) await supabase.storage.from("estimate-photos").remove(paths);
    }
    if (deleteError) {
      setError(`Could not delete RO #${padRo(ro.ro_number)}: ${deleteError.message}`);
      return;
    }

    if (selectedRo?.id === ro.id) setSelectedRo(null);
    if (editingRo?.id === ro.id) setEditingRo(null);
    const shouldReturnToCustomer =
      selectedCustomer &&
      (view === "customer_profile" || (view === "document" && documentReturnView === "customer_profile"));
    await loadData();
    setView(shouldReturnToCustomer ? "customer_profile" : "dashboard");
  }

  async function toggleArchiveCustomer(customer: Customer) {
    if (!canWrite) {
      setError("This shop's access is read-only right now — go to Settings to resolve billing before archiving customers.");
      return;
    }
    const restoring = Boolean(customer.archived_at);
    if (!restoring && !window.confirm(`Archive ${customer.name}? They will be hidden from the normal customer list and new-repair-order selector, but their history will remain.`)) {
      return;
    }

    setError("");
    const { error: updateError } = await supabase
      .from("customers")
      .update({ archived_at: restoring ? null : new Date().toISOString() })
      .eq("id", customer.id);

    if (updateError) {
      setError(`Could not ${restoring ? "restore" : "archive"} ${customer.name}: ${updateError.message}`);
      return;
    }

    await loadData();
  }

  async function deleteCustomer(customer: Customer) {
    if (!canWrite) {
      setError("This shop's access is read-only right now — go to Settings to resolve billing before deleting customers.");
      return;
    }
    const roCount = repairOrders.filter((ro) => ro.customer_id === customer.id).length;
    if (roCount > 0) {
      setError(`${customer.name} has ${roCount} repair order${roCount === 1 ? "" : "s"}. Archive the customer instead, or delete those repair orders first.`);
      return;
    }

    const confirmed = window.confirm(
      `Permanently delete ${customer.name}?\n\nTheir saved vehicles will also be deleted. This cannot be undone.`
    );
    if (!confirmed) return;

    setError("");
    const { error: deleteError } = await supabase.from("customers").delete().eq("id", customer.id);
    if (deleteError) {
      setError(`Could not delete ${customer.name}: ${deleteError.message}`);
      return;
    }

    setSelectedCustomer(null);
    await loadData();
    setView("customers");
  }

  const returnFromDocument = () => {
    if (documentReturnView === "editor" && selectedRo) {
      void editDocument(selectedRo.id, editorReturnView, editorTab);
    } else if (documentReturnView === "customer_profile" && selectedCustomer) {
      setView("customer_profile");
    } else {
      setView("dashboard");
    }
  };

  const returnFromEditor = () => {
    if (!okToLeave()) return;
    // Some edits save the moment they're tapped (assigning a tech, marking a job done), so the list
    // behind the editor can be stale even when nothing was "saved".
    void loadData(false);
    if (editorReturnView === "customer_profile" && selectedCustomer) {
      setView("customer_profile");
    } else {
      setView("dashboard");
    }
  };

  const returnFromInspection = () => {
    // Findings may have been added to the RO from the inspection; the list should show them.
    if (inspectionReturnView !== "editor") void loadData(false);
    if (!selectedRo) {
      setView("dashboard");
    } else if (inspectionReturnView === "editor") {
      void editDocument(selectedRo.id, editorReturnView, editorTab);
    } else if (inspectionReturnView === "document") {
      setView("document");
    } else if (inspectionReturnView === "customer_profile" && selectedCustomer) {
      setView("customer_profile");
    } else {
      setView("dashboard");
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar no-print">
        <button className="brand-button" type="button" onClick={() => { if (okToLeave()) setView("dashboard"); }}>
          {logoPublicUrl(settings.logo_path) ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              className="topbar-logo"
              src={logoPublicUrl(settings.logo_path) ?? undefined}
              alt={settings.business_name}
            />
          ) : settings.business_name.trim() ? (
            <span className="topbar-logo-text">{settings.business_name}</span>
          ) : (
            // A brand-new shop has no name or logo yet; show the product instead of an empty box.
            // eslint-disable-next-line @next/next/no-img-element
            <img className="topbar-logo" src="/rorunner-logo.png" alt="ROrunner" />
          )}
        </button>
        <nav>
          <button className={view === "dashboard" ? "active" : ""} onClick={() => { if (okToLeave()) setView("dashboard"); }}>
            {isTechnicianOnly ? (leadTeamId ? "Team jobs" : "My jobs") : "Repair orders"}
          </button>
          {currentStaff && (
            <button className={view === "my_stats" ? "active" : ""} onClick={() => { if (okToLeave()) setView("my_stats"); }}>
              My stats
            </button>
          )}
          {!isTechnicianOnly && (
            <button className={view === "customers" || view === "customer_profile" ? "active" : ""} onClick={() => { if (okToLeave()) setView("customers"); }}>
              Customers
            </button>
          )}
          {isAdminAccess && (
            <button className={view === "reports" ? "active" : ""} onClick={() => { if (!okToLeave()) return; setReportsTab("sales"); setView("reports"); }}>
              Reports
            </button>
          )}
          {isAdminAccess && (
            <button className={view === "settings" ? "active" : ""} onClick={() => { if (okToLeave()) setView("settings"); }}>
              Settings
            </button>
          )}
        </nav>
        {settings.team_features_enabled && (
          <AlertBell
            userId={user.id}
            onOpenRo={(id) => {
              if (!okToLeave()) return;
              const ro = repairOrders.find((entry) => entry.id === id);
              if (ro?.archived_at) void openDocument(id, "work_order", "dashboard");
              else void editDocument(id, "dashboard", "work_order", isTechnicianOnly ? "work_order" : "estimate");
            }}
          />
        )}
        <AccountMenu
          name={currentStaff
            ? currentStaff.name || currentStaff.username || currentStaff.email || user.email || "Signed in"
            : settings.business_name || user.email || "Owner"}
          detail={currentStaff
            ? `${currentStaff.is_admin ? "Admin · " : ""}${currentStaff.role === "technician" ? "Technician" : "Service advisor"}${currentStaff.username ? ` · ${currentStaff.username}` : ""}`
            : "Owner"}
          email={user.email ?? ""}
          theme={uiTheme}
          onTheme={changeUiTheme}
          onChangePassword={() => setShowPasswordChange(true)}
          onChangeEmail={isOwner ? () => setShowEmailChange(true) : undefined}
          onSignOut={() => { if (okToLeave()) void signOutEverywhere(); }}
        />
      </header>
      {showEmailChange && <ChangeEmailModal currentEmail={user.email ?? ""} onClose={() => setShowEmailChange(false)} />}
      {showPasswordChange && (
        <ChangePasswordModal
          forced={Boolean(currentStaff?.must_change_password)}
          onClose={() => setShowPasswordChange(false)}
          onSuccess={async () => {
            if (currentStaff?.must_change_password) {
              // Staff can't update their own staff row (so they can't change their own role);
              // this database function clears only the signed-in user's own flag.
              const { error: flagError } = await supabase.rpc("clear_my_password_change_flag");
              if (flagError) {
                setError("Your password was changed, but we couldn't record it. You may be asked again next time you sign in.");
                return;
              }
              setCurrentStaff({ ...currentStaff, must_change_password: false });
            }
          }}
        />
      )}

      <Toaster />
      <main className="main-area">
        {error && <div className="error-banner no-print">{error}</div>}
        {isOwner && staffResolved && !loading && !settings.business_name?.trim() && setupSkipped && (
          <div className="notice notice-warn no-print" style={{ marginBottom: 16 }}>
            Add your shop&apos;s name, address and phone in <strong>Settings</strong> — they print on every estimate, repair order and invoice.
          </div>
        )}
        {canWrite && settings.subscription_status === "past_due" && !loading && (
          <div className="billing-banner no-print">
            <span>
              We couldn&apos;t charge this shop&apos;s payment method. {pastDueDaysLeft(settings) ?? 7} day{pastDueDaysLeft(settings) === 1 ? "" : "s"} left to fix it before the account goes read-only — existing work stays viewable, but creating or editing will pause.
            </span>
            {isOwner ? (
              <button className="button small primary" onClick={() => setView("settings")}>
                Fix billing
              </button>
            ) : (
              <span className="muted" style={{ fontSize: 13 }}>Ask the shop owner to update billing.</span>
            )}
          </div>
        )}
        {!canWrite && !loading && (
          <div className="billing-banner no-print">
            <span>
              {settings.subscription_status === "trialing"
                ? `You've exceeded your free trial limit of ${settings.trial_ro_limit} repair orders. Existing repair orders are still viewable, but creating or editing anything is paused until this shop subscribes.`
                : settings.subscription_status === "past_due"
                  ? "This shop's payment method still hasn't been fixed, so the account is now read-only. Existing repair orders are still viewable, but creating or editing anything is paused until billing is resolved."
                  : "This shop's subscription needs attention. Existing repair orders are still viewable, but creating or editing anything is paused until it's resolved."}
            </span>
            {isOwner ? (
              <button className="button small primary" onClick={() => setView("settings")}>
                Go to Billing
              </button>
            ) : (
              <span className="muted" style={{ fontSize: 13 }}>Ask the shop owner to update billing.</span>
            )}
          </div>
        )}
        {loading ? (
          <div className="panel">Loading shop data…</div>
        ) : isOwner && staffResolved && !settings.business_name?.trim() && !setupSkipped ? (
          <ShopSetup
            ownerId={user.id}
            accountEmail={user.email ?? ""}
            settings={settings}
            onDone={(changes) => {
              setSettings((current) => ({ ...current, ...changes }));
              setView("dashboard");
              notify("You're all set. Start your first repair order whenever you're ready.", "success");
            }}
            onSkip={() => {
              try { sessionStorage.setItem("shop-setup-skipped", "1"); } catch { /* storage blocked */ }
              setSetupSkipped(true);
            }}
          />
        ) : view === "dashboard" ? (
          <Dashboard
            repairOrders={repairOrders}
            onNew={() => startNew()}
            onSample={() => startNew("", "", "dashboard", true)}
            onOpen={(id, mode) => {
              const ro = repairOrders.find((entry) => entry.id === id);
              if (ro?.archived_at) {
                void openDocument(id, mode, "dashboard");
              } else {
                void editDocument(id, "dashboard", mode === "invoice" ? "invoice" : "work_order", mode);
              }
            }}
            onOpenCustomer={openCustomer}
            canCreate={!isTechnicianOnly}
            isTechnician={isTechnicianOnly}
            techFilterFor={isTechnicianOnly && currentStaff ? { staffId: currentStaff.id, teamId: currentStaff.team_id, isLead: Boolean(leadTeamId) } : null}
          />
        ) : view === "editor" ? (
          <RepairOrderEditor
            key={`${editingRo?.id ?? "new-repair-order"}-${editorVersion}`}
            user={user}
            ownerId={ownerId}
            isTechnician={isTechnicianOnly}
            isAdvisor={isAdvisorOnly}
            leadTeamId={leadTeamId}
            settings={settings}
            customers={customers}
            vehicles={vehicles}
            initialRo={editingRo}
            initialCustomerId={newContext.customerId}
            initialVehicleId={newContext.vehicleId}
            initialTab={editorTab}
            initialDocMode={editorDocMode}
            onDocModeChange={setEditorDocMode}
            initialSend={pendingSend}
            onInitialSendShown={() => setPendingSend(null)}
            onInspection={editingRo ? () => { if (okToLeave()) void openInspection(editingRo.id, "editor"); } : undefined}
            onCancel={returnFromEditor}
            onDelete={editingRo && !isTechnicianOnly ? () => deleteRo(editingRo) : undefined}
            onBackgroundRefresh={() => void loadData(false)}
            repairOrders={repairOrders}
            sample={sampleMode && !editingRo}
            onSaved={async (id, tab, previewMode, print, openSend) => {
              setEditorTab(tab);
              setPendingSend(openSend ?? null);
              await loadData(false);
              if (previewMode) {
                setAutoPrint(Boolean(print));
                await openDocument(id, previewMode, "editor");
              } else {
                await editDocument(id, editorReturnView, tab);
              }
            }}
          />
        ) : view === "customers" ? (
          <CustomerDirectory
            customers={customers}
            vehicles={vehicles}
            repairOrders={repairOrders}
            onOpenCustomer={openCustomer}
            onArchive={toggleArchiveCustomer}
            onDelete={deleteCustomer}
            ownerId={ownerId}
            onCreated={canWrite ? async (customer) => { await loadData(false); openCustomer(customer); } : undefined}
          />
        ) : view === "customer_profile" && selectedCustomer ? (
          <CustomerProfile
            customer={selectedCustomer}
            vehicles={vehicles}
            repairOrders={repairOrders}
            onBack={() => setView("customers")}
            onOpenRo={(id, mode) => {
              const ro = repairOrders.find((entry) => entry.id === id);
              if (ro?.archived_at) {
                void openDocument(id, mode, "customer_profile");
              } else {
                void editDocument(id, "customer_profile", mode === "invoice" ? "invoice" : "work_order", mode);
              }
            }}
            onNew={(customerId, vehicleId) => startNew(customerId, vehicleId, "customer_profile")}
            onArchive={toggleArchiveCustomer}
            onDelete={deleteCustomer}
          />
        ) : view === "my_stats" && currentStaff ? (
          <MyStatsPage
            repairOrders={repairOrders}
            staffId={currentStaff.id}
            kind={currentStaff.role === "technician" ? "technician" : "advisor"}
            name={currentStaff.name || currentStaff.username || currentStaff.email || "You"}
          />
        ) : view === "reports" && isAdminAccess ? (
          <ReportsPanel key={reportsTab} repairOrders={repairOrders} ownerId={ownerId} initialTab={reportsTab} showTeam={settings.team_features_enabled} />
        ) : view === "settings" && isAdminAccess ? (
          <SettingsPanel
            user={user}
            ownerId={ownerId}
            isOwner={isOwner}
            initialSettings={settings}
            pendingStripeOAuthCode={stripeOAuthCode}
            onStripeOAuthCodeHandled={() => setStripeOAuthCode(null)}
            stripeReturnPending={stripeReturnPending}
            onStripeReturnHandled={() => setStripeReturnPending(false)}
            onSaved={() => void loadData(false)}
            onStripeStatusChanged={() => void loadData(false)}
          />
        ) : view === "inspection" && selectedRo ? (
          <MultipointInspection
            ro={selectedRo}
            userId={ownerId}
            onBack={returnFromInspection}
            canShare={!isTechnicianOnly}
            canAddToRo={selectedRo.status !== "completed" && selectedRo.status !== "voided" && !selectedRo.paid}
            technicianMode={isTechnicianOnly}
            laborRate={Number(settings.default_labor_rate) || 0}
          />
        ) : selectedRo ? (
          <DocumentView
            ro={selectedRo}
            settings={settings}
            mode={documentMode}
            onModeChange={setDocumentMode}
            onBack={returnFromDocument}
            onEdit={() => editDocument(
              selectedRo.id,
              documentReturnView === "customer_profile" ? "customer_profile" : editorReturnView,
              documentMode === "invoice" ? "invoice" : "work_order",
              documentMode
            )}
            onInspection={() => openInspection(selectedRo.id, "document")}
            onVoid={() => toggleVoid(selectedRo)}
            onArchive={() => toggleArchiveRo(selectedRo)}
            onDelete={() => deleteRo(selectedRo)}
            onPaid={() => refreshCurrentDocument(selectedRo.id)}
            isTechnician={isTechnicianOnly}
            autoPrint={autoPrint}
            onAutoPrintDone={() => setAutoPrint(false)}
          />
        ) : null}
      </main>
    </div>
  );
}

type ReportPeriod = "week" | "month";

type ReportRow = {
  key: string;
  label: string;
  jobsCompleted: number;
  sales: number; // pre-tax
  taxableSales: number;
  taxCollected: number;
  collected: number; // sales + tax, i.e. what the customers actually paid
  fees: number; // card/bank processing fees charged by Stripe (only recorded for payments received after fee tracking was added)
  netDeposited: number; // collected minus fees
  laborRevenue: number;
  partsSales: number;
  partsCost: number;
  grossProfit: number; // pre-tax sales minus recorded parts cost (same definition as the RO profit panel)
  outstanding: number;
};

const pad2 = (n: number) => String(n).padStart(2, "0");

// Local calendar date (YYYY-MM-DD). Timestamps are converted to the viewer's local day so a late-evening
// payment is not pushed into the next day/month by UTC.
function localDateKey(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value.slice(0, 10);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function periodOf(value: string, period: ReportPeriod): { key: string; label: string } {
  const dateKey = localDateKey(value);
  const [y, m, d] = dateKey.split("-").map(Number);
  if (!y || !m || !d) return { key: "unknown", label: "Date unknown" };
  if (period === "month") {
    return { key: dateKey.slice(0, 7), label: new Date(y, m - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" }) };
  }
  const day = new Date(y, m - 1, d);
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7)); // back to Monday
  const end = new Date(day);
  end.setDate(end.getDate() + 6);
  const fmt = (x: Date, withYear: boolean) => x.toLocaleDateString("en-US", withYear ? { month: "short", day: "numeric", year: "numeric" } : { month: "short", day: "numeric" });
  return { key: `${day.getFullYear()}-${pad2(day.getMonth() + 1)}-${pad2(day.getDate())}`, label: `${fmt(day, false)} – ${fmt(end, true)}` };
}

function buildReport(repairOrders: RepairOrder[], period: ReportPeriod, feeByRo: Map<string, number>): ReportRow[] {
  const rows = new Map<string, ReportRow>();

  const getRow = (value: string) => {
    const { key, label } = periodOf(value, period);
    let row = rows.get(key);
    if (!row) {
      row = { key, label, jobsCompleted: 0, sales: 0, taxableSales: 0, taxCollected: 0, collected: 0, fees: 0, netDeposited: 0, laborRevenue: 0, partsSales: 0, partsCost: 0, grossProfit: 0, outstanding: 0 };
      rows.set(key, row);
    }
    return row;
  };

  for (const ro of repairOrders) {
    if (ro.status === "voided") continue;

    // Jobs completed: counted in the period the job was actually finished.
    if (ro.completed_at) getRow(ro.completed_at).jobsCompleted += 1;

    const items = authorizedLineItems(ro.line_items ?? [], ro.latest_estimate_authorization, ro.invoice_overrides);
    const totals = calculateLineItemTotals(items, Number(ro.tax_rate));

    // Sales, tax and profit count once the customer has actually paid, in the period they paid.
    if (ro.paid && ro.paid_at) {
      const row = getRow(ro.paid_at);
      const partsSales = items.reduce((sum, item) => (item.item_type === "part" ? sum + item.quantity * item.unit_price : sum), 0);
      const partsCost = items.reduce((sum, item) => (item.item_type === "part" ? sum + item.quantity * Number(item.unit_cost || 0) : sum), 0);
      row.sales += totals.subtotal;
      row.taxableSales += totals.taxableSubtotal;
      row.taxCollected += totals.tax;
      row.collected += totals.total;
      const fee = feeByRo.get(ro.id) ?? 0;
      row.fees += fee;
      row.netDeposited += totals.total - fee;
      row.laborRevenue += items.reduce((sum, item) => (item.item_type === "labor" ? sum + item.quantity * item.unit_price : sum), 0);
      row.partsSales += partsSales;
      row.partsCost += partsCost;
      row.grossProfit += totals.subtotal - partsCost;
    }

    // Outstanding: work that's done but not yet paid — shown against the period it was completed.
    if (ro.status === "completed" && !ro.paid) {
      getRow(ro.completed_at ?? "unknown").outstanding += balanceDue(totals.total, receivedTotal(ro.payments));
    }
  }

  return [...rows.values()].sort((a, b) => (a.key < b.key ? 1 : -1));
}

function downloadReportCsv(rows: ReportRow[], period: ReportPeriod) {
  const header = [period === "week" ? "Week" : "Month", "Jobs completed", "Sales (before tax)", "Taxable sales", "Sales tax collected", "Total collected", "Processing fees", "Net deposited", "Labor", "Parts sales", "Parts cost", "Parts profit", "Parts margin %", "Gross profit", "Outstanding"];
  const cell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const num = (n: number) => n.toFixed(2);
  const lines = [header.map(cell).join(",")];
  for (const r of rows) {
    lines.push([r.label, r.jobsCompleted, num(r.sales), num(r.taxableSales), num(r.taxCollected), num(r.collected), num(r.fees), num(r.netDeposited), num(r.laborRevenue), num(r.partsSales), num(r.partsCost), num(r.partsSales - r.partsCost), r.partsSales ? ((r.partsSales - r.partsCost) / r.partsSales * 100).toFixed(1) : "", num(r.grossProfit), num(r.outstanding)].map(cell).join(","));
  }
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `sales-and-tax-by-${period}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ===================== People metrics (tech + advisor performance) =====================
// Everything is credited in the period the RO was closed (completed_at), using the same billed-lines
// rule as the invoice. Techs: every tech assigned to the RO gets its hours (ROs aren't split).
// Advisors: the staff member who wrote the RO (service_advisor_id); blank means the owner wrote it.
const OWNER_KEY = "owner";
type MetricRange = { from: Date; to: Date };
type TechMetrics = { ros: number; hours: number; laborSales: number; recs: number; recsApproved: number; recsApprovedValue: number; daysInShop: number[] };
type AdvisorMetrics = { ros: number; sales: number; hours: number; grossProfit: number; estimatesSent: number; estimatesApproved: number; recs: number; recsSold: number; recsSoldValue: number; readyWaitHours: number[] };
type PeopleMetrics = { techs: Map<string, TechMetrics>; advisors: Map<string, AdvisorMetrics> };

const blankTech = (): TechMetrics => ({ ros: 0, hours: 0, laborSales: 0, recs: 0, recsApproved: 0, recsApprovedValue: 0, daysInShop: [] });
const blankAdvisor = (): AdvisorMetrics => ({ ros: 0, sales: 0, hours: 0, grossProfit: 0, estimatesSent: 0, estimatesApproved: 0, recs: 0, recsSold: 0, recsSoldValue: 0, readyWaitHours: [] });
const average = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const inRange = (iso: string | null | undefined, range: MetricRange) => {
  if (!iso) return false;
  const time = new Date(iso).getTime();
  return time >= range.from.getTime() && time < range.to.getTime();
};

function computePeopleMetrics(repairOrders: RepairOrder[], range: MetricRange): PeopleMetrics {
  const techs = new Map<string, TechMetrics>();
  const advisors = new Map<string, AdvisorMetrics>();
  const tech = (id: string) => techs.get(id) ?? techs.set(id, blankTech()).get(id)!;
  const advisor = (id: string) => advisors.get(id) ?? advisors.set(id, blankAdvisor()).get(id)!;

  for (const ro of repairOrders) {
    if (ro.status === "voided") continue;
    const advisorKey = ro.service_advisor_id || OWNER_KEY;
    const items = ro.line_items ?? [];
    const billed = authorizedLineItems(items, ro.latest_estimate_authorization, ro.invoice_overrides);
    const billedIds = new Set(billed.map((item) => item.id));
    const techIds = [...new Set((ro.repair_order_technicians ?? []).map((row) => row.staff_id))];

    // Closed in this period: hours, sales, profit.
    if (ro.status === "completed" && inRange(ro.completed_at, range)) {
      const hours = billed.reduce((sum, item) => (item.item_type === "labor" ? sum + Number(item.quantity || 0) : sum), 0);
      const laborSales = billed.reduce((sum, item) => (item.item_type === "labor" ? sum + item.quantity * item.unit_price : sum), 0);
      const sales = billed.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
      const partsCost = billed.reduce((sum, item) => (item.item_type === "part" ? sum + item.quantity * Number(item.unit_cost || 0) : sum), 0);
      const days = (new Date(ro.completed_at!).getTime() - new Date(ro.created_at).getTime()) / 86_400_000;
      for (const id of techIds) {
        const row = tech(id);
        row.ros += 1;
        row.hours += hours;
        row.laborSales += laborSales;
        row.daysInShop.push(days);
      }
      const row = advisor(advisorKey);
      row.ros += 1;
      row.sales += sales;
      row.hours += hours;
      row.grossProfit += sales - partsCost;
      if (ro.work_complete_at) {
        row.readyWaitHours.push(Math.max(0, (new Date(ro.completed_at!).getTime() - new Date(ro.work_complete_at).getTime()) / 3_600_000));
      }
    }

    // Estimates sent in this period, and whether the customer said yes to any of it.
    const authorization = ro.latest_estimate_authorization;
    if (authorization && authorization.status !== "superseded" && inRange(authorization.sent_at, range)) {
      const row = advisor(advisorKey);
      row.estimatesSent += 1;
      if (authorization.status === "approved" || authorization.status === "partially_approved") row.estimatesApproved += 1;
    }

    // Tech recommendations written in this period, and whether they sold.
    const groups = new Map<string, LineItem[]>();
    for (const item of items) {
      if (!item.service_group_id) continue;
      groups.set(item.service_group_id, [...(groups.get(item.service_group_id) ?? []), item]);
    }
    groups.forEach((rows) => {
      const ordered = [...rows].sort((a, b) => ((a.created_at ?? "") < (b.created_at ?? "") ? -1 : 1));
      const recommender = ordered.find((item) => item.recommended_by)?.recommended_by;
      if (!recommender || !inRange(ordered[0].created_at, range)) return;
      const sold = rows.some((item) => item.job_status !== "pending_review" && billedIds.has(item.id))
        && (ro.status === "completed" || Boolean(authorization && hasAuthorizationResponse(authorization)) || rows.some((item) => item.job_status === "authorized"));
      const value = sold ? rows.reduce((sum, item) => sum + item.quantity * item.unit_price, 0) : 0;
      const techRow = tech(recommender);
      techRow.recs += 1;
      const advisorRow = advisor(advisorKey);
      advisorRow.recs += 1;
      if (sold) {
        techRow.recsApproved += 1;
        techRow.recsApprovedValue += value;
        advisorRow.recsSold += 1;
        advisorRow.recsSoldValue += value;
      }
    });
  }
  return { techs, advisors };
}

/** Monday 00:00 local of the week containing `date`. */
function startOfWeek(date: Date): Date {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start;
}
type MetricPeriod = "this_week" | "last_week" | "this_month" | "last_month" | "this_year";
const METRIC_PERIODS: Array<{ id: MetricPeriod; label: string }> = [
  { id: "this_week", label: "This week" },
  { id: "last_week", label: "Last week" },
  { id: "this_month", label: "This month" },
  { id: "last_month", label: "Last month" },
  { id: "this_year", label: "This year" },
];
function metricRange(period: MetricPeriod, now = new Date()): MetricRange {
  const week = startOfWeek(now);
  switch (period) {
    case "this_week": return { from: week, to: new Date(week.getTime() + 7 * 86_400_000) };
    case "last_week": return { from: new Date(week.getTime() - 7 * 86_400_000), to: week };
    case "this_month": return { from: new Date(now.getFullYear(), now.getMonth(), 1), to: new Date(now.getFullYear(), now.getMonth() + 1, 1) };
    case "last_month": return { from: new Date(now.getFullYear(), now.getMonth() - 1, 1), to: new Date(now.getFullYear(), now.getMonth(), 1) };
    default: return { from: new Date(now.getFullYear(), 0, 1), to: new Date(now.getFullYear() + 1, 0, 1) };
  }
}
const fmtHours = (hours: number) => `${hours.toFixed(1)} hr`;
const fmtPercent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "—");
const fmtDays = (days: number | null) => (days === null ? "—" : days < 1 ? "< 1 day" : `${days.toFixed(1)} days`);
const fmtWait = (hours: number | null) => (hours === null ? "—" : hours < 24 ? `${Math.round(hours)} hr` : `${(hours / 24).toFixed(1)} days`);

/** Up/down versus the period before, shown under a tile. */
function Trend({ now, before, format, vs }: { now: number; before: number; format: (value: number) => string; vs: string }) {
  if (!now && !before) return <small className="metric-trend">Nothing yet</small>;
  const diff = now - before;
  if (Math.abs(diff) < 0.05) return <small className="metric-trend">Same as {vs}</small>;
  return <small className={`metric-trend ${diff > 0 ? "up" : "down"}`}>{diff > 0 ? "▲" : "▼"} {format(Math.abs(diff))} vs {vs}</small>;
}

/** The same-length period just before this one (this week → last week, this month → last month…). */
function previousRange(period: MetricPeriod, now = new Date()): MetricRange {
  const { from, to } = metricRange(period, now);
  if (period === "this_week" || period === "last_week") {
    return { from: new Date(from.getTime() - 7 * 86_400_000), to: from };
  }
  if (period === "this_year") return { from: new Date(from.getFullYear() - 1, 0, 1), to: from };
  return { from: new Date(from.getFullYear(), from.getMonth() - 1, 1), to: from };
}
const PREVIOUS_LABEL: Record<MetricPeriod, string> = {
  this_week: "last week", last_week: "the week before", this_month: "last month", last_month: "the month before", this_year: "last year",
};

/** "My stats" tab: a tech's or advisor's own numbers. Nobody sees anyone else's here. */
function MyStatsPage({ repairOrders, staffId, kind, name }: {
  repairOrders: RepairOrder[];
  staffId: string;
  kind: "technician" | "advisor";
  name: string;
}) {
  const [period, setPeriod] = useState<MetricPeriod>("this_week");
  const now = useMemo(() => computePeopleMetrics(repairOrders, metricRange(period)), [repairOrders, period]);
  const before = useMemo(() => computePeopleMetrics(repairOrders, previousRange(period)), [repairOrders, period]);
  const vs = PREVIOUS_LABEL[period];
  const count = (value: number) => String(Math.round(value));

  type Tile = { label: string; value: string; trend?: ReactNode; help?: string };
  let tiles: Tile[];
  if (kind === "technician") {
    const a = now.techs.get(staffId) ?? blankTech();
    const b = before.techs.get(staffId) ?? blankTech();
    tiles = [
      { label: "Hours flagged", value: fmtHours(a.hours), trend: <Trend now={a.hours} before={b.hours} format={fmtHours} vs={vs} />, help: "Labor hours on the ROs you worked, counted when the RO is closed." },
      { label: "Cars finished", value: String(a.ros), trend: <Trend now={a.ros} before={b.ros} format={count} vs={vs} /> },
      { label: "Hours per car", value: a.ros ? fmtHours(a.hours / a.ros) : "—" },
      { label: "Recommendations sold", value: a.recs ? `${a.recsApproved} of ${a.recs}` : "—", help: a.recs ? `${fmtPercent(a.recsApproved, a.recs)} of what you found got approved.` : "Repairs you recommend from the inspection." },
      { label: "Avg days in shop", value: fmtDays(average(a.daysInShop)) },
    ];
  } else {
    const a = now.advisors.get(staffId) ?? blankAdvisor();
    const b = before.advisors.get(staffId) ?? blankAdvisor();
    tiles = [
      { label: "Sales", value: money(a.sales), trend: <Trend now={a.sales} before={b.sales} format={money} vs={vs} />, help: "Before tax, on ROs you wrote, counted when the RO is closed." },
      { label: "ROs closed", value: String(a.ros), trend: <Trend now={a.ros} before={b.ros} format={count} vs={vs} /> },
      { label: "Average RO", value: a.ros ? money(a.sales / a.ros) : "—", trend: <Trend now={a.ros ? a.sales / a.ros : 0} before={b.ros ? b.sales / b.ros : 0} format={money} vs={vs} /> },
      { label: "Hours per RO", value: a.ros ? fmtHours(a.hours / a.ros) : "—" },
      { label: "Gross profit", value: a.sales ? fmtPercent(a.grossProfit, a.sales) : "—", help: a.sales ? `${money(a.grossProfit)} after parts cost.` : undefined },
      { label: "Estimates approved", value: a.estimatesSent ? fmtPercent(a.estimatesApproved, a.estimatesSent) : "—", help: a.estimatesSent ? `${a.estimatesApproved} of ${a.estimatesSent} sent.` : undefined },
      { label: "Tech recs sold", value: a.recs ? `${a.recsSold} of ${a.recs}` : "—", help: a.recs ? `${money(a.recsSoldValue)} sold.` : undefined },
      { label: "Ready → invoiced", value: fmtWait(average(a.readyWaitHours)), help: "How long finished cars wait before you close them." },
    ];
  }

  return (
    <section className="my-stats">
      <div className="page-heading my-stats-heading">
        <div>
          <h1>My stats</h1>
          <p>{name} · {kind === "technician" ? "Technician" : "Service advisor"}</p>
        </div>
      </div>
      <div className="segmented my-stats-periods" role="group" aria-label="Period">
        {METRIC_PERIODS.map((entry) => (
          <button key={entry.id} type="button" className={period === entry.id ? "active" : ""} aria-pressed={period === entry.id} onClick={() => setPeriod(entry.id)}>{entry.label}</button>
        ))}
      </div>
      <div className="my-stats-tiles">
        {tiles.map((tile) => (
          <div key={tile.label} className="metric-tile">
            <span>{tile.label}</span>
            <strong>{tile.value}</strong>
            {tile.trend}
            {tile.help && <small className="metric-help">{tile.help}</small>}
          </div>
        ))}
      </div>
      <p className="muted my-stats-foot">Only you, the owner and admins can see these numbers.</p>
    </section>
  );
}

/** Reports → Team: tech and advisor numbers side by side. Owner and admins only. */
function TeamReport({ repairOrders }: { repairOrders: RepairOrder[] }) {
  const [period, setPeriod] = useState<MetricPeriod>("this_month");
  const [staff, setStaff] = useState<Array<Pick<StaffMember, "id" | "name" | "username" | "role" | "is_admin" | "active">>>([]);
  useEffect(() => {
    let cancelled = false;
    void supabase.from("staff").select("id, name, username, role, is_admin, active").order("name").then(({ data }) => {
      if (!cancelled) setStaff((data ?? []) as typeof staff);
    });
    return () => { cancelled = true; };
  }, []);
  const metrics = useMemo(() => computePeopleMetrics(repairOrders, metricRange(period)), [repairOrders, period]);
  const nameOf = (id: string) => {
    if (id === OWNER_KEY) return "Owner";
    const person = staff.find((entry) => entry.id === id);
    return person ? person.name || person.username || "Staff" : "Former staff";
  };
  const techIds = [...new Set([
    ...staff.filter((person) => person.active && person.role === "technician").map((person) => person.id),
    ...metrics.techs.keys(),
  ])].sort((a, b) => (metrics.techs.get(b)?.hours ?? 0) - (metrics.techs.get(a)?.hours ?? 0));
  const advisorIds = [...new Set([
    ...staff.filter((person) => person.active && (person.role !== "technician" || person.is_admin)).map((person) => person.id),
    ...metrics.advisors.keys(),
  ])].sort((a, b) => (metrics.advisors.get(b)?.sales ?? 0) - (metrics.advisors.get(a)?.sales ?? 0));

  return (
    <div className="team-report">
      <div className="team-report-head">
        <p className="muted">Counted when the RO is closed, using what&apos;s on the invoice. Every tech on an RO gets its hours.</p>
        <div className="segmented" role="group" aria-label="Period">
          {METRIC_PERIODS.map((entry) => (
            <button key={entry.id} type="button" className={period === entry.id ? "active" : ""} aria-pressed={period === entry.id} onClick={() => setPeriod(entry.id)}>{entry.label}</button>
          ))}
        </div>
      </div>

      {(() => {
        let sales = 0, ros = 0, hours = 0;
        metrics.advisors.forEach((row) => { sales += row.sales; ros += row.ros; hours += row.hours; });
        return (
          <div className="my-stats-tiles team-totals">
            <div className="metric-tile"><span>Shop sales</span><strong>{money(sales)}</strong></div>
            <div className="metric-tile"><span>Hours billed</span><strong>{fmtHours(hours)}</strong></div>
            <div className="metric-tile"><span>ROs closed</span><strong>{ros}</strong></div>
            <div className="metric-tile"><span>Average RO</span><strong>{ros ? money(sales / ros) : "—"}</strong></div>
          </div>
        );
      })()}

      <h3>Technicians</h3>
      <div className="table-wrap">
        <table className="team-table">
          <thead>
            <tr>
              <th>Tech</th>
              <th>Hours flagged</th>
              <th>Cars finished</th>
              <th>Hours per car</th>
              <th>Labor sales</th>
              <th>Recommendations sold</th>
              <th>Recommended $ sold</th>
              <th>Avg days in shop</th>
            </tr>
          </thead>
          <tbody>
            {techIds.map((id) => {
              const row = metrics.techs.get(id) ?? blankTech();
              return (
                <tr key={id}>
                  <td data-label="Tech"><strong>{nameOf(id)}</strong></td>
                  <td data-label="Hours flagged" className="metric-strong">{fmtHours(row.hours)}</td>
                  <td data-label="Cars finished">{row.ros}</td>
                  <td data-label="Hours per car">{row.ros ? fmtHours(row.hours / row.ros) : "—"}</td>
                  <td data-label="Labor sales">{money(row.laborSales)}</td>
                  <td data-label="Recommendations sold">{row.recs ? `${row.recsApproved} of ${row.recs} (${fmtPercent(row.recsApproved, row.recs)})` : "—"}</td>
                  <td data-label="Recommended $ sold">{money(row.recsApprovedValue)}</td>
                  <td data-label="Avg days in shop">{fmtDays(average(row.daysInShop))}</td>
                </tr>
              );
            })}
            {!techIds.length && <tr><td colSpan={8} className="empty-state">No technicians yet. Add them in Settings → Team.</td></tr>}
          </tbody>
        </table>
      </div>

      <h3>Service advisors</h3>
      <div className="table-wrap">
        <table className="team-table">
          <thead>
            <tr>
              <th>Advisor</th>
              <th>Sales</th>
              <th>ROs closed</th>
              <th>Average RO</th>
              <th>Hours per RO</th>
              <th>Gross profit</th>
              <th>Estimates approved</th>
              <th>Tech recs sold</th>
              <th>Ready → invoiced</th>
            </tr>
          </thead>
          <tbody>
            {advisorIds.map((id) => {
              const row = metrics.advisors.get(id) ?? blankAdvisor();
              return (
                <tr key={id}>
                  <td data-label="Advisor"><strong>{nameOf(id)}</strong></td>
                  <td data-label="Sales" className="metric-strong">{money(row.sales)}</td>
                  <td data-label="ROs closed">{row.ros}</td>
                  <td data-label="Average RO">{row.ros ? money(row.sales / row.ros) : "—"}</td>
                  <td data-label="Hours per RO">{row.ros ? fmtHours(row.hours / row.ros) : "—"}</td>
                  <td data-label="Gross profit">{row.sales ? `${money(row.grossProfit)} (${fmtPercent(row.grossProfit, row.sales)})` : "—"}</td>
                  <td data-label="Estimates approved">{row.estimatesSent ? `${row.estimatesApproved} of ${row.estimatesSent} (${fmtPercent(row.estimatesApproved, row.estimatesSent)})` : "—"}</td>
                  <td data-label="Tech recs sold">{row.recs ? `${row.recsSold} of ${row.recs} · ${money(row.recsSoldValue)}` : "—"}</td>
                  <td data-label="Ready → invoiced">{fmtWait(average(row.readyWaitHours))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="muted team-report-foot">ROs written before this report existed are credited to the owner. From now on each RO is credited to whoever wrote it.</p>
    </div>
  );
}

type ReportsTab = "sales" | "expenses" | "team";
function ReportsPanel({ repairOrders, ownerId, initialTab = "sales", showTeam = true }: { repairOrders: RepairOrder[]; ownerId: string; initialTab?: ReportsTab; showTeam?: boolean }) {
  const [tab, setTab] = useState<ReportsTab>(!showTeam && initialTab === "team" ? "sales" : initialTab);
  const roOptions = useMemo(
    () => repairOrders
      .filter((ro) => ro.status !== "voided")
      .sort((a, b) => b.ro_number - a.ro_number)
      .map((ro) => ({ id: ro.id, label: `#${padRo(ro.ro_number)}${ro.customers?.name ? ` · ${ro.customers.name}` : ""}` })),
    [repairOrders]
  );
  const monthSales = useCallback(
    (feeByRo: Map<string, number>) => buildReport(repairOrders, "month", feeByRo).map((row) => ({ key: row.key, sales: row.sales, fees: row.fees })),
    [repairOrders]
  );
  return (
    <div className="panel">
      <div className="reports-head">
        <h2>Reports</h2>
        <div className="segmented" role="tablist" aria-label="Report">
          <button type="button" role="tab" aria-selected={tab === "sales"} className={tab === "sales" ? "active" : ""} onClick={() => setTab("sales")}>Sales &amp; tax</button>
          <button type="button" role="tab" aria-selected={tab === "expenses"} className={tab === "expenses" ? "active" : ""} onClick={() => setTab("expenses")}>Expenses</button>
          {showTeam && <button type="button" role="tab" aria-selected={tab === "team"} className={tab === "team" ? "active" : ""} onClick={() => setTab("team")}>Team</button>}
        </div>
      </div>
      {tab === "team" ? <TeamReport repairOrders={repairOrders} />
        : tab === "expenses" ? <ExpensesReport ownerId={ownerId} roOptions={roOptions} monthSales={monthSales} />
        : <SalesReport repairOrders={repairOrders} />}
    </div>
  );
}

function SalesReport({ repairOrders }: { repairOrders: RepairOrder[] }) {
  const [period, setPeriod] = useState<ReportPeriod>("month");
  const [detail, setDetail] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [feeByRo, setFeeByRo] = useState<Map<string, number>>(new Map());
  useEffect(() => {
    let cancelled = false;
    supabase
      .from("payments")
      .select("repair_order_id,fee_amount")
      .eq("status", "succeeded")
      .not("fee_amount", "is", null)
      .then(({ data }) => {
        if (cancelled) return;
        const map = new Map<string, number>();
        for (const row of (data ?? []) as Array<{ repair_order_id: string; fee_amount: number | string }>) {
          map.set(row.repair_order_id, (map.get(row.repair_order_id) ?? 0) + Number(row.fee_amount));
        }
        setFeeByRo(map);
      });
    return () => {
      cancelled = true;
    };
  }, [repairOrders]);
  const rows = useMemo(() => buildReport(repairOrders, period, feeByRo), [repairOrders, period, feeByRo]);
  const visibleRows = showAll ? rows : rows.slice(0, 6);
  const totalOutstanding = rows.reduce((sum, row) => sum + row.outstanding, 0);
  const latest = rows.find((row) => row.key !== "unknown");

  return (
    <div>
      <p className="muted" style={{ marginBottom: 20 }}>
        Sales, sales tax and profit count once an invoice is marked paid, in the {period === "week" ? "week (Mon–Sun)" : "month"} it was
        paid. Sales are shown before tax; sales tax collected is what you owe the state, not income. Jobs completed and outstanding
        balances are shown in the {period === "week" ? "week" : "month"} a job was marked completed.
      </p>

      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 16 }}>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span className="muted">View by</span>
          <select aria-label="Report period" value={period} onChange={(event) => setPeriod(event.target.value as ReportPeriod)}>
            <option value="month">Month</option>
            <option value="week">Week</option>
          </select>
        </label>
        <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <span className="muted">Columns</span>
          <select aria-label="Report columns" value={detail ? "detail" : "summary"} onChange={(event) => setDetail(event.target.value === "detail")}>
            <option value="summary">Summary</option>
            <option value="detail">All details</option>
          </select>
        </label>
        <button type="button" className="button secondary small" onClick={() => downloadReportCsv(rows, period)} disabled={!rows.length}>
          Download CSV
        </button>
      </div>

      <div className="stat-tiles" style={{ display: "flex", gap: 16, marginBottom: 24, flexWrap: "wrap" }}>
        <div className="panel" style={{ flex: "1 1 200px" }}>
          <div className="muted">Sales tax collected — {latest ? latest.label : "no paid invoices yet"}</div>
          <div style={{ fontSize: 28, fontWeight: 600 }}>{money(latest?.taxCollected ?? 0)}</div>
        </div>
        <div className="panel" style={{ flex: "1 1 200px" }}>
          <div className="muted">Gross profit — {latest ? latest.label : "no paid invoices yet"}</div>
          <div style={{ fontSize: 28, fontWeight: 600 }}>{money(latest?.grossProfit ?? 0)}</div>
        </div>
        <div className="panel" style={{ flex: "1 1 200px" }}>
          <div className="muted">Total outstanding (unpaid, completed work)</div>
          <div style={{ fontSize: 28, fontWeight: 600 }}>{money(totalOutstanding)}</div>
        </div>
      </div>

      {!rows.length ? (
        <div className="empty-state">No completed or paid repair orders yet — reports will fill in as jobs are finished and paid.</div>
      ) : (
        <div className="table-wrap report-table-wrap">
        <table className="report-table">
          <thead>
            <tr>
              <th>{period === "week" ? "Week" : "Month"}</th>
              <th>Jobs completed</th>
              <th>Sales (before tax)</th>
              {detail && <th>Taxable sales</th>}
              <th>Sales tax collected</th>
              {detail && <th>Total collected</th>}
              {detail && <th>Processing fees</th>}
              <th>Net deposited</th>
              {detail && <th>Labor</th>}
              {detail && <th>Parts sales</th>}
              {detail && <th>Parts cost</th>}
              {detail && <th>Parts profit</th>}
              {detail && <th>Parts margin</th>}
              <th>Gross profit</th>
              <th>Outstanding</th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => (
              <tr key={row.key}>
                <td>{row.label}</td>
                <td>{row.jobsCompleted}</td>
                <td>{money(row.sales)}</td>
                {detail && <td>{money(row.taxableSales)}</td>}
                <td>{money(row.taxCollected)}</td>
                {detail && <td>{money(row.collected)}</td>}
                {detail && <td>{row.fees ? money(row.fees) : "—"}</td>}
                <td>{money(row.netDeposited)}</td>
                {detail && <td>{money(row.laborRevenue)}</td>}
                {detail && <td>{money(row.partsSales)}</td>}
                {detail && <td>{money(row.partsCost)}</td>}
                {detail && <td>{money(row.partsSales - row.partsCost)}</td>}
                {detail && <td>{row.partsSales ? `${(((row.partsSales - row.partsCost) / row.partsSales) * 100).toFixed(1)}%` : "—"}</td>}
                <td>{money(row.grossProfit)}</td>
                <td>{row.outstanding ? money(row.outstanding) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      {rows.length > 6 && (
        <button type="button" className="button secondary small" style={{ marginTop: 12 }} onClick={() => setShowAll(!showAll)}>
          {showAll ? "Show fewer" : `Show all ${rows.length} ${period === "week" ? "weeks" : "months"}`}
        </button>
      )}
      <p className="muted" style={{ fontSize: 12, marginTop: 12 }}>
        Processing fees are what Stripe charged on card and bank payments, recorded automatically for payments received after fee tracking was added (earlier payments, Zelle, cash and checks show —). Net deposited = total collected minus fees. Gross profit = sales before tax minus recorded parts cost, the same as the profit panel on each repair order, and does not include
        rent, tools or other shop expenses. Check your filing frequency and what counts as taxable with your accountant or the Texas Comptroller.
      </p>
    </div>
  );
}

/** First sign-in for a new shop: the few details that print on every estimate and invoice, before anything else. */
function ShopSetup({ ownerId, accountEmail, settings, onDone, onSkip }: {
  ownerId: string;
  accountEmail: string;
  settings: Settings;
  onDone: (changes: Partial<Settings>) => void;
  onSkip: () => void;
}) {
  const [name, setName] = useState(settings.business_name || "");
  const [phone, setPhone] = useState(settings.business_phone || "");
  const [email, setEmail] = useState(settings.business_email || accountEmail || "");
  const [street, setStreet] = useState("");
  const [city, setCity] = useState("");
  const [state, setState] = useState("TX");
  const [zip, setZip] = useState("");
  const [hours, setHours] = useState(settings.business_hours || "");
  const [laborRate, setLaborRate] = useState(String(settings.default_labor_rate || 100));
  const [taxRate, setTaxRate] = useState(settings.sales_tax_rate ? String(settings.sales_tax_rate) : "");
  const [team, setTeam] = useState<"solo" | "team">(settings.team_features_enabled ? "team" : "solo");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [logoPath, setLogoPath] = useState<string | null>(settings.logo_path ?? null);
  const [logoBusy, setLogoBusy] = useState(false);
  const logoPickerRef = useRef<HTMLInputElement>(null);
  const setupLogoUrl = logoPublicUrl(logoPath);

  // Uploads right away so they see it; saved onto the shop with "Save and start".
  async function pickLogo(file: File) {
    if (!/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.type)) return setProblem("Logo needs to be a PNG, JPG, WEBP or SVG image.");
    if (file.size > 5 * 1024 * 1024) return setProblem("That logo file is over 5 MB. Try a smaller version.");
    setLogoBusy(true);
    setProblem("");
    const extension = file.name.split(".").pop()?.toLowerCase() || "png";
    const path = `${ownerId}/logo-${Date.now()}.${extension}`;
    const { error } = await supabase.storage.from("shop-branding").upload(path, file, { contentType: file.type });
    if (error) {
      setProblem(`Couldn't upload the logo: ${error.message}`);
    } else {
      if (logoPath && logoPath !== settings.logo_path) await supabase.storage.from("shop-branding").remove([logoPath]);
      setLogoPath(path);
    }
    setLogoBusy(false);
  }

  async function finish(event: FormEvent) {
    event.preventDefault();
    const rate = Number(laborRate.replace(/[$,\s]/g, ""));
    const tax = Number(taxRate.replace(/[%\s]/g, ""));
    if (!name.trim()) return setProblem("Enter your shop's name.");
    if (!phone.trim()) return setProblem("Enter the shop phone number customers should call.");
    if (!Number.isFinite(rate) || rate <= 0) return setProblem("Enter your labor rate per hour, like 120.");
    if (!taxRate.trim()) return setProblem("Enter your sales tax rate, like 8.25. Type 0 if you don't charge sales tax.");
    if (!Number.isFinite(tax) || tax < 0 || tax > 20) return setProblem("Sales tax should be a percent, like 8.25 (or 0 for none).");
    const cityLine = [city.trim(), [state.trim(), zip.trim()].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const changes: Partial<Settings> = {
      business_name: name.trim(),
      business_phone: phone.trim(),
      business_email: email.trim(),
      business_address: [street.trim(), cityLine].filter(Boolean).join(" "),
      business_hours: hours.trim() || null,
      default_labor_rate: rate,
      sales_tax_rate: tax,
      team_features_enabled: team === "team",
      logo_path: logoPath,
    };
    setBusy(true);
    setProblem("");
    const { error } = await supabase.from("settings").update(changes).eq("owner_id", ownerId);
    setBusy(false);
    if (error) return setProblem(`Couldn't save: ${error.message}`);
    onDone(changes);
  }

  return (
    <section className="shop-setup">
      <form className="panel shop-setup-card" onSubmit={finish}>
        <span className="shop-setup-step">Welcome</span>
        <h1>Set up your shop</h1>
        <p className="muted">This prints on every estimate, repair order and invoice. It takes about a minute, and you can change any of it later in Settings.</p>

        <div className="form-grid two">
          <label className="span-two">Shop name *
            <input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="e.g. Smith's Auto Repair" />
          </label>
          <div className="span-two shop-setup-logo">
            <span className="shop-setup-logo-label">Logo <span className="muted" style={{ fontWeight: 400 }}>(optional)</span></span>
            <div className="shop-setup-logo-row">
              <div className="shop-setup-logo-preview">
                {setupLogoUrl
                  // eslint-disable-next-line @next/next/no-img-element
                  ? <img src={setupLogoUrl} alt="Your shop logo" />
                  : <span>{name.trim() || "Your logo"}</span>}
              </div>
              <input
                ref={logoPickerRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml"
                style={{ display: "none" }}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void pickLogo(file);
                  event.target.value = "";
                }}
              />
              <div className="shop-setup-logo-actions">
                <button type="button" className="button secondary" disabled={logoBusy} onClick={() => logoPickerRef.current?.click()}>
                  {logoBusy ? "Uploading…" : setupLogoUrl ? "Change logo" : "Upload logo"}
                </button>
                {setupLogoUrl && !logoBusy && (
                  <button type="button" className="button ghost" onClick={() => setLogoPath(null)}>Remove</button>
                )}
              </div>
            </div>
            <small className="muted">Goes on your estimates, invoices and customer emails. No logo? Your shop name prints instead.</small>
          </div>
          <label>Phone *
            <input type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="e.g. 214-555-0100" />
          </label>
          <label>Email customers can reply to
            <input type="email" value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
          <label className="span-two">Street address
            <input value={street} onChange={(event) => setStreet(event.target.value)} placeholder="e.g. 123 Main St" />
          </label>
          <label>City
            <input value={city} onChange={(event) => setCity(event.target.value)} />
          </label>
          <div className="shop-setup-statezip">
            <label>State
              <input value={state} maxLength={2} onChange={(event) => setState(event.target.value.toUpperCase())} />
            </label>
            <label>ZIP
              <input inputMode="numeric" value={zip} onChange={(event) => setZip(event.target.value)} />
            </label>
          </div>
          <label className="span-two">Hours <span className="muted" style={{ fontWeight: 400 }}>(optional)</span>
            <input value={hours} onChange={(event) => setHours(event.target.value)} placeholder="e.g. Mon–Fri 8–5" />
          </label>
          <label>Labor rate ($ per hour) *
            <input inputMode="decimal" value={laborRate} onChange={(event) => setLaborRate(event.target.value)} />
          </label>
          <label>Sales tax rate % *
            <input inputMode="decimal" value={taxRate} onChange={(event) => setTaxRate(event.target.value)} placeholder="e.g. 8.25" />
            <small className="muted" style={{ fontWeight: 400 }}>Charged on taxable parts. Type 0 if you don&apos;t charge tax.</small>
          </label>
        </div>

        <fieldset className="shop-setup-team">
          <legend>Who works in the shop?</legend>
          <label className={`shop-setup-choice${team === "solo" ? " active" : ""}`}>
            <input type="radio" name="team" checked={team === "solo"} onChange={() => setTeam("solo")} />
            <span><strong>Just me</strong><small>I write the ROs and do the work. Keeps the app simple.</small></span>
          </label>
          <label className={`shop-setup-choice${team === "team" ? " active" : ""}`}>
            <input type="radio" name="team" checked={team === "team"} onChange={() => setTeam("team")} />
            <span><strong>I have techs or advisors</strong><small>Add their logins later in Settings → Staff.</small></span>
          </label>
        </fieldset>

        {problem && <div className="notice notice-warn">{problem}</div>}
        <div className="shop-setup-actions">
          <button type="button" className="button ghost" onClick={onSkip}>Finish later</button>
          <button type="submit" className="button primary" disabled={busy}>{busy ? "Saving…" : "Save and start"}</button>
        </div>
      </form>
    </section>
  );
}

/** Top-bar account button: who's signed in, their theme, password and sign out — one tap instead of five buttons. */
function AccountMenu({ name, detail, email, theme, onTheme, onChangePassword, onChangeEmail, onSignOut }: {
  name: string;
  detail: string;
  email: string;
  theme: UiTheme;
  onTheme: (theme: UiTheme) => void;
  onChangePassword: () => void;
  onChangeEmail?: () => void;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [panelPos, setPanelPos] = useState<{ top: number; right: number }>({ top: 72, right: 12 });
  const wrapRef = useRef<HTMLDivElement | null>(null);
  function toggle() {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (rect) {
      const width = Math.min(300, window.innerWidth - 24);
      setPanelPos({ top: rect.bottom + 8, right: Math.max(8, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 8)) });
    }
    setOpen((value) => !value);
  }
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) { if (event.key === "Escape") setOpen(false); return; }
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, [open]);
  const initial = (name.trim()[0] || "?").toUpperCase();
  return (
    <div className="account-menu" ref={wrapRef}>
      <button type="button" className="account-button" aria-haspopup="true" aria-expanded={open} aria-label={`Account: ${name}`} onClick={toggle}>
        <span className="account-avatar" aria-hidden="true">{initial}</span>
        <span className="account-button-text">
          <strong>{name}</strong>
          <small>{detail}</small>
        </span>
      </button>
      {open && (
        <div className="account-panel" role="menu" style={{ top: panelPos.top, right: panelPos.right }}>
          <div className="account-panel-who">
            <span className="signed-in-label">Signed in as</span>
            <strong>{name}</strong>
            <small>{detail}{email && email !== name ? ` · ${email}` : ""}</small>
          </div>
          <div className="account-panel-section">
            <span className="account-panel-label">Theme</span>
            <div className="theme-swatches" role="group" aria-label="Color theme">
              {UI_THEMES.map((entry) => (
                <button key={entry.id} type="button" className={`theme-swatch${theme === entry.id ? " active" : ""}`} aria-pressed={theme === entry.id} onClick={() => onTheme(entry.id)}>
                  <span className={`theme-dot theme-dot-${entry.id}`} aria-hidden="true" />
                  {entry.name.replace(/\s*\(.*\)$/, "")}
                </button>
              ))}
            </div>
          </div>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); window.open("/help", "_blank", "noopener"); }}>Help &amp; guides</button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onChangePassword(); }}>Change password</button>
          {onChangeEmail && <button type="button" role="menuitem" onClick={() => { setOpen(false); onChangeEmail(); }}>Change sign-in email</button>}
          <button type="button" role="menuitem" className="danger" onClick={() => { setOpen(false); onSignOut(); }}>Sign out</button>
        </div>
      )}
    </div>
  );
}

type ListFilter = "active" | "all" | RoStage | "archived";
/** Approved jobs on the RO, and how many the tech has marked Done. */
function jobProgressCount(ro: RepairOrder): { done: number; total: number } {
  const groups = new Map<string, LineItem[]>();
  const decisions = ro.latest_estimate_authorization?.line_decisions ?? {};
  for (const item of ro.line_items ?? []) {
    if (!item.service_group_id || item.job_status === "pending_review" || item.job_status === "declined" || decisions[item.service_group_id] === "declined") continue;
    groups.set(item.service_group_id, [...(groups.get(item.service_group_id) ?? []), item]);
  }
  let done = 0;
  groups.forEach((rows) => { if (rows.every((row) => row.job_progress === "done")) done += 1; });
  return { done, total: groups.size };
}

function Dashboard({
  repairOrders,
  onNew,
  onOpen,
  onOpenCustomer,
  canCreate = true,
  techFilterFor = null,
  isTechnician = false,
  onSample,
}: {
  /** Opens a filled-in example RO (offered while the shop has no repair orders yet). */
  onSample?: () => void;
  /** Techs see the work, not the money: no estimate or total. */
  isTechnician?: boolean;
  /** Set for technicians: enables the Mine / Team / All filter. */
  techFilterFor?: { staffId: string; teamId: string | null; isLead?: boolean } | null;
  repairOrders: RepairOrder[];
  onNew: () => void;
  onOpen: (id: string, mode: DocumentMode) => void;
  onOpenCustomer: (customer: Customer) => void;
  canCreate?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<ListFilter>("active");
  // Techs land on their own cars.
  const [techScope, setTechScope] = useState<"mine" | "team" | "all">(techFilterFor ? (techFilterFor.isLead && techFilterFor.teamId ? "team" : "mine") : "all");
  const normalized = search.toLowerCase().trim();

  const isMine = (ro: RepairOrder) => Boolean(techFilterFor && (ro.repair_order_technicians ?? []).some((row) => row.staff_id === techFilterFor.staffId));
  const isMyTeam = (ro: RepairOrder) => Boolean(techFilterFor?.teamId && ro.team_id === techFilterFor.teamId);
  const isLead = Boolean(techFilterFor?.isLead && techFilterFor.teamId);
  // Who's signed in loads a beat after the list first draws; a lead should land on the team view.
  const leadScopeSet = useRef(false);
  useEffect(() => {
    if (isLead && !leadScopeSet.current) {
      leadScopeSet.current = true;
      setTechScope("team");
    }
  }, [isLead]);
  // A lead's team cars that nobody has been put on yet.
  const needsTech = (ro: RepairOrder) => isLead && isMyTeam(ro) && !(ro.repair_order_technicians ?? []).length;
  const inScope = (ro: RepairOrder) => !techFilterFor || techScope === "all" || (techScope === "mine" ? isMine(ro) : isMine(ro) || isMyTeam(ro));
  const matchesSearch = (ro: RepairOrder) => {
    if (!normalized) return true;
    const vehicle = ro.vehicles;
    return [
      padRo(ro.ro_number), ro.customers?.name, ro.customers?.phone, ro.customers?.email,
      vehicle?.year, vehicle?.make, vehicle?.model, vehicle?.vin, vehicle?.license_plate,
      ro.customer_concern, ...(ro.concern_lines ?? []).map((line) => line.concern),
      RO_STAGE_LABEL[stageOfRo(ro)],
      (ro.line_items ?? []).some((item) => item.job_progress === "waiting_parts") ? "waiting on parts" : "",
    ].filter(Boolean).join(" ").toLowerCase().includes(normalized);
  };

  const scoped = repairOrders.filter(inScope).map((ro) => ({ ro, stage: stageOfRo(ro) }));
  const current = scoped.filter(({ ro }) => !ro.archived_at);
  const countOf = (key: ListFilter) =>
    key === "archived" ? scoped.length - current.length
      : key === "all" ? current.length
      : key === "active" ? current.filter(({ stage }) => stage !== "paid" && stage !== "voided").length
        : current.filter(({ stage }) => stage === key).length;
  const passesFilter = ({ ro, stage }: { ro: RepairOrder; stage: RoStage }) =>
    filter === "archived" ? Boolean(ro.archived_at)
      : ro.archived_at ? false
        : filter === "all" ? true
        : filter === "active" ? stage !== "paid" && stage !== "voided"
          : stage === filter;

  // Techs: cars still in their hands up top; ones they've handed to the advisor below.
  const techActive = current.filter(({ stage }) => stage === "write_up" || stage === "waiting" || stage === "in_shop").filter(({ ro }) => matchesSearch(ro));
  const techHandedOff = current.filter(({ stage }) => stage === "ready").filter(({ ro }) => matchesSearch(ro));
  const rows = isTechnician ? techActive : scoped.filter(passesFilter).filter(({ ro }) => matchesSearch(ro));
  // Lead tech: team cars with no tech on them yet, whatever the Mine/Team/All filter says.
  const unassignedTeamRows = isLead
    ? repairOrders.filter((ro) => !ro.archived_at && needsTech(ro))
        .map((ro) => ({ ro, stage: stageOfRo(ro) }))
        .filter(({ stage }) => stage === "write_up" || stage === "waiting" || stage === "in_shop")
    : [];

  const chips: Array<{ key: ListFilter; label: string }> = [
    { key: "active", label: "Active" },
    { key: "all", label: "All" },
    { key: "write_up", label: "Write-up" },
    { key: "waiting", label: "Waiting on customer" },
    { key: "in_shop", label: "In the shop" },
    { key: "ready", label: "Ready for you" },
    { key: "invoiced", label: "Invoiced · unpaid" },
    { key: "paid", label: "Paid" },
    { key: "archived", label: "Archived" },
  ];

  // Who has the car: shown to advisors/owners, and to a lead for their team.
  const showAssigned = !isTechnician || isLead;
  const assignedCell = (ro: RepairOrder) => {
    const techs = (ro.repair_order_technicians ?? []).map((row) => row.staff?.name).filter(Boolean) as string[];
    const team = ro.teams?.name;
    return (
      <td className="ro-cell-assigned" data-label="Assigned">
        {techs.length
          ? <strong>{techs.join(", ")}</strong>
          : <span className="assign-none">Unassigned</span>}
        {team && <small>{team}</small>}
      </td>
    );
  };
  const open = (ro: RepairOrder, stage: RoStage) => onOpen(ro.id, !isTechnician && (stage === "invoiced" || stage === "paid") ? "invoice" : "work_order");
  const vehicleName = (ro: RepairOrder) => [ro.vehicles?.year, ro.vehicles?.make, ro.vehicles?.model].filter(Boolean).join(" ") || "No vehicle";
  const concernOf = (ro: RepairOrder) => (ro.concern_lines ?? []).map((line) => line.concern).filter(Boolean)[0] || ro.customer_concern || "";

  const renderRow = ({ ro, stage }: { ro: RepairOrder; stage: RoStage }, handedOff = false) => {
    const pending = pendingRecommendationCount(ro.line_items ?? []);
    const progress = jobProgressCount(ro);
    const authorization = ro.latest_estimate_authorization;
    const decision = authorizationDecisionSummary(authorization, laterApprovedJobs(ro.line_items, ro.invoice_overrides));
    const stageText = isTechnician
      ? stage === "ready" ? "Sent to advisor" : stage === "waiting" ? "Waiting on customer OK" : RO_STAGE_LABEL[stage]
      : stage === "ready" ? "Ready for you" : zelleAwaitingConfirm(ro) ? "Zelle sent · confirm" : RO_STAGE_LABEL[stage];
    return (
      <tr
        key={ro.id}
        className={`ro-row${ro.archived_at ? " archived-row" : ""}${handedOff ? " handed-off" : ""}`}
        tabIndex={0}
        onClick={() => open(ro, stage)}
        onKeyDown={(event) => { if (event.key === "Enter") open(ro, stage); }}
        aria-label={`Open RO ${padRo(ro.ro_number)}`}
      >
        <td className="ro-cell-number" data-label="RO">#{padRo(ro.ro_number)}</td>
        <td className="ro-cell-vehicle" data-label="Vehicle">
          <strong>{vehicleName(ro)}</strong>
          {concernOf(ro) && <span className="ro-cell-concern">{concernOf(ro)}</span>}
        </td>
        <td className="ro-cell-customer" data-label="Customer">
          {ro.customers ? (
            isTechnician ? ro.customers.name : (
              <button className="table-link" onClick={(event) => { event.stopPropagation(); onOpenCustomer(ro.customers as Customer); }}>
                {ro.customers.name}
              </button>
            )
          ) : "—"}
        </td>
        <td className="ro-cell-stage" data-label="Stage">
          <div className="badge-row">
            <span className={`stage-pill stage-${!isTechnician && zelleAwaitingConfirm(ro) ? "zelle" : stage}`}>{stageText}</span>
            {ro.archived_at && <span className="badge archived">Archived</span>}
            {needsTech(ro) && !ro.archived_at && stage !== "invoiced" && stage !== "paid" && stage !== "voided" && (
              <span className="badge needs-tech">Needs a tech</span>
            )}
            {pending > 0 && !ro.archived_at && (
              <span className="badge recommendation">{isTechnician ? `${pending} sent for pricing` : `${pending} to price`}</span>
            )}
            {!ro.archived_at && (stage === "in_shop" || stage === "waiting") && (ro.line_items ?? []).some((item) => item.service_group_id && item.job_progress === "waiting_parts") && (
              <span className="badge waiting-parts">Waiting on parts</span>
            )}
          </div>
          {isTechnician && stage === "in_shop" && progress.total > 0 && (
            <div className="ro-progress" aria-label={`${progress.done} of ${progress.total} jobs done`}>
              <span className="ro-progress-bar"><span style={{ width: `${Math.round((progress.done / progress.total) * 100)}%` }} /></span>
              <small>{progress.done} of {progress.total} done</small>
            </div>
          )}
          {!isTechnician && (stage === "waiting" || stage === "in_shop") && decision.approved.length > 0 && (
            <small className="ro-cell-note approved">✓ Approved {money(Number(authorization?.approved_total || 0))}</small>
          )}
          {!isTechnician && (stage === "waiting" || stage === "in_shop") && decision.declined.length > 0 && (
            <small className="ro-cell-note declined">✕ Declined {compactDecisionTitles(decision.declined)}</small>
          )}
        </td>
        {showAssigned && assignedCell(ro)}
        {!isTechnician && <td className="ro-cell-total" data-label="Total">{money(repairOrderTotal(ro))}</td>}
        <td className="ro-cell-date" data-label="Opened">{new Date(ro.created_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</td>
      </tr>
    );
  };

  const head = (
    <thead>
      <tr>
        <th>RO</th>
        <th>Vehicle</th>
        <th>Customer</th>
        <th>Stage</th>
        {showAssigned && <th>Assigned</th>}
        {!isTechnician && <th className="ro-cell-total">Total</th>}
        <th>Opened</th>
      </tr>
    </thead>
  );

  return (
    <section className="ro-list-page">
      <div className="page-heading ro-list-heading">
        <h1>{isTechnician ? (techScope === "mine" ? "My jobs" : techScope === "team" ? "Team jobs" : "All jobs") : "Repair orders"}</h1>
        {canCreate && <button className="button primary" onClick={onNew}>+ New repair order</button>}
      </div>

      <div className="ro-list-bar">
      <div className="ro-list-tools">
        {techFilterFor && (
          <div className="segmented ro-scope" role="group" aria-label="Which jobs">
            <button type="button" className={techScope === "mine" ? "active" : ""} aria-pressed={techScope === "mine"} onClick={() => setTechScope("mine")}>Mine</button>
            {techFilterFor.teamId && <button type="button" className={techScope === "team" ? "active" : ""} aria-pressed={techScope === "team"} onClick={() => setTechScope("team")}>Team</button>}
            <button type="button" className={techScope === "all" ? "active" : ""} aria-pressed={techScope === "all"} onClick={() => setTechScope("all")}>All</button>
          </div>
        )}
        <input
          className="search-input"
          type="search"
          placeholder="Search name, phone, VIN, plate, RO…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>

      {!isTechnician && (
        <div className="stage-chips" role="group" aria-label="Show repair orders by stage">
          {chips.map((chip) => {
            const count = countOf(chip.key);
            if (count === 0 && chip.key !== "active" && chip.key !== "all" && chip.key !== filter) return null;
            return (
              <button
                key={chip.key}
                type="button"
                className={`stage-chip${filter === chip.key ? " active" : ""}${chip.key === "ready" && count > 0 ? " attention" : ""}`}
                aria-pressed={filter === chip.key}
                onClick={() => setFilter(chip.key)}
              >
                {chip.label} <span className="stage-chip-count">{count}</span>
              </button>
            );
          })}
        </div>
      )}
      </div>

      {isLead && unassignedTeamRows.length > 0 && !normalized && (
        <>
          <h2 className="ro-list-subhead needs-tech-head">Needs a tech <span className="stage-chip-count">{unassignedTeamRows.length}</span></h2>
          <p className="muted ro-list-hint">Your team&apos;s cars nobody is on yet. Open one and pick a tech under Dispatch.</p>
          <div className="panel ro-list-panel needs-tech-panel">
            <div className="table-wrap">
              <table className="ro-list-table">
                {head}
                <tbody>{unassignedTeamRows.map((row) => renderRow(row))}</tbody>
              </table>
            </div>
          </div>
          <h2 className="ro-list-subhead">{techScope === "mine" ? "My jobs" : techScope === "team" ? "All team jobs" : "All jobs"}</h2>
        </>
      )}

      <div className="panel ro-list-panel">
        <div className="table-wrap">
          <table className="ro-list-table">
            {head}
            <tbody>
              {rows.map((row) => renderRow(row))}
              {!rows.length && (
                <tr className="ro-empty">
                  <td colSpan={(isTechnician ? 5 : 6) + (showAssigned ? 1 : 0)} className="empty-state">
                    {normalized
                      ? "Nothing matches that search."
                      : isTechnician
                        ? techScope === "mine" ? "No cars assigned to you right now." : "No open jobs here right now."
                        : !repairOrders.length && canCreate && onSample ? (
                          <div className="first-ro">
                            <strong>No repair orders yet</strong>
                            <span>Start your first one, or open a filled-in sample to see how an RO is laid out. The sample isn&apos;t saved and doesn&apos;t use a free repair order.</span>
                            <div className="button-row">
                              <button type="button" className="button primary" onClick={onNew}>+ New repair order</button>
                              <button type="button" className="button secondary" onClick={onSample}>See a sample</button>
                            </div>
                          </div>
                        )
                        : filter === "active" ? "No active repair orders. Start one with New repair order." : "Nothing in this stage right now."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {isTechnician && techHandedOff.length > 0 && (
        <>
          <h2 className="ro-list-subhead">Sent to advisor</h2>
          <div className="panel ro-list-panel">
            <div className="table-wrap">
              <table className="ro-list-table">
                {head}
                <tbody>{techHandedOff.map((row) => renderRow(row, true))}</tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function RepairOrderEditor({
  user,
  ownerId,
  isTechnician,
  isAdvisor = false,
  leadTeamId = null,
  settings,
  customers,
  vehicles,
  initialRo,
  initialCustomerId,
  initialVehicleId,
  initialTab,
  initialDocMode,
  onDocModeChange,
  initialSend,
  onInitialSendShown,
  onInspection,
  onCancel,
  onSaved,
  onDelete,
  onBackgroundRefresh,
  repairOrders = [],
  sample = false,
}: {
  /** A new RO opened as a filled-in example to look around in. It can't be saved. */
  sample?: boolean;
  /** Every RO the signed-in user can see: used to show work this vehicle's customer declined before. */
  repairOrders?: RepairOrder[];
  /** Refresh the list behind the editor without reloading the editor (after a send or a hand-off). */
  onBackgroundRefresh?: () => void;
  /** Open the Send panel as soon as the editor shows (after Close & invoice). */
  initialSend?: "estimate" | "invoice" | null;
  onInitialSendShown?: () => void;
  user: User;
  ownerId: string;
  isTechnician: boolean;
  /** A service advisor who isn't an admin (pricing permissions apply). */
  isAdvisor?: boolean;
  /** Set when a lead tech is signed in: the team they lead (they can assign that team's techs). */
  leadTeamId?: string | null;
  settings: Settings;
  customers: Customer[];
  vehicles: Vehicle[];
  initialRo: RepairOrder | null;
  initialCustomerId: string;
  initialVehicleId: string;
  initialTab: WorkspaceTab;
  /** Which document the switcher starts on (Estimate / Repair Order / Invoice). */
  initialDocMode?: DocumentMode;
  onDocModeChange?: (mode: DocumentMode) => void;
  onInspection?: () => void;
  onCancel: () => void;
  onSaved: (id: string, tab: WorkspaceTab, previewMode?: DocumentMode, print?: boolean, openSend?: "estimate" | "invoice") => void;
  onDelete?: () => void;
}) {
  const canWrite = shopCanWrite(settings);
  const isSample = sample && !initialRo;
  const [sampleDraft] = useState(() => (isSample ? sampleRoDraft(settings) : null));
  const preselectedVehicle = vehicles.find((vehicle) => vehicle.id === initialVehicleId);
  const preselectedCustomerId = initialRo?.customer_id ?? initialCustomerId ?? preselectedVehicle?.customer_id ?? "";
  const preselectedVehicleId = initialRo?.vehicle_id ?? initialVehicleId ?? "";
  const [selectedCustomerId, setSelectedCustomerId] = useState(preselectedCustomerId);
  const [selectedVehicleId, setSelectedVehicleId] = useState(preselectedVehicleId);
  const [customerForm, setCustomerForm] = useState<CustomerForm>(() => {
    const customer = initialRo?.customers ?? customers.find((entry) => entry.id === preselectedCustomerId);
    if (sampleDraft) return sampleDraft.customerForm;
    return customer
      ? {
          name: customer.name ?? "",
          address_line_1: customer.address_line_1 ?? "",
          address_line_2: customer.address_line_2 ?? "",
          city: customer.city ?? "",
          state: customer.state ?? "TX",
          zip_code: customer.zip_code ?? "",
          phone: customer.phone ?? "",
          email: customer.email ?? "",
          notes: customer.notes ?? "",
        }
      : blankCustomer;
  });
  const [vehicleForm, setVehicleForm] = useState<VehicleForm>(() => {
    const vehicle = initialRo?.vehicles ?? vehicles.find((entry) => entry.id === preselectedVehicleId);
    if (sampleDraft) return sampleDraft.vehicleForm;
    return vehicle
      ? {
          year: vehicle.year?.toString() ?? "",
          make: vehicle.make ?? "",
          model: vehicle.model ?? "",
          trim: vehicle.trim ?? "",
          engine: vehicle.engine ?? "",
          vin: vehicle.vin ?? "",
          license_plate: vehicle.license_plate ?? "",
          plate_state: vehicle.plate_state ?? "TX",
          color: vehicle.color ?? "",
          notes: vehicle.notes ?? "",
          vin_data: vehicle.vin_data ?? null,
        }
      : blankVehicle;
  });
  const [invoiceOverrides, setInvoiceOverrides] = useState<InvoiceOverrides>(initialRo?.invoice_overrides ?? {});
  const [finalEditConfirmed, setFinalEditConfirmed] = useState(false);
  const [status, setStatus] = useState<"open" | "completed" | "voided">(initialRo?.status ?? "open");
  const [mileageIn, setMileageIn] = useState(initialRo?.mileage_in?.toString() ?? sampleDraft?.mileageIn ?? "");
  const [mileageOut, setMileageOut] = useState(initialRo?.mileage_out?.toString() ?? "");
  const [concern, setConcern] = useState(initialRo?.customer_concern ?? "");
  const [notes, setNotes] = useState(initialRo?.notes ?? "");
  const [paid] = useState(initialRo?.paid ?? false);
  const [taxRate, setTaxRate] = useState(Number(initialRo?.tax_rate ?? settings.sales_tax_rate));
  const [showTaxRate, setShowTaxRate] = useState(false);
  const [items, setItems] = useState<LineItem[]>(() =>
    initialRo?.line_items?.length
      ? initialRo.line_items.map((item, index) => ({ ...item, sort_order: index }))
      : sampleDraft?.items ?? []
  );
  // Concern lines (Line A, B, C…). A new RO starts with one empty line for the advisor's write-up.
  const [concernLines, setConcernLines] = useState<ConcernLine[]>(() =>
    initialRo
      ? [...(initialRo.concern_lines ?? [])].sort((a, b) => a.sort_order - b.sort_order)
      : sampleDraft?.concernLines ?? [{ id: crypto.randomUUID(), sort_order: 0, kind: "customer", concern: "", cause: "", correction: "" }]
  );
  // A newly added line gets the cursor in its first box.
  const [focusLineId, setFocusLineId] = useState<string | null>(null);
  useEffect(() => {
    if (!focusLineId) return;
    const box = document.querySelector<HTMLTextAreaElement>(`[data-line-text="${focusLineId}"]`);
    box?.focus();
    box?.scrollIntoView({ behavior: "smooth", block: "center" });
    setFocusLineId(null);
  }, [focusLineId]);
  // Private shop notes stay tucked away until someone adds one.
  const [openShopNotes, setOpenShopNotes] = useState<Set<string>>(() => new Set());
  const [openMedia, setOpenMedia] = useState<Set<string>>(() => new Set());
  // Whether this RO has a saved multipoint inspection that can go out with the estimate.
  // The RO's multipoint inspection, for the status card and for sending it with the estimate.
  const [inspectionSummary, setInspectionSummary] = useState<{ needs: number; watch: number; good: number; checked: number; total: number } | null>(null);
  const hasInspection = Boolean(inspectionSummary);
  useEffect(() => {
    if (!initialRo) return;
    let cancelled = false;
    void supabase.from("multipoint_inspections").select("id, data").eq("repair_order_id", initialRo.id).limit(1)
      .then(({ data }) => {
        if (cancelled) return;
        const row = (data ?? [])[0] as { data?: { items?: Record<string, { status?: string }> } } | undefined;
        const values = Object.values(row?.data?.items ?? {});
        if (!row || !values.length) { setInspectionSummary(null); return; }
        const count = (status: string) => values.filter((value) => value?.status === status).length;
        setInspectionSummary({
          needs: count("service"), watch: count("monitor"), good: count("good"),
          checked: values.filter((value) => value?.status).length, total: values.length,
        });
      });
    return () => { cancelled = true; };
  }, [initialRo]);
  void initialTab; void initialDocMode; void onDocModeChange;
  const [sendKind, setSendKind] = useState<"estimate" | "invoice" | null>(initialRo ? initialSend ?? null : null);
  useEffect(() => {
    if (initialSend) onInitialSendShown?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Customer, vehicle and visit details show as summary cards on a saved RO; Edit opens the forms.
  // The sample starts with them tucked away too, so the lines and jobs are what you see first.
  const [detailsOpen, setDetailsOpen] = useState(!initialRo && !isSample);
  // Dispatch picks on a brand-new RO, saved with it (an existing RO saves dispatch as you click).
  const [dispatchDraft, setDispatchDraft] = useState<DispatchDraft>({ teamId: null, techIds: [] });
  const [busy, setBusy] = useState(false);
  // ---- Unsaved changes ----
  // Everything Save writes, minus what saves the moment it's tapped (a job's shop-floor progress).
  const editSnapshot = {
    customer: selectedCustomerId, vehicle: selectedVehicleId, customerForm, vehicleForm,
    mileageIn, mileageOut, concern, notes, taxRate: Number(taxRate), invoiceOverrides,
    lines: concernLines.map((line) => ({ id: line.id, kind: line.kind, priority: line.priority ?? null, concern: line.concern ?? "", cause: line.cause ?? "", correction: line.correction ?? "" })),
    items: items.map((item) => ({ ...item, job_progress: undefined, sort_order: undefined })),
  };
  const [savedSnapshot, setSavedSnapshot] = useState(editSnapshot);
  const dirty = useMemo(() => JSON.stringify(editSnapshot) !== JSON.stringify(savedSnapshot),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedCustomerId, selectedVehicleId, customerForm, vehicleForm, mileageIn, mileageOut, concern, notes, taxRate, invoiceOverrides, concernLines, items, savedSnapshot]);
  // Poking around the sample shouldn't nag about unsaved changes: it can't be saved anyway.
  useUnsavedGuard(dirty && !isSample, initialRo ? "this repair order" : "this new repair order");
  const [vinBusy, setVinBusy] = useState(false);
  const vinPhotoRef = useRef<HTMLInputElement>(null);
  const vinVideoRef = useRef<HTMLVideoElement>(null);
  const [vinScannerOpen, setVinScannerOpen] = useState(false);
  const [message, setMessage] = useToastMessage();
  // The invoice view (paid toggle, billed lines) once the RO is closed or paid; the work view before.
  const workspaceTab: WorkspaceTab = !isTechnician && initialRo && (initialRo.status === "completed" || initialRo.paid) ? "invoice" : "work_order";
  // Technicians can price parts (if the shop allows it) but must never see or edit labor rate,
  // parts markup/cost, or shop profit figures — and can't restructure the RO (no adding
  // service jobs/fees/discounts/labor lines, no removing or deleting anything).
  const hideCostAndMargin = isTechnician;
  const partPriceEditable = !isTechnician || settings.techs_can_price;
  const canAddPartLine = !isTechnician || settings.techs_can_price;
  const canRestructureRo = !isTechnician;
  // Labor rate on a single line: owner and admins always; service advisors only if the shop allows it.
  const laborRateEditable = !isTechnician && (!isAdvisor || settings.advisors_can_change_labor_rate);

  useEffect(() => {
    if (!vinScannerOpen) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stream: MediaStream | undefined;
    let worker: { recognize: (image: HTMLCanvasElement) => Promise<{ data: { text: string } }>; terminate: () => Promise<unknown> } | undefined;

    async function startScanner() {
      setVinBusy(true);
      setMessage("Point the camera at the VIN. It will capture automatically when clear.");
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("Live camera scanning is not supported by this browser. Use Take VIN photo instead.");
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
        const video = vinVideoRef.current;
        if (!video || cancelled) return;
        video.srcObject = stream;
        await video.play();
        const { createWorker } = await import("tesseract.js");
        worker = await createWorker("eng");

        const scanFrame = async () => {
          if (cancelled || !video.videoWidth || !worker) return;
          const canvas = document.createElement("canvas");
          const scale = Math.min(1, 1280 / video.videoWidth);
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
          let vin: string | null = null;
          const BarcodeDetectorClass = (window as unknown as { BarcodeDetector?: new (options: { formats: string[] }) => { detect: (source: CanvasImageSource) => Promise<Array<{ rawValue: string }>> } }).BarcodeDetector;
          if (BarcodeDetectorClass) {
            const codes = await new BarcodeDetectorClass({ formats: ["code_39", "code_128", "qr_code"] }).detect(canvas);
            vin = extractVin(codes.map((code) => code.rawValue).join(" "));
          }
          if (!vin) vin = extractVin((await worker.recognize(canvas)).data.text);
          if (vin && !cancelled) {
            if (window.confirm(`VIN captured as ${vin}. Use and decode this VIN?`)) {
              setVehicleForm((current) => ({ ...current, vin }));
              await decodeVin(vin);
            } else {
              setMessage("VIN capture canceled. Nothing was changed.");
            }
            setVinScannerOpen(false);
            return;
          }
          timer = setTimeout(() => void scanFrame(), 900);
        };
        await scanFrame();
      } catch (caught) {
        setMessage(caught instanceof Error ? caught.message : "The live VIN scanner could not start.");
        setVinScannerOpen(false);
      }
    }

    void startScanner();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
      if (worker) void worker.terminate();
      setVinBusy(false);
    };
    // The scanner intentionally owns its camera/worker lifecycle only while the modal is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vinScannerOpen]);

  const selectableCustomers = useMemo(
    () => customers.filter((customer) => !customer.archived_at || customer.id === initialRo?.customer_id),
    [customers, initialRo?.customer_id]
  );

  const customerVehicles = useMemo(
    () => vehicles.filter((vehicle) => vehicle.customer_id === selectedCustomerId),
    [vehicles, selectedCustomerId]
  );

  // Pending technician requests aren't priced/approved yet, so they never count toward totals.
  const totals = useMemo(() => {
    return calculateLineItemTotals(items.filter((item) => !isPendingReview(item) && item.job_status !== "declined"), taxRate);
  }, [items, taxRate]);

  const currentAuthorization = initialRo?.latest_estimate_authorization;
  // Flips to true the moment an estimate goes out, so the banner and main button stop saying "Send estimate".
  const [estimateJustSent, setEstimateJustSent] = useState(false);
  const authorizationStatus = estimateJustSent ? "sent" : currentAuthorization?.status;

  // Has the customer opened the estimate / invoice link we emailed? (document_views; advisors only)
  const [docViews, setDocViews] = useState<DocumentView[]>([]);
  const [docViewsTick, setDocViewsTick] = useState(0);
  useEffect(() => {
    if (!initialRo || isTechnician) return;
    let live = true;
    const load = () => {
      void supabase.from("document_views").select("kind, sent_at, first_viewed_at, last_viewed_at, view_count")
        .eq("repair_order_id", initialRo.id)
        .then(({ data }) => { if (live && data) setDocViews(data as DocumentView[]); });
    };
    load();
    const onFocus = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("focus", onFocus);
    return () => { live = false; document.removeEventListener("visibilitychange", onFocus); window.removeEventListener("focus", onFocus); };
  }, [initialRo?.id, isTechnician, docViewsTick]);

  // ---- Two people on one RO ----
  // The editor remembers the RO's edit_version it loaded. Before saving it checks the database; if
  // someone else (or the customer answering the estimate) changed the RO in the meantime, it stops
  // and asks instead of overwriting. Our own instant writes (job Done, dispatch, hand-off, sending)
  // re-sync the number so they don't count as "someone else".
  const baseVersionRef = useRef<number>(Number(initialRo?.edit_version ?? 0));
  const [changedElsewhere, setChangedElsewhere] = useState<null | "notice" | "blocked">(null);
  const pendingSaveRef = useRef<null | (() => void)>(null);
  async function fetchEditVersion(): Promise<number | null> {
    if (!initialRo) return null;
    const { data } = await supabase.from("repair_orders").select("edit_version").eq("id", initialRo.id).maybeSingle();
    return data ? Number((data as { edit_version: number }).edit_version) : null;
  }
  async function syncEditVersion() {
    const version = await fetchEditVersion();
    if (version !== null) baseVersionRef.current = version;
  }
  useEffect(() => {
    if (!initialRo) return;
    let cancelled = false;
    const check = async () => {
      const version = await fetchEditVersion();
      if (!cancelled && version !== null && version !== baseVersionRef.current) {
        setChangedElsewhere((current) => current ?? "notice");
      }
    };
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void check(); }, 20000);
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener("focus", onFocus); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialRo?.id]);
  function reloadFromServer() {
    if (!initialRo) return;
    setChangedElsewhere(null);
    onSaved(initialRo.id, workspaceTab);
  }
  const currentDecisions = currentAuthorization?.line_decisions ?? {};
  const hasCustomerAuthorizationResponse = hasAuthorizationResponse(currentAuthorization);
  const currentDecisionSummary = useMemo(
    () => authorizationDecisionSummary(currentAuthorization, laterApprovedJobs(items, invoiceOverrides)),
    [currentAuthorization, items, invoiceOverrides]
  );
  const invoiceItems = useMemo(
    () => authorizedLineItems(items, currentAuthorization, invoiceOverrides),
    [items, currentAuthorization, invoiceOverrides]
  );
  const invoiceTotals = useMemo(
    () => calculateLineItemTotals(invoiceItems, taxRate),
    [invoiceItems, taxRate]
  );
  // Once any job on the RO is approved or declined, the estimate sidebar and profit box count
  // approved work only (fees/discounts ride along once something is approved). Unanswered
  // jobs stay out until they're approved. The full estimate is still shown underneath.
  const approvedOnly = useMemo(() => {
    const grouped = items.filter((item) => item.service_group_id && !isPendingReview(item));
    const isApproved = (item: LineItem) =>
      item.job_status === "authorized"
      || currentDecisions[item.service_group_id as string] === "approved"
      || Boolean(invoiceOverrides[item.service_group_id as string]);
    const anyDecided = grouped.some((item) =>
      isApproved(item) || item.job_status === "declined" || currentDecisions[item.service_group_id as string] === "declined");
    const anyUndecided = grouped.some((item) => !isApproved(item) && item.job_status !== "declined");
    const anyDeclined = grouped.some((item) => item.job_status === "declined" || currentDecisions[item.service_group_id as string] === "declined");
    const active = anyDecided && (anyUndecided || anyDeclined);
    const hasApproved = grouped.some(isApproved);
    const approvedItems = items.filter((item) =>
      !isPendingReview(item) && item.job_status !== "declined"
      && (item.service_group_id ? isApproved(item) : hasApproved));
    return { active, items: approvedItems, totals: calculateLineItemTotals(approvedItems, taxRate) };
  }, [items, currentDecisions, invoiceOverrides, taxRate]);
  const displayedTotals = workspaceTab === "invoice" ? invoiceTotals : approvedOnly.active ? approvedOnly.totals : totals;
  const profitItems = workspaceTab !== "invoice" && approvedOnly.active ? approvedOnly.items : invoiceItems;
  const authorizationOverage = hasCustomerAuthorizationResponse
    ? invoiceTotals.total - Number(currentAuthorization?.approved_total || 0)
    : 0;

  const profitSummary = useMemo(() => {
    const revenue = profitItems.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
    const cost = profitItems.reduce((sum, item) => sum + (item.item_type === "part" ? item.quantity * Number(item.unit_cost || 0) : 0), 0);
    const profit = revenue - cost;
    const partItems = profitItems.filter((item) => item.item_type === "part");
    const partsRevenue = partItems.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
    const partsProfit = partsRevenue - cost;
    const partsMissingCost = partItems.filter((item) => !Number(item.unit_cost || 0)).length;
    return {
      revenue,
      cost,
      profit,
      margin: revenue !== 0 ? (profit / revenue) * 100 : 0,
      hasParts: partItems.length > 0,
      partsRevenue,
      partsProfit,
      partsMargin: partsRevenue !== 0 ? (partsProfit / partsRevenue) * 100 : 0,
      partsMissingCost,
      usesAuthorization: hasCustomerAuthorizationResponse,
      approvedOnly: workspaceTab !== "invoice" && approvedOnly.active
    };
  }, [hasCustomerAuthorizationResponse, profitItems, workspaceTab, approvedOnly.active]);

  const serviceGroups = useMemo(() => {
    const grouped = new Map<string, LineItem[]>();
    for (const item of items) {
      if (!item.service_group_id) continue;
      const groupItems = grouped.get(item.service_group_id) ?? [];
      groupItems.push(item);
      grouped.set(item.service_group_id, groupItems);
    }
    return [...grouped.entries()].map(([id, groupItems]) => ({ id, items: groupItems }));
  }, [items]);
  const ungroupedItems = useMemo(() => items.filter((item) => !item.service_group_id), [items]);

  function chooseCustomer(id: string) {
    setSelectedCustomerId(id);
    setSelectedVehicleId("");
    setVehicleForm(blankVehicle);

    if (!id) {
      setCustomerForm(blankCustomer);
      return;
    }

    const customer = customers.find((entry) => entry.id === id);
    if (!customer) return;
    setCustomerForm({
      name: customer.name ?? "",
      address_line_1: customer.address_line_1 ?? "",
      address_line_2: customer.address_line_2 ?? "",
      city: customer.city ?? "",
      state: customer.state ?? "TX",
      zip_code: customer.zip_code ?? "",
      phone: customer.phone ?? "",
      email: customer.email ?? "",
      notes: customer.notes ?? "",
    });
  }

  function chooseVehicle(id: string) {
    setSelectedVehicleId(id);
    if (!id) {
      setVehicleForm(blankVehicle);
      return;
    }

    const vehicle = vehicles.find((entry) => entry.id === id);
    if (!vehicle) return;
    setVehicleForm({
      year: vehicle.year?.toString() ?? "",
      make: vehicle.make ?? "",
      model: vehicle.model ?? "",
      trim: vehicle.trim ?? "",
      engine: vehicle.engine ?? "",
      vin: vehicle.vin ?? "",
      license_plate: vehicle.license_plate ?? "",
      plate_state: vehicle.plate_state ?? "TX",
      color: vehicle.color ?? "",
      notes: vehicle.notes ?? "",
      vin_data: vehicle.vin_data ?? null,
    });
  }

  function addItem(type: ItemType, groupId: string | null = null) {
    setItems((current) => {
      const groupedItem = groupId ? current.find((item) => item.service_group_id === groupId) : null;
      return [...current, emptyLine(type, settings, current.length, groupedItem ? jobFieldsOf(groupedItem) : NO_JOB)];
    });
  }

  function overrideInvoiceJob(groupId: string) {
    if (!window.confirm("Override the estimate decision and include this job on the final invoice? Only continue if the customer separately authorized this work. The original signed estimate will be preserved.")) return;
    const note = window.prompt("Record the additional authorization (this note prints on the invoice; for example: customer approved by text on Sept 19):");
    if (!note?.trim()) return;
    setInvoiceOverrides((current) => ({ ...current, [groupId]: {
      note: note.trim(), recorded_at: new Date().toISOString(), recorded_by: user.id,
    } }));
    setMessage("Additional authorization recorded. Save Changes to update the invoice.");
  }

  // Jobs added while writing up a new RO are authorized at drop-off; jobs added later need the
  // customer's approval. A technician's job is always a request for the advisor to review.
  // - A technician's job is always a request for the advisor to review.
  // - A recommended repair always needs the customer's approval — that's the point of recommending it.
  // - Otherwise, jobs added while writing up a new RO were approved at drop-off; later ones need approval.
  // - A customer request ("do my brakes") is something they already asked for: Approved.
  // - A customer concern ("it's grinding") gets diagnosed and priced first: Needs customer OK.
  function defaultJobStatus(lineKind: LineKind | undefined): JobStatus {
    if (isTechnician) return "pending_review";
    if (lineKind === "inspection" || lineKind === "customer") return "needs_approval";
    if (lineKind === "request") return "authorized";
    return initialRo ? "needs_approval" : "authorized";
  }

  function addServiceJob(concernLineId: string | null, lineKind?: LineKind) {
    const kind = lineKind ?? concernLines.find((line) => line.id === concernLineId)?.kind;
    const groupId = crypto.randomUUID();
    setItems((current) => [
      ...current,
      emptyLine("labor", settings, current.length, {
        ...NO_JOB,
        service_group_id: groupId,
        service_group_title: "",
        concern_line_id: concernLineId,
        job_status: defaultJobStatus(kind),
      }),
    ]);
  }

  // ---- Canned jobs ----
  const [cannedJobs, setCannedJobs] = useState<CannedJob[]>([]);
  useEffect(() => {
    if (isTechnician) return; // techs never see part costs, so canned jobs are an advisor tool
    let cancelled = false;
    void supabase.from("canned_jobs").select("id, owner_id, name, items, updated_at").eq("owner_id", ownerId).order("name")
      .then(({ data }) => { if (!cancelled) setCannedJobs((data ?? []) as CannedJob[]); });
    return () => { cancelled = true; };
  }, [ownerId, isTechnician]);

  /** Drop a canned job onto a line: today's labor rate and parts pricing, the saved hours and costs. */
  function addCannedJob(concernLineId: string | null, canned: Pick<CannedJob, "name" | "items">, kindOverride?: LineKind, quiet = false) {
    const kind = kindOverride ?? concernLines.find((line) => line.id === concernLineId)?.kind;
    const groupId = crypto.randomUUID();
    const job: JobFields = {
      ...NO_JOB,
      service_group_id: groupId,
      service_group_title: canned.name,
      concern_line_id: concernLineId,
      job_status: defaultJobStatus(kind),
    };
    setItems((current) => {
      const added = (canned.items.length ? canned.items : [{ item_type: "labor", description: "", quantity: 1, unit_cost: null, unit_price: 0, taxable: false } as CannedItem])
        .map((saved, index) => {
          const line = emptyLine(saved.item_type, settings, current.length + index, job);
          const next: LineItem = { ...line, description: saved.description ?? "", quantity: Number(saved.quantity) || 1, taxable: Boolean(saved.taxable) };
          if (saved.item_type === "part") {
            const cost = Number(saved.unit_cost ?? 0);
            next.unit_cost = cost;
            if (saved.price_manual) {
              next.price_manual = true;
              next.unit_price = Number(saved.unit_price) || 0;
              next.markup_percent = cost > 0 ? roundCents(((next.unit_price / cost) - 1) * 100) : null;
            } else {
              next.markup_percent = shopPartMarkup(cost, settings);
              next.unit_price = roundCents(cost * (1 + Number(next.markup_percent || 0) / 100));
            }
          } else if (saved.item_type === "fee" || saved.item_type === "discount") {
            next.unit_price = Number(saved.unit_price) || 0;
          }
          return next;
        });
      return [...current, ...added];
    });
    if (!quiet) notify(`Added "${canned.name}". Check the hours and parts, then send it.`, "success");
  }

  // ---- Declined work from earlier visits on this vehicle ----
  const [dismissedDeclined, setDismissedDeclined] = useState<string[]>([]);
  /**
   * Lines folded shut on screen (not saved). On a computer every line starts open. On a phone an
   * RO with several lines starts folded, so the whole RO fits on a screen or two. Either way the
   * folds you set are kept while you stay on this RO, including across a save.
   */
  const [collapsedLines, setCollapsedLines] = useState<string[]>(() => {
    if (!initialRo) return [];
    if (lineFoldMemory?.roId === initialRo.id) return lineFoldMemory.collapsed;
    const savedLines = initialRo.concern_lines ?? [];
    const onPhone = typeof window !== "undefined" && window.matchMedia("(max-width: 640px)").matches;
    return onPhone && savedLines.length > 1 ? savedLines.map((line) => line.id) : [];
  });
  useEffect(() => {
    if (initialRo) lineFoldMemory = { roId: initialRo.id, collapsed: collapsedLines };
  }, [initialRo, collapsedLines]);
  const declinedWork = useMemo(() => (isTechnician ? [] : declinedWorkFor(repairOrders, selectedVehicleId, {
    id: initialRo?.id,
    createdAt: initialRo?.created_at,
    titles: items.filter((item) => item.service_group_id).map((item) => item.service_group_title ?? ""),
  })).filter((job) => !dismissedDeclined.includes(job.key)), [isTechnician, repairOrders, selectedVehicleId, initialRo?.id, initialRo?.created_at, items, dismissedDeclined]);

  /** Bring a declined job back as its own recommendation line, same priority, today's pricing. */
  function addDeclinedJob(job: DeclinedJob) {
    const lineId = crypto.randomUUID();
    const isBlank = (line: ConcernLine) => !line.concern?.trim() && !line.cause?.trim() && !line.correction?.trim() && !line.priority
      && !items.some((item) => item.concern_line_id === line.id)
      && !(initialRo?.concern_lines ?? []).some((saved) => saved.id === line.id);
    setConcernLines((current) => {
      const added: ConcernLine = { id: lineId, sort_order: current.length, kind: "inspection", priority: job.priority, concern: job.title, cause: "", correction: "" };
      // The empty "Line A" a new RO starts with shouldn't stay behind as a blank line.
      return [...current.filter((line) => !isBlank(line)), added].map((line, order) => ({ ...line, sort_order: order }));
    });
    addCannedJob(lineId, { name: job.title, items: cannedItemsFrom(job.items) }, "inspection", true);
    setDismissedDeclined((current) => [...current, job.key]);
    notify(`Added "${job.title}" from RO #${padRo(job.roNumber)}. It's marked Needs customer OK.`, "success");
  }

  async function saveAsCannedJob(groupId: string) {
    const groupItems = items.filter((item) => item.service_group_id === groupId);
    if (!groupItems.length) return;
    const suggested = groupItems[0].service_group_title?.trim() || "";
    const name = window.prompt("Name this canned job (you'll pick it by this name on any RO):", suggested)?.trim();
    if (!name) return;
    const existing = cannedJobs.find((job) => job.name.trim().toLowerCase() === name.toLowerCase());
    if (existing && !window.confirm(`You already have a canned job called "${existing.name}". Replace it with this one?`)) return;
    const payload = { owner_id: ownerId, name, items: cannedItemsFrom(groupItems), updated_at: new Date().toISOString() };
    const { data, error: cannedError } = existing
      ? await supabase.from("canned_jobs").update(payload).eq("id", existing.id).select("id, owner_id, name, items, updated_at").single()
      : await supabase.from("canned_jobs").insert(payload).select("id, owner_id, name, items, updated_at").single();
    if (cannedError || !data) { setMessage(`Couldn't save the canned job: ${cannedError?.message ?? "unknown error"}`); return; }
    const saved = data as CannedJob;
    setCannedJobs((current) => [...current.filter((job) => job.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name)));
    notify(`Saved "${saved.name}" as a canned job.`, "success");
  }

  function addConcernLine(kind: "request" | "customer") {
    const id = crypto.randomUUID();
    setConcernLines((current) => [
      ...current,
      { id, sort_order: current.length, kind, concern: "", cause: "", correction: "" },
    ]);
    setFocusLineId(id);
  }

  // One line per finding: "+ Recommend repair" starts a technician recommendation line with its
  // job already created, and puts the cursor in the recommendation box.
  function addRecommendation() {
    const id = crypto.randomUUID();
    setConcernLines((current) => [
      ...current,
      { id, sort_order: current.length, kind: "inspection", concern: "", cause: "", correction: "" },
    ]);
    addServiceJob(id, "inspection");
    setFocusLineId(id);
  }

  function setLinePriority(id: string, priority: LinePriority | null) {
    setConcernLines((current) => current.map((line) => (line.id === id ? { ...line, priority } : line)));
  }

  /** Move a line up (-1) or down (+1); letters (A, B, C…) follow the new order. */
  function moveConcernLine(id: string, delta: -1 | 1) {
    setConcernLines((current) => {
      const index = current.findIndex((line) => line.id === id);
      const target = index + delta;
      if (index === -1 || target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next.map((line, order) => ({ ...line, sort_order: order }));
    });
  }

  function setLineKind(id: string, kind: LineKind) {
    setConcernLines((current) => current.map((line) => (line.id === id ? { ...line, kind } : line)));
  }

  function updateConcernLine(id: string, field: "concern" | "cause" | "correction", value: string) {
    const line = concernLines.find((entry) => entry.id === id);
    setConcernLines((current) => current.map((entry) => (entry.id === id ? { ...entry, [field]: value } : entry)));
    // On a recommendation, the job's name follows what you type until you change the name yourself.
    if (line?.kind === "inspection" && field === "concern") {
      const previous = (line.concern ?? "").trim();
      setItems((current) => current.map((item) =>
        item.concern_line_id === id && item.service_group_id
          && (!item.service_group_title?.trim() || item.service_group_title.trim() === previous)
          ? { ...item, service_group_title: value.trim() ? value : "" }
          : item
      ));
    }
  }

  async function deleteConcernLine(id: string) {
    const lineJobs = [...new Set(items.filter((item) => item.concern_line_id === id && item.service_group_id).map((item) => item.service_group_id as string))];
    if (!window.confirm(lineJobs.length
      ? `Delete this line and its ${lineJobs.length} job${lineJobs.length === 1 ? "" : "s"} (with any attached photos)?`
      : "Delete this line?")) return;
    for (const groupId of lineJobs) await deleteJobPhotos(groupId);
    setItems((current) => current.filter((item) => item.concern_line_id !== id));
    setConcernLines((current) => current.filter((line) => line.id !== id));
  }

  // ---- Shop-floor progress and "work complete" ----
  const [workCompleteAt, setWorkCompleteAt] = useState<string | null>(initialRo?.work_complete_at ?? null);
  /** A job the shop may work on: approved at write-up, by the customer, or separately authorized. */
  function isJobWorkable(groupId: string, status: JobStatus) {
    if (status === "pending_review" || status === "declined") return false;
    return status === "authorized" || currentDecisions[groupId] === "approved" || Boolean(invoiceOverrides[groupId]);
  }

  async function setJobProgress(groupId: string, progress: JobProgress) {
    const first = items.find((item) => item.service_group_id === groupId);
    const line = concernLines.find((entry) => entry.id === first?.concern_line_id);
    if (progress === "done" && line && !line.correction?.trim()) {
      setMessage("Write the Correction (what was done) on this line before marking the job Done.");
      focusProblem(`[data-line-correction="${line.id}"]`);
      return;
    }
    setItems((current) => current.map((item) => (item.service_group_id === groupId ? { ...item, job_progress: progress } : item)));
    if (progress !== "done") setWorkCompleteAt(null);
    // A job that's already saved updates right away; a new one saves with the RO.
    if (!initialRo || !first || !(initialRo.line_items ?? []).some((entry) => entry.id === first.id)) return;
    const savedLine = line && (initialRo.concern_lines ?? []).some((entry) => entry.id === line.id) ? line : null;
    const [jobResult, lineResult] = await Promise.all([
      supabase.from("line_items").update({ job_progress: progress }).eq("repair_order_id", initialRo.id).eq("service_group_id", groupId),
      progress === "done" && savedLine
        ? supabase.from("concern_lines").update({ correction: savedLine.correction }).eq("id", savedLine.id)
        : Promise.resolve({ error: null }),
    ]);
    const failed = jobResult.error || lineResult.error;
    if (failed) { setMessage(`Couldn't save the job status: ${failed.message}`); return; }
    if (progress === "done" && savedLine) {
      const savedCorrection = savedLine.correction ?? "";
      setSavedSnapshot((current) => ({ ...current, lines: current.lines.map((entry) => (entry.id === savedLine.id ? { ...entry, correction: savedCorrection } : entry)) }));
    }
    toastList = toastList.filter((toast) => toast.kind !== "error"); emitToasts();
    // Marking the last approved job Done moves the RO to "Ready for advisor" on its own (a database
    // rule does it, and alerts the advisor). Pick that up here so the screen matches.
    const { data: roNow } = await supabase.from("repair_orders").select("work_complete_at").eq("id", initialRo.id).maybeSingle();
    const completeAt = (roNow as { work_complete_at: string | null } | null)?.work_complete_at ?? null;
    if (completeAt && !workCompleteAt) {
      setMessage(isTechnician ? "All approved work is done — sent to the advisor." : "All approved work is done — ready for advisor.");
      onBackgroundRefresh?.();
    }
    setWorkCompleteAt(completeAt);
    void syncEditVersion();
  }

  async function markWorkComplete(complete: boolean) {
    if (!initialRo) return;
    if (complete) {
      const groups = new Map<string, LineItem>();
      for (const item of items) if (item.service_group_id && !groups.has(item.service_group_id)) groups.set(item.service_group_id, item);
      const workable = [...groups.entries()].filter(([id, item]) => isJobWorkable(id, item.job_status ?? "needs_approval"));
      if (!workable.length) {
        setMessage("There's no approved work on this RO yet.");
        return;
      }
      const open = workable.filter(([, item]) => (item.job_progress ?? "not_started") !== "done");
      if (open.length) {
        setMessage(`${open.length} approved job${open.length === 1 ? " isn't" : "s aren't"} marked Done yet.`);
        focusProblem(`[data-job-title="${open[0][0]}"]`);
        return;
      }
    }
    const doneText = complete
      ? (isTechnician ? "Sent to the advisor." : "Marked ready for advisor.")
      : (isTechnician ? "Taken back. It's yours to finish." : "Sent back to the shop.");
    const handOff = async () => {
      const { error } = await supabase.rpc("mark_work_complete", { p_ro: initialRo.id, p_complete: complete });
      if (error) { setMessage(error.message); return false; }
      setWorkCompleteAt(complete ? new Date().toISOString() : null);
      await syncEditVersion();
      return true;
    };
    if (complete) {
      // Save everything first (notes, cause, correction, hours) so nothing typed is lost in the hand-off.
      await save(undefined, false, { afterWrite: handOff, doneMessage: doneText });
      return;
    }
    if (!(await handOff())) return;
    onBackgroundRefresh?.();
    setMessage(doneText);
  }

  function setJobStatus(groupId: string, jobStatus: JobStatus) {
    setItems((current) => current.map((item) => (item.service_group_id === groupId ? { ...item, job_status: jobStatus } : item)));
  }

  function updateServiceJob(groupId: string, field: "service_group_title" | "job_note" | "internal_notes", value: string) {
    setItems((current) => current.map((item) =>
      item.service_group_id === groupId ? { ...item, [field]: value } : item
    ));
  }

  async function deleteServiceJob(groupId: string) {
    if (!window.confirm("Delete this job and its attached photos?")) return;
    await deleteJobPhotos(groupId);
    setItems((current) => current.filter((item) => item.service_group_id !== groupId));
  }

  async function deleteJobPhotos(groupId: string) {
    if (initialRo) {
      const { data } = await supabase.from("estimate_photos").select("storage_path")
        .eq("repair_order_id", initialRo.id).eq("service_group_id", groupId);
      const paths = (data ?? []).map((photo) => photo.storage_path as string);
      if (paths.length) await supabase.storage.from("estimate-photos").remove(paths);
      await supabase.from("estimate_photos").delete().eq("repair_order_id", initialRo.id).eq("service_group_id", groupId);
    }
  }

  function changeItem(id: string, field: keyof LineItem, rawValue: string | boolean | number) {
    setItems((current) =>
      current.map((item) => {
        if (item.id !== id) return item;
        const next = { ...item };

        if (field === "item_type") {
          return emptyLine(rawValue as ItemType, settings, item.sort_order, jobFieldsOf(item));
        }

        if (field === "description") next.description = String(rawValue);
        if (field === "taxable") next.taxable = Boolean(rawValue);
        if (field === "quantity") next.quantity = Number(rawValue) || 0;
        if (field === "unit_cost") next.unit_cost = Number(rawValue) || 0;
        if (field === "markup_percent") next.markup_percent = Number(rawValue) || 0;
        if (field === "unit_price") {
          const entered = Number(rawValue) || 0;
          next.unit_price = next.item_type === "discount" ? -Math.abs(entered) : entered;
        }

        if (next.item_type === "part") {
          const cost = Number(next.unit_cost || 0);
          if (field === "unit_cost") {
            // Shop pricing (flat or matrix) fills the markup unless someone priced this line by hand.
            if (!next.price_manual) next.markup_percent = shopPartMarkup(cost, settings);
            next.unit_price = roundCents(cost * (1 + Number(next.markup_percent || 0) / 100));
          }
          if (field === "markup_percent") {
            next.price_manual = true;
            next.unit_price = roundCents(cost * (1 + Number(next.markup_percent || 0) / 100));
          }
          if (field === "unit_price") {
            next.price_manual = true;
            if (cost > 0) next.markup_percent = roundCents((next.unit_price / cost - 1) * 100);
          }
          if (field === "price_manual" && !rawValue) {
            // "Use shop pricing": back to the flat markup or matrix for this cost.
            next.price_manual = false;
            next.markup_percent = shopPartMarkup(cost, settings);
            next.unit_price = roundCents(cost * (1 + next.markup_percent / 100));
          }
        }

        return next;
      })
    );
  }

  async function decodeVin(vinOverride?: string) {
    const vin = (vinOverride ?? vehicleForm.vin).trim().toUpperCase();
    if (vin.length < 8) {
      setMessage("Enter a VIN before decoding.");
      return;
    }

    setVinBusy(true);
    setMessage("");
    try {
      const response = await fetch(
        `https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValuesExtended/${encodeURIComponent(vin)}?format=json`
      );
      if (!response.ok) throw new Error("VIN decoder did not respond.");
      const body = (await response.json()) as { Results?: Array<Record<string, string>> };
      const decoded = body.Results?.[0];
      if (!decoded) throw new Error("No VIN result was returned.");

      const engineParts = [
        decoded.DisplacementL && Number.isFinite(Number(decoded.DisplacementL)) ? `${Number(decoded.DisplacementL).toFixed(1)}L` : "",
        decoded.EngineCylinders ? `${decoded.EngineCylinders} cyl` : "",
        decoded.EngineModel || "",
      ].filter(Boolean);

      setVehicleForm((current) => ({
        ...current,
        vin,
        year: decoded.ModelYear || current.year,
        make: decoded.Make || current.make,
        model: decoded.Model || current.model,
        trim: decoded.Trim || decoded.Series || current.trim,
        engine: engineParts.join(" ") || current.engine,
        vin_data: decoded,
      }));
      notify("VIN decoded. Check the vehicle details, then save.", "success");
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "VIN decoding failed.");
    } finally {
      setVinBusy(false);
    }
  }

  async function scanVinPhoto(file?: File) {
    if (!file) return;
    setVinBusy(true);
    setMessage("Reading VIN from photo…");
    try {
      let detected = "";
      const BarcodeDetectorClass = (window as unknown as { BarcodeDetector?: new (options: { formats: string[] }) => { detect: (source: ImageBitmap) => Promise<Array<{ rawValue: string }>> } }).BarcodeDetector;
      if (BarcodeDetectorClass) {
        const bitmap = await createImageBitmap(file);
        const codes = await new BarcodeDetectorClass({ formats: ["code_39", "code_128", "qr_code"] }).detect(bitmap);
        bitmap.close();
        detected = codes.map((code) => code.rawValue).join(" ");
      }
      if (!/[A-HJ-NPR-Z0-9]{17}/i.test(detected)) {
        const { createWorker } = await import("tesseract.js");
        const worker = await createWorker("eng");
        const result = await worker.recognize(file);
        await worker.terminate();
        detected = result.data.text;
      }
      const vin = extractVin(detected);
      if (!vin) throw new Error("I couldn't find a clear 17-character VIN. Try a closer, straight-on photo with good light.");
      if (!window.confirm(`VIN read as ${vin}. Use and decode this VIN?`)) {
        setMessage("VIN scan canceled. Nothing was changed.");
        return;
      }
      setVehicleForm((current) => ({ ...current, vin }));
      await decodeVin(vin);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "VIN photo could not be read.");
    } finally {
      setVinBusy(false);
      if (vinPhotoRef.current) vinPhotoRef.current.value = "";
    }
  }

  async function save(
    previewMode?: DocumentMode,
    print = false,
    options: {
      status?: "open" | "completed"; openSend?: "estimate" | "invoice"; doneMessage?: string;
      /** Runs after everything is written, before the editor reloads (e.g. the hand-off to the advisor). */
      afterWrite?: () => Promise<boolean>;
      /** Save even though someone else changed the RO since it was opened. */
      overrideConflict?: boolean;
      /** Mark paid / unpaid in the same save (the sidebar's Payment switch). */
      paid?: boolean;
    } = {}
  ) {
    if (initialRo && canWrite && !options.overrideConflict) {
      const version = await fetchEditVersion();
      if (version !== null && version !== baseVersionRef.current) {
        pendingSaveRef.current = () => void save(previewMode, print, { ...options, overrideConflict: true });
        setChangedElsewhere("blocked");
        return;
      }
    }
    setChangedElsewhere(null);
    if (isSample) { notify("The sample can't be saved. Close it and start your own with + New repair order.", "info"); return; }
    if (!canWrite) {
      setMessage(
        initialRo
          ? "This shop's access is read-only right now — go to Settings to resolve billing before saving changes."
          : "You've used all this shop's free repair orders. Go to Settings → Billing to subscribe and keep creating new ones."
      );
      return;
    }
    // Only warn about overriding a final invoice when its charges actually changed — marking it paid,
    // adding miles out or fixing a note shouldn't need that scary prompt.
    const chargesKey = (list: LineItem[], rate: number) => JSON.stringify([Number(rate), [...list]
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((item) => [item.id, item.item_type, item.description, Number(item.quantity), Number(item.unit_price), Boolean(item.taxable), item.job_status])]);
    const chargesChanged = Boolean(initialRo) && chargesKey(items, taxRate) !== chargesKey(initialRo?.line_items ?? [], Number(initialRo?.tax_rate ?? 0));
    if ((initialRo?.status === "completed" || initialRo?.paid) && chargesChanged && !finalEditConfirmed && !options.status) {
      if (!window.confirm("Override this final invoice and save changes? This updates its charges and totals. The original customer estimate approval will remain unchanged.")) return;
      setFinalEditConfirmed(true);
    }
    if (!customerForm.name.trim()) {
      setMessage("Customer name is required.");
      setDetailsOpen(true);
      focusProblem('[data-field="customer-name"]');
      return;
    }
    if (!vehicleForm.year.trim() && !vehicleForm.make.trim() && !vehicleForm.model.trim()) {
      setMessage("Enter at least the vehicle year, make, or model.");
      setDetailsOpen(true);
      focusProblem('[data-field="vehicle-year"]');
      return;
    }
    {
      const milesIn = parseMiles(mileageIn);
      const milesOut = parseMiles(mileageOut);
      const closing = options.status === "completed";
      const mileageProblem = (text: string, field: "mileage-in" | "mileage-out") => {
        setMessage(text);
        if (field === "mileage-in") setDetailsOpen(true);
        focusProblem(`[data-field="${field}"]`);
      };
      if (Number.isNaN(milesIn)) return mileageProblem("Mileage in should be a whole number, like 45120.", "mileage-in");
      if (Number.isNaN(milesOut)) return mileageProblem("Mileage out should be a whole number, like 45130.", "mileage-out");
      if (settings.require_mileage && milesIn === null && (!initialRo || closing)) {
        return mileageProblem(initialRo ? "Enter the mileage in before closing this RO." : "Enter the mileage in to open this RO.", "mileage-in");
      }
      if (settings.require_mileage && closing && milesOut === null) {
        return mileageProblem("Enter the mileage out before closing this RO.", "mileage-out");
      }
      if (milesIn !== null && milesOut !== null && milesOut < milesIn) {
        return mileageProblem(`Mileage out (${milesOut.toLocaleString()}) can't be lower than mileage in (${milesIn.toLocaleString()}).`, "mileage-out");
      }
    }
    // A write-up can be just concerns (jobs come after the tech inspects), so charge lines are optional
    // as long as there's at least one concern or job.
    const hasConcern = concernLines.some((line) => Boolean(line.concern?.trim()));
    if (!items.length && !hasConcern) {
      setMessage("Write at least one customer request or concern, or add a job.");
      focusProblem("[data-line-text]");
      return;
    }
    const untitledJob = items.find((item) => item.service_group_id && !item.service_group_title?.trim());
    if (untitledJob) {
      setMessage("Every job needs a name (the Job box at the top of the job).");
      focusProblem(`[data-job-title="${untitledJob.service_group_id}"]`);
      return;
    }
    // Labor left blank takes the job's name, the way a dealer op reads ("Replace front pads and rotors").
    const preparedItems = items.map((item) =>
      item.item_type === "labor" && !item.description.trim() && item.service_group_title?.trim()
        ? { ...item, description: item.service_group_title.trim() }
        : item
    );
    const missingDescription = preparedItems.find((item) => !item.description.trim());
    if (missingDescription) {
      const where = missingDescription.service_group_id
        ? `the "${missingDescription.service_group_title?.trim() || "untitled"}" job`
        : "Fees & Discounts";
      setMessage(`A ${missingDescription.item_type} line in ${where} needs a description (the box next to Hours/Qty).`);
      focusProblem(`[data-line-desc="${missingDescription.id}"]`);
      return;
    }

    setBusy(true);
    setMessage("");

    try {
      const customerPayload = {
        owner_id: ownerId,
        name: customerForm.name.trim(),
        address_line_1: valueOrNull(customerForm.address_line_1),
        address_line_2: valueOrNull(customerForm.address_line_2),
        city: valueOrNull(customerForm.city),
        state: valueOrNull(customerForm.state),
        zip_code: valueOrNull(customerForm.zip_code),
        phone: valueOrNull(customerForm.phone),
        email: valueOrNull(customerForm.email),
        notes: valueOrNull(customerForm.notes),
      };

      let customerId = selectedCustomerId;
      if (customerId) {
        const { error } = await supabase.from("customers").update(customerPayload).eq("id", customerId);
        if (error) throw error;
      } else {
        const { data, error } = await supabase.from("customers").insert(customerPayload).select("id").single();
        if (error) throw error;
        customerId = data.id as string;
      }

      const vehiclePayload = {
        owner_id: ownerId,
        customer_id: customerId,
        year: numberOrNull(vehicleForm.year),
        make: valueOrNull(vehicleForm.make),
        model: valueOrNull(vehicleForm.model),
        trim: valueOrNull(vehicleForm.trim),
        engine: valueOrNull(vehicleForm.engine),
        vin: valueOrNull(vehicleForm.vin.toUpperCase()),
        license_plate: valueOrNull(vehicleForm.license_plate.toUpperCase()),
        plate_state: valueOrNull(vehicleForm.plate_state.toUpperCase()),
        color: valueOrNull(vehicleForm.color),
        notes: valueOrNull(vehicleForm.notes),
        vin_data: vehicleForm.vin_data,
      };

      let vehicleId = selectedVehicleId;
      if (vehicleId) {
        const { error } = await supabase.from("vehicles").update(vehiclePayload).eq("id", vehicleId);
        if (error) throw error;
      } else {
        const { data, error } = await supabase.from("vehicles").insert(vehiclePayload).select("id").single();
        if (error) throw error;
        vehicleId = data.id as string;
      }

      const roPayload = {
        owner_id: ownerId,
        customer_id: customerId,
        vehicle_id: vehicleId,
        document_type: "repair_order" as DocumentType,
        ...(initialRo?.invoice_overrides !== undefined || Object.keys(invoiceOverrides).length ? { invoice_overrides: invoiceOverrides } : {}),
        status: options.status ?? status,
        mileage_in: parseMiles(mileageIn),
        mileage_out: parseMiles(mileageOut),
        customer_concern: valueOrNull(concern),
        notes: valueOrNull(notes),
        paid: options.paid ?? paid,
        paid_at: (options.paid ?? paid) ? initialRo?.paid_at || new Date().toISOString() : null,
        tax_rate: taxRate,
      };

      let roId = initialRo?.id ?? "";
      if (initialRo) {
        const { error } = await supabase.from("repair_orders").update(roPayload).eq("id", initialRo.id);
        if (error) throw error;
      } else {
        const newRoPayload = canRestructureRo && settings.team_features_enabled && dispatchDraft.teamId
          ? { ...roPayload, team_id: dispatchDraft.teamId }
          : roPayload;
        const { data, error } = await supabase.from("repair_orders").insert(newRoPayload).select("id").single();
        if (error) throw error;
        roId = data.id as string;
        if (canRestructureRo && settings.team_features_enabled && dispatchDraft.techIds.length) {
          const { error: dispatchError } = await supabase.from("repair_order_technicians").insert(
            dispatchDraft.techIds.map((staffId) => ({ owner_id: ownerId, repair_order_id: roId, staff_id: staffId }))
          );
          // Don't stop the save here: the RO already exists, and retrying would create a second copy.
          if (dispatchError) window.alert(`The repair order was saved, but the technician assignment didn't go through (${dispatchError.message}). Open the RO and dispatch it again.`);
        }
      }

      // Upsert by id (each line already has a stable client-generated uuid, whether it's an
      // existing DB row or a brand-new one) instead of delete-all-then-reinsert. This keeps ids
      // stable across saves, and it's required for technician saves specifically: technicians
      // have no delete permission on line_items, so a blanket delete would silently no-op and
      // the old rows would get duplicated by the reinsert. Only explicitly removed lines are
      // deleted below, which technician-driven saves never have (the UI never lets a technician
      // remove a line), so this never needs a delete grant for them.
      const existingLineIds = new Set((initialRo?.line_items ?? []).map((entry) => entry.id));
      const currentLineIds = new Set(items.map((entry) => entry.id));
      const removedLineIds = [...existingLineIds].filter((id) => !currentLineIds.has(id));

      // Concern lines go in before the jobs that point at them.
      const existingConcernLineIds = new Set((initialRo?.concern_lines ?? []).map((line) => line.id));
      const currentConcernLineIds = new Set(concernLines.map((line) => line.id));
      const removedConcernLineIds = [...existingConcernLineIds].filter((id) => !currentConcernLineIds.has(id));
      if (concernLines.length) {
        const { error: concernLineError } = await supabase.from("concern_lines").upsert(
          concernLines.map((line, index) => ({
            id: line.id,
            owner_id: ownerId,
            repair_order_id: roId,
            sort_order: index,
            kind: line.kind,
            priority: normalizePriority(line.priority),
            concern: valueOrNull(line.concern ?? ""),
            cause: valueOrNull(line.cause ?? ""),
            correction: valueOrNull(line.correction ?? ""),
          })),
          { onConflict: "id" }
        );
        if (concernLineError) throw concernLineError;
      }

      const linePayload = preparedItems.map((item, index) => ({
        id: item.id,
        owner_id: ownerId,
        repair_order_id: roId,
        item_type: item.item_type,
        description: item.description.trim(),
        quantity: item.quantity,
        unit_cost: item.item_type === "part" ? item.unit_cost : null,
        markup_percent: item.item_type === "part" ? item.markup_percent : null,
        unit_price: item.unit_price,
        price_manual: item.item_type === "part" ? Boolean(item.price_manual) : false,
        taxable: item.taxable,
        sort_order: index,
        service_group_id: item.service_group_id,
        service_group_title: valueOrNull(item.service_group_title ?? ""),
        technician_story: valueOrNull(item.technician_story ?? ""),
        work_performed: valueOrNull(item.work_performed ?? ""),
        internal_notes: valueOrNull(item.internal_notes ?? ""),
        service_concern: valueOrNull(item.service_concern ?? ""),
        concern_line_id: item.service_group_id ? item.concern_line_id : null,
        job_status: item.service_group_id ? (item.job_status ?? "needs_approval") : null,
        job_note: valueOrNull(item.job_note ?? ""),
        job_progress: item.service_group_id ? item.job_progress ?? "not_started" : "not_started",
      }));

      if (linePayload.length) {
        const { error: lineError } = await supabase.from("line_items").upsert(linePayload, { onConflict: "id" });
        if (lineError) throw lineError;
      }

      if (removedLineIds.length) {
        const { error: deleteError } = await supabase.from("line_items").delete().in("id", removedLineIds);
        if (deleteError) throw deleteError;
      }

      if (removedConcernLineIds.length) {
        const { error: deleteLineError } = await supabase.from("concern_lines").delete().in("id", removedConcernLineIds);
        if (deleteLineError) throw deleteLineError;
      }

      const afterOk = options.afterWrite ? await options.afterWrite() : true;
      setBusy(false);
      if (!previewMode && afterOk) notify(options.doneMessage ?? (initialRo ? `RO #${padRo(initialRo.ro_number)} saved.` : "Repair order saved."), "success");
      onSaved(roId, options.status === "completed" ? "invoice" : options.status === "open" ? "work_order" : workspaceTab, previewMode, print, options.openSend);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "The repair order could not be saved.");
      setBusy(false);
    }
  }

  const savedLineIds = new Set((initialRo?.line_items ?? []).map((entry) => entry.id));
  const jobsForLine = (lineId: string) => serviceGroups.filter((group) => group.items[0].concern_line_id === lineId);
  const unassignedJobs = serviceGroups.filter((group) =>
    !group.items[0].concern_line_id || !concernLines.some((line) => line.id === group.items[0].concern_line_id)
  );

  // ---- Stage and the one main button that goes with it ----
  const stage = roStage({
    status: initialRo?.status ?? "open",
    paid: initialRo?.paid ?? false,
    work_complete_at: workCompleteAt,
    items,
    authorizationStatus: authorizationStatus ?? (initialRo?.estimate_status === "sent" ? "sent" : null),
    decisions: currentAuthorization?.line_decisions,
    overrides: invoiceOverrides,
  });
  const pendingRecs = pendingRecommendationCount(items);
  const previewDoc: DocumentMode = isTechnician
    ? "work_order"
    : stage === "invoiced" || stage === "paid" ? "invoice" : stage === "write_up" || stage === "waiting" || pendingRecs > 0 ? "estimate" : "work_order";
  // Jobs the customer hasn't said yes or no to yet, and approved jobs the tech has finished.
  const jobTitle = (group: { items: LineItem[] }) => group.items[0].service_group_title?.trim() || "Untitled job";
  const awaitingOk = serviceGroups.filter((group) => group.items[0].job_status === "needs_approval"
    && currentDecisions[group.id] !== "approved" && currentDecisions[group.id] !== "declined" && !invoiceOverrides[group.id]);
  const workableJobs = serviceGroups.filter((group) => group.items[0].job_status === "authorized"
    || currentDecisions[group.id] === "approved" || Boolean(invoiceOverrides[group.id]));
  // One-person shop (team features off): no tech hand-off and no per-job Done to tick off.
  const soloShop = !settings.team_features_enabled;
  const allApprovedWorkDone = workableJobs.length > 0 && (soloShop || workableJobs.every((group) => group.items.every((item) => item.job_progress === "done")));
  /** Anything that has to be settled before an RO can close; says what and returns true if so. */
  function closingBlocked(): boolean {
    if (pendingRecs > 0) {
      notify(`Price or delete the tech's recommendation${pendingRecs === 1 ? "" : "s"} before closing.`, "error");
      return true;
    }
    if (awaitingOk.length) {
      notify(`${awaitingOk.map(jobTitle).join(", ")} still ${awaitingOk.length === 1 ? "needs" : "need"} the customer's OK. Send the estimate, set it to Approved if they said yes, or delete it.`, "error");
      return true;
    }
    return false;
  }
  async function closeAndInvoice() {
    if (!initialRo || closingBlocked()) return;
    await save(undefined, false, { status: "completed", openSend: "invoice", doneMessage: `RO #${padRo(initialRo.ro_number)} closed. Send the invoice when you're ready.` });
  }
  /** Sidebar "Close RO": close it without opening the send panel (optionally marking it paid too). */
  async function closeRo(markPaid = false) {
    if (!initialRo || closingBlocked()) return;
    await save(undefined, false, {
      status: "completed",
      ...(markPaid ? { paid: true } : {}),
      doneMessage: markPaid
        ? `RO #${padRo(initialRo.ro_number)} closed and marked paid.`
        : `RO #${padRo(initialRo.ro_number)} closed. Send or print the invoice when you're ready.`,
    });
  }
  // ---- Payments received on this RO (sidebar "Payment" box) ----
  const [payments, setPayments] = useState<ReceivedPayment[]>([]);
  const [paymentsLoaded, setPaymentsLoaded] = useState(false);
  const [payForm, setPayForm] = useState<{ method: CounterMethod; amount: number; note: string } | null>(null);
  const [payBusy, setPayBusy] = useState(false);
  const roIdForPayments = initialRo?.id;
  const roPaidFlag = Boolean(initialRo?.paid);
  useEffect(() => {
    if (!roIdForPayments || isTechnician) return;
    let cancelled = false;
    void supabase
      .from("payments")
      .select("id,processor,payment_method_type,amount,status,confirmation_note,created_at")
      .eq("repair_order_id", roIdForPayments)
      .eq("status", "succeeded")
      .order("created_at", { ascending: true })
      .then(({ data }) => {
        if (cancelled) return;
        setPayments((data ?? []) as ReceivedPayment[]);
        setPaymentsLoaded(true);
      });
    return () => { cancelled = true; };
  }, [roIdForPayments, roPaidFlag, isTechnician]);
  const receivedSoFar = receivedTotal(payments);
  const invoiceBalance = balanceDue(invoiceTotals.total, receivedSoFar);
  /** Marked paid before payments were itemised (or by an online payment we can't see): trust the flag. */
  const paidWithoutRecords = roPaidFlag && receivedSoFar === 0;

  function openPayForm() {
    setPayForm({ method: "cash", amount: invoiceBalance, note: "" });
  }
  async function recordPayment() {
    if (!initialRo || !payForm || payBusy) return;
    const cents = toCents(payForm.amount);
    if (cents <= 0) { notify("Enter the amount the customer paid.", "error"); return; }
    if (cents > toCents(invoiceBalance)) {
      notify(`That's more than the ${money(invoiceBalance)} still owed. Enter ${money(invoiceBalance)} or less.`, "error");
      return;
    }
    const paysItOff = cents === toCents(invoiceBalance);
    // Paying it off closes the RO, so make sure it can close before taking the money down.
    if (paysItOff && initialRo.status !== "completed" && closingBlocked()) return;
    setPayBusy(true);
    const { data: userData } = await supabase.auth.getUser();
    const { data, error: payError } = await supabase
      .from("payments")
      .insert({
        owner_id: ownerId, repair_order_id: initialRo.id, processor: "manual", payment_method_type: payForm.method,
        amount: cents / 100, status: "succeeded", confirmation_note: payForm.note.trim() || null,
        confirmed_by: userData.user?.id ?? null,
      })
      .select("id,processor,payment_method_type,amount,status,confirmation_note,created_at")
      .single();
    setPayBusy(false);
    if (payError || !data) { notify(`Couldn't record the payment: ${payError?.message ?? "unknown error"}`, "error"); return; }
    setPayments((current) => [...current, data as ReceivedPayment]);
    setPayForm(null);
    if (paysItOff) {
      await setPaymentStatus(true);
    } else {
      notify(`Recorded ${money(cents / 100)}. ${money((toCents(invoiceBalance) - cents) / 100)} still owed.`, "success");
    }
  }
  async function removePayment(payment: ReceivedPayment) {
    if (!initialRo || payBusy) return;
    if (!window.confirm(`Remove this ${money(Number(payment.amount))} ${paymentMethodLabel(payment).toLowerCase()} payment? Use this only if it was entered by mistake.`)) return;
    setPayBusy(true);
    // Payment rows are never deleted (they're the shop's money trail); a mistake is cancelled instead,
    // which takes it off the balance and off the invoice.
    const { data, error: removeError } = await supabase
      .from("payments")
      .update({ status: "canceled", updated_at: new Date().toISOString() })
      .eq("id", payment.id).eq("processor", "manual").eq("status", "succeeded")
      .select("id");
    setPayBusy(false);
    if (removeError) { notify(`Couldn't remove the payment: ${removeError.message}`, "error"); return; }
    if (!data?.length) { notify("Only the owner or an admin can remove a payment.", "error"); return; }
    setPayments((current) => current.filter((entry) => entry.id !== payment.id));
    if (initialRo.paid) await setPaymentStatus(false);
    else notify("Payment removed.", "success");
  }
  /** Paid on an open RO closes it too: you can't be paid for an open job. */
  async function setPaymentStatus(next: boolean) {
    if (!initialRo || next === Boolean(initialRo.paid)) return;
    if (next && initialRo.status !== "completed") { await closeRo(true); return; }
    await save(undefined, false, {
      paid: next,
      doneMessage: next ? `RO #${padRo(initialRo.ro_number)} marked paid.` : `RO #${padRo(initialRo.ro_number)} marked unpaid.`,
    });
  }
  async function reopenRo() {
    if (!initialRo) return;
    if (!window.confirm("Reopen this RO? It goes back to the shop and comes off Invoiced until you close it again.")) return;
    await save(undefined, false, { status: "open", doneMessage: `RO #${padRo(initialRo.ro_number)} reopened.` });
  }
  // ---- "Next step": one plain sentence saying what this RO is waiting on ----
  const listTitles = (groups: Array<{ items: LineItem[] }>) => {
    const names = groups.map(jobTitle);
    return names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  };
  const waitingOnParts = workableJobs.filter((group) => group.items.some((item) => item.job_progress === "waiting_parts"));
  const doneJobCount = workableJobs.filter((group) => group.items.every((item) => item.job_progress === "done")).length;
  const nextStep: { tone: "go" | "wait" | "done"; title: string; text: string } | null = isTechnician
    ? null
    : isSample
      ? { tone: "go", title: "This is a sample", text: "Nothing here is saved, so click anything. Each line is one thing the customer wants; the jobs under it hold the labor and parts; the total builds on the right. When you're done, hit Close sample and start your own." }
    : !initialRo
      ? { tone: "go", title: "Start here", text: "Pick the customer and vehicle (or type a new one), write what they want on Line A, then save. You can price it now or come back to it." }
    : stage === "voided"
      ? null
    : stage === "paid"
      ? { tone: "done", title: "Paid", text: "Nothing left to do. Print the invoice if the customer wants a copy." }
    : stage === "invoiced"
      ? { tone: "go", title: "Get paid", text: "Send the invoice so the customer can pay online, or use Record payment (right side) when they pay at the counter." }
    : pendingRecs > 0
      ? { tone: "go", title: `Price ${pendingRecs === 1 ? "the tech's recommendation" : `${pendingRecs} tech recommendations`}`, text: `${stage === "ready" ? "The approved work is done, and the tech found more. " : ""}Add labor and parts to ${pendingRecs === 1 ? "it" : "each one"} below, set ${pendingRecs === 1 ? "it" : "them"} to Needs customer OK, then send the estimate. Not worth quoting? Delete ${pendingRecs === 1 ? "it" : "them"}.` }
    : serviceGroups.length === 0
      ? { tone: "go", title: "Add the work", text: "Write what the customer wants on a line below, then use + Add job (or + Canned job) under it for the labor and parts." }
    : awaitingOk.length > 0 && authorizationStatus !== "sent"
      ? { tone: "go", title: "Send the estimate", text: `${listTitles(awaitingOk)} ${awaitingOk.length === 1 ? "needs" : "need"} the customer's OK. Send the estimate so they can approve online. Already said yes? Set the job to Approved.` }
    : awaitingOk.length > 0
      ? { tone: "wait", title: "Waiting on the customer", text: `The estimate is out for ${listTitles(awaitingOk)}. You'll get an alert when they answer. Said yes by phone? Set the job to Approved.` }
    : workableJobs.length === 0
      ? { tone: "go", title: "Nothing approved", text: "Every job on this RO was declined. Add other work, or use Close RO on the right to finish it out." }
    : allApprovedWorkDone
      ? { tone: "go", title: "Close & invoice", text: soloShop ? "When the work is finished, close the RO to make the invoice." : "All approved work is done. Look over what was done on each line, then close the RO to make the invoice." }
    : waitingOnParts.length > 0
      ? { tone: "wait", title: "Waiting on parts", text: `${listTitles(waitingOnParts)} ${waitingOnParts.length === 1 ? "is" : "are"} waiting on parts. ${doneJobCount} of ${workableJobs.length} approved job${workableJobs.length === 1 ? "" : "s"} done.` }
      : { tone: "wait", title: "In the shop", text: `${doneJobCount} of ${workableJobs.length} approved job${workableJobs.length === 1 ? "" : "s"} done. This moves to you on its own when the last one is marked Done.` };

  /** Send always goes out with what's on screen: unsaved edits are saved first. */
  function openSend(kind: "estimate" | "invoice") {
    if (dirty) void save(undefined, false, { openSend: kind, doneMessage: "Saved your changes first, so the customer gets the latest version." });
    else setSendKind(kind);
  }
  const mainAction: { label: string; onClick: () => void } | null = !initialRo || stage === "voided"
    ? null
    : isTechnician
      ? null
      : stage === "ready" && (pendingRecs > 0 || (awaitingOk.length > 0 && authorizationStatus !== "sent"))
        ? { label: "Send estimate", onClick: () => openSend("estimate") }
      : stage === "ready"
        ? { label: "Close & invoice", onClick: () => void closeAndInvoice() }
        : stage === "invoiced"
          ? { label: "Send invoice", onClick: () => openSend("invoice") }
          : stage === "paid"
            ? { label: "Print invoice", onClick: () => void save("invoice", true) }
            : stage === "in_shop" && (pendingRecs > 0 || (awaitingOk.length > 0 && authorizationStatus !== "sent"))
              ? { label: "Send estimate", onClick: () => openSend("estimate") }
              : stage === "in_shop" && allApprovedWorkDone && awaitingOk.length === 0
                ? { label: "Close & invoice", onClick: () => void closeAndInvoice() }
                : stage === "in_shop"
              ? { label: "Print repair order", onClick: () => void save("work_order", true) }
              : { label: "Send estimate", onClick: () => openSend("estimate") };

  const soloShopForJobs = !settings.team_features_enabled;
  const renderJob = (group: { id: string; items: LineItem[] }, label: string) => {
    const first = group.items[0];
    const jobStatus: JobStatus = first.job_status ?? "needs_approval";
    const customerDecision = hasCustomerAuthorizationResponse ? currentDecisions[group.id] : undefined;
    // Declined online, then approved by the shop (customer called back): show it as approved.
    const approvedAfterDecline = customerDecision === "declined" && jobStatus === "authorized" && !invoiceOverrides[group.id];
    const jobTotal = group.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
    const jobIsUnsaved = group.items.every((item) => !savedLineIds.has(item.id));
    const canDeleteJob = canRestructureRo || (isTechnician && jobIsUnsaved);
    return (
      <article className={`service-job-card job-status-${jobStatus} ${customerDecision ? `customer-${approvedAfterDecline ? "approved" : customerDecision}` : ""}`} key={group.id}>
        <header className="service-job-header">
          <div className="service-job-number">{label}</div>
          <label className="service-job-title">
            <span className="sr-only">Job name</span>
            <input
              data-job-title={group.id}
              value={first.service_group_title ?? ""}
              placeholder="Name this job (e.g. Replace front pads and rotors)"
              onChange={(event) => updateServiceJob(group.id, "service_group_title", event.target.value)}
            />
          </label>
          <div className="service-job-total">
            {invoiceOverrides[group.id] && <span className="authorization-mark approved">Separately authorized</span>}
            {customerDecision && (approvedAfterDecline
              ? <span className="authorization-mark approved">Approved later · originally declined</span>
              : <span className={`authorization-mark ${customerDecision}`}>{invoiceOverrides[group.id] ? `Originally ${customerDecision}` : customerDecision}</span>)}
            {!hideCostAndMargin && <strong>{money(jobTotal)}</strong>}
          </div>
          {(canRestructureRo || canDeleteJob) && (
            <MoreMenu
              ariaLabel={`Actions for job ${label}`}
              items={[
                ...(canRestructureRo
                  ? concernLines
                      .map((line, index) => ({ line, index }))
                      .filter(({ line }) => line.id !== first.concern_line_id)
                      .map(({ line, index }) => ({
                        label: `Move to Line ${lineLetter(index)}`,
                        onClick: () => setItems((current) => current.map((item) =>
                          item.service_group_id === group.id ? { ...item, concern_line_id: line.id } : item)),
                      }))
                  : []),
                canRestructureRo && { label: "Save as canned job", onClick: () => void saveAsCannedJob(group.id) },
                canDeleteJob && { label: "Delete job", onClick: () => void deleteServiceJob(group.id), danger: true },
              ]}
            />
          )}
        </header>
        <div className="job-status-row">
          {canRestructureRo ? (
            <label className={`job-approval-chip ${jobStatus} ${customerDecision ? `decision-${customerDecision}` : ""}`}>
              <span className="sr-only">Approval</span>
              <select value={jobStatus} onChange={(event) => setJobStatus(group.id, event.target.value as JobStatus)}>
                <option value="authorized">Approved</option>
                <option value="needs_approval">{customerDecision === "approved" ? "Customer approved" : customerDecision === "declined" ? "Customer declined" : "Needs customer OK"}</option>
                <option value="declined">Declined · not doing</option>
                {(!soloShopForJobs || jobStatus === "pending_review") && <option value="pending_review">Tech request · needs pricing</option>}
              </select>
            </label>
          ) : (
            <span className={`job-status-badge ${jobStatus}`}>
              {jobStatus === "pending_review" ? "Sent to advisor" : jobStatus === "declined" ? "Declined · don't do" : isJobWorkable(group.id, jobStatus) ? "Approved · go ahead" : "Waiting on customer"}
            </span>
          )}
          {initialRo && workspaceTab === "work_order" && settings.team_features_enabled && (
            isJobWorkable(group.id, jobStatus) ? (
              <div className="job-progress-wrap">
              <span className="job-progress-label">Progress</span>
              <div className="segmented job-progress" role="group" aria-label="Job progress">
                {JOB_PROGRESS.map((step) => {
                  const current = (first.job_progress ?? "not_started") === step.value;
                  return (
                    <button
                      key={step.value}
                      type="button"
                      aria-pressed={current}
                      className={current ? `active progress-${step.value}` : ""}
                      onClick={() => void setJobProgress(group.id, step.value)}
                    >
                      {step.value === "done" && current ? "✓ Done" : step.label}
                    </button>
                  );
                })}
              </div>
              </div>
            ) : null
          )}
          {jobStatus === "pending_review" && canRestructureRo && (
            <span className="job-status-hint">Check the parts and labor, then set it to Needs customer OK or Approved. Customers don't see it until you do.</span>
          )}
        </div>
        {hasCustomerAuthorizationResponse && canRestructureRo && (
          <div className="notice">
            {invoiceOverrides[group.id] ? (
              <><strong>Separate authorization: </strong>{invoiceOverrides[group.id].note}
                <button className="button small ghost" type="button" onClick={() => {
                  if (!window.confirm("Remove the separate authorization? This job will follow the original estimate decision again.")) return;
                  setInvoiceOverrides((current) => { const next = { ...current }; delete next[group.id]; return next; });
                }}>Remove override</button>
              </>
            ) : jobStatus === "authorized" ? (
              <span>Authorized at write-up — billed without needing estimate approval.</span>
            ) : (
              <><span>{customerDecision === "approved" ? "Record separate authorization for changes to this job." : "This job is excluded from the invoice until separately authorized."}</span>
                <button className="button small secondary" type="button" onClick={() => overrideInvoiceJob(group.id)}>{customerDecision === "approved" ? "Record additional authorization" : "Include on invoice"}</button>
              </>
            )}
          </div>
        )}
        {(first.job_note || openShopNotes.has(group.id) || first.internal_notes) && (
          <div className={`service-job-narratives ${first.job_note && (openShopNotes.has(group.id) || first.internal_notes) ? "two-up" : "one-up"}`}>
            {first.job_note && (
              <label className="recommendation-story">
                <span className="field-title">Job note</span>
                <span className="visibility-tag customer">Estimate + approval</span>
                <textarea rows={2} value={first.job_note ?? ""} onChange={(event) => updateServiceJob(group.id, "job_note", event.target.value)} />
              </label>
            )}
            {(openShopNotes.has(group.id) || first.internal_notes) && (
              <label className="internal-job-notes">
                <span className="field-title">Shop note</span>
                <span className="visibility-tag private">Private</span>
                <textarea
                  rows={2}
                  placeholder="Instructions or reminders the customer should never see."
                  value={first.internal_notes ?? ""}
                  onChange={(event) => updateServiceJob(group.id, "internal_notes", event.target.value)}
                />
              </label>
            )}
          </div>
        )}
        <div className="job-lines">
          {group.items.map((item) => (
            <ChargeLine
              key={item.id}
              item={item}
              changeItem={changeItem}
              removeItem={() => setItems((current) => current.filter((entry) => entry.id !== item.id))}
              hideCostAndMargin={hideCostAndMargin}
              priceEditable={item.item_type === "part" ? partPriceEditable : canRestructureRo}
              laborRateEditable={laborRateEditable}
              canRemove={canRestructureRo || (isTechnician && !savedLineIds.has(item.id))}
              laborLocked={isTechnician && !canRestructureRo && jobStatus === "authorized" && item.item_type === "labor" && savedLineIds.has(item.id)}
              descriptionHint={item.item_type === "labor"
                ? `Optional — same as job${first.service_group_title?.trim() ? `: ${first.service_group_title.trim()}` : ""}`
                : item.item_type === "part" ? "Part name or number" : undefined}
            />
          ))}
        </div>
        <div className="job-add-actions">
          {/* Every add is one tap: no hidden menu. */}
          {canAddPartLine && (
            <button type="button" className="button secondary small" onClick={() => addItem("part", group.id)}>+ Part</button>
          )}
          {/* Approved work's labor is what the customer OK'd; a tech adds more as a new recommendation. */}
          {!(isTechnician && !canRestructureRo && jobStatus === "authorized") && (
            <button type="button" className="button secondary small" onClick={() => addItem("labor", group.id)}>+ Labor</button>
          )}
          {initialRo && workspaceTab === "work_order" && (
            <button
              type="button"
              className="button secondary small"
              onClick={() => {
                setOpenMedia((current) => new Set(current).add(group.id));
                window.setTimeout(() => document.getElementById(`job-media-${group.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
              }}
            >
              + Photo or video
            </button>
          )}
          {!openShopNotes.has(group.id) && !first.internal_notes && (
            <button type="button" className="button secondary small" onClick={() => setOpenShopNotes((current) => new Set(current).add(group.id))}>+ Shop note</button>
          )}
        </div>
        {initialRo && workspaceTab === "work_order" && (
          <details
            id={`job-media-${group.id}`}
            className="job-media"
            open={openMedia.has(group.id)}
            onToggle={(event) => {
              const isOpen = (event.currentTarget as HTMLDetailsElement).open;
              setOpenMedia((current) => {
                if (current.has(group.id) === isOpen) return current;
                const next = new Set(current);
                if (isOpen) next.add(group.id); else next.delete(group.id);
                return next;
              });
            }}
          >
            <summary>Photos &amp; videos</summary>
            <JobPhotos ownerId={ownerId} repairOrderId={initialRo.id} serviceGroupId={group.id} />
            <JobVideos ownerId={ownerId} repairOrderId={initialRo.id} serviceGroupId={group.id} />
          </details>
        )}
      </article>
    );
  };

  return (
    <section>
      {vinScannerOpen && <div className="vin-scanner-backdrop" role="dialog" aria-modal="true" aria-label="Automatic VIN scanner">
        <div className="vin-scanner-modal">
          <div className="section-heading"><div><h2>Auto-scan VIN</h2><p className="muted">Hold steady with the full 17-character VIN inside the guide.</p></div><button className="button ghost" type="button" onClick={() => setVinScannerOpen(false)}>Cancel</button></div>
          <div className="vin-camera-frame"><video ref={vinVideoRef} muted playsInline /><div className="vin-camera-guide"><span>VIN</span></div></div>
          <p className="vin-scanner-status">Reading automatically… good lighting and a straight-on view work best.</p>
          <button className="button secondary" type="button" onClick={() => { setVinScannerOpen(false); window.setTimeout(() => vinPhotoRef.current?.click(), 0); }}>Take VIN photo instead</button>
        </div>
      </div>}
      {sendKind && initialRo && (
        <SendPanel
          kind={sendKind}
          repairOrderId={initialRo.id}
          customerId={selectedCustomerId || null}
          customerName={customerForm.name}
          customerEmail={customerForm.email}
          customerPhone={customerForm.phone}
          hasInspection={hasInspection}
          onClose={() => setSendKind(null)}
          onSent={(sentTo, savedToCustomer) => {
            if (savedToCustomer) setCustomerForm((current) => ({ ...current, email: sentTo }));
            if (sendKind === "estimate") setEstimateJustSent(true);
            setDocViewsTick((tick) => tick + 1);
            void syncEditVersion();
            onBackgroundRefresh?.();
          }}
        />
      )}
      <div className="ro-action-bar">
        <button className="button ghost" onClick={onCancel}>← Back</button>
        <div className="ro-action-title">
          <div className="ro-action-title-row">
            <h1>{initialRo ? `RO #${padRo(initialRo.ro_number)}` : isSample ? "Sample repair order" : "New Repair Order"}</h1>
            {initialRo && (
              <span className={`stage-pill stage-${stage}`}>
                {isTechnician
                  ? workCompleteAt ? "Sent to advisor" : RO_STAGE_LABEL[stage]
                  : stage === "ready" ? "Ready for you" : RO_STAGE_LABEL[stage]}
              </span>
            )}
          </div>
          {initialRo && (customerForm.name || vehicleForm.make) && (
            <span className="muted">{[customerForm.name, [vehicleForm.year, vehicleForm.make, vehicleForm.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ")}</span>
          )}
          {!isTechnician && docViews.some((view) => view.sent_at) && (
            <div className="doc-views">
              {(["estimate", "invoice"] as const).map((kind) => {
                const view = docViews.find((entry) => entry.kind === kind);
                if (!view?.sent_at) return null;
                const opened = view.view_count > 0 && view.last_viewed_at;
                return (
                  <span key={kind} className={`doc-view ${opened ? "opened" : "unopened"}`} title={opened && view.first_viewed_at ? `First opened ${shortWhen(view.first_viewed_at)}` : undefined}>
                    <strong>{kind === "estimate" ? "Estimate" : "Invoice"}</strong>
                    {" sent "}{shortWhen(view.sent_at)}{" · "}
                    {opened
                      ? <>opened{view.view_count > 1 ? ` ${view.view_count}×` : ""}, last {shortWhen(view.last_viewed_at!)}</>
                      : "not opened yet"}
                  </span>
                );
              })}
            </div>
          )}
        </div>
        {initialRo && (
          <div className="ro-action-bar-right">
            <button type="button" className="button secondary" disabled={busy} onClick={() => void save(previewDoc)}>Preview</button>
            {isTechnician && (
              workCompleteAt
                ? <button className="button ghost" disabled={busy} onClick={() => void markWorkComplete(false)}>Take back</button>
                : <button className="button primary" disabled={busy} onClick={() => void markWorkComplete(true)}>Send to advisor</button>
            )}
            {mainAction && (
              <button className="button primary" disabled={busy} onClick={mainAction.onClick}>{mainAction.label}</button>
            )}
            {!isTechnician && (
              <MoreMenu items={[
                mainAction?.label !== "Send estimate" && stage !== "voided" && { label: "Send estimate", onClick: () => openSend("estimate") },
                { label: "Print estimate", onClick: () => void save("estimate", true) },
                mainAction?.label !== "Print repair order" && { label: "Print repair order", onClick: () => void save("work_order", true) },
                (stage === "invoiced" || stage === "paid") && mainAction?.label !== "Print invoice" && { label: "Print invoice", onClick: () => void save("invoice", true) },
                !soloShop && (stage === "in_shop" || stage === "write_up" || stage === "waiting") && { label: "Mark ready for advisor", onClick: () => void markWorkComplete(true) },
                !soloShop && stage === "ready" && { label: "Send back to the shop", onClick: () => void markWorkComplete(false) },
                !isTechnician && stage !== "paid" && { label: `Change tax rate (${Number(taxRate)}%)`, onClick: () => {
                  setShowTaxRate(true);
                  window.setTimeout(() => {
                    const field = document.querySelector<HTMLInputElement>('[data-field="tax-rate"] input');
                    field?.scrollIntoView({ behavior: "smooth", block: "center" });
                    field?.focus();
                  }, 50);
                } },
                stage === "invoiced" && { label: "Reopen RO", onClick: () => void reopenRo() },
                onDelete && { label: "Delete RO", onClick: onDelete, danger: true },
              ]} />
            )}
          </div>
        )}
      </div>
      {changedElsewhere && (
        <div className={`edit-conflict-banner${changedElsewhere === "blocked" ? " blocked" : ""}`} role="alert">
          <div>
            <strong>{changedElsewhere === "blocked" ? "Not saved yet — someone else changed this RO." : "Someone else just changed this RO."}</strong>
            <span>{changedElsewhere === "blocked"
              ? "Another person (or the customer answering the estimate) saved changes after you opened it. Reload to see them, or save yours on top. Saving yours replaces theirs."
              : "Another person (or the customer) saved changes since you opened it. Reload to see them before you keep editing. Anything you haven't saved will be lost."}</span>
          </div>
          <div className="edit-conflict-actions">
            <button type="button" className="button primary small" onClick={reloadFromServer}>Reload</button>
            {changedElsewhere === "blocked"
              ? <button type="button" className="button ghost small" onClick={() => { setChangedElsewhere(null); pendingSaveRef.current?.(); }}>Save mine anyway</button>
              : <button type="button" className="button ghost small" onClick={() => setChangedElsewhere(null)}>Keep editing</button>}
          </div>
        </div>
      )}
      {initialRo && !isTechnician && <StageTrack stage={stage} solo={soloShop} />}
      {initialRo && !isTechnician && !initialRo.paid && (
        <ZelleConfirmBanner roId={initialRo.id} onPaid={() => { reloadFromServer(); onBackgroundRefresh?.(); }} />
      )}
      {nextStep && (
        <div className={`next-step tone-${nextStep.tone}`} role="status">
          <span className="next-step-label">{nextStep.tone === "done" ? "Done" : nextStep.tone === "wait" ? "Status" : "Next step"}</span>
          <strong>{nextStep.title}</strong>
          <span className="next-step-text">{nextStep.text}</span>
        </div>
      )}
      {initialRo && !isTechnician && !paid && Number(taxRate) === 0 && Number(settings.sales_tax_rate) > 0 && (
        <div className="handoff-banner warn">
          <strong>This RO has no sales tax.</strong>
          <span>It was created at 0%; your shop rate is now {Number(settings.sales_tax_rate)}%.{" "}
            <button type="button" className="button small secondary" onClick={() => setTaxRate(Number(settings.sales_tax_rate))}>Use {Number(settings.sales_tax_rate)}%</button>
            {" "}then Save Changes.</span>
        </div>
      )}
      {/* Techs see "Approved · go ahead" on each job instead of this money panel. */}
      {!isTechnician && hasCustomerAuthorizationResponse && currentAuthorization && (
        <section className={`approval-overview ${currentAuthorization.status}`} aria-label="Customer estimate decisions">
          <div className="approval-overview-heading">
            <div>
              <span>Customer decision</span>
              <h2>{currentAuthorization.status.replaceAll("_", " ")}</h2>
              <small>
                {currentAuthorization.customer_name ? `${currentAuthorization.customer_name} · ` : ""}
                {currentAuthorization.responded_at ? new Date(currentAuthorization.responded_at).toLocaleString() : "Response received"}
              </small>
            </div>
            <div className="approval-overview-total">
              <span>Authorized total</span>
              <strong>{money(Number(currentAuthorization.approved_total || 0))}</strong>
            </div>
          </div>
          <div className="approval-overview-decisions">
            <div className="approved">
              <strong>✓ Approved ({currentDecisionSummary.approved.length})</strong>
              <p>{currentDecisionSummary.approved.length ? currentDecisionSummary.approved.join(" · ") : "None"}</p>
            </div>
            <div className="declined">
              <strong>✕ Declined ({currentDecisionSummary.declined.length})</strong>
              <p>{currentDecisionSummary.declined.length ? currentDecisionSummary.declined.join(" · ") : "None"}</p>
            </div>
          </div>
        </section>
      )}

      <div className={`editor-grid ${isTechnician ? "editor-grid-single" : ""}`}>
        <div className="stack">
          {workspaceTab === "work_order" ? (
          <>
          {isSample && !detailsOpen ? (
          <section className="ro-summary-grid sample-summary" aria-label="Sample customer and vehicle">
            <div className="ro-summary-card">
              <div className="ro-summary-head"><span>Customer</span><button type="button" className="link-button" onClick={() => setDetailsOpen(true)}>Show the form</button></div>
              <strong>{customerForm.name}</strong>
              <span className="muted">{customerForm.phone}</span>
            </div>
            <div className="ro-summary-card">
              <div className="ro-summary-head"><span>Vehicle</span></div>
              <strong>{[vehicleForm.year, vehicleForm.make, vehicleForm.model, vehicleForm.trim].filter(Boolean).join(" ")}</strong>
              <span className="muted">{vehicleForm.engine} · {Number(mileageIn).toLocaleString()} miles in</span>
            </div>
          </section>
          ) : initialRo && (!detailsOpen || isTechnician) ? (
          <section className="ro-summary-grid" aria-label="Customer, vehicle and inspection">
            <div className="ro-summary-card">
              <div className="ro-summary-head"><span>Customer</span>{!isTechnician && <button type="button" className="link-button" onClick={() => setDetailsOpen(true)}>Edit</button>}</div>
              <strong>{customerForm.name || "—"}</strong>
              {customerForm.phone && <a href={`tel:${customerForm.phone.replace(/[^\d+]/g, "")}`}>{customerForm.phone}</a>}
              {!isTechnician && customerForm.email && <a className="ro-summary-email" href={`mailto:${customerForm.email}`}>{customerForm.email}</a>}
            </div>
            <div className="ro-summary-card">
              <div className="ro-summary-head"><span>Vehicle</span>{!isTechnician && <button type="button" className="link-button" onClick={() => setDetailsOpen(true)}>Edit</button>}</div>
              <strong>{[vehicleForm.year, vehicleForm.make, vehicleForm.model, vehicleForm.trim].filter(Boolean).join(" ") || "—"}</strong>
              <span className="muted">{[vehicleForm.vin ? `VIN ${vehicleForm.vin}` : "", vehicleForm.license_plate ? `Plate ${vehicleForm.license_plate}` : ""].filter(Boolean).join(" · ") || "No VIN or plate yet"}</span>
              <div className="ro-summary-miles">
                <span className="muted">Miles in <strong className="ro-summary-miles-in">{mileageIn || "—"}</strong></span>
                <label>
                  <span className="muted">Out</span>
                  <input inputMode="numeric" data-field="mileage-out" aria-label="Mileage out" placeholder={settings.require_mileage ? "Required" : "—"} value={mileageOut} onChange={(event) => setMileageOut(event.target.value)} />
                </label>
              </div>
            </div>
            <div className="ro-summary-card">
              <div className="ro-summary-head"><span>Inspection</span>{onInspection && <button type="button" className="link-button" onClick={onInspection}>{inspectionSummary ? "Open" : "Start"}</button>}</div>
              {inspectionSummary ? (
                <>
                  {inspectionSummary.checked < inspectionSummary.total && <strong>{inspectionSummary.checked} of {inspectionSummary.total} checked</strong>}
                  <div className="inspection-status-counts">
                    <span className="needs">{inspectionSummary.needs} need attention</span>
                    <span className="watch">{inspectionSummary.watch} to watch</span>
                    <span className="good">{inspectionSummary.good} good</span>
                  </div>
                </>
              ) : <strong>Not started</strong>}
            </div>
            {(concern || notes) && (
              <div className="ro-summary-card">
                <div className="ro-summary-head"><span>Notes</span>{!isTechnician && <button type="button" className="link-button" onClick={() => setDetailsOpen(true)}>Edit</button>}</div>
                {concern && <span>{concern}</span>}
                {notes && !isTechnician && <span className="muted">Shop: {notes}</span>}
                {notes && isTechnician && <span className="muted">{notes}</span>}
              </div>
            )}
          </section>
          ) : (
          <>
          {initialRo && (
            <div className="details-done-row">
              <button type="button" className="button small secondary" onClick={() => setDetailsOpen(false)}>Done editing details</button>
            </div>
          )}
          <section className="panel">
            <div className="section-heading">
              <h2>Customer</h2>
            </div>
            <CustomerFinder
              customers={selectableCustomers}
              vehicles={vehicles}
              selected={selectableCustomers.find((customer) => customer.id === selectedCustomerId) ?? null}
              onPick={(customerId, vehicleId) => { chooseCustomer(customerId); if (vehicleId) chooseVehicle(vehicleId); }}
              onClear={() => chooseCustomer("")}
            />
            <div className="form-grid two">
              <label className="span-two">
                Name
                <input
                  data-field="customer-name"
                  value={customerForm.name}
                  onChange={(event) => setCustomerForm({ ...customerForm, name: event.target.value })}
                  required
                />
              </label>
              <label className="span-two">
                Address
                <input
                  value={customerForm.address_line_1}
                  onChange={(event) => setCustomerForm({ ...customerForm, address_line_1: event.target.value })}
                />
              </label>
              <label>
                City
                <input value={customerForm.city} onChange={(event) => setCustomerForm({ ...customerForm, city: event.target.value })} />
              </label>
              <div className="mini-grid">
                <label>
                  State
                  <input value={customerForm.state} onChange={(event) => setCustomerForm({ ...customerForm, state: event.target.value })} />
                </label>
                <label>
                  ZIP
                  <input value={customerForm.zip_code} onChange={(event) => setCustomerForm({ ...customerForm, zip_code: event.target.value })} />
                </label>
              </div>
              <label>
                Phone
                <input value={customerForm.phone} onChange={(event) => setCustomerForm({ ...customerForm, phone: event.target.value })} />
              </label>
              <label>
                Email
                <input type="email" value={customerForm.email} onChange={(event) => setCustomerForm({ ...customerForm, email: event.target.value })} />
              </label>
            </div>
          </section>

          <section className="panel">
            <div className="section-heading">
              <h2>Vehicle</h2>
              {customerVehicles.length > 0 ? (
                <select aria-label="Which vehicle" value={selectedVehicleId} onChange={(event) => chooseVehicle(event.target.value)}>
                  {customerVehicles.map((vehicle) => (
                    <option key={vehicle.id} value={vehicle.id}>
                      {[vehicle.year, vehicle.make, vehicle.model, vehicle.license_plate].filter(Boolean).join(" ") || "Vehicle on file"}
                    </option>
                  ))}
                  <option value="">+ Add a different vehicle</option>
                </select>
              ) : (
                <span className="section-hint">New vehicle · fill it in below</span>
              )}
            </div>
            {customerVehicles.length > 0 && !selectedVehicleId && (
              <p className="sidebar-help vehicle-pick-help">
                Adding a new vehicle for {customerForm.name || "this customer"}. Fill it in below, or pick {customerVehicles.length === 1 ? "their saved vehicle" : `one of their ${customerVehicles.length} saved vehicles`} above.
              </p>
            )}
            <div className="vin-row">
              <label>
                VIN
                <input
                  value={vehicleForm.vin}
                  maxLength={17}
                  onChange={(event) => setVehicleForm({ ...vehicleForm, vin: event.target.value.toUpperCase() })}
                />
              </label>
              <button className="button secondary" type="button" onClick={() => void decodeVin()} disabled={vinBusy}>
                {vinBusy ? "Decoding…" : "Decode VIN"}
              </button>
              <input ref={vinPhotoRef} className="visually-hidden" type="file" accept="image/*" capture="environment" onChange={(event) => void scanVinPhoto(event.target.files?.[0])} />
              <button className="button primary" type="button" onClick={() => setVinScannerOpen(true)} disabled={vinBusy}>
                {vinBusy ? "Reading…" : "Auto-scan VIN"}
              </button>
              <button className="button ghost" type="button" onClick={() => vinPhotoRef.current?.click()} disabled={vinBusy}>
                Take VIN photo
              </button>
            </div>
            <div className="form-grid four">
              <label>
                Year
                <input data-field="vehicle-year" inputMode="numeric" value={vehicleForm.year} onChange={(event) => setVehicleForm({ ...vehicleForm, year: event.target.value })} />
              </label>
              <label>
                Make
                <input value={vehicleForm.make} onChange={(event) => setVehicleForm({ ...vehicleForm, make: event.target.value })} />
              </label>
              <label>
                Model
                <input value={vehicleForm.model} onChange={(event) => setVehicleForm({ ...vehicleForm, model: event.target.value })} />
              </label>
              <label>
                Trim
                <input value={vehicleForm.trim} onChange={(event) => setVehicleForm({ ...vehicleForm, trim: event.target.value })} />
              </label>
              <label className="span-two">
                Engine
                <input value={vehicleForm.engine} onChange={(event) => setVehicleForm({ ...vehicleForm, engine: event.target.value })} />
              </label>
              <label>
                Plate
                <input value={vehicleForm.license_plate} onChange={(event) => setVehicleForm({ ...vehicleForm, license_plate: event.target.value.toUpperCase() })} />
              </label>
              <label>
                Plate state
                <input value={vehicleForm.plate_state} onChange={(event) => setVehicleForm({ ...vehicleForm, plate_state: event.target.value.toUpperCase() })} />
              </label>
            </div>
          </section>

          <section className="panel">
            <h2>Visit details</h2>
            <div className="form-grid four">
              <label>
                Mileage in{settings.require_mileage && <span className="required-mark" aria-hidden="true"> *</span>}
                <input inputMode="numeric" data-field="mileage-in" required={settings.require_mileage} value={mileageIn} onChange={(event) => setMileageIn(event.target.value)} />
              </label>
              <label>
                Mileage out{settings.require_mileage && <span className="muted" style={{ fontWeight: 400 }}> (needed to close)</span>}
                <input inputMode="numeric" data-field="mileage-out" value={mileageOut} onChange={(event) => setMileageOut(event.target.value)} />
              </label>
              <label className="span-four">
                General customer notes <span className="muted" style={{ fontWeight: 400 }}>(optional — write each concern on its own service job below)</span>
                <textarea
                  rows={2}
                  readOnly={isTechnician}
                  placeholder={isTechnician ? "" : "Prints on customer documents. Example: Customer prefers a call before any additional work."}
                  value={concern}
                  onChange={(event) => setConcern(event.target.value)}
                />
              </label>
              <label className="span-four">
                Internal notes
                <textarea rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} />
              </label>
            </div>
          </section>
          </>
          )}
          </>
          ) : (
            <>
              <section className="panel invoice-workspace-summary">
                <div className="section-heading">
                  <div>
                    <h2>Invoice for {customerForm.name || "New customer"}</h2>
                    <p className="muted">Changes made to the charges below also change the repair order and estimate.</p>
                  </div>
                  {initialRo && <span className={`badge ${paid ? "paid" : "unpaid"}`}>{paid ? "Paid" : receivedSoFar > 0 ? "Partly paid" : "Unpaid"}</span>}
                </div>
                <div className="invoice-summary-grid">
                  <div>
                    <span>Vehicle</span>
                    <strong>{[vehicleForm.year, vehicleForm.make, vehicleForm.model, vehicleForm.trim].filter(Boolean).join(" ") || "Vehicle not entered"}</strong>
                    <small>{vehicleForm.vin ? `VIN ${vehicleForm.vin}` : "No VIN"}</small>
                  </div>
                  <div>
                    <span>Mileage</span>
                    <strong>{mileageIn || "—"} in / {mileageOut || "—"} out</strong>
                    <small>{vehicleForm.license_plate ? `Plate ${vehicleForm.license_plate}` : "No plate"}</small>
                  </div>
                  <div>
                    <span>Job status</span>
                    <strong>{statusLabel(status)}</strong>
                    <small>Switch back to Repair Order to edit customer, vehicle, or job details.</small>
                  </div>
                </div>
                {concern && <div className="invoice-concern"><span>Services requested / performed</span><p>{concern}</p></div>}
              </section>
            </>
          )}

      {settings.team_features_enabled && (canRestructureRo || (leadTeamId && initialRo && initialRo.team_id === leadTeamId)) && (
        <TechnicianAssignment
          ownerId={ownerId}
          leadTeamId={canRestructureRo ? null : leadTeamId}
          repairOrderId={initialRo?.id ?? null}
          workMode={settings.tech_work_mode ?? "technician"}
          initialTeamId={initialRo?.team_id ?? null}
          draft={dispatchDraft}
          onDraftChange={setDispatchDraft}
          onSaved={() => void syncEditVersion()}
        />
      )}

      {canRestructureRo && workspaceTab !== "invoice" && declinedWork.length > 0 && (
        <section className="panel declined-work-panel">
          <div className="declined-work-head">
            <h3>Declined last time</h3>
            <span className="muted">This vehicle&apos;s customer said no to {declinedWork.length === 1 ? "this" : "these"} on an earlier visit. Add one back to quote it again.</span>
          </div>
          <ul className="declined-work-list">
            {declinedWork.map((job) => (
              <li key={job.key}>
                <div className="declined-work-main">
                  <strong>{job.title}</strong>
                  <span className="muted">RO #{padRo(job.roNumber)} · {new Date(job.date).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</span>
                </div>
                {job.priority && <span className={`line-priority-tag priority-${job.priority}`}>{PRIORITY_LABEL[job.priority]}</span>}
                <span className="declined-work-total">{money(job.total)}</span>
                <button type="button" className="button small secondary" onClick={() => addDeclinedJob(job)}>+ Add to this RO</button>
                <button type="button" className="line-move-button" aria-label={`Hide ${job.title} for now`} title="Hide for now" onClick={() => setDismissedDeclined((current) => [...current, job.key])}>
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="panel line-items-panel">
        <div className="section-heading wrap">
          <div>
            <h2>{workspaceTab === "invoice" ? "Invoice lines" : "Lines & jobs"}</h2>
            <p className="muted">
              {workspaceTab === "invoice"
                ? "Declined jobs stay uncharged unless you record a separate authorization. Pending technician requests are never billed."
                : isTechnician
                  ? "Write what you found in Cause. Found something the customer didn't mention? Recommend a repair — it goes to the advisor to price and send."
                  : `One line per thing the customer asked for, jobs underneath. Labor defaults to ${money(settings.default_labor_rate)}/hr, parts ${settings.parts_pricing_mode === "matrix" ? "price from your parts matrix" : `to ${settings.default_parts_markup}% markup`}.`}
            </p>
          </div>
          <div className="button-row">
            {canRestructureRo && <button className="button primary" onClick={() => addConcernLine("request")}>+ Customer request</button>}
            {canRestructureRo && <button className="button primary" onClick={() => addConcernLine("customer")}>+ Customer concern</button>}
            <button className={`button ${isTechnician ? "primary" : "secondary"}`} onClick={addRecommendation}>+ Recommend repair</button>
            {canRestructureRo && <button className="button ghost" onClick={() => addItem("fee")}>+ Fee</button>}
            {canRestructureRo && <button className="button discount-button" onClick={() => addItem("discount")}>+ Discount</button>}
          </div>
        </div>

        {concernLines.length > 1 && (
          <div className="concern-lines-toolbar">
            <button type="button" className="link-button" onClick={() => setCollapsedLines(collapsedLines.length ? [] : concernLines.map((line) => line.id))}>
              {collapsedLines.length ? "Expand all lines" : "Collapse all lines"}
            </button>
          </div>
        )}
        <div className="concern-lines">
          {concernLines.map((line, lineIndex) => {
            const letter = lineLetter(lineIndex);
            const lineJobs = jobsForLine(line.id);
            const isInspection = line.kind === "inspection";
            // Customers' words belong to the advisor; a technician writes only their own recommendations.
            const textLocked = isTechnician && !isInspection;
            const lineIsUnsaved = !(initialRo?.concern_lines ?? []).some((saved) => saved.id === line.id);
            const canDeleteLine = canRestructureRo || (isTechnician && isInspection && lineIsUnsaved);
            const collapsed = collapsedLines.includes(line.id);
            // Advisors set priority on any line; a tech can on their own recommendations.
            const canSetPriority = canRestructureRo || (isTechnician && isInspection);
            const pendingCount = lineJobs.filter((group) => group.items[0].job_status === "pending_review").length;
            const lineTotal = lineJobs.reduce((sum, group) => sum + group.items.reduce((jobSum, item) => jobSum + item.quantity * item.unit_price, 0), 0);
            const textLabel = line.kind === "request" ? "What the customer wants" : line.kind === "customer" ? "The customer's concern, in their words" : isTechnician ? "Your recommendation" : "Tech recommendation";
            const textPlaceholder = line.kind === "request"
              ? "Example: Customer requests oil and filter change."
              : line.kind === "customer"
                ? "Example: Customer states dragging noise from under vehicle at low speeds."
                : "Example: Replace front brake pads and rotors";
            const causeLabel = isInspection ? "Why — what you found" : "Cause — what the tech found";
            const causePlaceholder = isInspection
              ? "Example: Front pads measured 2mm, rotors scored below spec."
              : "Example: Road tested and verified noise. RF wheel bearing has excessive play.";
            const fieldCount = 2 + (lineHasCause(line.kind) ? 1 : 0);
            return (
              <article className={`concern-line-card ${line.kind}${collapsed ? " collapsed" : ""}`} key={line.id}>
                <header className="concern-line-header">
                  <button
                    type="button"
                    className="concern-line-toggle"
                    aria-expanded={!collapsed}
                    aria-label={`${collapsed ? "Show" : "Hide"} Line ${letter}`}
                    onClick={() => setCollapsedLines((current) => (collapsed ? current.filter((id) => id !== line.id) : [...current, line.id]))}
                  >
                    <svg className="concern-line-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                    <span className="concern-line-letter">{letter}</span>
                    <span className="concern-line-title">
                      <span>Line {letter} · {LINE_KIND_LABEL[line.kind]}</span>
                      {/* The customer's words / the recommendation lead; the line type is the small label above. */}
                      <strong className={line.concern?.trim() ? "" : "is-empty"}>
                        {line.concern?.trim() || (isInspection ? "New recommendation — describe it below" : "New line — write what the customer wants below")}
                      </strong>
                    </span>
                  </button>
                  <div className="concern-line-meta">
                    {pendingCount > 0 && <span className="job-status-badge pending_review">{isTechnician ? "Sent to advisor" : "Needs your pricing"}</span>}
                    {lineJobs.length > 0 && <span className="muted">{lineJobs.length} job{lineJobs.length === 1 ? "" : "s"}{hideCostAndMargin ? "" : ` · ${money(lineTotal)}`}</span>}
                  </div>
                  {canSetPriority ? (
                    <label className={`line-priority-select priority-${line.priority ?? "none"}`}>
                      <span className="sr-only">Priority for Line {letter}</span>
                      <select
                        value={line.priority ?? ""}
                        onChange={(event) => setLinePriority(line.id, normalizePriority(event.target.value))}
                      >
                        <option value="">Priority…</option>
                        <option value="safety">Safety</option>
                        <option value="soon">Soon</option>
                        <option value="later">Can wait</option>
                      </select>
                    </label>
                  ) : line.priority ? (
                    <span className={`line-priority-tag priority-${line.priority}`}>{PRIORITY_LABEL[line.priority]}</span>
                  ) : null}
                  {canRestructureRo && concernLines.length > 1 && (
                    <div className="line-move-buttons" role="group" aria-label={`Move Line ${letter}`}>
                      <button type="button" className="line-move-button" aria-label={`Move Line ${letter} up`} title="Move up" disabled={lineIndex === 0} onClick={() => moveConcernLine(line.id, -1)}>
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.5V3.5M4 7.5l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                      </button>
                      <button type="button" className="line-move-button" aria-label={`Move Line ${letter} down`} title="Move down" disabled={lineIndex === concernLines.length - 1} onClick={() => moveConcernLine(line.id, 1)}>
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M4 8.5l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
                      </button>
                    </div>
                  )}
                  {(canDeleteLine || (canRestructureRo && !isInspection)) && (
                    <MoreMenu
                      ariaLabel={`Actions for Line ${letter}`}
                      items={[
                        canRestructureRo && line.kind === "customer" && { label: "Change to customer request", onClick: () => setLineKind(line.id, "request") },
                        canRestructureRo && line.kind === "request" && { label: "Change to customer concern", onClick: () => setLineKind(line.id, "customer") },
                        canDeleteLine && { label: "Delete line", onClick: () => void deleteConcernLine(line.id), danger: true },
                      ]}
                    />
                  )}
                </header>
                {!collapsed && (<>
                <div className={`concern-line-3c cols-${fieldCount}`}>
                  <label className="line-concern">
                    <span className="field-title">{textLabel}</span>
                    {textLocked
                      ? <span className="visibility-tag locked">Advisor only</span>
                      : <span className="visibility-tag customer">All documents</span>}
                    <textarea
                      rows={2}
                      data-line-text={line.id}
                      readOnly={textLocked}
                      placeholder={textLocked ? "Nothing written yet." : textPlaceholder}
                      value={line.concern ?? ""}
                      onChange={(event) => updateConcernLine(line.id, "concern", event.target.value)}
                    />
                  </label>
                  {lineHasCause(line.kind) && (
                    <label>
                      <span className="field-title">{causeLabel}</span>
                      <span className="visibility-tag customer">Estimate + invoice</span>
                      <textarea
                        rows={2}
                        placeholder={causePlaceholder}
                        value={line.cause ?? ""}
                        onChange={(event) => updateConcernLine(line.id, "cause", event.target.value)}
                      />
                    </label>
                  )}
                  <label>
                    <span className="field-title">Correction — what was done</span>
                    <span className="visibility-tag invoice">Invoice</span>
                    <textarea
                      rows={2}
                      data-line-correction={line.id}
                      placeholder={line.kind === "request" ? "Fill in after the work. Example: Performed oil and filter change, reset maintenance reminder." : "Fill in after the work. Example: Replaced RF hub bearing, road tested, noise gone."}
                      value={line.correction ?? ""}
                      onChange={(event) => updateConcernLine(line.id, "correction", event.target.value)}
                    />
                  </label>
                </div>
                <div className="concern-line-jobs">
                  {lineJobs.map((group, jobIndex) => renderJob(group, `${letter}${jobIndex + 1}`))}
                  {!lineJobs.length && (
                    <p className="concern-line-empty">
                      {isTechnician
                        ? "No jobs yet. If this needs work, request a job and the advisor will price it."
                        : line.kind === "customer"
                          ? "No job yet — add one now if you can price it at write-up, or leave it for the tech to diagnose and request."
                          : "No job yet."}
                    </p>
                  )}
                </div>
                <div className="concern-line-actions">
                  <button className="button small secondary" onClick={() => addServiceJob(line.id)}>
                    {isTechnician ? "+ Request job" : "+ Add job"}
                  </button>
                  {!isTechnician && (
                    <CannedJobPicker jobs={cannedJobs} onPick={(job) => addCannedJob(line.id, job)} />
                  )}
                </div>
                </>)}
              </article>
            );
          })}

          {unassignedJobs.length > 0 && (
            <section className="concern-line-card unassigned">
              <header className="concern-line-header">
                <div className="concern-line-title">
                  <span>Not on a line</span>
                  <strong>{canRestructureRo ? "Use each job's Line menu to move it under a concern" : "Jobs not yet assigned to a concern"}</strong>
                </div>
              </header>
              <div className="concern-line-jobs">
                {unassignedJobs.map((group, jobIndex) => renderJob(group, String(jobIndex + 1)))}
              </div>
            </section>
          )}

          {ungroupedItems.length > 0 && (
            <section className="ungrouped-charges">
              <div>
                <h3>Fees & Discounts</h3>
              </div>
              <div className="job-lines">
                {ungroupedItems.map((item) => (
                  <ChargeLine
                    key={item.id}
                    item={item}
                    changeItem={changeItem}
                    removeItem={() => setItems((current) => current.filter((entry) => entry.id !== item.id))}
                    hideCostAndMargin={hideCostAndMargin}
                    priceEditable={canRestructureRo}
                    laborRateEditable={laborRateEditable}
                    canRemove={canRestructureRo}
                  />
                ))}
              </div>
            </section>
          )}

          {!concernLines.length && !serviceGroups.length && !ungroupedItems.length && (
            <div className="empty-state">Add a concern line to begin building this repair order.</div>
          )}
        </div>
      </section>
        </div>

        {!isTechnician && (
        <aside className={`panel totals-sidebar ${workspaceTab === "invoice" ? "invoice-sidebar" : ""}`}>
          <h2>{workspaceTab === "invoice" ? "Invoice & payment" : "Current totals"}</h2>
          {/* Tax rate comes from Settings; it's only shown here once someone changes it for this RO (⋯ → Change tax rate). */}
          {(showTaxRate || Number(taxRate) !== Number(settings.sales_tax_rate)) && (
            <label data-field="tax-rate">
              Sales-tax rate % <span className="muted" style={{ fontWeight: 400 }}>(this RO · shop default {Number(settings.sales_tax_rate)}%)</span>
              <NumberInput value={taxRate} maxDecimals={3} onChange={setTaxRate} />
            </label>
          )}
          {initialRo && initialRo.status !== "voided" ? (
            <section className="ro-status-box" aria-label="Repair order status and payment">
              <div className="ro-status-row">
                <span>Repair order</span>
                <strong className={initialRo.status === "completed" ? "is-closed" : "is-open"}>{initialRo.status === "completed" ? "Closed" : "Open"}</strong>
                {initialRo.status === "completed"
                  ? <button type="button" className="button small ghost" onClick={() => void reopenRo()}>Reopen</button>
                  : <button type="button" className="button small secondary" onClick={() => void closeRo()}>Close RO</button>}
              </div>
              <div className="ro-status-row">
                <span>Payment</span>
                <strong className={initialRo.paid ? "is-paid" : receivedSoFar > 0 ? "is-partial" : "is-open"}>
                  {initialRo.paid ? "Paid" : receivedSoFar > 0 ? "Partly paid" : "Unpaid"}
                </strong>
                {!payForm && paidWithoutRecords && (
                  <button type="button" className="button small ghost" onClick={() => void setPaymentStatus(false)}>Mark unpaid</button>
                )}
              </div>
              {payments.length > 0 && (
                <ul className="payment-list">
                  {payments.map((payment) => (
                    <li key={payment.id}>
                      <span className="payment-what">
                        <strong>{paymentMethodLabel(payment)}</strong>
                        <small>
                          {new Date(payment.created_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                          {payment.confirmation_note ? ` · ${payment.confirmation_note}` : ""}
                        </small>
                      </span>
                      <span className="payment-amount">{money(Number(payment.amount))}</span>
                      {payment.processor === "manual" && (
                        <button type="button" className="payment-remove" disabled={payBusy} aria-label={`Remove ${money(Number(payment.amount))} payment`} title="Remove (entered by mistake)" onClick={() => void removePayment(payment)}>×</button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {(receivedSoFar > 0 || payForm) && (
                <div className={`payment-balance${invoiceBalance > 0 ? "" : " is-zero"}`}>
                  <span>{invoiceBalance > 0 ? "Still owed" : "Balance"}</span>
                  <strong>{money(invoiceBalance)}</strong>
                </div>
              )}
              {!payForm && !initialRo.paid && invoiceBalance > 0 && paymentsLoaded && (
                <button type="button" className="button primary record-payment-button" onClick={openPayForm}>Record payment</button>
              )}
              {payForm && (
                <div className="payment-form">
                  <div className="segmented payment-methods" role="group" aria-label="How they paid">
                    {COUNTER_METHODS.map((method) => (
                      <button key={method.value} type="button" aria-pressed={payForm.method === method.value} className={payForm.method === method.value ? "active" : ""} onClick={() => setPayForm({ ...payForm, method: method.value })}>
                        {method.label}
                      </button>
                    ))}
                  </div>
                  <label>
                    Amount
                    <NumberInput value={payForm.amount} format="money" ariaLabel="Amount paid" onChange={(value) => setPayForm({ ...payForm, amount: value })} />
                  </label>
                  <label>
                    {payForm.method === "check" ? "Check number (optional)" : "Note (optional)"}
                    <input value={payForm.note} maxLength={80} placeholder={payForm.method === "check" ? "Example: 1042" : payForm.method === "card" ? "Example: Visa on the shop terminal" : ""} onChange={(event) => setPayForm({ ...payForm, note: event.target.value })} />
                  </label>
                  <p className="sidebar-help">
                    {toCents(payForm.amount) >= toCents(invoiceBalance)
                      ? initialRo.status === "completed" ? "This pays it off and marks the RO paid." : "This pays it off, closes the RO and marks it paid."
                      : "Less than the full amount is fine. It's saved as a deposit and the rest stays owed."}
                  </p>
                  <div className="payment-form-actions">
                    <button type="button" className="button small ghost" disabled={payBusy} onClick={() => setPayForm(null)}>Cancel</button>
                    <button type="button" className="button small primary" disabled={payBusy} onClick={() => void recordPayment()}>{payBusy ? "Saving…" : "Save payment"}</button>
                  </div>
                </div>
              )}
              {!payForm && (
                <p className="sidebar-help">
                  {initialRo.paid && receivedSoFar > 0 && invoiceBalance > 0
                    ? "The invoice went up after it was paid. Take × off a payment to reopen it, or add the extra work to a new RO."
                    : initialRo.paid && initialRo.paid_at
                      ? `Paid ${new Date(initialRo.paid_at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}.`
                      : !initialRo.paid && receivedSoFar > 0 && invoiceBalance === 0
                        ? "Paid in full. Close the RO to finish it."
                        : "Cash, check or a card on your own terminal: use Record payment. Online payments show up here on their own."}
                </p>
              )}
              {!payForm && !initialRo.paid && receivedSoFar > 0 && invoiceBalance === 0 && (
                <button type="button" className="button small primary" onClick={() => void setPaymentStatus(true)}>Close RO &amp; mark paid</button>
              )}
            </section>
          ) : (
            <p className="sidebar-help">Save this RO to close it or record payment.</p>
          )}
          <div className="totals-box">
            <div><span>Subtotal</span><strong>{money(displayedTotals.subtotal)}</strong></div>
            <div><span>Tax ({Number(taxRate)}%)</span><strong>{money(displayedTotals.tax)}</strong></div>
            <div className="grand-total"><span>{workspaceTab === "invoice" ? "Billable total" : approvedOnly.active ? "Approved total" : "Estimate total"}</span><strong>{money(displayedTotals.total)}</strong></div>
            {workspaceTab !== "invoice" && approvedOnly.active && Math.abs(totals.total - displayedTotals.total) > 0.005 && (
              <div className="totals-full-estimate"><span>Full estimate (incl. unapproved)</span><strong>{money(totals.total)}</strong></div>
            )}
          </div>
          {workspaceTab === "invoice" && hasCustomerAuthorizationResponse && (
            <p className="sidebar-help invoice-authorization-help">Approved services and jobs with separately recorded authorization are billed. Other declined recommendations are not charged.</p>
          )}
          {workspaceTab === "invoice" && authorizationOverage > 0.01 && (
            <div className="invoice-authorization-warning" role="alert">
              <strong>Invoice exceeds authorization by {money(authorizationOverage)}</strong>
              <span>The original signed amount is unchanged. Record separate authorization for added work before billing it.</span>
            </div>
          )}
          {!hideCostAndMargin && (
            <section className="ro-profit-summary">
              <div className="ro-profit-title"><strong>Internal RO profit</strong><span>Private</span></div>
              <div><span>Revenue</span><strong>{money(profitSummary.revenue)}</strong></div>
              <div><span>Recorded cost</span><strong>{money(profitSummary.cost)}</strong></div>
              <div className={profitSummary.profit >= 0 ? "positive" : "negative"}><span>Gross profit</span><strong>{money(profitSummary.profit)}</strong></div>
              <div className={profitSummary.margin >= 0 ? "positive" : "negative"}><span>Gross margin</span><strong>{profitSummary.margin.toFixed(1)}%</strong></div>
              {profitSummary.hasParts && (
                <>
                  <div className="ro-profit-subhead"><strong>Parts</strong></div>
                  <div><span>Parts sales</span><strong>{money(profitSummary.partsRevenue)}</strong></div>
                  <div><span>Parts cost</span><strong>{money(profitSummary.cost)}</strong></div>
                  <div className={profitSummary.partsProfit >= 0 ? "positive" : "negative"}><span>Parts profit</span><strong>{money(profitSummary.partsProfit)}</strong></div>
                  <div className={profitSummary.partsMargin >= 0 ? "positive" : "negative"}><span>Parts margin</span><strong>{profitSummary.partsMargin.toFixed(1)}%</strong></div>
                  {profitSummary.partsMissingCost > 0 && (
                    <small className="ro-profit-warning">{profitSummary.partsMissingCost} part{profitSummary.partsMissingCost === 1 ? " has" : "s have"} no cost entered, so parts profit reads high.</small>
                  )}
                </>
              )}
              <small>{profitSummary.approvedOnly ? "Approved work only." : profitSummary.usesAuthorization ? "Includes separately authorized jobs." : "All currently listed services."} Labor and overhead are not deducted.</small>
            </section>
          )}
        </aside>
        )}
      </div>

      <div className="bottom-actions workspace-bottom-actions" data-dirty={dirty ? "yes" : "no"}>
        {!isTechnician && initialRo && (
          <button
            type="button"
            className="totals-jump"
            onClick={() => document.querySelector(".totals-sidebar")?.scrollIntoView({ behavior: "smooth", block: "start" })}
            aria-label={`Total ${money(displayedTotals.total)}. Jump to totals, payment and Close RO`}
          >
            <span>Total</span> <strong>{money(displayedTotals.total)}</strong>
          </button>
        )}
        {isSample ? (
          <>
            <span className="unsaved-note" role="status">Sample · not saved</span>
            <button className="button primary" onClick={onCancel}>Close sample</button>
          </>
        ) : (
          <>
            {dirty && <span className="unsaved-note" role="status">Unsaved changes</span>}
            <button className="button ghost" onClick={onCancel}>{dirty ? "Discard changes" : "Back"}</button>
            <button className="button primary" onClick={() => void save()} disabled={busy}>{busy ? "Saving…" : initialRo ? "Save changes" : "Save repair order"}</button>
          </>
        )}
      </div>
    </section>
  );
}

// Dispatch box on an RO: which team has it, and which techs are on it. What it does for techs depends
// on the shop's "How do technicians get work?" setting (enforced in the database by staff_can_work_ro).
type DispatchDraft = { teamId: string | null; techIds: string[] };

function TechnicianAssignment({
  ownerId,
  leadTeamId = null,
  repairOrderId,
  workMode,
  initialTeamId,
  draft,
  onDraftChange,
  onSaved,
}: {
  /** Called after a pick is written straight to a saved RO. */
  onSaved?: () => void;
  ownerId: string;
  /** A lead tech: only their own team's techs, and the team itself can't be changed. */
  leadTeamId?: string | null;
  /** Null while writing up a new RO: picks are held here and saved along with the RO. */
  repairOrderId: string | null;
  workMode: TechWorkMode;
  initialTeamId: string | null;
  draft?: DispatchDraft;
  onDraftChange?: (draft: DispatchDraft) => void;
}) {
  const isDraft = !repairOrderId;
  const [technicians, setTechnicians] = useState<StaffMember[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);
  const [savedTeamId, setTeamId] = useState<string | null>(initialTeamId);
  const [savedAssignedIds, setAssignedIds] = useState<string[]>([]);
  const teamId = isDraft ? draft?.teamId ?? null : savedTeamId;
  const assignedIds = isDraft ? draft?.techIds ?? [] : savedAssignedIds;
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useToastMessage();
  // Techs who recommended work on this car that isn't done: they keep the car unless overridden.
  const [recommenderIds, setRecommenderIds] = useState<string[]>([]);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [techSearch, setTechSearch] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  async function loadAll() {
    if (repairOrderId) {
      const { data } = await supabase.from("line_items").select("recommended_by, job_status, job_progress").eq("repair_order_id", repairOrderId).not("recommended_by", "is", null);
      setRecommenderIds([...new Set(((data ?? []) as Array<{ recommended_by: string; job_status: string | null; job_progress: string | null }>)
        .filter((row) => row.job_status !== "declined" && row.job_progress !== "done")
        .map((row) => row.recommended_by))]);
    }
    const [staffResult, assignmentsResult, teamsResult] = await Promise.all([
      supabase.from("staff").select("*").eq("role", "technician").eq("active", true).order("name"),
      repairOrderId
        ? supabase.from("repair_order_technicians").select("staff_id").eq("repair_order_id", repairOrderId)
        : Promise.resolve({ data: [] as Array<{ staff_id: string }>, error: null }),
      supabase.from("teams").select("id, name").order("name"),
    ]);
    if (staffResult.error) setMessage(staffResult.error.message);
    if (assignmentsResult.error) setMessage(assignmentsResult.error.message);
    const allTechs = (staffResult.data ?? []) as StaffMember[];
    setTechnicians(leadTeamId ? allTechs.filter((tech) => tech.team_id === leadTeamId) : allTechs);
    setTeams((teamsResult.data ?? []) as Team[]);
    setAssignedIds(((assignmentsResult.data ?? []) as Array<{ staff_id: string }>).map((row) => row.staff_id));
    setLoading(false);
  }
  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repairOrderId]);
  async function toggle(staffId: string, assign: boolean) {
    if (isDraft) {
      onDraftChange?.({
        teamId,
        techIds: assign ? [...assignedIds, staffId] : assignedIds.filter((id) => id !== staffId),
      });
      return;
    }
    // Taking off a tech who recommended open work on this car needs a second, deliberate tap.
    if (!assign && recommenderIds.includes(staffId) && confirmRemove !== staffId) {
      setConfirmRemove(staffId);
      return;
    }
    setBusy(true);
    setMessage("");
    const force = !assign && confirmRemove === staffId;
    setConfirmRemove(null);
    const { error } = assign
      ? await supabase.from("repair_order_technicians").insert({ owner_id: ownerId, repair_order_id: repairOrderId, staff_id: staffId })
      : await supabase.rpc("remove_tech_from_ro", { p_ro: repairOrderId, p_staff: staffId, p_force: force });
    if (error) setMessage(/RECOMMENDED_WORK/.test(error.message)
      ? "That tech recommended work on this car that isn't done yet, so they stay on it. Tap them again and choose Remove anyway to override."
      : error.message);
    else onSaved?.();
    await loadAll();
    setBusy(false);
  }
  async function chooseTeam(nextTeamId: string | null) {
    if (isDraft) {
      onDraftChange?.({ teamId: nextTeamId, techIds: assignedIds });
      return;
    }
    setBusy(true);
    setMessage("");
    const previous = teamId;
    setTeamId(nextTeamId);
    const { error } = await supabase.from("repair_orders").update({ team_id: nextTeamId }).eq("id", repairOrderId);
    if (error) {
      setTeamId(previous);
      setMessage(error.message);
    } else onSaved?.();
    setBusy(false);
  }
  const teamName = (id: string | null) => teams.find((team) => team.id === id)?.name;
  const help = leadTeamId
    ? `You lead ${teamName(leadTeamId) ?? "this team"}: pick who on the team works this car. They'll see it on their list.`
    : workMode === "open"
    ? "Open shop: every tech can already work this RO. Tag who's on it so everyone knows."
    : workMode === "team"
      ? "Pick the team that has this car — everyone on it can work it. Add a specific tech if needed."
      : "Only the techs you add here can see and work this RO.";
  // Team mode: that team's techs first.
  const sortedTechs = [...technicians].sort((a, b) =>
    Number(b.team_id === teamId && Boolean(teamId)) - Number(a.team_id === teamId && Boolean(teamId)) || a.name.localeCompare(b.name));
  // A shop with no techs or teams set up has nobody to dispatch to: no empty box in the way.
  if (!loading && !leadTeamId && technicians.length === 0 && teams.length === 0) return null;
  return (
    <section className="panel dispatch-panel">
      <div className="dispatch-heading">
        <h3>Dispatch</h3>
        <span className="muted">{help}{isDraft ? " Saved with the repair order." : ""}</span>
      </div>
      {message && <div className="notice">{message}</div>}
      {loading ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="dispatch-body">
          {leadTeamId ? (
            <div className="dispatch-team dispatch-team-fixed"><span>Team</span><strong>{teamName(leadTeamId) ?? "Your team"}</strong></div>
          ) : teams.length > 0 && (
            <label className="dispatch-team">
              Team
              <select value={teamId ?? ""} disabled={busy} onChange={(event) => void chooseTeam(event.target.value || null)}>
                <option value="">{workMode === "team" ? "Choose a team…" : "No team"}</option>
                {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
              </select>
            </label>
          )}
          <div className="dispatch-techs">
            <span className="dispatch-label">Technicians</span>
            {!technicians.length ? (
              <span className="muted">{leadTeamId ? "No other techs on your team yet. The owner adds them in Settings → Staff." : "No active technicians yet. Add them in Settings → Staff."}</span>
            ) : (
              <>
              <div className="dispatch-tech-buttons">
                {(sortedTechs.length > 4 ? sortedTechs.filter((tech) => assignedIds.includes(tech.id)) : sortedTechs).map((tech) => {
                  const assigned = assignedIds.includes(tech.id);
                  const recommended = recommenderIds.includes(tech.id);
                  if (assigned && confirmRemove === tech.id) {
                    return (
                      <span key={tech.id} className="dispatch-confirm">
                        <span>{tech.name} recommended work here that isn&apos;t done.</span>
                        <button type="button" className="button small danger" disabled={busy} onClick={() => void toggle(tech.id, false)}>Remove anyway</button>
                        <button type="button" className="button small ghost" onClick={() => setConfirmRemove(null)}>Keep</button>
                      </span>
                    );
                  }
                  return (
                    <button
                      key={tech.id}
                      type="button"
                      className={`button small ${assigned ? "primary" : "secondary"}`}
                      disabled={busy}
                      onClick={() => void toggle(tech.id, !assigned)}
                      title={tech.team_id ? `Team: ${teamName(tech.team_id) ?? ""}` : undefined}
                    >
                      {assigned ? "✓ " : "+ "}{tech.name}
                      {workMode === "team" && teamId && tech.team_id === teamId && <span className="dispatch-team-tag">team</span>}
                      {assigned && recommended && <span className="dispatch-team-tag" title="Recommended work on this car — stays on it by default">recommended</span>}
                    </button>
                  );
                })}
              </div>

            {sortedTechs.length > 4 && (() => {
              // Bigger shops: a searchable list instead of a wall of buttons. Team techs first.
              const query = techSearch.trim().toLowerCase();
              const options = sortedTechs.filter((tech) => !assignedIds.includes(tech.id)
                && (!query || tech.name.toLowerCase().includes(query) || (teamName(tech.team_id) ?? "").toLowerCase().includes(query)));
              return (
                <div className="tech-picker">
                  <input
                    type="search"
                    className="tech-picker-input"
                    placeholder={assignedIds.length ? "Add another tech…" : "Search techs to add…"}
                    value={techSearch}
                    disabled={busy}
                    onFocus={() => setPickerOpen(true)}
                    onBlur={() => window.setTimeout(() => setPickerOpen(false), 150)}
                    onChange={(event) => { setTechSearch(event.target.value); setPickerOpen(true); }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && options[0]) {
                        event.preventDefault();
                        void toggle(options[0].id, true);
                        setTechSearch("");
                      }
                      if (event.key === "Escape") setPickerOpen(false);
                    }}
                  />
                  {pickerOpen && (
                    <ul className="tech-picker-list" role="listbox">
                      {options.length ? options.map((tech) => (
                        <li key={tech.id}>
                          <button
                            type="button"
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => { void toggle(tech.id, true); setTechSearch(""); }}
                          >
                            <span>{tech.name}</span>
                            {tech.team_id && <small className={tech.team_id === teamId ? "same-team" : ""}>{teamName(tech.team_id)}</small>}
                          </button>
                        </li>
                      )) : <li className="tech-picker-empty">{query ? "No tech matches that." : "Everyone's already on this car."}</li>}
                    </ul>
                  )}
                </div>
              );
            })()}
              </>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

async function compressPhoto(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const maxDimension = 1600;
  const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return await new Promise<Blob>((resolve, reject) => canvas.toBlob(
    (blob) => blob ? resolve(blob) : reject(new Error("Could not prepare the photo.")),
    "image/jpeg",
    0.8
  ));
}

function JobPhotos({ ownerId, repairOrderId, serviceGroupId }: { ownerId: string; repairOrderId: string; serviceGroupId: string }) {
  const [photos, setPhotos] = useState<EstimatePhoto[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useToastMessage();

  async function loadPhotos() {
    const { data, error } = await supabase.from("estimate_photos").select("*")
      .eq("repair_order_id", repairOrderId).eq("service_group_id", serviceGroupId).order("sort_order");
    if (error) { setMessage(error.message); return; }
    const withUrls = await Promise.all(((data ?? []) as EstimatePhoto[]).map(async (photo) => {
      const result = await supabase.storage.from("estimate-photos").createSignedUrl(photo.storage_path, 3600);
      return { ...photo, signed_url: result.data?.signedUrl };
    }));
    setPhotos(withUrls);
  }

  useEffect(() => { void loadPhotos(); }, [repairOrderId, serviceGroupId]);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true); setMessage("");
    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith("image/")) continue;
        const compressed = await compressPhoto(file);
        const path = `${ownerId}/${repairOrderId}/${serviceGroupId}/${crypto.randomUUID()}.jpg`;
        const uploadResult = await supabase.storage.from("estimate-photos").upload(path, compressed, { contentType: "image/jpeg" });
        if (uploadResult.error) throw uploadResult.error;
        const insertResult = await supabase.from("estimate_photos").insert({
          owner_id: ownerId, repair_order_id: repairOrderId, service_group_id: serviceGroupId,
          storage_path: path, caption: null, sort_order: photos.length,
        });
        if (insertResult.error) {
          await supabase.storage.from("estimate-photos").remove([path]);
          throw insertResult.error;
        }
      }
      await loadPhotos();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Photo upload failed.");
    } finally { setBusy(false); }
  }

  async function saveCaption(photo: EstimatePhoto, caption: string) {
    setPhotos((current) => current.map((entry) => entry.id === photo.id ? { ...entry, caption } : entry));
    const { error } = await supabase.from("estimate_photos").update({ caption: valueOrNull(caption) }).eq("id", photo.id);
    if (error) setMessage(error.message);
  }

  async function removePhoto(photo: EstimatePhoto) {
    if (!window.confirm("Delete this job photo?")) return;
    setBusy(true); setMessage("");
    const storageResult = await supabase.storage.from("estimate-photos").remove([photo.storage_path]);
    const tableResult = storageResult.error ? null : await supabase.from("estimate_photos").delete().eq("id", photo.id);
    if (storageResult.error || tableResult?.error) setMessage(storageResult.error?.message || tableResult?.error?.message || "Delete failed.");
    else setPhotos((current) => current.filter((entry) => entry.id !== photo.id));
    setBusy(false);
  }

  return (
    <section className="job-photos">
      <div className="job-photo-heading">
        <div><strong>Photos</strong><small>The customer sees these with this job on the estimate.</small></div>
        {busy ? <span className="button small secondary photo-upload-button disabled">Uploading…</span> : (
          <div className="photo-upload-buttons">
            {/* Opens the camera straight away on a phone. */}
            <label className="button small secondary photo-upload-button">
              Take photo
              <input type="file" accept="image/*" capture="environment" multiple onChange={(event) => { void upload(event.target.files); event.target.value = ""; }} />
            </label>
            {/* No capture attribute: the phone offers the photo library / camera roll. */}
            <label className="button small secondary photo-upload-button">
              Choose photos
              <input type="file" accept="image/*" multiple onChange={(event) => { void upload(event.target.files); event.target.value = ""; }} />
            </label>
          </div>
        )}
      </div>
      {photos.length > 0 && <div className="job-photo-grid">{photos.map((photo) => (
        <article className="job-photo-card" key={photo.id}>
          {photo.signed_url && <img src={photo.signed_url} alt={photo.caption || "Service job photo"} />}
          <input placeholder="Add a customer-facing caption…" value={photo.caption ?? ""}
            onChange={(event) => setPhotos((current) => current.map((entry) => entry.id === photo.id ? { ...entry, caption: event.target.value } : entry))}
            onBlur={(event) => void saveCaption(photo, event.target.value)} />
          <button className="button small danger" disabled={busy} onClick={() => void removePhoto(photo)}>Delete photo</button>
        </article>
      ))}</div>}
      {message && <div className="notice">{message}</div>}
    </section>
  );
}

const MAX_VIDEO_BYTES = 200 * 1024 * 1024; // 200MB — generous for a 1-2 minute phone clip, keeps a mis-tap from eating the whole R2 free tier in one upload.

function JobVideos({ ownerId, repairOrderId, serviceGroupId }: { ownerId: string; repairOrderId: string; serviceGroupId: string }) {
  const [videos, setVideos] = useState<EstimateVideo[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useToastMessage();
  const [playing, setPlaying] = useState<{ id: string; url: string } | null>(null);

  async function authHeader() {
    const { data } = await supabase.auth.getSession();
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error("Your session expired. Sign in again.");
    return { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` };
  }

  async function loadVideos() {
    const { data, error } = await supabase.from("estimate_videos").select("*")
      .eq("repair_order_id", repairOrderId).eq("service_group_id", serviceGroupId).order("sort_order");
    if (error) { setMessage(error.message); return; }
    setVideos((data ?? []) as EstimateVideo[]);
  }

  useEffect(() => { void loadVideos(); }, [repairOrderId, serviceGroupId]);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true); setMessage("");
    try {
      for (const file of Array.from(files)) {
        if (!file.type.startsWith("video/")) continue;
        if (file.size > MAX_VIDEO_BYTES) throw new Error(`${file.name} is larger than 200MB — trim it and try again.`);
        const headers = await authHeader();
        const urlResponse = await fetch("/.netlify/functions/create-video-upload-url", {
          method: "POST", headers, body: JSON.stringify({ repairOrderId, contentType: file.type || "video/mp4" }),
        });
        const urlBody = await urlResponse.json() as { uploadUrl?: string; key?: string; contentType?: string; error?: string };
        if (!urlResponse.ok || !urlBody.uploadUrl || !urlBody.key) throw new Error(urlBody.error || "Could not start the video upload.");
        const putResponse = await fetch(urlBody.uploadUrl, { method: "PUT", headers: { "Content-Type": urlBody.contentType || file.type }, body: file });
        if (!putResponse.ok) throw new Error("Uploading the video failed — check your connection and try again.");
        const insertResult = await supabase.from("estimate_videos").insert({
          owner_id: ownerId, repair_order_id: repairOrderId, service_group_id: serviceGroupId,
          storage_key: urlBody.key, content_type: urlBody.contentType || file.type, caption: null, sort_order: videos.length,
        });
        if (insertResult.error) throw insertResult.error;
      }
      await loadVideos();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Video upload failed.");
    } finally { setBusy(false); }
  }

  async function playVideo(video: EstimateVideo) {
    setMessage("");
    try {
      const headers = await authHeader();
      const response = await fetch("/.netlify/functions/get-video-url", {
        method: "POST", headers, body: JSON.stringify({ videoId: video.id }),
      });
      const body = await response.json() as { url?: string; error?: string };
      if (!response.ok || !body.url) throw new Error(body.error || "Could not load this video.");
      // Play inline rather than window.open: opening a tab after an async fetch gets silently blocked
      // by pop-up blockers (no error, nothing happens), which is exactly how this first failed.
      setPlaying({ id: video.id, url: body.url });
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not load this video.");
    }
  }

  async function saveCaption(video: EstimateVideo, caption: string) {
    setVideos((current) => current.map((entry) => entry.id === video.id ? { ...entry, caption } : entry));
    const { error } = await supabase.from("estimate_videos").update({ caption: valueOrNull(caption) }).eq("id", video.id);
    if (error) setMessage(error.message);
  }

  async function removeVideo(video: EstimateVideo) {
    if (!window.confirm("Delete this job video? This cannot be undone.")) return;
    setBusy(true); setMessage("");
    // Only the database row is deleted here — the R2 object is left in place. Cheap enough at this
    // scale (storage overage is $0.015/GB) that a periodic cleanup job isn't worth building yet;
    // revisit if orphaned objects ever become a real cost.
    const { error } = await supabase.from("estimate_videos").delete().eq("id", video.id);
    if (error) setMessage(error.message);
    else setVideos((current) => current.filter((entry) => entry.id !== video.id));
    setBusy(false);
  }

  return (
    <section className="job-photos">
      <div className="job-photo-heading">
        <div><strong>Videos</strong><small>The customer sees these with this job on the estimate.</small></div>
        {busy ? <span className="button small secondary photo-upload-button disabled">Uploading…</span> : (
          <div className="photo-upload-buttons">
            <label className="button small secondary photo-upload-button">
              Record video
              <input type="file" accept="video/*" capture="environment" onChange={(event) => { void upload(event.target.files); event.target.value = ""; }} />
            </label>
            <label className="button small secondary photo-upload-button">
              Choose videos
              <input type="file" accept="video/*" multiple onChange={(event) => { void upload(event.target.files); event.target.value = ""; }} />
            </label>
          </div>
        )}
      </div>
      {videos.length > 0 && <div className="job-photo-grid">{videos.map((video) => (
        <article className={`job-photo-card ${playing?.id === video.id ? "playing" : ""}`} key={video.id}>
          {playing?.id === video.id ? (
            <>
              <video className="job-video-player" src={playing.url} controls autoPlay playsInline
                onError={() => setMessage("This video can't be played in this browser (phone clips are sometimes in a format Chrome on Windows can't play). Use the download link below, or try on a phone or Safari.")} />
              <a className="button small secondary job-video-link" href={playing.url} target="_blank" rel="noopener noreferrer">Open / download file</a>
            </>
          ) : (
            <button type="button" className="job-video-poster" onClick={() => void playVideo(video)} aria-label="Play video">
              <span>▶</span><small>Tap to play</small>
            </button>
          )}
          <input placeholder="Add a customer-facing caption…" value={video.caption ?? ""}
            onChange={(event) => setVideos((current) => current.map((entry) => entry.id === video.id ? { ...entry, caption: event.target.value } : entry))}
            onBlur={(event) => void saveCaption(video, event.target.value)} />
          <button className="button small danger" disabled={busy} onClick={() => void removeVideo(video)}>Delete video</button>
        </article>
      ))}</div>}
      {message && <div className="notice">{message}</div>}
    </section>
  );
}

// ---- Alerts bell ---------------------------------------------------------------------------
// Alerts are created by the database (tech finished a car, tech recommends work, advisor or
// customer approved work). This shows them, live, and lets each person turn on email copies.
const ALERTS_CHANGED_EVENT = "ro-alerts-changed";
type AlertRow = { id: string; repair_order_id: string | null; kind: string; title: string; body: string | null; created_at: string; read_at: string | null };

function timeAgo(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function AlertBell({ userId, onOpenRo }: { userId: string; onOpenRo: (repairOrderId: string) => void }) {
  const [alerts, setAlerts] = useState<AlertRow[]>([]);
  const [open, setOpen] = useState(false);
  const [emailAlerts, setEmailAlerts] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [panelPos, setPanelPos] = useState<{ top: number; left: number; width: number } | null>(null);
  // The panel is pinned to the window, under the bell, and never runs off either edge.
  const placePanel = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(380, window.innerWidth - 24);
    const left = Math.min(Math.max(12, rect.right - width), window.innerWidth - width - 12);
    setPanelPos({ top: rect.bottom + 8, left, width });
  }, []);
  useEffect(() => {
    if (!open) return;
    placePanel();
    window.addEventListener("resize", placePanel);
    window.addEventListener("scroll", placePanel, true);
    return () => { window.removeEventListener("resize", placePanel); window.removeEventListener("scroll", placePanel, true); };
  }, [open, placePanel]);

  const load = useCallback(async () => {
    const { data } = await supabase
      .from("notifications")
      .select("id, repair_order_id, kind, title, body, created_at, read_at")
      .order("created_at", { ascending: false })
      .limit(30);
    setAlerts((data ?? []) as AlertRow[]);
  }, []);

  useEffect(() => {
    void load();
    void supabase.from("user_preferences").select("email_alerts").eq("user_id", userId).maybeSingle()
      .then(({ data }) => setEmailAlerts(Boolean((data as { email_alerts?: boolean } | null)?.email_alerts)));
    const channel = supabase
      .channel(`alerts-${userId}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "notifications", filter: `recipient_user_id=eq.${userId}` }, (payload) => {
        const row = payload.new as AlertRow;
        setAlerts((current) => [row, ...current.filter((entry) => entry.id !== row.id)].slice(0, 30));
        notify(row.title, "info");
      })
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "notifications", filter: `recipient_user_id=eq.${userId}` }, (payload) => {
        const row = payload.new as AlertRow;
        setAlerts((current) => current.map((entry) => (entry.id === row.id ? { ...entry, ...row } : entry)));
      })
      .subscribe();
    // Backups for when the live connection drops (sleeping phones, spotty Wi-Fi, background tabs):
    // refresh when the tab comes back, when the app says alerts changed, and every 30 seconds.
    const onFocus = () => { void load(); };
    window.addEventListener("focus", onFocus);
    window.addEventListener(ALERTS_CHANGED_EVENT, onFocus);
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, 30000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(ALERTS_CHANGED_EVENT, onFocus);
      window.clearInterval(timer);
      void supabase.removeChannel(channel);
    };
  }, [userId, load]);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", close); window.removeEventListener("keydown", onKey); };
  }, [open]);

  const unread = alerts.filter((alert) => !alert.read_at).length;

  async function markAllRead() {
    const now = new Date().toISOString();
    setAlerts((current) => current.map((alert) => (alert.read_at ? alert : { ...alert, read_at: now })));
    await supabase.from("notifications").update({ read_at: now }).is("read_at", null);
  }

  function openAlert(alert: AlertRow) {
    setOpen(false);
    // Show it as read right away; the database update happens when the RO opens.
    const now = new Date().toISOString();
    setAlerts((current) => current.map((entry) => (entry.repair_order_id === alert.repair_order_id && !entry.read_at ? { ...entry, read_at: now } : entry)));
    if (alert.repair_order_id) onOpenRo(alert.repair_order_id);
  }

  async function toggleEmail(next: boolean) {
    setEmailAlerts(next);
    const { error } = await supabase.from("user_preferences").upsert({ user_id: userId, email_alerts: next }, { onConflict: "user_id" });
    if (error) {
      setEmailAlerts(!next);
      notify(`Couldn't save the email setting: ${error.message}`, "error");
    } else {
      notify(next ? "You'll get these alerts by email too." : "Email alerts turned off.", "success");
    }
  }

  return (
    <div className="alert-bell" ref={ref}>
      <button ref={buttonRef} type="button" className="button secondary alert-bell-button" aria-label={`Alerts${unread ? `, ${unread} unread` : ""}`} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span aria-hidden="true">🔔</span>
        {unread > 0 && <span className="alert-bell-count">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div
          className="alert-panel"
          role="dialog"
          aria-label="Alerts"
          style={panelPos ? { position: "fixed", top: panelPos.top, left: panelPos.left, right: "auto", width: panelPos.width } : undefined}
        >
          <div className="alert-panel-head">
            <strong>Alerts</strong>
            {unread > 0 && <button type="button" className="link-button" onClick={() => void markAllRead()}>Mark all read</button>}
          </div>
          <div className="alert-list">
            {!alerts.length && <p className="muted alert-empty">Nothing yet. You&apos;ll see it here when a tech finishes a car, recommends work, or work gets approved.</p>}
            {alerts.map((alert) => (
              <button key={alert.id} type="button" className={`alert-item ${alert.read_at ? "" : "unread"} kind-${alert.kind}`} onClick={() => openAlert(alert)}>
                <span className="alert-title">{alert.title}</span>
                {alert.body && <span className="alert-body">{alert.body}</span>}
                <span className="alert-time">{timeAgo(alert.created_at)}</span>
              </button>
            ))}
          </div>
          <label className="checkbox-row compact alert-email-toggle">
            <input type="checkbox" checked={emailAlerts} onChange={(event) => void toggleEmail(event.target.checked)} />
            Email me these alerts too
          </label>
        </div>
      )}
    </div>
  );
}

// ---- Send panel ------------------------------------------------------------------------------
// Sending to a customer opens this first: the address can be checked/corrected (and saved to the
// customer), and the estimate can include the inspection. Then Send.
function SendPanel({
  kind,
  repairOrderId,
  customerId,
  customerName,
  customerEmail,
  customerPhone = "",
  hasInspection = false,
  savedVersionNote = false,
  onClose,
  onSent,
}: {
  kind: "estimate" | "invoice";
  repairOrderId: string;
  customerId: string | null;
  customerName: string;
  customerEmail: string;
  /** For "Text it": the number the texting app opens to. */
  customerPhone?: string;
  hasInspection?: boolean;
  /** Show "sends the last saved version" (when opened from the editor). */
  savedVersionNote?: boolean;
  onClose: () => void;
  /** Called after a successful send, with the address used and whether it was saved to the customer. */
  onSent?: (sentTo: string, savedToCustomer: boolean) => void;
}) {
  const [to, setTo] = useState(customerEmail);
  const [updateOnFile, setUpdateOnFile] = useState(true);
  const [includeInspection, setIncludeInspection] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const changed = to.trim().toLowerCase() !== customerEmail.trim().toLowerCase();
  const label = kind === "estimate" ? "estimate" : "invoice";
  // "Text it": we make the approval/pay link, the shop texts it from its own phone. No per-text cost.
  const canText = true;
  const [way, setWay] = useState<"email" | "text">(canText && !customerEmail.trim() && customerPhone.trim() ? "text" : "email");
  const [phone, setPhone] = useState(customerPhone);
  const [textMessage, setTextMessage] = useState("");
  const [linkMade, setLinkMade] = useState(false);
  const [copied, setCopied] = useState(false);
  const closeRef = useRef<() => void>(() => undefined);
  const smsHref = `sms:${smsNumber(phone)}?&body=${encodeURIComponent(textMessage)}`;

  async function makeTextLink() {
    setBusy(true);
    setError("");
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again before sending.");
      const response = await fetch(`/.netlify/functions/send-${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ repairOrderId, byText: true, includeInspection: kind === "estimate" && hasInspection && includeInspection }),
      });
      const body = await response.json().catch(() => ({})) as { error?: string; approvalUrl?: string; payUrl?: string | null; paid?: boolean; total?: number; vehicle?: string; businessName?: string; customerFirstName?: string };
      if (!response.ok || (kind === "estimate" && !body.approvalUrl)) throw new Error(body.error || `The ${label} text could not be made.`);
      const textParts = {
        firstName: body.customerFirstName || customerName.trim().split(/\s+/)[0] || "",
        shop: body.businessName || "",
        vehicle: body.vehicle || "",
        total: Number(body.total) || 0,
      };
      const message = kind === "estimate"
        ? estimateTextMessage({ ...textParts, url: body.approvalUrl || "" })
        : invoiceTextMessage({ ...textParts, url: body.payUrl || null, paid: Boolean(body.paid) });
      setTextMessage(message);
      setLinkMade(true);
      // On a phone, go straight to the texting app. On a computer the buttons below do it.
      if (smsNumber(phone) && typeof window !== "undefined" && navigator.maxTouchPoints > 0 && window.matchMedia("(max-width: 820px)").matches) {
        window.location.href = `sms:${smsNumber(phone)}?&body=${encodeURIComponent(message)}`;
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `The ${label} text could not be made.`);
    } finally {
      setBusy(false);
    }
  }
  /** Closing after the link was made tells the screen behind to refresh (the estimate now reads "sent"). */
  function closePanel() {
    if (linkMade) onSent?.("", false);
    onClose();
  }
  closeRef.current = closePanel;
  async function copyText() {
    try {
      await navigator.clipboard.writeText(textMessage);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError("Couldn't copy. Select the message and copy it yourself.");
    }
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) closeRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy]);

  async function send() {
    const address = to.trim();
    if (!address) {
      setError("Enter the customer's email address.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again before sending.");
      const response = await fetch(`/.netlify/functions/send-${kind}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          repairOrderId,
          toEmail: address,
          includeInspection: kind === "estimate" && hasInspection && includeInspection,
        }),
      });
      const body = await response.json().catch(() => ({})) as { error?: string; message?: string };
      if (!response.ok) throw new Error(body.error || `The ${label} could not be sent.`);
      let savedToCustomer = false;
      if (changed && updateOnFile && customerId) {
        const { error: updateError } = await supabase.from("customers").update({ email: address }).eq("id", customerId);
        if (updateError) notify(`Sent, but the customer's email on file wasn't updated: ${updateError.message}`, "error");
        else savedToCustomer = true;
      }
      notify(body.message || `${kind === "estimate" ? "Estimate" : "Invoice"} sent to ${address}.`, "success");
      onSent?.(address, savedToCustomer);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : `The ${label} could not be sent.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="send-panel-backdrop no-print" role="presentation" onClick={() => { if (!busy) closePanel(); }}>
      <div className="send-panel" role="dialog" aria-modal="true" aria-labelledby="send-panel-title" onClick={(event) => event.stopPropagation()}>
        <h2 id="send-panel-title">Send {label}</h2>
        <p className="muted">To {customerName || "the customer"}</p>
        {canText && !linkMade && (
          <div className="segmented send-ways" role="group" aria-label="How to send it">
            <button type="button" aria-pressed={way === "email"} className={way === "email" ? "active" : ""} disabled={busy} onClick={() => { setWay("email"); setError(""); }}>Email it</button>
            <button type="button" aria-pressed={way === "text"} className={way === "text" ? "active" : ""} disabled={busy} onClick={() => { setWay("text"); setError(""); }}>Text it</button>
          </div>
        )}
        {way === "text" ? (
          <div className="text-link-box">
            {!linkMade ? (
              <>
                <label>
                  Customer&apos;s mobile number
                  <input type="tel" autoFocus value={phone} placeholder="Example: (214) 555-0142" onChange={(event) => setPhone(event.target.value)} />
                </label>
                {hasInspection && (
                  <label className="checkbox-row compact">
                    <input type="checkbox" checked={includeInspection} onChange={(event) => setIncludeInspection(event.target.checked)} />
                    Include the multipoint inspection
                  </label>
                )}
                <p className="muted send-panel-note">
                  We make the {kind === "estimate" ? "approval" : "pay"} link and write the text. It sends from your own phone or computer, so the customer sees your number and it costs nothing extra.
                  {savedVersionNote ? " Uses the last saved version." : ""}
                </p>
              </>
            ) : (
              <>
                <label>
                  Message
                  <textarea value={textMessage} onChange={(event) => setTextMessage(event.target.value)} />
                </label>
                <div className="text-link-actions">
                  {smsNumber(phone)
                    ? <a className="button primary" href={smsHref}>Open in your texting app</a>
                    : null}
                  <button type="button" className={`button ${smsNumber(phone) ? "secondary" : "primary"}`} onClick={() => void copyText()}>{copied ? "Copied" : "Copy the message"}</button>
                </div>
                <p className="muted send-panel-note">
                  {kind === "estimate"
                    ? "The estimate is marked sent and you'll get an alert when they answer."
                    : "You'll see when they open the pay link, and the invoice is marked paid when they pay online."} Nothing goes out until you hit send in your texting app. No texting app on this computer? Copy it and paste it wherever you text from.
                </p>
              </>
            )}
            {error && <div className="send-panel-error" role="alert">{error}</div>}
            <div className="send-panel-actions">
              {linkMade
                ? <button type="button" className="button primary" onClick={closePanel}>Done</button>
                : (
                  <>
                    <button type="button" className="button ghost" onClick={onClose} disabled={busy}>Cancel</button>
                    <button type="button" className="button primary" onClick={() => void makeTextLink()} disabled={busy}>{busy ? "Making the link…" : "Write the text"}</button>
                  </>
                )}
            </div>
          </div>
        ) : (
        <>
        <label>
          Email
          <input
            type="email"
            autoFocus
            value={to}
            placeholder="customer@example.com"
            onChange={(event) => setTo(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter") void send(); }}
          />
        </label>
        {changed && customerId && to.trim() && (
          <label className="checkbox-row compact">
            <input type="checkbox" checked={updateOnFile} onChange={(event) => setUpdateOnFile(event.target.checked)} />
            Also save this as {customerName ? `${customerName}'s` : "the customer's"} email
          </label>
        )}
        {kind === "estimate" && hasInspection && (
          <label className="checkbox-row compact">
            <input type="checkbox" checked={includeInspection} onChange={(event) => setIncludeInspection(event.target.checked)} />
            Include the multipoint inspection
          </label>
        )}
        {savedVersionNote && <p className="muted send-panel-note">Sends the last saved version. Save first if you&apos;ve made changes.</p>}
        {error && <div className="send-panel-error" role="alert">{error}</div>}
        <div className="send-panel-actions">
          <button type="button" className="button ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="button primary" onClick={() => void send()} disabled={busy}>
            {busy ? "Sending…" : `Send ${label}`}
          </button>
        </div>
        </>
        )}
      </div>
    </div>
  );
}
/** Digits a texting app understands: US numbers get +1, anything else is passed through as typed. */
function smsNumber(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return digits.length >= 7 ? digits : "";
}
function invoiceTextMessage({ firstName, shop, vehicle, total, url, paid }: { firstName: string; shop: string; vehicle: string; total: number; url: string | null; paid: boolean }): string {
  const hello = firstName ? `Hi ${firstName}, ` : "Hi, ";
  const from = shop ? `this is ${shop}. ` : "";
  const forVehicle = vehicle ? ` for the ${vehicle}` : "";
  if (paid) return `${hello}${from}Thanks for your business! Your invoice${forVehicle} is paid in full${total > 0 ? ` (${money(total)})` : ""}.`;
  const what = `Your ${vehicle || "vehicle"} is all set and your invoice is ready${total > 0 ? ` (${money(total)} due)` : ""}.`;
  return url ? `${hello}${from}${what} You can pay online here: ${url}` : `${hello}${from}${what} Give us a call to arrange payment.`;
}
function estimateTextMessage({ firstName, shop, vehicle, total, url }: { firstName: string; shop: string; vehicle: string; total: number; url: string }): string {
  const hello = firstName ? `Hi ${firstName}, ` : "Hi, ";
  const from = shop ? `this is ${shop}. ` : "";
  const what = `Your estimate${vehicle ? ` for the ${vehicle}` : ""} is ready${total > 0 ? ` (${money(total)})` : ""}.`;
  return `${hello}${from}${what} Look it over and approve what you want here: ${url}`;
}

// ---- ⋯ menu ----------------------------------------------------------------------------------
/** Find an existing customer by name, phone, plate or VIN; or leave it and type a new one below. */
function CustomerFinder({ customers, vehicles, selected, onPick, onClear }: {
  customers: Customer[];
  vehicles: Vehicle[];
  selected: Customer | null;
  onPick: (customerId: string, vehicleId?: string) => void;
  onClear: () => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | TouchEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("touchstart", close, { passive: true });
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("touchstart", close); };
  }, [open]);
  const normalized = query.trim().toLowerCase();
  const digits = normalized.replace(/\D/g, "");
  const matches = useMemo(() => {
    if (!normalized) return [] as Array<{ customer: Customer; vehicle?: Vehicle; cars: Vehicle[] }>;
    const found: Array<{ customer: Customer; vehicle?: Vehicle; cars: Vehicle[] }> = [];
    for (const customer of customers) {
      const cars = vehicles.filter((vehicle) => vehicle.customer_id === customer.id);
      const byPerson = (customer.name ?? "").toLowerCase().includes(normalized)
        || (customer.email ?? "").toLowerCase().includes(normalized)
        || (digits.length >= 3 && (customer.phone ?? "").replace(/\D/g, "").includes(digits));
      const car = cars.find((vehicle) => [vehicle.license_plate, vehicle.vin, [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(" ")]
        .some((text) => (text ?? "").toString().toLowerCase().includes(normalized)));
      if (byPerson || car) found.push({ customer, vehicle: byPerson ? undefined : car, cars });
      if (found.length >= 8) break;
    }
    return found;
  }, [customers, vehicles, normalized, digits]);
  const carName = (vehicle: Vehicle) => [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(" ") || "Vehicle";

  if (selected) {
    return (
      <div className="customer-finder picked">
        <span><strong>{selected.name}</strong> is already in your customers. Changes you make below update their record.</span>
        <button type="button" className="button small ghost" onClick={() => { setQuery(""); onClear(); }}>Not them — new customer</button>
      </div>
    );
  }
  if (!customers.length) return null;
  return (
    <div className="customer-finder" ref={ref}>
      <input
        type="search"
        className="search-input"
        placeholder="Been here before? Search name, phone, plate or VIN"
        aria-label="Search existing customers"
        value={query}
        onFocus={() => setOpen(true)}
        onChange={(event) => { setQuery(event.target.value); setOpen(true); }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setOpen(false);
          if (event.key === "Enter" && matches.length === 1) { event.preventDefault(); setOpen(false); setQuery(""); onPick(matches[0].customer.id, matches[0].vehicle?.id); }
        }}
      />
      {open && normalized && (
        <div className="customer-finder-list" role="listbox" aria-label="Matching customers">
          {matches.map(({ customer, vehicle, cars }) => (
            <button key={customer.id} type="button" role="option" aria-selected="false" onClick={() => { setOpen(false); setQuery(""); onPick(customer.id, vehicle?.id ?? (cars.length === 1 ? cars[0].id : undefined)); }}>
              <strong>{customer.name}</strong>
              <span>{[customer.phone, vehicle ? `${carName(vehicle)}${vehicle.license_plate ? ` · ${vehicle.license_plate}` : ""}` : cars.slice(0, 2).map(carName).join(", ") + (cars.length > 2 ? ` +${cars.length - 2}` : "")].filter(Boolean).join(" · ") || "No phone or vehicle on file"}</span>
            </button>
          ))}
          {!matches.length && <p className="canned-picker-empty">No match. Just fill in the boxes below to add them as a new customer.</p>}
        </div>
      )}
      <p className="muted customer-finder-hint">New customer? Skip the search and fill in the boxes below.</p>
    </div>
  );
}

/** Customers → + New customer: just enough to get someone on file before their first RO. */
function NewCustomerPanel({ ownerId, onClose, onCreated }: { ownerId: string; onClose: () => void; onCreated: (customer: Customer) => void }) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function create(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) { setError("Enter the customer's name."); return; }
    setBusy(true); setError("");
    const { data, error: insertError } = await supabase.from("customers")
      .insert({ owner_id: ownerId, name: name.trim(), phone: phone.trim() || null, email: email.trim() || null, state: "TX" })
      .select("*").single();
    setBusy(false);
    if (insertError || !data) { setError(insertError?.message ?? "Couldn't add the customer."); return; }
    notify(`${name.trim()} added.`, "success");
    onCreated(data as Customer);
  }
  return (
    <div className="send-panel-backdrop no-print" role="presentation" onClick={() => { if (!busy) onClose(); }}>
      <form className="send-panel" role="dialog" aria-modal="true" aria-labelledby="new-customer-title" onClick={(event) => event.stopPropagation()} onSubmit={(event) => void create(event)}>
        <h2 id="new-customer-title">New customer</h2>
        <p className="muted">Add the vehicle when you start their first repair order.</p>
        <label>Name<input autoFocus value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Phone <span className="muted" style={{ fontWeight: 400 }}>(optional)</span><input type="tel" inputMode="tel" value={phone} onChange={(event) => setPhone(event.target.value)} /></label>
        <label>Email <span className="muted" style={{ fontWeight: 400 }}>(optional — estimates and invoices go here)</span><input type="email" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        {error && <div className="send-panel-error" role="alert">{error}</div>}
        <div className="send-panel-actions">
          <button type="button" className="button ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="button primary" disabled={busy}>{busy ? "Adding…" : "Add customer"}</button>
        </div>
      </form>
    </div>
  );
}

/** "+ Canned job": search the shop's saved jobs and drop one onto this line. */
function CannedJobPicker({ jobs, onPick }: { jobs: CannedJob[]; onPick: (job: CannedJob) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<CSSProperties>({});
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  function toggle() {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const width = Math.min(340, window.innerWidth - 16);
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
      const roomBelow = window.innerHeight - rect.bottom;
      setPosition(roomBelow < 340 && rect.top > roomBelow
        ? { position: "fixed", left, width, bottom: window.innerHeight - rect.top + 6, top: "auto" }
        : { position: "fixed", left, width, top: rect.bottom + 6 });
      setQuery("");
    }
    setOpen((value) => !value);
  }
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | TouchEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    const onScroll = (event: Event) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("touchstart", close, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", () => setOpen(false), { once: true });
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("touchstart", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [open]);
  const normalized = query.trim().toLowerCase();
  const shown = jobs.filter((job) => !normalized || job.name.toLowerCase().includes(normalized));
  return (
    <div className="more-menu canned-picker" ref={ref}>
      <button type="button" className="button small secondary" aria-haspopup="dialog" aria-expanded={open} ref={buttonRef} onClick={toggle}>
        + Canned job
      </button>
      {open && (
        <div className="canned-picker-panel" role="dialog" aria-label="Pick a canned job" style={position}>
          {jobs.length ? (
            <>
              <input
                type="search"
                autoFocus
                className="canned-picker-search"
                placeholder="Search canned jobs…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && shown.length === 1) { setOpen(false); onPick(shown[0]); } }}
              />
              <div className="canned-picker-list">
                {shown.map((job) => (
                  <button key={job.id} type="button" onClick={() => { setOpen(false); onPick(job); }}>
                    <strong>{job.name}</strong>
                    <span>{cannedSummary(job.items)}</span>
                  </button>
                ))}
                {!shown.length && <p className="canned-picker-empty">No canned job matches that.</p>}
              </div>
            </>
          ) : (
            <p className="canned-picker-empty">
              No canned jobs yet. Build a job once, then use its <strong>⋯</strong> menu → <strong>Save as canned job</strong>.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

type MoreMenuItem = { label: string; onClick: () => void; danger?: boolean; disabled?: boolean };
/** × that needs a second tap ("Remove?") within a few seconds, so a thumb brushing it while scrolling doesn't delete anything. */
function ConfirmRemoveButton({ title, onConfirm }: { title: string; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 3500);
    return () => window.clearTimeout(timer);
  }, [armed]);
  // The slot stays the size of the ×; "Remove?" opens leftward over the row so it's never clipped.
  return (
    <span className="confirm-remove-slot">
      <button type="button" className="icon-button" title={title} aria-label={title} onClick={() => setArmed(true)} tabIndex={armed ? -1 : 0} style={armed ? { visibility: "hidden" } : undefined}>×</button>
      {armed && (
        <button type="button" className="icon-button confirm-remove" title={title} onClick={() => { setArmed(false); onConfirm(); }} onBlur={() => setArmed(false)} autoFocus>
          Remove?
        </button>
      )}
    </span>
  );
}

function MoreMenu({ items, label, ariaLabel = "More actions", small = false }: {
  items: Array<MoreMenuItem | false | null | undefined>;
  /** Text button (e.g. "+ Add") instead of ⋯. */
  label?: string;
  ariaLabel?: string;
  small?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // The list is placed in screen coordinates so it's never clipped by a card or pushed off the
  // edge of a phone screen; it opens upward when there isn't room below.
  const [position, setPosition] = useState<CSSProperties>({});
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  function toggle() {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const width = Math.min(260, window.innerWidth - 16);
      // Buttons on the left half open their list to the right; ⋯ buttons on the right open leftward.
      const anchor = rect.left < window.innerWidth / 2 ? rect.left : rect.right - width;
      const left = Math.max(8, Math.min(anchor, window.innerWidth - width - 8));
      const roomBelow = window.innerHeight - rect.bottom;
      setPosition(roomBelow < 280 && rect.top > roomBelow
        ? { position: "fixed", left, width, bottom: window.innerHeight - rect.top + 6, top: "auto", right: "auto" }
        : { position: "fixed", left, width, top: rect.bottom + 6, right: "auto" });
    }
    setOpen((value) => !value);
  }
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | TouchEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    const onScroll = () => setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("touchstart", close, { passive: true });
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onScroll);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("touchstart", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
    };
  }, [open]);
  const visible = items.filter((item): item is MoreMenuItem => Boolean(item));
  if (!visible.length) return null;
  return (
    <div className="more-menu" ref={ref}>
      <button
        type="button"
        className={`button ${label ? "secondary" : "ghost"} ${small ? "small" : ""} ${label ? "" : "more-menu-button"}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label ? undefined : ariaLabel}
        ref={buttonRef}
        onClick={toggle}
      >{label ?? "⋯"}</button>
      {open && (
        <div className="more-menu-list" role="menu" style={position}>
          {visible.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              className={item.danger ? "danger" : ""}
              disabled={item.disabled}
              onClick={() => { setOpen(false); item.onClick(); }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const DOC_MODE_LABEL: Record<DocumentMode, string> = { estimate: "Estimate", work_order: "Repair Order", invoice: "Invoice" };

function ChargeLine({
  item,
  changeItem,
  removeItem,
  hideCostAndMargin = false,
  priceEditable = true,
  laborRateEditable,
  canRemove = true,
  descriptionHint,
  laborLocked = false,
}: {
  descriptionHint?: string;
  /** A tech on a job the customer already approved: the labor (hours, wording) is fixed. */
  laborLocked?: boolean;
  item: LineItem;
  changeItem: (id: string, field: keyof LineItem, rawValue: string | boolean | number) => void;
  removeItem: () => void;
  hideCostAndMargin?: boolean;
  priceEditable?: boolean;
  /** Labor lines only: whether this person may change the rate on this line (defaults to priceEditable). */
  laborRateEditable?: boolean;
  canRemove?: boolean;
}) {
  const showRate = item.item_type !== "labor" || !hideCostAndMargin;
  const rateLocked = item.item_type === "labor" ? !(laborRateEditable ?? priceEditable) : !priceEditable;
  const isPart = item.item_type === "part";
  return (
    <div className={`charge-line ${item.item_type} ${item.item_type === "part" ? "associated-part" : ""}`}>
      <span className="charge-type-label">
        {item.item_type === "discount" ? "Discount applied" : item.item_type}
      </span>
      <label className="description-field">
        Description
        <input data-line-desc={item.id} value={item.description} placeholder={descriptionHint} disabled={laborLocked} onChange={(event) => changeItem(item.id, "description", event.target.value)} />
      </label>
      <label title={laborLocked ? "The customer approved this labor. Extra time goes in as a new recommendation." : undefined}>
        {item.item_type === "labor" ? "Hours" : "Qty"}
        <NumberInput value={item.quantity} maxDecimals={2} disabled={laborLocked} onChange={(value) => changeItem(item.id, "quantity", value)} />
      </label>
      {isPart && !hideCostAndMargin && (
        <>
          <label>
            Your cost
            <NumberInput format="money" value={item.unit_cost ?? 0} disabled={!priceEditable} onChange={(value) => changeItem(item.id, "unit_cost", value)} />
          </label>
          <label>
            Markup %
            <NumberInput value={item.markup_percent ?? 0} maxDecimals={2} disabled={!priceEditable} onChange={(value) => changeItem(item.id, "markup_percent", value)} />
          </label>
        </>
      )}
      {showRate ? (
        <label title={item.item_type === "labor" && rateLocked ? "The labor rate on a line is set by the shop. Ask the owner to change it." : undefined}>
          {item.item_type === "labor" ? "Rate" : item.item_type === "discount" ? "Discount amount" : "Unit price"}
          <NumberInput
            format="money"
            value={item.item_type === "discount" ? Math.abs(item.unit_price) : item.unit_price}
            disabled={rateLocked}
            onChange={(value) => changeItem(item.id, "unit_price", value)}
          />
        </label>
      ) : null}
      {!hideCostAndMargin && (
        <label className="checkbox-row compact">
          <input type="checkbox" checked={item.taxable} onChange={(event) => changeItem(item.id, "taxable", event.target.checked)} disabled={!priceEditable} />
          Tax
        </label>
      )}
      {!(hideCostAndMargin && item.item_type === "labor") && (
        <div className="line-total">
          <span>{item.item_type === "discount" ? "You save" : "Total"}</span>
          <strong>{money(item.item_type === "discount" ? Math.abs(item.quantity * item.unit_price) : item.quantity * item.unit_price)}</strong>
        </div>
      )}
      {canRemove && <ConfirmRemoveButton title="Remove line" onConfirm={removeItem} />}
      {isPart && item.price_manual && (
        <div className="price-manual-row">
          <span className="price-manual-tag" title="This part was priced by hand, so shop pricing won't change it.">Manual price</span>
          {priceEditable && (
            <button type="button" className="link-button" onClick={() => changeItem(item.id, "price_manual", false)}>
              Use shop pricing
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function CustomerDirectory({
  customers,
  vehicles,
  repairOrders,
  onOpenCustomer,
  onArchive,
  onDelete,
  ownerId,
  onCreated,
}: {
  customers: Customer[];
  vehicles: Vehicle[];
  repairOrders: RepairOrder[];
  onOpenCustomer: (customer: Customer) => void;
  onArchive: (customer: Customer) => void;
  onDelete: (customer: Customer) => void;
  ownerId: string;
  /** Set when the signed-in person may add customers (the shop isn't read-only). */
  onCreated?: (customer: Customer) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const query = search.toLowerCase().trim();
  const archivedCount = customers.filter((customer) => customer.archived_at).length;
  const filtered = customers.filter((customer) => {
    if (!showArchived && customer.archived_at) return false;
    const customerVehicles = vehicles.filter((vehicle) => vehicle.customer_id === customer.id);
    const text = [
      customer.name,
      customer.phone,
      customer.email,
      customer.archived_at ? "archived" : "",
      ...customerVehicles.flatMap((vehicle) => [vehicle.year, vehicle.make, vehicle.model, vehicle.vin, vehicle.license_plate]),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return !query || text.includes(query);
  });

  return (
    <section className="customer-list-page">
      <div className="page-heading ro-list-heading">
        <h1>Customers</h1>
        {onCreated && <button className="button primary" onClick={() => setAdding(true)}>+ New customer</button>}
      </div>
      {adding && onCreated && (
        <NewCustomerPanel ownerId={ownerId} onClose={() => setAdding(false)} onCreated={(customer) => { setAdding(false); onCreated(customer); }} />
      )}
      <div className="ro-list-bar">
        <div className="ro-list-tools">
          <input
            className="search-input"
            type="search"
            placeholder="Search name, phone, VIN, plate, vehicle…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div className="stage-chips" role="group" aria-label="Which customers">
          <button type="button" className={`stage-chip${!showArchived ? " active" : ""}`} aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>
            Active <span className="stage-chip-count">{customers.length - archivedCount}</span>
          </button>
          {(archivedCount > 0 || showArchived) && (
            <button type="button" className={`stage-chip${showArchived ? " active" : ""}`} aria-pressed={showArchived} onClick={() => setShowArchived(true)}>
              Include archived <span className="stage-chip-count">{archivedCount}</span>
            </button>
          )}
        </div>
      </div>
      <div className="panel ro-list-panel">
        <div className="table-wrap">
          <table className="ro-list-table customer-list-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Phone</th>
                <th>Email</th>
                <th>Vehicles</th>
                <th className="ro-cell-total">ROs</th>
                <th aria-label="Actions"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((customer) => {
                const ownedVehicles = vehicles.filter((vehicle) => vehicle.customer_id === customer.id);
                const roCount = repairOrders.filter((ro) => ro.customer_id === customer.id).length;
                const vehicleSummary = ownedVehicles
                  .slice(0, 2)
                  .map((vehicle) => [vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(" ") || "Vehicle")
                  .join(", ");
                const address = addressText(customer);
                return (
                  <tr
                    key={customer.id}
                    className={`ro-row${customer.archived_at ? " archived-row" : ""}`}
                    tabIndex={0}
                    onClick={() => onOpenCustomer(customer)}
                    onKeyDown={(event) => { if (event.key === "Enter") onOpenCustomer(customer); }}
                    aria-label={`Open ${customer.name}`}
                  >
                    <td className="ro-cell-vehicle" data-label="Name">
                      <strong>{customer.name}</strong>
                      {address && <span className="ro-cell-concern">{address}</span>}
                      {customer.archived_at && <span className="badge archived">Archived</span>}
                    </td>
                    <td className="customer-cell-phone" data-label="Phone">{customer.phone || <span className="muted">—</span>}</td>
                    <td className="customer-cell-email" data-label="Email">{customer.email || <span className="muted">—</span>}</td>
                    <td className="customer-cell-vehicles" data-label="Vehicles">
                      {ownedVehicles.length
                        ? `${vehicleSummary}${ownedVehicles.length > 2 ? ` +${ownedVehicles.length - 2} more` : ""}`
                        : <span className="muted">No vehicles</span>}
                    </td>
                    <td className="ro-cell-total customer-cell-count" data-label="ROs">{roCount}</td>
                    <td className="customer-cell-actions" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
                      <MoreMenu
                        small
                        ariaLabel={`Actions for ${customer.name}`}
                        items={[
                          { label: "Open customer", onClick: () => onOpenCustomer(customer) },
                          { label: customer.archived_at ? "Restore customer" : "Archive customer", onClick: () => onArchive(customer) },
                          roCount === 0 && { label: "Delete customer", danger: true, onClick: () => onDelete(customer) },
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
              {!filtered.length && (
                <tr className="ro-empty">
                  <td colSpan={6} className="empty-state">
                    {query ? "Nothing matches that search." : showArchived ? "No customers yet." : "No active customers yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

function CustomerProfile({
  customer,
  vehicles,
  repairOrders,
  onBack,
  onOpenRo,
  onNew,
  onArchive,
  onDelete,
}: {
  customer: Customer;
  vehicles: Vehicle[];
  repairOrders: RepairOrder[];
  onBack: () => void;
  onOpenRo: (id: string, mode: DocumentMode) => void;
  onNew: (customerId: string, vehicleId: string) => void;
  onArchive: (customer: Customer) => void;
  onDelete: (customer: Customer) => void;
}) {
  const [vehicleFilter, setVehicleFilter] = useState("");
  const [showArchived, setShowArchived] = useState(true);
  const ownedVehicles = vehicles.filter((vehicle) => vehicle.customer_id === customer.id);
  const allHistory = repairOrders.filter((ro) => ro.customer_id === customer.id);
  const history = allHistory.filter((ro) => {
    if (!showArchived && ro.archived_at) return false;
    return !vehicleFilter || ro.vehicle_id === vehicleFilter;
  });

  return (
    <section>
      <div className="page-heading profile-heading">
        <div>
          <button className="back-link" onClick={onBack}>← Customers</button>
          <h1>{customer.name}{customer.archived_at && <span className="badge archived profile-archived">Archived</span>}</h1>
          <p>{[customer.phone, customer.email].filter(Boolean).join(" · ") || "No phone or email on file"}</p>
        </div>
        <div className="button-row">
          <button className="button primary" onClick={() => onNew(customer.id, "")} disabled={Boolean(customer.archived_at)}>
            + New repair order
          </button>
          <MoreMenu
            ariaLabel={`More actions for ${customer.name}`}
            items={[
              { label: customer.archived_at ? "Restore customer" : "Archive customer", onClick: () => onArchive(customer) },
              allHistory.length === 0 && { label: "Delete customer", danger: true, onClick: () => onDelete(customer) },
            ]}
          />
        </div>
      </div>

      <div className="customer-profile-grid">
        <aside className="panel customer-summary-panel">
          <h2>Customer details</h2>
          <dl className="details-list">
            <div><dt>Phone</dt><dd>{customer.phone || "—"}</dd></div>
            <div><dt>Email</dt><dd>{customer.email || "—"}</dd></div>
            <div><dt>Address</dt><dd>{addressText(customer) || "—"}</dd></div>
            <div><dt>Status</dt><dd>{customer.archived_at ? "Archived" : "Active"}</dd></div>
          </dl>
          {customer.notes && <div className="profile-notes"><h3>Notes</h3><p>{customer.notes}</p></div>}
        </aside>

        <div className="stack">
          <section className="panel">
            <div className="section-heading">
              <div>
                <h2>Vehicles</h2>
              </div>
            </div>
            <div className="profile-vehicle-grid">
              {ownedVehicles.map((vehicle) => {
                const vehicleHistory = allHistory.filter((ro) => ro.vehicle_id === vehicle.id);
                const latestMileage = vehicleHistory
                  .map((ro) => ro.mileage_out ?? ro.mileage_in ?? 0)
                  .filter(Boolean)
                  .sort((a, b) => b - a)[0];
                return (
                  <article className="profile-vehicle-card" key={vehicle.id}>
                    <div>
                      <h3>{[vehicle.year, vehicle.make, vehicle.model, vehicle.trim].filter(Boolean).join(" ") || "Vehicle"}</h3>
                      <p>{vehicle.engine || "Engine not listed"}</p>
                    </div>
                    <dl>
                      <div><dt>VIN</dt><dd>{vehicle.vin || "—"}</dd></div>
                      <div><dt>Plate</dt><dd>{vehicle.license_plate?.trim() ? [vehicle.license_plate, vehicle.plate_state].filter(Boolean).join(" ") : "—"}</dd></div>
                      <div><dt>Latest mileage</dt><dd>{latestMileage ? latestMileage.toLocaleString() : "—"}</dd></div>
                      <div><dt>History</dt><dd>{vehicleHistory.length} repair order{vehicleHistory.length === 1 ? "" : "s"}</dd></div>
                    </dl>
                    {(() => {
                      const declined = declinedWorkFor(repairOrders, vehicle.id);
                      if (!declined.length) return null;
                      return (
                        <div className="profile-declined">
                          <span className="profile-declined-title">Declined, not done yet</span>
                          <ul>
                            {declined.map((job) => (
                              <li key={job.key}>
                                <span>{job.title}</span>
                                {job.priority && <span className={`line-priority-tag priority-${job.priority}`}>{PRIORITY_LABEL[job.priority]}</span>}
                                <span className="muted">{money(job.total)}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      );
                    })()}
                    <button className="button small secondary" onClick={() => onNew(customer.id, vehicle.id)} disabled={Boolean(customer.archived_at)}>
                      + New repair order on this vehicle
                    </button>
                  </article>
                );
              })}
              {!ownedVehicles.length && <div className="empty-state compact-empty">No vehicles saved for this customer.</div>}
            </div>
          </section>

          <section className="panel">
            <div className="section-heading wrap">
              <div>
                <h2>Service history</h2>
              </div>
              <div className="history-filters">
                <select value={vehicleFilter} onChange={(event) => setVehicleFilter(event.target.value)}>
                  <option value="">All vehicles</option>
                  {ownedVehicles.map((vehicle) => (
                    <option key={vehicle.id} value={vehicle.id}>
                      {[vehicle.year, vehicle.make, vehicle.model, vehicle.license_plate].filter(Boolean).join(" ")}
                    </option>
                  ))}
                </select>
                <label className="checkbox-row archive-toggle">
                  <input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />
                  Include archived
                </label>
              </div>
            </div>
            <div className="table-wrap profile-history-wrap">
              <table className="ro-list-table profile-history-table">
                <thead>
                  <tr>
                    <th>RO</th>
                    <th>Vehicle</th>
                    <th>Stage</th>
                    <th className="ro-cell-total">Total</th>
                    <th>Opened</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((ro) => {
                    const stage = stageOfRo(ro);
                    const open = () => onOpenRo(ro.id, stage === "invoiced" || stage === "paid" ? "invoice" : "work_order");
                    const work = [...(ro.concern_lines ?? [])].sort((a, b) => a.sort_order - b.sort_order).map((line) => line.concern).filter(Boolean).join(" · ") || ro.customer_concern || "";
                    return (
                      <tr
                        key={ro.id}
                        className={`ro-row${ro.archived_at ? " archived-row" : ""}`}
                        tabIndex={0}
                        onClick={open}
                        onKeyDown={(event) => { if (event.key === "Enter") open(); }}
                        aria-label={`Open RO ${padRo(ro.ro_number)}`}
                      >
                        <td className="ro-cell-number" data-label="RO">#{padRo(ro.ro_number)}</td>
                        <td className="ro-cell-vehicle" data-label="Vehicle">
                          <strong>{[ro.vehicles?.year, ro.vehicles?.make, ro.vehicles?.model].filter(Boolean).join(" ") || "No vehicle"}</strong>
                          {work && <span className="ro-cell-concern">{work}</span>}
                        </td>
                        <td className="ro-cell-stage" data-label="Stage">
                          <div className="badge-row">
                            <span className={`stage-pill stage-${stage}`}>{RO_STAGE_LABEL[stage]}</span>
                            {ro.archived_at && <span className="badge archived">Archived</span>}
                          </div>
                        </td>
                        <td className="ro-cell-total" data-label="Total">{money(repairOrderTotal(ro))}</td>
                        <td className="ro-cell-date" data-label="Opened">{new Date(ro.created_at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</td>
                      </tr>
                    );
                  })}
                  {!history.length && (
                    <tr className="ro-empty"><td colSpan={5} className="empty-state">{allHistory.length ? "No repair orders match this filter." : "No repair orders yet. Start one with + New repair order."}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </section>
  );
}

function PaymentsPanel({
  children,
  ownerId,
  settings,
  pendingStripeOAuthCode,
  onStripeOAuthCodeHandled,
  stripeReturnPending,
  onStripeReturnHandled,
  onStatusChanged,
}: {
  /** Other processors (Square) shown inside the same Payments box. */
  children?: ReactNode;
  ownerId: string;
  settings: Settings;
  pendingStripeOAuthCode: string | null;
  onStripeOAuthCodeHandled: () => void;
  stripeReturnPending: boolean;
  onStripeReturnHandled: () => void;
  onStatusChanged: () => void;
}) {
  const [status, setStatus] = useState({
    accountId: settings.stripe_account_id,
    accountType: settings.stripe_account_type,
    onboardingComplete: settings.stripe_onboarding_complete,
    chargesEnabled: settings.stripe_charges_enabled,
    payoutsEnabled: settings.stripe_payouts_enabled,
  });
  const [busy, setBusy] = useState<"" | "express" | "standard" | "refresh">("");
  const [message, setMessage] = useToastMessage();

  useEffect(() => {
    setStatus({
      accountId: settings.stripe_account_id,
      accountType: settings.stripe_account_type,
      onboardingComplete: settings.stripe_onboarding_complete,
      chargesEnabled: settings.stripe_charges_enabled,
      payoutsEnabled: settings.stripe_payouts_enabled,
    });
  }, [settings.stripe_account_id, settings.stripe_account_type, settings.stripe_onboarding_complete, settings.stripe_charges_enabled, settings.stripe_payouts_enabled]);

  async function authHeader() {
    const { data } = await supabase.auth.getSession();
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error("Your session expired. Sign in again.");
    return { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` };
  }

  async function connect(accountType: "express" | "standard") {
    setBusy(accountType);
    setMessage("");
    try {
      const headers = await authHeader();
      const response = await fetch("/.netlify/functions/stripe-connect-onboard", {
        method: "POST", headers, body: JSON.stringify({ accountType }),
      });
      const body = await response.json() as { url?: string; error?: string };
      if (!response.ok || !body.url) throw new Error(body.error || "Could not start Stripe onboarding.");
      window.location.href = body.url;
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not start Stripe onboarding.");
      setBusy("");
    }
  }

  async function refreshStatus() {
    setBusy("refresh");
    setMessage("");
    try {
      const headers = await authHeader();
      const response = await fetch("/.netlify/functions/stripe-connect-status", { method: "POST", headers });
      const body = await response.json() as { connected?: boolean; stripe_onboarding_complete?: boolean; stripe_charges_enabled?: boolean; stripe_payouts_enabled?: boolean; error?: string };
      if (!response.ok) throw new Error(body.error || "Could not check Stripe status.");
      if (body.connected) {
        setStatus((current) => ({
          ...current,
          onboardingComplete: Boolean(body.stripe_onboarding_complete),
          chargesEnabled: Boolean(body.stripe_charges_enabled),
          payoutsEnabled: Boolean(body.stripe_payouts_enabled),
        }));
      }
      onStatusChanged();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not check Stripe status.");
    } finally {
      setBusy("");
    }
  }

  useEffect(() => {
    if (stripeReturnPending) {
      onStripeReturnHandled();
      void refreshStatus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stripeReturnPending]);

  useEffect(() => {
    if (!pendingStripeOAuthCode) return;
    const code = pendingStripeOAuthCode;
    onStripeOAuthCodeHandled();
    (async () => {
      setBusy("standard");
      setMessage("");
      try {
        const headers = await authHeader();
        const response = await fetch("/.netlify/functions/stripe-connect-oauth-callback", {
          method: "POST", headers, body: JSON.stringify({ code }),
        });
        const body = await response.json() as { connected?: boolean; stripe_charges_enabled?: boolean; stripe_payouts_enabled?: boolean; stripe_onboarding_complete?: boolean; error?: string };
        if (!response.ok) throw new Error(body.error || "Stripe did not authorize the connection.");
        setStatus({
          accountId: "connected",
          accountType: "standard",
          onboardingComplete: Boolean(body.stripe_onboarding_complete),
          chargesEnabled: Boolean(body.stripe_charges_enabled),
          payoutsEnabled: Boolean(body.stripe_payouts_enabled),
        });
        setMessage("Stripe account connected.");
        onStatusChanged();
      } catch (caught) {
        setMessage(caught instanceof Error ? caught.message : "Stripe did not authorize the connection.");
      } finally {
        setBusy("");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingStripeOAuthCode]);

  const connected = Boolean(status.accountId);
  const fullyReady = connected && status.onboardingComplete && status.chargesEnabled;

  return (
    <div className="panel settings-panel">
      <h2 style={{ marginTop: 0 }}>Payments</h2>
      <p className="muted" style={{ marginTop: -6, fontSize: 13 }}>
        Connect your shop&apos;s own Stripe or Square account so customers can pay invoices online, straight to your
        bank. Money never passes through us — we don&apos;t hold or move your funds, and we don&apos;t add anything on top
        of the processor&apos;s normal fees (Stripe cards are 2.9% + 30¢).
      </p>
      {message && <div className="notice" style={{ marginTop: 10 }}>{message}</div>}

      {!connected ? (
        <div className="processor-box">
          <strong>Connect your Stripe account</strong>
          <p className="muted" style={{ fontSize: 13, margin: "6px 0 12px" }}>
            Log into your shop&apos;s Stripe account and link it. No Stripe account yet? You can create one on the
            same Stripe screen. Everything stays in your own Stripe dashboard.
          </p>
          <button type="button" className="button primary" disabled={busy !== ""} onClick={() => void connect("standard")}>
            {busy === "standard" ? "Starting…" : "Connect Stripe account"}
          </button>
        </div>
      ) : (
        <div style={{ marginTop: 14 }}>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <span className={`button small ${fullyReady ? "primary" : "ghost"}`} style={{ pointerEvents: "none" }}>
              {fullyReady ? "Connected & ready" : status.onboardingComplete ? "Connected — verification pending" : "Onboarding not finished"}
            </span>
            <span className="muted" style={{ fontSize: 13 }}>
              Stripe account · Charges {status.chargesEnabled ? "enabled" : "disabled"} · Payouts {status.payoutsEnabled ? "enabled" : "disabled"}
            </span>
          </div>
          <div style={{ marginTop: 12, display: "flex", gap: 10, flexWrap: "wrap" }}>
            {!fullyReady && status.accountType === "express" && (
              <button type="button" className="button primary" disabled={busy !== ""} onClick={() => void connect("express")}>
                {busy === "express" ? "Starting…" : "Continue onboarding"}
              </button>
            )}
            <button type="button" className="button secondary" disabled={busy !== ""} onClick={() => void refreshStatus()}>
              {busy === "refresh" ? "Checking…" : "Refresh status"}
            </button>
          </div>
        </div>
      )}
      {children}
    </div>
  );
}

const SQUARE_RETURN_MESSAGES: Record<string, string> = {
  connected: "Square account connected. Invoices now take card payments through Square.",
  declined: "Square wasn't connected — the request was cancelled on Square's page.",
  expired: "That Square connection attempt timed out. Click Connect Square to try again.",
  "no-location": "Your Square account has no active location that can take card payments. Set one up in Square, then connect again.",
  error: "Square couldn't be connected. Try again, or contact support@rorunner.com.",
};

// The shop's own Square account, as the other card processor. Payments go straight to the shop's
// Square account and Square charges the shop its own fees.
function SquarePanel({ ownerId, settings, onStatusChanged }: { ownerId: string; settings: Settings; onStatusChanged: () => void }) {
  const [busy, setBusy] = useState<"" | "connect" | "disconnect" | "processor">("");
  const [message, setMessage] = useToastMessage();
  const squareConnected = Boolean(settings.square_location_id);
  const stripeReady = Boolean(settings.stripe_account_id && settings.stripe_charges_enabled);
  const active = settings.card_processor === "square" && squareConnected ? "square"
    : settings.card_processor === "stripe" && stripeReady ? "stripe"
    : stripeReady ? "stripe" : squareConnected ? "square" : null;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const result = params.get("square");
    if (!result) return;
    setMessage(SQUARE_RETURN_MESSAGES[result] || SQUARE_RETURN_MESSAGES.error);
    params.delete("square");
    const query = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
    if (result === "connected") onStatusChanged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function call(action: "connect" | "disconnect") {
    setBusy(action);
    setMessage("");
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again.");
      const response = await fetch("/.netlify/functions/square-connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ action }),
      });
      const body = await response.json() as { url?: string; error?: string };
      if (!response.ok) throw new Error(body.error || "Square request failed.");
      if (action === "connect" && body.url) {
        window.location.href = body.url;
        return;
      }
      setMessage("Square disconnected.");
      onStatusChanged();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Square request failed.");
    }
    setBusy("");
  }

  async function chooseProcessor(processor: "stripe" | "square") {
    setBusy("processor");
    const { error } = await supabase.from("settings").update({ card_processor: processor }).eq("owner_id", ownerId);
    setBusy("");
    if (error) {
      setMessage(error.message);
      return;
    }
    onStatusChanged();
  }

  return (
    <div className="processor-box">
      <strong>{squareConnected ? "Square" : "Or connect your Square account"}</strong>
      <p className="muted" style={{ fontSize: 13, margin: "6px 0 0" }}>
        Already use Square? Customers pay invoices through Square instead, straight into your Square account. Square
        charges you its normal fees. We never hold your funds or take a cut.
      </p>
      {message && <div className="notice" style={{ marginTop: 10 }}>{message}</div>}
      {squareConnected ? (
        <div style={{ marginTop: 14, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <span className="button small primary" style={{ pointerEvents: "none" }}>Connected</span>
          <span className="muted" style={{ fontSize: 13 }}>Square location: {settings.square_location_name || "your main location"}</span>
          <button type="button" className="button secondary small" disabled={busy !== ""} onClick={() => {
            if (window.confirm("Disconnect Square? Invoices will stop offering card payment through Square.")) void call("disconnect");
          }}>
            {busy === "disconnect" ? "Disconnecting…" : "Disconnect"}
          </button>
        </div>
      ) : (
        <button type="button" className="button primary" style={{ marginTop: 14 }} disabled={busy !== ""} onClick={() => void call("connect")}>
          {busy === "connect" ? "Opening Square…" : "Connect Square"}
        </button>
      )}
      {squareConnected && stripeReady && (
        <fieldset style={{ marginTop: 16, border: "1px solid #e7eaf0", borderRadius: 10, padding: "10px 14px" }}>
          <legend style={{ fontSize: 13, fontWeight: 600 }}>Card payments on invoices go through</legend>
          {(["stripe", "square"] as const).map((processor) => (
            <label key={processor} className="checkbox-row" style={{ marginTop: 6 }}>
              <input type="radio" name="card-processor" checked={active === processor} disabled={busy !== ""} onChange={() => void chooseProcessor(processor)} />
              {processor === "stripe" ? "Stripe" : "Square"}
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}

// Stripe.js has to load from js.stripe.com (Stripe requires it); loaded once, only when needed.
type StripeEmbeddedCheckout = { mount: (element: HTMLElement) => void; destroy: () => void };
type EmbeddedCheckoutInit = (options: { fetchClientSecret: () => Promise<string> }) => Promise<StripeEmbeddedCheckout>;
// Newer Stripe.js calls it createEmbeddedCheckoutPage; older builds call it initEmbeddedCheckout.
type StripeJs = { createEmbeddedCheckoutPage?: EmbeddedCheckoutInit; initEmbeddedCheckout?: EmbeddedCheckoutInit };
let stripeJsPromise: Promise<((key: string) => StripeJs) | null> | null = null;
function loadStripeJs() {
  if (!stripeJsPromise) {
    stripeJsPromise = new Promise((resolve) => {
      const existing = (window as unknown as { Stripe?: (key: string) => StripeJs }).Stripe;
      if (existing) return resolve(existing);
      const script = document.createElement("script");
      script.src = "https://js.stripe.com/v3/";
      script.async = true;
      script.onload = () => resolve((window as unknown as { Stripe?: (key: string) => StripeJs }).Stripe ?? null);
      script.onerror = () => { stripeJsPromise = null; resolve(null); };
      document.head.appendChild(script);
    });
  }
  return stripeJsPromise;
}
const STRIPE_PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? "";
// Set when the owner lands back from a successful subscription checkout, so Settings opens on
// Payments & billing with a confirmation instead of the Shop tab.
let billingWelcomePending = false;

const PLAN_PROMISES: Array<{ title: string; detail: string }> = [
  { title: "No contract", detail: "No setup fees, no annual commitment, nothing to sign." },
  { title: "Month to month", detail: "Billed once a month on the day you subscribe." },
  { title: "Cancel anytime", detail: "Two clicks in Settings. You keep access through the month you paid for." },
  { title: "Your data is yours", detail: "Download everything, any time — even after you cancel." },
];
const PLAN_INCLUDES = [
  "Unlimited repair orders, estimates and invoices",
  "Online estimate approval and invoice payments",
  "Inspections with photos and video",
  "Your whole team: advisors, techs and team leads",
  "Card, bank and Zelle payments straight to your bank",
  "Reports, alerts and email support",
];

function PlanCard({ price, children }: { price: string; children?: ReactNode }) {
  return (
    <div className="plan-card">
      <div className="plan-card-head">
        <div>
          <div className="plan-card-name">ROrunner</div>
          <div className="plan-card-tagline">Everything your shop needs, one simple price.</div>
        </div>
        <div className="plan-card-price">
          <span className="plan-card-amount">{price}</span>
          <span className="plan-card-per">/ month</span>
        </div>
      </div>
      <div className="plan-promises">
        {PLAN_PROMISES.map((promise) => (
          <div key={promise.title} className="plan-promise">
            <span className="plan-promise-check" aria-hidden="true">✓</span>
            <div>
              <strong>{promise.title}</strong>
              <span>{promise.detail}</span>
            </div>
          </div>
        ))}
      </div>
      <ul className="plan-includes">
        {PLAN_INCLUDES.map((item) => <li key={item}>{item}</li>)}
      </ul>
      {children}
    </div>
  );
}

function BillingPanel({ settings }: { settings: Settings }) {
  const [busy, setBusy] = useState<"" | "subscribe" | "portal" | "export">("");
  const [message, setMessage] = useToastMessage();
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [welcome] = useState(() => {
    const show = billingWelcomePending;
    billingWelcomePending = false;
    return show;
  });
  const checkoutRef = useRef<HTMLDivElement | null>(null);
  const embeddedRef = useRef<StripeEmbeddedCheckout | null>(null);

  useEffect(() => () => { embeddedRef.current?.destroy(); embeddedRef.current = null; }, []);

  async function authHeader() {
    const { data } = await supabase.auth.getSession();
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error("Your session expired. Sign in again.");
    return { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` };
  }

  // Stripe's hosted page: the fallback if the embedded form can't load for any reason.
  async function hostedCheckout() {
    const headers = await authHeader();
    const response = await fetch("/.netlify/functions/create-subscription-checkout", { method: "POST", headers, body: JSON.stringify({}) });
    const body = await response.json() as { url?: string; error?: string };
    if (!response.ok || !body.url) throw new Error(body.error || "Could not start checkout.");
    window.location.href = body.url;
  }

  async function subscribe() {
    setBusy("subscribe");
    setMessage("");
    try {
      const makeStripe = STRIPE_PUBLISHABLE_KEY ? await loadStripeJs() : null;
      if (!makeStripe) {
        await hostedCheckout();
        return;
      }
      const headers = await authHeader();
      const response = await fetch("/.netlify/functions/create-subscription-checkout", {
        method: "POST", headers, body: JSON.stringify({ embedded: true, theme: document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light" }),
      });
      const body = await response.json() as { clientSecret?: string; error?: string };
      if (!response.ok || !body.clientSecret) {
        await hostedCheckout();
        return;
      }
      embeddedRef.current?.destroy();
      const stripe = makeStripe(STRIPE_PUBLISHABLE_KEY);
      const init = stripe.createEmbeddedCheckoutPage?.bind(stripe) ?? stripe.initEmbeddedCheckout?.bind(stripe);
      let checkout: StripeEmbeddedCheckout;
      try {
        if (!init) throw new Error("Embedded checkout isn't available.");
        checkout = await init({ fetchClientSecret: async () => body.clientSecret as string });
      } catch (embedError) {
        console.warn("Embedded checkout failed; using Stripe's page instead.", embedError);
        await hostedCheckout();
        return;
      }
      setCheckoutOpen(true);
      embeddedRef.current = checkout;
      // Wait a frame so the container is on the page.
      window.requestAnimationFrame(() => {
        if (checkoutRef.current) {
          checkout.mount(checkoutRef.current);
          checkoutRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      });
      setBusy("");
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not start checkout.");
      setCheckoutOpen(false);
      setBusy("");
    }
  }

  function closeCheckout() {
    embeddedRef.current?.destroy();
    embeddedRef.current = null;
    setCheckoutOpen(false);
  }

  async function manageBilling() {
    setBusy("portal");
    setMessage("");
    try {
      const headers = await authHeader();
      const response = await fetch("/.netlify/functions/create-billing-portal-session", { method: "POST", headers });
      const body = await response.json() as { url?: string; error?: string };
      if (!response.ok || !body.url) throw new Error(body.error || "Could not open the billing portal.");
      window.location.href = body.url;
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not open the billing portal.");
      setBusy("");
    }
  }

  async function exportData() {
    setBusy("export");
    setMessage("");
    try {
      const headers = await authHeader();
      const response = await fetch("/.netlify/functions/export-shop-data", { method: "POST", headers });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || "The export failed. Please try again.");
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") || "";
      const name = /filename="([^"]+)"/.exec(disposition)?.[1] || "rorunner-export.zip";
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10000);
      notify("Your data export is downloading.", "success");
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "The export failed. Please try again.");
    }
    setBusy("");
  }

  const status = settings.subscription_status;
  const rosLeft = Math.max(0, settings.trial_ro_limit - settings.trial_ro_created_count);
  const price = settings.plan_price_cents != null ? `$${(settings.plan_price_cents / 100).toFixed(settings.plan_price_cents % 100 === 0 ? 0 : 2)}` : "—";
  const renews = settings.subscription_current_period_end ? new Date(settings.subscription_current_period_end).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" }) : "";

  const exportBlock = (
    <div className="billing-export">
      <div>
        <strong>Download all your data</strong>
        <span>Customers, vehicles, repair orders, line items and payments as spreadsheets, plus a complete copy of everything. Works any time, even after you cancel.</span>
      </div>
      <button type="button" className="button secondary" disabled={busy !== ""} onClick={() => void exportData()}>
        {busy === "export" ? "Preparing…" : "Download (.zip)"}
      </button>
    </div>
  );

  const subscribeButton = (label: string) => (
    <div className="plan-card-actions">
      <button type="button" className="button primary plan-card-cta" disabled={busy !== "" || checkoutOpen} onClick={() => void subscribe()}>
        {busy === "subscribe" ? "Loading secure checkout…" : label}
      </button>
      <span className="plan-card-fineprint">Secure payment by Stripe. Cancel anytime. No refunds for partial months.</span>
    </div>
  );

  return (
    <div className="panel settings-panel">
      <h2 style={{ marginTop: 0 }}>Billing</h2>
      {message && <div className="notice" style={{ marginTop: 10 }}>{message}</div>}
      {welcome && (
        <div className="billing-welcome">
          <span className="billing-welcome-icon" aria-hidden="true">✓</span>
          <div>
            <strong>You&apos;re subscribed. Welcome to ROrunner!</strong>
            <span>
              {status === "active"
                ? `Your receipt is on its way to ${settings.business_email || "your shop email"}. No contract — cancel anytime right here.`
                : "Finishing up with Stripe — this updates in a few seconds."}
            </span>
          </div>
        </div>
      )}

      {status === "exempt" ? (
        <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>This shop isn&apos;t billed.</p>
      ) : status === "trialing" || status === "canceled" ? (
        <>
          <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>
            {status === "trialing"
              ? <>Free trial — {rosLeft} of {settings.trial_ro_limit} repair order{settings.trial_ro_limit === 1 ? "" : "s"} left.{rosLeft === 0 ? " Subscribe to keep creating new ones." : ""}</>
              : "Your subscription is canceled, so the shop is read-only. Subscribe again any time to pick up right where you left off."}
          </p>
          <PlanCard price={price}>
            {!checkoutOpen && subscribeButton(status === "canceled" ? `Resubscribe — ${price}/month` : `Subscribe — ${price}/month`)}
          </PlanCard>
          {checkoutOpen && (
            <div className="embedded-checkout">
              <div className="embedded-checkout-head">
                <strong>Payment details</strong>
                <button type="button" className="button ghost small" onClick={closeCheckout}>Cancel</button>
              </div>
              <div ref={checkoutRef} />
            </div>
          )}
        </>
      ) : status === "active" ? (
        <div className="billing-active">
          <div className="billing-active-row">
            <span className="billing-status-pill">Active</span>
            <span><strong>{price}/month</strong>{renews ? ` · next bill ${renews}` : ""}</span>
          </div>
          <p className="muted" style={{ fontSize: 13, margin: "8px 0 0" }}>
            Month to month, no contract. Cancel any time under Manage billing; you keep access until the end of the month you&apos;ve paid for. Receipts are emailed to {settings.business_email || "your shop email"}.
          </p>
          <button type="button" className="button secondary" style={{ marginTop: 12 }} disabled={busy !== ""} onClick={() => void manageBilling()}>
            {busy === "portal" ? "Opening…" : "Manage billing · update card · cancel"}
          </button>
        </div>
      ) : (
        <div>
          <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            <span className="button small warning" style={{ pointerEvents: "none" }}>Payment needs attention</span>
            <span className="muted" style={{ fontSize: 13 }}>
              {(() => {
                const daysLeft = pastDueDaysLeft(settings);
                return daysLeft !== null && daysLeft > 0
                  ? `${daysLeft} day${daysLeft === 1 ? "" : "s"} left to fix this before the account goes read-only.`
                  : "Access is now read-only until this is resolved.";
              })()}
            </span>
          </div>
          <button type="button" className="button primary" style={{ marginTop: 12 }} disabled={busy !== ""} onClick={() => void manageBilling()}>
            {busy === "portal" ? "Opening…" : "Update payment method"}
          </button>
        </div>
      )}

      {exportBlock}
    </div>
  );
}

type PlatformTenant = {
  owner_id: string;
  business_name: string | null;
  business_email: string | null;
  subscription_status: "trialing" | "active" | "past_due" | "canceled" | "exempt";
  plan_price_cents: number | null;
  trial_ro_limit: number;
  trial_ro_created_count: number;
  is_platform_admin: boolean;
  subscription_current_period_end: string | null;
  subscription_past_due_since: string | null;
};

// Connor-only: every shop on the platform, with an editable price per shop ("legacy shops keep
// their original price, new shops get whatever the current default is"). Nothing here goes through
// RLS — it's all served by platform-admin.ts, which itself checks the caller's own
// settings.is_platform_admin before doing anything cross-tenant.
function PlatformAdminPanel() {
  const [tenants, setTenants] = useState<PlatformTenant[]>([]);
  const [defaultPriceCents, setDefaultPriceCents] = useState<number | null>(null);
  const [defaultPriceInput, setDefaultPriceInput] = useState("");
  const [priceInputs, setPriceInputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busyOwnerId, setBusyOwnerId] = useState("");
  const [busyDefault, setBusyDefault] = useState(false);
  const [message, setMessage] = useToastMessage();
  const [traffic, setTraffic] = useState<{ totalVisits: number; uniqueVisitors: number; daily: Array<{ date: string; visits: number; uniqueVisitors: number }> } | null>(null);
  const [trafficLoading, setTrafficLoading] = useState(true);
  const [trafficMessage, setTrafficMessage] = useState("");

  async function call(body: Record<string, unknown>) {
    const { data } = await supabase.auth.getSession();
    const accessToken = data.session?.access_token;
    if (!accessToken) throw new Error("Your session expired. Sign in again.");
    const response = await fetch("/.netlify/functions/platform-admin", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Request failed.");
    return result;
  }

  async function load() {
    setLoading(true);
    setMessage("");
    try {
      const result = await call({ action: "list" }) as { tenants: PlatformTenant[]; defaultPlanPriceCents: number | null };
      setTenants(result.tenants);
      setDefaultPriceCents(result.defaultPlanPriceCents);
      setDefaultPriceInput(result.defaultPlanPriceCents != null ? (result.defaultPlanPriceCents / 100).toFixed(2) : "");
      setPriceInputs(
        Object.fromEntries(result.tenants.map((tenant) => [tenant.owner_id, tenant.plan_price_cents != null ? (tenant.plan_price_cents / 100).toFixed(2) : ""]))
      );
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not load shops.");
    }
    setLoading(false);
  }

  useEffect(() => {
    void load();
  }, []);

  async function loadTraffic() {
    setTrafficLoading(true);
    setTrafficMessage("");
    try {
      const result = await call({ action: "traffic" }) as { totalVisits: number; uniqueVisitors: number; daily: Array<{ date: string; visits: number; uniqueVisitors: number }> };
      setTraffic(result);
    } catch (caught) {
      setTrafficMessage(caught instanceof Error ? caught.message : "Could not load traffic.");
    }
    setTrafficLoading(false);
  }

  useEffect(() => {
    void loadTraffic();
  }, []);

  async function savePrice(ownerId: string) {
    const dollars = Number(priceInputs[ownerId]);
    if (!Number.isFinite(dollars) || dollars < 0) {
      setMessage("Enter a valid price in dollars.");
      return;
    }
    setBusyOwnerId(ownerId);
    setMessage("");
    try {
      const result = await call({ action: "update_price", ownerId, planPriceCents: Math.round(dollars * 100) }) as { message?: string } | undefined;
      await load();
      if (result?.message) setMessage(result.message);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not update price.");
    }
    setBusyOwnerId("");
  }

  async function saveStatus(ownerId: string, status: PlatformTenant["subscription_status"]) {
    setBusyOwnerId(ownerId);
    setMessage("");
    try {
      await call({ action: "update_status", ownerId, status });
      await load();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not update status.");
    }
    setBusyOwnerId("");
  }

  async function saveDefaultPrice() {
    const dollars = Number(defaultPriceInput);
    if (!Number.isFinite(dollars) || dollars < 0) {
      setMessage("Enter a valid price in dollars.");
      return;
    }
    setBusyDefault(true);
    setMessage("");
    try {
      await call({ action: "update_default_price", defaultPlanPriceCents: Math.round(dollars * 100) });
      await load();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not update the default price.");
    }
    setBusyDefault(false);
  }

  return (
    <section>
      <div className="panel">
        <h2 style={{ marginTop: 0 }}>Platform Admin</h2>
        <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>
          Every shop on ROrunner, and what they&apos;re billed. Changing a shop&apos;s price only affects that shop —
          existing subscribers never change price unless you edit them here.
        </p>
        {message && <div className="notice" style={{ marginTop: 10 }}>{message}</div>}

        <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 14 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span className="muted" style={{ fontSize: 13 }}>Default price for new shops ($/mo)</span>
            <input
              type="text" inputMode="decimal" autoComplete="off" style={{ width: 100 }}
              value={defaultPriceInput}
              onChange={(event) => setDefaultPriceInput(event.target.value)}
            />
          </label>
          <button type="button" className="button secondary small" disabled={busyDefault} onClick={() => void saveDefaultPrice()}>
            {busyDefault ? "Saving…" : "Save"}
          </button>
          {defaultPriceCents != null && (
            <span className="muted" style={{ fontSize: 12 }}>Currently ${(defaultPriceCents / 100).toFixed(2)}/mo</span>
          )}
        </div>

        {loading ? (
          <p className="muted" style={{ marginTop: 16 }}>Loading shops…</p>
        ) : (
          <div className="table-wrap" style={{ marginTop: 16 }}>
            <table>
              <thead>
                <tr>
                  <th>Shop</th>
                  <th>Status</th>
                  <th>Trial usage</th>
                  <th>Price ($/mo)</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {tenants.map((tenant) => (
                  <tr key={tenant.owner_id}>
                    <td>
                      <strong>{tenant.business_name || "—"}</strong>
                      <div className="muted" style={{ fontSize: 12 }}>{tenant.business_email || "—"}</div>
                    </td>
                    <td>
                      <select
                        value={tenant.subscription_status}
                        disabled={busyOwnerId === tenant.owner_id}
                        onChange={(event) => void saveStatus(tenant.owner_id, event.target.value as PlatformTenant["subscription_status"])}
                      >
                        <option value="trialing">Trialing</option>
                        <option value="active">Active</option>
                        <option value="past_due">Past due</option>
                        <option value="canceled">Canceled</option>
                        <option value="exempt">Exempt (comped)</option>
                      </select>
                      {tenant.subscription_status === "past_due" && tenant.subscription_past_due_since && (() => {
                        const elapsedMs = Date.now() - new Date(tenant.subscription_past_due_since).getTime();
                        const daysLeft = Math.max(0, Math.ceil(7 - elapsedMs / (24 * 60 * 60 * 1000)));
                        return (
                          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                            {daysLeft > 0 ? `${daysLeft}d left in grace period` : "Read-only (grace period over)"}
                          </div>
                        );
                      })()}
                    </td>
                    <td>{tenant.trial_ro_created_count} / {tenant.trial_ro_limit} ROs</td>
                    <td>
                      <input
                        type="text" inputMode="decimal" autoComplete="off" style={{ width: 90 }}
                        value={priceInputs[tenant.owner_id] ?? ""}
                        onChange={(event) => setPriceInputs((current) => ({ ...current, [tenant.owner_id]: event.target.value }))}
                      />
                    </td>
                    <td>
                      <button
                        type="button" className="button small secondary"
                        disabled={busyOwnerId === tenant.owner_id}
                        onClick={() => void savePrice(tenant.owner_id)}
                      >
                        {busyOwnerId === tenant.owner_id ? "Saving…" : "Save price"}
                      </button>
                    </td>
                  </tr>
                ))}
                {!tenants.length && <tr><td colSpan={5} className="empty-state">No shops yet.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="panel" style={{ marginTop: 20 }}>
        <h2 style={{ marginTop: 0 }}>Site traffic</h2>
        <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>
          Landing-page visits (the login/signup screen), counted by browser. Browsers that have ever
          logged into a paying (active or exempt) shop are excluded, so this leans toward prospective
          traffic rather than your existing customers reloading the login page.
        </p>
        {trafficMessage && <div className="notice" style={{ marginTop: 10 }}>{trafficMessage}</div>}
        {trafficLoading ? (
          <p className="muted" style={{ marginTop: 16 }}>Loading traffic…</p>
        ) : traffic ? (
          <>
            <div style={{ display: "flex", gap: 16, marginTop: 14, marginBottom: 20, flexWrap: "wrap" }}>
              <div className="panel" style={{ flex: "1 1 200px" }}>
                <div className="muted">All-time visits</div>
                <div style={{ fontSize: 28, fontWeight: 600 }}>{traffic.totalVisits.toLocaleString()}</div>
              </div>
              <div className="panel" style={{ flex: "1 1 200px" }}>
                <div className="muted">All-time unique visitors</div>
                <div style={{ fontSize: 28, fontWeight: 600 }}>{traffic.uniqueVisitors.toLocaleString()}</div>
              </div>
            </div>
            {!traffic.daily.length ? (
              <div className="empty-state">No visits recorded in the last 90 days yet.</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>Date</th><th>Visits</th><th>Unique visitors</th></tr>
                  </thead>
                  <tbody>
                    {traffic.daily.map((day) => (
                      <tr key={day.date}>
                        <td>{day.date}</td>
                        <td>{day.visits}</td>
                        <td>{day.uniqueVisitors}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}

const MATRIX_SAMPLE_COSTS = [5, 25, 75, 250, 750];

function marginFromMarkup(markup: number): number {
  return markup <= -100 ? 0 : (markup / (100 + markup)) * 100;
}

/** Settings → Parts pricing: one flat markup, or a cost-based matrix (sliding or stepped). */
function PartsPricingPanel({
  form,
  setForm,
}: {
  form: Settings;
  setForm: Dispatch<SetStateAction<Settings>>;
}) {
  const [testCost, setTestCost] = useState(40);
  const rows = form.parts_matrix?.length ? form.parts_matrix : MATRIX_PRESETS[1].points;
  const setRows = (next: MatrixPoint[]) => setForm((current) => ({ ...current, parts_matrix: next }));
  const preview: Settings = { ...form, parts_matrix: rows };
  const testMarkup = shopPartMarkup(testCost, preview);
  const testPrice = roundCents(testCost * (1 + testMarkup / 100));
  const costs = rows.map((row) => Number(row.cost));
  const hasDuplicateCost = costs.some((cost, index) => costs.indexOf(cost) !== index);
  const isMatrix = form.parts_pricing_mode === "matrix";

  return (
    <div className="panel settings-panel parts-pricing-panel">
      <h2 style={{ marginTop: 0 }}>Parts pricing</h2>
      <p className="muted" style={{ fontSize: 13, margin: "0 0 14px" }}>
        How a part&apos;s price fills in when you enter your cost. You can always change the markup or price on any part line; that line is then marked &quot;Manual price&quot; and keeps it. Changing this only affects new part lines.
      </p>
      <div className="work-mode-picker" role="radiogroup" aria-label="Parts pricing" style={{ marginTop: 0 }}>
        {([
          ["flat", "Flat markup", "Every part gets the same markup."],
          ["matrix", "Parts matrix", "Markup depends on part cost: cheap parts take a bigger markup, expensive parts a smaller one."],
        ] as Array<[PartsPricingMode, string, string]>).map(([value, label, help]) => (
          <label key={value} className={`work-mode-option ${form.parts_pricing_mode === value ? "selected" : ""}`}>
            <input
              type="radio"
              name="parts_pricing_mode"
              checked={form.parts_pricing_mode === value}
              onChange={() => setForm((current) => ({
                ...current,
                parts_pricing_mode: value,
                parts_matrix: current.parts_matrix?.length ? current.parts_matrix : MATRIX_PRESETS[1].points,
              }))}
            />
            <span><strong>{label}</strong><small>{help}</small></span>
          </label>
        ))}
      </div>

      {!isMatrix ? (
        <div className="form-grid two" style={{ marginTop: 14 }}>
          <label>
            Parts markup %
            <NumberInput value={form.default_parts_markup} onChange={(value) => setForm((current) => ({ ...current, default_parts_markup: value }))} />
          </label>
          <p className="muted matrix-flat-example">
            A $40.00 part sells for {money(roundCents(40 * (1 + Number(form.default_parts_markup || 0) / 100)))} ({marginFromMarkup(Number(form.default_parts_markup || 0)).toFixed(1)}% margin).
          </p>
        </div>
      ) : (
        <>
          <div className="matrix-presets">
            <span className="muted">Start from:</span>
            {MATRIX_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="button small secondary"
                title={preset.blurb}
                onClick={() => {
                  if (window.confirm(`Replace your matrix rows with the ${preset.name} preset?`)) setRows(preset.points.map((point) => ({ ...point })));
                }}
              >
                {preset.name}
              </button>
            ))}
          </div>

          <table className="matrix-table">
            <thead>
              <tr>
                <th>{form.parts_matrix_sliding ? "Part cost" : "Parts costing at least"}</th>
                <th>Markup %</th>
                <th>Margin</th>
                <th>Sells for</th>
                <th aria-label="Remove" />
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={index}>
                  <td>
                    <NumberInput
                      format="money"
                      ariaLabel="Part cost"
                      value={row.cost}
                      onChange={(value) => setRows(rows.map((entry, i) => (i === index ? { ...entry, cost: value } : entry)))}
                    />
                  </td>
                  <td>
                    <NumberInput
                      ariaLabel="Markup percent"
                      value={row.markup}
                      onChange={(value) => setRows(rows.map((entry, i) => (i === index ? { ...entry, markup: value } : entry)))}
                    />
                  </td>
                  <td className="muted">{marginFromMarkup(Number(row.markup)).toFixed(1)}%</td>
                  <td>{money(roundCents(Number(row.cost) * (1 + Number(row.markup) / 100)))}</td>
                  <td>
                    {rows.length > 1 && (
                      <ConfirmRemoveButton title="Remove row" onConfirm={() => setRows(rows.filter((_, i) => i !== index))} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {hasDuplicateCost && <div className="notice">Two rows have the same cost. Only one of them will be used.</div>}
          <div className="matrix-actions">
            <button
              type="button"
              className="button small secondary"
              disabled={rows.length >= 20}
              onClick={() => {
                const last = normalizeMatrix(rows).at(-1);
                setRows([...rows, { cost: last ? Math.max(1, last.cost * 2) : 0, markup: last ? last.markup : 100 }]);
              }}
            >
              + Add row
            </button>
            <button type="button" className="button small ghost" onClick={() => setRows(normalizeMatrix(rows))}>Sort by cost</button>
          </div>

          <label className="checkbox-row" style={{ marginTop: 14 }}>
            <input
              type="checkbox"
              checked={form.parts_matrix_sliding}
              onChange={(event) => setForm((current) => ({ ...current, parts_matrix_sliding: event.target.checked }))}
            />
            <span>
              <strong>Sliding (recommended)</strong>
              <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
                {form.parts_matrix_sliding
                  ? "Markup blends smoothly between rows, so a more expensive part never sells for less than a cheaper one. Parts below the first row or above the last use that row's markup."
                  : "Stepped: every part from one row's cost up to the next row's cost gets that row's markup. A part just over a step can sell for less than one just under it."}
              </p>
            </span>
          </label>
        </>
      )}

      <div className="matrix-test">
        <label>
          Test a part cost
          <NumberInput format="money" value={testCost} onChange={setTestCost} />
        </label>
        <div><span className="muted">Markup</span><strong>{testMarkup.toFixed(1)}%</strong></div>
        <div><span className="muted">Sells for</span><strong>{money(testPrice)}</strong></div>
        <div><span className="muted">Profit</span><strong>{money(roundCents(testPrice - testCost))}</strong></div>
        <div><span className="muted">Margin</span><strong>{marginFromMarkup(testMarkup).toFixed(1)}%</strong></div>
      </div>
      {isMatrix && (
        <div className="matrix-samples">
          {MATRIX_SAMPLE_COSTS.map((cost) => {
            const markup = shopPartMarkup(cost, preview);
            return (
              <span key={cost}>{money(cost)} → <strong>{money(roundCents(cost * (1 + markup / 100)))}</strong></span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SettingsPanel({
  user,
  ownerId,
  isOwner,
  initialSettings,
  onSaved,
  pendingStripeOAuthCode,
  onStripeOAuthCodeHandled,
  stripeReturnPending,
  onStripeReturnHandled,
  onStripeStatusChanged,
}: {
  user: User;
  ownerId: string;
  isOwner: boolean;
  initialSettings: Settings;
  onSaved: () => void;
  pendingStripeOAuthCode: string | null;
  onStripeOAuthCodeHandled: () => void;
  stripeReturnPending: boolean;
  onStripeReturnHandled: () => void;
  onStripeStatusChanged: () => void;
}) {
  const [form, setForm] = useState<Settings>(initialSettings);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useToastMessage();
  // What was last saved, to know when there's something to save (and to warn before leaving).
  const [savedForm, setSavedForm] = useState(() => JSON.stringify(initialSettings));
  const dirty = JSON.stringify(form) !== savedForm;
  useUnsavedGuard(dirty, "your settings");
  const savedUsername = (initialSettings.owner_username ?? "").toLowerCase();
  const typedUsername = (form.owner_username ?? "").trim().toLowerCase();
  const [usernameState, setUsernameState] = useState<"idle" | "checking" | "available" | "taken" | "invalid">("idle");

  // Check the owner's sign-in username as they type (only when it's new).
  useEffect(() => {
    if (!typedUsername || typedUsername === savedUsername) { setUsernameState("idle"); return; }
    if (!/^[a-z0-9_]{3,20}$/.test(typedUsername)) { setUsernameState("invalid"); return; }
    setUsernameState("checking");
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch("/.netlify/functions/check-username", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: typedUsername }),
        });
        const body = await response.json() as { available?: boolean };
        setUsernameState(body.available ? "available" : "taken");
      } catch {
        setUsernameState("idle");
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [typedUsername, savedUsername]);
  const [logoUploading, setLogoUploading] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--blue", form.primary_color);
    root.style.setProperty("--red", form.accent_color);
    root.style.setProperty("--navy", form.secondary_color);
  }, [form.primary_color, form.accent_color, form.secondary_color]);

  async function save() {
    setBusy(true);
    setMessage("");
    const matrix = normalizeMatrix(form.parts_matrix);
    if (form.parts_pricing_mode === "matrix" && !matrix.length) {
      setMessage("Your parts matrix needs at least one row with a cost and markup.");
      setBusy(false);
      return;
    }
    if (isOwner && typedUsername && typedUsername !== savedUsername) {
      if (!/^[a-z0-9_]{3,20}$/.test(typedUsername)) {
        setSection("shop");
        setMessage("Sign-in username: 3–20 letters, numbers or underscores, no spaces.");
        setBusy(false);
        return;
      }
      if (usernameState === "taken") {
        setSection("shop");
        setMessage(`The username "${typedUsername}" is already taken. Try another.`);
        setBusy(false);
        return;
      }
    }
    const payload = {
      ...form,
      owner_username: isOwner ? typedUsername || null : initialSettings.owner_username ?? null,
      parts_matrix: matrix.length ? matrix : MATRIX_PRESETS[1].points,
      owner_id: ownerId,
    };
    const { error } = await supabase.from("settings").upsert(payload, { onConflict: "owner_id" });
    if (error) {
      setMessage(/owner_username|already taken/i.test(error.message)
        ? `The username "${typedUsername}" is already taken. Try another.`
        : error.message);
      setBusy(false);
      return;
    }
    setSavedForm(JSON.stringify(form));
    setBusy(false);
    notify("Settings saved.", "success");
    onSaved();
  }

  async function uploadLogo(file: File) {
    setLogoUploading(true);
    setMessage("");
    const extension = file.name.split(".").pop()?.toLowerCase() || "png";
    const path = `${ownerId}/logo-${Date.now()}.${extension}`;
    const previousPath = form.logo_path;
    const { error } = await supabase.storage.from("shop-branding").upload(path, file, { contentType: file.type });
    if (error) {
      setMessage(error.message);
      setLogoUploading(false);
      return;
    }
    if (previousPath) await supabase.storage.from("shop-branding").remove([previousPath]);
    setForm((current) => ({ ...current, logo_path: path }));
    setLogoUploading(false);
  }

  async function removeLogo() {
    if (!form.logo_path) return;
    setLogoUploading(true);
    await supabase.storage.from("shop-branding").remove([form.logo_path]);
    setForm((current) => ({ ...current, logo_path: null }));
    setLogoUploading(false);
  }

  const logoUrl = logoPublicUrl(form.logo_path);
  const [section, setSection] = useState<SettingsSection>(() => (
    pendingStripeOAuthCode || stripeReturnPending || billingWelcomePending || (typeof window !== "undefined" && new URLSearchParams(window.location.search).has("square"))
      ? "payments" : "shop"
  ));

  return (
    <section>
      <div className="page-heading">
        <div>
          <h1>Settings</h1>
          <p>Business information, branding, and default pricing.</p>
        </div>
        <button className="button primary" onClick={save} disabled={busy || !dirty}>{busy ? "Saving…" : dirty ? "Save settings" : "All changes saved"}</button>
      </div>
      {message && <div className="notice">{message}</div>}
      {dirty && (
        <div className="settings-unsaved-bar" role="status">
          <span>You have unsaved changes.</span>
          <button type="button" className="button small ghost" onClick={() => setForm(JSON.parse(savedForm) as Settings)} disabled={busy}>Discard</button>
          <button type="button" className="button small primary" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save settings"}</button>
        </div>
      )}
      {/* One section at a time instead of a 12-section scroll. Save covers every section. */}
      <div className="segmented settings-sections" role="tablist" aria-label="Settings section">
        {SETTINGS_SECTIONS.map((entry) => (
          <button key={entry.id} type="button" role="tab" aria-selected={section === entry.id} className={section === entry.id ? "active" : ""} onClick={() => setSection(entry.id)}>{entry.label}</button>
        ))}
      </div>
      {section === "shop" && <div className="panel settings-panel">
        <h2 style={{ marginTop: 0 }}>Shop</h2>
        <div className="form-grid two">
          <label className="span-two">
            Business name
            <input value={form.business_name} onChange={(event) => setForm({ ...form, business_name: event.target.value })} />
          </label>
          <label className="span-two">
            Business address
            <input value={form.business_address || ""} onChange={(event) => setForm({ ...form, business_address: event.target.value })} />
          </label>
          <label>
            Business phone
            <input value={form.business_phone || ""} onChange={(event) => setForm({ ...form, business_phone: event.target.value })} />
          </label>
          <label>
            Business email
            <input type="email" value={form.business_email || ""} onChange={(event) => setForm({ ...form, business_email: event.target.value })} />
          </label>
          <label className="span-two">
            Shop hours <span className="muted" style={{ fontWeight: 400 }}>(optional, shown at the bottom of customer emails)</span>
            <input
              value={form.business_hours || ""}
              placeholder="e.g. Mon–Fri 8am–6pm, Sat 9am–1pm"
              onChange={(event) => setForm({ ...form, business_hours: event.target.value || null })}
            />
          </label>
          <label>
            Zelle phone or email <span className="muted" style={{ fontWeight: 400 }}>(optional)</span>
            <input
              value={form.zelle_recipient || ""}
              placeholder="e.g. (555) 123-4567 or payments@yourshop.com"
              onChange={(event) => setForm({ ...form, zelle_recipient: event.target.value || null })}
            />
            <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>
              Lets customers pay invoices via Zelle as well as card. Payments are confirmed manually — you check your own bank app before marking paid.
            </span>
          </label>
          {isOwner && (
            <label className="span-two">
              Your sign-in username <span className="muted" style={{ fontWeight: 400 }}>(optional)</span>
              <input
                value={form.owner_username ?? ""}
                placeholder="e.g. smithsauto"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                maxLength={20}
                onChange={(event) => setForm({ ...form, owner_username: event.target.value.replace(/\s/g, "").toLowerCase() })}
              />
              <span className={`muted username-hint ${usernameState}`} style={{ fontSize: 12, fontWeight: 400 }}>
                {usernameState === "checking" ? "Checking…"
                  : usernameState === "available" ? "✓ Available — save settings to use it."
                  : usernameState === "taken" ? "Taken — try another."
                  : usernameState === "invalid" ? "3–20 letters, numbers or underscores."
                  : savedUsername ? `Sign in with "${savedUsername}" or your email.`
                  : "Sign in with this instead of your email. Letters, numbers and underscores."}
              </span>
            </label>
          )}
          <label>
            Default labor rate
            <NumberInput format="money" value={form.default_labor_rate} onChange={(value) => setForm((current) => ({ ...current, default_labor_rate: value }))} />
          </label>
          <label>
            Default sales-tax rate %
            <NumberInput value={form.sales_tax_rate} maxDecimals={3} onChange={(value) => setForm((current) => ({ ...current, sales_tax_rate: value }))} />
          </label>
          <label className="checkbox-row span-two">
            <input
              type="checkbox"
              checked={Boolean(form.require_mileage)}
              onChange={(event) => setForm({ ...form, require_mileage: event.target.checked })}
            />
            <span>
              <strong>Require mileage</strong>
              <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
                Mileage in is needed to open a repair order, and mileage out to close it. Mileage out can never be lower than mileage in, with this on or off.
              </p>
            </span>
          </label>
          <label className="span-two">
            Document footer <span className="muted" style={{ fontWeight: 400 }}>— type {"{shop}"} anywhere to print your shop name</span>
            <textarea rows={5} value={form.invoice_footer} onChange={(event) => setForm({ ...form, invoice_footer: event.target.value })} />
          </label>
        </div>
      </div>}

      {section === "pricing" && <PartsPricingPanel form={form} setForm={setForm} />}
      {section === "jobs" && <CannedJobsManager ownerId={ownerId} />}

      {section === "branding" && <div className="panel settings-panel">
        <h2 style={{ marginTop: 0 }}>Branding</h2>
        <p className="muted" style={{ fontSize: 13, margin: "0 0 14px" }}>
          Brand colors are what your customers see: estimates, invoices, the approval page, emails and the top bar of this app. They are separate from the app theme, which each person picks for themselves from their name at the top right.
        </p>
        <div className="form-grid two">
          <label>
            Primary brand color
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="color" value={form.primary_color} onChange={(event) => setForm({ ...form, primary_color: event.target.value })} style={{ width: 44, height: 36, padding: 2 }} />
              <input value={form.primary_color} onChange={(event) => setForm({ ...form, primary_color: event.target.value })} style={{ flex: 1 }} />
            </div>
          </label>
          <label>
            Accent brand color
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="color" value={form.accent_color} onChange={(event) => setForm({ ...form, accent_color: event.target.value })} style={{ width: 44, height: 36, padding: 2 }} />
              <input value={form.accent_color} onChange={(event) => setForm({ ...form, accent_color: event.target.value })} style={{ flex: 1 }} />
            </div>
          </label>
          <label>
            Secondary brand color (top bar)
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="color" value={form.secondary_color} onChange={(event) => setForm({ ...form, secondary_color: event.target.value })} style={{ width: 44, height: 36, padding: 2 }} />
              <input value={form.secondary_color} onChange={(event) => setForm({ ...form, secondary_color: event.target.value })} style={{ flex: 1 }} />
            </div>
          </label>
          <label className="span-two">
            Logo
            <div style={{ display: "flex", gap: 16, alignItems: "center", marginTop: 6 }}>
              {logoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={logoUrl} alt="Shop logo" style={{ maxHeight: 64, maxWidth: 220, objectFit: "contain", background: "#fff", borderRadius: 8, padding: 6, border: "1px solid var(--line)" }} />
              ) : (
                <div className="muted" style={{ fontSize: 13 }}>No logo uploaded — documents will show your business name as text.</div>
              )}
              <input
                ref={logoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml"
                style={{ display: "none" }}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void uploadLogo(file);
                  event.target.value = "";
                }}
              />
              <button type="button" className="button secondary" disabled={logoUploading} onClick={() => logoInputRef.current?.click()}>
                {logoUploading ? "Working…" : logoUrl ? "Replace logo" : "Upload logo"}
              </button>
              {logoUrl && (
                <button type="button" className="button ghost" disabled={logoUploading} onClick={() => void removeLogo()}>Remove</button>
              )}
            </div>
            <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>PNG, JPG, WEBP, or SVG. Shown on estimates, repair orders, invoices, and customer emails.</p>
          </label>
          <div className="span-two">
            <strong>Invoice and estimate style</strong>
            <p className="muted" style={{ fontSize: 12, margin: "4px 0 0" }}>
              The layout your customers see on estimates and invoices. Your logo and colors apply to every style. An estimate keeps the style it was sent with.
            </p>
            <div className="template-grid" role="radiogroup" aria-label="Invoice and estimate style">
              {DOCUMENT_TEMPLATES.map((template) => (
                <label key={template.id} className={`template-option ${form.document_template === template.id ? "selected" : ""}`}>
                  <input
                    type="radio"
                    name="document_template"
                    checked={form.document_template === template.id}
                    onChange={() => setForm({ ...form, document_template: template.id })}
                  />
                  <div className="template-preview" aria-hidden="true">
                    <div className={`document-page document-invoice template-preview-doc tpl-${template.id}`}>
                      <header className="document-header">
                        <div><h2 className="document-logo-text">{form.business_name}</h2></div>
                        <div className="document-title"><h2>Invoice</h2><strong>RO #0021</strong></div>
                      </header>
                      <section className="document-stage-banner">
                        <div><span className="stage-eyebrow">Amount due</span><strong>Payment due</strong></div>
                        <b>$1,284.00</b>
                      </section>
                      <table className="document-table">
                        <thead><tr><th>Description</th><th>Qty</th><th>Price</th><th>Amount</th></tr></thead>
                        <tbody>
                          <tr><td>Front brake pads</td><td>1</td><td>$189.00</td><td>$189.00</td></tr>
                          <tr><td>Brake labor</td><td>2</td><td>$100.00</td><td>$200.00</td></tr>
                          <tr><td>Rotors (pair)</td><td>1</td><td>$310.00</td><td>$310.00</td></tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                  <strong>{template.name}</strong>
                  <small>{template.blurb}</small>
                </label>
              ))}
            </div>
          </div>
        </div>
      </div>}

      {section === "payments" && isOwner && <BillingPanel settings={initialSettings} />}

      {section === "payments" && <PaymentsPanel
        ownerId={ownerId}
        settings={initialSettings}
        pendingStripeOAuthCode={pendingStripeOAuthCode}
        onStripeOAuthCodeHandled={onStripeOAuthCodeHandled}
        stripeReturnPending={stripeReturnPending}
        onStripeReturnHandled={onStripeReturnHandled}
        onStatusChanged={onStripeStatusChanged}
      >
        {isOwner && <SquarePanel ownerId={ownerId} settings={initialSettings} onStatusChanged={onStripeStatusChanged} />}
      </PaymentsPanel>}

      {section === "staff" && <div className="panel settings-panel">
        <h2 style={{ marginTop: 0 }}>Staff accounts</h2>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={form.team_features_enabled}
            onChange={(event) => setForm({ ...form, team_features_enabled: event.target.checked })}
          />
          <span>
            <strong>Enable technician &amp; service advisor logins</strong>
            <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
              Turn this on to invite technicians and service advisors with their own logins and assign them work.
              Leave it off if you&apos;re running this shop solo — nothing changes for you.
            </p>
          </span>
        </label>
        {form.team_features_enabled && (
          <fieldset className="pricing-permissions">
            <legend>Pricing permissions</legend>
            <p className="muted" style={{ margin: "0 0 10px", fontSize: 13 }}>
              Who can change prices on a repair order. You and any admin can always change everything.
            </p>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={form.techs_can_price}
                onChange={(event) => setForm({ ...form, techs_can_price: event.target.checked })}
              />
              <span>
                <strong>Technicians can price the parts they add</strong>
                <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
                  Techs never see your cost, markup or the labor rate. This only lets them type a price on parts they log.
                </p>
              </span>
            </label>
            <label className="checkbox-row" style={{ marginTop: 12 }}>
              <input
                type="checkbox"
                checked={form.advisors_can_change_labor_rate}
                onChange={(event) => setForm({ ...form, advisors_can_change_labor_rate: event.target.checked })}
              />
              <span>
                <strong>Service advisors can change the labor rate on a line</strong>
                <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
                  Off: advisors set hours, and every labor line uses your shop rate ({money(form.default_labor_rate)}/hr). Give a customer a break with a discount line instead, so it shows in Reports.
                </p>
              </span>
            </label>
          </fieldset>
        )}
        {form.team_features_enabled && (
          <fieldset className="work-mode-picker">
            <legend>How do technicians get work?</legend>
            {([
              ["open", "Open shop", "Every tech can see and work every repair order. No dispatching needed — best for small shops where everyone grabs the next car."],
              ["team", "By team", "Give each repair order to a team; every tech on that team can see and work it. You can still assign a specific tech."],
              ["technician", "By technician", "Techs only see and work repair orders assigned to them. For shops that dispatch car by car."],
            ] as Array<[TechWorkMode, string, string]>).map(([value, label, help]) => (
              <label key={value} className={`work-mode-option ${form.tech_work_mode === value ? "selected" : ""}`}>
                <input
                  type="radio"
                  name="tech_work_mode"
                  value={value}
                  checked={form.tech_work_mode === value}
                  onChange={() => setForm({ ...form, tech_work_mode: value })}
                />
                <span><strong>{label}</strong><small>{help}</small></span>
              </label>
            ))}
            <p className="muted" style={{ margin: "8px 0 0", fontSize: 12 }}>
              A <strong>lead technician</strong> always sees every repair order sent to their team and assigns their team&apos;s techs to it. A foreman set to &quot;All shop work&quot; sees everything in the shop.
            </p>
          </fieldset>
        )}
      </div>}

      {section === "staff" && form.team_features_enabled && <StaffTeamsManager ownerId={ownerId} />}

      <p className="muted" style={{ textAlign: "center", fontSize: 12, marginTop: 4 }}>
        <a href="/help" target="_blank" rel="noopener noreferrer">Help Center</a>
        {" · "}
        <a href="/terms" target="_blank" rel="noopener noreferrer">Terms of Service</a>
        {" · "}
        <a href="/privacy" target="_blank" rel="noopener noreferrer">Privacy Policy</a>
      </p>
    </section>
  );
}

type SettingsSection = "shop" | "pricing" | "jobs" | "branding" | "payments" | "staff";
const SETTINGS_SECTIONS: Array<{ id: SettingsSection; label: string }> = [
  { id: "shop", label: "Shop" },
  { id: "pricing", label: "Parts pricing" },
  { id: "jobs", label: "Canned jobs" },
  { id: "branding", label: "Branding" },
  { id: "payments", label: "Payments & billing" },
  { id: "staff", label: "Staff" },
];

/** Settings → Canned jobs: rename or delete the shop's saved jobs. New ones are saved from an RO. */
function CannedJobsManager({ ownerId }: { ownerId: string }) {
  const [jobs, setJobs] = useState<CannedJob[] | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [message, setMessage] = useToastMessage();
  useEffect(() => {
    let cancelled = false;
    void supabase.from("canned_jobs").select("id, owner_id, name, items, updated_at").eq("owner_id", ownerId).order("name")
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) { setMessage(`Couldn't load canned jobs: ${error.message}`); setJobs([]); return; }
        setJobs((data ?? []) as CannedJob[]);
      });
    return () => { cancelled = true; };
  }, [ownerId, setMessage]);
  async function rename(job: CannedJob) {
    const name = (names[job.id] ?? job.name).trim();
    if (!name || name === job.name) { setNames((current) => { const next = { ...current }; delete next[job.id]; return next; }); return; }
    const { error } = await supabase.from("canned_jobs").update({ name, updated_at: new Date().toISOString() }).eq("id", job.id);
    if (error) { setMessage(`Couldn't rename it: ${error.message}`); return; }
    setJobs((current) => (current ?? []).map((entry) => (entry.id === job.id ? { ...entry, name } : entry)).sort((a, b) => a.name.localeCompare(b.name)));
    notify(`Renamed to "${name}".`, "success");
  }
  async function remove(job: CannedJob) {
    if (!window.confirm(`Delete the canned job "${job.name}"? ROs that already used it keep their jobs.`)) return;
    const { error } = await supabase.from("canned_jobs").delete().eq("id", job.id);
    if (error) { setMessage(`Couldn't delete it: ${error.message}`); return; }
    setJobs((current) => (current ?? []).filter((entry) => entry.id !== job.id));
  }
  return (
    <div className="panel settings-panel">
      <h2 style={{ marginTop: 0 }}>Canned jobs</h2>
      <p className="muted">
        Jobs you do all the time, saved with their labor and parts. On an RO, use <strong>+ Canned job</strong> under any line to add one.
        To make a new one, build the job on an RO, then pick <strong>Save as canned job</strong> from its <strong>⋯</strong> menu.
        Labor uses your shop rate and parts use your pricing at the time you add the job.
      </p>
      {message && <div className="notice">{message}</div>}
      {jobs === null ? (
        <p className="muted">Loading…</p>
      ) : jobs.length ? (
        <div className="canned-jobs-list">
          {jobs.map((job) => (
            <div className="canned-jobs-row" key={job.id}>
              <label>
                <span className="sr-only">Name</span>
                <input
                  value={names[job.id] ?? job.name}
                  onChange={(event) => setNames((current) => ({ ...current, [job.id]: event.target.value }))}
                  onBlur={() => void rename(job)}
                  onKeyDown={(event) => { if (event.key === "Enter") (event.target as HTMLInputElement).blur(); }}
                />
              </label>
              <span className="muted">{cannedSummary(job.items)}</span>
              <button type="button" className="button small ghost danger-text" onClick={() => void remove(job)}>Delete</button>
            </div>
          ))}
        </div>
      ) : (
        <p className="empty-state">No canned jobs yet.</p>
      )}
    </div>
  );
}

function StaffTeamsManager({ ownerId }: { ownerId: string }) {
  const [teams, setTeams] = useState<Team[]>([]);
  const [staff, setStaff] = useState<StaffMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useToastMessage();
  const [newTeamName, setNewTeamName] = useState("");
  const [teamBusy, setTeamBusy] = useState(false);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteForm, setInviteForm] = useState<{ name: string; email: string; username: string; employeeId: string; role: StaffRole | "lead"; teamId: string; canViewAllWork: boolean; isAdmin: boolean }>({
    name: "", email: "", username: "", employeeId: "", role: "technician", teamId: "", canViewAllWork: false, isAdmin: false,
  });
  const [createdCredentials, setCreatedCredentials] = useState<{ email: string; username: string; password: string; emailSent: boolean } | null>(null);
  const [credentialsCopied, setCredentialsCopied] = useState(false);
  const [usernameStatus, setUsernameStatus] = useState<"idle" | "checking" | "available" | "taken" | "invalid">("idle");

  useEffect(() => {
    const value = inviteForm.username.trim();
    if (!value) {
      setUsernameStatus("idle");
      return;
    }
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(value)) {
      setUsernameStatus("invalid");
      return;
    }
    setUsernameStatus("checking");
    const handle = setTimeout(async () => {
      try {
        const response = await fetch("/.netlify/functions/check-username", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: value }),
        });
        const body = await response.json() as { available?: boolean };
        setUsernameStatus(body.available ? "available" : "taken");
      } catch {
        setUsernameStatus("idle");
      }
    }, 450);
    return () => clearTimeout(handle);
  }, [inviteForm.username]);

  async function loadAll() {
    setLoading(true);
    const [teamsResult, staffResult] = await Promise.all([
      supabase.from("teams").select("*").order("name"),
      supabase.from("staff").select("*").order("name"),
    ]);
    if (teamsResult.error) setMessage(teamsResult.error.message);
    else if (staffResult.error) setMessage(staffResult.error.message);
    setTeams((teamsResult.data ?? []) as Team[]);
    setStaff((staffResult.data ?? []) as StaffMember[]);
    setLoading(false);
  }

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function addTeam() {
    const name = newTeamName.trim();
    if (!name) return;
    setTeamBusy(true);
    setMessage("");
    const { error } = await supabase.from("teams").insert({ name, owner_id: ownerId });
    if (error) setMessage(error.message);
    else setNewTeamName("");
    await loadAll();
    setTeamBusy(false);
  }

  async function deleteTeam(id: string) {
    setTeamBusy(true);
    const { error } = await supabase.from("teams").delete().eq("id", id);
    if (error) setMessage(error.message);
    await loadAll();
    setTeamBusy(false);
  }

  async function updateStaff(id: string, patch: Partial<StaffMember>) {
    setMessage("");
    const { error } = await supabase.from("staff").update(patch).eq("id", id);
    if (error) setMessage(error.message);
    await loadAll();
  }

  async function updateStaffEmail(id: string, email: string, input: HTMLInputElement, previous: string) {
    setMessage("");
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again.");
      const response = await fetch("/.netlify/functions/update-staff-email", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ staffId: id, email }),
      });
      const body = await response.json() as { error?: string; message?: string };
      if (!response.ok) throw new Error(body.error || "Couldn't change that email.");
      setMessage(body.message || "Email changed.");
      await loadAll();
    } catch (error) {
      input.value = previous;
      setMessage(error instanceof Error ? error.message : "Couldn't change that email.");
    }
  }

  async function inviteStaff() {
    const name = inviteForm.name.trim();
    const email = inviteForm.email.trim();
    const username = inviteForm.username.trim();
    if (!name || !email) {
      setMessage("Enter a name and email.");
      return;
    }
    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      setMessage("Username must be 3-20 characters, letters/numbers/underscore only.");
      return;
    }
    if (usernameStatus === "taken") {
      setMessage("That username is already taken. Try another.");
      return;
    }
    if (inviteForm.role === "lead" && !inviteForm.teamId) {
      setMessage("A lead technician needs a team to lead. Pick their team.");
      return;
    }
    setInviteBusy(true);
    setMessage("");
    setCreatedCredentials(null);
    setCredentialsCopied(false);
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again.");
      const response = await fetch("/.netlify/functions/invite-staff", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          name, email, username,
          role: inviteForm.role === "lead" ? "technician" : inviteForm.role,
          isTeamLead: inviteForm.role === "lead",
          employeeId: inviteForm.employeeId.trim() || null,
          teamId: inviteForm.teamId || null,
          canViewAllWork: inviteForm.canViewAllWork,
          isAdmin: inviteForm.isAdmin,
        }),
      });
      const body = await response.json() as { error?: string; tempPassword?: string; emailSent?: boolean };
      if (!response.ok) throw new Error(body.error || "Could not create the staff account.");
      setCreatedCredentials({ email, username, password: body.tempPassword || "", emailSent: Boolean(body.emailSent) });
      setInviteForm({ name: "", email: "", username: "", employeeId: "", role: "technician", teamId: "", canViewAllWork: false, isAdmin: false });
      setUsernameStatus("idle");
      await loadAll();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not create the staff account.");
    } finally {
      setInviteBusy(false);
    }
  }

  async function removeStaff(id: string) {
    if (!confirm("Remove this staff member? Their login will be deleted.")) return;
    setMessage("");
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again.");
      const response = await fetch("/.netlify/functions/remove-staff", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ staffId: id }),
      });
      const body = await response.json() as { error?: string };
      if (!response.ok) throw new Error(body.error || "Could not remove that staff member.");
      await loadAll();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "Could not remove that staff member.");
    }
  }

  return (
    <>
      <div className="panel settings-panel">
        <h2 style={{ marginTop: 0 }}>Teams</h2>
        <p className="muted" style={{ marginTop: -6, fontSize: 13 }}>Optional. Group technicians together — useful for larger shops, skip it if you don&apos;t need it.</p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
          {teams.map((team) => (
            <span key={team.id} className="badge neutral" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
              {team.name}
              <button type="button" className="button ghost small" disabled={teamBusy} onClick={() => void deleteTeam(team.id)} style={{ padding: "2px 6px" }}>✕</button>
            </span>
          ))}
          {!teams.length && <span className="muted" style={{ fontSize: 13 }}>No teams yet.</span>}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <input placeholder="New team name" value={newTeamName} onChange={(event) => setNewTeamName(event.target.value)} style={{ flex: 1 }} />
          <button type="button" className="button secondary" disabled={teamBusy || !newTeamName.trim()} onClick={() => void addTeam()}>Add team</button>
        </div>
      </div>

      <div className="panel settings-panel">
        <h2 style={{ marginTop: 0 }}>Staff</h2>
        {message && <div className="notice">{message}</div>}
        {createdCredentials && (
          <div className="credentials-notice">
            <strong className="credentials-title">Account created for {createdCredentials.username}</strong>
            <p className="credentials-text">
              {createdCredentials.emailSent
                ? <>Login details were emailed to {createdCredentials.email}. Copy them now as a backup — the password won&apos;t be shown again.</>
                : <>Couldn&apos;t email {createdCredentials.email}. Copy the password now and hand it to them directly — it won&apos;t be shown again.</>}
            </p>
            <dl className="credentials-grid">
              <dt>Username</dt>
              <dd><code>{createdCredentials.username}</code></dd>
              <dt>Password</dt>
              <dd><code>{createdCredentials.password}</code></dd>
            </dl>
            <p className="muted credentials-footnote">
              Their email is only used to reset a forgotten password. They&apos;ll be asked to change this password after signing in.
            </p>
            <div className="credentials-actions">
              <button
                type="button"
                className="button small"
                onClick={() => {
                  const text = `Username: ${createdCredentials.username}\nPassword: ${createdCredentials.password}`;
                  void navigator.clipboard?.writeText(text).then(
                    () => setCredentialsCopied(true),
                    () => setCredentialsCopied(false),
                  );
                }}
              >
                {credentialsCopied ? "Copied" : "Copy login info"}
              </button>
              <button type="button" className="button ghost small" onClick={() => { setCreatedCredentials(null); setCredentialsCopied(false); }}>Dismiss</button>
            </div>
          </div>
        )}

        {loading ? (
          <p className="muted">Loading…</p>
        ) : (
          <div className="table-wrap" style={{ marginBottom: 20 }}>
            <table>
              <thead>
                <tr><th>Name</th><th>Username</th><th>ID</th><th>Email</th><th>Role</th><th>Team</th><th>Sees</th><th>Admin</th><th>Active</th><th></th></tr>
              </thead>
              <tbody>
                {staff.map((member) => (
                  <tr key={member.id}>
                    <td>{member.name}</td>
                    <td>
                      <input
                        defaultValue={member.username || ""}
                        placeholder="—"
                        style={{ width: 110 }}
                        onBlur={(event) => {
                          const value = event.target.value.trim() || null;
                          if (value && !/^[a-zA-Z0-9_]{3,20}$/.test(value)) {
                            setMessage("Username must be 3-20 characters, letters/numbers/underscore only.");
                            return;
                          }
                          if (value !== member.username) void updateStaff(member.id, { username: value });
                        }}
                      />
                    </td>
                    <td>
                      <input
                        defaultValue={member.employee_id || ""}
                        placeholder="—"
                        style={{ width: 90 }}
                        onBlur={(event) => {
                          const value = event.target.value.trim() || null;
                          if (value !== member.employee_id) void updateStaff(member.id, { employee_id: value });
                        }}
                      />
                    </td>
                    <td>
                      <input
                        type="email"
                        defaultValue={member.email || ""}
                        style={{ width: 190 }}
                        aria-label={`Email for ${member.name}`}
                        onBlur={(event) => {
                          const value = event.target.value.trim();
                          if (!value || value.toLowerCase() === (member.email || "").toLowerCase()) return;
                          void updateStaffEmail(member.id, value, event.target, member.email || "");
                        }}
                      />
                    </td>
                    <td>
                      <select
                        value={member.role === "technician" && member.is_team_lead ? "lead" : member.role}
                        onChange={(event) => {
                          const value = event.target.value;
                          void updateStaff(member.id, value === "lead"
                            ? { role: "technician", is_team_lead: true }
                            : { role: value as StaffRole, is_team_lead: false });
                        }}
                      >
                        <option value="technician">Technician</option>
                        <option value="lead">Lead technician</option>
                        <option value="service_advisor">Service advisor</option>
                      </select>
                      {member.role === "technician" && member.is_team_lead && !member.team_id && (
                        <small className="staff-lead-warning">Pick a team to lead →</small>
                      )}
                    </td>
                    <td>
                      <select value={member.team_id || ""} onChange={(event) => void updateStaff(member.id, { team_id: event.target.value || null })}>
                        <option value="">No team</option>
                        {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
                      </select>
                    </td>
                    <td>
                      <select value={member.can_view_all_work ? "all" : "own"} onChange={(event) => void updateStaff(member.id, { can_view_all_work: event.target.value === "all" })}>
                        <option value="own">{member.role === "technician" ? "Follows shop setting" : "Their own ROs only"}</option>
                        <option value="all">{member.role === "technician" ? "All shop work (foreman)" : "All shop work"}</option>
                      </select>
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`button small ${member.is_admin ? "primary" : "ghost"}`}
                        title="Full admin access: same as the owner — Settings, branding, and staff management."
                        onClick={() => void updateStaff(member.id, { is_admin: !member.is_admin })}
                      >
                        {member.is_admin ? "Master" : "Staff"}
                      </button>
                    </td>
                    <td>
                      <button type="button" className={`button small ${member.active ? "secondary" : "warning"}`} onClick={() => void updateStaff(member.id, { active: !member.active })}>
                        {member.active ? "Active" : "Inactive"}
                      </button>
                    </td>
                    <td>
                      <button type="button" className="button small danger" onClick={() => void removeStaff(member.id)}>Remove</button>
                    </td>
                  </tr>
                ))}
                {!staff.length && <tr><td colSpan={10} className="empty-state">No staff added yet.</td></tr>}
              </tbody>
            </table>
          </div>
        )}

        <h3>Add staff</h3>
        <div className="form-grid two">
          <label>
            Name
            <input value={inviteForm.name} onChange={(event) => setInviteForm({ ...inviteForm, name: event.target.value })} />
          </label>
          <label>
            Email <span className="muted" style={{ fontWeight: 400 }}>(for password resets only — not used to log in)</span>
            <input type="email" value={inviteForm.email} onChange={(event) => setInviteForm({ ...inviteForm, email: event.target.value })} />
          </label>
          <label>
            Username <span className="muted" style={{ fontWeight: 400 }}>(what they&apos;ll type to log in)</span>
            <input
              value={inviteForm.username}
              onChange={(event) => setInviteForm({ ...inviteForm, username: event.target.value })}
              placeholder="e.g. mike_t"
              maxLength={20}
              style={
                usernameStatus === "taken" || usernameStatus === "invalid"
                  ? { borderColor: "var(--red, #c0392b)" }
                  : usernameStatus === "available"
                    ? { borderColor: "var(--green, #2e7d32)" }
                    : undefined
              }
            />
            {usernameStatus === "checking" && <span className="muted" style={{ fontSize: 12 }}>Checking…</span>}
            {usernameStatus === "available" && <span style={{ fontSize: 12, color: "var(--green, #2e7d32)" }}>✓ Available</span>}
            {usernameStatus === "taken" && <span style={{ fontSize: 12, color: "var(--red, #c0392b)" }}>✗ Already taken — try another</span>}
            {usernameStatus === "invalid" && <span style={{ fontSize: 12, color: "var(--red, #c0392b)" }}>3-20 characters, letters/numbers/underscore only</span>}
          </label>
          <label>
            Employee ID (optional)
            <input value={inviteForm.employeeId} onChange={(event) => setInviteForm({ ...inviteForm, employeeId: event.target.value })} />
          </label>
          <label>
            Role
            <select value={inviteForm.role} onChange={(event) => setInviteForm({ ...inviteForm, role: event.target.value as StaffRole | "lead" })}>
              <option value="technician">Technician</option>
              <option value="lead">Lead technician — assigns their team&apos;s work</option>
              <option value="service_advisor">Service advisor</option>
            </select>
          </label>
          <label>
            Team (optional)
            <select value={inviteForm.teamId} onChange={(event) => setInviteForm({ ...inviteForm, teamId: event.target.value })}>
              <option value="">No team</option>
              {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
            </select>
          </label>
          <label className="checkbox-row span-two">
            <input
              type="checkbox"
              checked={inviteForm.canViewAllWork}
              onChange={(event) => setInviteForm({ ...inviteForm, canViewAllWork: event.target.checked })}
            />
            <span>Can see all shop work (not just their own assigned/created work)</span>
          </label>
          <label className="checkbox-row span-two">
            <input
              type="checkbox"
              checked={inviteForm.isAdmin}
              onChange={(event) => setInviteForm({ ...inviteForm, isAdmin: event.target.checked })}
            />
            <span><strong>Full admin access (master account)</strong> — same as the owner: Settings, branding, and managing other staff. Use sparingly.</span>
          </label>
        </div>
        <button
          type="button"
          className="button primary"
          disabled={inviteBusy || usernameStatus === "taken" || usernameStatus === "invalid" || usernameStatus === "checking"}
          onClick={() => void inviteStaff()}
          style={{ marginTop: 12 }}
        >
          {inviteBusy ? "Creating…" : "Create staff account"}
        </button>
      </div>
    </>
  );
}

function DocumentView({
  ro,
  settings,
  mode: requestedMode,
  onModeChange,
  onBack,
  onEdit,
  onInspection,
  onVoid,
  onArchive,
  onDelete,
  onPaid,
  isTechnician = false,
  autoPrint = false,
  onAutoPrintDone,
}: {
  /** Techs only ever see the repair order, with no prices or totals. */
  isTechnician?: boolean;
  /** Print as soon as the document (and its photos) are ready. */
  autoPrint?: boolean;
  onAutoPrintDone?: () => void;
  ro: RepairOrder;
  settings: Settings;
  mode: DocumentMode;
  onModeChange: (mode: DocumentMode) => void;
  onBack: () => void;
  onEdit: () => void;
  onInspection: () => void;
  onVoid: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onPaid: () => void;
}) {
  const [documentPhotos, setDocumentPhotos] = useState<EstimatePhoto[]>([]);
  const [photosLoading, setPhotosLoading] = useState(true);
  const [photoError, setPhotoError] = useState("");
  const [printing, setPrinting] = useState(false);
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [paymentLink, setPaymentLink] = useState("");
  const [paymentError, setPaymentError] = useState("");
  const mode: DocumentMode = isTechnician ? "work_order" : requestedMode;
  const [sendKind, setSendKind] = useState<"estimate" | "invoice" | null>(null);
  const [hasInspection, setHasInspection] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void supabase.from("multipoint_inspections").select("id").eq("repair_order_id", ro.id).limit(1)
      .then(({ data }) => { if (!cancelled) setHasInspection(Boolean(data?.length)); });
    return () => { cancelled = true; };
  }, [ro.id]);
  const documentRef = useRef<HTMLElement>(null);

  async function collectPayment() {
    setPaymentBusy(true);
    setPaymentError("");
    setPaymentLink("");
    try {
      const { data } = await supabase.auth.getSession();
      const accessToken = data.session?.access_token;
      if (!accessToken) throw new Error("Your session expired. Sign in again.");
      const response = await fetch("/.netlify/functions/create-pay-link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ repairOrderId: ro.id }),
      });
      const body = await response.json() as { url?: string; error?: string };
      if (!response.ok || !body.url) throw new Error(body.error || "Could not create the payment link.");
      setPaymentLink(body.url);
    } catch (caught) {
      setPaymentError(caught instanceof Error ? caught.message : "Could not start a payment.");
    } finally {
      setPaymentBusy(false);
    }
  }

  const isEstimate = mode === "estimate";
  const isWorkOrder = mode === "work_order";
  const isInvoice = mode === "invoice";


  useEffect(() => {
    let cancelled = false;
    setDocumentPhotos([]);
    setPhotosLoading(true);
    setPhotoError("");
    async function loadDocumentPhotos() {
      try {
        const { data, error } = await supabase.from("estimate_photos").select("*")
          .eq("repair_order_id", ro.id).order("sort_order").order("created_at");
        if (error) throw error;
        const photos = await Promise.all(((data ?? []) as EstimatePhoto[]).map(async (photo) => {
          const result = await supabase.storage.from("estimate-photos").createSignedUrl(photo.storage_path, 3600);
          if (result.error) throw result.error;
          return { ...photo, signed_url: result.data?.signedUrl };
        }));
        if (!cancelled) setDocumentPhotos(photos);
      } catch {
        if (!cancelled) setPhotoError("Photos could not be loaded. Reopen this document to try again before printing.");
      } finally {
        if (!cancelled) setPhotosLoading(false);
      }
    }
    void loadDocumentPhotos();
    return () => { cancelled = true; };
  }, [ro.id]);

  async function printDocument() {
    setPrinting(true);
    try {
      const images = Array.from(documentRef.current?.querySelectorAll("img") ?? []);
      await Promise.all(images.map((image) => image.decode()));
      window.print();
    } catch {
      setPhotoError("An image could not be loaded. Reopen this document and try printing again.");
    } finally {
      setPrinting(false);
    }
  }

  // "Print" from the editor opens this view and prints once photos are ready.
  const autoPrintStarted = useRef(false);
  useEffect(() => {
    if (!autoPrint || autoPrintStarted.current || photosLoading) return;
    autoPrintStarted.current = true;
    onAutoPrintDone?.();
    void printDocument();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPrint, photosLoading]);

  const items = ro.line_items ?? [];
  const customer = ro.customers;
  const vehicle = ro.vehicles;
  const authorization = ro.latest_estimate_authorization;
  const decisions = authorization?.line_decisions ?? {};
  const hasCustomerResponse = hasAuthorizationResponse(authorization);
  const laterApproved = laterApprovedJobs(ro.line_items, ro.invoice_overrides);
  const decisionSummary = authorizationDecisionSummary(authorization, laterApproved);
  // Pending technician requests show on the shop's repair order only — never on the estimate or invoice.
  // Jobs the customer declined in person stay on the shop's repair order (marked) and get their own
  // "declined" list on the invoice; they never appear as charges on the estimate or invoice.
  const visibleItems = isWorkOrder ? items : items.filter((item) => !isPendingReview(item) && item.job_status !== "declined");
  const pricedItems = isEstimate ? visibleItems : authorizedLineItems(items, authorization, ro.invoice_overrides);
  const { subtotal, tax, total } = calculateLineItemTotals(pricedItems, Number(ro.tax_rate));
  const declinedGroups = isInvoice ? (() => {
    const fromEstimate = declinedEstimateGroups(authorization).filter((group) => !laterApproved.has(group.id));
    const seen = new Set(fromEstimate.map((group) => group.id));
    const inPerson = new Map<string, DeclinedEstimateGroup>();
    for (const item of items) {
      if (item.job_status !== "declined" || !item.service_group_id || seen.has(item.service_group_id)) continue;
      const group = inPerson.get(item.service_group_id) ?? { id: item.service_group_id, title: item.service_group_title || "Recommended service", recommendation: item.job_note || "", items: [] };
      group.items.push(item as unknown as DeclinedEstimateGroup["items"][number]);
      inPerson.set(item.service_group_id, group);
    }
    return [...fromEstimate, ...inPerson.values()];
  })() : [];
  const currentStatusLabel = statusLabel(ro.status);
  const displayedItems = isInvoice && hasCustomerResponse ? pricedItems : visibleItems;
  type DocumentGroup = {
    id: string; title: string; lineId: string | null; status: JobStatus; note: string;
    recommendation: string; workPerformed: string; items: LineItem[];
  };
  const groupedDocumentItems = (() => {
    const groups: DocumentGroup[] = [];
    const byId = new Map<string, DocumentGroup>();
    for (const item of displayedItems) {
      if (!item.service_group_id) {
        groups.push({ id: `line-${item.id}`, title: "", lineId: null, status: "needs_approval", note: "", recommendation: "", workPerformed: "", items: [item] });
        continue;
      }
      let group = byId.get(item.service_group_id);
      if (!group) {
        group = {
          id: item.service_group_id,
          title: item.service_group_title || "Service Job",
          lineId: item.concern_line_id ?? null,
          status: item.job_status ?? "needs_approval",
          note: item.job_note || "",
          // Older jobs not on a concern line keep their original story / work performed text.
          recommendation: item.technician_story || "",
          workPerformed: item.work_performed || "",
          items: [],
        };
        byId.set(item.service_group_id, group);
        groups.push(group);
      }
      group.items.push(item);
    }
    return groups;
  })();

  // Line A / B / C… with their jobs. Lines with no jobs still print on the repair order and invoice
  // when they have text (e.g. "could not duplicate"); jobs not on any line print last.
  const documentLines = [...(ro.concern_lines ?? [])].sort((a, b) => a.sort_order - b.sort_order);
  const jobGroups = groupedDocumentItems.filter((group) => group.title);
  const documentSections = [
    ...documentLines.map((line, index) => ({
      key: line.id,
      line,
      letter: lineLetter(index),
      groups: jobGroups.filter((group) => group.lineId === line.id),
    })),
    {
      key: "unassigned",
      line: null as ConcernLine | null,
      letter: "",
      groups: jobGroups.filter((group) => !group.lineId || !documentLines.some((line) => line.id === group.lineId)),
    },
  ].filter((section) => section.groups.length > 0 || (
    !isEstimate && section.line !== null && Boolean(section.line.concern || section.line.cause || section.line.correction)
  ));
  const sameText = (a: string | null | undefined, b: string | null | undefined) =>
    (a ?? "").trim().toLowerCase().replace(/[.\s]+$/, "") === (b ?? "").trim().toLowerCase().replace(/[.\s]+$/, "");
  const LINE_PREFIX: Record<LineKind, string> = {
    request: "Customer requests",
    customer: "Customer states",
    inspection: "Technician recommends",
  };
  // A line's own words — unless they're empty or just repeat its only job, in which case it reads
  // like a dealer RO: "Customer requests: Replace engine oil and filter".
  const lineOwnText = (line: ConcernLine, groups: DocumentGroup[]) => {
    const text = line.concern?.trim() ?? "";
    return text && !(groups.length === 1 && sameText(text, groups[0].title)) ? text : "";
  };
  const lineHeading = (line: ConcernLine, groups: DocumentGroup[]) =>
    lineOwnText(line, groups) || (groups.length === 1 ? `${LINE_PREFIX[line.kind]}: ${groups[0].title}` : LINE_KIND_LABEL[line.kind]);
  // Requests have no Cause; a tech's recommendation calls it "Findings".
  const lineCause = (line: ConcernLine) => (lineHasCause(line.kind) ? line.cause?.trim() || "" : "");
  const groupTotal = (group: DocumentGroup) => group.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
  const qtyText = (item: LineItem) => (item.item_type === "labor" ? `${item.quantity} hr` : String(item.quantity));
  const rateText = (item: LineItem) =>
    item.item_type === "labor" ? `${money(item.unit_price)}/hr` : money(item.item_type === "discount" ? Math.abs(item.unit_price) : item.unit_price);

  // One job: the operation on one row (name + its labor), parts and other charges underneath.
  const renderJobRows = (group: DocumentGroup, showJobTotal: boolean, inLine: boolean): ReactNode[] => {
    const isServiceJob = Boolean(group.title);
    const separateAuthorization = ro.invoice_overrides?.[group.id];
    const decision = group.status === "declined"
      ? "declined"
      : isServiceJob && hasCustomerResponse && !separateAuthorization && group.status !== "authorized" ? decisions[group.id] : undefined;
    const laborLines = group.items.filter((item) => item.item_type === "labor");
    const opLabor = isServiceJob && laborLines.length === 1 && (!laborLines[0].description.trim() || sameText(laborLines[0].description, group.title)) ? laborLines[0] : null;
    const otherItems = opLabor ? group.items.filter((item) => item !== opLabor) : group.items;
    const declinedClass = decision === "declined" ? "authorization-declined-line" : "";
    const rows: ReactNode[] = [];
    if (isServiceJob) {
      rows.push(
        <tr className={`document-op-row ${declinedClass} ${group.status === "pending_review" ? "document-job-pending" : ""}`} key={`${group.id}-op`}>
          <td>
            <div className="document-op-title">
              <span>{group.title}</span>
              {decision && <span className={`authorization-mark ${decision}`}>{decision}</span>}
              {isEstimate && group.status === "authorized" && <span className="authorization-mark approved">Already authorized</span>}
              {isWorkOrder && group.status === "pending_review" && <span className="authorization-mark pending">Pending advisor review</span>}
            </div>
            {group.note && <p className="document-op-note">{group.note}</p>}
            {!inLine && isWorkOrder && group.recommendation && <p className="document-op-note">Authorized scope: {group.recommendation}</p>}
            {!inLine && isInvoice && group.workPerformed && <p className="document-op-note">Work performed: {group.workPerformed}</p>}
            {isInvoice && separateAuthorization && <p className="document-op-note">Separately authorized: {separateAuthorization.note}</p>}
          </td>
          <td>{opLabor ? qtyText(opLabor) : ""}</td>
          <td>{opLabor ? rateText(opLabor) : ""}</td>
          <td>{opLabor ? money(opLabor.quantity * opLabor.unit_price) : ""}</td>
        </tr>
      );
    }
    for (const item of otherItems) {
      const isDiscount = item.item_type === "discount";
      rows.push(
        <tr className={`document-item-row ${isServiceJob ? "is-sub" : ""} ${isDiscount ? "document-discount-row" : ""} ${declinedClass}`} key={item.id}>
          <td>
            {isDiscount && <strong className="discount-applied-label">DISCOUNT APPLIED</strong>}
            {item.description}
            {item.item_type === "labor" && <span className="document-item-kind">labor</span>}
          </td>
          <td>{qtyText(item)}</td>
          <td>{rateText(item)}</td>
          <td className={isDiscount ? "discount-amount" : ""}>{money(item.quantity * item.unit_price)}</td>
        </tr>
      );
    }
    if (isServiceJob && showJobTotal) {
      rows.push(
        <tr className="document-job-total" key={`${group.id}-total`}>
          <td colSpan={3}>Job total</td>
          <td>{money(groupTotal(group))}</td>
        </tr>
      );
    }
    return rows;
  };

  const title = isEstimate ? "Estimate" : isWorkOrder ? "Repair Order" : "Invoice";
  const receivedPayments = (ro.payments ?? []).filter((payment) => payment.status === "succeeded");
  const received = receivedTotal(receivedPayments);
  // Marked paid with nothing itemised (older ROs): the flag is the record, so nothing is owed.
  const amountDue = ro.paid && received === 0 ? 0 : balanceDue(total, received);
  const canCollectOnline = isInvoice && !ro.paid && ro.status !== "voided"
    && Boolean(settings.stripe_charges_enabled || settings.square_location_id || settings.zelle_recipient)
    && settings.subscription_status !== "trialing";
  const documentSubtitle = isEstimate
    ? "Proposed work and estimated pricing"
    : isWorkOrder
      ? "Active job record and shop copy"
      : "Final charges and payment record";
  const sectionHeading = isEstimate ? "Proposed services" : isWorkOrder ? "Work to perform" : "Final charges";
  // Concerns now live on concern lines. The RO-level box is general customer notes;
  // older ROs that only used this box still print it under its old heading.
  const hasJobConcerns = documentLines.some((line) => line.concern);
  const concernHeading = hasJobConcerns
    ? "Customer notes"
    : isEstimate
      ? "Customer request / proposed work"
      : isWorkOrder
        ? "Customer concern / work requested"
        : "Services requested / performed";
  const finalTotalLabel = isEstimate ? "Estimated total" : isWorkOrder ? "Repair order total" : "Invoice total";
  const className = isEstimate ? "document-estimate" : isWorkOrder ? "document-repair-order" : "document-invoice";
  return (
    <section className="document-shell">
      {sendKind && (
        <SendPanel
          kind={sendKind}
          repairOrderId={ro.id}
          customerId={ro.customer_id || null}
          customerName={ro.customers?.name ?? ""}
          customerEmail={ro.customers?.email ?? ""}
          customerPhone={ro.customers?.phone ?? ""}
          hasInspection={hasInspection}
          onClose={() => setSendKind(null)}
          onSent={() => onPaid()}
        />
      )}
      <div className="ro-action-bar document-actions no-print">
        <button className="button ghost" onClick={onBack}>← Back</button>
        <div className="ro-action-title">
          <h1>RO #{padRo(ro.ro_number)}</h1>
          <span className="muted">{[ro.customers?.name, [ro.vehicles?.year, ro.vehicles?.make, ro.vehicles?.model].filter(Boolean).join(" ")].filter(Boolean).join(" · ")}</span>
        </div>
        {!isTechnician && (
          <div className="document-mode-switch" role="tablist" aria-label="Document">
            {(["estimate", "work_order", "invoice"] as DocumentMode[]).map((entry) => (
              <button key={entry} type="button" role="tab" aria-selected={mode === entry} className={mode === entry ? "active" : ""} onClick={() => onModeChange(entry)}>
                {DOC_MODE_LABEL[entry]}
              </button>
            ))}
          </div>
        )}
        <div className="ro-action-bar-right">
          <div className="segmented edit-preview" role="group" aria-label="Edit or preview">
            <button type="button" disabled={Boolean(ro.archived_at)} title={ro.archived_at ? "Restore this RO to edit it." : undefined} onClick={onEdit}>Edit</button>
            <button type="button" className="active" aria-pressed="true">Preview</button>
          </div>
          {isEstimate && ro.status !== "voided" && (
            <button className="button primary" onClick={() => setSendKind("estimate")}>Send estimate</button>
          )}
          {isInvoice && ro.status !== "voided" && (
            <button className="button primary" onClick={() => setSendKind("invoice")}>Send invoice</button>
          )}
          {(isWorkOrder || ro.status === "voided") && (
            <button className="button primary" disabled={photosLoading || printing || Boolean(photoError)} onClick={() => void printDocument()}>
              {photosLoading || printing ? "Loading images…" : "Print / Save PDF"}
            </button>
          )}
          <MoreMenu items={[
            canCollectOnline && { label: paymentBusy ? "Making pay link…" : "Get a pay link", onClick: () => void collectPayment(), disabled: paymentBusy },
            !isWorkOrder && ro.status !== "voided" && { label: photosLoading || printing ? "Print / Save PDF (loading…)" : "Print / Save PDF", onClick: () => void printDocument(), disabled: photosLoading || printing || Boolean(photoError) },
            { label: "Multipoint inspection", onClick: onInspection },
            !isTechnician && { label: ro.archived_at ? "Restore" : "Archive", onClick: onArchive },
            !isTechnician && { label: ro.status === "voided" ? "Reopen" : "Void", onClick: onVoid },
            !isTechnician && { label: "Delete permanently", onClick: onDelete, danger: true },
          ]} />
        </div>
      </div>
      {(paymentLink || paymentError) && (
        <div className={`no-print ${paymentError ? "error-banner" : "notice"}`} style={{ margin: "0 0 16px", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {paymentError ? (
            <span>{paymentError}</span>
          ) : (
            <>
              <span>Payment link ready. Customer pays by {[(settings.card_processor === "square" && settings.square_location_id) || (!settings.stripe_charges_enabled && settings.square_location_id) ? "card" : settings.stripe_charges_enabled && "card or bank", settings.zelle_recipient && "Zelle"].filter(Boolean).join(" or ")}. Copy it to them, or open it to pay together right now.{settings.zelle_recipient ? <> <strong>Zelle payments aren&apos;t marked paid until you confirm them.</strong></> : null}</span>
              <input readOnly value={paymentLink} onFocus={(event) => event.target.select()} style={{ flex: "1 1 320px", minWidth: 220 }} />
              <button type="button" className="button secondary" onClick={() => void navigator.clipboard.writeText(paymentLink)}>Copy link</button>
              <a className="button primary" href={paymentLink} target="_blank" rel="noopener noreferrer">Open</a>
            </>
          )}
        </div>
      )}
      {isInvoice && <ZelleConfirmBanner roId={ro.id} refreshKey={paymentLink} onPaid={onPaid} />}
      <article ref={documentRef} className={`document-page ${className} tpl-${settings.document_template || "standard"} ${ro.status === "voided" ? "voided-document" : ""} ${isTechnician ? "hide-prices" : ""}`}>
        {ro.status === "voided" && <div className="void-watermark">VOID</div>}

        <header className="document-header">
          <div>
            {logoPublicUrl(settings.logo_path) ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img className="document-logo" src={logoPublicUrl(settings.logo_path) ?? undefined} alt={settings.business_name} />
            ) : (
              <h2 className="document-logo-text">{settings.business_name}</h2>
            )}
            {settings.business_address && <p>{settings.business_address}</p>}
            <p>{[settings.business_phone, settings.business_email].filter(Boolean).join(" · ")}</p>
          </div>
          <div className="document-title">
            <h2>{title}</h2>
            <p className="document-subtitle">{documentSubtitle}</p>
            <strong>RO #{padRo(ro.ro_number)}</strong>
            <span>{new Date(ro.created_at).toLocaleDateString()}</span>
            <div className="document-status-row">
              {isWorkOrder && <span className={`badge ${ro.status}`}>{currentStatusLabel}</span>}
              {isInvoice && <span className={`badge ${ro.paid ? "paid" : "unpaid"}`}>{ro.paid ? "Paid" : received > 0 ? "Partly paid" : "Unpaid"}</span>}
              {ro.status === "voided" && !isWorkOrder && <span className="badge voided">Voided</span>}
              {ro.archived_at && <span className="badge archived">Archived</span>}
            </div>
          </div>
        </header>

        <section className="document-stage-banner">
          {isEstimate && (
            <>
              <div>
                <span className="stage-eyebrow">Proposal</span>
                <strong>Estimated total</strong>
                <small>Based on the work and parts currently listed below.</small>
              </div>
              <b>{money(total)}</b>
            </>
          )}
          {isWorkOrder && (
            <>
              <div>
                <span className="stage-eyebrow">Job status</span>
                <strong>{currentStatusLabel}</strong>
                <small>Shop copy showing the customer request, vehicle, work, parts, and current totals.</small>
              </div>
              <b>RO #{padRo(ro.ro_number)}</b>
            </>
          )}
          {isInvoice && (
            <>
              <div>
                <span className="stage-eyebrow">{ro.paid ? "Payment received" : "Amount due"}</span>
                <strong>{ro.paid ? "Paid in full" : "Payment due"}</strong>
                <small>{ro.paid && ro.paid_at ? `Paid ${new Date(ro.paid_at).toLocaleDateString()}` : "Final invoice for services and parts."}</small>
              </div>
              <b>{money(total)}</b>
            </>
          )}
        </section>

        <div className="document-info-grid">
          <section>
            <h3>Customer</h3>
            <strong>{customer?.name}</strong>
            {customer?.address_line_1 && <span>{customer.address_line_1}</span>}
            {cityStateZip(customer) && <span>{cityStateZip(customer)}</span>}
            <span>{customer?.phone}</span>
            <span>{customer?.email}</span>
          </section>
          <section>
            <h3>Vehicle</h3>
            <strong>{[vehicle?.year, vehicle?.make, vehicle?.model, vehicle?.trim].filter(Boolean).join(" ")}</strong>
            <span>VIN: {vehicle?.vin || "—"}</span>
            <span>Plate: {vehicle?.license_plate?.trim() ? [vehicle.license_plate, vehicle.plate_state].filter(Boolean).join(" ") : "—"}</span>
            <span>Engine: {vehicle?.engine || "—"}</span>
          </section>
          <section>
            <h3>{isEstimate ? "Estimate details" : isWorkOrder ? "Repair order details" : "Invoice details"}</h3>
            <span>Mileage in: {ro.mileage_in?.toLocaleString() || "—"}</span>
            {!isEstimate && <span>Mileage out: {ro.mileage_out?.toLocaleString() || "—"}</span>}
            {isWorkOrder && <span>Status: {currentStatusLabel}</span>}
            {isInvoice && (
              <>
                <span className={`document-payment ${ro.paid ? "paid" : "unpaid"}`}>{ro.paid ? "PAID" : received > 0 ? "PARTLY PAID" : "UNPAID"}</span>
                {ro.paid_at && <span>Paid {new Date(ro.paid_at).toLocaleDateString()}</span>}
              </>
            )}
          </section>
        </div>

        {ro.customer_concern && (
          <section className="concern-box">
            <h3>{concernHeading}</h3>
            <p>{ro.customer_concern}</p>
          </section>
        )}

        <div className="document-section-heading">
          <h3>{sectionHeading}</h3>
          {isEstimate && <span>Estimated pricing</span>}
          {isWorkOrder && <span>Shop work detail</span>}
          {isInvoice && <span>Final billed amount</span>}
        </div>

        {!isEstimate && hasCustomerResponse && (
          <section className={`document-authorization-summary ${authorization?.status}`}>
            <div><span>Customer authorization</span><strong>{authorization?.status.replaceAll("_", " ")}</strong></div>
            <div><span>Authorized amount</span><strong>{money(Number(authorization?.approved_total || 0))}</strong></div>
            {authorization?.responded_at && <div><span>Response received</span><strong>{new Date(authorization.responded_at).toLocaleString()}</strong></div>}
            <div className="document-decision-breakdown">
              <section className="approved">
                <span>✓ Approved ({decisionSummary.approved.length})</span>
                <strong>{decisionSummary.approved.length ? decisionSummary.approved.join(" · ") : "None"}</strong>
              </section>
              <section className="declined">
                <span>✕ Declined ({decisionSummary.declined.length})</span>
                <strong>{decisionSummary.declined.length ? decisionSummary.declined.join(" · ") : "None"}</strong>
              </section>
            </div>
          </section>
        )}

        <table className="document-table document-charges">
          <thead>
            <tr>
              <th>Description</th>
              <th>Qty/Hrs</th>
              <th>{isEstimate ? "Est. rate" : "Rate"}</th>
              <th>Amount</th>
            </tr>
          </thead>
          <tbody>
            {documentSections.flatMap((section) => {
              const line = section.line;
              const total = section.groups.reduce((sum, group) => sum + groupTotal(group), 0);
              const cause = line ? lineCause(line) : "";
              const correction = line && !isEstimate ? line.correction?.trim() ?? "" : "";
              const showHeader = Boolean(line) || documentLines.length > 0;
              return [
                showHeader ? (
                  <tr className="document-line-row" key={`${section.key}-line`}>
                    <td colSpan={3}>
                      <div className="document-line-head">
                        <span className="document-line-letter">{line ? section.letter : "+"}</span>
                        <strong>{line ? lineHeading(line, section.groups) : "Additional work"}</strong>
                        {line && lineOwnText(line, section.groups) && <em>{LINE_KIND_LABEL[line.kind]}</em>}
                        {line && !isInvoice && normalizePriority(line.priority) && (
                          <span className={`document-priority priority-${line.priority}`}>
                            {isEstimate ? CUSTOMER_PRIORITY_LABEL[line.priority as LinePriority] : PRIORITY_LABEL[line.priority as LinePriority]}
                          </span>
                        )}
                      </div>
                    </td>
                    <td>{section.groups.length ? money(total) : ""}</td>
                  </tr>
                ) : null,
                ...section.groups.flatMap((group) => renderJobRows(group, section.groups.length > 1, Boolean(line))),
                line && (cause || correction) ? (
                  <tr className="document-line-story" key={`${section.key}-story`}>
                    <td colSpan={4}>
                      {cause && <p><span>{line.kind === "inspection" ? "Findings" : "Cause"}:</span> {cause}</p>}
                      {correction && <p><span>Correction:</span> {correction}</p>}
                    </td>
                  </tr>
                ) : null,
              ];
            })}
            {groupedDocumentItems.some((group) => !group.title) && documentLines.length > 0 && (
              <tr className="document-line-row document-line-row-minor" key="fees-line">
                <td colSpan={4}><div className="document-line-head"><strong>Shop fees &amp; discounts</strong></div></td>
              </tr>
            )}
            {groupedDocumentItems.filter((group) => !group.title).flatMap((group) => renderJobRows(group, false, false))}
          </tbody>
        </table>

        {isInvoice && declinedGroups.length > 0 && (
          <section className="invoice-declined-work">
            <header>
              <div>
                <span>Customer declined</span>
                <h3>Not authorized / not charged</h3>
              </div>
              <strong>{declinedGroups.length} declined job{declinedGroups.length === 1 ? "" : "s"}</strong>
            </header>
            <p>The customer declined these recommendations. They are not included in the invoice total.</p>
            <div className="invoice-declined-list">
              {declinedGroups.map((group) => {
                const groupTotal = group.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0);
                const descriptions = group.items.map((item) => item.description).filter(Boolean).join(" · ");
                return (
                  <div className="invoice-declined-job" key={group.id}>
                    <div>
                      <strong>{group.title}</strong>
                      {descriptions && <small>{descriptions}</small>}
                    </div>
                    <span>Declined</span>
                    <b>{money(groupTotal)} not charged</b>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {photoError && <p className="message error" role="alert">{photoError}</p>}
        {documentPhotos.length > 0 && (
          <section className="document-photos">
            <h3>Service photos</h3>
            <div className="document-photo-grid">
              {documentPhotos.map((photo) => {
                const service = items.find((item) => item.service_group_id === photo.service_group_id);
                const declined = hasCustomerResponse && decisions[photo.service_group_id] === "declined" && !laterApproved.has(photo.service_group_id);
                return <figure className="document-photo" key={photo.id}>
                  <img src={photo.signed_url} alt={photo.caption || service?.service_group_title || "Service photo"} loading="eager" />
                  <figcaption>
                    <strong>{service?.service_group_title || "Service photo"}{declined ? " — Declined / not charged" : ""}</strong>
                    {photo.caption && <span>{photo.caption}</span>}
                  </figcaption>
                </figure>;
              })}
            </div>
          </section>
        )}

        <div className="document-bottom">
          <div className="document-notes">
            {ro.notes && (
              <>
                <h3>{isInvoice ? "Service notes" : "Notes"}</h3>
                <p>{ro.notes}</p>
              </>
            )}
          </div>
          <div className="document-totals">
            <div><span>Subtotal</span><strong>{money(subtotal)}</strong></div>
            <div><span>Tax ({Number(ro.tax_rate).toFixed(3)}%)</span><strong>{money(tax)}</strong></div>
            <div className="grand-total"><span>{finalTotalLabel}</span><strong>{money(total)}</strong></div>
            {isInvoice && receivedPayments.map((payment, index) => (
              <div className="payment-received-row" key={index}>
                <span>
                  Paid{payment.created_at ? ` ${new Date(payment.created_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : ""} · {paymentMethodLabel(payment)}
                </span>
                <strong>−{money(Number(payment.amount))}</strong>
              </div>
            ))}
            {isInvoice && (
              <div className={`amount-due-row ${amountDue > 0 ? "unpaid" : "paid"}`}>
                <span>{amountDue > 0 ? (receivedPayments.length ? "Balance due" : "Amount due") : "Balance"}</span>
                <strong>{money(amountDue)}</strong>
              </div>
            )}
          </div>
        </div>

        {isEstimate && (
          <section className="document-terms estimate-terms">
            <strong>Estimate terms</strong>
            <p>This estimate is based on currently known conditions and listed work. Additional repairs require customer approval and may change the final invoice total.</p>
          </section>
        )}

        {isWorkOrder && (
          <section className="document-terms repair-order-terms">
            <strong>Work authorization</strong>
            <p>Customer authorizes {shopName(settings)} to perform the work listed above and acknowledges that additional work requires further approval.</p>
          </section>
        )}

        {isInvoice && (
          <>
            {authorization?.signature_data && (
              <section className="invoice-authorization-signature">
                <div>
                  <span>Original estimate authorization signature</span>
                  <strong>{authorization.customer_name || customer?.name || "Customer"}</strong>
                  {authorization.responded_at && <small>Signed {new Date(authorization.responded_at).toLocaleString()}</small>}
                  <small>Authorized amount: {money(Number(authorization.approved_total || 0))}</small>
                </div>
                <img src={authorization.signature_data} alt={`Approval signature for ${authorization.customer_name || customer?.name || "customer"}`} />
              </section>
            )}
            <footer className="document-footer">
              <strong>{ro.paid ? "PAID IN FULL" : "PAYMENT DUE UPON COMPLETION"}</strong>
              <p>{fillShopName(settings.invoice_footer, settings)}</p>
            </footer>
          </>
        )}
      </article>
    </section>
  );
}
