-- El estado de las guías se quedaba congelado en "Generada" (desde ~1 nov 2026).
--
-- Causa: effi-sync trae guia_transporte por fecha de creación, así que cada guía se lee una sola vez, recién creada.
-- El historial de estados (hist_est_guia_transporte) sí llega cada minuto, pero effi_ingest solo copiaba la fecha del
-- último cambio a effi_guias, no el estado. Resultado: entregadas sin recaudo (pagos anticipados) nunca salían
-- entregadas, las devoluciones salían en 0 y la proyección de devoluciones trataba todo como pendiente.
--
-- Arreglo:
--   1. effi_guias_aplicar_historial: copia a effi_guias el último estado del historial (guía inicial y adicional).
--   2. effi_ingest lo llama con las guías de cada lote de historial.
--   3. Cada día se releen las guías de los últimos 45 días (el historial pierde ~2 % de los cambios).
--   4. Se corre una vez sobre todo el historial guardado y se recalculan los resúmenes.
-- No le pide nada a Effi: el historial ya está en effi_guia_estados.

create or replace function public.effi_guias_aplicar_historial(p_cuenta text, p_ids bigint[] default null)
returns int language plpgsql security definer set search_path = '' as $$
declare n int := 0; m int := 0;
begin
  -- Guía inicial: último cambio por guía (a igual fecha, el código de estado más alto, que es el más avanzado).
  with ult as (
    select distinct on (e.empresa, e.sucursal, e.id_guia)
      e.empresa, e.sucursal, e.id_guia, e.fecha_hist_est, e.est_guia_new, e.estado_new,
      e.est_guia_new_efficommerce, e.estado_new_efficommerce
    from public.effi_guia_estados e
    where e.cuenta = p_cuenta and e.guia_inicial_adicional is not false
      and (p_ids is null or e.id_guia = any (p_ids))
    order by e.empresa, e.sucursal, e.id_guia, e.fecha_hist_est desc, e.est_guia_new_efficommerce desc nulls last
  )
  update public.effi_guias g set
    est_guia_efficommerce = coalesce(u.est_guia_new_efficommerce, g.est_guia_efficommerce),
    estado_efficommerce = coalesce(u.estado_new_efficommerce, g.estado_efficommerce),
    est_guia = coalesce(u.est_guia_new, g.est_guia),
    estado = coalesce(u.estado_new, g.estado),
    -- Entregada (4) o devuelta (5): la fecha del cambio es la del estado final (si Effi ya la mandó para ese estado, se deja).
    fecha_estado_final = case when u.est_guia_new_efficommerce in (4, 5)
                                   and (g.fecha_estado_final is null or g.est_guia_efficommerce is distinct from u.est_guia_new_efficommerce)
                              then u.fecha_hist_est else g.fecha_estado_final end,
    ultimo_cambio_estado = greatest(g.ultimo_cambio_estado, u.fecha_hist_est),
    actualizado_en = now()
  from ult u
  where g.cuenta = p_cuenta and g.empresa = u.empresa and g.sucursal = u.sucursal and g.id = u.id_guia
    -- Al historial se le escapan cambios (~2 %): un estado final que Effi mandó en la guía, con fecha igual o posterior
    -- al último cambio del historial, manda sobre el historial.
    and not coalesce(g.est_guia_efficommerce in (4, 5) and g.fecha_estado_final >= u.fecha_hist_est, false)
    and (g.est_guia_efficommerce is distinct from coalesce(u.est_guia_new_efficommerce, g.est_guia_efficommerce)
         or g.est_guia is distinct from coalesce(u.est_guia_new, g.est_guia)
         or g.ultimo_cambio_estado is distinct from greatest(g.ultimo_cambio_estado, u.fecha_hist_est));
  get diagnostics n = row_count;

  -- Guía adicional (reenvío o devolución con guía propia).
  with ult as (
    select distinct on (e.empresa, e.sucursal, e.id_guia)
      e.empresa, e.sucursal, e.id_guia, e.fecha_hist_est, e.est_guia_new_efficommerce, e.estado_new_efficommerce
    from public.effi_guia_estados e
    where e.cuenta = p_cuenta and e.guia_inicial_adicional is false
      and (p_ids is null or e.id_guia = any (p_ids))
    order by e.empresa, e.sucursal, e.id_guia, e.fecha_hist_est desc, e.est_guia_new_efficommerce desc nulls last
  )
  update public.effi_guias g set
    est_guia_adicional_efficommerce = coalesce(u.est_guia_new_efficommerce, g.est_guia_adicional_efficommerce),
    estado_adicional_efficommerce = coalesce(u.estado_new_efficommerce, g.estado_adicional_efficommerce),
    fecha_estado_final_guia_adicional = case when u.est_guia_new_efficommerce in (4, 5)
                                             then coalesce(g.fecha_estado_final_guia_adicional, u.fecha_hist_est)
                                             else g.fecha_estado_final_guia_adicional end,
    actualizado_en = now()
  from ult u
  where g.cuenta = p_cuenta and g.empresa = u.empresa and g.sucursal = u.sucursal and g.id = u.id_guia
    and g.est_guia_adicional_efficommerce is distinct from coalesce(u.est_guia_new_efficommerce, g.est_guia_adicional_efficommerce);
  get diagnostics m = row_count;

  return n + m;
end $$;
revoke all on function public.effi_guias_aplicar_historial(text, bigint[]) from public, anon, authenticated;
grant execute on function public.effi_guias_aplicar_historial(text, bigint[]) to service_role;

-- effi_ingest: igual que antes, salvo que el lote de historial ahora aplica el estado (no solo la fecha).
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

  if p_recurso = 'hist' and v_empresa is null then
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

-- Relectura diaria de las guías de los últimos 45 días (4:10 a. m. de Bogotá): trae el estado que Effi tiene en la guía
-- y tapa los cambios que el historial no trajo. Usa la cola de cargas de effi-sync (unas 40 consultas por cuenta).
select cron.schedule('effi-releer-guias', '10 9 * * *', $c$
  select public.effi_sync_encolar('guias', now() - interval '45 days', now());
$c$);

-- Reparación de una sola vez: todas las cuentas, con el historial ya guardado.
select public.effi_guias_aplicar_historial(slug) from public.effi_accounts;

-- Los resúmenes guardan el estado calculado: se recalculan ya.
refresh materialized view public.effi_mv_dia;
refresh materialized view public.effi_mv_dia_dim;
refresh materialized view public.effi_mv_ciudad;

insert into supabase_migrations.schema_migrations (version, name) values ('20261214120000', 'estado_guias_desde_historial') on conflict do nothing;
