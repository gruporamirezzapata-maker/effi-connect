import type { DatosResultados } from "@/components/resultados";

// Suma los resultados de varias cuentas de Effi en la misma moneda (cada una llega de kpi_resultados).
// Las marcas con nombre propio se juntan por nombre; "Sin marca" se separa por cuenta para saber dónde corregirla.
export function sumarResultados(partes: { nombre: string; datos: DatosResultados }[]): DatosResultados | null {
  if (partes.length === 0) return null;
  if (partes.length === 1) return partes[0]!.datos;
  const n = (v: unknown) => Number(v ?? 0);

  const ventas = new Map<string, DatosResultados["ventas"][number]>();
  const pauta = new Map<string, DatosResultados["pauta"][number]>();
  for (const { nombre, datos } of partes) {
    for (const v of datos.ventas) {
      const marca = v.marca === "Sin marca" ? `Sin marca (${nombre})` : v.marca;
      const k = `${marca}|${v.canal}|${v.forma}`, a = ventas.get(k);
      ventas.set(k, {
        marca, canal: v.canal, forma: v.forma,
        guias: n(a?.guias) + n(v.guias), entregadas: n(a?.entregadas) + n(v.entregadas), devueltas: n(a?.devueltas) + n(v.devueltas),
        pendientes: n(a?.pendientes) + n(v.pendientes), remisiones_pagadas: n(a?.remisiones_pagadas) + n(v.remisiones_pagadas),
        venta: n(a?.venta) + n(v.venta), costo: n(a?.costo) + n(v.costo), flete: n(a?.flete) + n(v.flete), flete_dev: n(a?.flete_dev) + n(v.flete_dev),
        otros_costos: n(a?.otros_costos) + n(v.otros_costos), otros_ingresos: n(a?.otros_ingresos) + n(v.otros_ingresos),
        proyeccion_dev: n(a?.proyeccion_dev) + n(v.proyeccion_dev),
      });
    }
    for (const p of datos.pauta) {
      const k = `${p.marca}|${p.canal}`, a = pauta.get(k);
      pauta.set(k, {
        marca: p.marca, canal: p.canal, monto: n(a?.monto) + n(p.monto), cop: n(a?.cop) + n(p.cop),
        campanas: [...(a?.campanas ?? []), ...p.campanas].sort((x, y) => n(y.monto) - n(x.monto)),
      });
    }
  }
  const dias = partes.map((p) => p.datos.pauta_ultimo_dia).filter((d): d is string => !!d).sort();
  return {
    desde: partes[0]!.datos.desde, hasta: partes[0]!.datos.hasta,
    ventas: [...ventas.values()].sort((a, b) => b.venta - a.venta),
    pauta: [...pauta.values()].sort((a, b) => b.monto - a.monto),
    pauta_ultimo_dia: dias.at(-1) ?? null,
    gastos: partes.flatMap((p) => p.datos.gastos),
    sin_clasificar: {
      n: partes.reduce((a, p) => a + n(p.datos.sin_clasificar.n), 0),
      monto: partes.reduce((a, p) => a + n(p.datos.sin_clasificar.monto), 0),
    },
    flete_dev_prom: null,
  };
}
