// Carga y relectura de pedidos de Shopify por la Admin API → shopify_pedidos (misma RPC que el webhook, sin PII).
//
// POST /functions/v1/shopify-sync?dias=3                        (cabecera x-sync-token) relectura diaria:
//      pedidos ACTUALIZADOS en los últimos N días, para cada marca con SHOPIFY_SHOP_<MARCA> y al menos un pedido cargado.
// POST /functions/v1/shopify-sync?cuenta=<SLUG>&marca=ZENIT&desde=2026-09-01&hasta=2026-09-30   carga histórica:
//      pedidos CREADOS en el rango (por meses, para no pasar el límite de tiempo de la función).
//
// Token: client credentials (app del Dev Dashboard en la misma organización que la tienda), dura 24 h.
// Marca nueva: secretos + carga histórica; no hace falta tocar el código ni registrar webhooks.
// Secretos: SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET (o *_<MARCA> si cada tienda tiene su app), SHOPIFY_SHOP_<MARCA>.

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const API = '2026-10';
const MARCA_RE = /^[A-Z0-9]{2,24}$/;
const marcasConTienda = () => Object.entries(Deno.env.toObject())
  .filter(([k, v]) => k.startsWith('SHOPIFY_SHOP_') && v).map(([k]) => k.slice('SHOPIFY_SHOP_'.length)).filter((m) => MARCA_RE.test(m));
const CUENTA_RE = /^[A-Z0-9_]{3,32}$/;
// Solo los campos que guarda shopify_upsert_pedido (la dirección llega, pero solo se guardan ciudad y departamento).
const CAMPOS = ['id', 'name', 'created_at', 'updated_at', 'cancelled_at', 'cancel_reason', 'financial_status', 'fulfillment_status',
  'payment_gateway_names', 'source_name', 'tags', 'currency', 'subtotal_price', 'total_discounts', 'total_shipping_price_set',
  'total_price', 'shipping_address', 'test', 'line_items'].join(',');

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const cab = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sb(path: string, init: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...cab, ...(init.headers ?? {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${path.split('?')[0]} HTTP ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const rpc = (fn: string, args: Record<string, unknown> = {}) => sb(`rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });

const env = (nombre: string, marca: string) => Deno.env.get(`${nombre}_${marca}`) || Deno.env.get(nombre) || '';

async function token(tienda: string, marca: string) {
  const res = await fetch(`https://${tienda}.myshopify.com/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env('SHOPIFY_CLIENT_ID', marca), client_secret: env('SHOPIFY_CLIENT_SECRET', marca) }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`token ${marca} HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body.access_token as string;
}

// Lee todas las páginas (250 por página) siguiendo el encabezado Link; respeta el límite de 2 llamadas por segundo.
async function leer(cuenta: string, marca: string, campo: 'created_at_min' | 'updated_at_min', desde: string, hasta?: string) {
  const tienda = Deno.env.get(`SHOPIFY_SHOP_${marca}`);
  if (!tienda || !/^[a-z0-9-]+$/.test(tienda)) throw new Error(`falta SHOPIFY_SHOP_${marca}`);
  const tk = await token(tienda, marca);
  let url: string | null = `https://${tienda}.myshopify.com/admin/api/${API}/orders.json?` +
    new URLSearchParams({ status: 'any', limit: '250', [campo]: desde, fields: CAMPOS, ...(hasta ? { created_at_max: hasta } : {}) });
  let n = 0;
  while (url) {
    const res = await fetch(url, { headers: { 'X-Shopify-Access-Token': tk } });
    if (res.status === 429) { await sleep(2000); continue; }
    if (!res.ok) throw new Error(`orders ${marca} HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const { orders } = await res.json();
    if (orders?.length) n += await rpc('shopify_upsert_pedidos', { p_cuenta: cuenta, p_marca: marca, p: orders });
    const link = res.headers.get('link') || '';
    url = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
    await sleep(600);
  }
  return n;
}

async function correr(cuenta: string, marca: string, campo: 'created_at_min' | 'updated_at_min', desde: string, hasta?: string) {
  const [c] = await sb('shopify_sync_corridas?select=id', {
    method: 'POST', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ cuenta, marca, desde, campo }),
  });
  try {
    const n = await leer(cuenta, marca, campo, desde, hasta);
    await sb(`shopify_sync_corridas?id=eq.${c.id}`, { method: 'PATCH', body: JSON.stringify({ pedidos: n, fin: new Date().toISOString() }) });
    return { cuenta, marca, pedidos: n };
  } catch (e) {
    await sb(`shopify_sync_corridas?id=eq.${c.id}`, { method: 'PATCH', body: JSON.stringify({ error: String(e).slice(0, 500), fin: new Date().toISOString() }) });
    return { cuenta, marca, error: String(e).slice(0, 200) };
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { ok: false, mensaje: 'Solo POST' });
  const tk = req.headers.get('x-sync-token') || '';
  if (!tk || !(await rpc('effi_check_sync_token', { p_token: tk }))) return json(401, { ok: false, mensaje: 'Token inválido' });

  const p = new URL(req.url).searchParams;
  const cuenta = (p.get('cuenta') || '').toUpperCase();
  const marca = (p.get('marca') || '').toUpperCase();
  const desde = p.get('desde');
  const hasta = p.get('hasta');
  let trabajos: { cuenta: string; marca: string; campo: 'created_at_min' | 'updated_at_min'; desde: string; hasta?: string }[];
  if (desde) {
    const fecha = /^\d{4}-\d{2}-\d{2}$/;
    if (!CUENTA_RE.test(cuenta) || !MARCA_RE.test(marca) || !fecha.test(desde) || (hasta && !fecha.test(hasta))) {
      return json(400, { ok: false, mensaje: 'Carga: ?cuenta=&marca=&desde=AAAA-MM-DD[&hasta=AAAA-MM-DD]' });
    }
    trabajos = [{ cuenta, marca, campo: 'created_at_min', desde: `${desde}T00:00:00-05:00`, hasta: hasta ? `${hasta}T23:59:59-05:00` : undefined }];
  } else {
    const dias = Math.min(Math.max(Number(p.get('dias') || 3), 1), 30);
    const desdeR = new Date(Date.now() - dias * 86_400_000).toISOString();
    trabajos = [];
    for (const m of marcasConTienda()) {
      const [x] = await sb(`shopify_pedidos?marca=eq.${m}&select=cuenta&order=creado_en.desc&limit=1`);
      if (x) trabajos.push({ cuenta: x.cuenta, marca: m, campo: 'updated_at_min', desde: desdeR });
    }
  }
  // @ts-ignore EdgeRuntime existe en Supabase Edge Functions
  EdgeRuntime.waitUntil(Promise.all(trabajos.map((t) => correr(t.cuenta, t.marca, t.campo, t.desde, t.hasta))).then((r) => console.log('shopify-sync', JSON.stringify(r))));
  return json(202, { ok: true, trabajos: trabajos.map((t) => `${t.cuenta}/${t.marca}`) });
});
