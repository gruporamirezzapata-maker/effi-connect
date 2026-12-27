import { createClient, exigirSocio } from "@/lib/supabase/server";
import { cuentasElegidas, hoyBogota, leerFiltros } from "@/lib/filtros";
import { infoCuenta, ordenCuenta } from "@/lib/paises";
import { inicioEjercicio } from "@/lib/reparto";
import { sumarResultados } from "@/lib/sumar-resultados";
import { Encabezado } from "@/components/encabezado";
import { Resultados, type Convenio, type DatosResultados } from "@/components/resultados";
import { RepartoInventario } from "@/components/reparto-inventario";
import { GastosEditor, type DatosGastos } from "@/components/gastos-editor";

// 📈 Utilidad (etapa 5). Para el dueño y los socios: cuánto deja el periodo, qué marca, canal y forma de pago lo
// sostienen y dónde subir o cortar pauta. Venta y costo salen de Effi (ya en Supabase), la pauta de Meta asignada por
// reglas de campaña, y los gastos de lo que el dueño registra (a mano, del extracto o fijos causados por día).
// Con varias cuentas de Effi en la misma moneda las suma; los gastos se registran con una sola cuenta elegida.
// Abrir la página no consulta Effi.
export const dynamic = "force-dynamic";

export default async function UtilidadPage({ searchParams }: PageProps<"/utilidad">) {
  const u = await exigirSocio();
  const sp = await searchParams;
  const base = leerFiltros(sp);
  const supabase = await createClient();
  const { data: tiendas } = await supabase.from("effi_accounts").select("slug, inventario_de, inventario_desde").eq("activa", true).eq("tipo", "tienda");
  const visibles = (tiendas ?? []).map((t) => t.slug as string).sort((a, b) => ordenCuenta(a) - ordenCuenta(b) || a.localeCompare(b));
  const pedidas = cuentasElegidas(sp.c, visibles);
  // Solo se suman cuentas de la misma moneda que la primera.
  const cuentas = pedidas.filter((c) => infoCuenta(c).divisa === infoCuenta(pedidas[0]!).divisa);
  const f = { ...base, cuentas };
  const cuenta = cuentas[0];

  const partes = await Promise.all(cuentas.map(async (c) => {
    const args = { p_cuenta: c, p_desde: f.desde, p_hasta: f.hasta };
    const [res, conv] = await Promise.all([supabase.rpc("kpi_resultados", args), supabase.rpc("kpi_resultados_convenios", args)]);
    return { cuenta: c, nombre: infoCuenta(c).nombre, error: res.error?.message ?? null, datos: res.data as DatosResultados | null, convenios: (conv.data ?? []) as Convenio[] };
  }));
  // Si una cuenta falla no se muestra una suma incompleta.
  const fallas = partes.filter((p) => p.error || !p.datos);
  const suma = fallas.length ? null : sumarResultados(partes.map((p) => ({ nombre: p.nombre, datos: p.datos! })));

  // Cuentas con inventario ajeno: el reparto es acumulado del año, no del periodo elegido.
  const repartos = await Promise.all((tiendas ?? [])
    .flatMap((t) => {
      const desde = t.inventario_desde && cuentas.includes(t.slug) ? inicioEjercicio(t.inventario_desde, f.hasta) : null;
      return desde ? [{ slug: t.slug as string, duenos: t.inventario_de as string, desde }] : [];
    })
    .map(async (t) => {
      const { data, error } = await supabase.rpc("kpi_resultados", { p_cuenta: t.slug, p_desde: t.desde, p_hasta: f.hasta });
      return { cuenta: t.slug, nombre: infoCuenta(t.slug).nombre, duenos: t.duenos, desde: t.desde,
        datos: data as DatosResultados | null, error: error?.message ?? null };
    }));

  let gastos: DatosGastos | null = null;
  if (cuentas.length === 1 && cuenta) {
    const [categorias, fijos, reglas, reglasPauta, movimientos] = await Promise.all([
      supabase.from("app_gastos_categorias").select("codigo, nombre, resta, orden").order("orden"),
      supabase.from("app_gastos_fijos").select("id, concepto, categoria, monto_mensual, marca, desde, hasta, comparte_con").eq("cuenta", cuenta).order("desde"),
      supabase.from("app_gastos_reglas").select("id, prioridad, patron, categoria, concepto, gasto_fijo").eq("cuenta", cuenta).order("prioridad"),
      supabase.from("app_publicidad_reglas").select("id, prioridad, cuenta_ads_patron, campana_patron, marca, canal").eq("cuenta", cuenta).order("prioridad"),
      supabase.from("app_gastos").select("id, fecha, categoria, concepto, monto, marca, origen, gasto_fijo, medio, tercero, nota")
        .eq("cuenta", cuenta).gte("fecha", f.desde).lte("fecha", f.hasta).order("fecha", { ascending: false }).limit(2000),
    ]);
    gastos = {
      categorias: categorias.data ?? [], fijos: fijos.data ?? [], reglas: reglas.data ?? [],
      reglasPauta: reglasPauta.data ?? [], movimientos: movimientos.data ?? [],
    };
  }
  return (
    <>
      <Encabezado titulo="📈 Utilidad" f={f} varios
        subtitulo="Cuánto deja el periodo por marca, canal y forma de pago, después de mercancía, fletes, pauta y gastos. Los gastos fijos se causan por día para ver el mes en vivo." />
      {fallas.map((p) => <p key={p.cuenta} className="text-sm text-red mb-4">No se pudieron leer los resultados de {p.nombre}: {p.error ?? "sin datos"}</p>)}
      {cuenta && suma && <Resultados cuenta={cuenta} datos={suma} hoy={hoyBogota()} convenios={partes.flatMap((p) => p.convenios)} />}
      {repartos.map((r) => r.datos && !r.error
        ? <RepartoInventario key={r.cuenta} cuenta={r.cuenta} nombre={r.nombre} duenos={r.duenos} desde={r.desde} hasta={f.hasta} datos={r.datos} />
        : <p key={r.cuenta} className="text-sm text-red mb-4">No se pudo calcular el reparto de {r.nombre}: {r.error ?? "sin datos"}</p>)}
      {cuenta && gastos && <GastosEditor key={cuenta} cuenta={cuenta} datos={gastos} esDueno={u.rol === "owner"} />}
      {cuentas.length > 1 && <p className="text-sm text-muted">Para registrar gastos, importar extractos o cambiar reglas, elige una sola cuenta arriba.</p>}
    </>
  );
}
