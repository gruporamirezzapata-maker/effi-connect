import { describe, expect, it } from "vitest";
import { inicioEjercicio, repartir } from "../src/lib/reparto";
import type { DatosResultados } from "../src/components/resultados";

const datos = (venta: number): DatosResultados => ({
  desde: "2026-04-01", hasta: "2026-12-31", pauta_ultimo_dia: null, sin_clasificar: { n: 0, monto: 0 }, flete_dev_prom: null,
  ventas: [{ marca: "A", canal: "tienda", forma: "pagado", guias: 1, entregadas: 1, devueltas: 0, pendientes: 0, remisiones_pagadas: 1,
    venta, costo: 50, flete: 10, flete_dev: 2, otros_costos: 3, otros_ingresos: 5, proyeccion_dev: 0 }],
  pauta: [{ marca: "A", canal: null, monto: 15, cop: 15, campanas: [] }],
  gastos: [{ categoria: "x", nombre: "X", concepto: "x", marca: null, origen: "manual", monto: 5, n: 1 }],
});

describe("repartir", () => {
  it("con utilidad, los dueños recuperan el costo y la sociedad se queda con la utilidad", () => {
    expect(repartir(datos(100))).toEqual({ mercancia: 50, utilidad: 20, sociedad: 20, duenos: 50 });
  });
  it("con pérdida, la asume el inventario y la sociedad queda en cero", () => {
    expect(repartir(datos(60))).toEqual({ mercancia: 50, utilidad: -20, sociedad: 0, duenos: 30 });
  });
});

describe("inicioEjercicio", () => {
  it("arranca con el reparto el primer año y el 1 de enero los siguientes", () => {
    expect(inicioEjercicio("2026-04-01", "2026-12-31")).toBe("2026-04-01");
    expect(inicioEjercicio("2026-04-01", "2027-01-15")).toBe("2027-01-01");
    expect(inicioEjercicio("2026-04-01", "2026-03-31")).toBeNull();
  });
});
