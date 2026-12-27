-- Gasto fijo que comparten dos cuentas de Effi (p. ej. nómina u operador que atienden los pedidos de ambas).
--
-- La cuenta de 'comparte_con' asume cada mes su porcentaje de las guías generadas no anuladas de las dos, y la cuenta del
-- gasto resta solo el resto: la suma sigue siendo el monto completo. En el mes en curso el porcentaje usa las guías que
-- van. Un mes sin guías queda entero en la cuenta del gasto.

alter table public.app_gastos_fijos
  add column comparte_con text references public.effi_accounts (slug),
  add constraint app_gastos_fijos_comparte check (comparte_con <> cuenta);
comment on column public.app_gastos_fijos.comparte_con is 'Otra cuenta que asume parte del gasto, según su porcentaje de las guías del mes.';

-- Misma firma. Devuelve la parte de p_cuenta: de sus gastos y de los que otra cuenta comparte con ella.
create or replace function public.app_gastos_fijos_causados(p_cuenta text, p_desde date, p_hasta date)
returns table (id bigint, concepto text, categoria text, marca text, monto numeric)
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with causado as (
    select f.id, f.cuenta, f.comparte_con, f.concepto, f.categoria, f.marca, date_trunc('month', d)::date as mes,
      sum(f.monto_mensual / extract(day from (date_trunc('month', d) + interval '1 month - 1 day'))::numeric) as monto
    from public.app_gastos_fijos f
    cross join lateral generate_series(greatest(p_desde, f.desde), least(p_hasta, coalesce(f.hasta, p_hasta)), interval '1 day') d
    where f.cuenta = p_cuenta or f.comparte_con = p_cuenta
    group by 1, 2, 3, 4, 5, 6, 7
  ),
  parte as (
    select x.cuenta, x.comparte_con, x.mes,
      coalesce(count(*) filter (where v.cuenta = x.comparte_con)::numeric / nullif(count(v.guia), 0), 0) as p
    from (select distinct c.cuenta, c.comparte_con, c.mes from causado c where c.comparte_con is not null) x
    left join public.v_guias v on v.cuenta in (x.cuenta, x.comparte_con) and not v.anulada
      and v.fecha_trans >= x.mes::timestamptz - interval '1 day'
      and v.fecha_trans < (x.mes + interval '1 month')::timestamptz + interval '1 day'
      and v.fecha_local >= x.mes and v.fecha_local < (x.mes + interval '1 month')::date
    group by 1, 2, 3
  )
  select c.id, c.concepto, c.categoria, case when c.cuenta = p_cuenta then c.marca end,
    sum(c.monto * case when c.comparte_con is null then 1 when c.cuenta = p_cuenta then 1 - p.p else p.p end)
  from causado c
  left join parte p on p.cuenta = c.cuenta and p.comparte_con = c.comparte_con and p.mes = c.mes
  group by 1, 2, 3, 4;
$$;

-- Estas funciones no revisan quién pregunta: son piezas de kpi_* (que sí lo hacen y corren como dueño de la base).
-- Un usuario del panel sin acceso a Utilidad podía llamarlas directo y ver gastos y nómina.
revoke all on function public.app_gastos_fijos_causados(text, date, date) from public, anon, authenticated;
revoke all on function public.app_costos_guia_periodo(text, date, date) from public, anon, authenticated;
revoke all on function public.app_convenios_periodo(text, date, date) from public, anon, authenticated;
revoke all on function public.app_gastos_periodo(text, date, date) from public, anon, authenticated;
revoke all on function public.app_gastos_por_tipo(text, date, date) from public, anon, authenticated;
