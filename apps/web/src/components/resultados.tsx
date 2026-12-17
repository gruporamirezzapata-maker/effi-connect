import { dinero, entero, pct } from "@/lib/formato";
import type { Semaforo } from "@/lib/paises";
import { Chip, Kpi, Panel, TablaScroll, Vacio } from "@/components/ui";

type Venta = {
  marca: string; canal: "tienda" | "whatsapp"; forma: "contraentrega" | "pagado";
  guias: number; entregadas: number; devueltas: number; pendientes: number; remisiones_pagadas: number;
  venta: number; costo: number; flete: number; flete_dev: number; otros_costos: number; otros_ingresos: number; proyeccion_dev: number;
};
type Pauta = { marca: string; canal: string | null; monto: number; cop: number; campanas: { cuenta_ads: string; campana: string; monto: number }[] };
type Gasto = { categoria: string; nombre: string; concepto: string; marca: string | null; origen: "manual" | "extracto" | "fijo" | "por_guia" | "convenio"; monto: number; n: number | null };
export type Convenio = {
  id: number; nombre: string; guias: number; entregadas: number; recaudo: number; fletes: number; costo: number;
  alistamiento: number; servicio: number; pauta: number; utilidad: number; participacion: number; total: number;
  liquidado_hasta: string | null; pendiente_giro: number | null;
};
export type DatosResultados = {
  desde: string; hasta: string; ventas: Venta[]; pauta: Pauta[]; pauta_ultimo_dia: string | null;
  gastos: Gasto[]; sin_clasificar: { n: number; monto: number }; flete_dev_prom: number | null;
};

const N = (v: unknown) => Number(v ?? 0);
const canalTxt = (c: string | null) => (c === "whatsapp" ? "WhatsApp" : c === "tienda" ? "Tienda" : "—");

// Contribución de una fila de venta antes de pauta: venta − mercancía − fletes − otros costos + otros ingresos − devoluciones proyectadas.
const contrib = (v: Venta) => N(v.venta) - N(v.costo) - N(v.flete) - N(v.flete_dev) - N(v.otros_costos) + N(v.otros_ingresos) - N(v.proyeccion_dev);
const semContrib = (c: number, venta: number): Semaforo => (venta <= 0 ? "nada" : c / venta >= 0.15 ? "verde" : c >= 0 ? "naranja" : "rojo");

export function Resultados({ cuenta, datos, hoy, convenios = [] }: { cuenta: string; datos: DatosResultados; hoy: string; convenios?: Convenio[] }) {
  const $ = (v: unknown) => dinero(v, cuenta);
  const ventas = datos.ventas;
  const tot = ventas.reduce((a, v) => ({
    venta: a.venta + N(v.venta), costo: a.costo + N(v.costo),
    fletes: a.fletes + N(v.flete) + N(v.flete_dev) + N(v.otros_costos) - N(v.otros_ingresos),
    proy: a.proy + N(v.proyeccion_dev), pend: a.pend + N(v.pendientes),
  }), { venta: 0, costo: 0, fletes: 0, proy: 0, pend: 0 });
  const pauta = datos.pauta.reduce((a, p) => a + N(p.monto), 0);
  const gastos = datos.gastos.reduce((a, g) => a + N(g.monto), 0);
  const contribucion = tot.venta - tot.costo - tot.fletes - tot.proy;
  const utilidad = contribucion - pauta - gastos;

  // Ritmo al cierre: solo si el periodo es el mes en curso hasta hoy.
  const mesEnCurso = datos.desde === `${hoy.slice(0, 8)}01` && datos.hasta === hoy;
  const diasMes = new Date(Number(hoy.slice(0, 4)), Number(hoy.slice(5, 7)), 0).getDate();
  const transcurridos = Number(hoy.slice(8, 10));

  // Por marca: venta y contribución de las filas, y la pauta asignada a esa marca.
  const marcas = [...new Set([...ventas.map((v) => v.marca), ...datos.pauta.map((p) => p.marca)])].map((marca) => {
    const vs = ventas.filter((v) => v.marca === marca);
    const venta = vs.reduce((a, v) => a + N(v.venta), 0);
    const c = vs.reduce((a, v) => a + contrib(v), 0);
    const p = datos.pauta.filter((x) => x.marca === marca).reduce((a, x) => a + N(x.monto), 0);
    return { marca, venta, contribucion: c, pauta: p, neta: c - p, roas: p > 0 ? venta / p : null };
  }).sort((a, b) => b.venta - a.venta);

  const sinAsignar = datos.pauta.filter((p) => p.marca === "Sin asignar").reduce((a, p) => a + N(p.monto), 0);
  const porCategoria = Object.values(datos.gastos.reduce<Record<string, { nombre: string; monto: number; fijo: number }>>((a, g) => {
    const k = g.categoria;
    a[k] ??= { nombre: g.nombre, monto: 0, fijo: 0 };
    a[k].monto += N(g.monto);
    if (g.origen !== "manual" && g.origen !== "extracto") a[k].fijo += N(g.monto);
    return a;
  }, {})).sort((a, b) => b.monto - a.monto);

  return (
    <div className="space-y-6 mb-10">
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <Kpi etiqueta="Venta" valor={$(tot.venta)} nota="Contraentrega recaudada + pagados confirmados" />
        <Kpi etiqueta="Contribución" valor={$(contribucion)} nota={`Tras mercancía, fletes y ${entero(tot.pend)} pendientes proyectados`} />
        <Kpi etiqueta="Pauta" valor={$(pauta)} nota={pauta > 0 ? `ROAS ${(tot.venta / pauta).toFixed(2).replace(".", ",")}` : "Sin pauta en el periodo"} />
        <Kpi etiqueta="Gastos" valor={$(gastos)} nota={datos.sin_clasificar.n > 0 ? `${entero(datos.sin_clasificar.n)} movimientos sin clasificar` : "Fijos causados por día + registrados"}
          semaforo={datos.sin_clasificar.n > 0 ? "naranja" : "nada"} />
        <Kpi etiqueta="Utilidad neta" valor={$(utilidad)} acento semaforo={utilidad >= 0 ? "verde" : "rojo"}
          nota={mesEnCurso && transcurridos > 0 ? `Al ritmo actual cierra el mes en ${$(utilidad * diasMes / transcurridos)}` : tot.venta > 0 ? `${pct(utilidad / tot.venta)} de la venta` : undefined} />
      </div>

      <Panel titulo="Por marca" detalle="Contribución antes de pauta, pauta asignada por reglas de campaña y lo que queda. Los gastos compartidos no se reparten entre marcas.">
        {marcas.length === 0 ? <Vacio>Sin ventas ni pauta en el periodo.</Vacio> : (
          <TablaScroll>
            <thead><tr><th>Marca</th><th className="text-right">Venta</th><th className="text-right">Contribución</th><th className="text-right">Pauta</th><th className="text-right">ROAS</th><th className="text-right">Tras pauta</th></tr></thead>
            <tbody>
              {marcas.map((m) => (
                <tr key={m.marca}>
                  <td>{m.marca === "Sin asignar" ? <Chip s="naranja">Pauta sin regla</Chip> : m.marca}</td>
                  <td className="num text-right">{$(m.venta)}</td>
                  <td className="num text-right">{$(m.contribucion)}</td>
                  <td className="num text-right">{$(m.pauta)}</td>
                  <td className="num text-right">{m.roas == null ? "—" : m.roas.toFixed(2).replace(".", ",")}</td>
                  <td className="num text-right"><Chip s={semContrib(m.neta, m.venta)}>{$(m.neta)}</Chip></td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        )}
        {sinAsignar > 0 && <p className="text-xs text-muted mt-3">Hay {$(sinAsignar)} de pauta sin regla de marca: agrega una regla de pauta abajo para repartirla.</p>}
      </Panel>

      <Panel titulo="Por marca, canal y forma de pago" detalle="Contraentrega por el recaudo de la guía (día de la guía); pagado por el total de la remisión de contado (día de la remisión). Devolución proyectada: pendientes × flete de devolución promedio.">
        {ventas.length === 0 ? <Vacio>Sin ventas en el periodo.</Vacio> : (
          <TablaScroll>
            <thead><tr><th>Marca</th><th>Canal</th><th>Pago</th><th className="text-right">Guías</th><th className="text-right">Entregadas</th><th className="text-right">Devueltas</th><th className="text-right">Pendientes</th><th className="text-right">Venta</th><th className="text-right">Mercancía</th><th className="text-right">Fletes</th><th className="text-right">Dev. proyectada</th><th className="text-right">Contribución</th></tr></thead>
            <tbody>
              {[...ventas].sort((a, b) => a.marca.localeCompare(b.marca) || N(b.venta) - N(a.venta)).map((v) => {
                const c = contrib(v);
                return (
                  <tr key={`${v.marca}|${v.canal}|${v.forma}`}>
                    <td>{v.marca}</td>
                    <td>{canalTxt(v.canal)}</td>
                    <td>{v.forma === "pagado" ? "Pagado" : "Contraentrega"}</td>
                    <td className="num text-right">{entero(v.guias)}</td>
                    <td className="num text-right">{entero(v.entregadas)}</td>
                    <td className="num text-right">{entero(v.devueltas)}</td>
                    <td className="num text-right">{entero(v.pendientes)}</td>
                    <td className="num text-right">{$(v.venta)}</td>
                    <td className="num text-right">{$(v.costo)}</td>
                    <td className="num text-right">{$(N(v.flete) + N(v.flete_dev) + N(v.otros_costos) - N(v.otros_ingresos))}</td>
                    <td className="num text-right">{$(v.proyeccion_dev)}</td>
                    <td className="num text-right"><Chip s={semContrib(c, N(v.venta))}>{$(c)}</Chip></td>
                  </tr>
                );
              })}
            </tbody>
          </TablaScroll>
        )}
      </Panel>

      <div className="grid lg:grid-cols-2 gap-6">
        <Panel titulo="Pauta por marca y canal" detalle={datos.pauta_ultimo_dia ? `Meta, último día cargado: ${datos.pauta_ultimo_dia}.` : "Sin pauta cargada."}>
          {datos.pauta.length === 0 ? <Vacio>Sin pauta en el periodo.</Vacio> : (
            <TablaScroll>
              <thead><tr><th>Marca</th><th>Canal</th><th className="text-right">Pauta</th><th>Campaña principal</th></tr></thead>
              <tbody>
                {datos.pauta.map((p) => (
                  <tr key={`${p.marca}|${p.canal}`}>
                    <td>{p.marca}</td>
                    <td>{canalTxt(p.canal)}</td>
                    <td className="num text-right">{$(p.monto)}</td>
                    <td className="text-muted text-xs">{p.campanas[0]?.campana ?? "—"}{p.campanas.length > 1 ? ` y ${p.campanas.length - 1} más` : ""}</td>
                  </tr>
                ))}
              </tbody>
            </TablaScroll>
          )}
        </Panel>
        <Panel titulo="Gastos por categoría" detalle="Solo lo que resta en el P&L. Lo causado (fijos por día, tarifas por guía y convenios) no se resta otra vez cuando se paga en el extracto.">
          {porCategoria.length === 0 ? <Vacio>Sin gastos registrados en el periodo. Agrégalos abajo o importa el extracto.</Vacio> : (
            <TablaScroll>
              <thead><tr><th>Categoría</th><th className="text-right">Monto</th><th className="text-right">Causado</th></tr></thead>
              <tbody>
                {porCategoria.map((g) => (
                  <tr key={g.nombre}><td>{g.nombre}</td><td className="num text-right">{$(g.monto)}</td><td className="num text-right text-muted">{g.fijo ? $(g.fijo) : "—"}</td></tr>
                ))}
              </tbody>
            </TablaScroll>
          )}
        </Panel>
      </div>
      {convenios.length > 0 && (
        <Panel titulo="Convenios de utilidad compartida" detalle="Por día de guía, con las cifras del wallet: recaudo − fletes − producto − alistamiento − servicio − pauta del producto. La parte del aliado más su alistamiento entra a gastos. Pendiente de giro: desde el último corte hasta hoy, estimado (el corte se hace por guía liquidada).">
          <TablaScroll>
            <thead><tr><th>Convenio</th><th className="text-right">Guías</th><th className="text-right">Recaudo</th><th className="text-right">Fletes</th><th className="text-right">Producto</th><th className="text-right">Alist. + servicio</th><th className="text-right">Pauta</th><th className="text-right">Utilidad</th><th className="text-right">Al aliado</th><th className="text-right">Pendiente de giro</th></tr></thead>
            <tbody>
              {convenios.map((c) => (
                <tr key={c.id}>
                  <td>{c.nombre}</td>
                  <td className="num text-right">{entero(c.guias)}</td>
                  <td className="num text-right">{$(c.recaudo)}</td>
                  <td className="num text-right">{$(c.fletes)}</td>
                  <td className="num text-right">{$(c.costo)}</td>
                  <td className="num text-right">{$(N(c.alistamiento) + N(c.servicio))}</td>
                  <td className="num text-right">{$(c.pauta)}</td>
                  <td className={`num text-right ${N(c.utilidad) < 0 ? "text-red" : ""}`}>{$(c.utilidad)}</td>
                  <td className="num text-right">{$(c.total)}</td>
                  <td className="num text-right text-muted">{c.pendiente_giro == null ? "—" : $(c.pendiente_giro)}{c.liquidado_hasta ? ` (desde ${c.liquidado_hasta})` : ""}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        </Panel>
      )}
    </div>
  );
}
