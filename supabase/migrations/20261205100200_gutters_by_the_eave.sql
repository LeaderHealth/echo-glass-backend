-- "Seamless gutters" and "Gutter guards" on a roofing price list priced from every line drawn on
-- the roof (length_ft): ridges, hips, valleys and rakes as well as eaves, about twice the gutter a
-- house takes once its edges are marked. A new price list takes those out (the roofing preset's
-- "Gutter length", packages/core/src/presets/roofing_exteriors.json); this does the same for one set
-- up before, where the formula is still exactly what the preset gave. One somebody changed is theirs
-- and stays. A roof with no edges marked comes out the same as it did.
-- Estimates not sent yet take it too, so "Update from the roof" works their gutters out right; ones
-- already out, signed or closed keep what they said.
alter table public.services disable trigger user;
update public.services
set formula = 'length_ft - rake_ft - ridge_ft - hip_ft - valley_ft'
where lower(btrim(name)) in ('seamless gutters', 'gutter guards')
  and replace(formula, ' ', '') = 'length_ft'
  and formula_target = 'quantity';
alter table public.services enable trigger user;

alter table public.quote_line_items disable trigger user;
update public.quote_line_items l
set formula = 'length_ft - rake_ft - ridge_ft - hip_ft - valley_ft'
from public.quotes q, public.services s
where q.id = l.quote_id and q.status = 'draft'
  and s.id = l.service_id and lower(btrim(s.name)) in ('seamless gutters', 'gutter guards')
  and replace(l.formula, ' ', '') = 'length_ft';
alter table public.quote_line_items enable trigger user;
