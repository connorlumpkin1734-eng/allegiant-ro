-- "Ready for advisor" now counts jobs the customer approved online.
-- Before: only line_items.job_status = 'authorized' counted as approved, so an RO whose jobs were
-- approved on the customer's online estimate (estimate_authorizations.line_decisions) never moved
-- to Ready for advisor when the last job was marked Done.
-- A job is workable the same way the app decides it (isJobWorkable): not pending_review/declined, and
-- authorized on the job, approved on the latest estimate response, or approved by an invoice override.

create or replace function public.recompute_work_complete(p_ro uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  ro record;
  decisions jsonb;
  approved int;
  open_jobs int;
begin
  select id, status, paid, work_complete_at, coalesce(invoice_overrides, '{}'::jsonb) as overrides
    into ro from public.repair_orders where id = p_ro;
  if not found or ro.status <> 'open' or coalesce(ro.paid, false) then return; end if;

  select coalesce(a.line_decisions::jsonb, '{}'::jsonb) into decisions
  from public.estimate_authorizations a
  where a.repair_order_id = p_ro
  order by a.sent_at desc nulls last
  limit 1;
  decisions := coalesce(decisions, '{}'::jsonb);

  with jobs as (
    select service_group_id,
           bool_or(job_status in ('pending_review', 'declined')) as blocked,
           bool_or(job_status = 'authorized') as authorized,
           bool_and(coalesce(job_progress, 'not_started') = 'done') as done
    from public.line_items
    where repair_order_id = p_ro and service_group_id is not null
    group by service_group_id
  ), workable as (
    select * from jobs
    where not blocked
      and (authorized
           or decisions ->> service_group_id::text = 'approved'
           or coalesce((ro.overrides -> service_group_id::text) is not null and ro.overrides ->> service_group_id::text not in ('false', 'null'), false))
  )
  select count(*), count(*) filter (where not done) into approved, open_jobs from workable;

  if approved > 0 and open_jobs = 0 and ro.work_complete_at is null then
    update public.repair_orders set work_complete_at = now(), work_complete_by = auth.uid() where id = p_ro;
  elsif open_jobs > 0 and ro.work_complete_at is not null then
    update public.repair_orders set work_complete_at = null, work_complete_by = null where id = p_ro;
  end if;
end $$;

create or replace function public.sync_work_complete_from_jobs() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.recompute_work_complete(coalesce(new.repair_order_id, old.repair_order_id));
  return null;
end $$;

-- Re-check when the customer's online response comes in too.
create or replace function public.sync_work_complete_from_authorization() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform public.recompute_work_complete(coalesce(new.repair_order_id, old.repair_order_id));
  return null;
end $$;

drop trigger if exists estimate_authorizations_sync_work_complete on public.estimate_authorizations;
create trigger estimate_authorizations_sync_work_complete
  after insert or update of line_decisions, status on public.estimate_authorizations
  for each row execute function public.sync_work_complete_from_authorization();

revoke all on function public.recompute_work_complete(uuid) from public, anon, authenticated;
revoke all on function public.sync_work_complete_from_jobs() from public, anon, authenticated;
revoke all on function public.sync_work_complete_from_authorization() from public, anon, authenticated;
