-- Device bins: read for StockPro users only, no writes from the browser.
--
-- capability: bins.manage -> can_bins, enforced by the /api/bins/* routes.
-- 20260723090100_harden_inventory_authorization.sql let any signed-in account
-- with can_bins insert, update or delete public.bins directly. Inventory Setup
-- now creates and deletes device bins through /api/bins/create and
-- /api/bins/delete (which refuse a bin that still has IMEIs or history), and
-- every other bin write already went through an API route. Only the server
-- (service_role, which bypasses RLS) may change public.bins.
--
-- Apply AFTER the code that uses /api/bins/create and /api/bins/delete is
-- deployed: an older Inventory Setup page would fail to add or delete bins.
--
-- Idempotent: on a database that is already restricted nothing changes.

begin;

drop policy if exists bins_authenticated_all on public.bins;
drop policy if exists bins_permission_write on public.bins;

drop policy if exists bins_authenticated_read on public.bins;
create policy bins_authenticated_read
on public.bins
for select
to authenticated
using (private.has_app_role((select auth.uid())));

alter table public.bins enable row level security;

revoke all privileges on table public.bins from public, anon;
revoke insert, update, delete, truncate, references, trigger
  on table public.bins from authenticated;
grant select on table public.bins to authenticated;

commit;
