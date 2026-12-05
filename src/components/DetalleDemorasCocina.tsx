import { X } from 'lucide-react';
import type { DemoraCocina, ViaLlegada } from '../lib/sync/demoraCocina';
import { numeroComanda } from '../lib/pedidosCanal';
import { pedirRecibidoEnCocina } from '../lib/recibidoCocina';

const hora = (iso?: string) => (iso ? new Date(iso).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
const segundos = (n?: number) => (n === undefined ? '—' : n >= 60 ? `${Math.floor(n / 60)} min ${Math.round(n % 60)} s` : `${n.toLocaleString('es-AR')} s`);
/** Hasta 5 s está bien, hasta 15 s es lento, más es un problema. */
const color = (n?: number) => (n === undefined ? 'text-slate-400' : n > 15 ? 'text-red-600 font-bold' : n > 5 ? 'text-amber-600 font-semibold' : 'text-emerald-700');
const vias: Record<ViaLlegada, string> = {
  en_vivo: 'En vivo',
  revision: 'Revisión',
  verificacion: 'Verificación',
};

/** Dónde se fue el tiempo de un envío: en el celular de la moza o en llegar a este equipo. */
const culpable = (d: DemoraCocina) => {
  if (d.subida === undefined || d.bajada === undefined || d.segundos <= 5) return '';
  return d.subida >= d.bajada ? 'Tardó en salir del equipo de la moza' : 'Tardó en llegar a este equipo';
};

interface Props {
  demoras: DemoraCocina[];
  onClose: () => void;
}

/** Envío por envío: cuánto tardó cada comanda en llegar a este equipo y en qué parte del camino se demoró. */
export function DetalleDemorasCocina({ demoras, onClose }: Props) {
  const lentas = demoras.filter(d => d.segundos > 15);
  const enLaMoza = lentas.filter(d => d.subida !== undefined && d.bajada !== undefined && d.subida >= d.bajada).length;
  const enLlegar = lentas.filter(d => d.subida !== undefined && d.bajada !== undefined && d.subida < d.bajada).length;
  const vistas = demoras.filter(d => d.visto !== undefined);
  const promedioVisto = vistas.length ? Math.round(vistas.reduce((suma, d) => suma + (d.visto as number), 0) / vistas.length) : undefined;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-end sm:items-center justify-center z-[60] p-0 sm:p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-6xl max-h-[92vh] flex flex-col">
        <div className="flex items-start justify-between gap-4 p-5 border-b border-slate-100">
          <div>
            <h3 className="font-bold text-slate-800 text-lg">Cuánto tarda cada comanda en llegar</h3>
            <p className="text-sm text-slate-500">
              Los últimos {demoras.length} envíos que llegaron a este equipo, del más nuevo al más viejo.
              {lentas.length > 0 && ` ${lentas.length} tardaron más de 15 s: ${enLaMoza} por el equipo de la moza y ${enLlegar} en llegar acá.`}
              {pedirRecibidoEnCocina && promedioVisto !== undefined && ` Desde que aparece en pantalla, la cocina la ve en ${segundos(promedioVisto)} en promedio.`}
            </p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 shrink-0" aria-label="Cerrar">
            <X size={18} />
          </button>
        </div>

        <div className="overflow-auto">
          {demoras.length === 0 ? (
            <p className="p-8 text-center text-sm text-slate-400">Todavía no llegó ningún envío desde que se actualizó el sistema.</p>
          ) : (
            <>
            {/* En el celular: una tarjeta por envío, con todos los datos a la vista. */}
            <div className="sm:hidden divide-y divide-slate-100">
              {demoras.map(d => (
                <div key={`m-${d.pedido_id}|${d.enviado_at}`} className={`px-4 py-3 space-y-2 ${d.segundos > 15 ? 'bg-red-50/40' : ''}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-slate-800">
                        Mesa {d.mesa || '—'} <span className="font-mono text-xs text-slate-500">#{numeroComanda(d.pedido_id)}</span>
                      </p>
                      <p className="text-xs text-slate-500">Enviada {hora(d.enviado_at)}{d.moza ? ` · ${d.moza}` : ''}</p>
                      {d.detalle && <p className="text-xs text-slate-600 mt-0.5 line-clamp-2">{d.detalle}</p>}
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[11px] text-slate-400">Total</p>
                      <p className={`text-base ${color(d.segundos)}`}>{segundos(d.segundos)}</p>
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-lg bg-slate-50 px-2 py-1.5">
                      <p className="text-[10px] text-slate-500 leading-tight">Moza → servidor</p>
                      <p className={`text-sm ${color(d.subida)}`}>{segundos(d.subida)}</p>
                    </div>
                    <div className="rounded-lg bg-slate-50 px-2 py-1.5">
                      <p className="text-[10px] text-slate-500 leading-tight">Servidor → acá</p>
                      <p className={`text-sm ${color(d.bajada)}`}>{segundos(d.bajada)}</p>
                    </div>
                    <div className="rounded-lg bg-slate-50 px-2 py-1.5">
                      <p className="text-[10px] text-slate-500 leading-tight">Cómo llegó</p>
                      <p className="text-sm text-slate-700">{d.via ? vias[d.via] : '—'}</p>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Apareció {hora(d.llegado_at)}
                    {pedirRecibidoEnCocina && ` · Cocina lo vio en ${d.visto === undefined ? '—' : segundos(d.visto)}`}
                  </p>
                  {culpable(d) && <p className="text-[11px] font-medium text-red-600">{culpable(d)}</p>}
                  {d.subida === undefined && <p className="text-[11px] text-slate-400">Medido antes de la actualización: sin el detalle por partes.</p>}
                </div>
              ))}
            </div>

            <table className="hidden sm:table w-full text-sm">
              <thead className="bg-slate-50 text-xs text-slate-500 sticky top-0">
                <tr>
                  <th className="text-left font-semibold px-3 py-2">Enviada</th>
                  <th className="text-left font-semibold px-3 py-2">Comanda</th>
                  <th className="text-left font-semibold px-3 py-2">Mesa</th>
                  <th className="text-left font-semibold px-3 py-2">Qué se mandó</th>
                  <th className="text-left font-semibold px-3 py-2">Quién</th>
                  <th className="text-right font-semibold px-3 py-2" title="Desde que se tocó Enviar hasta que llegó acá">Total</th>
                  <th className="text-right font-semibold px-3 py-2" title="Lo que tardó el equipo de la moza en subirla al servidor">Moza → servidor</th>
                  <th className="text-right font-semibold px-3 py-2" title="Lo que tardó en bajar del servidor a este equipo">Servidor → acá</th>
                  <th className="text-left font-semibold px-3 py-2" title="En vivo: llegó sola al instante. Revisión: la trajo la revisión de cada pocos segundos. Verificación: la trajo la revisión completa.">Cómo llegó</th>
                  <th className="text-left font-semibold px-3 py-2" title="Hora en que apareció en esta pantalla">Apareció</th>
                  {pedirRecibidoEnCocina && <th className="text-right font-semibold px-3 py-2" title="Desde que apareció en pantalla hasta que la cocina tocó Recibido">Cocina lo vio en</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {demoras.map(d => (
                  <tr key={`${d.pedido_id}|${d.enviado_at}`} className={d.segundos > 15 ? 'bg-red-50/40' : ''}>
                    <td className="px-3 py-2 whitespace-nowrap text-slate-700">{hora(d.enviado_at)}</td>
                    <td className="px-3 py-2 font-mono text-xs text-slate-700 whitespace-nowrap">#{numeroComanda(d.pedido_id)}</td>
                    <td className="px-3 py-2 text-slate-700">{d.mesa || '—'}</td>
                    <td className="px-3 py-2 text-slate-600 max-w-[16rem]">
                      <span className="line-clamp-2">{d.detalle || '—'}</span>
                      {culpable(d) && <span className="block text-[11px] text-red-600">{culpable(d)}</span>}
                    </td>
                    <td className="px-3 py-2 text-slate-600 whitespace-nowrap">{d.moza || '—'}</td>
                    <td className={`px-3 py-2 text-right whitespace-nowrap ${color(d.segundos)}`}>{segundos(d.segundos)}</td>
                    <td className={`px-3 py-2 text-right whitespace-nowrap ${color(d.subida)}`}>{segundos(d.subida)}</td>
                    <td className={`px-3 py-2 text-right whitespace-nowrap ${color(d.bajada)}`}>{segundos(d.bajada)}</td>
                    <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{d.via ? vias[d.via] : '—'}</td>
                    <td className="px-3 py-2 text-slate-700 whitespace-nowrap">{hora(d.llegado_at)}</td>
                    {pedirRecibidoEnCocina && (
                      <td className={`px-3 py-2 text-right whitespace-nowrap ${d.visto === undefined ? 'text-slate-400' : d.visto > 120 ? 'text-red-600 font-bold' : d.visto > 30 ? 'text-amber-600 font-semibold' : 'text-emerald-700'}`}>
                        {d.visto === undefined ? 'Sin ver' : segundos(d.visto)}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
            </>
          )}
        </div>

        <p className="px-5 py-3 border-t border-slate-100 text-xs text-slate-400">
          Las horas salen del reloj de cada equipo y del servidor: si un reloj está corrido, la división entre las dos partes puede correrse unos segundos.
          Si "Servidor → acá" es alto y "Cómo llegó" no dice "En vivo", la conexión en vivo de este equipo estaba caída o la pantalla apagada.
        </p>
      </div>
    </div>
  );
}
