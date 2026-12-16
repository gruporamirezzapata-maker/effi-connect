-- Etapa 3: en Effi toda orden de venta llega como "Contado a 1 día"; el pago anticipado se ve en la pasarela que trae
-- la observación de Shopify (Bold, Addi, Sistecrédito) y luego en la remisión de contado. Últimos 30 días (16 dic):
-- 342 órdenes con esas etiquetas, 324 con remisión de contado. Sin esto la tasa de cancelación de pagados salía vacía.

alter table public.effi_ordenes drop column pagada;
alter table public.effi_ordenes add column pagada boolean generated always as (
  formas_pago @> '[{"t_forma_pago": "1"}]'::jsonb or etiquetas && array['bold', 'addi', 'sistecredito']::text[]) stored;

insert into supabase_migrations.schema_migrations (version, name) values ('20261216120000', 'orden_pagada') on conflict do nothing;
