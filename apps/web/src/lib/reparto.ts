import type { DatosResultados } from "@/components/resultados";

// El reparto cierra cada 31 de diciembre: el acumulado arranca el 1 de enero del año de `hasta`, o el día en que
// empieza el reparto si es posterior. Null si el periodo termina antes de que empiece.
export function inicioEjercicio(desde: string, hasta: string): string | null {
  if (hasta < desde) return null;
  const enero = `${hasta.slice(0, 4)}-01-01`;
  return desde > enero ? desde : enero;
}

// Reparto acumulado de una cuenta cuyo inventario no es de la sociedad: la mercancía recuperada es de los dueños del
// inventario y la utilidad es de la sociedad. Una pérdida acumulada la asume el inventario; la sociedad queda en cero.
export function repartir(datos: DatosResultados) {
  const n = (v: unknown) => Number(v ?? 0);
  const mercancia = datos.ventas.reduce((a, v) => a + n(v.costo), 0);
  const utilidad = datos.ventas.reduce((a, v) => a + n(v.venta) - n(v.costo) - n(v.flete) - n(v.flete_dev) - n(v.otros_costos) + n(v.otros_ingresos) - n(v.proyeccion_dev), 0)
    - datos.pauta.reduce((a, p) => a + n(p.monto), 0)
    - datos.gastos.reduce((a, g) => a + n(g.monto), 0);
  return { mercancia, utilidad, sociedad: Math.max(utilidad, 0), duenos: mercancia + Math.min(utilidad, 0) };
}
