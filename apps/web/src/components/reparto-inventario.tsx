import { dinero } from "@/lib/formato";
import { repartir } from "@/lib/reparto";
import type { DatosResultados } from "@/components/resultados";
import { Kpi, Panel } from "@/components/ui";

// Para los dueños: cuánto de lo vendido con inventario ajeno es de cada parte, acumulado del año.
export function RepartoInventario({ cuenta, nombre, duenos, desde, hasta, datos }: {
  cuenta: string; nombre: string; duenos: string; desde: string; hasta: string; datos: DatosResultados;
}) {
  const r = repartir(datos);
  const $ = (v: number) => dinero(v, cuenta);
  return (
    <Panel titulo={`Reparto ${hasta.slice(0, 4)} de ${nombre}`} className="mb-10"
      detalle={`Acumulado del ${desde} al ${hasta} (cierra cada 31 de diciembre), sin importar el inicio del periodo elegido. El inventario es de ${duenos}: recuperan el costo de la mercancía y la utilidad es de la sociedad. Si el año da pérdida, la asume el inventario.`}>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Kpi etiqueta="Utilidad acumulada" valor={$(r.utilidad)} semaforo={r.utilidad >= 0 ? "verde" : "rojo"} nota="Tras mercancía, fletes, pauta y gastos de la cuenta" />
        <Kpi etiqueta="Para la sociedad" valor={$(r.sociedad)} acento nota={r.utilidad < 0 ? "Sin utilidad acumulada" : "Toda la utilidad acumulada"} />
        <Kpi etiqueta={`Para ${duenos}`} valor={$(r.duenos)} nota={r.utilidad < 0 ? `Costo ${$(r.mercancia)} menos la pérdida` : "Costo de la mercancía vendida"} />
      </div>
    </Panel>
  );
}
