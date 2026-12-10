import { useState } from 'react';
import { Check, Divide, Minus, Plus, Send, Share2, Trash2, UserPlus } from 'lucide-react';
import type { Pedido } from '../lib/types';
import {
  CASI_NADA,
  compartirUnidad,
  envioCobrado,
  errorEnvioPersona,
  itemsLibresParaDividir,
  mediosPorPersona,
  nuevaPersona,
  precioUnidad,
  repartirEnPartesIguales,
  sinAsignar,
  subtotalesDivision,
  textoCantidad,
  unidadesAsignadas,
  type PersonaDivision,
} from '../lib/pagosParciales';
import { DetalleItem } from './OpcionesProducto';

const plata = (monto: number) => `$${monto.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
const nombrePersona = (p: PersonaDivision, indice: number) => p.persona.trim() || `Persona ${indice + 1}`;
const exacto = (n: number) => Math.round(n * 1e9) / 1e9;

type Props = {
  pedido: Pedido;
  personas: PersonaDivision[];
  activa: number;
  onCambiar: (personas: PersonaDivision[]) => void;
  onActiva: (indice: number) => void;
  /** Manda a esa persona sola a caja. Devuelve el error, o '' si salió bien. */
  onMandarPersona?: (persona: PersonaDivision, indice: number) => string;
};

/**
 * La moza reparte la cuenta antes de mandarla a caja: cada persona con sus productos y cómo paga.
 * Puede dividir todo en partes iguales con un toque, o compartir un producto entre varios (media pizza cada uno).
 */
export default function DividirAlPedirCobro({ pedido, personas, activa, onCambiar, onActiva, onMandarPersona }: Props) {
  const persona = personas[activa];
  // Sin lo ya pagado ni lo reservado para personas que están en caja.
  const porPagar = itemsLibresParaDividir(pedido);
  const envios = (pedido.envios_caja || []).filter(e => e.estado === 'en_caja');
  const [enviada, setEnviada] = useState('');
  const [errorEnvio, setErrorEnvio] = useState('');
  const problemaEnvio = errorEnvioPersona(pedido, persona, nombrePersona(persona, activa));
  /** La persona se va antes: se manda sola a caja y se saca de la lista; se sigue con los demás. */
  const mandarSola = () => {
    if (!onMandarPersona || problemaEnvio) return;
    const nombre = nombrePersona(persona, activa);
    const error = onMandarPersona(persona, activa);
    if (error) { setErrorEnvio(error); return; }
    setErrorEnvio('');
    setEnviada(nombre);
    setCompartiendo(null);
    const quedan = personas.filter((_, i) => i !== activa);
    onCambiar(quedan.length ? quedan : [nuevaPersona()]);
    onActiva(0);
  };
  const faltan = sinAsignar(pedido, personas);
  const totalSinAsignar = faltan.reduce((suma, f) => suma + f.libres * precioUnidad(f.item), 0);
  const subtotales = subtotalesDivision(pedido, personas);
  const [cuantos, setCuantos] = useState(() => Math.max(2, personas.length, pedido.cantidad_personas || 0));
  const [compartiendo, setCompartiendo] = useState<{ itemId: string; entre: number[] } | null>(null);

  const actualizar = (cambio: Partial<PersonaDivision>) =>
    onCambiar(personas.map((p, i) => (i === activa ? { ...p, ...cambio } : p)));

  const cantidadDe = (itemId: string) => persona.items.find(i => i.item_id === itemId)?.cantidad || 0;
  const ponerCantidad = (itemId: string, cantidad: number) => {
    const resto = persona.items.filter(i => i.item_id !== itemId);
    actualizar({ items: cantidad > CASI_NADA ? [...resto, { item_id: itemId, cantidad: exacto(cantidad) }] : resto });
  };
  const deOtros = (itemId: string) => unidadesAsignadas(personas.filter((_, i) => i !== activa), itemId);

  const todoLoQueQueda = () => {
    const items = porPagar
      .map(({ item, libres }) => ({ item_id: item.id, cantidad: exacto(Math.max(0, libres - deOtros(item.id))) }))
      .filter(i => i.cantidad > CASI_NADA);
    actualizar({ items });
  };

  const partesIguales = () => {
    setCompartiendo(null);
    onCambiar(repartirEnPartesIguales(pedido, cuantos, personas));
    onActiva(0);
  };

  const agregarPersona = () => {
    onCambiar([...personas, nuevaPersona()]);
    onActiva(personas.length);
  };
  const sacarPersona = () => {
    setCompartiendo(null);
    onCambiar(personas.filter((_, i) => i !== activa));
    onActiva(Math.max(0, activa - 1));
  };

  /** Lo que queda sin repartir de un producto (hasta una unidad) se divide entre los elegidos. */
  const confirmarCompartir = () => {
    if (!compartiendo) return;
    const fila = porPagar.find(f => f.item.id === compartiendo.itemId);
    if (!fila) return;
    const queda = exacto(fila.libres - unidadesAsignadas(personas, fila.item.id));
    onCambiar(compartirUnidad(personas, fila.item.id, [...compartiendo.entre].sort((a, b) => a - b), Math.min(1, queda)));
    setCompartiendo(null);
  };

  return (
    <div className="space-y-4">
      {envios.length > 0 && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
          <p className="mb-1.5 text-xs font-semibold text-blue-800">Ya mandaste a caja</p>
          <ul className="space-y-1 text-sm">
            {envios.map(e => (
              <li key={e.id} className="flex items-center justify-between gap-2">
                <span className="font-medium text-slate-800">{envioCobrado(pedido, e.id) ? '✓ ' : ''}{e.persona}</span>
                <span className="text-xs text-slate-600">{envioCobrado(pedido, e.id) ? 'Pagó' : `${plata(e.subtotal)} · esperando en caja`}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {enviada && (
        <p role="status" className="flex items-center gap-1.5 rounded-lg bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800">
          <Check size={16} />{enviada} ya está en caja. Seguí con los demás, o cerrá y la mesa sigue abierta.
        </p>
      )}
      {/* Partes iguales con un toque: todo lo que hay, dividido entre N. */}
      <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-2">
        <Divide size={18} className="shrink-0 text-slate-500" />
        <span className="text-sm font-medium text-slate-700">Partes iguales entre</span>
        <div className="flex items-center">
          <button type="button" aria-label="Una persona menos" onClick={() => setCuantos(n => Math.max(2, n - 1))} className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600"><Minus size={14} /></button>
          <span aria-label="Cantidad de personas" className="w-7 text-center text-base font-bold text-slate-800">{cuantos}</span>
          <button type="button" aria-label="Una persona más" onClick={() => setCuantos(n => Math.min(20, n + 1))} className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600"><Plus size={14} /></button>
        </div>
        <button type="button" onClick={partesIguales} className="ml-auto h-9 rounded-lg bg-slate-800 px-3 text-sm font-semibold text-white hover:bg-slate-700">
          Dividir
        </button>
      </div>

      {/* Quién paga: una pestaña por persona, con lo que lleva sumado. */}
      <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
        {personas.map((p, i) => {
          const lista = p.items.length > 0 && Boolean(p.metodo_pago);
          return (
            <button
              key={i}
              type="button"
              aria-pressed={i === activa}
              onClick={() => { setCompartiendo(null); onActiva(i); }}
              className={`shrink-0 rounded-xl border-2 px-3 py-2 text-left text-sm transition-all ${
                i === activa ? 'border-emerald-500 bg-emerald-50' : lista ? 'border-slate-200 bg-white' : 'border-dashed border-slate-300 bg-slate-50'
              }`}
            >
              <span className="block max-w-[8rem] truncate font-semibold text-slate-800">{nombrePersona(p, i)}</span>
              <span className={`block text-xs ${subtotales[i] > 0 ? 'text-slate-600' : 'text-slate-400'}`}>{subtotales[i] > 0 ? plata(subtotales[i]) : 'Sin productos'}</span>
            </button>
          );
        })}
        <button
          type="button"
          onClick={agregarPersona}
          className="flex shrink-0 items-center gap-1.5 rounded-xl border-2 border-dashed border-slate-300 px-3 py-2 text-sm font-medium text-slate-600 hover:border-emerald-400 hover:text-emerald-700"
        >
          <UserPlus size={16} />Persona
        </button>
      </div>

      <div className="space-y-3 rounded-2xl border border-slate-200 p-3">
        <div className="flex items-center gap-2">
          <input
            aria-label="Nombre de quien paga"
            value={persona.persona}
            onChange={e => actualizar({ persona: e.target.value })}
            placeholder={`Persona ${activa + 1} (nombre o seña, opcional)`}
            className="h-11 min-w-0 flex-1 rounded-lg border border-slate-200 px-3 text-base text-slate-800 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-200"
          />
          {personas.length > 2 && (
            <button type="button" onClick={sacarPersona} aria-label={`Sacar a ${nombrePersona(persona, activa)}`} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-500 hover:border-red-200 hover:text-red-600">
              <Trash2 size={16} />
            </button>
          )}
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <p className="text-sm font-semibold text-slate-700">¿Qué paga?</p>
            <button type="button" onClick={todoLoQueQueda} className="text-xs font-semibold text-emerald-700 hover:underline">
              Todo lo que queda
            </button>
          </div>
          <ul className="divide-y divide-slate-100 rounded-xl border border-slate-100">
            {porPagar.map(({ item, libres }) => {
              const nombre = item.producto?.nombre || 'producto';
              const mias = cantidadDe(item.id);
              const quedan = exacto(libres - deOtros(item.id) - mias);
              const abierto = compartiendo?.itemId === item.id;
              return (
                <li key={item.id} className={`px-3 py-2 text-sm ${mias > CASI_NADA ? 'bg-emerald-50/60' : ''}`}>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-slate-700"><span className="font-semibold">{textoCantidad(libres)}×</span> {item.producto?.nombre || 'Producto'}</p>
                      <DetalleItem opciones={item.opciones} observaciones={item.observaciones} />
                      <p className="text-xs text-slate-400">
                        {plata(precioUnidad(item))} c/u · {quedan > CASI_NADA ? `quedan ${textoCantidad(quedan)} sin repartir` : 'repartido'}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        aria-label={`Sacar un ${nombre}`}
                        disabled={mias <= CASI_NADA}
                        onClick={() => ponerCantidad(item.id, Math.max(0, mias - 1))}
                        className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 text-slate-600 disabled:opacity-30"
                      >
                        <Minus size={16} />
                      </button>
                      <span className="min-w-[1.5rem] text-center text-base font-bold text-slate-800">{textoCantidad(mias)}</span>
                      <button
                        type="button"
                        aria-label={`Sumar un ${nombre}`}
                        disabled={quedan <= CASI_NADA}
                        onClick={() => ponerCantidad(item.id, mias + Math.min(1, quedan))}
                        className="flex h-10 w-10 items-center justify-center rounded-lg border border-emerald-200 bg-white text-emerald-700 disabled:opacity-30"
                      >
                        <Plus size={16} />
                      </button>
                    </div>
                  </div>
                  {quedan > CASI_NADA && personas.length >= 2 && !abierto && (
                    <button
                      type="button"
                      onClick={() => setCompartiendo({ itemId: item.id, entre: personas.map((_, i) => i) })}
                      className="mt-1 flex items-center gap-1 text-xs font-semibold text-blue-700 hover:underline"
                    >
                      <Share2 size={12} />Compartir {quedan >= 1 ? `un ${nombre}` : `lo que queda (${textoCantidad(quedan)})`} entre varios
                    </button>
                  )}
                  {abierto && (
                    <div className="mt-2 rounded-lg border border-blue-200 bg-blue-50 p-2">
                      <p className="mb-1.5 text-xs font-semibold text-blue-800">¿Entre quiénes se comparte?</p>
                      <div className="flex flex-wrap gap-1.5">
                        {personas.map((p, i) => {
                          const elegida = compartiendo.entre.includes(i);
                          return (
                            <button
                              key={i}
                              type="button"
                              aria-pressed={elegida}
                              onClick={() => setCompartiendo({ ...compartiendo, entre: elegida ? compartiendo.entre.filter(x => x !== i) : [...compartiendo.entre, i] })}
                              className={`rounded-full border px-3 py-1.5 text-xs font-medium ${elegida ? 'border-blue-500 bg-white text-blue-800' : 'border-slate-200 bg-slate-50 text-slate-500'}`}
                            >
                              {nombrePersona(p, i)}
                            </button>
                          );
                        })}
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={confirmarCompartir}
                          disabled={compartiendo.entre.length < 2}
                          className="h-9 flex-1 rounded-lg bg-blue-600 text-xs font-semibold text-white disabled:opacity-40"
                        >
                          {compartiendo.entre.length < 2 ? 'Elegí por lo menos dos' : `Compartir entre ${compartiendo.entre.length}`}
                        </button>
                        <button type="button" onClick={() => setCompartiendo(null)} className="h-9 px-2 text-xs text-slate-500">Cancelar</button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>

        <fieldset>
          <legend className="mb-1.5 text-sm font-semibold text-slate-700">¿Cómo paga {nombrePersona(persona, activa)}?</legend>
          <div className="grid grid-cols-3 gap-2">
            {mediosPorPersona.map(medio => (
              <button
                key={medio.id}
                type="button"
                aria-pressed={persona.metodo_pago === medio.id}
                onClick={() => actualizar({ metodo_pago: medio.id })}
                className={`rounded-xl border-2 px-2 py-2 text-xs font-medium transition-all ${
                  persona.metodo_pago === medio.id ? 'border-emerald-500 bg-emerald-50 text-emerald-800' : 'border-slate-100 bg-slate-50 text-slate-600'
                }`}
              >
                {medio.label}
              </button>
            ))}
          </div>
        </fieldset>

        <div className="flex justify-between border-t border-slate-100 pt-2 text-base font-bold text-slate-800">
          <span>Paga {nombrePersona(persona, activa)}</span>
          <span className="text-emerald-700">{plata(subtotales[activa] || 0)}</span>
        </div>

        {onMandarPersona && (
          <div className="space-y-1">
            <button
              type="button"
              onClick={mandarSola}
              disabled={Boolean(problemaEnvio)}
              className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border-2 border-blue-500 bg-white text-sm font-semibold text-blue-700 hover:bg-blue-50 disabled:border-slate-200 disabled:text-slate-400"
            >
              <Send size={15} />Mandar solo a {nombrePersona(persona, activa)} a caja
            </button>
            <p className="text-center text-xs text-slate-500">
              {errorEnvio || (problemaEnvio && persona.items.length ? problemaEnvio : 'Si se va antes: caja le cobra a esta persona y la mesa sigue abierta para los demás.')}
            </p>
          </div>
        )}
      </div>

      <p
        aria-live="polite"
        className={`rounded-lg px-3 py-2 text-sm font-semibold ${faltan.length ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'}`}
      >
        {faltan.length ? `Falta repartir ${plata(totalSinAsignar)}` : 'Toda la cuenta está repartida'}
      </p>
    </div>
  );
}
