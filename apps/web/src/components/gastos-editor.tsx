"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { dinero, entero } from "@/lib/formato";
import { Chip, Panel, TablaScroll, Vacio } from "@/components/ui";

type Categoria = { codigo: string; nombre: string; resta: boolean; orden: number };
type Fijo = { id: number; concepto: string; categoria: string; monto_mensual: number; marca: string | null; desde: string; hasta: string | null; comparte_con: string | null };
type Regla = { id: number; prioridad: number; patron: string; categoria: string; concepto: string | null; gasto_fijo: number | null };
type ReglaPauta = { id: number; prioridad: number; cuenta_ads_patron: string | null; campana_patron: string | null; marca: string; canal: string | null };
type Movimiento = { id: number; fecha: string; categoria: string; concepto: string; monto: number; marca: string | null; origen: string; gasto_fijo: number | null; medio: string | null; tercero: string | null; nota: string | null };
export type DatosGastos = { categorias: Categoria[]; fijos: Fijo[]; reglas: Regla[]; reglasPauta: ReglaPauta[]; movimientos: Movimiento[] };

const input = "rounded-lg border border-line bg-transparent px-2 py-1 text-sm";
const boton = "rounded-lg bg-blue px-2.5 py-1 text-xs font-semibold text-white disabled:opacity-40";

// Fecha del extracto: "2026-11-01", "2026-11-01 00:00:00" o "01/11/2026".
function leerFecha(s: string): string | null {
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return null;
}
// Valor: "-111823.59", "$-111.823,59" o "-111,823.59".
function leerValor(s: string): number | null {
  let t = s.replace(/[$\s]/g, "");
  if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
  else t = t.replace(/,/g, "");
  const n = Number(t);
  return Number.isFinite(n) && t !== "" ? n : null;
}
async function huella(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
const clasificar = (desc: string, reglas: Regla[]) => {
  for (const r of reglas) {
    try { if (new RegExp(r.patron, "i").test(desc)) return r; } catch { /* regla mal escrita: se ignora */ }
  }
  return null;
};

export function GastosEditor({ cuenta, datos, esDueno }: { cuenta: string; datos: DatosGastos; esDueno: boolean }) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  const [error, setError] = useState<string | null>(null);
  const [pendiente, start] = useTransition();
  const $ = (v: unknown) => dinero(v, cuenta);
  const nombreCat = (c: string) => datos.categorias.find((x) => x.codigo === c)?.nombre ?? c;

  const nulo = (s: string) => (s.trim() === "" ? null : s.trim());
  const correr = (fn: () => PromiseLike<{ error: { message: string } | null }>) => start(async () => {
    setError(null);
    const { error } = await fn();
    if (error) { setError(error.message); return; }
    router.refresh();
  });

  // ---- importar extracto (pegar desde Excel: FECHA, IDENTIFICADOR, DESCRIPCION, VALOR[, SALDO])
  const [pegado, setPegado] = useState("");
  const [medio, setMedio] = useState("Bold");
  const filas = useMemo(() => pegado.split(/\r?\n/).map((l) => l.split("\t")).flatMap((c) => {
    if (c.length < 4) return [];
    const fecha = leerFecha(c[0]); const valor = leerValor(c[3]);
    if (!fecha || valor == null || valor === 0) return [];
    const descripcion = c[2].trim();
    const r = clasificar(descripcion, datos.reglas);
    return [{ fecha, identificador: c[1].trim(), descripcion, valor, categoria: r?.categoria ?? "sin_clasificar", concepto: r?.concepto || descripcion, gasto_fijo: r?.gasto_fijo ?? null }];
  }), [pegado, datos.reglas]);
  const resumenImport = Object.entries(filas.reduce<Record<string, { n: number; monto: number }>>((a, f) => {
    a[f.categoria] ??= { n: 0, monto: 0 }; a[f.categoria].n++; a[f.categoria].monto += -f.valor; return a;
  }, {})).sort((a, b) => b[1].monto - a[1].monto);
  const importar = () => correr(async () => {
    const rows = await Promise.all(filas.map(async (f) => ({
      cuenta, fecha: f.fecha, categoria: f.categoria, concepto: f.concepto.slice(0, 200), monto: -f.valor, origen: "extracto",
      gasto_fijo: f.gasto_fijo, medio: nulo(medio), ref: await huella(`${medio}|${f.fecha}|${f.identificador}|${f.descripcion}|${f.valor}`),
    })));
    const r = await supabase.from("app_gastos").upsert(rows, { onConflict: "cuenta,ref", ignoreDuplicates: true });
    if (!r.error) setPegado("");
    return r;
  });

  // ---- movimientos del periodo
  const [soloSin, setSoloSin] = useState(false);
  const movs = datos.movimientos.filter((m) => !soloSin || m.categoria === "sin_clasificar");

  // ---- formularios
  const hoy = new Date().toISOString().slice(0, 10);
  const [nuevo, setNuevo] = useState({ fecha: hoy, categoria: "otros_gastos", concepto: "", monto: "", marca: "" });
  const [fijo, setFijo] = useState({ concepto: "", categoria: "operacion", monto_mensual: "", marca: "", desde: `${hoy.slice(0, 8)}01` });
  const [regla, setRegla] = useState({ patron: "", categoria: "sin_clasificar", concepto: "", prioridad: "100", gasto_fijo: "" });
  const [rp, setRp] = useState({ cuenta_ads_patron: "", campana_patron: "", marca: "", canal: "", prioridad: "100" });

  const selectCat = (valor: string, onChange: (v: string) => void, soloResta = false) => (
    <select value={valor} onChange={(e) => onChange(e.target.value)} className={input} disabled={!esDueno}>
      {datos.categorias.filter((c) => !soloResta || c.resta).map((c) => <option key={c.codigo} value={c.codigo}>{c.nombre}</option>)}
    </select>
  );

  return (
    <div className="space-y-6 mb-10">
      <h2 className="text-2xl font-light">Gastos y reglas</h2>
      {!esDueno && <p className="text-sm text-muted">Solo el dueño registra gastos y reglas; aquí los ves.</p>}
      {error && <p className="text-sm text-red">{error}</p>}

      {esDueno && (
        <Panel titulo="Importar extracto" detalle="Escribe de qué cuenta o tarjeta es, abre el xlsx del banco, selecciona las filas (FECHA, IDENTIFICADOR, DESCRIPCION, VALOR) y pégalas aquí. Se clasifican con las reglas; lo que no coincide queda “Sin clasificar”. Una línea ya importada no se repite.">
          <input value={medio} onChange={(e) => setMedio(e.target.value)} placeholder="Cuenta o tarjeta (ej.: Bold)" className={`${input} w-56 mb-2`} />
          <textarea value={pegado} onChange={(e) => setPegado(e.target.value)} rows={4} placeholder="Pega aquí las filas copiadas del Excel"
            className={`${input} w-full font-mono text-xs`} />
          {filas.length > 0 && (
            <div className="mt-3 space-y-3">
              <TablaScroll>
                <thead><tr><th>Categoría</th><th className="text-right">Líneas</th><th className="text-right">Salida neta</th></tr></thead>
                <tbody>
                  {resumenImport.map(([c, x]) => (
                    <tr key={c}><td>{c === "sin_clasificar" ? <Chip s="naranja">Sin clasificar</Chip> : nombreCat(c)}</td>
                      <td className="num text-right">{entero(x.n)}</td><td className="num text-right">{$(x.monto)}</td></tr>
                  ))}
                </tbody>
              </TablaScroll>
              <button type="button" className={boton} disabled={pendiente} onClick={importar}>Guardar {entero(filas.length)} líneas</button>
            </div>
          )}
        </Panel>
      )}

      <Panel titulo="Movimientos del periodo" detalle="Positivo = salida de plata. Cambia la categoría de lo que quedó sin clasificar; las que no restan (pauta pagada, mercancía, traslados, ventas liquidadas, socios) no afectan la utilidad."
        accion={<label className="text-xs text-muted flex items-center gap-1"><input type="checkbox" checked={soloSin} onChange={(e) => setSoloSin(e.target.checked)} /> Solo sin clasificar</label>}>
        {movs.length === 0 ? <Vacio>Sin movimientos en el periodo.</Vacio> : (
          <TablaScroll>
            <thead><tr><th>Fecha</th><th>Concepto</th><th>Categoría</th><th className="text-right">Monto</th><th>A quién / de quién</th><th>Qué es</th><th>Cuenta</th><th /></tr></thead>
            <tbody>
              {movs.map((m) => (
                <tr key={m.id}>
                  <td className="num">{m.fecha}</td>
                  <td className="text-xs">{m.concepto}{m.gasto_fijo ? <span className="text-muted"> · pago de fijo</span> : null}</td>
                  <td>{selectCat(m.categoria, (v) => correr(() => supabase.from("app_gastos").update({ categoria: v }).eq("id", m.id)))}</td>
                  <td className="num text-right">{$(m.monto)}</td>
                  <td>{esDueno ? <input defaultValue={m.tercero ?? ""} placeholder="Persona o empresa" className={`${input} w-40`}
                    onBlur={(e) => { const v = nulo(e.target.value); if (v !== m.tercero) correr(() => supabase.from("app_gastos").update({ tercero: v }).eq("id", m.id)); }} /> : m.tercero ?? "—"}</td>
                  <td>{esDueno ? <input defaultValue={m.nota ?? ""} placeholder="Servicio, compra, venta…" className={`${input} w-52`}
                    onBlur={(e) => { const v = nulo(e.target.value); if (v !== m.nota) correr(() => supabase.from("app_gastos").update({ nota: v }).eq("id", m.id)); }} /> : m.nota ?? "—"}</td>
                  <td className="text-muted text-xs">{m.medio ?? m.origen}</td>
                  <td>{esDueno && <button type="button" className="text-xs text-red" disabled={pendiente}
                    onClick={() => correr(() => supabase.from("app_gastos").delete().eq("id", m.id))}>Quitar</button>}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        )}
        {esDueno && (
          <div className="flex flex-wrap items-center gap-2 mt-4">
            <input type="date" value={nuevo.fecha} onChange={(e) => setNuevo({ ...nuevo, fecha: e.target.value })} className={input} />
            {selectCat(nuevo.categoria, (v) => setNuevo({ ...nuevo, categoria: v }))}
            <input value={nuevo.concepto} onChange={(e) => setNuevo({ ...nuevo, concepto: e.target.value })} placeholder="Concepto" className={`${input} w-56`} />
            <input value={nuevo.monto} onChange={(e) => setNuevo({ ...nuevo, monto: e.target.value })} placeholder="Monto" inputMode="decimal" className={`${input} w-32`} />
            <input value={nuevo.marca} onChange={(e) => setNuevo({ ...nuevo, marca: e.target.value })} placeholder="Marca (opcional)" className={`${input} w-36`} />
            <button type="button" className={boton} disabled={pendiente || !nuevo.concepto.trim() || leerValor(nuevo.monto) == null}
              onClick={() => correr(() => supabase.from("app_gastos").insert({ cuenta, fecha: nuevo.fecha, categoria: nuevo.categoria, concepto: nuevo.concepto.trim(),
                monto: leerValor(nuevo.monto), marca: nulo(nuevo.marca), origen: "manual" }))}>Agregar gasto</button>
          </div>
        )}
      </Panel>

      <Panel titulo="Gastos fijos" detalle="Se causan por día (monto del mes ÷ días del mes) desde la fecha de inicio. Para dejar de causarlo, ponle fecha de fin.">
        {datos.fijos.length === 0 ? <Vacio>Sin gastos fijos.</Vacio> : (
          <TablaScroll>
            <thead><tr><th>Concepto</th><th>Categoría</th><th>Marca</th><th className="text-right">Al mes</th><th>Desde</th><th>Hasta</th></tr></thead>
            <tbody>
              {datos.fijos.map((x) => (
                <tr key={x.id}>
                  <td>{x.concepto}{x.comparte_con ? <span className="text-muted"> · otra cuenta asume su % de guías</span> : null}</td><td>{nombreCat(x.categoria)}</td><td>{x.marca ?? "Compartido"}</td>
                  <td className="num text-right">{$(x.monto_mensual)}</td><td className="num">{x.desde}</td>
                  <td>{esDueno ? <input type="date" defaultValue={x.hasta ?? ""} className={input}
                    onBlur={(e) => { const v = nulo(e.target.value); if (v !== x.hasta) correr(() => supabase.from("app_gastos_fijos").update({ hasta: v }).eq("id", x.id)); }} />
                    : x.hasta ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        )}
        {esDueno && (
          <div className="flex flex-wrap items-center gap-2 mt-4">
            <input value={fijo.concepto} onChange={(e) => setFijo({ ...fijo, concepto: e.target.value })} placeholder="Concepto (ej.: fee de operación)" className={`${input} w-56`} />
            {selectCat(fijo.categoria, (v) => setFijo({ ...fijo, categoria: v }), true)}
            <input value={fijo.monto_mensual} onChange={(e) => setFijo({ ...fijo, monto_mensual: e.target.value })} placeholder="Monto al mes" inputMode="decimal" className={`${input} w-32`} />
            <input value={fijo.marca} onChange={(e) => setFijo({ ...fijo, marca: e.target.value })} placeholder="Marca (opcional)" className={`${input} w-36`} />
            <input type="date" value={fijo.desde} onChange={(e) => setFijo({ ...fijo, desde: e.target.value })} className={input} />
            <button type="button" className={boton} disabled={pendiente || !fijo.concepto.trim() || leerValor(fijo.monto_mensual) == null}
              onClick={() => correr(() => supabase.from("app_gastos_fijos").insert({ cuenta, concepto: fijo.concepto.trim(), categoria: fijo.categoria,
                monto_mensual: leerValor(fijo.monto_mensual), marca: nulo(fijo.marca), desde: fijo.desde }))}>Agregar fijo</button>
          </div>
        )}
      </Panel>

      <div className="grid lg:grid-cols-2 gap-6">
        <Panel titulo="Reglas del extracto" detalle="Expresión regular sobre la descripción del banco; gana la de menor prioridad. Si la línea es el pago de un gasto fijo, elígelo para no restarlo dos veces.">
          {datos.reglas.length === 0 ? <Vacio>Sin reglas.</Vacio> : (
            <TablaScroll>
              <thead><tr><th>Prio.</th><th>Patrón</th><th>Categoría</th><th>Concepto</th><th /></tr></thead>
              <tbody>
                {datos.reglas.map((r) => (
                  <tr key={r.id}>
                    <td className="num">{r.prioridad}</td><td className="font-mono text-xs">{r.patron}</td><td>{nombreCat(r.categoria)}</td>
                    <td className="text-xs">{r.concepto ?? "—"}{r.gasto_fijo ? <span className="text-muted"> · fijo</span> : null}</td>
                    <td>{esDueno && <button type="button" className="text-xs text-red" disabled={pendiente}
                      onClick={() => correr(() => supabase.from("app_gastos_reglas").delete().eq("id", r.id))}>Quitar</button>}</td>
                  </tr>
                ))}
              </tbody>
            </TablaScroll>
          )}
          {esDueno && (
            <div className="flex flex-wrap items-center gap-2 mt-4">
              <input value={regla.prioridad} onChange={(e) => setRegla({ ...regla, prioridad: e.target.value })} className={`${input} w-16`} inputMode="numeric" />
              <input value={regla.patron} onChange={(e) => setRegla({ ...regla, patron: e.target.value })} placeholder="Patrón (ej.: TUACTIVID)" className={`${input} w-44 font-mono`} />
              {selectCat(regla.categoria, (v) => setRegla({ ...regla, categoria: v }))}
              <input value={regla.concepto} onChange={(e) => setRegla({ ...regla, concepto: e.target.value })} placeholder="Concepto" className={`${input} w-40`} />
              <select value={regla.gasto_fijo} onChange={(e) => setRegla({ ...regla, gasto_fijo: e.target.value })} className={input}>
                <option value="">No es pago de un fijo</option>
                {datos.fijos.map((x) => <option key={x.id} value={x.id}>Pago de: {x.concepto}</option>)}
              </select>
              <button type="button" className={boton} disabled={pendiente || !regla.patron.trim()}
                onClick={() => correr(() => supabase.from("app_gastos_reglas").insert({ cuenta, prioridad: Number(regla.prioridad) || 100, patron: regla.patron.trim(),
                  categoria: regla.categoria, concepto: nulo(regla.concepto), gasto_fijo: regla.gasto_fijo ? Number(regla.gasto_fijo) : null }))}>Agregar regla</button>
            </div>
          )}
        </Panel>

        <Panel titulo="Reglas de pauta" detalle="Asignan cada campaña de Meta a una marca y un canal (expresiones regulares sobre la cuenta publicitaria y la campaña). Gana la de menor prioridad.">
          {datos.reglasPauta.length === 0 ? <Vacio>Sin reglas: toda la pauta sale “Sin asignar”.</Vacio> : (
            <TablaScroll>
              <thead><tr><th>Prio.</th><th>Cuenta</th><th>Campaña</th><th>Marca</th><th>Canal</th><th /></tr></thead>
              <tbody>
                {datos.reglasPauta.map((r) => (
                  <tr key={r.id}>
                    <td className="num">{r.prioridad}</td><td className="font-mono text-xs">{r.cuenta_ads_patron ?? "*"}</td>
                    <td className="font-mono text-xs">{r.campana_patron ?? "*"}</td><td>{r.marca}</td><td>{r.canal === "whatsapp" ? "WhatsApp" : r.canal === "tienda" ? "Tienda" : "—"}</td>
                    <td>{esDueno && <button type="button" className="text-xs text-red" disabled={pendiente}
                      onClick={() => correr(() => supabase.from("app_publicidad_reglas").delete().eq("id", r.id))}>Quitar</button>}</td>
                  </tr>
                ))}
              </tbody>
            </TablaScroll>
          )}
          {esDueno && (
            <div className="flex flex-wrap items-center gap-2 mt-4">
              <input value={rp.prioridad} onChange={(e) => setRp({ ...rp, prioridad: e.target.value })} className={`${input} w-16`} inputMode="numeric" />
              <input value={rp.cuenta_ads_patron} onChange={(e) => setRp({ ...rp, cuenta_ads_patron: e.target.value })} placeholder="Cuenta (opcional)" className={`${input} w-36 font-mono`} />
              <input value={rp.campana_patron} onChange={(e) => setRp({ ...rp, campana_patron: e.target.value })} placeholder="Campaña (ej.: BODY|TANGA)" className={`${input} w-44 font-mono`} />
              <input value={rp.marca} onChange={(e) => setRp({ ...rp, marca: e.target.value })} placeholder="Marca" className={`${input} w-28`} />
              <select value={rp.canal} onChange={(e) => setRp({ ...rp, canal: e.target.value })} className={input}>
                <option value="">Canal: sin definir</option><option value="tienda">Tienda</option><option value="whatsapp">WhatsApp</option>
              </select>
              <button type="button" className={boton} disabled={pendiente || !rp.marca.trim()}
                onClick={() => correr(() => supabase.from("app_publicidad_reglas").insert({ cuenta, prioridad: Number(rp.prioridad) || 100,
                  cuenta_ads_patron: nulo(rp.cuenta_ads_patron), campana_patron: nulo(rp.campana_patron), marca: rp.marca.trim(), canal: nulo(rp.canal) }))}>Agregar regla</button>
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
