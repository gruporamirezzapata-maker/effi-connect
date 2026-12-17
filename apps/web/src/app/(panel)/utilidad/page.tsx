import { createClient, exigirSocio } from "@/lib/supabase/server";
import { hoyBogota, leerFiltros } from "@/lib/filtros";
import { Encabezado } from "@/components/encabezado";
import { Resultados, type Convenio, type DatosResultados } from "@/components/resultados";
import { GastosEditor, type DatosGastos } from "@/components/gastos-editor";

// 📈 Utilidad (etapa 5). Para el dueño y los socios: cuánto deja el periodo, qué marca, canal y forma de pago lo
// sostienen y dónde subir o cortar pauta. Venta y costo salen de Effi (ya en Supabase), la pauta de Meta asignada por
// reglas de campaña, y los gastos de lo que el dueño registra (a mano, del extracto o fijos causados por día).
// Abrir la página no consulta Effi.
export const dynamic = "force-dynamic";

export default async function UtilidadPage({ searchParams }: PageProps<"/utilidad">) {
  const u = await exigirSocio();
  const f = leerFiltros(await searchParams);
  const cuenta = f.cuentas?.[0] ?? "TIENDA_CO";
  const supabase = await createClient();
  const [res, convenios, categorias, fijos, reglas, reglasPauta, movimientos] = await Promise.all([
    supabase.rpc("kpi_resultados", { p_cuenta: cuenta, p_desde: f.desde, p_hasta: f.hasta }),
    supabase.rpc("kpi_resultados_convenios", { p_cuenta: cuenta, p_desde: f.desde, p_hasta: f.hasta }),
    supabase.from("app_gastos_categorias").select("codigo, nombre, resta, orden").order("orden"),
    supabase.from("app_gastos_fijos").select("id, concepto, categoria, monto_mensual, marca, desde, hasta").eq("cuenta", cuenta).order("desde"),
    supabase.from("app_gastos_reglas").select("id, prioridad, patron, categoria, concepto, gasto_fijo").eq("cuenta", cuenta).order("prioridad"),
    supabase.from("app_publicidad_reglas").select("id, prioridad, cuenta_ads_patron, campana_patron, marca, canal").eq("cuenta", cuenta).order("prioridad"),
    supabase.from("app_gastos").select("id, fecha, categoria, concepto, monto, marca, origen, gasto_fijo, medio, tercero, nota")
      .eq("cuenta", cuenta).gte("fecha", f.desde).lte("fecha", f.hasta).order("fecha", { ascending: false }).limit(2000),
  ]);
  const gastos: DatosGastos = {
    categorias: categorias.data ?? [], fijos: fijos.data ?? [], reglas: reglas.data ?? [],
    reglasPauta: reglasPauta.data ?? [], movimientos: movimientos.data ?? [],
  };
  return (
    <>
      <Encabezado titulo="📈 Utilidad" f={f}
        subtitulo="Cuánto deja el periodo por marca, canal y forma de pago, después de mercancía, fletes, pauta y gastos. Los gastos fijos se causan por día para ver el mes en vivo." />
      {res.error && <p className="text-sm text-red mb-4">No se pudieron leer los resultados: {res.error.message}</p>}
      {res.data && <Resultados cuenta={cuenta} datos={res.data as DatosResultados} hoy={hoyBogota()} convenios={(convenios.data ?? []) as Convenio[]} />}
      <GastosEditor cuenta={cuenta} datos={gastos} esDueno={u.rol === "owner"} />
    </>
  );
}
