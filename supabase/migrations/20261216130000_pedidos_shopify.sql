-- Etapa 4: pedidos de Shopify (Zenit y Noara) para cuadrarlos contra las órdenes de Effi.
--
-- Llegan por webhooks de Shopify (orders/create, orders/updated, orders/cancelled) a la Edge Function shopify-webhook,
-- que valida la firma HMAC con la clave de cada tienda (secretos de Supabase que pega Cristian) y llama a
-- shopify_upsert_pedido. Una relectura diaria por la API de Shopify recupera los webhooks perdidos (bloque aparte).
--
-- Sin datos personales: no se guarda nombre, correo, teléfono, dirección ni notas de la clienta. De la dirección de envío
-- solo ciudad y departamento. El cuerpo del webhook no se guarda.
-- Cruce con Effi: effi_ordenes.id_venta_ecommerce = id del pedido; name_venta_ecommerce = name (#1234).

create table public.shopify_pedidos (
  cuenta text not null references public.effi_accounts(slug),
  marca text not null check (marca in ('ZENIT', 'NOARA')),
  id bigint not null,
  name text,
  creado_en timestamptz,
  actualizado_en timestamptz,
  cancelado_en timestamptz,
  motivo_cancelacion text,
  estado_financiero text,
  estado_envio text,
  pasarelas text[] not null default '{}',
  fuente text,
  etiquetas text[] not null default '{}',
  moneda text,
  subtotal numeric,
  descuento numeric,
  envio numeric,
  total numeric,
  ciudad text,
  departamento text,
  prueba boolean not null default false,
  lineas jsonb not null default '[]',
  recibido_en timestamptz not null default now(),
  primary key (cuenta, marca, id)
);
create index shopify_pedidos_creado on public.shopify_pedidos (cuenta, creado_en);
alter table public.shopify_pedidos enable row level security;

-- Registro de entregas: deduplica por el id de webhook de Shopify. Sin el cuerpo.
create table public.shopify_webhook_eventos (
  webhook_id text primary key,
  cuenta text not null,
  marca text not null,
  topic text not null,
  pedido bigint,
  recibido_en timestamptz not null default now()
);
alter table public.shopify_webhook_eventos enable row level security;

create function public.shopify_upsert_pedido(p_cuenta text, p_marca text, p jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.shopify_pedidos as s (cuenta, marca, id, name, creado_en, actualizado_en, cancelado_en, motivo_cancelacion,
    estado_financiero, estado_envio, pasarelas, fuente, etiquetas, moneda, subtotal, descuento, envio, total, ciudad, departamento,
    prueba, lineas)
  values (p_cuenta, p_marca, (p ->> 'id')::bigint, p ->> 'name', (p ->> 'created_at')::timestamptz, (p ->> 'updated_at')::timestamptz,
    (p ->> 'cancelled_at')::timestamptz, p ->> 'cancel_reason', p ->> 'financial_status', p ->> 'fulfillment_status',
    coalesce(array(select jsonb_array_elements_text(coalesce(p -> 'payment_gateway_names', '[]'::jsonb))), '{}'),
    p ->> 'source_name',
    coalesce(array(select btrim(t) from unnest(string_to_array(coalesce(p ->> 'tags', ''), ',')) t where btrim(t) <> ''), '{}'),
    p ->> 'currency', (p ->> 'subtotal_price')::numeric, (p ->> 'total_discounts')::numeric,
    (p #>> '{total_shipping_price_set,shop_money,amount}')::numeric, (p ->> 'total_price')::numeric,
    p #>> '{shipping_address,city}', p #>> '{shipping_address,province}', coalesce((p ->> 'test')::boolean, false),
    coalesce((select jsonb_agg(jsonb_build_object(
        'variante', (l ->> 'variant_id')::bigint, 'producto', (l ->> 'product_id')::bigint, 'sku', nullif(l ->> 'sku', ''),
        'titulo', l ->> 'title', 'variante_titulo', l ->> 'variant_title', 'cantidad', (l ->> 'quantity')::numeric,
        'precio', (l ->> 'price')::numeric, 'descuento', (l ->> 'total_discount')::numeric))
      from jsonb_array_elements(coalesce(p -> 'line_items', '[]'::jsonb)) l), '[]'::jsonb))
  on conflict (cuenta, marca, id) do update set
    name = excluded.name, creado_en = excluded.creado_en, actualizado_en = excluded.actualizado_en,
    cancelado_en = excluded.cancelado_en, motivo_cancelacion = excluded.motivo_cancelacion,
    estado_financiero = excluded.estado_financiero, estado_envio = excluded.estado_envio, pasarelas = excluded.pasarelas,
    fuente = excluded.fuente, etiquetas = excluded.etiquetas, moneda = excluded.moneda, subtotal = excluded.subtotal,
    descuento = excluded.descuento, envio = excluded.envio, total = excluded.total, ciudad = excluded.ciudad,
    departamento = excluded.departamento, prueba = excluded.prueba, lineas = excluded.lineas, recibido_en = now()
  -- Un webhook viejo que llega tarde no pisa uno más nuevo.
  where s.actualizado_en is null or excluded.actualizado_en is null or excluded.actualizado_en >= s.actualizado_en;
end $$;
revoke all on function public.shopify_upsert_pedido(text, text, jsonb) from public, anon, authenticated;

insert into supabase_migrations.schema_migrations (version, name) values ('20261216130000', 'pedidos_shopify') on conflict do nothing;
