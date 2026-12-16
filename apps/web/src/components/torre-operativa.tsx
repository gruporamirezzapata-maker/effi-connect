"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { dinero, entero, fechaHora } from "@/lib/formato";
import type { Semaforo } from "@/lib/paises";
import { Chip, Kpi, Panel, TablaScroll, Vacio } from "@/components/ui";

type Alerta = { guia: string; estado_u: string; transportadora: string | null; remision: string; marca: string | null; total: number; pedido_tienda: string | null; despacho: string; dias: number };
type Orden = { id_transaccion: string; pedido_tienda: string | null; marca: string | null; est_orden_v: number; estado: string; pagada: boolean; total: number; etiquetas: string[] | null; creada: string; horas: number; horas_en_estado: number | null };
type Resumen = { est_orden_v: number; estado: string; n: number; mas_24h: number; mas_48h: number; total: number };
type Motivo = { motivo: string; n: number; total: number; pagados: number };
export type DatosTorre = {
  generado: string;
  corte: string | null;
  alertas_pagados: Alerta[];
  cola: { resumen: Resumen[]; ordenes: Orden[] };
  cancelaciones: { dias: number; tasa: { contraentrega: number | null; pagados: number | null } | null; por_motivo: Motivo[];
    sin_motivo_valido: { id_transaccion: string; pedido_tienda: string | null; motivo: string | null; fecha_anular: string }[] };
  remisiones: {
    sin_guia_tras_corte: { id_transaccion: string; marca: string | null; pagada: boolean; total: number; creada: string; horas: number }[];
    anuladas: { con_reemplazo: number; con_reemplazo_cambiado: number; sin_reemplazo: { id_transaccion: string; motivo: string | null; detalle: string | null; fecha_anular: string }[] };
    sin_orden: { id_transaccion: string; marca: string | null; total: number; creada: string }[];
  };
};

// Antigüedad de una orden sin remisionar: amarillo desde 24 h, rojo desde 48 h.
const semEdad = (h: number): Semaforo => (h >= 48 ? "rojo" : h >= 24 ? "naranja" : "verde");
// Tolerancias de Mano: cancelación contraentrega 10–15 %, pagados 0–3 %.
const semCod = (v: number | null): Semaforo => (v == null ? "nada" : v <= 10 ? "verde" : v <= 15 ? "naranja" : "rojo");
const semPagados = (v: number | null): Semaforo => (v == null ? "nada" : v <= 3 ? "verde" : "rojo");
const porc = (v: number | null | undefined) => (v == null ? "—" : `${String(v).replace(".", ",")} %`);
const edad = (h: number) => (h >= 48 ? `${Math.floor(h / 24)} d` : `${h} h`);

export function TorreOperativa({ cuenta, datos }: { cuenta: string; datos: DatosTorre }) {
  const $ = (v: unknown) => dinero(v, cuenta);
  const [estado, setEstado] = useState<number | null>(null);
  const ordenes = useMemo(() => datos.cola.ordenes.filter((o) => estado == null || o.est_orden_v === estado), [datos, estado]);
  const cola = datos.cola.resumen.reduce((a, r) => ({ n: a.n + Number(r.n), m24: a.m24 + Number(r.mas_24h), m48: a.m48 + Number(r.mas_48h) }), { n: 0, m24: 0, m48: 0 });
  const tasa = datos.cancelaciones.tasa;
  const trabados = datos.remisiones.sin_guia_tras_corte;

  return (
    <div className="space-y-3">
      <AlertasPagados cuenta={cuenta} alertas={datos.alertas_pagados} />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi etiqueta="Órdenes sin remisionar" valor={entero(cola.n)} semaforo={cola.m48 > 0 ? "rojo" : cola.m24 > 0 ? "naranja" : "verde"}
          nota={`${entero(cola.m24)} con más de 24 h · ${entero(cola.m48)} con más de 48 h`} />
        <Kpi etiqueta="Cancelación contraentrega" valor={porc(tasa?.contraentrega)} semaforo={semCod(tasa?.contraentrega ?? null)} nota="Tolerancia 10–15 %. Sin repetidos ni cancelados en la tienda." />
        <Kpi etiqueta="Cancelación pagados" valor={porc(tasa?.pagados)} semaforo={semPagados(tasa?.pagados ?? null)} nota="Tolerancia 0–3 %." />
        <Kpi etiqueta="Despachos trabados" valor={entero(trabados.length)} semaforo={trabados.length ? "rojo" : "verde"}
          nota={datos.corte ? `Remisiones sin guía después del corte de ${fechaHora(datos.corte)}` : "Remisiones sin guía después del corte"} />
      </div>

      <Panel titulo="Órdenes sin remisionar" detalle="De la más vieja a la más nueva. Amarillo desde 24 h, rojo desde 48 h."
        accion={
          <div className="flex flex-wrap gap-1">
            <Filtro on={estado == null} onClick={() => setEstado(null)}>Todas ({entero(cola.n)})</Filtro>
            {datos.cola.resumen.map((r) => (
              <Filtro key={r.est_orden_v} on={estado === r.est_orden_v} onClick={() => setEstado(r.est_orden_v)}>{r.estado} ({entero(r.n)})</Filtro>
            ))}
          </div>
        }>
        {ordenes.length === 0 ? <Vacio>No hay órdenes pendientes.</Vacio> : (
          <TablaScroll>
            <thead><tr><th>Edad</th><th>Orden</th><th>Pedido</th><th>Marca</th><th>Estado</th><th>Pago</th><th className="text-right">Total</th><th>Creada</th></tr></thead>
            <tbody>
              {ordenes.map((o) => (
                <tr key={o.id_transaccion}>
                  <td><Chip s={semEdad(o.horas)}>{edad(o.horas)}</Chip></td>
                  <td className="num">{o.id_transaccion}</td>
                  <td className="num">{o.pedido_tienda ?? "—"}</td>
                  <td>{o.marca ?? "—"}</td>
                  <td>{o.estado}{o.horas_en_estado != null && o.est_orden_v !== 1 ? <span className="text-muted"> · {edad(o.horas_en_estado)}</span> : null}</td>
                  <td>{o.pagada ? "Pagado" : "Contraentrega"}</td>
                  <td className="num text-right">{$(o.total)}</td>
                  <td className="text-muted">{fechaHora(o.creada)}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        )}
      </Panel>

      <div className="grid lg:grid-cols-2 gap-3">
        <Panel titulo="Cancelaciones por motivo" detalle={`Órdenes anuladas sin remisión, últimos ${datos.cancelaciones.dias} días.`}>
          {datos.cancelaciones.por_motivo.length === 0 ? <Vacio>Sin cancelaciones.</Vacio> : (
            <TablaScroll>
              <thead><tr><th>Motivo</th><th className="text-right">Órdenes</th><th className="text-right">Pagados</th><th className="text-right">Valor</th></tr></thead>
              <tbody>
                {datos.cancelaciones.por_motivo.map((m) => (
                  <tr key={m.motivo}>
                    <td>{m.motivo === "Sin motivo válido" ? <Chip s="rojo">{m.motivo}</Chip> : m.motivo}</td>
                    <td className="num text-right">{entero(m.n)}</td>
                    <td className="num text-right">{entero(m.pagados)}</td>
                    <td className="num text-right">{$(m.total)}</td>
                  </tr>
                ))}
              </tbody>
            </TablaScroll>
          )}
          {datos.cancelaciones.sin_motivo_valido.length > 0 && (
            <div className="mt-4">
              <p className="text-xs text-muted mb-2">Sin motivo válido: toda cancelación debe decir por qué. Corregir en Effi.</p>
              <ul className="text-sm space-y-1">
                {datos.cancelaciones.sin_motivo_valido.map((s) => (
                  <li key={s.id_transaccion} className="num">{s.id_transaccion} {s.pedido_tienda ? `(${s.pedido_tienda})` : ""} · “{s.motivo ?? ""}” · {fechaHora(s.fecha_anular)}</li>
                ))}
              </ul>
            </div>
          )}
        </Panel>

        <Panel titulo="Remisiones" detalle={`Últimos ${datos.cancelaciones.dias} días.`}>
          <div className="space-y-5 text-sm">
            <div>
              <p className="font-semibold mb-1">Sin guía después del corte</p>
              {trabados.length === 0 ? <p className="text-muted">Ninguna.</p> : (
                <ul className="space-y-1">{trabados.map((r) => (
                  <li key={r.id_transaccion} className="num"><Chip s={semEdad(r.horas)}>{edad(r.horas)}</Chip> {r.id_transaccion} · {r.marca ?? "—"} · {r.pagada ? "Pagado" : "Contraentrega"} · {$(r.total)}</li>
                ))}</ul>
              )}
            </div>
            <div>
              <p className="font-semibold mb-1">Anuladas</p>
              <p className="text-muted">{entero(datos.remisiones.anuladas.con_reemplazo)} rehechas para la misma clienta ({entero(datos.remisiones.anuladas.con_reemplazo_cambiado)} con otro total). Sin reemplazo, venta perdida:</p>
              {datos.remisiones.anuladas.sin_reemplazo.length === 0 ? <p className="text-muted">Ninguna.</p> : (
                <ul className="space-y-1 mt-1">{datos.remisiones.anuladas.sin_reemplazo.map((r) => (
                  <li key={r.id_transaccion}><span className="num">{r.id_transaccion}</span> · {r.motivo ?? "—"} <span className="text-muted">· {r.detalle ?? ""}</span></li>
                ))}</ul>
              )}
            </div>
            <div>
              <p className="font-semibold mb-1">Sin orden de venta</p>
              <p className="text-muted">Muestras y similares: no cuentan como venta.</p>
              {datos.remisiones.sin_orden.length > 0 && (
                <ul className="space-y-1 mt-1">{datos.remisiones.sin_orden.map((r) => (
                  <li key={r.id_transaccion} className="num">{r.id_transaccion} · {r.marca ?? "—"} · {$(r.total)} · {fechaHora(r.creada)}</li>
                ))}</ul>
              )}
            </div>
          </div>
        </Panel>
      </div>
      <p className="text-xs text-muted">Datos de {fechaHora(datos.generado)}. Las órdenes se releen cada 15 min.</p>
    </div>
  );
}

function Filtro({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${on ? "bg-blue/25 text-text" : "text-muted hover:text-text"}`}>
      {children}
    </button>
  );
}

// Pagados cuya guía cayó en novedad, oficina o devolución sin reenvío. Se cierran solos con una remisión nueva para
// la misma clienta; si se le devolvió el dinero, se cierran aquí con una nota.
function AlertasPagados({ cuenta, alertas }: { cuenta: string; alertas: Alerta[] }) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  const [abierta, setAbierta] = useState<string | null>(null);
  const [nota, setNota] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pendiente, start] = useTransition();

  const cerrar = (guia: string) => start(async () => {
    setError(null);
    const { error } = await supabase.rpc("torre_cerrar_alerta", { p_cuenta: cuenta, p_guia: guia, p_nota: nota });
    if (error) { setError(error.message); return; }
    setAbierta(null); setNota("");
    router.refresh();
  });

  if (alertas.length === 0) {
    return <Panel titulo="Pagados sin entregar"><p className="text-sm text-muted">Ningún pedido pagado está en novedad ni en devolución.</p></Panel>;
  }
  return (
    <Panel titulo="Pagados sin entregar" className="border-red/40"
      detalle="La clienta pagó y la guía cayó en novedad o devolución. Se cierra solo cuando hay una remisión nueva para ella; si se le devolvió el dinero, ciérralo con una nota.">
      <TablaScroll>
        <thead><tr><th>Días</th><th>Remisión</th><th>Pedido</th><th>Marca</th><th>Transportadora</th><th>Estado</th><th className="text-right">Total</th><th /></tr></thead>
        <tbody>
          {alertas.map((a) => (
            <tr key={a.guia}>
              <td><Chip s="rojo">{a.dias} d</Chip></td>
              <td className="num">{a.remision}</td>
              <td className="num">{a.pedido_tienda ?? "—"}</td>
              <td>{a.marca ?? "—"}</td>
              <td>{a.transportadora ?? "—"}</td>
              <td>{a.estado_u === "DEVOLUCION" ? "Devolución" : a.estado_u === "EN_OFICINA" ? "En oficina" : "Novedad"}</td>
              <td className="num text-right">{dinero(a.total, cuenta)}</td>
              <td>
                {abierta === a.guia ? (
                  <div className="flex items-center gap-2">
                    <input value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Ej.: reembolso por Bold el 16 dic"
                      className="rounded-lg border border-line bg-transparent px-2 py-1 text-sm w-64" />
                    <button type="button" disabled={pendiente || nota.trim().length < 3} onClick={() => cerrar(a.guia)}
                      className="rounded-lg bg-blue px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-40">Cerrar</button>
                    <button type="button" onClick={() => { setAbierta(null); setNota(""); }} className="text-xs text-muted">Cancelar</button>
                  </div>
                ) : (
                  <button type="button" onClick={() => { setAbierta(a.guia); setNota(""); setError(null); }} className="text-xs font-semibold text-blue">Cerrar con nota</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </TablaScroll>
      {error && <p className="text-sm text-red mt-2">{error}</p>}
    </Panel>
  );
}
