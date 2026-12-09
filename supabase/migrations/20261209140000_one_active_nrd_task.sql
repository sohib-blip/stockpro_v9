-- Quality report 2026-12-07: two manual NRD starts sent at the same moment
-- (double click, two tabs) both passed the "already active?" check of
-- /api/nrd/start, so one person could have two running tasks; Stop then only
-- stopped the newest one and the other kept counting until 17:00.
--
-- The database now accepts at most one running task (ended_at is null) per
-- person, manual or scheduled. Existing duplicates are not resolved here: the
-- migration stops before changing anything so they can be stopped first.
-- Rollback: drop index public.nrd_time_logs_one_active_per_user.

begin;

do $$
begin
  if exists (
    select 1
    from public.nrd_time_logs
    where ended_at is null
    group by user_email
    having count(*) > 1
  ) then
    raise exception 'Several running NRD tasks for one person: stop the extra ones before this migration';
  end if;
end $$;

create unique index if not exists nrd_time_logs_one_active_per_user
  on public.nrd_time_logs (user_email)
  where ended_at is null;

commit;
