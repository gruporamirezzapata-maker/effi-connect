import { createClient, exigirModulo } from "@/lib/supabase/server";
import { cuentasElegidas, leerFiltros } from "@/lib/filtros";
import { infoCuenta, ordenCuenta } from "@/lib/paises";
import { Encabezado } from "@/components/encabezado";
import { TorreOperativa, type DatosTorre } from "@/components/torre-operativa";
import { TorreShopify, type DatosTorreShopify } from "@/components/torre-shopify";

// 🗼 Torre operativa (etapa 3). Para Daniela y Estefanía: qué orden atender primero, qué pedidos se caen y por qué,
// qué despacho está trabado y, antes que nada, qué pedido PAGADO cayó en novedad o devolución.
// Abajo, el cuadre con Shopify (torre_shopify): pedidos de la tienda que no llegaron a Effi y vínculos de variante cambiados.
// Con varias cuentas de Effi va una sección por cuenta: los números de orden se repiten entre empresas y cada una se
// atiende en su propio Effi.
// Lee torre_operativa en Supabase: abrir la página no consulta Effi.
export const dynamic = "force-dynamic";

export default async function TorrePage({ searchParams }: PageProps<"/torre">) {
  await exigirModulo("torre");
  const sp = await searchParams;
  const supabase = await createClient();
  const { data: tiendas } = await supabase.from("effi_accounts").select("slug").eq("activa", true).eq("tipo", "tienda");
  const visibles = (tiendas ?? []).map((t) => t.slug as string).sort((a, b) => ordenCuenta(a) - ordenCuenta(b) || a.localeCompare(b));
  const cuentas = cuentasElegidas(sp.c, visibles);
  const f = { ...leerFiltros(sp), cuentas };
  const torres = await Promise.all(cuentas.map(async (cuenta) => {
    const [op, shop] = await Promise.all([
      supabase.rpc("torre_operativa", { p_cuenta: cuenta, p_dias: 30 }),
      supabase.rpc("torre_shopify", { p_cuenta: cuenta, p_dias: 30 }),
    ]);
    return { cuenta, error: op.error?.message ?? null, datos: op.data as DatosTorre | null, shop: shop.data as DatosTorreShopify | null };
  }));
  return (
    <>
      <Encabezado titulo="🗼 Torre operativa" conFechas={false} f={f} varios
        subtitulo="Lo que hay que atender ahora: pagados que no llegaron, órdenes sin remisionar por antigüedad, cancelaciones por motivo y despachos trabados. Cancelaciones y despachos: últimos 30 días." />
      <div className="space-y-12">
        {torres.map(({ cuenta, error, datos, shop }) => (
          <section key={cuenta} aria-label={infoCuenta(cuenta).nombre}>
            {torres.length > 1 && <h2 className="text-2xl font-light mb-4">{infoCuenta(cuenta).nombre}</h2>}
            {error && <p className="text-sm text-red mb-4">No se pudo leer la torre: {error}</p>}
            {!error && !datos && <p className="text-sm text-muted mb-4">No tienes la torre habilitada para esta tienda.</p>}
            {datos && <TorreOperativa cuenta={cuenta} datos={datos} />}
            {/* Sin pedidos de Shopify cargados el cuadre no dice nada: no se muestra como si todo hubiera llegado. */}
            {datos && shop && (shop.resumen.length > 0
              ? <div className="space-y-3 mt-3"><TorreShopify cuenta={cuenta} datos={shop} /></div>
              : <p className="text-sm text-muted mt-3">Shopify no está conectado para esta cuenta: no se puede saber si un pedido se quedó sin orden.</p>)}
          </section>
        ))}
      </div>
    </>
  );
}
