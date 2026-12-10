import { useMemo, useState } from 'react';
import { Check, ClipboardList, Divide, Lock, Minus, Plus, Printer, Share2, Undo2, Users } from 'lucide-react';
import type { ListaPrecio, MetodoPago, Pago, Pedido, PropuestaDivision, UnidadesPagadas } from '../lib/types';
import type { Actor } from '../lib/cobroComanda';
import { calcularAjusteLista } from '../lib/listasPreciosStore';
import { imprimirCuentaMesa } from '../lib/cuentaMesa';
import { nombreDelLocal } from '../lib/nombreLocal';
import {
  anularPagoParcial,
  CASI_NADA,
  divisionEnCaja,
  enviosEnCaja,
  itemsPorPagar,
  parteIgualDeLoQueFalta,
  propuestasPendientes,
  seleccionDePropuesta,
  pedidoDeSeleccion,
  registrarPagoParcial,
  subtotalSeleccion,
  textoCantidad,
  totalPagadoParcial,
  totalPorPagar,
  unidadesPagadas,
} from '../lib/pagosParciales';
import { cantidadYProducto } from '../lib/cantidades';

const pesos = (n: number) => `$${n.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;

const metodos: { id: Exclude<MetodoPago, 'tarjeta'>; label: string }[] = [
  { id: 'efectivo', label: 'Efectivo' },
  { id: 'transferencia', label: 'Transferencia' },
  { id: 'debito', label: 'Débito' },
  { id: 'credito', label: 'Crédito' },
  { id: 'mercado_pago', label: 'Mercado Pago' },
  { id: 'mixto', label: 'Mixto' },
];
/**
 * Partes iguales en curso, por comanda: sobrevive a que se cierre y se vuelva a abrir la mesa entre cobro y cobro
 * (después de cada parte aparece el cartel del ticket). Si se recarga la página, la cajera vuelve a tocar "Dividir".
 */
const partesEnCurso = new Map<string, { total: number; cobradas: number }>();

const seleccionComoMapa = (pedido: Pedido, propuesta?: PropuestaDivision): Record<string, number> =>
  propuesta ? Object.fromEntries(seleccionDePropuesta(pedido, propuesta).map(i => [i.item_id, i.cantidad])) : {};
const metodoDe = (propuesta?: PropuestaDivision): Exclude<MetodoPago, 'tarjeta'> =>
  propuesta && propuesta.metodo_pago !== 'tarjeta' ? propuesta.metodo_pago : 'efectivo';
const nombreMetodo = (m: MetodoPago) => metodos.find(x => x.id === m)?.label || (m === 'tarjeta' ? 'Tarjeta' : m);

interface Props {
  pedido: Pedido;
  pagos: Pago[];
  listasPrecios: ListaPrecio[];
  cajaId?: string;
  cajeroId?: string;
  actor: Actor;
  onCobrado: (pago: Pago, pedido: Pedido, cerrado: boolean) => void;
  onAnulado: (pedido: Pedido) => void;
  /** Devolver a la moza una persona que mandó suelta. Devuelve el error, o null si salió bien. */
  onDevolverEnvio?: (envioId: string, motivo: string) => string | null;
  onSalir: () => void;
}

/**
 * Cuenta dividida: se elige una persona, los productos que paga (por unidad), cómo paga y su descuento.
 * Cada persona es un cobro propio (con su ticket o su factura, a elección de la cajera). La mesa queda abierta
 * con lo que falta hasta el último pago.
 */
export function DividirCuenta({ pedido, pagos, listasPrecios, cajaId, cajeroId, actor, onCobrado, onAnulado, onDevolverEnvio, onSalir }: Props) {
  const parciales = pedido.pagos_parciales || [];
  const porPagar = itemsPorPagar(pedido);
  const falta = totalPorPagar(pedido);
  const division = divisionEnCaja(pedido);
  const pendientes = propuestasPendientes(pedido);
  // Personas que la moza mandó sueltas (la mesa sigue abierta para los demás).
  const sueltas = new Set(enviosEnCaja(pedido).map(e => e.id));
  const [devolviendo, setDevolviendo] = useState<{ id: string; motivo: string; error: string } | null>(null);
  const confirmarDevolucion = () => {
    if (!devolviendo || !onDevolverEnvio) return;
    const problema = onDevolverEnvio(devolviendo.id, devolviendo.motivo);
    if (problema) setDevolviendo({ ...devolviendo, error: problema });
    else {
      if (devolviendo.id === propuestaId) limpiar();
      setDevolviendo(null);
    }
  };
  // Si la moza dividió la cuenta, arranca con su primera persona cargada.
  const [inicial] = useState(() => pendientes[0]);
  // O, si estaba cobrando partes iguales, con la parte que sigue.
  const [parteInicial] = useState(() => {
    const enCurso = inicial ? undefined : partesEnCurso.get(pedido.id);
    return enCurso && enCurso.cobradas < enCurso.total && itemsPorPagar(pedido).length ? enCurso : null;
  });
  const [propuestaId, setPropuestaId] = useState<string | undefined>(inicial?.id);
  const [persona, setPersona] = useState(inicial?.persona || (parteInicial ? `Parte ${parteInicial.cobradas + 1} de ${parteInicial.total}` : ''));
  const [seleccion, setSeleccion] = useState<Record<string, number>>(() => (parteInicial
    ? Object.fromEntries(parteIgualDeLoQueFalta(pedido, parteInicial.total - parteInicial.cobradas).map(i => [i.item_id, i.cantidad]))
    : seleccionComoMapa(pedido, inicial)));
  const [metodo, setMetodo] = useState<Exclude<MetodoPago, 'tarjeta'>>(() => metodoDe(inicial));
  const [descuentoManual, setDescuentoManual] = useState<number | null>(null);
  const [pctTexto, setPctTexto] = useState<string | null>(null);
  const [recibido, setRecibido] = useState('');
  const [reparto, setReparto] = useState({ efectivo: '', transferencia: '', debito: '', credito: '' });
  const [error, setError] = useState('');
  const [anulando, setAnulando] = useState<{ pagoId: string; motivo: string } | null>(null);
  const [guardando, setGuardando] = useState(false);
  /** Partes iguales: lo que falta, dividido entre las personas que quedan por pagar. */
  const [cuantos, setCuantos] = useState(() => (parteInicial
    ? Math.max(1, parteInicial.total - parteInicial.cobradas)
    : Math.max(2, (pedido.cantidad_personas || 0) - parciales.length)));
  const [partes, setPartesEstado] = useState<{ total: number; cobradas: number } | null>(parteInicial);
  const setPartes = (valor: { total: number; cobradas: number } | null) => {
    if (valor) partesEnCurso.set(pedido.id, valor);
    else partesEnCurso.delete(pedido.id);
    setPartesEstado(valor);
  };
  /** Producto que paga compartido esta persona (½, ⅓, ¼). */
  const [compartido, setCompartido] = useState<string | null>(null);

  const nombrePorDefecto = `Persona ${parciales.length + 1}`;
  const elegidas: UnidadesPagadas[] = Object.entries(seleccion)
    .filter(([, cantidad]) => cantidad > CASI_NADA)
    .map(([item_id, cantidad]) => ({ item_id, cantidad }));
  const subtotal = subtotalSeleccion(pedido, elegidas);

  // La lista de precios del medio (ej: descuento por efectivo) se aplica sola sobre lo que paga esta persona.
  const lista = metodo === 'mixto' ? null : listasPrecios.find(l => l.metodo_pago === metodo) || null;
  const ajusteLista = useMemo(
    () => (lista && elegidas.length ? calcularAjusteLista(pedidoDeSeleccion(pedido, elegidas), lista) : 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lista, pedido, JSON.stringify(elegidas)],
  );
  const listaEsRecargo = lista?.tipo_ajuste === 'recargo';
  const recargo = listaEsRecargo ? ajusteLista : 0;
  const descuento = Math.min(subtotal, descuentoManual ?? (listaEsRecargo ? 0 : ajusteLista));
  const total = Math.max(0, Math.round((subtotal - descuento + recargo) * 100) / 100);

  /**
   * La cuenta de esta persona, para que vea cuánto es antes de pagar. No cobra nada.
   * Si los precios cambian según el medio (listas de precios), muestra cuánto sería con cada uno.
   */
  const [errorCuenta, setErrorCuenta] = useState('');
  const imprimirCuenta = () => {
    if (!elegidas.length) return;
    const suPedido = pedidoDeSeleccion(pedido, elegidas);
    const totalCon = (m: MetodoPago) => {
      const listaMedio = listasPrecios.find(l => l.metodo_pago === m) || null;
      const ajuste = listaMedio ? calcularAjusteLista(suPedido, listaMedio) : 0;
      const esRecargo = listaMedio?.tipo_ajuste === 'recargo';
      const desc = Math.min(subtotal, descuentoManual ?? (esRecargo ? 0 : ajuste));
      return Math.max(0, Math.round((subtotal - desc + (esRecargo ? ajuste : 0)) * 100) / 100);
    };
    const porMedio = metodos.filter(m => m.id !== 'mixto').map(m => ({ medio: m.label, total: totalCon(m.id) }));
    // El ajuste de cada medio va en su renglón; arriba solo el descuento que puso la cajera a mano.
    const manual = descuentoManual ? Math.min(subtotal, descuentoManual) : 0;
    const conDescuento = { ...suPedido, descuento: manual, recargo: 0, total: Math.max(0, Math.round((subtotal - manual) * 100) / 100) };
    const ok = imprimirCuentaMesa(conDescuento, nombreDelLocal(), [], { persona: persona.trim() || nombrePorDefecto, porMedio });
    setErrorCuenta(ok ? '' : 'No pude abrir la ventana de impresión. Habilitá las ventanas emergentes y volvé a intentar.');
  };
  const vuelto = metodo === 'efectivo' && recibido.trim() !== '' ? Number(recibido) - total : 0;

  const cambiar = (itemId: string, delta: number, libres: number) => {
    setError('');
    setSeleccion(prev => {
      const actual = prev[itemId] || 0;
      // Sumar agrega una unidad (o lo que quede, si es una parte); sacar quita una.
      const nueva = delta > 0 ? actual + Math.min(1, libres - actual) : Math.max(0, actual - 1);
      return { ...prev, [itemId]: Math.min(libres, Math.round(nueva * 1e9) / 1e9) };
    });
  };
  /** Esta persona paga una parte de una unidad: media pizza, un tercio... */
  const sumarParte = (itemId: string, fraccion: number, libres: number) => {
    setError('');
    setCompartido(null);
    setSeleccion(prev => ({ ...prev, [itemId]: Math.min(libres, Math.round(((prev[itemId] || 0) + fraccion) * 1e9) / 1e9) }));
  };
  /** Carga la próxima parte igual: lo que falta dividido entre las que quedan. */
  const cargarParteIgual = (total: number, cobradas: number, base: Pedido = pedido) => {
    limpiar();
    setPartes({ total, cobradas });
    setCuantos(Math.max(1, total - cobradas));
    setPersona(`Parte ${cobradas + 1} de ${total}`);
    setSeleccion(Object.fromEntries(parteIgualDeLoQueFalta(base, total - cobradas).map(i => [i.item_id, i.cantidad])));
  };
  const todoLoQueFalta = () => {
    setError('');
    setSeleccion(Object.fromEntries(porPagar.map(({ item, libres }) => [item.id, libres])));
  };
  /** Carga lo que anotó la moza para esa persona; la cajera lo puede cambiar antes de cobrar. */
  const cargarPropuesta = (propuesta: PropuestaDivision | undefined, base: Pedido = pedido) => {
    setPartes(null);
    setCompartido(null);
    setPropuestaId(propuesta?.id);
    setPersona(propuesta?.persona || '');
    setSeleccion(seleccionComoMapa(base, propuesta));
    setMetodo(metodoDe(propuesta));
    setDescuentoManual(null);
    setPctTexto(null);
    setRecibido('');
    setReparto({ efectivo: '', transferencia: '', debito: '', credito: '' });
    setError('');
  };
  const limpiar = () => {
    setPartes(null);
    setCompartido(null);
    setPropuestaId(undefined);
    setPersona('');
    setSeleccion({});
    setMetodo('efectivo');
    setDescuentoManual(null);
    setPctTexto(null);
    setRecibido('');
    setReparto({ efectivo: '', transferencia: '', debito: '', credito: '' });
    setError('');
  };

  const cobrar = () => {
    if (guardando) return;
    if (!cajaId) { setError('Abrí la caja para cobrar.'); return; }
    setGuardando(true);
    try {
      const { pago, pedido: actualizado, cerrado } = registrarPagoParcial({
        pedidoId: pedido.id,
        persona: persona.trim() || nombrePorDefecto,
        seleccion: elegidas,
        metodo_pago: metodo,
        reparto: metodo === 'mixto'
          ? { efectivo: Number(reparto.efectivo) || 0, transferencia: Number(reparto.transferencia) || 0, debito: Number(reparto.debito) || 0, credito: Number(reparto.credito) || 0 }
          : undefined,
        descuento,
        recargo,
        lista_precio: lista && ajusteLista > 0 ? { id: lista.id, nombre: lista.nombre } : undefined,
        efectivo_recibido: metodo === 'efectivo' && recibido.trim() !== '' ? Number(recibido) : undefined,
        propuesta_id: propuestaId,
        cajaId,
        cajero_id: cajeroId,
        actor,
      });
      // Sigue con la próxima persona que anotó la moza, si queda alguna.
      // Con partes iguales, sigue con la próxima parte.
      const siguiente = actualizado.estado === 'cobrado' ? undefined : propuestasPendientes(actualizado)[0];
      if (siguiente) cargarPropuesta(siguiente, actualizado);
      else if (partes && actualizado.estado !== 'cobrado' && partes.cobradas + 1 < partes.total) cargarParteIgual(partes.total, partes.cobradas + 1, actualizado);
      else limpiar();
      onCobrado(pago, actualizado, cerrado);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo cobrar esta parte.');
    } finally {
      setGuardando(false);
    }
  };

  const anular = () => {
    if (!anulando) return;
    const pago = pagos.find(p => p.id === anulando.pagoId);
    try {
      if (!pago) throw new Error('Ese cobro ya no está.');
      const actualizado = anularPagoParcial(pago, actor, anulando.motivo);
      setAnulando(null);
      onAnulado(actualizado);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo anular el pago.');
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <h4 className="flex items-center gap-2 text-sm font-semibold text-slate-700"><Users size={16} />Dividir cuenta</h4>
        {parciales.length === 0 && division.length === 0 && sueltas.size === 0 && (
          <button type="button" onClick={onSalir} className="text-xs font-medium text-slate-500 hover:text-slate-800">
            Cobrar todo junto
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="rounded-xl bg-slate-50 px-3 py-2">
          <p className="text-xs text-slate-500">Ya pagaron</p>
          <p className="text-lg font-bold text-slate-800">{pesos(totalPagadoParcial(pedido))}</p>
        </div>
        <div className="rounded-xl bg-amber-50 px-3 py-2">
          <p className="text-xs text-amber-700">Falta cobrar</p>
          <p className="text-lg font-bold text-amber-800">{pesos(falta)}</p>
        </div>
      </div>

      {parciales.length > 0 && (
        <div className="space-y-1.5">
          {parciales.map(parcial => (
            <div key={parcial.pago_id} className="rounded-xl border border-emerald-100 bg-emerald-50 px-3 py-2">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="flex items-center gap-1.5 font-medium text-emerald-800"><Check size={14} />{parcial.persona}</span>
                <span className="text-emerald-800">{pesos(parcial.total)} · {nombreMetodo(parcial.metodo_pago)}</span>
              </div>
              <p className="text-xs text-emerald-700 mt-0.5">
                {parcial.items.map(i => cantidadYProducto(i.cantidad, (pedido.items || []).find(it => it.id === i.item_id)?.producto?.nombre || 'Producto')).join(', ')}
              </p>
              {anulando?.pagoId === parcial.pago_id ? (
                <div className="mt-2 flex gap-2">
                  <input
                    value={anulando.motivo}
                    onChange={e => setAnulando({ ...anulando, motivo: e.target.value })}
                    placeholder="Motivo de la anulación"
                    className="flex-1 min-w-0 border border-slate-200 rounded-lg px-2 py-1.5 text-xs outline-none focus:border-amber-400 bg-white"
                  />
                  <button type="button" onClick={anular} disabled={!anulando.motivo.trim()} className="px-2 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold disabled:opacity-40">Anular</button>
                  <button type="button" onClick={() => setAnulando(null)} className="px-2 py-1.5 text-xs text-slate-500">Cancelar</button>
                </div>
              ) : (
                <button type="button" onClick={() => { setError(''); setAnulando({ pagoId: parcial.pago_id, motivo: '' }); }} className="mt-1 flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-red-600">
                  <Undo2 size={12} />Anular este pago
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {pendientes.length > 0 && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
          <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-blue-800">
            <ClipboardList size={14} />{division.length ? 'La moza dividió la cuenta' : 'La moza mandó a cobrar'} · {pendientes.length === 1 ? 'falta 1 persona' : `faltan ${pendientes.length} personas`}
          </p>
          <div className="space-y-1.5">
            {pendientes.map(propuesta => {
              const cargada = propuesta.id === propuestaId;
              const suelta = sueltas.has(propuesta.id);
              return (
                <div key={propuesta.id} className="space-y-1">
                <button
                  type="button"
                  aria-pressed={cargada}
                  onClick={() => cargarPropuesta(propuesta)}
                  className={`w-full rounded-lg border px-3 py-2 text-left text-sm ${cargada ? 'border-blue-400 bg-white shadow-sm' : 'border-blue-100 bg-white/60 hover:bg-white'}`}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-800">{propuesta.persona}</span>
                    <span className="text-slate-700">{pesos(subtotalSeleccion(pedido, seleccionDePropuesta(pedido, propuesta)))} · {nombreMetodo(propuesta.metodo_pago)}</span>
                  </span>
                  <span className="mt-0.5 block text-xs text-slate-500">
                    {propuesta.items.map(i => cantidadYProducto(i.cantidad, (pedido.items || []).find(it => it.id === i.item_id)?.producto?.nombre || 'Producto')).join(', ')}
                  </span>
                  {suelta && <span className="mt-0.5 block text-xs text-blue-700">Se va antes: la mesa sigue abierta para los demás.</span>}
                  <span className={`mt-1 block text-xs font-semibold ${cargada ? 'text-blue-700' : 'text-slate-500'}`}>{cargada ? 'Cargada abajo: revisá y cobrá' : 'Tocá para cargarla'}</span>
                </button>
                {suelta && onDevolverEnvio && (devolviendo?.id === propuesta.id ? (
                  <div className="rounded-lg border border-red-200 bg-white p-2 space-y-1.5">
                    <input
                      autoFocus
                      aria-label={`Por qué devolvés a ${propuesta.persona}`}
                      value={devolviendo.motivo}
                      onChange={e => setDevolviendo({ ...devolviendo, motivo: e.target.value, error: '' })}
                      placeholder="¿Qué tiene que corregir la moza?"
                      className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-sm outline-none focus:border-red-300"
                    />
                    {devolviendo.error && <p role="alert" className="text-xs text-red-600">{devolviendo.error}</p>}
                    <div className="flex gap-2">
                      <button type="button" onClick={confirmarDevolucion} className="flex-1 rounded-lg bg-red-600 px-2 py-1.5 text-xs font-semibold text-white">Devolver a la moza</button>
                      <button type="button" onClick={() => setDevolviendo(null)} className="px-2 text-xs text-slate-500">Cancelar</button>
                    </div>
                  </div>
                ) : (
                  <button type="button" onClick={() => setDevolviendo({ id: propuesta.id, motivo: '', error: '' })} className="flex items-center gap-1 px-1 text-xs font-medium text-red-600 hover:underline">
                    <Undo2 size={12} />Devolver {propuesta.persona} a la moza
                  </button>
                ))}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {porPagar.length > 0 && pendientes.length === 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-2">
          <Divide size={16} className="shrink-0 text-slate-500" />
          <span className="text-sm text-slate-700">{parciales.length ? 'Lo que falta, en partes iguales entre' : 'Partes iguales entre'}</span>
          <div className="flex items-center">
            <button type="button" aria-label="Una parte menos" onClick={() => setCuantos(n => Math.max(2, n - 1))} className="w-8 h-8 rounded-lg border border-slate-200 bg-white flex items-center justify-center text-slate-600"><Minus size={14} /></button>
            <span className="w-7 text-center font-bold text-slate-800">{cuantos}</span>
            <button type="button" aria-label="Una parte más" onClick={() => setCuantos(n => Math.min(20, n + 1))} className="w-8 h-8 rounded-lg border border-slate-200 bg-white flex items-center justify-center text-slate-600"><Plus size={14} /></button>
          </div>
          <button type="button" onClick={() => cargarParteIgual(cuantos, 0)} className="ml-auto h-8 rounded-lg bg-slate-800 px-3 text-xs font-semibold text-white hover:bg-slate-700">
            Dividir
          </button>
          {partes && (
            <p className="w-full text-xs text-slate-500">
              Cobrando la parte {partes.cobradas + 1} de {partes.total}. Después de cobrarla se carga sola la siguiente.
            </p>
          )}
        </div>
      )}

      {porPagar.length > 0 && (
        <>
          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">¿Quién paga?</label>
            <input
              value={persona}
              onChange={e => setPersona(e.target.value)}
              placeholder={nombrePorDefecto}
              className="w-full border border-slate-200 rounded-xl px-3 py-2 text-sm outline-none focus:border-amber-400"
            />
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <p className="text-xs font-semibold text-slate-500">Lo que paga {persona.trim() || nombrePorDefecto}</p>
              <button type="button" onClick={todoLoQueFalta} className="text-xs font-medium text-amber-700 hover:text-amber-800">Todo lo que falta</button>
            </div>
            <div className="rounded-xl border border-slate-200 divide-y divide-slate-100">
              {(pedido.items || []).filter(item => item.estado !== 'cancelado').map(item => {
                const pagadas = unidadesPagadas(pedido, item.id);
                const libres = Math.round((item.cantidad - pagadas) * 1e9) / 1e9;
                const elegido = seleccion[item.id] || 0;
                const unidad = item.cantidad > 0 ? item.subtotal / item.cantidad : 0;
                if (libres <= CASI_NADA) {
                  return (
                    <div key={item.id} className="flex items-center gap-2 px-3 py-2 text-sm text-slate-400">
                      <Lock size={14} className="shrink-0" />
                      <span className="flex-1 line-through">{textoCantidad(item.cantidad)}x {item.producto?.nombre}</span>
                      <span className="text-xs">Pagado</span>
                    </div>
                  );
                }
                return (
                  <div key={item.id} className={`px-3 py-2 text-sm ${elegido > CASI_NADA ? 'bg-amber-50' : ''}`}>
                    <div className="flex items-center gap-2">
                      <div className="flex-1 min-w-0">
                        <p className="text-slate-800 truncate">{item.producto?.nombre}</p>
                        <p className="text-xs text-slate-500">
                          {pesos(unidad)} c/u · {Math.abs(libres - item.cantidad) <= CASI_NADA ? `${textoCantidad(libres)} sin pagar` : `quedan ${textoCantidad(libres)} de ${textoCantidad(item.cantidad)}`}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button type="button" aria-label={`Sacar un ${item.producto?.nombre}`} onClick={() => cambiar(item.id, -1, libres)} disabled={elegido <= CASI_NADA} className="w-8 h-8 rounded-lg border border-slate-200 flex items-center justify-center text-slate-600 disabled:opacity-30"><Minus size={14} /></button>
                        <span className="min-w-[1.5rem] text-center font-semibold text-slate-800">{textoCantidad(elegido)}</span>
                        <button type="button" aria-label={`Sumar un ${item.producto?.nombre}`} onClick={() => cambiar(item.id, 1, libres)} disabled={elegido >= libres - CASI_NADA} className="w-8 h-8 rounded-lg border border-slate-200 flex items-center justify-center text-slate-600 disabled:opacity-30"><Plus size={14} /></button>
                      </div>
                    </div>
                    {elegido < libres - CASI_NADA && (compartido === item.id ? (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-slate-500">Paga una parte:</span>
                        {[[1 / 2, '½'], [1 / 3, '⅓'], [1 / 4, '¼']].map(([fraccion, texto]) => (
                          <button
                            key={texto}
                            type="button"
                            aria-label={`Sumar ${texto} de ${item.producto?.nombre}`}
                            onClick={() => sumarParte(item.id, fraccion as number, libres)}
                            disabled={(fraccion as number) > libres - elegido + CASI_NADA}
                            className="h-8 min-w-[2.25rem] rounded-lg border border-blue-200 bg-white px-2 text-sm font-semibold text-blue-700 disabled:opacity-30"
                          >
                            {texto}
                          </button>
                        ))}
                        <button type="button" onClick={() => setCompartido(null)} className="text-xs text-slate-500">Cancelar</button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setCompartido(item.id)} className="mt-1 flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline">
                        <Share2 size={12} />Compartido
                      </button>
                    ))}
                  </div>
                );
              })}
            </div>
          </div>

          <div>
            <p className="text-xs font-semibold text-slate-500 mb-1.5">Cómo paga</p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {metodos.map(m => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => { setMetodo(m.id); setDescuentoManual(null); setPctTexto(null); setError(''); }}
                  className={`py-2 rounded-xl border-2 text-sm font-medium ${metodo === m.id ? 'border-amber-400 bg-amber-50 text-amber-800' : 'border-slate-100 bg-slate-50 text-slate-500'}`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {metodo === 'mixto' && (
              <div className="grid grid-cols-2 gap-2 mt-2">
                {(['efectivo', 'transferencia', 'debito', 'credito'] as const).map(medio => (
                  <label key={medio} className="text-xs text-slate-500">
                    {nombreMetodo(medio)}
                    <input
                      type="number"
                      inputMode="decimal"
                      min="0"
                      value={reparto[medio]}
                      onChange={e => setReparto({ ...reparto, [medio]: e.target.value })}
                      className="mt-0.5 w-full border border-slate-200 rounded-lg px-2 py-1.5 text-sm text-slate-800 outline-none focus:border-amber-400"
                      placeholder="0"
                    />
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-sm text-slate-600 w-20">Descuento</span>
              <div className="relative w-20 shrink-0">
                <input
                  type="number"
                  inputMode="decimal"
                  aria-label="Descuento de esta persona en porcentaje"
                  value={pctTexto ?? (descuento > 0 && subtotal > 0 ? String(Math.round((descuento / subtotal) * 1000) / 10) : '')}
                  onChange={e => {
                    const pct = Math.min(100, Math.max(0, parseFloat(e.target.value) || 0));
                    setPctTexto(e.target.value);
                    setDescuentoManual(Math.round(subtotal * pct) / 100);
                  }}
                  onBlur={() => setPctTexto(null)}
                  className="w-full border border-slate-200 rounded-lg pl-2 pr-6 py-1.5 text-sm outline-none focus:border-amber-400"
                  placeholder="0"
                />
                <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none">%</span>
              </div>
              <div className="relative flex-1">
                <span className="absolute left-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none">$</span>
                <input
                  type="number"
                  inputMode="decimal"
                  aria-label="Descuento de esta persona en pesos"
                  value={descuento || ''}
                  onChange={e => { setPctTexto(null); setDescuentoManual(Math.max(0, parseFloat(e.target.value) || 0)); }}
                  className="w-full border border-slate-200 rounded-lg pl-5 pr-2 py-1.5 text-sm outline-none focus:border-amber-400"
                  placeholder="0"
                />
              </div>
            </div>
            {lista && ajusteLista > 0 && (
              <p className="text-xs text-emerald-700">
                Lista {lista.nombre}: {listaEsRecargo ? 'recargo' : 'descuento'} de {pesos(ajusteLista)} sobre lo de esta persona.
              </p>
            )}
            {metodo === 'efectivo' && (
              <div className="flex items-center gap-2">
                <span className="text-sm text-slate-600 w-20">Entrega</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min="0"
                  value={recibido}
                  onChange={e => setRecibido(e.target.value)}
                  placeholder="Opcional, para el vuelto"
                  className="flex-1 border border-slate-200 rounded-lg px-2 py-1.5 text-sm outline-none focus:border-amber-400"
                />
                {vuelto > 0 && <span className="text-sm font-semibold text-emerald-600 whitespace-nowrap">Vuelto {pesos(vuelto)}</span>}
              </div>
            )}
          </div>

          {error && <p role="alert" className="rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

          <button
            type="button"
            onClick={cobrar}
            disabled={guardando || elegidas.length === 0}
            className="w-full rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 py-3 text-sm font-semibold text-white"
          >
            {elegidas.length === 0
              ? 'Elegí los productos de esta persona'
              : `Cobrar ${pesos(total)} a ${persona.trim() || nombrePorDefecto}`}
          </button>
          {elegidas.length > 0 && (
            <button
              type="button"
              onClick={imprimirCuenta}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-50"
            >
              <Printer size={15} />Imprimir cuenta de {persona.trim() || nombrePorDefecto} (sin cobrar)
            </button>
          )}
          {errorCuenta && <p role="alert" className="text-center text-xs text-red-600">{errorCuenta}</p>}
          {elegidas.length > 0 && (
            <p className="text-center text-xs text-slate-500">
              {Math.abs(falta - subtotal) < 0.01
                ? 'Es lo último que falta: con este pago se cierra la mesa.'
                : `Después falta cobrar ${pesos(Math.max(0, falta - subtotal))}. La mesa sigue abierta.`}
            </p>
          )}
        </>
      )}
      {porPagar.length === 0 && error && <p role="alert" className="rounded-xl border border-red-100 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
    </div>
  );
}
