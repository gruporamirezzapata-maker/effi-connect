-- Etapa 2: las órdenes de venta de Effi en Supabase.
--
-- La orden es donde vive el estado del pedido antes de la guía: Generada (1), CONFIRMADO EFFICHAT (2), MODIFICO (3) y
-- Entregada (4) (catálogo est_orden_v de la empresa). Sirve para la torre operativa (etapa 3: cuántos días lleva una
-- orden en Generada), el cuadre tienda vs Effi (etapa 4, con lista_detalles) y resultados por marca y canal (etapa 5).
--
--   1. effi_ordenes: sin datos personales de la clienta (ni nombre, documento, teléfono, correo, dirección ni la
--      observación libre). Se guarda la ciudad (para la matriz de ruteo) y etiquetas sacadas de la observación
--      (releasit, cod, addi, bold, sistecredito, dropshipping).
--   2. estado_desde: cuándo vimos el estado actual. Effi no guarda la hora del cambio de estado (fecha_modificar no
--      cambia al confirmar), así que se marca al detectar el cambio en una relectura. Precisión: ~15 min. Las órdenes
--      cargadas en la carga inicial quedan con estado_desde vacío si no están en Generada.
--   3. effi_ingest guarda el recurso 'ordenes' (effi-sync lo trae de orden_v).
--   4. Relectura de los últimos 7 días cada 15 min (sin encolar si ya hay una pendiente) y de 45 días cada día:
--      el estado cambia días después de creada la orden y el sync incremental la lee una sola vez.
--   5. Carga desde el 24 ago 2026.
--
-- Orden de despliegue: Edge Function effi-sync con el recurso 'ordenes', después esta migración.

create table public.effi_ordenes (
  cuenta text not null references public.effi_accounts(slug),
  empresa bigint not null,
  sucursal int not null,
  id bigint not null,
  id_transaccion text,
  fecha_trans timestamptz,
  fecha_entrega date,
  centro_costos int,
  nombre_centro_costos text,
  ecommerce int,
  nombre_ecommerce text,
  id_venta_ecommerce text,
  name_venta_ecommerce text,
  transaction_status text,
  provincia int,
  nombre_provincia text,
  ciudad int,
  nombre_ciudad text,
  dane_ciudad text,
  bruto numeric,
  descuento numeric,
  total numeric,
  costo numeric,                 -- p_costo_promedio_empresa
  est_orden_v int,
  estado text,
  estado_desde timestamptz,      -- cuándo se vio el estado actual (ver encabezado)
  etiquetas text[] not null default '{}',
  formas_pago jsonb not null default '[]'::jsonb,  -- [{t_forma_pago, tipo_forma_pago, valor}]
  detalles jsonb not null default '[]'::jsonb,     -- [{articulo, descripcion, cantidad, p_venta, descuento, costo, gift}]
  sucursal_remision_v int,
  id_remision_v bigint,
  sucursal_factura_v int,
  id_factura_v bigint,
  vigente boolean,
  fecha_modificar timestamptz,
  fecha_anular timestamptz,
  pagada boolean generated always as (formas_pago @> '[{"t_forma_pago": "1"}]'::jsonb) stored,
  actualizado_en timestamptz not null default now(),
  primary key (cuenta, empresa, sucursal, id)
);
alter table public.effi_ordenes enable row level security;
-- Sin políticas: solo se lee por RPC security definer, que revisan permisos por cuenta y módulo.
create index effi_ordenes_cuenta_fecha on public.effi_ordenes (cuenta, fecha_trans desc);
create index effi_ordenes_cuenta_estado on public.effi_ordenes (cuenta, est_orden_v) where vigente;
create index effi_ordenes_cuenta_remision on public.effi_ordenes (cuenta, sucursal_remision_v, id_remision_v);
create index effi_ordenes_cuenta_venta_ecommerce on public.effi_ordenes (cuenta, id_venta_ecommerce);

create function public.effi_upsert_ordenes(p_cuenta text, p_empresa bigint, p_rows jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  insert into public.effi_ordenes as o (cuenta, empresa, sucursal, id, id_transaccion, fecha_trans, fecha_entrega,
    centro_costos, nombre_centro_costos, ecommerce, nombre_ecommerce, id_venta_ecommerce, name_venta_ecommerce, transaction_status,
    provincia, nombre_provincia, ciudad, nombre_ciudad, dane_ciudad, bruto, descuento, total, costo, est_orden_v, estado, estado_desde,
    etiquetas, formas_pago, detalles, sucursal_remision_v, id_remision_v, sucursal_factura_v, id_factura_v,
    vigente, fecha_modificar, fecha_anular)
  select p_cuenta, coalesce((x ->> 'empresa')::bigint, p_empresa), (x ->> 'sucursal')::int, (x ->> 'id')::bigint, x ->> 'id_transaccion',
    (x ->> 'fecha_trans')::timestamptz, (x ->> 'fecha_entrega')::date,
    (x ->> 'centro_costos')::int, x ->> 'nombre_centro_costos', (x ->> 'ecommerce')::int, x ->> 'nombre_ecommerce',
    x ->> 'id_venta_ecommerce', x ->> 'name_venta_ecommerce', x ->> 'transaction_status',
    (x ->> 'provincia_cliente')::int, x ->> 'nombre_provincia', (x ->> 'ciudad_cliente')::int, x ->> 'nombre_ciudad', x ->> 'dane_ciudad',
    (x ->> 'bruto')::numeric, (x ->> 'descuento')::numeric, (x ->> 'total')::numeric, (x ->> 'p_costo_promedio_empresa')::numeric,
    (x ->> 'est_orden_v')::int, x ->> 'estado',
    -- Una orden nueva en Generada empieza ese estado al crearse; en otro estado no se sabe desde cuándo.
    case when (x ->> 'est_orden_v') = '1' then (x ->> 'fecha_trans')::timestamptz end,
    array(select t from (values ('releasit', 'releasit'), ('cash on delivery', 'cod'), ('addi', 'addi'), ('bold', 'bold'),
                                ('sistecr', 'sistecredito'), ('dropshipping', 'dropshipping')) k(patron, t)
          where lower(coalesce(x ->> 'observacion', '')) like '%' || k.patron || '%'),
    coalesce((select jsonb_agg(jsonb_build_object('t_forma_pago', f ->> 't_forma_pago', 'tipo_forma_pago', f ->> 'tipo_forma_pago', 'valor', (f ->> 'valor')::numeric))
              from jsonb_array_elements(coalesce(x -> 'lista_formas_pago', '[]'::jsonb)) f), '[]'::jsonb),
    coalesce((select jsonb_agg(jsonb_build_object('articulo', (d ->> 'articulo')::bigint, 'descripcion', d ->> 'descripcion',
                                                  'cantidad', (d ->> 'cantidad')::numeric, 'p_venta', (d ->> 'p_venta')::numeric,
                                                  'descuento', (d ->> 'descuento')::numeric, 'costo', (d ->> 'p_costo_promedio_empresa')::numeric,
                                                  'gift', d ->> 'gift' = '1'))
              from jsonb_array_elements(coalesce(x -> 'lista_detalles', '[]'::jsonb)) d), '[]'::jsonb),
    (x ->> 'sucursal_remision_v')::int, (x ->> 'id_remision_v')::bigint, (x ->> 'sucursal_factura_v')::int, (x ->> 'id_factura_v')::bigint,
    case x ->> 'vigente' when '1' then true when '0' then false else (x ->> 'vigente')::boolean end,
    (x ->> 'fecha_modificar')::timestamptz, (x ->> 'fecha_anular')::timestamptz
  from jsonb_array_elements(p_rows) x
  where x ? 'id' and x ? 'sucursal'
  on conflict (cuenta, empresa, sucursal, id) do update set
    id_transaccion = excluded.id_transaccion, fecha_trans = coalesce(excluded.fecha_trans, o.fecha_trans),
    fecha_entrega = excluded.fecha_entrega, centro_costos = excluded.centro_costos, nombre_centro_costos = excluded.nombre_centro_costos,
    ecommerce = excluded.ecommerce, nombre_ecommerce = excluded.nombre_ecommerce,
    id_venta_ecommerce = excluded.id_venta_ecommerce, name_venta_ecommerce = excluded.name_venta_ecommerce,
    transaction_status = excluded.transaction_status,
    provincia = excluded.provincia, nombre_provincia = excluded.nombre_provincia,
    ciudad = excluded.ciudad, nombre_ciudad = excluded.nombre_ciudad, dane_ciudad = excluded.dane_ciudad,
    bruto = excluded.bruto, descuento = excluded.descuento, total = excluded.total, costo = coalesce(excluded.costo, o.costo),
    -- El estado cambió desde la última lectura: empieza ahora.
    estado_desde = case when o.est_orden_v is distinct from excluded.est_orden_v then now() else o.estado_desde end,
    est_orden_v = excluded.est_orden_v, estado = excluded.estado,
    etiquetas = excluded.etiquetas, formas_pago = excluded.formas_pago, detalles = excluded.detalles,
    sucursal_remision_v = excluded.sucursal_remision_v, id_remision_v = excluded.id_remision_v,
    sucursal_factura_v = excluded.sucursal_factura_v, id_factura_v = excluded.id_factura_v,
    vigente = excluded.vigente, fecha_modificar = excluded.fecha_modificar, fecha_anular = excluded.fecha_anular,
    actualizado_en = now();
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.effi_upsert_ordenes(text, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.effi_upsert_ordenes(text, bigint, jsonb) to service_role;

-- effi_ingest: igual que en 20261214130000, más el recurso 'ordenes'.
create or replace function public.effi_ingest(p_cuenta text, p_recurso text, p_payload jsonb)
returns int language plpgsql security definer set search_path = '' set timezone = 'UTC' as $$
declare
  v_empresa bigint;
  v_rows jsonb;
  n int := 0;
begin
  select empresa_id into v_empresa from public.effi_accounts where slug = p_cuenta;
  if not found then raise exception 'Cuenta desconocida: %', p_cuenta; end if;

  -- Si la cuenta no tiene empresa_id, se toma de las guías (que sí la traen) la primera vez que lleguen.
  if v_empresa is null and p_recurso = 'guias' then
    v_empresa := nullif(p_payload -> 'data' -> 0 ->> 'empresa', '')::bigint;
    if v_empresa is not null then
      update public.effi_accounts set empresa_id = v_empresa where slug = p_cuenta and empresa_id is null;
    end if;
  end if;

  select coalesce(jsonb_agg(public.effi_limpiar_fila(r, p_recurso, v_empresa)), '[]'::jsonb)
    into v_rows
    from jsonb_array_elements(coalesce(p_payload -> 'data', '[]'::jsonb)) r;
  if jsonb_array_length(v_rows) = 0 then return 0; end if;

  if p_recurso in ('hist', 'remisiones', 'ordenes') and v_empresa is null then
    raise exception 'La cuenta % no tiene empresa_id: llénalo en effi_accounts (ID EFFI de la empresa)', p_cuenta;
  end if;

  if p_recurso = 'guias' then
    n := public.effi_upsert_guias(p_cuenta, v_rows);
    -- Una guía que llega después de su historial toma el estado que ya se conoce.
    perform public.effi_guias_aplicar_historial(p_cuenta,
      (select array_agg(distinct (r ->> 'id')::bigint) from jsonb_array_elements(v_rows) r));
  elsif p_recurso = 'hist' then
    n := public.effi_upsert_guia_estados(p_cuenta, v_rows);
    -- El estado y la fecha del último cambio de cada guía salen del historial.
    perform public.effi_guias_aplicar_historial(p_cuenta,
      (select array_agg(distinct (r ->> 'id_guia')::bigint) from jsonb_array_elements(v_rows) r));
  elsif p_recurso = 'remisiones' then
    n := public.effi_upsert_remisiones(p_cuenta, v_empresa, v_rows);
  elsif p_recurso = 'ordenes' then
    n := public.effi_upsert_ordenes(p_cuenta, v_empresa, v_rows);
  elsif p_recurso like 'novedades%' then
    n := public.effi_upsert_novedades(p_cuenta, v_rows);
  elsif p_recurso = 'wallet' then
    n := public.effi_upsert_wallet(p_cuenta, v_rows);
  else
    raise exception 'Recurso desconocido: %', p_recurso;
  end if;
  return n;
end $$;
revoke all on function public.effi_ingest(text, text, jsonb) from public, anon, authenticated;
grant execute on function public.effi_ingest(text, text, jsonb) to service_role;

-- Carga inicial y relecturas. La de 15 min no encola si ya hay una de órdenes pendiente (no se apilan).
select public.effi_sync_encolar('ordenes', '2026-08-24'::timestamptz, now());
select cron.schedule('effi-releer-ordenes-7d', '*/15 * * * *', $c$
  select public.effi_sync_encolar('ordenes', now() - interval '7 days', now())
  where not exists (select 1 from public.effi_sync_jobs where recurso = 'ordenes' and estado = 'pendiente');
$c$);
select cron.schedule('effi-releer-ordenes-45d', '30 9 * * *', $c$
  select public.effi_sync_encolar('ordenes', now() - interval '45 days', now());
$c$);

insert into supabase_migrations.schema_migrations (version, name) values ('20261214150000', 'ordenes_venta') on conflict do nothing;
