import { Minus, Plus, Trash2, UserPlus } from 'lucide-react';
import type { Pedido } from '../lib/types';
import {
  itemsPorPagar,
  mediosPorPersona,
  nuevaPersona,
  precioUnidad,
  sinAsignar,
  subtotalSeleccion,
  unidadesAsignadas,
  type PersonaDivision,
} from '../lib/pagosParciales';
import { DetalleItem } from './OpcionesProducto';

const plata = (monto: number) => `$${monto.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;

const nombrePersona = (p: PersonaDivision, indice: number) => p.persona.trim() || `Persona ${indice + 1}`;

type Props = {
  pedido: Pedido;
  personas: PersonaDivision[];
  activa: number;
  onCambiar: (personas: PersonaDivision[]) => void;
  onActiva: (indice: number) => void;
};

/**
 * La moza reparte la cuenta antes de mandarla a caja: cada persona con sus productos (por unidad) y cómo paga.
 * Caja la recibe armada y cobra a cada una por separado.
 */
export default function DividirAlPedirCobro({ pedido, personas, activa, onCambiar, onActiva }: Props) {
  const persona = personas[activa];
  const porPagar = itemsPorPagar(pedido);
  const faltan = sinAsignar(pedido, personas);
  const totalSinAsignar = faltan.reduce((suma, f) => suma + f.libres * precioUnidad(f.item), 0);

  const actualizar = (cambio: Partial<PersonaDivision>) =>
    onCambiar(personas.map((p, i) => (i === activa ? { ...p, ...cambio } : p)));

  const cantidadDe = (itemId: string) => persona.items.find(i => i.item_id === itemId)?.cantidad || 0;
  const ponerCantidad = (itemId: string, cantidad: number) => {
    const resto = persona.items.filter(i => i.item_id !== itemId);
    actualizar({ items: cantidad > 0 ? [...resto, { item_id: itemId, cantidad }] : resto });
  };

  const todoLoQueQueda = () => {
    const items = porPagar
      .map(({ item, libres }) => {
        const deOtros = unidadesAsignadas(personas.filter((_, i) => i !== activa), item.id);
        return { item_id: item.id, cantidad: Math.max(0, libres - deOtros) };
      })
      .filter(i => i.cantidad > 0);
    actualizar({ items });
  };

  const agregarPersona = () => {
    onCambiar([...personas, nuevaPersona()]);
    onActiva(personas.length);
  };
  const sacarPersona = () => {
    onCambiar(personas.filter((_, i) => i !== activa));
    onActiva(Math.max(0, activa - 1));
  };

  return (
    <div className="space-y-4">
      {/* Quién paga: una pestaña por persona, con lo que lleva sumado. */}
      <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
        {personas.map((p, i) => {
          const subtotal = subtotalSeleccion(pedido, p.items);
          const lista = p.items.length > 0 && Boolean(p.metodo_pago);
          return (
            <button
              key={i}
              type="button"
              aria-pressed={i === activa}
              onClick={() => onActiva(i)}
              className={`shrink-0 rounded-xl border-2 px-3 py-2 text-left text-sm transition-all ${
                i === activa ? 'border-emerald-500 bg-emerald-50' : lista ? 'border-slate-200 bg-white' : 'border-dashed border-slate-300 bg-slate-50'
              }`}
            >
              <span className="block max-w-[8rem] truncate font-semibold text-slate-800">{nombrePersona(p, i)}</span>
              <span className={`block text-xs ${subtotal > 0 ? 'text-slate-600' : 'text-slate-400'}`}>{subtotal > 0 ? plata(subtotal) : 'Sin productos'}</span>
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
              const mias = cantidadDe(item.id);
              const deOtros = unidadesAsignadas(personas.filter((_, i) => i !== activa), item.id);
              const disponibles = libres - deOtros;
              const quedan = disponibles - mias;
              return (
                <li key={item.id} className={`flex items-center gap-2 px-3 py-2 text-sm ${mias > 0 ? 'bg-emerald-50/60' : ''}`}>
                  <div className="min-w-0 flex-1">
                    <p className="text-slate-700"><span className="font-semibold">{libres}×</span> {item.producto?.nombre || 'Producto'}</p>
                    <DetalleItem opciones={item.opciones} observaciones={item.observaciones} />
                    <p className="text-xs text-slate-400">
                      {plata(precioUnidad(item))} c/u · {quedan > 0 ? `quedan ${quedan} sin repartir` : 'repartido'}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      aria-label={`Sacar un ${item.producto?.nombre || 'producto'}`}
                      disabled={mias === 0}
                      onClick={() => ponerCantidad(item.id, mias - 1)}
                      className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 text-slate-600 disabled:opacity-30"
                    >
                      <Minus size={16} />
                    </button>
                    <span className="w-6 text-center text-base font-bold text-slate-800">{mias}</span>
                    <button
                      type="button"
                      aria-label={`Sumar un ${item.producto?.nombre || 'producto'}`}
                      disabled={quedan <= 0}
                      onClick={() => ponerCantidad(item.id, mias + 1)}
                      className="flex h-10 w-10 items-center justify-center rounded-lg border border-emerald-200 bg-white text-emerald-700 disabled:opacity-30"
                    >
                      <Plus size={16} />
                    </button>
                  </div>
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
          <span className="text-emerald-700">{plata(subtotalSeleccion(pedido, persona.items))}</span>
        </div>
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
