-- El costo de mercancía solo salía del wallet ("Compra de mercancía dropshipping a proveedor"). Eso cubre lo que
-- despacha un proveedor dropshipping, pero no lo que sale del inventario propio: en noviembre, 333 de 349 pagados y
-- 224 de 1500 contraentregas entregadas no tenían costo, y la utilidad quedaba inflada.
--
-- La remisión de venta de Effi trae p_costo_promedio_empresa (costo promedio del inventario al remisionar). Revisado
-- contra el wallet en una remisión dropshipping: el mismo valor.
--
--   1. effi_remisiones.costo y effi_upsert_remisiones lo guarda.
--   2. kpi_utilidad: costo = wallet si lo hay; si no, el de la remisión (contraentrega recaudada y pagados, estos
--      netos de devolución). Misma firma.
--   3. kpi_despacho: el costo de la remisión va antes que las estimaciones. Misma firma.
--   4. Recarga de remisiones desde el 24 ago 2026 para llenar el costo.

alter table public.effi_remisiones add column costo numeric;

create or replace function public.effi_upsert_remisiones(p_cuenta text, p_empresa bigint, p_rows jsonb)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  insert into public.effi_remisiones (cuenta, empresa, sucursal, id, id_transaccion, fecha_trans, centro_costos, nombre_centro_costos,
    ecommerce, nombre_ecommerce, id_venta_ecommerce, name_venta_ecommerce, transaction_status, subtotal, descuento, total, devolucion,
    pdte_cobro, est_c_x_c, estado_c_x_c, formas_pago, medios_pago, sucursal_guia_transporte, id_guia_transporte, guia, vigente, fecha_anular, costo)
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
    (x ->> 'fecha_anular')::timestamptz, (x ->> 'p_costo_promedio_empresa')::numeric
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
    costo = coalesce(excluded.costo, effi_remisiones.costo), actualizado_en = now();
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.kpi_despacho(p_cuenta text, p_desde date, p_hasta date, p_plataforma text default 'ambas')
returns jsonb language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with permitido as (select p_cuenta = any (public.app_cuentas_visibles_en(array['resumen']::text[])) as ok),
  g as (
    select 'Effi' as plataforma, v.guia, v.estado_u, v.contenido,
      (v.recaudo is false) as pagada,
      -- Pagada sin remisión cargada: 0 (el valor declarado no es el del pedido); se cuenta en pagados.sin_remision.
      (v.recaudo is false and rm.id is null) as sin_remision,
      case when v.recaudo is false then coalesce(rm.total, 0)
           else coalesce(nullif(v.valor_recaudo, 0), v.valor_declarado, 0) end as venta,
      coalesce(v.valor_flete, 0) as flete,
      coalesce(v.nombre_transportadora_efficommerce, v.nombre_transportadora, 'Sin transportadora') as transportadora,
      w.costo, rm.costo as costo_rem, w.flete_dev, w.fulfillment, w.x4
    from public.v_guias v
    left join public.effi_mv_guia_wallet w on w.cuenta = v.cuenta and w.guia = v.guia
    left join public.effi_remisiones rm on rm.cuenta = v.cuenta and rm.empresa = v.empresa
      and rm.sucursal = v.sucursal_ref and rm.id = v.id_ref and v.t_trans_ref = 4
    where v.cuenta = p_cuenta and (select ok from permitido)
      and v.fecha_trans >= p_desde::timestamptz - interval '1 day' and v.fecha_trans < p_hasta::timestamptz + interval '2 days'
      and not v.anulada and v.estado_u <> 'EXCLUIDA'
      and v.fecha_local between p_desde and p_hasta
  ),
  historia as (
    select gg.contenido, gg.valor_recaudo, w.costo
    from public.effi_guias gg
    join public.effi_mv_guia_wallet w on w.cuenta = gg.cuenta and w.guia = gg.guia
    where gg.cuenta = p_cuenta and (select ok from permitido) and w.costo > 0 and gg.fecha_trans > now() - interval '120 days'
  ),
  por_contenido as (select contenido, avg(costo) as costo from historia group by 1),
  proporcion as (select sum(costo) / nullif(sum(valor_recaudo), 0) as r from historia),
  gc as (
    select g.plataforma, g.guia, g.estado_u, g.pagada, g.sin_remision, g.venta, g.flete, g.transportadora, g.flete_dev, g.fulfillment, g.x4,
      (coalesce(g.costo, 0) = 0 and coalesce(g.costo_rem, 0) = 0 and g.estado_u not in ('DEVOLUCION', 'CANCELADA')) as estimado,
      case when g.estado_u in ('DEVOLUCION', 'CANCELADA') then 0
           else coalesce(nullif(g.costo, 0), nullif(g.costo_rem, 0), pc.costo, g.venta * p.r, 0) end as costo_final
    from g
    left join por_contenido pc on pc.contenido = g.contenido
    cross join proporcion p
  )
  select jsonb_build_object(
    'despachado', jsonb_build_object(
      'n', count(*),
      'venta', coalesce(sum(venta), 0),
      'costo', coalesce(sum(costo_final), 0),
      'costo_estimadas', count(*) filter (where estimado),
      'flete', coalesce(sum(flete), 0)),
    'entregado', jsonb_build_object(
      'n', count(*) filter (where estado_u = 'ENTREGADO'),
      'venta', coalesce(sum(venta) filter (where estado_u = 'ENTREGADO'), 0),
      'costo', coalesce(sum(costo_final) filter (where estado_u = 'ENTREGADO'), 0),
      'costo_estimadas', count(*) filter (where estado_u = 'ENTREGADO' and estimado),
      'flete', coalesce(sum(flete) filter (where estado_u = 'ENTREGADO'), 0)),
    'pagados', jsonb_build_object(
      'n', count(*) filter (where pagada),
      'venta', coalesce(sum(venta) filter (where pagada), 0),
      'entregados', count(*) filter (where pagada and estado_u = 'ENTREGADO'),
      'devueltos', count(*) filter (where pagada and estado_u = 'DEVOLUCION'),
      'sin_remision', count(*) filter (where sin_remision)),
    'devoluciones', jsonb_build_object(
      'n', count(*) filter (where estado_u = 'DEVOLUCION'),
      'flete_dev', coalesce(sum(flete_dev), 0)),
    'plataformas', jsonb_build_object(
      'effi', count(*) filter (where plataforma = 'Effi'),
      'effi_entregadas', count(*) filter (where plataforma = 'Effi' and estado_u = 'ENTREGADO')),
    'fulfillment_wallet', coalesce(sum(fulfillment) filter (where plataforma = 'Effi'), 0),
    'x4', coalesce(sum(x4), 0),
    'transportadoras', coalesce((
      select jsonb_agg(t order by t.envios desc) from (
        select transportadora as nombre, count(*) as envios, sum(flete) as flete
        from gc where estado_u = 'ENTREGADO' group by 1
      ) t), '[]'::jsonb)
  )
  from gc;
$$;

create or replace function public.kpi_utilidad(p_cuenta text, p_desde date, p_hasta date, p_plataforma text default 'ambas')
returns jsonb language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with permitido as (select p_cuenta = any (public.app_cuentas_visibles_en(array['resumen']::text[])) as ok),
  g as (
    select v.guia, v.estado_u, w.recaudo,
      -- Costo: el del wallet (compra dropshipping al proveedor); si no hay y la guía recaudó, el costo promedio de su
      -- remisión (inventario propio). Los pagados van por la remisión en 'pag'.
      case when coalesce(w.costo, 0) > 0 then w.costo
           when coalesce(w.recaudo, 0) <> 0 then coalesce(rm.costo, 0) else 0 end as costo,
      w.flete, w.flete_dev, w.fulfillment, w.x4,
      w.indemnizacion, w.credito_revertido, w.debito_revertido, w.otros
    from public.v_guias v
    left join public.effi_mv_guia_wallet w on w.cuenta = v.cuenta and w.guia = v.guia
    left join public.effi_remisiones rm on rm.cuenta = v.cuenta and rm.empresa = v.empresa
      and rm.sucursal = v.sucursal_ref and rm.id = v.id_ref and v.t_trans_ref = 4
    where v.cuenta = p_cuenta and (select ok from permitido)
      and v.fecha_trans >= p_desde::timestamptz - interval '1 day' and v.fecha_trans < p_hasta::timestamptz + interval '2 days'
      and v.fecha_local between p_desde and p_hasta
  ),
  -- Remisiones pagadas (forma de pago Contado) vigentes, por el día local de la remisión.
  pag as (
    select r.total, r.devolucion,
      -- Costo del pagado: el de la remisión, neto de lo devuelto; 0 si el wallet ya lo cobró en la guía (dropshipping).
      case when coalesce(w.costo, 0) > 0 then 0
           else coalesce(r.costo, 0) * (1 - least(coalesce(r.devolucion, 0) / nullif(r.total, 0), 1)) end as costo
    from public.effi_remisiones r
    join public.effi_accounts a on a.slug = r.cuenta
    left join public.effi_mv_guia_wallet w on w.cuenta = r.cuenta and w.guia = r.guia
    where r.cuenta = p_cuenta and (select ok from permitido) and r.pagada and r.vigente is not false
      and r.fecha_trans >= p_desde::timestamptz - interval '1 day' and r.fecha_trans < p_hasta::timestamptz + interval '2 days'
      and (r.fecha_trans + make_interval(mins => a.tz_offset_min))::date between p_desde and p_hasta
  ),
  -- Retiros, transferencias y recargas se muestran pero no suman (no son utilidad; van al Flujo de Caja).
  pyg as (
    select plataforma, concepto, monto, n, orden,
      concepto in ('Retiro de Wallet', 'Transferencias entre wallets', 'Retiro de cartera', 'Recarga de wallet (capital)') as excluido
    from (
      select 'Effi' as plataforma, 'Recaudo de venta' as concepto, sum(recaudo) as monto, count(*) filter (where recaudo <> 0) as n, 1.0 as orden from g
      union all select 'Effi', 'Venta pagada (anticipada)', sum(total), count(*), 1.1 from pag
      union all select 'Effi', 'Devolución de venta pagada', -sum(devolucion), count(*) filter (where devolucion <> 0), 1.2 from pag
      union all select 'Effi', 'Costo de mercancía vendida',
        -((select coalesce(sum(costo), 0) from g) + (select coalesce(sum(costo), 0) from pag)),
        (select count(*) filter (where costo <> 0) from g) + (select count(*) filter (where costo <> 0) from pag), 2
      union all select 'Effi', 'Flete de envío', -sum(flete), count(*) filter (where flete <> 0), 3 from g
      union all select 'Effi', 'Flete de devolución', -sum(flete_dev), count(*) filter (where flete_dev <> 0), 4 from g
      union all select 'Effi', 'Fulfillment', -sum(fulfillment), count(*) filter (where fulfillment <> 0), 5 from g
      union all select 'Effi', 'Impuesto 4x1000', -sum(x4), count(*) filter (where x4 <> 0), 6 from g
      union all select 'Effi', 'Entrada por indemnización', sum(indemnizacion), count(*) filter (where indemnizacion <> 0), 7 from g
      union all select 'Effi', 'Crédito revertido', sum(credito_revertido), count(*) filter (where credito_revertido <> 0), 8 from g
      union all select 'Effi', 'Débito revertido', sum(debito_revertido), count(*) filter (where debito_revertido <> 0), 9 from g
      union all select 'Effi', 'Otros movimientos', sum(otros), count(*) filter (where otros <> 0), 10 from g
      union all
      select 'Effi', a.concepto, sum(a.monto), sum(a.n)::bigint, 11 from public.app_ajustes_pyg a
      where a.cuenta = p_cuenta and (select ok from permitido) and a.fecha between p_desde and p_hasta group by a.concepto
      -- Effi: retiros (con su comisión y el cruce de factura) y transferencias no tienen guía; van por el día local del movimiento.
      union all
      select 'Effi', case when w.t_movimiento in (40, 41) then 'Transferencias entre wallets' else 'Retiro de Wallet' end, sum(w.valor), count(*), 12
      from public.effi_wallet w
      join public.effi_accounts a on a.slug = w.cuenta
      where w.cuenta = p_cuenta and (select ok from permitido)
        and w.vigente is not false and w.t_movimiento in (17, 18, 31, 36, 40, 41)
        and w.fecha_trans >= p_desde::timestamptz - interval '1 day' and w.fecha_trans < p_hasta::timestamptz + interval '2 days'
        and (w.fecha_trans + make_interval(mins => a.tz_offset_min))::date between p_desde and p_hasta
      group by 2
    ) x where coalesce(monto, 0) <> 0
  ),
  -- Peor caso: todo lo pendiente termina devuelto y paga el flete de devolución promedio real de su plataforma.
  proy as (
    select 'Effi' as plataforma,
      (select count(*) from public.v_guias v
       where v.cuenta = p_cuenta and (select ok from permitido)
         and v.fecha_trans >= p_desde::timestamptz - interval '1 day' and v.fecha_trans < p_hasta::timestamptz + interval '2 days'
         and v.fecha_local between p_desde and p_hasta
         and not v.anulada and v.estado_u in ('PENDIENTE', 'EN_TRANSITO', 'NOVEDAD', 'EN_OFICINA')) as n,
      (select avg(flete_dev) from public.effi_mv_guia_wallet where cuenta = p_cuenta and flete_dev > 0) as flete_dev_prom
  ),
  ads_mes as (
    select date_trunc('month', fecha)::date as mes, sum(monto_cop) as cop, count(distinct fecha) as dias, max(fecha) as ultimo
    from public.app_publicidad_diaria
    where cuenta = p_cuenta and (select ok from permitido) and fecha between p_desde and p_hasta
    group by 1
  ),
  ads_cuentas as (
    select cuenta_ads as nombre, sum(monto_cop) as cop,
      sum(public.app_cop_a_local(p_cuenta, monto_cop, date_trunc('month', fecha)::date)) as monto
    from public.app_publicidad_diaria
    where cuenta = p_cuenta and (select ok from permitido) and fecha between p_desde and p_hasta
    group by 1
  ),
  meses as (
    select generate_series(date_trunc('month', p_desde), date_trunc('month', p_hasta), interval '1 month')::date as mes
  ),
  ads as (
    select
      case when exists (select 1 from ads_mes) then 'diaria'
           when exists (select 1 from public.app_publicidad_mensual m join meses using (mes) where m.cuenta = p_cuenta) then 'mensual' end as fuente,
      coalesce((select sum(public.app_cop_a_local(p_cuenta, cop, mes)) from ads_mes),
               (select sum(m.monto) from public.app_publicidad_mensual m join meses using (mes) where m.cuenta = p_cuenta and (select ok from permitido))) as monto,
      (select sum(cop) from ads_mes) as cop,
      (select sum(dias) from ads_mes) as dias,
      (select max(ultimo) from ads_mes) as ultimo,
      (select max(fecha) from public.app_publicidad_diaria where cuenta = p_cuenta and (select ok from permitido)) as ultimo_cargado
  ),
  gastos as (
    select tipo, sum(monto) as total,
      jsonb_agg(jsonb_build_object('mes', to_char(mes, 'YYYY-MM'), 'concepto', concepto, 'monto', monto) order by mes, monto desc) as detalle
    from public.app_gastos_mensuales join meses using (mes)
    where cuenta = p_cuenta and (select ok from permitido)
    group by 1
  ),
  r as (
    select
      (select coalesce(sum(monto), 0) from pyg where not excluido) as pyg_total,
      (select coalesce(sum(n * coalesce(flete_dev_prom, 0)), 0) from proy) as proyeccion,
      coalesce((select monto from ads), 0) as publicidad,
      coalesce((select total from gastos where tipo = 'apps'), 0) as apps,
      coalesce((select total from gastos where tipo = 'admin'), 0) as admin,
      coalesce((select total from gastos where tipo = 'operativo'), 0) as operativo
  )
  select jsonb_build_object(
    'pyg', coalesce((select jsonb_agg(jsonb_build_object('plataforma', plataforma, 'concepto', concepto, 'monto', monto, 'n', n, 'excluido', excluido) order by orden) from pyg), '[]'::jsonb),
    'pyg_total', r.pyg_total,
    'proyeccion', jsonb_build_object(
      'total', r.proyeccion,
      'n', (select sum(n) from proy),
      'detalle', (select jsonb_agg(jsonb_build_object('plataforma', plataforma, 'n', n, 'flete_dev_prom', flete_dev_prom, 'total', n * coalesce(flete_dev_prom, 0))) from proy where n > 0)),
    'publicidad', (select jsonb_build_object('fuente', fuente, 'total', monto, 'cop', cop, 'dias', dias, 'ultimo', ultimo, 'ultimo_cargado', ultimo_cargado,
                     'cuentas', coalesce((select jsonb_agg(c order by c.cop desc) from ads_cuentas c), '[]'::jsonb)) from ads),
    'gastos', jsonb_build_object(
      'meses', (select jsonb_agg(to_char(mes, 'YYYY-MM')) from meses),
      'apps', jsonb_build_object('total', r.apps, 'detalle', coalesce((select detalle from gastos where tipo = 'apps'), '[]'::jsonb)),
      'admin', jsonb_build_object('total', r.admin, 'detalle', coalesce((select detalle from gastos where tipo = 'admin'), '[]'::jsonb)),
      'operativo', jsonb_build_object('total', r.operativo, 'detalle', coalesce((select detalle from gastos where tipo = 'operativo'), '[]'::jsonb))),
    'utilidad_neta', r.pyg_total - r.proyeccion - r.publicidad - r.apps - r.admin - r.operativo
  )
  from r;
$$;

select public.effi_sync_encolar('remisiones', '2026-08-24'::timestamptz, now());

insert into supabase_migrations.schema_migrations (version, name) values ('20261214140000', 'costo_desde_remision') on conflict do nothing;
