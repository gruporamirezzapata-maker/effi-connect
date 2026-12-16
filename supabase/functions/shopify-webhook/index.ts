// Receptor de webhooks de pedidos de Shopify → shopify_pedidos (sin datos personales).
// URL a registrar en cada tienda (Configuración > Notificaciones > Webhooks, formato JSON):
//   https://<proyecto>.supabase.co/functions/v1/shopify-webhook?cuenta=<SLUG>&marca=ZENIT   (o NOARA)
// Eventos: orders/create, orders/updated, orders/cancelled.
//
// Firma: Shopify firma cada entrega con la clave de la tienda (X-Shopify-Hmac-Sha256 = base64 de HMAC-SHA256 del cuerpo).
// La clave se guarda como secreto de la función: SHOPIFY_WEBHOOK_SECRET_ZENIT / SHOPIFY_WEBHOOK_SECRET_NOARA.
// Sin secreto configurado la marca no se acepta (fail-closed). El cuerpo no se guarda: solo pasa a la RPC, que descarta
// los datos de la clienta.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const MAX_BYTES = 2_000_000;
const CUENTA_RE = /^[A-Z0-9_]{3,32}$/;
const MARCAS = new Set(['ZENIT', 'NOARA', 'KORA']);
const TOPICS = new Set(['orders/create', 'orders/updated', 'orders/cancelled']);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const cab = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' };

async function sb(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...cab, ...(init.headers ?? {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${path.split('?')[0]} HTTP ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export async function firmaShopifyValida(cuerpo: Uint8Array, cabecera: string | null, secreto: string) {
  if (!cabecera) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const firma = new Uint8Array(await crypto.subtle.sign('HMAC', key, cuerpo));
  const esperada = btoa(String.fromCharCode(...firma));
  const dada = cabecera.trim();
  if (esperada.length !== dada.length) return false;
  let diff = 0;
  for (let i = 0; i < esperada.length; i++) diff |= esperada.charCodeAt(i) ^ dada.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const cuenta = (url.searchParams.get('cuenta') || '').toUpperCase();
  const marca = (url.searchParams.get('marca') || '').toUpperCase();
  if (req.method === 'GET') return json(200, { ok: true, servicio: 'shopify-webhook' });
  if (req.method !== 'POST') return json(405, { ok: false, mensaje: 'Solo POST' });
  if (!CUENTA_RE.test(cuenta) || !MARCAS.has(marca)) return json(400, { ok: false, mensaje: 'Faltan ?cuenta= y ?marca=' });

  const secreto = Deno.env.get(`SHOPIFY_WEBHOOK_SECRET_${marca}`);
  if (!secreto) return json(503, { ok: false, mensaje: 'Webhook no configurado' });

  const cuerpo = new Uint8Array(await req.arrayBuffer());
  if (cuerpo.length > MAX_BYTES) return json(413, { ok: false, mensaje: 'Cuerpo demasiado grande' });
  if (!(await firmaShopifyValida(cuerpo, req.headers.get('x-shopify-hmac-sha256'), secreto))) {
    return json(401, { ok: false, mensaje: 'Firma inválida' });
  }

  const topic = (req.headers.get('x-shopify-topic') || '').toLowerCase();
  const webhookId = (req.headers.get('x-shopify-webhook-id') || '').slice(0, 120);
  // Shopify prueba la URL con otros eventos o sin id: se acepta sin guardar nada para que no reintente.
  if (!TOPICS.has(topic) || !webhookId) return json(200, { ok: true, ignorado: true });

  let pedido: Record<string, unknown>;
  try {
    pedido = JSON.parse(new TextDecoder().decode(cuerpo));
  } catch {
    return json(400, { ok: false, mensaje: 'El cuerpo no es JSON' });
  }
  const id = Number(pedido.id);
  if (!Number.isSafeInteger(id)) return json(200, { ok: true, ignorado: true });

  try {
    // Idempotente por id de webhook: un reintento de Shopify no se procesa dos veces.
    const [nuevo] = await sb('shopify_webhook_eventos?on_conflict=webhook_id&select=webhook_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify({ webhook_id: webhookId, cuenta, marca, topic, pedido: id }),
    });
    if (!nuevo) return json(200, { ok: true, duplicado: true });
    await sb('rpc/shopify_upsert_pedido', { method: 'POST', body: JSON.stringify({ p_cuenta: cuenta, p_marca: marca, p: pedido }) });
    return json(200, { ok: true });
  } catch (e) {
    console.error('shopify-webhook', marca, topic, id, e);
    // Se borra el registro para que el reintento de Shopify vuelva a intentarlo.
    await sb(`shopify_webhook_eventos?webhook_id=eq.${encodeURIComponent(webhookId)}`, { method: 'DELETE' }).catch(() => {});
    return json(500, { ok: false, mensaje: 'No se pudo guardar el pedido' });
  }
});
