-- A measured line keeps which of its fields its formula fills: the quantity, or the price. Measuring
-- again read that from the line's price-list item, so a line whose item had since been deleted had
-- a formula that sets its price written into its quantity. Now the line carries it from the day it
-- was made, and measuring again reads the line once the item is gone
-- (apps/api/src/services/measurements.ts applyMeasurement).
-- supabase/tests/roofing_follow_ups_test.sql covers it.
alter table public.quote_line_items add column formula_target text not null default 'quantity'
  check (formula_target in ('quantity', 'unit_price'));
comment on column public.quote_line_items.formula_target is 'Which field the line''s formula fills, as its price-list item said when the line was made (or last had its item or formula changed).';

-- The lines already there, from the items they still have. Nothing else about them changes, so
-- their triggers stay out of it (a signed quote's lines are locked).
alter table public.quote_line_items disable trigger user;
update public.quote_line_items l
set formula_target = s.formula_target
from public.services s
where s.id = l.service_id and l.formula is not null and s.formula_target = 'unit_price';
alter table public.quote_line_items enable trigger user;

-- A line made from a price-list item takes the item's, whoever makes it and however. A line with no
-- item (a copy of one whose item is gone) keeps what it was given.
create function private.line_formula_target() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.formula is not null and new.service_id is not null then
    new.formula_target := coalesce((select s.formula_target from public.services s where s.company_id = new.company_id and s.id = new.service_id), new.formula_target);
  end if;
  return new;
end $$;
create trigger formula_target before insert or update of service_id, formula on public.quote_line_items
  for each row execute function private.line_formula_target();

-- A copy of a quote takes each line's with it, so a copied line whose item is gone still knows.
-- duplicate_quote as it stood (20261123100100_prices_and_settings_for_the_office.sql), with that one column.
create or replace function public.duplicate_quote(p_quote uuid, p_template_name text default null, p_client uuid default null,
  p_property uuid default null, p_title text default null, p_custom_fields jsonb default null)
returns uuid language plpgsql security invoker set search_path = '' as $$
declare
  q public.quotes;
  o public.quote_options;
  v_template boolean;
  v_new uuid;
  v_id uuid;
  v_map jsonb := '{}';
begin
  select * into q from public.quotes where id = p_quote;
  if not found then
    raise exception 'Quote not found' using errcode = 'P0002';
  end if;
  if p_template_name is not null and p_client is not null then
    raise exception 'A quote template has no client.' using errcode = '22023';
  end if;
  if p_template_name is not null and btrim(p_template_name) = '' then
    raise exception 'Give the template a name.' using errcode = '22023';
  end if;
  v_template := p_template_name is not null or (q.is_template and p_client is null);

  insert into public.quotes (company_id, client_id, property_id, is_template, title, message, discount_amount, tax_rate, deposit_amount, deposit_percent,
                             valid_until, roof_package_id, section_ids, recurrence_rule, active_months, starts_on, ends_on, custom_fields,
                             every_job_items_left_off, payment_schedule)
  select q.company_id,
         case when not v_template then coalesce(p_client, q.client_id) end,
         case when v_template then null when p_client is not null then p_property else q.property_id end,
         v_template,
         left(coalesce(nullif(btrim(p_template_name), ''), nullif(btrim(p_title), ''),
                       case when q.is_template and not v_template then q.title else q.title || ' (copy)' end), 200),
         q.message, q.discount_amount, q.tax_rate, q.deposit_amount, q.deposit_percent,
         case when v_template then null
              when q.is_template then (now() at time zone coalesce(c.timezone, 'UTC'))::date
                                      + coalesce((private.saved_settings(c.id) ->> 'quote_valid_days')::numeric::integer, 30)
              when q.valid_until > (now() at time zone coalesce(c.timezone, 'UTC'))::date then q.valid_until end,
         q.roof_package_id, q.section_ids, q.recurrence_rule, q.active_months, q.starts_on, q.ends_on,
         case when p_client is not null and p_custom_fields is not null then p_custom_fields
              when v_template or q.is_template then q.custom_fields else '{}' end,
         case when q.is_template then q.every_job_items_left_off else '{}' end,
         private.schedule_for_copy(q.payment_schedule)
    from public.companies c where c.id = q.company_id
  returning id into v_new;

  for o in select * from public.quote_options where quote_id = p_quote order by sort, id loop
    insert into public.quote_options (company_id, quote_id, package_id, name, tier, picture, picture_width, picture_height,
                                      style, highlights, warranty, section_ids, sort)
    values (o.company_id, v_new, o.package_id, o.name, o.tier, o.picture, o.picture_width, o.picture_height,
            o.style, o.highlights, o.warranty, o.section_ids, o.sort)
    returning id into v_id;
    v_map := v_map || jsonb_build_object(o.id::text, v_id);
  end loop;
  if q.option_id is not null then
    update public.quotes set option_id = (v_map ->> q.option_id::text)::uuid
     where id = v_new and option_id is distinct from (v_map ->> q.option_id::text)::uuid;
  end if;

  insert into public.quote_line_items (company_id, quote_id, option_id, service_id, name, description, quantity, unit, unit_price,
                                       unit_cost, taxable, optional, selected, option_group, formula, formula_target, sort, materials, material_cost)
  select l.company_id, v_new, (v_map ->> l.option_id::text)::uuid, l.service_id, l.name, l.description, l.quantity, l.unit, l.unit_price,
         l.unit_cost, l.taxable, l.optional, not l.optional, l.option_group, l.formula, l.formula_target, l.sort, l.materials, l.material_cost
    from public.quote_line_items l where l.quote_id = p_quote
   order by l.sort;
  return v_new;
end $$;

notify pgrst, 'reload schema';
