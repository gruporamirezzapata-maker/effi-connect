-- Conectar una segunda empresa de Effi al mismo panel. effi_activar_cuenta es anterior a las órdenes y remisiones
-- (etapas 1 y 2): una cuenta activada con ella quedaba sin historia de ventas pagadas, costo ni torre operativa.
-- Cambios (misma firma):
--   1. Encola también 'ordenes' y 'remisiones' desde enero de 2025.
--   2. No activa si falta la API key en el Vault o si es la misma key de otra cuenta (duplicaría todos los datos).
-- No crea cuentas ni toca datos: solo reemplaza la función.
create or replace function public.effi_activar_cuenta(p_slug text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_key text;
begin
  if not exists (select 1 from public.effi_accounts where slug = p_slug) then
    raise exception 'Cuenta desconocida: %', p_slug;
  end if;
  select btrim(decrypted_secret) into v_key from vault.decrypted_secrets where name = 'effi_api_key_' || p_slug;
  if coalesce(length(v_key), 0) < 20 then
    raise exception 'Falta la API key de % en el Vault (secreto effi_api_key_%)', p_slug, p_slug;
  end if;
  if exists (select 1 from public.effi_accounts a join vault.decrypted_secrets s on s.name = 'effi_api_key_' || a.slug
             where a.slug <> p_slug and btrim(s.decrypted_secret) = v_key) then
    raise exception 'La API key de % es la misma de otra cuenta: debe ser la de su propia empresa en Effi', p_slug;
  end if;

  update public.effi_accounts set activa = true where slug = p_slug;

  -- Las guías van primero: de ellas sale el empresa_id que necesitan el historial, las remisiones y las órdenes.
  insert into public.effi_sync_jobs (cuenta, recurso, desde_utc, hasta_utc, avance_utc)
  select p_slug, r.recurso, r.desde, now(), r.desde
  from (values
    (1, 'guias', '2025-01-01'::timestamptz),
    (2, 'ordenes', '2025-01-01'::timestamptz),
    (3, 'remisiones', '2025-01-01'::timestamptz),
    (4, 'wallet', '2025-01-01'::timestamptz),
    (5, 'novedades_2', now() - interval '90 days'),
    (6, 'novedades_1', now() - interval '30 days'),
    (7, 'hist', now() - interval '60 days')
  ) as r(orden, recurso, desde)
  where not exists (select 1 from public.effi_sync_jobs j where j.cuenta = p_slug and j.recurso = r.recurso and j.estado = 'pendiente')
  order by r.orden;

  insert into public.auto_config (cuenta, modo, centro_normal, centro_recuperado, cortes)
  values (p_slug, 'vigilar', 1, 1, '{}')
  on conflict (cuenta) do nothing;
end $$;
revoke all on function public.effi_activar_cuenta(text) from public, anon, authenticated;
grant execute on function public.effi_activar_cuenta(text) to service_role;
