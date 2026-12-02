-- 036: how door delivery is charged, per order or per item.
--
-- The area's price (029) stays the rate. The admin chooses how it's applied:
--   per_order  the area's price once per order (what the shop has always done)
--   per_item   the area's price for every item in the cart — or, for a product
--              with its own delivery fee per item, that fee instead
-- Quote states (031) and store pickup fees are not affected.
--
-- Safe to run before or after the code: until it runs, the code charges per
-- order and ignores per-product fees.

-- A product's own door-delivery fee per item (null = use the area's price).
-- Only used when the shop charges per item.
alter table public.items
  add column if not exists delivery_fee_per_item numeric(12, 2);

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'items_delivery_fee_per_item_check'
  ) then
    alter table public.items
      add constraint items_delivery_fee_per_item_check
      check (delivery_fee_per_item is null or delivery_fee_per_item >= 0);
  end if;
end $$;

-- Customers read items column by column (023 hides the cost price), and
-- checkout reads this one as the customer to price per-item delivery.
grant select (delivery_fee_per_item) on public.items to anon, authenticated;

-- Public, like the 029 switches: checkout reads settings as the customer, and
-- only public rows are visible to them.
insert into public.settings (key, value, description, is_public)
values
  ('delivery_fee_mode', '"per_order"',
   'Door delivery: the area''s price once per order (per_order), or for every item (per_item) (036).', true)
on conflict (key) do update set is_public = true;
