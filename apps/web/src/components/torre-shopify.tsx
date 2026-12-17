import { dinero, entero, fechaHora } from "@/lib/formato";
import { Chip, Panel, TablaScroll, Vacio } from "@/components/ui";

export type DatosTorreShopify = {
  generado: string;
  dias: number;
  sin_orden: { marca: string; pedido: string; creado: string; total: number; pasarela: string | null; estado_financiero: string | null; dias: number }[];
  cambios_vinculo: { marca: string; variante: string; variante_texto: string; articulo_antes: string; articulo_ahora: string; desde: string }[];
  resumen: { marca: string; pedidos: number; en_effi: number; sin_orden: number }[];
};

// Cuadre Shopify → Effi (etapa 4). Tolerancia de Mano: 0 % de pérdida entre la tienda y Effi.
// Un pedido sale de la lista cuando su orden aparece en Effi o cuando se cancela en Shopify.
export function TorreShopify({ cuenta, datos }: { cuenta: string; datos: DatosTorreShopify }) {
  const $ = (v: unknown) => dinero(v, cuenta);
  const perdidos = datos.sin_orden;
  const resumen = datos.resumen.map((r) => `${r.marca}: ${entero(r.en_effi)} de ${entero(r.pedidos)}`).join(" · ");
  return (
    <>
      <Panel titulo="Pedidos de Shopify que no llegaron a Effi" className={perdidos.length ? "border-red/40" : ""}
        detalle={<>Pedidos vivos con más de 2 horas y sin orden en Effi. Salen al crearse la orden, al cancelarlos en Shopify o al ponerles la etiqueta no-effi (pruebas de demanda sin producto en Effi).{resumen && <> Últimos {datos.dias} días: {resumen}.</>}</>}>
        {perdidos.length === 0 ? <Vacio>Todos los pedidos de la tienda tienen su orden en Effi.</Vacio> : (
          <TablaScroll>
            <thead><tr><th>Edad</th><th>Pedido</th><th>Marca</th><th>Pago</th><th className="text-right">Total</th><th>Creado</th></tr></thead>
            <tbody>
              {perdidos.map((p) => (
                <tr key={`${p.marca}-${p.pedido}`}>
                  <td><Chip s={p.dias >= 1 ? "rojo" : "naranja"}>{p.dias >= 1 ? `${p.dias} d` : "hoy"}</Chip></td>
                  <td className="num">{p.pedido}</td>
                  <td>{p.marca}</td>
                  <td>{p.pasarela ?? "—"}</td>
                  <td className="num text-right">{$(p.total)}</td>
                  <td className="text-muted">{fechaHora(p.creado)}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        )}
      </Panel>

      {datos.cambios_vinculo.length > 0 && (
        <Panel titulo="Variantes que cambiaron de artículo en Effi" detalle={`Últimos ${datos.dias} días. Confirma que el cambio de vínculo fue a propósito: si no, el inventario se descuenta del artículo equivocado.`}>
          <TablaScroll>
            <thead><tr><th>Variante de Shopify</th><th>Marca</th><th className="text-right">Artículo antes</th><th className="text-right">Artículo ahora</th><th>Desde</th></tr></thead>
            <tbody>
              {datos.cambios_vinculo.map((c) => (
                <tr key={`${c.variante}-${c.articulo_ahora}`}>
                  <td>{c.variante_texto}</td>
                  <td>{c.marca}</td>
                  <td className="num text-right">{c.articulo_antes}</td>
                  <td className="num text-right">{c.articulo_ahora}</td>
                  <td className="text-muted">{fechaHora(c.desde)}</td>
                </tr>
              ))}
            </tbody>
          </TablaScroll>
        </Panel>
      )}
    </>
  );
}
