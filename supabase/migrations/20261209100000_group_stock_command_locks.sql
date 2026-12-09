-- D3 (quality report 2026-12-07): big inbound/outbound confirmations took one
-- advisory lock per IMEI. Measured on Staging: ~8,000 locks is the limit of the
-- shared lock table (9,000 -> "out of shared memory", while the app accepts
-- 50,000 IMEIs), and the real slowness came from check_stock_before_out, a
-- row trigger that recounted the model's IN items for every OUT movement
-- (4,000 IMEIs: 4.8 s of the outbound, locks 23 ms).
--
-- 1. confirm_inbound_batch: one lock per confirmation instead of one per IMEI.
-- 2. confirm_outbound_batch: no advisory locks; the existing sorted
--    SELECT ... FOR UPDATE on the item rows already serialises outbounds.
-- 3. check_stock_before_out: same rule, checked once per INSERT statement
--    (per device) instead of once per row.
-- Everything else in the two functions is unchanged (same as 20261103100000
-- and 20261027100000). Rollback: re-run those two definitions and recreate the
-- old row trigger (BEFORE INSERT ... FOR EACH ROW, COUNT of IN items).

begin;

CREATE OR REPLACE FUNCTION public.confirm_inbound_batch(p_operation_id uuid, p_actor_id uuid, p_actor text, p_vendor text, p_source text, p_shipment_ref text, p_labels jsonb, p_skip_included_accessories uuid[] DEFAULT '{}'::uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
declare
  v_receipt_inserted integer;
  v_existing_command text;
  v_existing_actor uuid;
  v_existing_result jsonb;
  v_missing_bins text;
  v_raw_imei_count integer;
  v_all_imeis integer;
  v_existing_imeis integer;
  v_new_imeis integer;
  v_batch_id uuid;
  v_batch_created_at timestamp;
  v_desired_boxes integer;
  v_created_boxes integer;
  v_reused_boxes integer;
  v_inserted_imeis integer;
  v_result jsonb;
  v_now timestamptz := clock_timestamp();
  v_included record;
  v_accessory_stock integer;
  v_included_accessories jsonb := '[]'::jsonb;
begin
  if p_operation_id is null or p_actor_id is null or nullif(btrim(p_actor), '') is null then
    raise exception 'INBOUND_IDENTITY_REQUIRED' using errcode = '22023';
  end if;

  if p_source is null or p_source not in ('excel', 'manual') then
    raise exception 'INBOUND_SOURCE_INVALID' using errcode = '22023';
  end if;

  if jsonb_typeof(p_labels) is distinct from 'array' then
    raise exception 'INBOUND_LABEL_LIMIT' using errcode = '22023';
  end if;

  if jsonb_array_length(p_labels) not between 1 and 1000 then
    raise exception 'INBOUND_LABEL_LIMIT' using errcode = '22023';
  end if;

  if char_length(coalesce(p_vendor, '')) > 200
    or char_length(coalesce(p_shipment_ref, '')) > 500 then
    raise exception 'INBOUND_METADATA_INVALID' using errcode = '22023';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_labels) as entry(label)
    where jsonb_typeof(entry.label) is distinct from 'object'
      or coalesce(entry.label->>'device_id', '') !~
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
      or nullif(btrim(entry.label->>'box_no'), '') is null
      or char_length(btrim(entry.label->>'box_no')) > 200
      or char_length(coalesce(entry.label->>'floor', '')) > 50
      or jsonb_typeof(entry.label->'imeis') is distinct from 'array'
      or case
        when jsonb_typeof(entry.label->'imeis') = 'array'
        then jsonb_array_length(entry.label->'imeis') = 0
        else true
      end
  ) then
    raise exception 'INBOUND_LABEL_INVALID' using errcode = '22023';
  end if;

  select sum(jsonb_array_length(entry.label->'imeis'))
  into v_raw_imei_count
  from jsonb_array_elements(p_labels) as entry(label);

  if coalesce(v_raw_imei_count, 0) not between 1 and 50000 then
    raise exception 'INBOUND_IMEI_LIMIT' using errcode = '22023';
  end if;

  -- 15-digit IMEIs, except the MatrixIQ bin: 12-digit serial numbers.
  if exists (
    select 1
    from jsonb_array_elements(p_labels) as entry(label)
    cross join lateral jsonb_array_elements(entry.label->'imeis') as raw_imei(value)
    left join public.bins bin
      on bin.id::text = lower(entry.label->>'device_id')
    where jsonb_typeof(raw_imei.value) is distinct from 'string'
      or (raw_imei.value #>> '{}') !~ public.stockpro_device_id_pattern(bin.name)
  ) then
    raise exception 'INBOUND_IMEI_INVALID' using errcode = '22023';
  end if;

  with requested_bins as (
    select distinct (entry.label->>'device_id')::uuid as bin_id
    from jsonb_array_elements(p_labels) as entry(label)
  )
  select string_agg(requested.bin_id::text, ', ' order by requested.bin_id::text)
  into v_missing_bins
  from requested_bins requested
  left join public.bins b on b.id = requested.bin_id
  where b.id is null;

  if v_missing_bins is not null then
    raise exception 'INBOUND_BINS_NOT_FOUND:%', v_missing_bins
      using errcode = 'P0002';
  end if;

  insert into public.inventory_command_receipts (
    operation_id,
    command_type,
    actor_id
  )
  values (
    p_operation_id,
    'inbound',
    p_actor_id
  )
  on conflict (operation_id) do nothing;

  get diagnostics v_receipt_inserted = row_count;

  if v_receipt_inserted = 0 then
    select r.command_type, r.actor_id, r.result
    into v_existing_command, v_existing_actor, v_existing_result
    from public.inventory_command_receipts r
    where r.operation_id = p_operation_id;

    if v_existing_command is distinct from 'inbound'
      or v_existing_actor is distinct from p_actor_id then
      raise exception 'OPERATION_ID_CONFLICT' using errcode = '23505';
    end if;

    if v_existing_result is null then
      raise exception 'OPERATION_RESULT_UNAVAILABLE' using errcode = '40001';
    end if;

    return v_existing_result;
  end if;

  -- One lock per confirmation, not one per IMEI (a few thousand IMEI locks
  -- filled the shared lock table): inbounds run one after the other, so two
  -- of them can never both create the same new IMEI.
  perform pg_advisory_xact_lock(hashtextextended('stockpro-inbound-confirm', 824651));

  with requested_imeis as (
    select distinct raw_imei.value #>> '{}' as imei
    from jsonb_array_elements(p_labels) as entry(label)
    cross join lateral jsonb_array_elements(entry.label->'imeis') as raw_imei(value)
  )
  select count(*),
         count(i.imei)
  into v_all_imeis, v_existing_imeis
  from requested_imeis requested
  left join public.items i on i.imei = requested.imei;

  v_new_imeis := v_all_imeis - v_existing_imeis;

  if v_new_imeis = 0 then
    v_result := jsonb_build_object(
      'ok', false,
      'code', 'ALL_IMEIS_ALREADY_IN_STOCK',
      'error',
        format(
          'Import blocked: all %s %s from this spreadsheet %s already in stock. Nothing was imported and no history was created.',
          v_all_imeis,
          case when v_all_imeis = 1 then 'IMEI' else 'IMEIs' end,
          case when v_all_imeis = 1 then 'is' else 'are' end
        ),
      'totals', jsonb_build_object(
        'inserted_imeis', 0,
        'skipped_existing_imeis', v_existing_imeis,
        'created_boxes', 0,
        'reused_boxes', 0
      )
    );

    update public.inventory_command_receipts
    set result = v_result
    where operation_id = p_operation_id;

    return v_result;
  end if;

  insert into public.inbound_batches (
    actor,
    vendor,
    source,
    shipment_ref
  )
  values (
    btrim(p_actor),
    coalesce(nullif(btrim(p_vendor), ''), 'unknown'),
    p_source,
    nullif(btrim(coalesce(p_shipment_ref, '')), '')
  )
  returning batch_id, created_at
  into v_batch_id, v_batch_created_at;

  with raw_labels as (
    select entry.ordinality as label_order,
           entry.label
    from jsonb_array_elements(p_labels)
      with ordinality as entry(label, ordinality)
  ),
  parsed_labels as (
    select raw.label_order,
           (raw.label->>'device_id')::uuid as bin_id,
           btrim(raw.label->>'box_no') as box_code,
           nullif(btrim(coalesce(raw.label->>'floor', '')), '') as floor,
           raw.label->'imeis' as imeis
    from raw_labels raw
  ),
  parsed_items as (
    select label.label_order,
           raw_imei.ordinality as imei_order,
           label.bin_id,
           label.box_code,
           label.floor,
           raw_imei.value as imei
    from parsed_labels label
    cross join lateral jsonb_array_elements_text(label.imeis)
      with ordinality as raw_imei(value, ordinality)
  ),
  ranked_items as (
    select parsed.*,
           row_number() over (
             partition by parsed.imei
             order by parsed.label_order, parsed.imei_order
           ) as imei_rank
    from parsed_items parsed
  ),
  new_items as (
    select ranked.*
    from ranked_items ranked
    left join public.items existing on existing.imei = ranked.imei
    where ranked.imei_rank = 1
      and existing.imei is null
  ),
  desired_boxes as (
    select distinct on (item.bin_id, item.box_code)
           item.bin_id,
           item.box_code,
           item.floor
    from new_items item
    order by item.bin_id, item.box_code, item.label_order desc
  ),
  inserted_boxes as (
    insert into public.boxes (bin_id, box_code, floor)
    select desired.bin_id, desired.box_code, desired.floor
    from desired_boxes desired
    on conflict (bin_id, box_code) do nothing
    returning id
  )
  select (select count(*) from desired_boxes),
         (select count(*) from inserted_boxes)
  into v_desired_boxes, v_created_boxes;

  v_reused_boxes := v_desired_boxes - v_created_boxes;

  with raw_labels as (
    select entry.ordinality as label_order,
           entry.label
    from jsonb_array_elements(p_labels)
      with ordinality as entry(label, ordinality)
  ),
  parsed_labels as (
    select raw.label_order,
           (raw.label->>'device_id')::uuid as bin_id,
           btrim(raw.label->>'box_no') as box_code,
           nullif(btrim(coalesce(raw.label->>'floor', '')), '') as floor,
           raw.label->'imeis' as imeis
    from raw_labels raw
  ),
  parsed_items as (
    select label.label_order,
           raw_imei.ordinality as imei_order,
           label.bin_id,
           label.box_code,
           label.floor,
           raw_imei.value as imei
    from parsed_labels label
    cross join lateral jsonb_array_elements_text(label.imeis)
      with ordinality as raw_imei(value, ordinality)
  ),
  ranked_items as (
    select parsed.*,
           row_number() over (
             partition by parsed.imei
             order by parsed.label_order, parsed.imei_order
           ) as imei_rank
    from parsed_items parsed
  ),
  new_items as (
    select ranked.*
    from ranked_items ranked
    left join public.items existing on existing.imei = ranked.imei
    where ranked.imei_rank = 1
      and existing.imei is null
  ),
  desired_boxes as (
    select distinct on (item.bin_id, item.box_code)
           item.bin_id,
           item.box_code,
           item.floor
    from new_items item
    order by item.bin_id, item.box_code, item.label_order desc
  )
  update public.boxes box
  set floor = desired.floor
  from desired_boxes desired
  where box.bin_id = desired.bin_id
    and box.box_code = desired.box_code
    and desired.floor is not null
    and box.floor is distinct from desired.floor;

  with raw_labels as (
    select entry.ordinality as label_order,
           entry.label
    from jsonb_array_elements(p_labels)
      with ordinality as entry(label, ordinality)
  ),
  parsed_labels as (
    select raw.label_order,
           (raw.label->>'device_id')::uuid as bin_id,
           btrim(raw.label->>'box_no') as box_code,
           raw.label->'imeis' as imeis
    from raw_labels raw
  ),
  parsed_items as (
    select label.label_order,
           raw_imei.ordinality as imei_order,
           label.bin_id,
           label.box_code,
           raw_imei.value as imei
    from parsed_labels label
    cross join lateral jsonb_array_elements_text(label.imeis)
      with ordinality as raw_imei(value, ordinality)
  ),
  ranked_items as (
    select parsed.*,
           row_number() over (
             partition by parsed.imei
             order by parsed.label_order, parsed.imei_order
           ) as imei_rank
    from parsed_items parsed
  ),
  new_items as (
    select ranked.*
    from ranked_items ranked
    left join public.items existing on existing.imei = ranked.imei
    where ranked.imei_rank = 1
      and existing.imei is null
  ),
  inserted_items as (
    insert into public.items (
      imei,
      box_id,
      device_id,
      status,
      imported_at,
      imported_by,
      import_id
    )
    select item.imei,
           box.id,
           item.bin_id,
           'IN',
           v_now,
           p_actor_id,
           v_batch_id
    from new_items item
    join public.boxes box
      on box.bin_id = item.bin_id
     and box.box_code = item.box_code
    returning item_id, imei, box_id, device_id
  ),
  inserted_movements as (
    insert into public.movements (
      type,
      operation_id,
      batch_id,
      item_id,
      box_id,
      device_id,
      imei,
      qty,
      actor,
      actor_id,
      created_by,
      created_at,
      source,
      shipment_ref,
      notes
    )
    select 'IN',
           p_operation_id,
           v_batch_id,
           item.item_id,
           item.box_id,
           item.device_id,
           item.imei,
           1,
           btrim(p_actor),
           p_actor_id,
           p_actor_id,
           v_now,
           p_source,
           nullif(btrim(coalesce(p_shipment_ref, '')), ''),
           case
             when nullif(btrim(coalesce(p_vendor, '')), '') is not null
             then 'vendor=' || btrim(p_vendor)
             else null
           end
    from inserted_items item
    returning movement_id
  )
  select count(*)
  into v_inserted_imeis
  from inserted_movements;

  if v_inserted_imeis <> v_new_imeis then
    raise exception 'INBOUND_INSERT_COUNT_MISMATCH' using errcode = '40001';
  end if;

  -- Accessories delivered in the boxes of the devices just received
  -- (Inventory Setup > Included at inbound), unless unticked at preview.
  -- Only newly received devices count; IMEIs already in stock add nothing.
  for v_included in
    select rule.id as rule_id,
           rule.accessory_bin_id,
           accessory.name as accessory_name,
           device.name as device_name,
           count(item.item_id)::integer as devices,
           (count(item.item_id) * rule.quantity)::integer as qty
    from public.items item
    join public.device_inbound_accessories rule on rule.device_id = item.device_id
    join public.accessory_bins accessory
      on accessory.id = rule.accessory_bin_id
     and accessory.active
    join public.bins device on device.id = item.device_id
    where item.import_id = v_batch_id
      and not (rule.id = any(coalesce(p_skip_included_accessories, '{}'::uuid[])))
    group by rule.id, rule.accessory_bin_id, accessory.name, device.name, rule.quantity
    order by rule.accessory_bin_id, rule.id
  loop
    update public.accessory_bins
    set current_stock = coalesce(current_stock, 0) + v_included.qty
    where id = v_included.accessory_bin_id
    returning current_stock into v_accessory_stock;

    insert into public.accessory_movements (
      accessory_bin_id,
      qty,
      movement_type,
      shipment_ref,
      note,
      actor,
      actor_id,
      source,
      operation_id
    )
    values (
      v_included.accessory_bin_id,
      v_included.qty,
      'IN',
      nullif(btrim(coalesce(p_shipment_ref, '')), ''),
      format('Included with %s × %s', v_included.devices, v_included.device_name),
      btrim(p_actor),
      p_actor_id,
      'inbound',
      p_operation_id
    );

    v_included_accessories := v_included_accessories || jsonb_build_array(
      jsonb_build_object(
        'rule_id', v_included.rule_id,
        'accessory_bin_id', v_included.accessory_bin_id,
        'accessory', v_included.accessory_name,
        'device', v_included.device_name,
        'devices', v_included.devices,
        'qty', v_included.qty,
        'after_stock', v_accessory_stock
      )
    );
  end loop;

  v_result := jsonb_build_object(
    'ok', true,
    'operation_id', p_operation_id,
    'batch_id', v_batch_id,
    'created_at', v_batch_created_at,
    'totals', jsonb_build_object(
      'inserted_imeis', v_inserted_imeis,
      'skipped_existing_imeis', v_existing_imeis,
      'created_boxes', v_created_boxes,
      'reused_boxes', v_reused_boxes
    ),
    'included_accessories', v_included_accessories
  );

  update public.inventory_command_receipts
  set result = v_result
  where operation_id = p_operation_id;

  return v_result;
end;
$function$;

CREATE OR REPLACE FUNCTION public.confirm_outbound_batch(p_imeis text[], p_actor text, p_actor_id uuid, p_shipment_ref text, p_source text, p_operation_id uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
declare
  v_receipt_inserted integer;
  v_existing_command text;
  v_existing_actor uuid;
  v_existing_result jsonb;
  v_requested_count integer;
  v_found_count integer;
  v_inserted integer;
  v_updated integer;
  v_result jsonb;
  v_now timestamptz := clock_timestamp();
begin
  if p_operation_id is null
    or p_actor_id is null
    or nullif(btrim(p_actor), '') is null then
    raise exception 'OUTBOUND_IDENTITY_REQUIRED' using errcode = '22023';
  end if;

  if coalesce(cardinality(p_imeis), 0) not between 1 and 50000
    or p_source not in ('manual', 'excel')
    or char_length(coalesce(p_shipment_ref, '')) > 500
    or exists (
      select 1
      from unnest(p_imeis) as requested(imei)
      where requested.imei !~ '^([0-9]{15}|[0-9]{12})$'
    ) then
    raise exception 'OUTBOUND_REQUEST_INVALID' using errcode = '22023';
  end if;

  insert into public.inventory_command_receipts (
    operation_id,
    command_type,
    actor_id
  )
  values (
    p_operation_id,
    'outbound',
    p_actor_id
  )
  on conflict (operation_id) do nothing;

  get diagnostics v_receipt_inserted = row_count;

  if v_receipt_inserted = 0 then
    select receipt.command_type, receipt.actor_id, receipt.result
    into v_existing_command, v_existing_actor, v_existing_result
    from public.inventory_command_receipts receipt
    where receipt.operation_id = p_operation_id;

    if v_existing_command is distinct from 'outbound'
      or v_existing_actor is distinct from p_actor_id then
      raise exception 'OPERATION_ID_CONFLICT' using errcode = '23505';
    end if;

    if v_existing_result is null then
      raise exception 'OPERATION_RESULT_UNAVAILABLE' using errcode = '40001';
    end if;

    return v_existing_result::json;
  end if;

  select count(distinct requested.imei)
  into v_requested_count
  from unnest(p_imeis) as requested(imei);

  -- Lock every requested item row at once, in item_id order: concurrent
  -- outbounds of the same IMEIs wait here, then fail the status check below.
  -- (No per-IMEI advisory locks any more: the row locks already cover them.)
  perform item.item_id
  from public.items item
  where item.imei = any(p_imeis)
  order by item.item_id
  for update of item;

  select count(*)
  into v_found_count
  from public.items item
  where item.imei = any(p_imeis);

  if v_found_count <> v_requested_count then
    raise exception 'OUTBOUND_IMEIS_NOT_FOUND' using errcode = 'P0002';
  end if;

  if exists (
    select 1
    from public.items item
    where item.imei = any(p_imeis)
      and item.status <> 'IN'
  ) then
    raise exception 'OUTBOUND_IMEI_NOT_IN_STOCK' using errcode = '23514';
  end if;

  -- 12-digit serial numbers leave only from the MatrixIQ bin.
  if exists (
    select 1
    from public.items item
    left join public.bins bin on bin.id = item.device_id
    where item.imei = any(p_imeis)
      and char_length(item.imei) = 12
      and item.imei !~ public.stockpro_device_id_pattern(bin.name)
  ) then
    raise exception 'OUTBOUND_REQUEST_INVALID' using errcode = '22023';
  end if;

  insert into public.movements (
    type,
    imei,
    item_id,
    device_id,
    box_id,
    operation_id,
    actor,
    actor_id,
    source,
    shipment_ref,
    created_by,
    created_at,
    qty
  )
  select
    'OUT',
    item.imei,
    item.item_id,
    item.device_id,
    item.box_id,
    p_operation_id,
    btrim(p_actor),
    p_actor_id,
    p_source,
    nullif(btrim(coalesce(p_shipment_ref, '')), ''),
    p_actor_id,
    v_now,
    1
  from public.items item
  where item.imei = any(p_imeis)
  order by item.item_id;

  get diagnostics v_inserted = row_count;

  if v_inserted <> v_requested_count then
    raise exception 'OUTBOUND_MOVEMENT_COUNT_MISMATCH' using errcode = '40001';
  end if;

  update public.items item
  set status = 'OUT',
      shipped_at = v_now,
      shipment_ref = nullif(btrim(coalesce(p_shipment_ref, '')), '')
  where item.imei = any(p_imeis)
    and item.status = 'IN';

  get diagnostics v_updated = row_count;

  if v_updated <> v_requested_count then
    raise exception 'OUTBOUND_ITEM_STATE_CHANGED' using errcode = '40001';
  end if;

  v_result := jsonb_build_object(
    'ok', true,
    'operation_id', p_operation_id,
    'count', v_updated
  );

  update public.inventory_command_receipts
  set result = v_result
  where operation_id = p_operation_id;

  return v_result::json;
end;
$function$;

-- The trigger predates the migrations: stop if it is not the expected one.
do $$
begin
  if not exists (
    select 1
    from pg_trigger t
    join pg_proc p on p.oid = t.tgfoid
    where t.tgrelid = 'public.movements'::regclass
      and t.tgname = 'check_stock_before_out'
      and not t.tgisinternal
      and p.proname = 'check_stock_before_out'
      and p.prosrc ilike '%IF NEW.type = ''OUT''%'
      and p.prosrc ilike '%No stock available for device %'
  ) then
    raise exception 'D3: movements.check_stock_before_out is not the expected row trigger; nothing changed';
  end if;
end $$;

drop trigger check_stock_before_out on public.movements;
drop function public.check_stock_before_out();

-- An OUT movement still needs at least one IN item of its device, as before,
-- but the check runs once per INSERT statement and per device instead of
-- recounting the device's whole stock for every row.
create function public.check_stock_before_out()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_device uuid;
begin
  select moved.device_id
  into v_device
  from new_movements moved
  where moved.type = 'OUT'
    and not exists (
      select 1
      from public.items item
      where item.device_id = moved.device_id
        and item.status = 'IN'
    )
  limit 1;

  if found then
    raise exception 'No stock available for device %', v_device;
  end if;

  return null;
end;
$$;

revoke all on function public.check_stock_before_out()
  from public, anon, authenticated, service_role;
grant execute on function public.check_stock_before_out()
  to service_role;

create trigger check_stock_before_out
after insert on public.movements
referencing new table as new_movements
for each statement
execute function public.check_stock_before_out();

commit;

notify pgrst, 'reload schema';
