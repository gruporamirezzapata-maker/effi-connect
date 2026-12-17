-- Etapa 4 (cierre): cuadre Shopify → Effi en la torre operativa.
--
-- torre_shopify(cuenta, días) devuelve, para quien tenga el módulo "torre":
--   1. sin_orden: pedidos de Shopify vivos (no cancelados ni de prueba), con más de 2 h, que no tienen orden en Effi.
--      Cuenta desde que la tienda se conectó a la cuenta de Effi (primera orden de ese ecommerce): lo anterior no es pérdida.
--      Sale de la lista cuando la orden aparece en Effi, el pedido se cancela en Shopify o se etiqueta "no-effi" en Shopify
--      (pruebas de demanda sin producto vinculado, como la Blusa Portofino del 19–22 sep: no son pérdida).
--   2. cambios_vinculo: variantes de Shopify que en los últimos N días empezaron a descontar otro artículo de Effi
--      (alguien cambió el vínculo de la integración). Avisa para confirmar que fue a propósito.
--   3. resumen por marca en la ventana: pedidos Shopify, con orden en Effi, sin orden.
-- El emparejamiento de línea Shopify ↔ detalle Effi es por texto "Título (Variante)", que es como la integración
-- escribe la descripción del detalle.
-- No toca torre_operativa: la web la llama aparte.

create function public.torre_shopify(p_cuenta text, p_dias int default 30) returns jsonb
language sql stable security definer set search_path = '' set timezone = 'UTC' as $$
  with permitido as (select p_cuenta = any (public.app_cuentas_visibles_en(array['torre']::text[])) as ok),
  conexion as (
    select upper(o.nombre_ecommerce) as marca, min(o.fecha_trans) as desde
    from public.effi_ordenes o where o.cuenta = p_cuenta and (select ok from permitido) group by 1
  ),
  vivos as (
    select p.*, exists (select 1 from public.effi_ordenes o where o.cuenta = p.cuenta and o.id_venta_ecommerce = p.id::text) as en_effi
    from public.shopify_pedidos p
    join conexion c on c.marca = p.marca and p.creado_en >= c.desde
    where p.cuenta = p_cuenta and (select ok from permitido) and p.cancelado_en is null and not p.prueba
      and not ('no-effi' = any (p.etiquetas))
      and p.creado_en < now() - interval '2 hours'
  ),
  lineas as (
    select p.marca, (l ->> 'variante') as variante, l ->> 'titulo' || coalesce(' (' || nullif(l ->> 'variante_titulo', 'Default Title') || ')', '') as texto,
      (d ->> 'articulo') as articulo, p.creado_en
    from public.shopify_pedidos p
    join public.effi_ordenes o on o.cuenta = p.cuenta and o.id_venta_ecommerce = p.id::text
    cross join lateral jsonb_array_elements(p.lineas) l
    join lateral jsonb_array_elements(o.detalles) d
      on lower(btrim(d ->> 'descripcion')) = lower(btrim(l ->> 'titulo' || coalesce(' (' || nullif(l ->> 'variante_titulo', 'Default Title') || ')', '')))
    where p.cuenta = p_cuenta and (select ok from permitido) and p.creado_en > now() - make_interval(days => p_dias + 60)
  ),
  secuencia as (
    select l.*, lag(l.articulo) over (partition by l.marca, l.variante order by l.creado_en) as articulo_antes from lineas l
  ),
  cambios as (
    select marca, variante, max(texto) as variante_texto, articulo_antes, articulo as articulo_ahora, min(creado_en) as desde
    from secuencia
    where articulo_antes is not null and articulo_antes <> articulo and creado_en > now() - make_interval(days => p_dias)
    group by marca, variante, articulo_antes, articulo
  )
  select jsonb_build_object(
    'generado', now(),
    'dias', p_dias,
    'sin_orden', coalesce((select jsonb_agg(x order by x.creado) from (
      select v.marca, v.name as pedido, v.creado_en as creado, v.total, v.pasarelas[1] as pasarela, v.estado_financiero,
             floor(extract(epoch from now() - v.creado_en) / 86400)::int as dias
      from vivos v where not v.en_effi) x), '[]'::jsonb),
    'cambios_vinculo', coalesce((select jsonb_agg(c order by c.desde desc) from cambios c), '[]'::jsonb),
    'resumen', coalesce((select jsonb_agg(x order by x.marca) from (
      select marca, count(*) as pedidos, count(*) filter (where en_effi) as en_effi, count(*) filter (where not en_effi) as sin_orden
      from vivos where creado_en > now() - make_interval(days => p_dias) group by 1) x), '[]'::jsonb)
  )
  where (select ok from permitido);
$$;
revoke all on function public.torre_shopify(text, int) from public, anon;
grant execute on function public.torre_shopify(text, int) to authenticated;

create index if not exists effi_ordenes_venta_ecommerce on public.effi_ordenes (cuenta, id_venta_ecommerce);

insert into supabase_migrations.schema_migrations (version, name) values ('20261217100000', 'torre_shopify') on conflict do nothing;
