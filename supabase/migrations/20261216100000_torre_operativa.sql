-- Etapa 3 (datos): lo que necesita la torre operativa de Daniela y Estefanía.
--
-- Reglas del negocio (Mano, 14–16 dic 2026):
--   - Effi anula la orden al remisionarla. Orden anulada SIN remisión = cancelación definitiva, y debe tener un motivo
--     válido en texto libre (no vacío, no signos). Quien anula usa motivos parecidos: se agrupan.
--   - Toda remisión anulada lleva motivo. La de reemplazo se crea duplicando la anulada (sin el pedido de Shopify):
--     misma clienta, creada a minutos de la anulación; puede cambiar artículos o total (falta de producto, cambio de la
--     clienta). Prueba con las 34 de noviembre: 19 con reemplazo, todas a menos de 2,5 min.
--   - Hay remisiones sin orden (muestras sin objeto comercial): no son venta.
--   - Un pedido PAGADO cuya guía cae en novedad o devolución es gravísimo: la clienta pagó y no recibe. Se cierra cuando
--     hay una remisión nueva para la misma clienta o cuando alguien registra el reembolso.
--   - Corte de despacho: 12 m de lunes a viernes, 7 a. m. el sábado.
--
-- Datos personales: no se guarda la clienta. Para cruzar remisiones de la misma clienta se guarda una huella
-- (md5 de cuenta + id interno de cliente de Effi). Los motivos se guardan con correos y números largos tapados.
--
--   1. effi_texto_seguro, effi_motivo_grupo.
--   2. effi_ordenes y effi_remisiones: cliente_huella y observacion_anular; effi_remisiones.dropshipping
--      (convenio o transacción dropshipping en la remisión).
--   3. v_remision_reemplazo: cada remisión anulada con su reemplazo (o sin él).
--   4. app_torre_cierres + torre_cerrar_alerta: cierre manual de una alerta de pagado (reembolso).
--   5. torre_operativa(cuenta): cola, cancelaciones, despachos trabados y alertas de pagados. Módulo "torre".
--   6. Recarga de órdenes y remisiones desde el 24 ago para llenar huella, motivo y dropshipping.

create function public.effi_texto_seguro(p text) returns text
language sql immutable set search_path = '' as $$
  select nullif(btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(coalesce(p, ''),
    '<br\s*/?>', ' ', 'gi'), '\S+@\S+', '[correo]', 'g'), '\d[\d\s-]{5,}\d', '[número]', 'g'), '\s+', ' ', 'g')), '');
$$;

-- Grupo de un motivo de anulación. El orden importa: lo más específico primero.
create function public.effi_motivo_grupo(p text) returns text
language sql immutable set search_path = '' as $$
  select case
    when length(regexp_replace(m, '[^a-zñ]', '', 'g')) < 3 then 'Sin motivo válido'
    when m ~ 'shopify|desde la tienda' then 'Cancelado en la tienda'
    when m ~ 'repetid|rpetid|duplicad|ya remisionad' then 'Repetido'
    when m ~ '(^|[^a-z])ntc([^a-z]|$)|cobertura|fuera de servicio' then 'Sin cobertura'
    when m ~ 'falta de? ?producto|falta d eproducto|sin inventario|agotad|sin stock' then 'Falta de producto'
    when m ~ 'no contesta|sin resp|sin reps|sin respu|numero errado|no confirm|no responde' then 'Sin contacto'
    when m ~ 'no pag|no realizo pago' then 'No pagó'
    when m ~ 'no hizo|no haber hecho|no reconoce|no realizo ningun' then 'No reconoce el pedido'
    when m ~ 'pagado por anticipado|se reemplaza|se rehace|cambio de pedido|cambió de pedido|cambio de pedido' then 'Se rehace'
    when m ~ 'error|bot sum|se crea de nuevo' then 'Error en el pedido'
    when m ~ 'futuro|viaj' then 'Compra a futuro o viaje'
    when m ~ 'competencia' then 'Competencia'
    when m ~ 'cancel|cacnel|desist|no interesad|no lo quiere|ya no|no concretad|no le gusta|no ocupo' then 'Cliente cancela'
    else 'Otro' end
  from (select lower(translate(coalesce(p, ''), 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) as m) s;
$$;

alter table public.effi_ordenes add column cliente_huella text, add column observacion_anular text;
alter table public.effi_ordenes add column motivo_grupo text generated always as (
  case when vigente is false and id_remision_v is null then public.effi_motivo_grupo(observacion_anular) end) stored;
alter table public.effi_remisiones add column cliente_huella text, add column observacion_anular text, add column dropshipping boolean;
alter table public.effi_remisiones add column motivo_grupo text generated always as (
  case when vigente is false then public.effi_motivo_grupo(observacion_anular) end) stored;
create index effi_remisiones_cuenta_huella on public.effi_remisiones (cuenta, cliente_huella, fecha_trans);

create or replace function public.effi_upsert_remisiones(p_cuenta text, p_empresa bigint, p_rows jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  insert into public.effi_remisiones (cuenta, empresa, sucursal, id, id_transaccion, fecha_trans, centro_costos, nombre_centro_costos,
    ecommerce, nombre_ecommerce, id_venta_ecommerce, name_venta_ecommerce, transaction_status, subtotal, descuento, total, devolucion,
    pdte_cobro, est_c_x_c, estado_c_x_c, formas_pago, medios_pago, sucursal_guia_transporte, id_guia_transporte, guia, vigente, fecha_anular, costo,
    cliente_huella, observacion_anular, dropshipping)
  select p_cuenta, coalesce((x ->> 'empresa')::bigint, p_empresa), (x ->> 'sucursal')::int, (x ->> 'id')::bigint, x ->> 'id_transaccion',
    (x ->> 'fecha_trans')::timestamptz, (x ->> 'centro_costos')::int, x ->> 'nombre_centro_costos',
    (x ->> 'ecommerce')::int, x ->> 'nombre_ecommerce', x ->> 'id_venta_ecommerce', x ->> 'name_venta_ecommerce', x ->> 'transaction_status',
    (x ->> 'subtotal')::numeric, (x ->> 'descuento')::numeric, (x ->> 'total')::numeric, (x ->> 'devolucion')::numeric,
    (x ->> 'pdte_cobro')::numeric, (x ->> 'est_c_x_c')::int, x ->> 'estado_c_x_c',
    coalesce((select jsonb_agg(jsonb_build_object('t_forma_pago', f ->> 't_forma_pago', 'tipo_forma_pago', f ->> 'tipo_forma_pago', 'valor', (f ->> 'valor')::numeric))
              from jsonb_array_elements(coalesce(x -> 'lista_formas_pago', x -> 'formas_pago', '[]'::jsonb)) f), '[]'::jsonb),
    coalesce((select jsonb_agg(jsonb_build_object('t_medio_pago', m ->> 't_medio_pago', 'tipo_medio_pago', m ->> 'tipo_medio_pago',
                                                  'nombre_banco', m ->> 'nombre_banco', 'valor', (m ->> 'valor')::numeric))
              from jsonb_array_elements(coalesce(x -> 'lista_medios_pago', x -> 'medios_pago', '[]'::jsonb)) m), '[]'::jsonb),
    (x ->> 'sucursal_guia_transporte')::int, (x ->> 'id_guia_transporte')::bigint, x ->> 'guia',
    case x ->> 'vigente' when '1' then true when '0' then false else (x ->> 'vigente')::boolean end,
    (x ->> 'fecha_anular')::timestamptz, (x ->> 'p_costo_promedio_empresa')::numeric,
    md5(p_cuenta || ':' || (x ->> 'cliente')), public.effi_texto_seguro(x ->> 'observacion_anular'),
    (x ->> 'convenio_dropshipping') is not null or (x ->> 'transaccion_dropshipping') is not null
  from jsonb_array_elements(p_rows) x
  where x ? 'id' and x ? 'sucursal'
  on conflict (cuenta, empresa, sucursal, id) do update set
    id_transaccion = excluded.id_transaccion, fecha_trans = coalesce(excluded.fecha_trans, effi_remisiones.fecha_trans),
    centro_costos = excluded.centro_costos, nombre_centro_costos = excluded.nombre_centro_costos,
    ecommerce = excluded.ecommerce, nombre_ecommerce = excluded.nombre_ecommerce,
    id_venta_ecommerce = excluded.id_venta_ecommerce, name_venta_ecommerce = excluded.name_venta_ecommerce,
    transaction_status = excluded.transaction_status, subtotal = excluded.subtotal, descuento = excluded.descuento,
    total = excluded.total, devolucion = excluded.devolucion, pdte_cobro = excluded.pdte_cobro,
    est_c_x_c = excluded.est_c_x_c, estado_c_x_c = excluded.estado_c_x_c,
    formas_pago = excluded.formas_pago, medios_pago = excluded.medios_pago,
    sucursal_guia_transporte = coalesce(excluded.sucursal_guia_transporte, effi_remisiones.sucursal_guia_transporte),
    id_guia_transporte = coalesce(excluded.id_guia_transporte, effi_remisiones.id_guia_transporte),
    guia = coalesce(excluded.guia, effi_remisiones.guia),
    vigente = excluded.vigente, fecha_anular = excluded.fecha_anular,
    costo = coalesce(excluded.costo, effi_remisiones.costo),
    cliente_huella = coalesce(excluded.cliente_huella, effi_remisiones.cliente_huella),
    observacion_anular = excluded.observacion_anular, dropshipping = excluded.dropshipping, actualizado_en = now();
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.effi_upsert_ordenes(p_cuenta text, p_empresa bigint, p_rows jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  insert into public.effi_ordenes as o (cuenta, empresa, sucursal, id, id_transaccion, fecha_trans, fecha_entrega,
    centro_costos, nombre_centro_costos, ecommerce, nombre_ecommerce, id_venta_ecommerce, name_venta_ecommerce, transaction_status,
    provincia, nombre_provincia, ciudad, nombre_ciudad, dane_ciudad, bruto, descuento, total, costo, est_orden_v, estado, estado_desde,
    etiquetas, formas_pago, detalles, sucursal_remision_v, id_remision_v, sucursal_factura_v, id_factura_v,
    vigente, fecha_modificar, fecha_anular, cliente_huella, observacion_anular)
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
    (x ->> 'fecha_modificar')::timestamptz, (x ->> 'fecha_anular')::timestamptz,
    md5(p_cuenta || ':' || (x ->> 'cliente')), public.effi_texto_seguro(x ->> 'observacion_anular')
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
    cliente_huella = coalesce(excluded.cliente_huella, o.cliente_huella), observacion_anular = excluded.observacion_anular,
    actualizado_en = now();
  get diagnostics n = row_count;
  return n;
end $$;

-- Remisión anulada → su reemplazo: vigente, misma clienta, creada a ±30 min de la anulación (la más cercana).
create view public.v_remision_reemplazo with (security_invoker = true) as
select a.cuenta, a.empresa, a.sucursal, a.id, a.id_transaccion, a.fecha_anular, a.motivo_grupo, a.observacion_anular,
  n.sucursal as sucursal_nueva, n.id as id_nueva, n.id_transaccion as id_transaccion_nueva,
  (n.id is not null and n.total = a.total) as mismo_total
from public.effi_remisiones a
left join lateral (
  select r.* from public.effi_remisiones r
  where r.cuenta = a.cuenta and r.vigente and r.cliente_huella = a.cliente_huella and r.id <> a.id
    and r.fecha_trans between a.fecha_anular - interval '30 minutes' and a.fecha_anular + interval '30 minutes'
  order by abs(extract(epoch from r.fecha_trans - a.fecha_anular)) limit 1
) n on true
where a.vigente is false and a.fecha_anular is not null;
revoke all on public.v_remision_reemplazo from public, anon, authenticated;

-- Cierre manual de una alerta de pagado (p. ej. reembolso del dinero).
create table public.app_torre_cierres (
  cuenta text not null references public.effi_accounts(slug),
  guia text not null,
  nota text not null check (length(btrim(nota)) >= 3),
  cerrado_por uuid default auth.uid(),
  cerrado_en timestamptz not null default now(),
  primary key (cuenta, guia)
);
alter table public.app_torre_cierres enable row level security;

create function public.torre_cerrar_alerta(p_cuenta text, p_guia text, p_nota text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not (p_cuenta = any (public.app_cuentas_visibles_en(array['torre']::text[]))) then
    raise exception 'Sin permiso para la torre de %', p_cuenta;
  end if;
  insert into public.app_torre_cierres (cuenta, guia, nota) values (p_cuenta, p_guia, btrim(p_nota))
  on conflict (cuenta, guia) do update set nota = excluded.nota, cerrado_por = auth.uid(), cerrado_en = now();
end $$;
revoke all on function public.torre_cerrar_alerta(text, text, text) from public, anon;
grant execute on function public.torre_cerrar_alerta(text, text, text) to authenticated;

-- Torre operativa: lo que hay que atender ahora. p_dias = ventana de cancelaciones y despachos.
create function public.torre_operativa(p_cuenta text, p_dias int default 30) returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with permitido as (select p_cuenta = any (public.app_cuentas_visibles_en(array['torre']::text[])) as ok),
  acc as (select a.tz_offset_min as off from public.effi_accounts a where a.slug = p_cuenta),
  -- Último corte de despacho ya pasado, en UTC: 12:00 L-V, 7:00 sábado (hora de la cuenta).
  corte as (
    select max(c) as c from (
      select (d + case when extract(isodow from d) = 6 then interval '7 hours' else interval '12 hours' end)
             - make_interval(mins => (select off from acc)) as c
      from generate_series((now() + make_interval(mins => (select off from acc)))::date - 8,
                           (now() + make_interval(mins => (select off from acc)))::date, interval '1 day') d
      where extract(isodow from d) between 1 and 6
    ) x where c <= now()
  ),
  -- 1. Pagados cuya guía cayó en novedad, oficina o devolución, sin reenvío ni cierre manual.
  alertas as (
    select v.guia, v.estado_u, coalesce(v.nombre_transportadora_efficommerce, v.nombre_transportadora) as transportadora,
      r.id_transaccion as remision, r.nombre_centro_costos as marca, r.total, r.name_venta_ecommerce as pedido_tienda,
      v.fecha_trans as despacho, floor(extract(epoch from now() - v.fecha_trans) / 86400)::int as dias
    from public.v_guias v
    join public.effi_remisiones r on r.cuenta = v.cuenta and r.empresa = v.empresa and r.sucursal = v.sucursal_ref
      and r.id = v.id_ref and v.t_trans_ref = 4
    where v.cuenta = p_cuenta and (select ok from permitido) and v.recaudo is false and not v.anulada
      and v.estado_u in ('NOVEDAD', 'EN_OFICINA', 'DEVOLUCION') and v.fecha_trans > now() - interval '90 days'
      and not exists (select 1 from public.app_torre_cierres c where c.cuenta = v.cuenta and c.guia = v.guia)
      and not exists (select 1 from public.effi_remisiones n where n.cuenta = r.cuenta and n.cliente_huella = r.cliente_huella
                        and n.vigente and n.id <> r.id and n.fecha_trans > v.fecha_trans)
  ),
  -- 2. Órdenes vigentes = aún sin remisionar.
  cola as (
    select o.id_transaccion, o.name_venta_ecommerce as pedido_tienda, o.nombre_centro_costos as marca, o.est_orden_v, o.estado,
      o.pagada, o.total, o.etiquetas, o.fecha_trans as creada,
      round(extract(epoch from now() - o.fecha_trans) / 3600)::int as horas,
      round(extract(epoch from now() - o.estado_desde) / 3600)::int as horas_en_estado
    from public.effi_ordenes o
    where o.cuenta = p_cuenta and (select ok from permitido) and o.vigente
  ),
  -- 3. Órdenes de la ventana: canceladas (anuladas sin remisión) por motivo.
  ords as (
    select o.* from public.effi_ordenes o
    where o.cuenta = p_cuenta and (select ok from permitido) and o.fecha_trans > now() - make_interval(days => p_dias)
  ),
  -- 4. Remisiones de la ventana.
  rems as (
    select r.* from public.effi_remisiones r
    where r.cuenta = p_cuenta and (select ok from permitido) and r.fecha_trans > now() - make_interval(days => p_dias)
  ),
  reemp as (select v.* from public.v_remision_reemplazo v join rems r on r.cuenta = v.cuenta and r.empresa = v.empresa and r.sucursal = v.sucursal and r.id = v.id)
  select jsonb_build_object(
    'generado', now(),
    'corte', (select c from corte),
    'alertas_pagados', coalesce((select jsonb_agg(a order by a.despacho) from alertas a), '[]'::jsonb),
    'cola', jsonb_build_object(
      'resumen', coalesce((select jsonb_agg(x order by x.est_orden_v) from (
        select est_orden_v, estado, count(*) as n, count(*) filter (where horas >= 24) as mas_24h,
               count(*) filter (where horas >= 48) as mas_48h, sum(total) as total
        from cola group by 1, 2) x), '[]'::jsonb),
      'ordenes', coalesce((select jsonb_agg(c order by c.creada) from (select * from cola order by creada limit 300) c), '[]'::jsonb)),
    'cancelaciones', jsonb_build_object(
      'dias', p_dias,
      -- La tasa no cuenta los repetidos (no son pedidos perdidos) ni lo cancelado en la tienda.
      'tasa', (select jsonb_build_object(
          'contraentrega', round(100.0 * count(*) filter (where not pagada and vigente is false and id_remision_v is null
                                                              and motivo_grupo not in ('Repetido', 'Cancelado en la tienda'))
                           / nullif(count(*) filter (where not pagada and coalesce(motivo_grupo, '') not in ('Repetido', 'Cancelado en la tienda')), 0), 1),
          'pagados', round(100.0 * count(*) filter (where pagada and vigente is false and id_remision_v is null
                                                        and motivo_grupo not in ('Repetido', 'Cancelado en la tienda'))
                           / nullif(count(*) filter (where pagada and coalesce(motivo_grupo, '') not in ('Repetido', 'Cancelado en la tienda')), 0), 1))
        from ords where vigente is false or vigente),
      'por_motivo', coalesce((select jsonb_agg(x order by x.n desc) from (
        select motivo_grupo as motivo, count(*) as n, sum(total) as total, count(*) filter (where pagada) as pagados
        from ords where motivo_grupo is not null group by 1) x), '[]'::jsonb),
      'sin_motivo_valido', coalesce((select jsonb_agg(x order by x.fecha_anular desc) from (
        select id_transaccion, name_venta_ecommerce as pedido_tienda, observacion_anular as motivo, fecha_anular
        from ords where motivo_grupo = 'Sin motivo válido') x), '[]'::jsonb)),
    'remisiones', jsonb_build_object(
      'sin_guia_tras_corte', coalesce((select jsonb_agg(x order by x.creada) from (
        select r.id_transaccion, r.nombre_centro_costos as marca, r.pagada, r.total, r.fecha_trans as creada,
               round(extract(epoch from now() - r.fecha_trans) / 3600)::int as horas
        from rems r where r.vigente and r.id_guia_transporte is null and r.fecha_trans < (select c from corte)) x), '[]'::jsonb),
      'anuladas', jsonb_build_object(
        'con_reemplazo', (select count(*) from reemp where id_nueva is not null),
        'con_reemplazo_cambiado', (select count(*) from reemp where id_nueva is not null and not mismo_total),
        'sin_reemplazo', coalesce((select jsonb_agg(x order by x.fecha_anular desc) from (
          select id_transaccion, motivo_grupo as motivo, observacion_anular as detalle, fecha_anular
          from reemp where id_nueva is null) x), '[]'::jsonb)),
      -- Vigentes que no salen de ninguna orden ni reemplazan una anulada (muestras y similares): no son venta.
      'sin_orden', coalesce((select jsonb_agg(x order by x.creada desc) from (
        select r.id_transaccion, r.nombre_centro_costos as marca, r.total, r.fecha_trans as creada
        from rems r
        where r.vigente
          and not exists (select 1 from public.effi_ordenes o where o.cuenta = r.cuenta and o.sucursal_remision_v = r.sucursal and o.id_remision_v = r.id)
          and not exists (select 1 from public.v_remision_reemplazo v where v.cuenta = r.cuenta and v.sucursal_nueva = r.sucursal and v.id_nueva = r.id)) x), '[]'::jsonb))
  )
  where (select ok from permitido);
$$;
revoke all on function public.torre_operativa(text, int) from public, anon;
grant execute on function public.torre_operativa(text, int) to authenticated;

-- Recarga para llenar huella, motivo y dropshipping en lo ya cargado.
select public.effi_sync_encolar('ordenes', '2026-08-24'::timestamptz, now());
select public.effi_sync_encolar('remisiones', '2026-08-24'::timestamptz, now());

insert into supabase_migrations.schema_migrations (version, name) values ('20261216100000', 'torre_operativa') on conflict do nothing;
