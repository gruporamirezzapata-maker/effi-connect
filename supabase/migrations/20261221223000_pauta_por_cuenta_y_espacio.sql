-- Varias tiendas en el mismo país y espacio de la base.
--
-- 1. Pauta por cuenta publicitaria: meta_cuentas_ads.cuenta dice a qué tienda va TODO el gasto de esa cuenta de Meta.
--    Vacía = como hasta hoy: por país de entrega, a las tiendas con recibe_meta.
-- 2. El explorador de anuncios respeta lo que cada socio puede ver (antes mostraba los anuncios de todas las cuentas).
-- 3. Relecturas: no se encola una que ya está cubierta por otra pendiente de la misma cuenta, y la carga larga de una
--    tienda deja de frenar la relectura de órdenes de las demás.
-- 4. Limpieza diaria: avisos de webhook ya procesados (7 días) y bitácora de pg_cron (3 días). Son registros técnicos:
--    ninguna pantalla lee su contenido y los datos del negocio viven en sus tablas.

-- ---------------------------------------------------------------- 1. pauta por cuenta publicitaria
alter table public.meta_cuentas_ads add column if not exists cuenta text references public.effi_accounts (slug);
comment on column public.meta_cuentas_ads.cuenta is 'Tienda que recibe todo el gasto de esta cuenta de Meta. Vacía: se reparte por país de entrega.';

create function public.meta_destinos(p_cuenta_ads text, p_pais text) returns setof text
language sql stable security definer set search_path = '' as $$
  with fijo as (
    select m.cuenta from public.meta_cuentas_ads m where m.nombre = btrim(p_cuenta_ads) and m.cuenta is not null limit 1)
  select cuenta from fijo
  union all
  select a.slug from public.effi_accounts a
  where not exists (select 1 from fijo) and a.pais = p_pais and a.tipo = 'tienda' and a.recibe_meta;
$$;
revoke all on function public.meta_destinos(text, text) from public, anon, authenticated;
grant execute on function public.meta_destinos(text, text) to service_role;

do $$
declare f text; def text;
begin
  foreach f in array array['public.meta_guardar(jsonb, text[], date, date)', 'public.app_cargar(text, text, text, jsonb, bigint, jsonb)'] loop
    def := pg_get_functiondef(f::regprocedure);
    if def not like '%as r(pais text) join%' or def not like '%a.recibe_meta%' then
      raise exception '% cambió: revisar el reemplazo', f;
    end if;
    def := replace(def, 'as r(pais text) join', 'as r(pais text, cuenta_ads text) join');
    def := replace(def, 'join public.effi_accounts a on a.pais = r.pais and a.tipo = ''tienda'' and a.recibe_meta',
                        'join lateral public.meta_destinos(r.cuenta_ads, r.pais) a(slug) on true');
    if def like '%recibe_meta%' then raise exception '% quedó a medias', f; end if;
    execute def;
  end loop;
end $$;

-- ---------------------------------------------------------------- 2. anuncios solo de las tiendas visibles
create function public.meta_puede_ver_anuncios(p_cuenta_ads_id text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (select 1 from public.meta_cuentas_ads m where m.id = p_cuenta_ads_id and m.cuenta is not null
                     and not (m.cuenta = any (public.app_cuentas_visibles('resumen'))));
$$;
revoke all on function public.meta_puede_ver_anuncios(text) from public, anon;
grant execute on function public.meta_puede_ver_anuncios(text) to authenticated;

drop policy if exists meta_anuncios_dia_leer on public.meta_anuncios_dia;
create policy meta_anuncios_dia_leer on public.meta_anuncios_dia for select to authenticated using (
  exists (select 1 from public.app_usuarios u where u.user_id = (select auth.uid()) and u.activo and u.rol in ('owner', 'socio'))
  and public.meta_puede_ver_anuncios(cuenta_ads_id));

do $$
declare def text := pg_get_functiondef('public.publicidad_anuncios(date, date)'::regprocedure);
begin
  if def not like '%where d.fecha between p_desde and p_hasta%' then raise exception 'publicidad_anuncios cambió: revisar el reemplazo'; end if;
  execute replace(def, 'where d.fecha between p_desde and p_hasta',
    'where d.fecha between p_desde and p_hasta
          and d.cuenta_ads_id in (select x.id from (select distinct m.cuenta_ads_id as id from public.meta_anuncios_dia m
                                                    where m.fecha between p_desde and p_hasta) x
                                  where public.meta_puede_ver_anuncios(x.id))');
end $$;

-- ---------------------------------------------------------------- 3. relecturas por cuenta
create or replace function public.effi_sync_encolar(p_recurso text, p_desde timestamptz, p_hasta timestamptz default now()) returns integer
language sql security definer set search_path = '' as $$
  with i as (
    insert into public.effi_sync_jobs (cuenta, recurso, desde_utc, hasta_utc, avance_utc)
    select a.slug, p_recurso, p_desde, p_hasta, p_desde from public.effi_accounts a
    where a.activa and not exists (
      select 1 from public.effi_sync_jobs j
      where j.cuenta = a.slug and j.recurso = p_recurso and j.estado = 'pendiente'
        and j.avance_utc <= p_desde and j.hasta_utc >= p_hasta - interval '1 day')
    returning 1)
  select count(*)::int from i;
$$;
revoke all on function public.effi_sync_encolar(text, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.effi_sync_encolar(text, timestamptz, timestamptz) to service_role;

select cron.schedule('effi-releer-ordenes-7d', '*/15 * * * *', $c$
  select public.effi_sync_encolar('ordenes', now() - interval '7 days', now());
$c$);

-- ---------------------------------------------------------------- 4. limpieza de registros técnicos
create function public.limpiar_registros_tecnicos() returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.effi_webhook_events where procesado_en is not null and recibido_en < now() - interval '7 days';
  if to_regclass('cron.job_run_details') is not null then
    execute 'delete from cron.job_run_details where start_time < now() - interval ''3 days''';
  end if;
end $$;
revoke all on function public.limpiar_registros_tecnicos() from public, anon, authenticated;

select cron.schedule('limpiar-registros-tecnicos', '40 8 * * *', $c$ select public.limpiar_registros_tecnicos(); $c$);
