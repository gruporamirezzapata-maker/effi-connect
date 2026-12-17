-- Etapa 5: resultados por marca, canal y forma de pago, y P&L en tiempo real con gastos.
-- Versión 20261217133230: así quedó registrada en Supabase (el segundo tramo, kpi_utilidad, como 20261217154110). Se renombró
-- porque chocaba con 20261217100000_torre_shopify.
--
-- 1. Marca y canal salen de la tienda de Effi (ecommerce de la remisión), no del nombre de la cuenta de Meta.
-- 2. La pauta se asigna a marca y canal por reglas sobre el nombre de la campaña (las cuentas de Meta mezclan marcas).
-- 3. Gastos: un movimiento por línea (a mano, del extracto o pago de un fijo) y gastos fijos que se causan por día,
--    para ver el mes en vivo. Las categorías dicen si restan en el P&L: los cobros de Meta en el banco, la compra de
--    mercancía, los traslados del wallet, la plata de ventas que liquidan las pasarelas, los retiros de socios y la
--    retención en la fuente no restan (ya están contados en otra parte o no son gasto).
-- 4. kpi_utilidad lee los gastos nuevos y conserva su contrato (apps / admin / operativo) más el detalle por categoría.
-- Nada de esto guarda datos de clientes; el detalle de los extractos vive solo en la base y lo ven dueño y socios.

-- ---------------------------------------------------------------- marca y canal por tienda de Effi
create table public.app_ecommerce_marca (
  cuenta text not null references public.effi_accounts (slug),
  ecommerce integer not null,
  marca text not null,
  canal text not null check (canal in ('tienda', 'whatsapp')),
  primary key (cuenta, ecommerce)
);
comment on table public.app_ecommerce_marca is 'Marca y canal de cada tienda (ecommerce) de Effi. Sin fila: la remisión cuenta como "Sin marca".';

insert into public.app_ecommerce_marca (cuenta, ecommerce, marca, canal)
select distinct on (cuenta, ecommerce) cuenta, ecommerce,
  case when nombre_ecommerce ~* 'zenit' then 'Zenit' when nombre_ecommerce ~* 'noara' then 'Noara'
       when nombre_ecommerce ~* 'kora' then 'Kora' else initcap(nombre_ecommerce) end,
  case when nombre_ecommerce ~* 'lucid' then 'whatsapp' else 'tienda' end
from public.effi_remisiones
where ecommerce is not null and nombre_ecommerce is not null
order by cuenta, ecommerce, fecha_trans desc;

-- ---------------------------------------------------------------- reglas de pauta por campaña
create table public.app_publicidad_reglas (
  id bigint generated always as identity primary key,
  cuenta text not null references public.effi_accounts (slug),
  prioridad integer not null default 100,
  cuenta_ads_patron text,          -- expresión regular sobre el nombre de la cuenta de Meta (vacía = cualquiera)
  campana_patron text,             -- expresión regular sobre el nombre de la campaña (vacía = cualquiera)
  marca text not null,
  canal text check (canal in ('tienda', 'whatsapp')),
  creado_en timestamptz not null default now()
);
comment on table public.app_publicidad_reglas is 'Asigna la pauta de cada campaña a marca y canal. Gana la regla de menor prioridad que coincida; sin regla queda "Sin asignar".';

create function public.app_publicidad_regla(p_cuenta text, p_cuenta_ads text, p_campana text)
returns table (marca text, canal text) language sql stable security definer set search_path = '' as $$
  select r.marca, r.canal from public.app_publicidad_reglas r
  where r.cuenta = p_cuenta
    and (r.cuenta_ads_patron is null or p_cuenta_ads ~* r.cuenta_ads_patron)
    and (r.campana_patron is null or p_campana ~* r.campana_patron)
  order by r.prioridad, r.id limit 1;
$$;
revoke all on function public.app_publicidad_regla(text, text, text) from public, anon;

-- Pauta inicial (Mano, 17 dic): la tienda Zenit pauta en las cuentas "Noara", "Kora Contraentrega 1" y "Zenit 2"
-- (suspendida en abril); Noara solo en "Cuenta Noara 2". El canal (tienda o WhatsApp) se agrega por campaña.
insert into public.app_publicidad_reglas (cuenta, prioridad, cuenta_ads_patron, marca)
select a.slug, x.prioridad, x.patron, x.marca
from public.effi_accounts a
cross join (values (10, '^Cuenta Noara 2$', 'Noara'), (20, '^Noara$', 'Zenit'), (20, '^Kora Contraentrega', 'Zenit'), (20, '^Zenit', 'Zenit')) as x (prioridad, patron, marca)
where a.slug = 'GRUPO_RZ_CO';

-- ---------------------------------------------------------------- gastos
create table public.app_gastos_categorias (
  codigo text primary key,
  nombre text not null,
  resta boolean not null,           -- true: es gasto del P&L. false: se registra para cuadrar el extracto, no resta.
  tipo text check (tipo in ('apps', 'admin', 'operativo')),  -- agrupación heredada de kpi_utilidad
  orden integer not null
);
insert into public.app_gastos_categorias (codigo, nombre, resta, tipo, orden) values
  ('operacion',     'Operación logística',              true,  'operativo', 1),
  ('personal',      'Personal',                         true,  'admin',     2),
  ('software',      'Software y aplicaciones',          true,  'apps',      3),
  ('servicios',     'Servicios profesionales',          true,  'admin',     4),
  ('banco',         'Banco: comisiones y 4x1000',       true,  'admin',     5),
  ('financieros',   'Intereses y costos de crédito',    true,  'admin',     6),
  ('otros_gastos',  'Otros gastos',                     true,  'operativo', 7),
  ('pauta_banco',   'Pago de pauta (ya en Publicidad)', false, null,        20),
  ('mercancia',     'Compra de mercancía (ya en costo)',false, null,        21),
  ('traslado',      'Traslado entre cuentas o wallet',  false, null,        22),
  ('ingreso_venta', 'Liquidación de ventas (pasarelas)',false, null,        23),
  ('socios',        'Retiro o aporte de socios',        false, null,        24),
  ('anticipo',      'Retención o anticipo de impuestos',false, null,        25),
  ('credito',       'Desembolso o abono a capital',     false, null,        26),
  ('sin_clasificar','Sin clasificar',                   false, null,        99);

create table public.app_gastos_fijos (
  id bigint generated always as identity primary key,
  cuenta text not null references public.effi_accounts (slug),
  concepto text not null,
  categoria text not null references public.app_gastos_categorias (codigo),
  monto_mensual numeric not null check (monto_mensual >= 0),
  marca text,                       -- vacía = compartido entre marcas
  desde date not null,
  hasta date,
  check (hasta is null or hasta >= desde)
);
comment on table public.app_gastos_fijos is 'Gastos que se causan por día (monto del mes / días del mes): fee de operación, nómina, contador. Su pago en el extracto se marca con gasto_fijo para no restarlo dos veces.';

create table public.app_gastos (
  id bigint generated always as identity primary key,
  cuenta text not null references public.effi_accounts (slug),
  fecha date not null,
  categoria text not null references public.app_gastos_categorias (codigo),
  concepto text not null,
  monto numeric not null,           -- positivo = salida de plata; negativo = entrada (reembolsos, liquidaciones)
  marca text,
  origen text not null check (origen in ('manual', 'extracto')),
  ref text,                         -- huella de la línea del extracto (para no cargarla dos veces)
  gasto_fijo bigint references public.app_gastos_fijos (id) on delete set null,
  medio text,                       -- cuenta o tarjeta de donde salió (el extracto de cada cuenta se importa por separado)
  tercero text,                     -- a quién se le pagó o quién consignó (lo escribe el dueño)
  nota text,                        -- qué es el movimiento (lo escribe el dueño)
  creado_en timestamptz not null default now(),
  unique (cuenta, ref)
);
create index app_gastos_cuenta_fecha on public.app_gastos (cuenta, fecha);
comment on table public.app_gastos is 'Movimientos de gasto. Resta en el P&L si su categoría resta y no es el pago de un gasto fijo (ese ya se causa por día).';

create table public.app_gastos_reglas (
  id bigint generated always as identity primary key,
  cuenta text not null references public.effi_accounts (slug),
  prioridad integer not null default 100,
  patron text not null,             -- expresión regular sobre la descripción del extracto
  categoria text not null references public.app_gastos_categorias (codigo),
  concepto text,                    -- vacío = la descripción
  gasto_fijo bigint references public.app_gastos_fijos (id) on delete set null
);
comment on table public.app_gastos_reglas is 'Clasifican las líneas del extracto al importarlo. Gana la de menor prioridad que coincida.';

-- Reglas genéricas (sin datos de la empresa): el resto las agrega el dueño en el panel.
insert into public.app_gastos_reglas (cuenta, prioridad, patron, categoria, concepto)
select a.slug, x.prioridad, x.patron, x.categoria, x.concepto
from public.effi_accounts a
cross join (values
  (10, '^GMF',                         'banco',         '4x1000'),
  (10, '^COMISI[OÓ]N',                 'banco',         'Comisión bancaria'),
  (20, 'FACEBK|FACEBOOK|META ADS',     'pauta_banco',   'Pago de Meta'),
  (30, 'OPENAI|ANTHROPIC|N8N|CAPCUT|MAGNIFIC|MICROSOFT|SHOPIFY|LUCID|GOOGLE', 'software', null),
  (40, 'EFFICOMMERCE',                 'traslado',      'Retiro de wallet Effi'),
  (40, 'TRANSFERENCIA BOLD',           'ingreso_venta', 'Liquidación Bold'),
  (40, 'SISTECREDITO|ADDI',            'ingreso_venta', 'Liquidación pasarela de crédito'),
  (50, 'RETENCI[OÓ]N',                 'anticipo',      'Retención en la fuente')
) as x (prioridad, patron, categoria, concepto)
where a.tipo = 'tienda';

-- Lectura: dueño y socios de la cuenta. Escritura: solo el dueño.
create function public.app_es_socio_de(p_cuenta text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_cuenta = any (public.app_cuentas_visibles('resumen'))
    and exists (select 1 from public.app_usuarios u where u.user_id = (select auth.uid()) and u.activo and u.rol in ('owner', 'socio'));
$$;
revoke all on function public.app_es_socio_de(text) from public, anon;
grant execute on function public.app_es_socio_de(text) to authenticated, service_role;

do $$
declare t text;
begin
  foreach t in array array['app_ecommerce_marca', 'app_publicidad_reglas', 'app_gastos_fijos', 'app_gastos', 'app_gastos_reglas'] loop
    execute format('alter table public.%I enable row level security', t);
    -- La condición del dueño va primero y no lee la tabla (INSERT … RETURNING).
    execute format('create policy %I on public.%I for select to authenticated using ((select public.app_es_owner()) or public.app_es_socio_de(cuenta))', t || '_leer', t);
    execute format('create policy %I on public.%I for all to authenticated using ((select public.app_es_owner())) with check ((select public.app_es_owner()))', t || '_dueno', t);
  end loop;
end $$;
alter table public.app_gastos_categorias enable row level security;
create policy app_gastos_categorias_leer on public.app_gastos_categorias for select to authenticated using (true);

-- Causación diaria de los gastos fijos entre dos fechas.
create function public.app_gastos_fijos_causados(p_cuenta text, p_desde date, p_hasta date)
returns table (id bigint, concepto text, categoria text, marca text, monto numeric)
language sql stable security definer set search_path = '' as $$
  select f.id, f.concepto, f.categoria, f.marca,
    sum(f.monto_mensual / extract(day from (date_trunc('month', d) + interval '1 month - 1 day'))::numeric)
  from public.app_gastos_fijos f
  cross join lateral generate_series(greatest(p_desde, f.desde), least(p_hasta, coalesce(f.hasta, p_hasta)), interval '1 day') d
  where f.cuenta = p_cuenta
  group by 1, 2, 3, 4;
$$;
revoke all on function public.app_gastos_fijos_causados(text, date, date) from public, anon;

-- Gastos que restan en un rango: movimientos (sin los pagos de fijos) más fijos causados.
create function public.app_gastos_periodo(p_cuenta text, p_desde date, p_hasta date)
returns table (categoria text, concepto text, marca text, origen text, monto numeric, n bigint)
language sql stable security definer set search_path = '' as $$
  select g.categoria, g.concepto, g.marca, g.origen, sum(g.monto), count(*)
  from public.app_gastos g join public.app_gastos_categorias c on c.codigo = g.categoria and c.resta
  where g.cuenta = p_cuenta and g.fecha between p_desde and p_hasta and g.gasto_fijo is null
  group by 1, 2, 3, 4
  union all
  select f.categoria, f.concepto, f.marca, 'fijo', f.monto, null
  from public.app_gastos_fijos_causados(p_cuenta, p_desde, p_hasta) f join public.app_gastos_categorias c on c.codigo = f.categoria and c.resta
  where f.monto <> 0;
$$;
revoke all on function public.app_gastos_periodo(text, date, date) from public, anon;

-- ---------------------------------------------------------------- resultados por marca, canal y forma de pago
-- Mismas reglas de venta y costo que kpi_utilidad: contraentrega por recaudo de la guía (día de la guía), pagados por
-- el total de la remisión de contado (día de la remisión), costo del wallet o de la remisión.
create function public.kpi_resultados(p_cuenta text, p_desde date, p_hasta date)
returns jsonb language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with permitido as (select public.app_es_socio_de(p_cuenta) as ok),
  g as (
    select coalesce(m.marca, 'Sin marca') as marca, coalesce(m.canal, 'tienda') as canal,
      case when rm.pagada then 'pagado' else 'contraentrega' end as forma,
      v.estado_u, coalesce(w.recaudo, 0) as venta,
      case when coalesce(w.costo, 0) > 0 then w.costo
           when coalesce(w.recaudo, 0) <> 0 then coalesce(rm.costo, 0) else 0 end as costo,
      coalesce(w.flete, 0) as flete, coalesce(w.flete_dev, 0) as flete_dev,
      coalesce(w.fulfillment, 0) + coalesce(w.x4, 0) as otros_costos,
      coalesce(w.indemnizacion, 0) + coalesce(w.credito_revertido, 0) + coalesce(w.debito_revertido, 0) + coalesce(w.otros, 0) as otros_ingresos,
      not v.anulada and v.estado_u in ('PENDIENTE', 'EN_TRANSITO', 'NOVEDAD', 'EN_OFICINA') as pendiente
    from public.v_guias v
    left join public.effi_mv_guia_wallet w on w.cuenta = v.cuenta and w.guia = v.guia
    left join public.effi_remisiones rm on rm.cuenta = v.cuenta and rm.empresa = v.empresa
      and rm.sucursal = v.sucursal_ref and rm.id = v.id_ref and v.t_trans_ref = 4
    left join public.app_ecommerce_marca m on m.cuenta = rm.cuenta and m.ecommerce = rm.ecommerce
    where v.cuenta = p_cuenta and (select ok from permitido)
      and v.fecha_trans >= p_desde::timestamptz - interval '1 day' and v.fecha_trans < p_hasta::timestamptz + interval '2 days'
      and v.fecha_local between p_desde and p_hasta
  ),
  pag as (
    select coalesce(m.marca, 'Sin marca') as marca, coalesce(m.canal, 'tienda') as canal, 'pagado' as forma,
      r.total - coalesce(r.devolucion, 0) as venta,
      case when coalesce(w.costo, 0) > 0 then 0
           else coalesce(r.costo, 0) * (1 - least(coalesce(r.devolucion, 0) / nullif(r.total, 0), 1)) end as costo
    from public.effi_remisiones r
    join public.effi_accounts a on a.slug = r.cuenta
    left join public.effi_mv_guia_wallet w on w.cuenta = r.cuenta and w.guia = r.guia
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
revoke all on function public.kpi_resultados(text, date, date) from public, anon;
grant execute on function public.kpi_resultados(text, date, date) to authenticated;

-- ---------------------------------------------------------------- kpi_utilidad: gastos desde las tablas nuevas
-- Mismo contrato. 'apps' / 'admin' / 'operativo' agrupan las categorías por su tipo; el detalle trae categoría y origen.
create or replace function public.app_gastos_por_tipo(p_cuenta text, p_desde date, p_hasta date)
returns table (tipo text, total numeric, detalle jsonb)
language sql stable security definer set search_path = '' as $$
  select c.tipo, sum(g.monto),
    jsonb_agg(jsonb_build_object('mes', to_char(p_desde, 'YYYY-MM'), 'concepto', g.concepto, 'monto', g.monto,
      'categoria', g.categoria, 'origen', g.origen) order by g.monto desc)
  from public.app_gastos_periodo(p_cuenta, p_desde, p_hasta) g
  join public.app_gastos_categorias c on c.codigo = g.categoria
  group by 1;
$$;
revoke all on function public.app_gastos_por_tipo(text, date, date) from public, anon;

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
    -- Con "resumen" se ven los totales; el detalle (nómina, fee, proveedores) solo dueño y socios.
    select tipo, total, case when public.app_es_socio_de(p_cuenta) then detalle else '[]'::jsonb end as detalle
    from public.app_gastos_por_tipo(p_cuenta, p_desde, p_hasta) where (select ok from permitido)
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

-- app_gastos_mensuales queda sin uso (vacía); se elimina en una migración aparte con confirmación.

insert into supabase_migrations.schema_migrations (version, name) values ('20261217133230', 'resultados_y_gastos') on conflict do nothing;
