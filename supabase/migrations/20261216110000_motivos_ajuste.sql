-- Etapa 3: ajuste de los grupos de motivo después de verlos en producción (16 dic 2026).
-- Caían en "Otro" y tienen grupo: "falta de stock", "faltante", "nttc", "rehecha"/"rehacer", "cambio de color",
-- "clienta corrige", "en vez de", "por dirección", pedidos de prueba y "sin información" o un número tapado.
-- Nuevo grupo "Pedido de prueba": no es venta perdida.

create or replace function public.effi_motivo_grupo(p text) returns text
language sql immutable set search_path = '' as $$
  select case
    when length(regexp_replace(regexp_replace(m, '\[(numero|correo)\]', '', 'g'), '[^a-zñ]', '', 'g')) < 3
      or m ~ '^\s*(sin informacion|no aplica|ninguno)\s*\.?$' then 'Sin motivo válido'
    when m ~ 'prueba' then 'Pedido de prueba'
    when m ~ 'shopify|desde la tienda' then 'Cancelado en la tienda'
    when m ~ 'repetid|rpetid|duplicad|ya remisionad' then 'Repetido'
    when m ~ '(^|[^a-z])nt+c([^a-z]|$)|cobertura|fuera de servicio' then 'Sin cobertura'
    when m ~ 'falta de? ?producto|falta d eproducto|falta de stock|faltante|sin inventario|agotad|sin stock' then 'Falta de producto'
    when m ~ 'no contesta|sin resp|sin reps|sin respu|numero errado|no confirm|no responde' then 'Sin contacto'
    when m ~ 'no pag|no realizo pago' then 'No pagó'
    when m ~ 'no hizo|no haber hecho|no reconoce|no realizo ningun' then 'No reconoce el pedido'
    when m ~ 'pagado por anticipado|se reemplaza|se rehace|rehech|rehacer|cambio de pedido|cambio de color|cambio de talla|corrige|en vez de' then 'Se rehace'
    when m ~ 'error|bot sum|se crea de nuevo|direccion' then 'Error en el pedido'
    when m ~ 'futuro|viaj' then 'Compra a futuro o viaje'
    when m ~ 'competencia' then 'Competencia'
    when m ~ 'cancel|cacnel|desist|no interesad|no lo quiere|ya no|no concretad|no le gusta|no ocupo' then 'Cliente cancela'
    else 'Otro' end
  from (select lower(translate(coalesce(p, ''), 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) as m) s;
$$;

-- Las columnas generadas se recalculan al actualizar la fila.
update public.effi_ordenes set observacion_anular = observacion_anular where motivo_grupo is not null;
update public.effi_remisiones set observacion_anular = observacion_anular where motivo_grupo is not null;

insert into supabase_migrations.schema_migrations (version, name) values ('20261216110000', 'motivos_ajuste') on conflict do nothing;
