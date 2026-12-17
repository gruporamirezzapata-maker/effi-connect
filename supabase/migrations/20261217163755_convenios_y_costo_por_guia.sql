-- Etapa 5b: convenios de utilidad compartida y costos por guía.
--
-- Convenio: un producto que un aliado pone a costo en Effi y cuya utilidad se reparte (p. ej. 50-50). La parte del aliado
-- se causa en el P&L por el día de la guía, con las mismas cifras del wallet que usa la venta:
--   utilidad = recaudo − (fletes + flete de devolución + 4x1000 + fulfillment) − costo del producto
--              − alistamiento × guías − servicio × guías − pauta de las campañas del producto
--   gasto    = utilidad × reparto + alistamiento × guías
-- El giro real al aliado se clasifica en el extracto como 'pago_causado' (no resta) para no contarlo dos veces.
--
-- Costo por guía: tarifa por guía generada no anulada con vigencia (p. ej. un operador que cobraba por guía antes de
-- pasar a fee fijo). Va a gastos con origen 'por_guia'.
--
-- Nombres de aliados y patrones reales se cargan en la base, no en este archivo (repo público).

insert into public.app_gastos_categorias (codigo, nombre, resta, tipo, orden) values
  ('pago_causado', 'Pago de costo ya causado (convenio o tarifa por guía)', false, null, 27)
on conflict (codigo) do nothing;

create table public.app_convenios (
  id bigint generated always as identity primary key,
  cuenta text not null references public.effi_accounts (slug),
  nombre text not null,
  patron_articulo text not null,        -- regex (sin mayúsculas) sobre la descripción del artículo en la orden
  patron_campana text,                  -- regex (sin mayúsculas) sobre el nombre de la campaña de Meta
  reparto numeric not null default 0.5 check (reparto between 0 and 1),  -- parte del aliado sobre la utilidad
  alistamiento_guia numeric not null default 0 check (alistamiento_guia >= 0),  -- se le paga al aliado por guía
  servicio_guia numeric not null default 0 check (servicio_guia >= 0),          -- se descuenta de la utilidad por guía
  categoria text not null default 'otros_gastos' references public.app_gastos_categorias (codigo),
  desde date not null,
  hasta date,
  liquidado_hasta date,                 -- último día cubierto por un corte ya girado
  check (hasta is null or hasta >= desde)
);
comment on table public.app_convenios is 'Productos con utilidad compartida con un aliado. La parte del aliado se causa por día de guía.';

create table public.app_costos_guia (
  id bigint generated always as identity primary key,
  cuenta text not null references public.effi_accounts (slug),
  concepto text not null,
  categoria text not null references public.app_gastos_categorias (codigo),
  monto_guia numeric not null check (monto_guia >= 0),
  desde date not null,
  hasta date,
  check (hasta is null or hasta >= desde)
);
comment on table public.app_costos_guia is 'Tarifa por guía generada no anulada, con vigencia.';

do $$
declare t text;
begin
  foreach t in array array['app_convenios', 'app_costos_guia'] loop
    execute format('alter table public.%I enable row level security', t);
    -- La condición del dueño va primero y no lee la tabla (INSERT … RETURNING).
    execute format('create policy %I on public.%I for select to authenticated using ((select public.app_es_owner()) or public.app_es_socio_de(cuenta))', t || '_leer', t);
    execute format('create policy %I on public.%I for all to authenticated using ((select public.app_es_owner())) with check ((select public.app_es_owner()))', t || '_dueno', t);
  end loop;
end $$;

-- ---------------------------------------------------------------- convenio por periodo
create function public.app_convenios_periodo(p_cuenta text, p_desde date, p_hasta date)
returns table (id bigint, nombre text, categoria text, guias bigint, entregadas bigint, recaudo numeric, fletes numeric,
  costo numeric, alistamiento numeric, servicio numeric, pauta numeric, utilidad numeric, participacion numeric, total numeric)
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with cv as (
    select c.*, greatest(p_desde, c.desde) as d1, least(p_hasta, coalesce(c.hasta, p_hasta)) as d2
    from public.app_convenios c where c.cuenta = p_cuenta
  ),
  gu as (
    select cv.id, v.guia,
      coalesce(w.recaudo, 0) as recaudo,
      coalesce(w.flete, 0) + coalesce(w.flete_dev, 0) + coalesce(w.x4, 0) + coalesce(w.fulfillment, 0) as fletes,
      case when coalesce(w.costo, 0) > 0 then w.costo
           when coalesce(w.recaudo, 0) <> 0 then coalesce(rm.costo, 0) else 0 end as costo
    from cv
    join public.v_guias v on v.cuenta = cv.cuenta and v.t_trans_ref = 4 and not v.anulada
      and v.fecha_trans >= cv.d1::timestamptz - interval '1 day' and v.fecha_trans < cv.d2::timestamptz + interval '2 days'
      and v.fecha_local between cv.d1 and cv.d2
    join public.effi_remisiones rm on rm.cuenta = v.cuenta and rm.empresa = v.empresa and rm.sucursal = v.sucursal_ref and rm.id = v.id_ref
    join public.effi_ordenes o on o.cuenta = rm.cuenta and o.sucursal_remision_v = rm.sucursal and o.id_remision_v = rm.id
    left join public.effi_mv_guia_wallet w on w.cuenta = v.cuenta and w.guia = v.guia
    where cv.d1 <= cv.d2
      and exists (select 1 from jsonb_array_elements(coalesce(o.detalles, '[]'::jsonb)) d
                  where lower(d->>'descripcion') ~ cv.patron_articulo)
  ),
  pau as (
    select cv.id, sum(coalesce(public.app_cop_a_local_dia(c.cuenta, c.monto_cop, c.fecha), c.monto_cop)) as pauta
    from cv join public.app_publicidad_campanas c on c.cuenta = cv.cuenta and c.fecha between cv.d1 and cv.d2
      and cv.patron_campana is not null and lower(c.campana) ~ cv.patron_campana
    group by 1
  ),
  x as (
    select cv.id, cv.nombre, cv.categoria, cv.reparto, cv.alistamiento_guia, cv.servicio_guia,
      count(gu.guia) as guias, count(gu.guia) filter (where gu.recaudo <> 0) as entregadas,
      coalesce(sum(gu.recaudo), 0) as recaudo, coalesce(sum(gu.fletes), 0) as fletes, coalesce(sum(gu.costo), 0) as costo,
      coalesce((select pauta from pau where pau.id = cv.id), 0) as pauta
    from cv left join gu on gu.id = cv.id
    where cv.d1 <= cv.d2
    group by 1, 2, 3, 4, 5, 6
  )
  select id, nombre, categoria, guias, entregadas, recaudo, fletes, costo,
    guias * alistamiento_guia, guias * servicio_guia, pauta,
    recaudo - fletes - costo - guias * (alistamiento_guia + servicio_guia) - pauta,
    (recaudo - fletes - costo - guias * (alistamiento_guia + servicio_guia) - pauta) * reparto,
    (recaudo - fletes - costo - guias * (alistamiento_guia + servicio_guia) - pauta) * reparto + guias * alistamiento_guia
  from x;
$$;
revoke all on function public.app_convenios_periodo(text, date, date) from public, anon;

create function public.app_costos_guia_periodo(p_cuenta text, p_desde date, p_hasta date)
returns table (id bigint, concepto text, categoria text, guias bigint, monto numeric)
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  select c.id, c.concepto, c.categoria, count(v.guia), count(v.guia) * c.monto_guia
  from public.app_costos_guia c
  join public.v_guias v on v.cuenta = c.cuenta and not v.anulada
    and v.fecha_trans >= greatest(p_desde, c.desde)::timestamptz - interval '1 day'
    and v.fecha_trans < least(p_hasta, coalesce(c.hasta, p_hasta))::timestamptz + interval '2 days'
    and v.fecha_local between greatest(p_desde, c.desde) and least(p_hasta, coalesce(c.hasta, p_hasta))
  where c.cuenta = p_cuenta
  group by c.id, c.concepto, c.categoria, c.monto_guia;
$$;
revoke all on function public.app_costos_guia_periodo(text, date, date) from public, anon;

-- Gastos que restan: movimientos (sin pagos de fijos) + fijos causados + costos por guía + convenios. Misma firma.
create or replace function public.app_gastos_periodo(p_cuenta text, p_desde date, p_hasta date)
returns table (categoria text, concepto text, marca text, origen text, monto numeric, n bigint)
language sql stable security definer set search_path = '' as $$
  select g.categoria, g.concepto, g.marca, g.origen, sum(g.monto), count(*)
  from public.app_gastos g join public.app_gastos_categorias c on c.codigo = g.categoria and c.resta
  where g.cuenta = p_cuenta and g.fecha between p_desde and p_hasta and g.gasto_fijo is null
  group by 1, 2, 3, 4
  union all
  select f.categoria, f.concepto, f.marca, 'fijo', f.monto, null
  from public.app_gastos_fijos_causados(p_cuenta, p_desde, p_hasta) f join public.app_gastos_categorias c on c.codigo = f.categoria and c.resta
  where f.monto <> 0
  union all
  select k.categoria, k.concepto, null, 'por_guia', k.monto, k.guias
  from public.app_costos_guia_periodo(p_cuenta, p_desde, p_hasta) k join public.app_gastos_categorias c on c.codigo = k.categoria and c.resta
  where k.monto <> 0
  union all
  select k.categoria, k.nombre, null, 'convenio', k.total, k.guias
  from public.app_convenios_periodo(p_cuenta, p_desde, p_hasta) k join public.app_gastos_categorias c on c.codigo = k.categoria and c.resta
  where k.total <> 0;
$$;

-- kpi_resultados: misma firma y mismas claves; agrega 'convenios' con el detalle y lo pendiente de girar desde el último corte.
create or replace function public.kpi_resultados_convenios(p_cuenta text, p_desde date, p_hasta date)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(k) || jsonb_build_object(
      'liquidado_hasta', c.liquidado_hasta,
      'pendiente_giro', (select p.total from public.app_convenios_periodo(p_cuenta, c.liquidado_hasta + 1, current_date) p where p.id = c.id))
    order by k.nombre), '[]'::jsonb)
  from public.app_convenios_periodo(p_cuenta, p_desde, p_hasta) k
  join public.app_convenios c on c.id = k.id
  where public.app_es_socio_de(p_cuenta);
$$;
revoke all on function public.kpi_resultados_convenios(text, date, date) from public, anon;
grant execute on function public.kpi_resultados_convenios(text, date, date) to authenticated;
