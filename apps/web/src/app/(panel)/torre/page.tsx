import { createClient, exigirModulo } from "@/lib/supabase/server";
import { leerFiltros } from "@/lib/filtros";
import { Encabezado } from "@/components/encabezado";
import { TorreOperativa, type DatosTorre } from "@/components/torre-operativa";
import { TorreShopify, type DatosTorreShopify } from "@/components/torre-shopify";

// 🗼 Torre operativa (etapa 3). Para Daniela y Estefanía: qué orden atender primero, qué pedidos se caen y por qué,
// qué despacho está trabado y, antes que nada, qué pedido PAGADO cayó en novedad o devolución.
// Abajo, el cuadre con Shopify (torre_shopify): pedidos de la tienda que no llegaron a Effi y vínculos de variante cambiados.
// Lee torre_operativa en Supabase: abrir la página no consulta Effi.
export const dynamic = "force-dynamic";

export default async function TorrePage({ searchParams }: PageProps<"/torre">) {
  await exigirModulo("torre");
  const f = leerFiltros(await searchParams);
  const cuenta = f.cuentas?.[0] ?? "TIENDA_CO";
  const supabase = await createClient();
  const [{ data, error }, shop] = await Promise.all([
    supabase.rpc("torre_operativa", { p_cuenta: cuenta, p_dias: 30 }),
    supabase.rpc("torre_shopify", { p_cuenta: cuenta, p_dias: 30 }),
  ]);
  return (
    <>
      <Encabezado titulo="🗼 Torre operativa" conFechas={false} f={f}
        subtitulo="Lo que hay que atender ahora: pagados que no llegaron, órdenes sin remisionar por antigüedad, cancelaciones por motivo y despachos trabados. Cancelaciones y despachos: últimos 30 días." />
      {error && <p className="text-sm text-red mb-4">No se pudo leer la torre: {error.message}</p>}
      {!error && !data && <p className="text-sm text-muted mb-4">No tienes la torre habilitada para esta tienda.</p>}
      {data && <TorreOperativa cuenta={cuenta} datos={data as DatosTorre} />}
      {data && shop.data && <div className="space-y-3 mt-3"><TorreShopify cuenta={cuenta} datos={shop.data as DatosTorreShopify} /></div>}
    </>
  );
}
