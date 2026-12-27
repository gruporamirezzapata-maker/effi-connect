-- Costo por artículo definido por el dueño.
--
-- En una cuenta el costo promedio de Effi no refleja lo que costó la mercancía. Con esta lista, kpi_resultados usa el
-- costo definido (cantidad × costo de cada artículo de la orden) en vez del costo de la remisión. Las cuentas sin lista
-- no cambian, y el costo cobrado en el wallet sigue mandando. Los costos reales se cargan en la base, no aquí (repo público).

create table public.app_costos_articulo (
  cuenta text not null references public.effi_accounts (slug),
  articulo bigint not null,             -- id del artículo en esa cuenta de Effi
  costo numeric not null check (costo >= 0),
  actualizado_en timestamptz not null default now(),
  primary key (cuenta, articulo)
);
comment on table public.app_costos_articulo is 'Costo por artículo definido por el dueño. Reemplaza el costo de Effi en kpi_resultados.';
alter table public.app_costos_articulo enable row level security;
-- La condición del dueño va primero y no lee la tabla (INSERT … RETURNING).
create policy app_costos_articulo_leer on public.app_costos_articulo for select to authenticated
  using ((select public.app_es_owner()) or public.app_es_socio_de(cuenta));
create policy app_costos_articulo_dueno on public.app_costos_articulo for all to authenticated
  using ((select public.app_es_owner())) with check ((select public.app_es_owner()));

-- Misma firma y mismas claves; solo cambia de dónde sale el costo.
create or replace function public.kpi_resultados(p_cuenta text, p_desde date, p_hasta date)
returns jsonb language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with permitido as (select public.app_es_socio_de(p_cuenta) as ok),
  -- Costo definido por el dueño, por remisión. Solo si la orden trae algún artículo de la lista; los demás artículos
  -- de esa orden van a su costo de Effi. Sin lista para la cuenta no se lee ninguna orden.
  cd as (
    select o.sucursal_remision_v as sucursal, o.id_remision_v as id,
      sum((d->>'cantidad')::numeric * coalesce(ca.costo, (d->>'costo')::numeric, 0)) as costo
    from public.effi_ordenes o
    cross join lateral jsonb_array_elements(coalesce(o.detalles, '[]'::jsonb)) d
    left join public.app_costos_articulo ca on ca.cuenta = o.cuenta and ca.articulo::text = d->>'articulo'
    where o.cuenta = p_cuenta and o.id_remision_v is not null and (select ok from permitido)
      and (select exists (select 1 from public.app_costos_articulo x where x.cuenta = p_cuenta))
    group by 1, 2
    having bool_or(ca.costo is not null)
  ),
  g as (
    select coalesce(m.marca, 'Sin marca') as marca, coalesce(m.canal, 'tienda') as canal,
      case when rm.pagada then 'pagado' else 'contraentrega' end as forma,
      v.estado_u, coalesce(w.recaudo, 0) as venta,
      case when coalesce(w.costo, 0) > 0 then w.costo
           when coalesce(w.recaudo, 0) <> 0 then coalesce(cd.costo, rm.costo, 0) else 0 end as costo,
      coalesce(w.flete, 0) as flete, coalesce(w.flete_dev, 0) as flete_dev,
      coalesce(w.fulfillment, 0) + coalesce(w.x4, 0) as otros_costos,
      coalesce(w.indemnizacion, 0) + coalesce(w.credito_revertido, 0) + coalesce(w.debito_revertido, 0) + coalesce(w.otros, 0) as otros_ingresos,
      not v.anulada and v.estado_u in ('PENDIENTE', 'EN_TRANSITO', 'NOVEDAD', 'EN_OFICINA') as pendiente
    from public.v_guias v
    left join public.effi_mv_guia_wallet w on w.cuenta = v.cuenta and w.guia = v.guia
    left join public.effi_remisiones rm on rm.cuenta = v.cuenta and rm.empresa = v.empresa
      and rm.sucursal = v.sucursal_ref and rm.id = v.id_ref and v.t_trans_ref = 4
    left join cd on cd.sucursal = rm.sucursal and cd.id = rm.id
    left join public.app_ecommerce_marca m on m.cuenta = rm.cuenta and m.ecommerce = rm.ecommerce
    where v.cuenta = p_cuenta and (select ok from permitido)
      and v.fecha_trans >= p_desde::timestamptz - interval '1 day' and v.fecha_trans < p_hasta::timestamptz + interval '2 days'
      and v.fecha_local between p_desde and p_hasta
  ),
  pag as (
    select coalesce(m.marca, 'Sin marca') as marca, coalesce(m.canal, 'tienda') as canal, 'pagado' as forma,
      r.total - coalesce(r.devolucion, 0) as venta,
      case when coalesce(w.costo, 0) > 0 then 0
           else coalesce(cd.costo, r.costo, 0) * (1 - least(coalesce(r.devolucion, 0) / nullif(r.total, 0), 1)) end as costo
    from public.effi_remisiones r
    join public.effi_accounts a on a.slug = r.cuenta
    left join public.effi_mv_guia_wallet w on w.cuenta = r.cuenta and w.guia = r.guia
    left join cd on cd.sucursal = r.sucursal and cd.id = r.id
    left join public.app_ecommerce_marca m on m.cuenta = r.cuenta and m.ecommerce = r.ecommerce
    where r.cuenta = p_cuenta and (select ok from permitido) and r.pagada and r.vigente is not false
      and r.fecha_trans >= p_desde::timestamptz - interval '1 day' and r.fecha_trans < p_hasta::timestamptz + interval '2 days'
      and (r.fecha_trans + make_interval(mins => a.tz_offset_min))::date between p_desde and p_hasta
  ),
  dev_prom as (
    select avg(flete_dev) as v from public.effi_mv_guia_wallet where cuenta = p_cuenta and flete_dev > 0
  ),
  filas as (
    select marca, canal, forma,
      count(*) as guias,
      count(*) filter (where estado_u = 'ENTREGADO') as entregadas,
      count(*) filter (where estado_u = 'DEVOLUCION') as devueltas,
      count(*) filter (where pendiente) as pendientes,
      sum(venta) as venta, sum(costo) as costo, sum(flete) as flete, sum(flete_dev) as flete_dev,
      sum(otros_costos) as otros_costos, sum(otros_ingresos) as otros_ingresos,
      0::bigint as pagados, 0::numeric as venta_pagada, 0::numeric as costo_pagado
    from g group by 1, 2, 3
    union all
    select marca, canal, forma, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, count(*), sum(venta), sum(costo)
    from pag group by 1, 2, 3
  ),
  ventas as (
    select marca, canal, forma,
      sum(guias) as guias, sum(entregadas) as entregadas, sum(devueltas) as devueltas, sum(pendientes) as pendientes,
      sum(pagados) as remisiones_pagadas,
      sum(venta) + sum(venta_pagada) as venta,
      sum(costo) + sum(costo_pagado) as costo,
      sum(flete) as flete, sum(flete_dev) as flete_dev, sum(otros_costos) as otros_costos, sum(otros_ingresos) as otros_ingresos,
      sum(pendientes) * coalesce((select v from dev_prom), 0) as proyeccion_dev
    from filas group by 1, 2, 3
  ),
  pauta as (
    select coalesce(x.marca, 'Sin asignar') as marca, x.canal, sum(x.local) as monto, sum(x.monto_cop) as cop,
      jsonb_agg(jsonb_build_object('cuenta_ads', x.cuenta_ads, 'campana', x.campana, 'monto', x.local) order by x.local desc) as campanas
    from (
      select c.cuenta_ads, c.campana, r.marca, r.canal, sum(c.monto_cop) as monto_cop,
        sum(coalesce(public.app_cop_a_local_dia(c.cuenta, c.monto_cop, c.fecha), c.monto_cop)) as local
      from public.app_publicidad_campanas c
      left join lateral public.app_publicidad_regla(c.cuenta, c.cuenta_ads, c.campana) r on true
      where c.cuenta = p_cuenta and (select ok from permitido) and c.fecha between p_desde and p_hasta
      group by 1, 2, 3, 4
    ) x group by 1, 2
  ),
  gastos as (
    select * from public.app_gastos_periodo(p_cuenta, p_desde, p_hasta) where (select ok from permitido)
  )
  select jsonb_build_object(
    'desde', p_desde, 'hasta', p_hasta,
    'ventas', coalesce((select jsonb_agg(to_jsonb(v) order by v.venta desc) from ventas v), '[]'::jsonb),
    'pauta', coalesce((select jsonb_agg(to_jsonb(p) - 'campanas' || jsonb_build_object('campanas', p.campanas) order by p.monto desc) from pauta p), '[]'::jsonb),
    'pauta_ultimo_dia', (select max(fecha) from public.app_publicidad_campanas where cuenta = p_cuenta and (select ok from permitido)),
    'gastos', coalesce((
      select jsonb_agg(jsonb_build_object('categoria', g.categoria, 'nombre', c.nombre, 'concepto', g.concepto, 'marca', g.marca,
        'origen', g.origen, 'monto', g.monto, 'n', g.n) order by c.orden, g.monto desc)
      from gastos g join public.app_gastos_categorias c on c.codigo = g.categoria), '[]'::jsonb),
    'sin_clasificar', (select jsonb_build_object('n', count(*), 'monto', coalesce(sum(monto), 0)) from public.app_gastos
      where cuenta = p_cuenta and (select ok from permitido) and categoria = 'sin_clasificar' and fecha between p_desde and p_hasta),
    'flete_dev_prom', (select v from dev_prom)
  );
$$;
