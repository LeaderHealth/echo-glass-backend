-- A quote line can show a discount: its regular price (list_price), printed struck through beside
-- the price it's sold at (unit_price) on the quote's page, its paper and the Client Hub. The line's
-- amount and the quote's totals stay quantity × unit_price as before: the regular price is only shown.
alter table public.quote_line_items add column list_price numeric(12, 2) check (list_price is null or list_price >= 0);
