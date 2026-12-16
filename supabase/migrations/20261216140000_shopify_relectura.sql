-- Etapa 4: carga histórica y relectura diaria de pedidos de Shopify por la Admin API (Edge Function shopify-sync).
-- La función pide un token de 24 h con client credentials (app del Dev Dashboard instalada en cada tienda, con
-- read_orders y read_all_orders) y lee /orders.json en páginas de 250, con los mismos campos que el webhook.
-- Credenciales y subdominios de tienda: secretos de Supabase (SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET,
-- SHOPIFY_SHOP_<MARCA>), los pega Cristian. La relectura diaria toma las cuentas y marcas que ya recibieron webhooks.

-- Kora (primera tienda de la cuenta Effi, desde el 31 mar 2026) también puede tener pedidos de Shopify.
alter table public.shopify_pedidos drop constraint shopify_pedidos_marca_check;
alter table public.shopify_pedidos add constraint shopify_pedidos_marca_check check (marca in ('ZENIT', 'NOARA', 'KORA'));

create function public.shopify_upsert_pedidos(p_cuenta text, p_marca text, p jsonb) returns int
language plpgsql security definer set search_path = '' as $$
declare x jsonb; n int := 0;
begin
  for x in select * from jsonb_array_elements(p) loop
    perform public.shopify_upsert_pedido(p_cuenta, p_marca, x);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke all on function public.shopify_upsert_pedidos(text, text, jsonb) from public, anon, authenticated;

create table public.shopify_sync_corridas (
  id bigint generated always as identity primary key,
  cuenta text not null,
  marca text not null,
  desde timestamptz not null,
  campo text not null,
  pedidos int not null default 0,
  error text,
  inicio timestamptz not null default now(),
  fin timestamptz
);
alter table public.shopify_sync_corridas enable row level security;

-- Relectura diaria a las 4 a. m. de Colombia: pedidos actualizados en los últimos 3 días.
select cron.schedule('shopify-releer-diario', '0 9 * * *', $c$
  select net.http_post(url := public.effi_functions_url() || 'shopify-sync?dias=3',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'effi_sync_token')),
    body := '{}'::jsonb, timeout_milliseconds := 5000)
  where public.effi_functions_url() is not null;
$c$);

insert into supabase_migrations.schema_migrations (version, name) values ('20261216140000', 'shopify_relectura') on conflict do nothing;
