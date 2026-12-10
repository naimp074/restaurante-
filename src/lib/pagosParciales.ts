import type { EnvioPersona, MetodoPago, Pago, PagoParcialComanda, Pedido, PedidoItem, PropuestaDivision, RepartoMixto, SolicitudCobro, UnidadesPagadas } from './types';
import { cobroEnCurso, conEvento, conTotales, itemSinEnviar, itemsSinEnviar, marcarPagada, type Actor } from './cobroComanda';
import { loadDemoPedidos, saveDemoPedidos } from './demoStore';
import { loadPagos, savePagos } from './pagosStore';
import { loadCajasDiarias, saveCajasDiarias } from './cajaStore';
import { cuentaBancoId, cuentaCajaDiaId, registrarEntradaCuenta, registrarSalidaCuenta } from './finance';
import { descontarStockPorVenta, reponerStockPorVenta } from './ventasStock';
import { sincronizarEstadoMesa } from './mesasStore';
import { etiquetaPedido } from './pedidosCanal';
import { dayKey } from './fechas';
import { nuevoId } from './ids';
import { withStoreTransaction } from './storeSync';
import { textoCantidad } from './cantidades';

/*
 * Cuenta dividida: cada persona paga los productos que eligió, con su medio de pago, su descuento y
 * (si la cajera quiere) su propia factura. Cada parte es un cobro (Pago) propio: entra a la caja en el momento.
 * La mesa sigue abierta con lo que falta; con el último pago se cierra, se libera y se descuenta el stock
 * (una sola vez, como en un cobro común). Se divide por unidades: de 2 Coca-Cola, cada uno puede pagar una.
 */

const redondear = (n: number) => Math.round(n * 100) / 100;
const pesos = (n: number) => `$${n.toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;

const nombresMetodo: Record<MetodoPago, string> = {
  efectivo: 'Efectivo',
  transferencia: 'Transferencia',
  tarjeta: 'Tarjeta',
  debito: 'Débito',
  credito: 'Crédito',
  mercado_pago: 'Mercado Pago',
  mixto: 'Pago mixto',
};

const activo = (item: PedidoItem) => item.estado !== 'cancelado';
const cerrada = (pedido: Pedido) => pedido.estado === 'cobrado' || pedido.estado === 'cuenta_corriente' || pedido.estado === 'cancelado';

export const tienePagosParciales = (pedido: Pedido) => (pedido.pagos_parciales || []).length > 0;

/*
 * Un producto se puede compartir: media pizza cada uno, o un tercio entre tres. Las cantidades pueden ser
 * fracciones. Para que no queden restos por redondeo, una fracción menor a CASI_NADA (una millonésima) cuenta como cero, y
 * quien paga lo último de un producto paga lo que falta de ese producto (así los centavos suman justo).
 */
export const CASI_NADA = 0.000001;
const unidades = (n: number) => Math.round(n * 1e9) / 1e9;

/** Cuántas unidades de ese producto ya pagó alguien (puede ser una fracción). */
export const unidadesPagadas = (pedido: Pedido, itemId: string) =>
  unidades((pedido.pagos_parciales || []).reduce(
    (suma, parcial) => suma + parcial.items.filter(i => i.item_id === itemId).reduce((s, i) => s + i.cantidad, 0),
    0,
  ));

/** Precio de una unidad (con sus opciones), tal como está en la comanda. */
export const precioUnidad = (item: PedidoItem) => (item.cantidad > 0 ? item.subtotal / item.cantidad : 0);

/** Los productos con unidades (o partes) que todavía nadie pagó. */
export const itemsPorPagar = (pedido: Pedido) =>
  (pedido.items || [])
    .filter(activo)
    .map(item => ({ item, libres: unidades(item.cantidad - unidadesPagadas(pedido, item.id)) }))
    .filter(fila => fila.libres > CASI_NADA);

/** Lo que vale todo lo que se pidió (sin descuentos). */
const totalItems = (pedido: Pedido) => (pedido.items || []).filter(activo).reduce((suma, item) => suma + item.subtotal, 0);

/** Lo que falta cobrar de la mesa (sin descuentos de las partes que faltan): lo pedido menos lo que ya pagaron. */
export const totalPorPagar = (pedido: Pedido) => {
  if (!itemsPorPagar(pedido).length) return 0;
  const pagado = (pedido.pagos_parciales || []).reduce((suma, parcial) => suma + parcial.subtotal, 0);
  return Math.max(0, redondear(totalItems(pedido) - pagado));
};

/** Si con esa selección se lleva todo lo que queda de la mesa. */
const llevaTodo = (pedido: Pedido, seleccion: UnidadesPagadas[]) =>
  itemsPorPagar(pedido).every(({ item, libres }) =>
    seleccion.filter(sel => sel.item_id === item.id).reduce((s, sel) => s + sel.cantidad, 0) >= libres - CASI_NADA);

/** Lo que ya se cobró de la mesa. */
export const totalPagadoParcial = (pedido: Pedido) =>
  redondear((pedido.pagos_parciales || []).reduce((suma, parcial) => suma + parcial.total, 0));

/** Si un producto ya tiene unidades pagadas: no se puede corregir ni anular. */
export const itemConPagos = (pedido: Pedido, itemId: string) => unidadesPagadas(pedido, itemId) > 0;

/**
 * Lo que suman esas unidades. Se redondea una sola vez por persona, y quien paga lo último de la mesa
 * paga justo lo que falta: así las partes siempre suman lo que vale la mesa, al centavo.
 */
export const subtotalSeleccion = (pedido: Pedido, seleccion: UnidadesPagadas[]) => {
  const elegidas = seleccion.filter(sel => sel.cantidad > CASI_NADA);
  if (!elegidas.length) return 0;
  if (llevaTodo(pedido, elegidas)) return totalPorPagar(pedido);
  return redondear(elegidas.reduce((suma, sel) => {
    const item = (pedido.items || []).find(i => i.id === sel.item_id);
    return suma + (item ? sel.cantidad * precioUnidad(item) : 0);
  }, 0));
};

/**
 * La comanda con solo los productos de esa persona: para el ticket, la factura y la lista de precios.
 * El último renglón absorbe el centavo de redondeo, para que el ticket sume lo que paga.
 */
export const pedidoDeSeleccion = (pedido: Pedido, seleccion: UnidadesPagadas[]): Pedido => {
  const elegidas = seleccion.filter(sel => sel.cantidad > CASI_NADA);
  const items = elegidas
    .map(sel => {
      const item = (pedido.items || []).find(i => i.id === sel.item_id);
      return item ? { ...item, cantidad: sel.cantidad, subtotal: redondear(sel.cantidad * precioUnidad(item)) } : null;
    })
    .filter((item): item is PedidoItem => Boolean(item));
  const subtotal = subtotalSeleccion(pedido, elegidas);
  const diferencia = redondear(subtotal - items.reduce((suma, item) => suma + item.subtotal, 0));
  if (items.length && diferencia !== 0) {
    const ultimo = items[items.length - 1];
    items[items.length - 1] = { ...ultimo, subtotal: redondear(ultimo.subtotal + diferencia) };
  }
  return { ...pedido, items, subtotal, descuento: 0, recargo: 0, total: subtotal };
};

/** Si se lleva casi todo lo que queda de un producto, se lleva todo (evita restos por redondeo). */
const ajustarSeleccion = (pedido: Pedido, seleccion: UnidadesPagadas[]): UnidadesPagadas[] =>
  seleccion
    .filter(sel => sel.cantidad > CASI_NADA)
    .map(sel => {
      const item = (pedido.items || []).find(i => i.id === sel.item_id);
      const libres = item ? unidades(item.cantidad - unidadesPagadas(pedido, item.id)) : 0;
      const cantidad = Math.abs(sel.cantidad - libres) <= CASI_NADA ? libres : unidades(sel.cantidad);
      return { item_id: sel.item_id, cantidad };
    });

export { textoCantidad, cantidadYProducto } from './cantidades';

/** Que lo elegido exista, no sea negativo y no esté pagado por otro. */
export const validarSeleccion = (pedido: Pedido, seleccion: UnidadesPagadas[]) => {
  const elegidas = seleccion.filter(sel => sel.cantidad > CASI_NADA);
  if (!elegidas.length) throw new Error('Elegí al menos un producto para esta persona.');
  elegidas.forEach(sel => {
    const item = (pedido.items || []).find(i => i.id === sel.item_id && activo(i));
    if (!item) throw new Error('Uno de los productos ya no está en la comanda.');
    if (!Number.isFinite(sel.cantidad)) throw new Error('Revisá las cantidades.');
    const libres = unidades(item.cantidad - unidadesPagadas(pedido, item.id));
    if (sel.cantidad > libres + CASI_NADA) {
      throw new Error(`${item.producto?.nombre || 'Un producto'}: quedan ${textoCantidad(libres)} sin pagar y elegiste ${textoCantidad(sel.cantidad)}.`);
    }
  });
};

export type DatosPagoParcial = {
  pedidoId: string;
  persona: string;
  seleccion: UnidadesPagadas[];
  metodo_pago: MetodoPago;
  /** Para pago mixto: cuánto va por cada medio (tiene que sumar el total). */
  reparto?: Partial<RepartoMixto>;
  descuento: number;
  recargo: number;
  lista_precio?: { id: string; nombre: string };
  /** Efectivo que entregó, para el vuelto (opcional). */
  efectivo_recibido?: number;
  comprador_nombre?: string;
  /** Si es una de las personas que anotó la moza al pedir el cobro. */
  propuesta_id?: string;
  cajaId: string;
  cajero_id?: string;
  actor: Actor;
  at?: string;
};

/** Cuánto entra por cada medio. Mercado Pago entra al banco como una transferencia. */
const montosPorMedio = (metodo: MetodoPago, total: number, reparto?: Partial<RepartoMixto>) => {
  if (metodo === 'mixto') {
    const r = { efectivo: reparto?.efectivo || 0, transferencia: reparto?.transferencia || 0, debito: reparto?.debito || 0, credito: reparto?.credito || 0 };
    if (Object.values(r).some(v => !Number.isFinite(v) || v < 0)) throw new Error('Revisá el reparto: no puede tener importes negativos.');
    const suma = r.efectivo + r.transferencia + r.debito + r.credito;
    if (Math.abs(suma - total) > 0.009) throw new Error(`El reparto suma ${pesos(suma)} y esta parte es de ${pesos(total)}.`);
    if (Object.values(r).filter(v => v > 0).length < 2) throw new Error('El pago mixto tiene que tener por lo menos dos medios.');
    return { monto_efectivo: r.efectivo, monto_transferencia: r.transferencia, monto_tarjeta: 0, monto_debito: r.debito, monto_credito: r.credito };
  }
  return {
    monto_efectivo: metodo === 'efectivo' ? total : 0,
    monto_transferencia: metodo === 'transferencia' || metodo === 'mercado_pago' ? total : 0,
    monto_tarjeta: metodo === 'tarjeta' ? total : 0,
    monto_debito: metodo === 'debito' ? total : 0,
    monto_credito: metodo === 'credito' ? total : 0,
  };
};

const desglose = (pago: Pago) => ({
  efectivo: pago.monto_efectivo || 0,
  transferencia: pago.monto_transferencia || 0,
  tarjeta: (pago.monto_tarjeta || 0) + (pago.monto_debito || 0) + (pago.monto_credito || 0),
});

const partesEnCuentas = (pago: Pago) => {
  const d = desglose(pago);
  return [
    { cuenta_id: cuentaCajaDiaId, monto: d.efectivo, detalle: 'efectivo' },
    { cuenta_id: cuentaBancoId, monto: d.transferencia, detalle: 'transferencia' },
    { cuenta_id: cuentaBancoId, monto: d.tarjeta, detalle: 'tarjeta' },
  ].filter(parte => parte.monto > 0);
};

/**
 * Cobra la parte de una persona. Devuelve el cobro y la comanda como quedó: si con esto se pagó todo,
 * la comanda queda cobrada, la mesa liberada y el stock descontado.
 */
export const registrarPagoParcial = (datos: DatosPagoParcial): { pago: Pago; pedido: Pedido; cerrado: boolean } => {
  const at = datos.at || new Date().toISOString();
  return withStoreTransaction(() => {
    const pedido = loadDemoPedidos().find(p => p.id === datos.pedidoId);
    if (!pedido) throw new Error('La comanda ya no está.');
    if (cerrada(pedido)) throw new Error('La comanda ya está cerrada.');
    if (pedido.solicitud_cobro?.estado === 'ticket_emitido') {
      throw new Error('Esta comanda tiene un ticket impreso por el total. Anulá el ticket para dividir la cuenta.');
    }
    const caja = loadCajasDiarias().find(item => item.id === datos.cajaId && item.estado === 'abierta');
    if (!caja) throw new Error('La caja ya está cerrada.');
    validarSeleccion(pedido, datos.seleccion);

    const seleccion = ajustarSeleccion(pedido, datos.seleccion);
    const subtotal = subtotalSeleccion(pedido, seleccion);
    const descuento = redondear(datos.descuento || 0);
    const recargo = redondear(datos.recargo || 0);
    if (![descuento, recargo].every(v => Number.isFinite(v) && v >= 0)) throw new Error('El descuento y el recargo no pueden ser negativos.');
    if (descuento > subtotal) throw new Error('El descuento no puede ser mayor que lo que paga esta persona.');
    const total = redondear(subtotal - descuento + recargo);
    const montos = montosPorMedio(datos.metodo_pago, total, datos.reparto);
    const recibido = datos.efectivo_recibido;
    if (datos.metodo_pago === 'efectivo' && recibido !== undefined && recibido < total) {
      throw new Error('El efectivo que entregó no alcanza para esta parte.');
    }
    const persona = datos.persona.trim() || 'Persona';

    const pago: Pago = {
      id: nuevoId('pago'),
      pedido_id: pedido.id,
      cajero_id: datos.cajero_id,
      comprador_nombre: datos.comprador_nombre?.trim() || 'Consumidor final',
      tipo_comprobante: 'ticket',
      metodo_pago: datos.metodo_pago,
      monto: total,
      ...montos,
      descuento_aplicado: descuento,
      lista_precio_id: datos.lista_precio?.id,
      lista_precio_nombre: datos.lista_precio?.nombre,
      recargo_aplicado: recargo,
      total_cobrado: total,
      vuelto: datos.metodo_pago === 'efectivo' && recibido !== undefined ? redondear(recibido - total) : 0,
      created_at: at,
      parcial: { persona, items: seleccion },
      pedido: { ...pedidoDeSeleccion(pedido, seleccion), descuento, recargo, total },
    };

    const parcial: PagoParcialComanda = {
      pago_id: pago.id,
      persona,
      items: seleccion,
      subtotal,
      descuento,
      recargo,
      total,
      metodo_pago: datos.metodo_pago,
      at,
      cobrado_por: datos.actor.nombre,
      ...(datos.propuesta_id ? { propuesta_id: datos.propuesta_id } : {}),
    };
    let actualizado: Pedido = conEvento(
      { ...pedido, pagos_parciales: [...(pedido.pagos_parciales || []), parcial], updated_at: at },
      datos.actor,
      'pago_parcial',
      `${persona} pagó ${pesos(total)} en ${nombresMetodo[datos.metodo_pago]} (${seleccion.map(i => `${textoCantidad(i.cantidad)} ${(pedido.items || []).find(it => it.id === i.item_id)?.producto?.nombre || 'Producto'}`).join(', ')})`,
      at,
    );

    const cerrado = totalPorPagar(actualizado) <= 0.009 && itemsPorPagar(actualizado).length === 0;
    if (cerrado) {
      const parciales = actualizado.pagos_parciales || [];
      const sumaDescuentos = redondear(parciales.reduce((s, p) => s + p.descuento, 0));
      const sumaRecargos = redondear(parciales.reduce((s, p) => s + p.recargo, 0));
      actualizado = marcarPagada(
        conTotales({ ...actualizado, estado: 'cobrado', descuento: sumaDescuentos, recargo: sumaRecargos, hora_cierre: at, updated_at: at }),
        pago.id,
        datos.actor,
        at,
      );
    }

    savePagos([pago, ...loadPagos()]);
    saveDemoPedidos(loadDemoPedidos().map(p => (p.id === actualizado.id ? actualizado : p)));
    const d = desglose(pago);
    saveCajasDiarias(loadCajasDiarias().map(item => (
      item.id === caja.id
        ? {
            ...item,
            efectivo: item.efectivo + d.efectivo,
            tarjeta: item.tarjeta + d.tarjeta,
            transferencia: item.transferencia + d.transferencia,
            total_ventas: item.total_ventas + total,
            monto_esperado_efectivo: item.monto_esperado_efectivo + d.efectivo,
          }
        : item
    )));
    const referencia = `${etiquetaPedido(pedido)} (${persona})`;
    partesEnCuentas(pago).forEach(parte => registrarEntradaCuenta({
      cuenta_id: parte.cuenta_id,
      monto: parte.monto,
      fecha: dayKey(at),
      origen: 'venta',
      descripcion: `Venta ${referencia} - ${parte.detalle}`,
    }));
    if (cerrado) descontarStockPorVenta(actualizado);
    sincronizarEstadoMesa(actualizado.mesa_id);
    return { pago, pedido: actualizado, cerrado };
  });
};

/**
 * Anula el cobro de una parte: devuelve la plata, la saca de la caja y deja esos productos otra vez sin pagar.
 * Si la comanda se había cerrado con ese pago, vuelve a abrirse (y el stock vuelve, como al anular un cobro).
 */
export const anularPagoParcial = (pago: Pago, actor: Actor, motivo: string) => {
  const texto = motivo.trim();
  if (!texto) throw new Error('Escribí por qué se anula el pago.');
  if (!pago.parcial) throw new Error('Este cobro no es de una parte de la cuenta.');
  if (!loadPagos().some(p => p.id === pago.id)) throw new Error('Ese cobro ya no está.');
  const fecha = dayKey(pago.created_at);
  const caja = loadCajasDiarias().find(item => item.fecha === fecha && item.estado === 'abierta');
  if (!caja) throw new Error('La caja de ese día ya está cerrada. No se puede anular el pago.');

  return withStoreTransaction(() => {
    const pedido = loadDemoPedidos().find(p => p.id === pago.pedido_id);
    if (!pedido) throw new Error('La comanda de ese pago ya no está.');
    const estabaCerrada = pedido.estado === 'cobrado';
    const at = new Date().toISOString();
    let restaurado: Pedido = {
      ...pedido,
      pagos_parciales: (pedido.pagos_parciales || []).filter(p => p.pago_id !== pago.id),
      updated_at: at,
    };
    if (estabaCerrada) {
      restaurado = conTotales({ ...restaurado, estado: 'entregado', descuento: 0, recargo: 0 });
      delete restaurado.hora_cierre;
      if (restaurado.solicitud_cobro?.estado === 'pagada') {
        restaurado = { ...restaurado, solicitud_cobro: { ...restaurado.solicitud_cobro, estado: 'rechazada', motivo_rechazo: `Pago anulado: ${texto}` } };
      }
    }
    restaurado = conEvento(
      restaurado,
      actor,
      'pago_parcial_anulado',
      `${pago.parcial?.persona}: ${pesos(pago.total_cobrado)}. Motivo: ${texto}`,
      at,
    );

    const referencia = `${etiquetaPedido(pedido)} (${pago.parcial?.persona})`;
    partesEnCuentas(pago).forEach(parte => registrarSalidaCuenta({
      cuenta_id: parte.cuenta_id,
      monto: parte.monto,
      origen: 'ajuste',
      fecha,
      descripcion: `Anulación de venta ${referencia} - ${parte.detalle}: ${texto}`,
    }));
    if (estabaCerrada) reponerStockPorVenta(pedido);
    saveDemoPedidos(loadDemoPedidos().map(p => (p.id === restaurado.id ? restaurado : p)));
    savePagos(loadPagos().filter(p => p.id !== pago.id));
    const d = desglose(pago);
    saveCajasDiarias(loadCajasDiarias().map(item => (
      item.id !== caja.id
        ? item
        : {
            ...item,
            efectivo: Math.max(0, item.efectivo - d.efectivo),
            tarjeta: Math.max(0, item.tarjeta - d.tarjeta),
            transferencia: Math.max(0, item.transferencia - d.transferencia),
            total_ventas: Math.max(0, item.total_ventas - pago.total_cobrado),
            monto_esperado_efectivo: Math.max(item.monto_inicial, item.monto_esperado_efectivo - d.efectivo),
          }
    )));
    sincronizarEstadoMesa(restaurado.mesa_id);
    return restaurado;
  });
};

/* ---------- La moza divide la cuenta al pedir el cobro ---------- */

/** Medios que puede anotar la moza por persona. El mixto lo arma caja al cobrar, si hace falta. */
export const mediosPorPersona: { id: Exclude<MetodoPago, 'tarjeta' | 'mixto'>; label: string }[] = [
  { id: 'efectivo', label: 'Efectivo' },
  { id: 'transferencia', label: 'Transferencia' },
  { id: 'debito', label: 'Débito' },
  { id: 'credito', label: 'Crédito' },
  { id: 'mercado_pago', label: 'Mercado Pago' },
];

export type PersonaDivision = { persona: string; items: UnidadesPagadas[]; metodo_pago: MetodoPago | null };

export const nuevaPersona = (): PersonaDivision => ({ persona: '', items: [], metodo_pago: null });

/** Unidades de cada producto que ya anotó alguna persona de la división. */
export const unidadesAsignadas = (personas: Pick<PersonaDivision, 'items'>[], itemId: string) =>
  unidades(personas.reduce((suma, p) => suma + p.items.filter(i => i.item_id === itemId).reduce((s, i) => s + i.cantidad, 0), 0));

/** Lo que todavía nadie anotó (ni pagó). */
export const sinAsignar = (pedido: Pedido, personas: Pick<PersonaDivision, 'items'>[]) =>
  itemsLibresParaDividir(pedido)
    .map(({ item, libres }) => ({ item, libres: unidades(libres - unidadesAsignadas(personas, item.id)) }))
    .filter(fila => fila.libres > CASI_NADA);

/** Qué falta para poder mandar la división a caja, o null si está lista. */
export const errorDivision = (pedido: Pedido, personas: PersonaDivision[]): string | null => {
  const conProductos = personas.filter(p => p.items.some(i => i.cantidad > CASI_NADA));
  if (conProductos.length < 2) return 'Para dividir tienen que pagar por lo menos dos personas.';
  for (const [indice, p] of personas.entries()) {
    const nombre = p.persona.trim() || `Persona ${indice + 1}`;
    if (!p.items.some(i => i.cantidad > CASI_NADA)) return `${nombre} no tiene productos. Elegíselos o sacala.`;
    if (!p.metodo_pago) return `Elegí cómo paga ${nombre}.`;
    if (!mediosPorPersona.some(m => m.id === p.metodo_pago)) return `Elegí cómo paga ${nombre}.`;
    if (p.items.some(i => !Number.isFinite(i.cantidad) || i.cantidad < 0)) return 'Revisá las cantidades.';
  }
  for (const { item, libres } of itemsLibresParaDividir(pedido)) {
    const asignadas = unidadesAsignadas(personas, item.id);
    if (asignadas > libres + CASI_NADA) return `${item.producto?.nombre || 'Un producto'}: hay ${textoCantidad(libres)} y anotaste ${textoCantidad(asignadas)}.`;
  }
  const libresIds = new Set(itemsLibresParaDividir(pedido).map(f => f.item.id));
  if (personas.some(p => p.items.some(i => i.cantidad > CASI_NADA && !libresIds.has(i.item_id)))) {
    return 'Uno de los productos ya no está en la comanda o ya se pagó.';
  }
  const faltan = sinAsignar(pedido, personas);
  if (faltan.length) {
    return `Falta decir quién paga: ${faltan.map(f => `${textoCantidad(f.libres)} ${f.item.producto?.nombre || 'Producto'}`).join(', ')}.`;
  }
  return null;
};

/**
 * La moza pide el cobro con la cuenta dividida: cada persona con sus productos y su medio.
 * Caja la recibe armada y cobra a cada una por separado.
 */
export const nuevaSolicitudDividida = (
  pedido: Pedido,
  personas: PersonaDivision[],
  actor: Actor,
  at = new Date().toISOString(),
): Pedido => {
  if (cerrada(pedido)) throw new Error('La comanda ya está cerrada.');
  if (cobroEnCurso(pedido)) throw new Error('Esta comanda ya tiene un pedido de cobro en caja.');
  if (enviosEnCaja(pedido).length) throw new Error(mensajeHayEnvios(pedido));
  if (!itemsPorPagar(pedido).length) throw new Error('La comanda no tiene productos para cobrar.');
  if (itemsSinEnviar(pedido).length) throw new Error('Hay productos sin enviar a cocina. Enviálos o sacalos antes de pedir el cobro.');
  const problema = errorDivision(pedido, personas);
  if (problema) throw new Error(problema);

  const subtotales = subtotalesDivision(pedido, personas);
  const division: PropuestaDivision[] = personas.map((p, indice) => ({
    id: nuevoId('div'),
    persona: p.persona.trim() || `Persona ${indice + 1}`,
    items: p.items.filter(i => i.cantidad > CASI_NADA).map(i => ({ item_id: i.item_id, cantidad: unidades(i.cantidad) })),
    metodo_pago: p.metodo_pago as MetodoPago,
    subtotal: subtotales[indice],
  }));
  const medios = new Set(division.map(d => d.metodo_pago));
  const solicitud: SolicitudCobro = {
    id: nuevoId('sol'),
    estado: 'solicitado',
    // Si todos pagan igual, ese medio; si no, "mixto" (el detalle está en cada persona).
    metodo_pago: medios.size === 1 ? division[0].metodo_pago : 'mixto',
    division,
    subtotal: pedido.subtotal,
    descuento: pedido.descuento || 0,
    recargo: pedido.recargo || 0,
    total: pedido.total,
    solicitada_at: at,
    solicitada_por_id: actor.id,
    solicitada_por_nombre: actor.nombre,
  };
  const conSolicitud: Pedido = { ...pedido, solicitud_cobro: solicitud, cuenta_pedida_at: pedido.cuenta_pedida_at || at, updated_at: at };
  const detalle = division.map(d => `${d.persona} ${pesos(d.subtotal)} ${nombresMetodo[d.metodo_pago]}`).join(' · ');
  return conEvento(conSolicitud, actor, 'cobro_solicitado', `Cuenta dividida: ${detalle}`, at);
};

/** La división de la moza, si caja la tiene que cobrar. */
export const divisionEnCaja = (pedido: Pedido): PropuestaDivision[] =>
  (cobroEnCurso(pedido) && pedido.solicitud_cobro?.estado === 'solicitado' ? pedido.solicitud_cobro.division : undefined) || [];

/** Personas de la división que todavía no pagaron (si se anula su pago, vuelven a aparecer). */
export const propuestasPendientes = (pedido: Pedido): PropuestaDivision[] => {
  const cobradas = new Set((pedido.pagos_parciales || []).map(p => p.propuesta_id).filter(Boolean));
  return [...enviosEnCaja(pedido), ...divisionEnCaja(pedido).filter(d => !cobradas.has(d.id))];
};

/** Lo que anotó la moza, ajustado a lo que hoy queda sin pagar (por si caja ya cobró algo distinto). */
export const seleccionDePropuesta = (pedido: Pedido, propuesta: PropuestaDivision): UnidadesPagadas[] => {
  const libres = new Map(itemsPorPagar(pedido).map(f => [f.item.id, f.libres]));
  return propuesta.items
    .map(i => ({ item_id: i.item_id, cantidad: unidades(Math.min(i.cantidad, libres.get(i.item_id) || 0)) }))
    .filter(i => i.cantidad > CASI_NADA);
};

/**
 * Lo que paga cada persona de la división, en orden: como si caja las cobrara una tras otra.
 * Así, si comparten un producto, los centavos suman justo lo que vale.
 */
export const subtotalesDivision = (pedido: Pedido, personas: Pick<PersonaDivision, 'items'>[]) => {
  let simulado: Pedido = pedido;
  return personas.map((p, indice) => {
    const items = p.items.filter(i => i.cantidad > CASI_NADA);
    const subtotal = subtotalSeleccion(simulado, items);
    const parcial = { pago_id: `sim-${indice}`, persona: '', items, subtotal, descuento: 0, recargo: 0, total: subtotal, metodo_pago: 'efectivo' as MetodoPago, at: '' };
    simulado = { ...simulado, pagos_parciales: [...(simulado.pagos_parciales || []), parcial] };
    return subtotal;
  });
};

/** Parte cada producto en n partes iguales: la última se lleva lo que sobre del redondeo. */
const partes = (total: number, n: number) => {
  const una = unidades(total / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? unidades(total - una * (n - 1)) : una));
};

/**
 * Partes iguales: todo lo que falta, dividido entre n personas (cada una lleva su parte de cada producto).
 * Conserva el nombre y el medio de pago de las personas que ya estaban cargadas.
 */
export const repartirEnPartesIguales = (pedido: Pedido, n: number, actuales: PersonaDivision[] = []): PersonaDivision[] => {
  const cuantas = Math.max(2, Math.floor(n));
  const porItem = itemsLibresParaDividir(pedido).map(({ item, libres }) => ({ item_id: item.id, cantidades: partes(libres, cuantas) }));
  return Array.from({ length: cuantas }, (_, i) => ({
    persona: actuales[i]?.persona || '',
    metodo_pago: actuales[i]?.metodo_pago ?? null,
    items: porItem.map(p => ({ item_id: p.item_id, cantidad: p.cantidades[i] })).filter(x => x.cantidad > CASI_NADA),
  }));
};

/** Una unidad de un producto compartida entre esas personas (por ejemplo, una pizza entre dos: ½ cada una). */
export const compartirUnidad = (personas: PersonaDivision[], itemId: string, entre: number[], cantidad = 1): PersonaDivision[] => {
  if (entre.length < 2 || cantidad <= CASI_NADA) return personas;
  const cantidades = partes(cantidad, entre.length);
  return personas.map((p, indice) => {
    const posicion = entre.indexOf(indice);
    if (posicion === -1) return p;
    const actual = p.items.find(i => i.item_id === itemId)?.cantidad || 0;
    const resto = p.items.filter(i => i.item_id !== itemId);
    return { ...p, items: [...resto, { item_id: itemId, cantidad: unidades(actual + cantidades[posicion]) }] };
  });
};

/** Para caja: la parte que le toca a una persona si lo que falta se divide entre `faltan` personas. */
export const parteIgualDeLoQueFalta = (pedido: Pedido, faltan: number): UnidadesPagadas[] => {
  const n = Math.max(1, Math.floor(faltan));
  return itemsPorPagar(pedido)
    .map(({ item, libres }) => ({ item_id: item.id, cantidad: n === 1 ? libres : unidades(libres / n) }))
    .filter(x => x.cantidad > CASI_NADA);
};

/* ---------- La moza manda personas sueltas a caja ---------- */

const cobradasIds = (pedido: Pedido) => new Set((pedido.pagos_parciales || []).map(p => p.propuesta_id).filter(Boolean));

/** Personas que la moza mandó solas a caja y caja todavía no cobró ni devolvió. */
export const enviosEnCaja = (pedido: Pedido): EnvioPersona[] => {
  if (cerrada(pedido)) return [];
  const cobradas = cobradasIds(pedido);
  return (pedido.envios_caja || []).filter(e => e.estado === 'en_caja' && !cobradas.has(e.id));
};

/** Las que caja devolvió (con el motivo), para que la moza las vea. */
export const enviosDevueltos = (pedido: Pedido) => (pedido.envios_caja || []).filter(e => e.estado === 'devuelto');

/** Si caja ya le cobró a esa persona. */
export const envioCobrado = (pedido: Pedido, envioId: string) => cobradasIds(pedido).has(envioId);

/** Unidades de un producto reservadas para personas que están en caja. */
export const unidadesReservadas = (pedido: Pedido, itemId: string) =>
  unidades(enviosEnCaja(pedido).reduce((suma, e) => suma + e.items.filter(i => i.item_id === itemId).reduce((s, i) => s + i.cantidad, 0), 0));

/** Lo que queda por repartir: sin lo pagado ni lo que ya está en caja para otra persona. */
export const itemsLibresParaDividir = (pedido: Pedido) =>
  itemsPorPagar(pedido)
    .map(({ item, libres }) => ({ item, libres: unidades(libres - unidadesReservadas(pedido, item.id)) }))
    .filter(fila => fila.libres > CASI_NADA);

const mensajeHayEnvios = (pedido: Pedido) => {
  const nombres = enviosEnCaja(pedido).map(e => e.persona).join(', ');
  return `${nombres} ${enviosEnCaja(pedido).length === 1 ? 'está' : 'están'} en caja. Mandá a los que faltan de a uno, o esperá que caja ${enviosEnCaja(pedido).length === 1 ? 'la cobre' : 'los cobre'}.`;
};

/** Qué falta para poder mandar a esa persona sola, o null si se puede. */
export const errorEnvioPersona = (pedido: Pedido, persona: PersonaDivision, nombre: string): string | null => {
  if (cerrada(pedido)) return 'La comanda ya está cerrada.';
  if (cobroEnCurso(pedido)) return 'La mesa ya tiene un pedido de cobro en caja.';
  const items = persona.items.filter(i => i.cantidad > CASI_NADA);
  if (!items.length) return `Elegí qué paga ${nombre}.`;
  if (!persona.metodo_pago || !mediosPorPersona.some(m => m.id === persona.metodo_pago)) return `Elegí cómo paga ${nombre}.`;
  const libres = new Map(itemsLibresParaDividir(pedido).map(f => [f.item.id, f]));
  for (const i of items) {
    const fila = libres.get(i.item_id);
    if (!fila) return 'Uno de los productos ya se pagó o ya está en caja para otra persona.';
    if (i.cantidad > fila.libres + CASI_NADA) return `${fila.item.producto?.nombre || 'Un producto'}: quedan ${textoCantidad(fila.libres)} y elegiste ${textoCantidad(i.cantidad)}.`;
    if (itemSinEnviar(fila.item, pedido)) return `${fila.item.producto?.nombre || 'Un producto'} todavía no se mandó a cocina.`;
  }
  return null;
};

/**
 * La moza manda a una persona sola a caja (ej: se va antes). La mesa sigue abierta: se pueden seguir
 * agregando productos y mandar a otras personas. Lo de esta persona queda reservado.
 */
export const mandarPersonaACaja = (pedido: Pedido, persona: PersonaDivision, indice: number, actor: Actor, at = new Date().toISOString()): Pedido => {
  const nombre = persona.persona.trim() || `Persona ${indice + 1}`;
  const problema = errorEnvioPersona(pedido, persona, nombre);
  if (problema) throw new Error(problema);
  const items = persona.items.filter(i => i.cantidad > CASI_NADA).map(i => ({ item_id: i.item_id, cantidad: unidades(i.cantidad) }));
  const envio: EnvioPersona = {
    id: nuevoId('env'),
    persona: nombre,
    items,
    metodo_pago: persona.metodo_pago as MetodoPago,
    subtotal: subtotalSeleccion(pedido, items),
    estado: 'en_caja',
    enviado_at: at,
    enviado_por_id: actor.id || '',
    enviado_por_nombre: actor.nombre,
  };
  const actualizado: Pedido = { ...pedido, envios_caja: [...(pedido.envios_caja || []), envio], updated_at: at };
  return conEvento(actualizado, actor, 'persona_a_caja', `${nombre}: ${pesos(envio.subtotal)} ${nombresMetodo[envio.metodo_pago]}`, at);
};

/** La moza se arrepiente antes de que caja cobre: los productos vuelven a quedar libres. */
export const cancelarEnvio = (pedido: Pedido, envioId: string, actor: Actor, at = new Date().toISOString()): Pedido => {
  const envio = (pedido.envios_caja || []).find(e => e.id === envioId);
  if (!envio) throw new Error('Ese envío ya no está.');
  if (envioCobrado(pedido, envioId)) throw new Error(`Caja ya le cobró a ${envio.persona}.`);
  const actualizado: Pedido = { ...pedido, envios_caja: (pedido.envios_caja || []).filter(e => e.id !== envioId), updated_at: at };
  return envio.estado === 'en_caja' ? conEvento(actualizado, actor, 'persona_cancelada', `${envio.persona} ya no va a caja`, at) : actualizado;
};

/** Caja devuelve a la persona (algo está mal): la moza lo ve con el motivo y lo puede volver a mandar. */
export const devolverEnvio = (pedido: Pedido, envioId: string, actor: Actor, motivo: string, at = new Date().toISOString()): Pedido => {
  const envio = (pedido.envios_caja || []).find(e => e.id === envioId);
  if (!envio || envio.estado !== 'en_caja') throw new Error('Esa persona ya no está en caja.');
  if (envioCobrado(pedido, envioId)) throw new Error(`Ya le cobraste a ${envio.persona}. Para devolverlo, anulá ese pago.`);
  const texto = motivo.trim();
  if (!texto) throw new Error('Escribí por qué lo devolvés, así la moza sabe qué corregir.');
  const actualizado: Pedido = {
    ...pedido,
    envios_caja: (pedido.envios_caja || []).map(e => (e.id === envioId ? { ...e, estado: 'devuelto' as const, devuelto_at: at, devuelto_por: actor.nombre, motivo: texto } : e)),
    updated_at: at,
  };
  return conEvento(actualizado, actor, 'persona_devuelta', `${envio.persona}: ${texto}`, at);
};
