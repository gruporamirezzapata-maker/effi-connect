import { describe, expect, it } from "vitest";
import { cuentasElegidas } from "../src/lib/filtros";
import { sumarResultados } from "../src/lib/sumar-resultados";
import type { DatosResultados } from "../src/components/resultados";

const venta = (marca: string, monto: number) => ({
  marca, canal: "tienda" as const, forma: "pagado" as const, guias: 1, entregadas: 1, devueltas: 0, pendientes: 0, remisiones_pagadas: 1,
  venta: monto, costo: 10, flete: 5, flete_dev: 0, otros_costos: 0, otros_ingresos: 0, proyeccion_dev: 0,
});
const datos = (marcas: [string, number][], pauta: number, dia: string | null): DatosResultados => ({
  desde: "2026-11-01", hasta: "2026-11-30", ventas: marcas.map(([m, v]) => venta(m, v)),
  pauta: pauta ? [{ marca: "Sin asignar", canal: null, monto: pauta, cop: pauta, campanas: [{ cuenta_ads: "x", campana: `c${pauta}`, monto: pauta }] }] : [],
  pauta_ultimo_dia: dia, gastos: [{ categoria: "apps", nombre: "Apps", concepto: "a", marca: null, origen: "manual", monto: 7, n: 1 }],
  sin_clasificar: { n: 1, monto: 3 }, flete_dev_prom: 9,
});

describe("sumarResultados", () => {
  it("con una cuenta devuelve sus datos sin tocar", () => {
    const d = datos([["Sin marca", 100]], 0, null);
    expect(sumarResultados([{ nombre: "Uno", datos: d }])).toBe(d);
  });

  it("suma venta, pauta y gastos, y junta la misma marca", () => {
    const r = sumarResultados([
      { nombre: "Uno", datos: datos([["A", 100], ["Sin marca", 20]], 30, "2026-11-20") },
      { nombre: "Dos", datos: datos([["A", 50], ["Sin marca", 5]], 40, "2026-11-28") },
    ])!;
    expect(r.ventas.reduce((a, v) => a + v.venta, 0)).toBe(175);
    expect(r.ventas.find((v) => v.marca === "A")).toMatchObject({ venta: 150, costo: 20, guias: 2 });
    expect(r.ventas.map((v) => v.marca).sort()).toEqual(["A", "Sin marca (Dos)", "Sin marca (Uno)"]);
    expect(r.pauta).toHaveLength(1);
    expect(r.pauta[0]!.monto).toBe(70);
    expect(r.pauta[0]!.campanas[0]!.campana).toBe("c40");
    expect(r.pauta_ultimo_dia).toBe("2026-11-28");
    expect(r.gastos.reduce((a, g) => a + g.monto, 0)).toBe(14);
    expect(r.sin_clasificar).toEqual({ n: 2, monto: 6 });
  });
});

describe("cuentasElegidas", () => {
  it("solo deja las visibles y sin selección válida usa todas", () => {
    expect(cuentasElegidas("B_CO", ["A_CO", "B_CO"])).toEqual(["B_CO"]);
    expect(cuentasElegidas("B_CO,X_CO", ["A_CO", "B_CO"])).toEqual(["B_CO"]);
    expect(cuentasElegidas("X_CO", ["A_CO", "B_CO"])).toEqual(["A_CO", "B_CO"]);
    expect(cuentasElegidas(undefined, ["A_CO"])).toEqual(["A_CO"]);
  });
});
