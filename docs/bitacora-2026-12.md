# Bitácora diciembre 2026 (inmutable: se agregan entradas, no se editan)

## 14 dic — Etapa 1: estados reales de las guías y venta de los pedidos pagados

**Estado: preparado, sin aplicar.** Espera revisión y aprobación de Cristian.

**Hallazgo 1 — estados congelados.** Desde ~1 nov todas las guías nuevas seguían en `est_guia_efficommerce = 1` (Generada) en Supabase. `effi-sync` lee `guia_transporte` por fecha de creación (una sola vez por guía) y `effi_ingest` solo copiaba la fecha del historial, no el estado. El panel marcaba entregada solo la guía con recaudo: los pagados nunca salían entregados, las devoluciones salían en 0 y la proyección de devoluciones trataba todo lo demás como pendiente. Con el historial guardado, noviembre queda en 1.849 entregadas (Effi: 1.847) y 276 devoluciones (Effi: 299); el historial pierde ~2 % de los cambios, por eso se agrega una relectura diaria de las guías.

**Hallazgo 2 — pagados sin venta.** `kpi_utilidad` partía del recaudo del wallet; un pagado solo restaba flete y costo. El valor declarado de la guía no sirve como venta: depende de la transportadora (Coordinadora 100.000, Envía 10.000, Inter = valor a recaudar). Si una guía pagada no tiene remisión cargada, su venta queda en 0 y se cuenta aparte (`pagados.sin_remision`). Noviembre en Effi: 366 remisiones de contado por 43,9 M.

**Decisión (Mano, 14 dic):** la venta de un pedido pagado se reconoce al confirmar el pago. Se toma la fecha de la remisión de contado (la remisión de un pagado se hace con el pago ya verificado).

**Cambios:**
- `20261214120000_estado_guias_desde_historial.sql`: `effi_guias_aplicar_historial`, `effi_ingest` aplica el estado del historial (un estado final que Effi manda en la guía, más reciente que el historial, manda), cron `effi-releer-guias` (45 días, diario 4:10 a. m. Bogotá), reparación de una vez y refresco de resúmenes.
- `20261214130000_venta_pagada.sql`: tabla `effi_remisiones` (sin datos de la clienta), recurso `remisiones` en `effi_ingest`, `kpi_utilidad` con "Venta pagada (anticipada)" y "Devolución de venta pagada", `kpi_despacho` con la venta de la remisión y el bloque `pagados`; carga desde el 24 ago y cron `effi-releer-remisiones`. Firmas sin cambio.
- `supabase/functions/effi-sync`: recurso `remisiones` (`remision_v`).
- Web: "Venta pagada (anticipada)" cuenta como ingreso en el estado de PyG; la tarjeta de venta despachada dice cuántas fueron pagadas.
- Tests: el historial actualiza el estado; una guía releída no vuelve atrás; la remisión pagada suma venta y no guarda datos personales; sin módulo "resumen" no se ve. Se agregó al arnés de PGlite el esquema `supabase_migrations` (las migraciones de nov se registran solas y la suite no corría).

**Orden de despliegue:** 1) migración de estados; 2) Edge Function `effi-sync`; 3) migración de venta pagada; 4) deploy de la web.

**Verificación en producción (pendiente):** estados de noviembre contra el bloque de logística de Effi (±2 %); venta pagada de noviembre contra `remision_v` agrupada por forma de pago (366 / 43,9 M); 10 pagados revisados uno a uno.

## 14 dic — Etapa 1 aplicada y verificada

**Estado: aplicada en producción** con aprobación de Cristian, en el orden previsto: migración de estados → `effi-sync` v4 → migración de venta pagada → merge del PR #1 (deploy de Vercel completado).

**Verificación (noviembre, hora de Bogotá):**
- Venta pagada: `effi_remisiones` da 366 remisiones de contado vigentes por 43.871.342,75, igual a `remision_v` agrupada por forma de pago en Effi. Contraentrega: 1.788 por 213.643.071,90 (Effi: 1.787 por el mismo valor). `kpi_utilidad` muestra "Venta pagada (anticipada)" 43.871.342,75 y "Devolución de venta pagada" −469.700. `pagados.sin_remision` = 0.
- Estados de guía: 1.849 entregadas (Effi 1.847), 298 devoluciones (Effi 299), 20 en tránsito (Effi 19), 10 en oficina (Effi 10). La relectura de 45 días sigue corriendo.
- Remisiones revisadas a mano contra Effi: total, forma de pago y guía coinciden.

**Hallazgo nuevo — costo de mercancía incompleto.** El costo solo sale del wallet ("Compra de mercancía dropshipping a proveedor"), que cubre lo despachado por un proveedor dropshipping, no el inventario propio. Noviembre: 333 de 349 pagados entregados y 224 de 1.500 contraentregas entregadas sin costo. Con la venta pagada ya sumando, la utilidad de noviembre queda inflada por el costo de esos pedidos. La remisión trae `p_costo_promedio_empresa`; en una remisión dropshipping coincide con el wallet. Corrección propuesta en `20261214140000_costo_desde_remision.sql` (sin aplicar, espera aprobación).

## 14 dic — Costo desde la remisión aplicado y verificado

**Estado: aplicada en producción** (`20261214140000_costo_desde_remision.sql`, PR #2) con aprobación de Cristian, después de que verificó contra Effi el costo de 5 artículos propios de Noara (`p_costo_promedio_empresa` por línea = costo real del producto).

**Verificación (noviembre):**
- Remisiones recargadas: 7.703 vigentes, todas con costo (7.525 mayores que 0). Una remisión dropshipping de Zenit: 33.600, igual al cobro del proveedor en el wallet.
- Costo de mercancía vendida en `kpi_utilidad`: de 56,2 M a 79,1 M (1.862 pedidos con costo). Utilidad neta del mes: de 63,7 M a 41,1 M (aún sin gastos fijos ni fee de Solera, que van en la etapa 5).
- `kpi_despacho`: 0 entregadas con costo estimado (antes 557).

## 14 dic — Etapa 2: órdenes de venta en Supabase

**Estado: preparado, sin aplicar.** Espera aprobación de Cristian.

**Por qué:** el estado del pedido antes de la guía (Generada, CONFIRMADO EFFICHAT, MODIFICO, Entregada: catálogo `est_orden_v`) solo existe en la orden de venta, y no estaba en Supabase. Lo necesitan la torre operativa (días en Generada), el cuadre tienda vs Effi (detalle de artículos) y los resultados por marca y canal.

**Cambios:**
- `20261214150000_ordenes_venta.sql`: tabla `effi_ordenes` sin datos de la clienta (ni nombre, documento, teléfono, correo, dirección ni observación); guarda ciudad, centro de costos, tienda, pedido de Shopify, totales, costo, estado, forma de pago, detalle de artículos, remisión y factura ligadas, y etiquetas sacadas de la observación (releasit, cod, addi, bold, sistecredito, dropshipping). `estado_desde` marca cuándo se vio el estado actual: Effi no guarda la hora del cambio de estado. Recurso `ordenes` en `effi_ingest`, carga desde el 24 ago, relectura de 7 días cada 15 min y de 45 días cada día.
- `effi-sync`: recurso `ordenes` (`orden_v`).
- Tests: orden sin datos personales, etiquetas, detalle, `estado_desde` solo cambia con el estado.

**Supuesto:** `estado_desde` tiene precisión de ~15 min y queda vacío en las órdenes de la carga inicial que ya no estaban en Generada.

**Orden de despliegue:** 1) Edge Function `effi-sync`; 2) migración.

**Verificación en producción (pendiente):** órdenes por estado y por mes contra `orden_v` en Effi; 5 órdenes revisadas una a una (estado, total, remisión, artículos).

## 14 dic — Etapa 2 aplicada y verificada

**Estado: aplicada en producción** con aprobación de Cristian: `effi-sync` v5 → `20261214150000_ordenes_venta.sql` → merge del PR #4.

**Verificación:**
- Carga desde el 24 ago: 8.609 órdenes en una corrida de ~2 min.
- Noviembre: 2.386 órdenes, igual que `orden_v` en Effi; MODIFICO 296, igual que Effi. Diciembre vigentes: 99, igual que Effi.
- Orden anulada sin remisión revisada en Effi: estado, total y fecha de anulación coinciden.

**Hallazgos para la etapa 3:**
- En Effi una orden queda **anulada (vigente = 0) al remisionarla**: "vigente" no sirve para saber si se canceló. Cancelada = anulada sin remisión. Las vigentes son las que todavía no se han remisionado.
- El motivo de la anulación está en `observacion_anular` (por ejemplo "Número errado") y lo que pidió la clienta en un MODIFICO está al final de la observación ("CAMBIO CLIENTE: …"). Ninguno de los dos se guarda hoy; hay que decidir cómo traerlos sin datos personales.
- El estado 4 (Entregada) no aparece en ninguna orden desde agosto.

## 16 dic — Etapa 3 (datos): torre operativa

**Estado: preparado, sin aplicar.** Espera aprobación de Cristian. La pantalla va en un PR aparte.

**Diseño aprobado (Mano, 16 dic):** para Daniela y Estefanía. Deciden qué orden atender primero, qué pedidos se caen y por qué, qué despacho está trabado, y atienden de primero los pagados cuya guía cae en novedad o devolución. Quedó bien si los conteos por estado cuadran con Effi, ninguna cancelación queda sin motivo válido y las órdenes con más de 2 días en Generada bajan semana a semana.

**Reglas confirmadas por Mano:** orden anulada sin remisión = cancelación definitiva, con motivo válido; la remisión de reemplazo se crea duplicando la anulada; hay remisiones sin orden (muestras); devolución de un pagado = devolución de venta en Effi y luego reenvío o reembolso; "NTC" = no tiene cobertura.

**Prueba previa (Effi, sin guardar datos):** de 34 remisiones anuladas sin guía en noviembre, 19 tienen reemplazo de la misma clienta a menos de 2,5 min (8 idénticas, 11 con cambios) y 15 son venta perdida. De 830 órdenes canceladas desde septiembre, 186 son "repetido": no son pedidos perdidos y no cuentan en la tasa.

**Cambios (`20261216100000_torre_operativa.sql`):** `effi_texto_seguro` (tapa correos y números largos), `effi_motivo_grupo`; huella de clienta (md5 de cuenta + id interno de Effi), motivo de anulación y grupo en órdenes y remisiones; `dropshipping` en remisiones; `v_remision_reemplazo`; `app_torre_cierres` + `torre_cerrar_alerta`; `torre_operativa(cuenta, días)` con módulo nuevo "torre"; recarga de órdenes y remisiones desde el 24 ago.

**Verificación en producción (pendiente):** motivos por grupo contra la muestra; reemplazos de noviembre = 19; alerta de pagados con el caso PPAL-13067 abierto; cola por estado contra Effi.

## 16 dic — Etapa 3 (datos) aplicada y verificada

**Estado: aplicada en producción** con aprobación de Cristian: `20261216100000_torre_operativa.sql` → merge del PR #6. Recarga desde el 24 ago: 8.775 órdenes y 8.015 remisiones; todas con huella de clienta y todas las anuladas con motivo.

**Verificación:**
- Cola: 93 órdenes vigentes (41 Generada, 36 CONFIRMADO EFFICHAT, 16 MODIFICO) = 93 vigentes en `orden_v` de Effi.
- Remisiones anuladas creadas en noviembre: 25, igual que Effi. La cifra de 34 de la prueba previa mezclaba remisiones de finales de octubre y comienzos de diciembre. De las 25: 12 con reemplazo (3 con total distinto) y 13 sin reemplazo, todas con un motivo que lo explica (falta de producto, sin cobertura, no pagó, cliente cancela).
- Alerta de pagados (90 días): 2 casos abiertos, ambos devolución en Coordinadora; uno es el ya conocido de noviembre y el otro es de octubre (fuera de la ventana de 60 días de la prueba previa).
- Motivos de órdenes canceladas desde septiembre: Sin contacto 384, Cliente cancela 226, Repetido 207, el resto con menos de 10 cada uno.

**Pendiente de ajuste (va con la pantalla):** algunos motivos caen en "Otro" y deberían agruparse: "falta de stock", "faltante", "nttc", "rehecha", "cambio de color", "corrige", pedidos de prueba y "sin información". Los motivos son texto libre y pueden traer nombres de clientas, que la máscara no tapa: solo los ve quien tiene el módulo "torre".

## 16 dic — Etapa 3 (pantalla): Torre operativa

**Estado: preparado, sin aplicar.** Espera aprobación de Cristian.

**Para quién y qué decide:** Daniela y Estefanía. Arriba, los pedidos pagados cuya guía cayó en novedad o devolución (se cierran solos con una remisión nueva para la misma clienta, o a mano con una nota si hubo reembolso). Luego las órdenes sin remisionar de la más vieja a la más nueva (amarillo desde 24 h, rojo desde 48 h), la tasa de cancelación contra la tolerancia (contraentrega 10–15 %, pagados 0–3 %), las cancelaciones por motivo, las remisiones sin guía después del corte, las anuladas sin reemplazo y las remisiones sin orden.

**Quedó bien si:** la cola cuadra con las órdenes vigentes de Effi, no quedan cancelaciones "Sin motivo válido" nuevas y las órdenes de más de 48 h bajan semana a semana.

**Cambios:** módulo "torre" (se asigna en Usuarios y permisos), pantalla `/torre`, componente `torre-operativa.tsx`; migración `20261216110000_motivos_ajuste.sql` con los grupos que caían en "Otro" y el grupo nuevo "Pedido de prueba".

## 16 dic — Etapa 3 (pantalla) aplicada

**Estado: aplicada en producción** con aprobación de Cristian: `20261216110000_motivos_ajuste.sql` → merge del PR #8 (Vercel desplegó `main`).

**Verificación:** desde septiembre, "Otro" bajó de 15 motivos a 1. `torre_operativa` probada con la sesión del dueño: cola 42 Generada / 36 CONFIRMADO / 16 MODIFICO, último corte = 12 m del día hábil anterior, 2 alertas de pagados, 5 remisiones sin guía tras el corte, cancelación contraentrega 5,6 % (30 días).

**Hallazgo:** la tasa de cancelación de pagados salía vacía. En Effi toda orden llega como "Contado a 1 día"; el pago anticipado solo se ve en la pasarela de la observación (Bold, Addi, Sistecrédito) y después en la remisión de contado. Últimos 30 días: 342 órdenes con esas etiquetas, ninguna cancelada. Se corrige en `20261216120000_orden_pagada.sql` (PR aparte, sin aplicar).

## 16 dic — Órdenes pagadas por pasarela aplicada

**Estado: aplicada en producción** con aprobación de Cristian: `20261216120000_orden_pagada.sql` → merge del PR #9.

**Verificación:** tasa de cancelación a 30 días en la torre: pagados 0 % (antes vacía), contraentrega 6,5 % (antes 5,6 %, porque los pagados ya no cuentan en el denominador).

## 16 dic — Etapa 4 (datos): pedidos de Shopify por webhook

**Estado: preparado, sin aplicar.** Espera aprobación de Cristian.

**Para qué:** cuadrar Shopify contra Effi (tolerancia de pérdida 0 %): pedidos de la tienda que no llegaron a Effi y artículos o variantes que no coinciden con la orden.

**Cambios:** `20261216130000_pedidos_shopify.sql` (`shopify_pedidos` sin datos de la clienta, solo ciudad y departamento; `shopify_webhook_eventos` para no procesar dos veces una entrega; `shopify_upsert_pedido`, que no deja que un webhook viejo pise uno más nuevo) y la Edge Function `shopify-webhook`, que valida la firma HMAC con la clave de cada tienda (secretos `SHOPIFY_WEBHOOK_SECRET_ZENIT` y `SHOPIFY_WEBHOOK_SECRET_NOARA`, los pega Cristian) y no guarda el cuerpo.

**Orden:** migración → desplegar `shopify-webhook` (sin JWT: la protege la firma) → Cristian pega las dos claves y crea los webhooks orders/create, orders/updated y orders/cancelled en cada tienda → verificar los primeros pedidos contra Shopify y Effi. La relectura diaria por la API de Shopify va en un bloque aparte.

## 16 dic — Etapa 4: webhooks de Shopify en producción y carga histórica preparada

**Webhooks:** `20261216130000_pedidos_shopify.sql` aplicada y `shopify-webhook` v1 desplegada (sin JWT; la protege la firma). Cristian creó los webhooks en las dos tiendas (API 2026-10) y pegó las claves: la función responde 401 a una firma inválida en ambas marcas (antes 503 sin clave).

**Carga histórica y relectura diaria (preparado, sin aplicar):** `20261216140000_shopify_relectura.sql` (`shopify_upsert_pedidos` en lote, `shopify_sync_corridas`, cron `shopify-releer-diario` a las 4 a. m. de Colombia) y la Edge Function `shopify-sync`. Lee `/orders.json` con los mismos campos del webhook y un token de 24 h por client credentials. Desde el 1 ene 2026 Shopify no deja crear apps personalizadas en el admin: la app se crea en el Dev Dashboard con `read_orders` y `read_all_orders`, y debe estar en la misma organización que la tienda. Carga: desde la primera orden de la cuenta Effi actual (31 mar 2026, tienda Kora), por meses, a pedido de Mano. Se agrega la marca KORA. Las órdenes y remisiones de Effi en Supabase empiezan el 24 ago: hay que recargarlas desde el 30 mar para cuadrar el mismo periodo.

## 17 dic — Etapa 4: cuadre Shopify → Effi aplicado y en la torre

**Relectura y carga:** `20261216140000_shopify_relectura.sql` aplicada; `shopify-sync` desplegada. Cada tienda tiene su app del Dev Dashboard (Noara con credenciales propias, `SHOPIFY_CLIENT_ID_NOARA`). Para leer `/orders.json` la app necesita "datos protegidos de clientes" (nivel 1 + dirección, solo para ciudad y departamento) y, para más de 60 días, una versión nueva con `read_all_orders` y reinstalar. La carga va por tramos de máximo un mes y en serie por marca: un tramo largo pasa el límite de la función y dos en paralelo chocan en la base.

**Resultado (verificado):** Effi recargado desde el 30 mar (4.301 órdenes hasta junio = Effi). Zenit está conectada a esta cuenta desde el 9 abr y Noara desde el 21 jun: lo anterior no cuenta como pérdida. Ninguna orden de Effi queda sin su pedido en Shopify. Hay 49 pedidos contraentrega de Zenit sin orden en Effi; 28 son la prueba de demanda de Blusa Portofino (19–22 sep, sin producto vinculado). Noara: 0. Cuadre de artículos: tallas en pares a propósito (Vera y Zoe SM/LXL) y tres vínculos errados: Vera N Gris Claro M → LXL y Vera N Guayaba XL → XXL (los corrige el equipo en Effi), y Blusa Serena S descontando del artículo M hasta el 10 dic.

**Torre:** `20261217100000_torre_shopify.sql` aplicada (PR 14). `torre_shopify(cuenta, días)` muestra pedidos vivos sin orden en Effi (salen al crearse la orden, al cancelarlos o con la etiqueta `no-effi` en Shopify) y variantes que cambiaron de artículo. Verificado con la sesión del dueño: 49 sin orden y 6 cambios de vínculo (Serena S el 10–11 dic, Alessia L-XL el 15 dic).

## 17 dic — Seguridad: Next.js 16.4.3 → 16.4.6

**Estado: aplicada en producción** con aprobación de Cristian: merge del PR #16 (Vercel desplegó `main`). Solo `package.json` y `pnpm-lock.yaml`, sin cambios funcionales.

**Por qué:** `pnpm audit` marcaba 7 avisos moderados de Next (vulnerables ≤ 16.4.4, corregidos en ≥ 16.4.5): caché de `use cache` cruzada entre usuarios o parámetros, bypass del rechazo de SVG en la optimización de imágenes, cookies HttpOnly expuestas en rutas Edge, inyección de respuestas y envenenamiento de shells de fallback. Se eligió 16.4.6, el último parche de la misma línea (publicado el 9 nov).

**Verificación:** `pnpm check` 125/125 y `next build` local; preview y producción en estado READY, `/login` responde 200 y `/torre` sin sesión redirige a `/login`; sin errores de runtime en Vercel tras el despliegue.

**Pendiente (fuera de este bloque):** `pnpm audit` aún marca `vite` crítico vía `vitest` (solo servidor de desarrollo local, no llega a producción) y `semver` moderado vía `sharp` (solo en build).

## 17 dic — Etapa 5: resultados por marca y P&L con gastos

**Estado: aplicada en producción** con aprobación de Cristian: migración `20261217133230_resultados_y_gastos.sql` (registrada en dos tramos, 20261217133230 y 20261217154110; renombrada porque chocaba con `20261217100000_torre_shopify`) y merge del PR #13.

**Qué quedó:** marca y canal por tienda de Effi (`app_ecommerce_marca`), pauta asignada a marca por reglas sobre la cuenta y la campaña de Meta (`app_publicidad_reglas`; la tienda Zenit pauta en tres cuentas con otros nombres), gastos con categorías que restan o no (`app_gastos`, `app_gastos_fijos` causados por día, `app_gastos_reglas` para clasificar el extracto), `kpi_resultados` y `kpi_utilidad` con el mismo contrato leyendo los gastos nuevos. `/utilidad` pasa a "vivo", solo dueño y socios: resumen, tabla por marca con ROAS, marca × canal × forma de pago, pauta y gastos por categoría, y registro (pegar el extracto desde Excel, a quién se pagó y qué es cada movimiento, fijos y reglas). El detalle de los extractos y los nombres de terceros viven solo en la base.

**No restan en el P&L (evitan doble conteo):** cobros de Meta en el banco (la pauta sale del reporte de Meta), compra de mercancía e insumos (ya en el costo de la remisión), retiros del wallet y recargas de Effi, liquidaciones de pasarelas, retiros de socios, retención en la fuente y desembolsos de crédito.

**Verificación (noviembre, con la sesión del dueño):** venta 223,14 M; costo de mercancía 79,08 M (= etapa 1); pauta 59,54 M, toda asignada (Zenit 45,32 M, Noara 14,22 M); utilidad neta antes de gastos 41,11 M (= valor previo). `pnpm check` 127/127 y `next build`.

**Pendiente:** `app_gastos_mensuales` quedó sin uso; su borrado va en una migración aparte con confirmación. Gastos: cargar los extractos y clasificar los envíos por Llaves (el extracto no trae el destinatario). Convenio 50-50 de Alessia y Aurora: causarlo por día con la fórmula de las liquidaciones (hoy entra como gasto cuando se paga el corte).

## 17 dic — Etapa 5b: convenios de utilidad compartida y tarifa por guía

**Estado: aplicada en producción** con aprobación de Cristian: migración `20261217163755_convenios_y_costo_por_guia.sql` y merge del PR #19.

**Qué quedó:** `app_convenios` causa por día de guía la parte del aliado en productos con utilidad compartida: (recaudo − fletes − costo del producto − alistamiento y servicio por guía − pauta de sus campañas) × reparto + alistamiento. Usa las mismas cifras del wallet que la venta. `app_costos_guia` causa una tarifa por guía generada no anulada con vigencia. Ambos entran a `app_gastos_periodo` (misma firma) y por ahí a `kpi_resultados` y `kpi_utilidad`. `kpi_resultados_convenios` (solo socios) alimenta el panel "Convenios" de `/utilidad`, con un estimado de lo pendiente de girar desde el último corte. El giro real se clasifica como `pago_causado` (no resta). Los aliados y los patrones reales viven solo en la base.

**Verificación:** el cálculo sobre las 108 guías del último corte del convenio da el recaudo y el costo del producto exactos, y los fletes con $26 de diferencia. Noviembre con la sesión del dueño: convenios 1,82 M, tarifa por guía 5,00 M (2.176 guías), utilidad neta 34,28 M (41,11 M − 6,82 M). `pnpm check` 128/128.

**Supuestos:** la tarifa por guía corre desde el 30 mar (inicio de los datos) hasta el 14 dic; desde el 15 dic el operador cobra fee fijo. El corte se liquida por guía liquidada y aquí se causa por día de guía: los totales convergen, los periodos no coinciden uno a uno.

## 21 dic — Segunda cuenta de Effi: activación preparada

**Estado: migración aplicada en producción** con aprobación de Cristian: `20261221215450_activar_segunda_cuenta.sql` (PR #21). La cuenta quedó creada pero inactiva: falta su API key en el Vault.

**Qué cambió:** `effi_activar_cuenta` encola también órdenes y remisiones desde enero de 2025, con las guías primero, y no activa si falta la key o si es la misma de otra cuenta.

**Cuenta nueva:** en su propia sociedad (solo la ve el dueño) y con `recibe_meta = false`, porque el gasto de Meta se asigna por país y con dos tiendas en Colombia se contaría doble.

**Verificación:** el dueño ve las dos cuentas y el socio solo la primera. `pnpm check` 129/129.

**Pendiente:** cargar la historia y cuadrar un mes contra Effi, pauta por cuenta de Meta, Shopify de la nueva marca, y torre y utilidad sumando cuentas.

## 21 dic — Segunda cuenta activa, pauta por cuenta de Meta y espacio de la base

**Estado: aplicada en producción** con aprobación de Cristian: migración `20261221221515_pauta_por_cuenta_y_espacio.sql` (PR #22).

**Qué cambió:** el gasto de una cuenta de Meta se puede asignar entero a una tienda (`meta_cuentas_ads.cuenta`); sin asignar sigue por país. Los socios no ven anuncios de cuentas asignadas a tiendas que no les corresponden. Las relecturas se encolan por cuenta. Limpieza diaria de avisos de webhook procesados (7 días) y de la bitácora de `pg_cron` (3 días).

**Historia de la cuenta nueva:** desde el 1 de abril de 2026, no desde 2025: el plan gratis de Supabase permite 500 MB y la base iba en 356. `effi_activar_cuenta` encola desde enero de 2025: revisar el espacio antes de usarla con otra cuenta.

**Pendiente:** terminar la carga y cuadrar un mes contra Effi, conectar la cuenta de Meta al token del panel, Shopify de la nueva marca, y torre y utilidad sumando cuentas.

## 21 dic — Utilidad suma las cuentas de Effi y torre por secciones

**Estado: aplicada en producción** el 23 dic con aprobación de Cristian (PR #23). Solo web, sin migración.

**Para quién y qué decide:** el dueño ve en `/utilidad` cuánto deja el grupo completo y qué marca lo sostiene, sin sumar a mano dos cuentas. En `/torre`, qué atender primero en cada empresa. Está bien si la suma de las cuentas elegidas es igual a la de cada una por separado y si un socio sigue viendo solo la suya.

**Qué cambió:** las dos pantallas abren con todas las cuentas que el usuario puede ver y dejan elegir cuáles. Utilidad suma solo cuentas de la misma moneda; si una falla, no muestra una suma incompleta. "Sin marca" se separa por cuenta. Los gastos y reglas se editan con una sola cuenta elegida. La torre va en una sección por cuenta, y si no hay Shopify conectado lo dice en vez de mostrar pérdida cero.

**Datos:** marcas por tienda de la cuenta nueva cargadas en `app_ecommerce_marca`. Se releen sus estados de guía desde abril.

**Verificación:** `pnpm check` 135/135.

## 26 dic — Gasto histórico de cuentas de Meta deshabilitadas

**Estado: datos cargados en producción.** Sin migración ni cambio de código.

**Qué cambió:** se cargó con `meta_guardar` el gasto por campaña y día de dos cuentas publicitarias deshabilitadas y de una activa que el token del panel todavía no ve. Se agregó la regla de marca de la segunda cuenta. El token no lee esas cuentas; se leyeron con el conector de Meta usando `time_range`.

**Verificación:** cada campaña cuadra con su total en Meta, cada mes con el total de la cuenta, y `kpi_resultados` devuelve la pauta con su marca.

**Límites:** el explorador de Publicidad no muestra esos anuncios, porque se cargó por campaña y no por anuncio.

## 26 dic — Historia de abril a agosto completa en la primera cuenta

**Estado: datos cargados en producción.** Sin migración ni cambio de código.

**Qué cambió:** se encolaron en `effi_sync_jobs` guías, wallet e historial de estados de abril a agosto, y se corrió `meta-gasto` para abril, mayo y junio. La cuenta publicitaria activa de la segunda cuenta ya la ve el token y se actualiza cada hora.

**Verificación:** las guías vigentes de los cinco meses son iguales a las de Effi; entregadas y devoluciones difieren en pocas guías. La venta de septiembre a noviembre no cambió, ni las alertas de la torre.

**Falla encontrada:** después de la carga, `kpi_resultados` de diciembre pasó de 8 s (el límite de la web) por estadísticas desactualizadas. Se corrigió con `ANALYZE`; hoy responde en menos de 1 s por mes. Después de cada carga histórica hay que correr `ANALYZE` en las tablas de Effi, `app_convenios` y `effi_mv_guia_wallet`.

## 27 dic — Entra una cuenta publicitaria que estaba excluida

**Estado: datos cargados en producción.** Sin migración ni cambio de código. Aprobado por el dueño.

**Qué cambió:** se quitó la marca `excluir` a una cuenta publicitaria cuya marca sí vendió en este Effi, se corrió `meta-gasto` de abril a septiembre y se agregó su regla de marca. La tienda de esa marca está desactivada: sus ventas quedan solo por Effi, sin cuadre contra Shopify.

**Verificación:** cada mes cuadra con el total de Meta, con diferencias de centenas de pesos por gasto sin país, y la utilidad baja exactamente en ese gasto.

## 27 dic — Costo definido por el dueño en Utilidad

**Estado: aplicado y en producción.** Migración `20261227182944` aprobada por el dueño; costos cargados en la base.

**Qué cambia:** `kpi_resultados` puede usar un costo por artículo (`app_costos_articulo`) en vez del costo promedio de Effi, que en la segunda cuenta no refleja lo que costó la mercancía. La cuenta sin lista no cambia. Misma firma: la web no se toca.

**Límites:** las remisiones creadas sin orden no traen artículos y siguen con el costo de Effi. Las demás pantallas que muestran costo también usan el de Effi.

## 27 dic — Reparto de una cuenta con inventario ajeno

**Estado: aplicado y en producción** (PR #25). Migración `20261227183147` aprobada por el dueño.

**Qué cambia:** Utilidad muestra, para la cuenta marcada con `inventario_de` e `inventario_desde`, cuánto es de los dueños del inventario (costo recuperado) y cuánto de la sociedad (utilidad). Es acumulado por año: arranca en `inventario_desde` y después cada 1 de enero. Si el año da pérdida, la asume el inventario.

**Para quién:** el dueño y los socios con acceso a esa cuenta. **Decisión:** cuánto girar a cada parte.

## 27 dic — Gastos compartidos entre cuentas

**Estado: aplicado y en producción** (PR #26). Migración `20261227183654` aprobada por el dueño. Verificado: en cada mes la parte de las dos cuentas suma el gasto completo y un usuario del panel ya no puede llamar las funciones internas.

**Qué cambia:** un gasto fijo puede tener `comparte_con`. La otra cuenta asume cada mes su porcentaje de las guías no anuladas y la cuenta del gasto resta solo el resto, así que la suma no cambia. La tarifa por guía del operador se carga directo en cada cuenta (`app_costos_guia`), sin migración.

**Permisos:** cinco funciones internas de gastos dejaron de ser ejecutables por usuarios del panel. No revisaban quién preguntaba y permitían leer gastos y nómina sin acceso a Utilidad.

## 27 dic — Conectar otra tienda de Shopify sin tocar el código

**Estado: aplicado y en producción** (PR #27). Migración `20261227191526` y `shopify-sync` v8, aprobadas por el dueño. La relectura de las dos tiendas actuales corrió sin errores con la versión nueva. La tienda nueva quedó cargada desde el 1 de abril y cuadrada contra Effi: toda orden de Effi de esa tienda tiene su pedido en Shopify, y los pocos pedidos vivos sin orden ya salen en la torre. Algunos pedidos se parten en varias órdenes de Effi (una por parte del pedido): no son duplicados.

**Qué cambia:** la marca de `shopify_pedidos` deja de ser una lista fija; es el nombre de la tienda en Effi en mayúsculas. `shopify-sync` relee a diario toda marca que tenga `SHOPIFY_SHOP_<MARCA>` y pedidos cargados, aunque no tenga webhooks.

**Límite:** una tienda sin webhooks se actualiza una vez al día (4 a. m. de Colombia), no al instante.
