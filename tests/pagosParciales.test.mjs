import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

// Cuenta dividida: cada persona paga sus productos; la mesa se cierra con el último pago.
const compiled = await build({
  stdin: {
    contents: `export * from './src/lib/pagosParciales';
      export { bloqueoItemPagado, corregirItemPendiente, anularItem, cambiarPrecioItem, nuevaSolicitud } from './src/lib/cobroComanda';
      export { resolverConflicto } from './src/lib/sync/conflictos';
      export { cuentaCajaDiaId, cuentaBancoId } from './src/lib/finance';
      export { dayKey } from './src/lib/fechas';`,
    resolveDir: process.cwd(),
  },
  bundle: true, platform: 'node', format: 'cjs', write: false, define: { 'import.meta.env': '{}' },
});
const mod = new Module(path.resolve('tests/pagosParciales.compiled.cjs'));
mod.filename = path.resolve('tests/pagosParciales.compiled.cjs');
mod.paths = Module._nodeModulePaths(process.cwd());
mod._compile(compiled.outputFiles[0].text, mod.filename);
const api = mod.exports;

let storage;
const put = (key, value) => storage.set(`restaurant-${key}`, JSON.stringify(value));
const get = key => JSON.parse(storage.get(`restaurant-${key}`) || '[]');
// El día del negocio (de madrugada sigue siendo el de ayer), igual que el sistema.
const hoy = api.dayKey(new Date().toISOString());
const cajera = { id: 'u1', nombre: 'Caro', rol: 'cajero' };

const producto = (id, nombre, receta = []) => ({ id, nombre, precio_venta: 0, receta });
const item = (id, nombre, cantidad, precio, extra = {}) => ({
  id, producto_id: id, producto: producto(id, nombre), cantidad, precio_unitario: precio, subtotal: cantidad * precio, estado: 'entregado', ...extra,
});
const pedido = () => ({
  id: 'ped-1', mesa_id: 'mesa-5', mesa: { id: 'mesa-5', numero: 5 }, estado: 'entregado', cantidad_personas: 3,
  descuento: 0, recargo: 0, subtotal: 34000, total: 34000, historial: [],
  items: [item('light', 'Light', 1, 8000), item('avocado', 'Avocado', 1, 10000), item('coca', 'Coca-Cola', 2, 4000), item('pizza', 'Pizza', 1, 8000)],
});
const pedidoGuardado = () => get('demo-pedidos').find(p => p.id === 'ped-1');
const caja = () => get('cajas-diarias')[0];
const saldo = id => get('cuentas-dinero').find(c => c.id === id).saldo;
const stockCoca = () => get('demo-ingredientes').find(i => i.id === 'ing-coca').stock_actual;

const cobrar = (persona, seleccion, metodo_pago = 'efectivo', extra = {}) => api.registrarPagoParcial({
  pedidoId: 'ped-1', persona, seleccion, metodo_pago, descuento: 0, recargo: 0, cajaId: 'caja-1', actor: cajera, ...extra,
});

beforeEach(() => {
  storage = new Map();
  globalThis.window = Object.assign(new EventTarget(), { localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  } });
  put('demo-pedidos', [pedido()]);
  put('pagos', []);
  put('cajas-diarias', [{ id: 'caja-1', fecha: hoy, estado: 'abierta', monto_inicial: 0, efectivo: 0, tarjeta: 0, transferencia: 0, total_ventas: 0, monto_esperado_efectivo: 0, opened_at: new Date(Date.now() - 3600_000).toISOString() }]);
  put('cuentas-dinero', [
    { id: api.cuentaCajaDiaId, nombre: 'Caja del día', tipo: 'efectivo', saldo: 0, saldo_fecha: hoy, activa: true },
    { id: api.cuentaBancoId, nombre: 'Banco', tipo: 'banco', saldo: 0, activa: true },
  ]);
  put('mesas', [{ id: 'mesa-5', numero: 5, estado: 'ocupada' }]);
  put('demo-ingredientes', [{ id: 'ing-coca', nombre: 'Coca-Cola 500', unidad_medida: 'unidad', stock_actual: 10, stock_minimo: 2, costo_por_unidad: 1000, activo: true }]);
  put('productos', [producto('coca', 'Coca-Cola', [{ id: 'r1', producto_id: 'coca', tipo: 'stock', ingrediente_id: 'ing-coca', cantidad: 1, unidad_medida: 'unidad', costo_calculado: 1000 }])]);
});

test('Pablo paga lo suyo: la mesa sigue abierta con lo que falta y la plata ya entró a la caja', () => {
  const { pago, cerrado } = cobrar('Pablo', [{ item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 1 }]);
  assert.equal(cerrado, false);
  assert.equal(pago.total_cobrado, 14000);
  assert.equal(pago.monto_efectivo, 14000);
  assert.deepEqual(pago.parcial.items, [{ item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 1 }]);
  // El ticket de Pablo lleva solo lo suyo.
  assert.deepEqual(pago.pedido.items.map(i => [i.id, i.cantidad, i.subtotal]), [['avocado', 1, 10000], ['coca', 1, 4000]]);
  const p = pedidoGuardado();
  assert.equal(p.estado, 'entregado');
  assert.equal(api.totalPorPagar(p), 20000);
  assert.equal(api.unidadesPagadas(p, 'coca'), 1);
  assert.equal(p.historial.at(-1).tipo, 'pago_parcial');
  assert.equal(caja().efectivo, 14000);
  assert.equal(caja().total_ventas, 14000);
  assert.equal(saldo(api.cuentaCajaDiaId), 14000);
  // El stock se descuenta recién al cerrar la mesa.
  assert.equal(stockCoca(), 10);
});

test('con el último pago la mesa se cierra, se libera y el stock se descuenta una sola vez', () => {
  cobrar('Pablo', [{ item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 1 }]);
  cobrar('Ana', [{ item_id: 'light', cantidad: 1 }], 'debito', { descuento: 800 });
  const { cerrado, pedido: final } = cobrar('Lu', [{ item_id: 'coca', cantidad: 1 }, { item_id: 'pizza', cantidad: 1 }], 'transferencia');
  assert.equal(cerrado, true);
  assert.equal(final.estado, 'cobrado');
  assert.ok(final.hora_cierre);
  // El total de la comanda es lo que se cobró entre todos.
  assert.equal(final.descuento, 800);
  assert.equal(final.total, 34000 - 800);
  assert.equal(get('pagos').length, 3);
  assert.equal(caja().total_ventas, 33200);
  assert.equal(caja().efectivo, 14000);
  assert.equal(caja().tarjeta, 7200);
  assert.equal(caja().transferencia, 12000);
  assert.equal(stockCoca(), 8);
  assert.equal(get('mesas')[0].estado, 'libre');
});

test('no deja cobrar dos veces el mismo producto ni más unidades de las que quedan', () => {
  cobrar('Pablo', [{ item_id: 'coca', cantidad: 1 }]);
  assert.throws(() => cobrar('Ana', [{ item_id: 'coca', cantidad: 2 }]), /quedan 1 sin pagar/);
  assert.throws(() => cobrar('Ana', []), /al menos un producto/);
  assert.throws(() => cobrar('Ana', [{ item_id: 'light', cantidad: 1 }], 'efectivo', { descuento: 9000 }), /descuento no puede ser mayor/);
  assert.throws(() => cobrar('Ana', [{ item_id: 'light', cantidad: 1 }], 'efectivo', { efectivo_recibido: 5000 }), /no alcanza/);
  // Si algo falla, no queda nada a medias.
  assert.equal(get('pagos').length, 1);
  assert.equal(caja().efectivo, 4000);
});

test('pago mixto de una parte: el reparto tiene que sumar lo que paga', () => {
  assert.throws(() => cobrar('Ana', [{ item_id: 'avocado', cantidad: 1 }], 'mixto', { reparto: { efectivo: 5000, debito: 4000 } }), /suma/);
  const { pago } = cobrar('Ana', [{ item_id: 'avocado', cantidad: 1 }], 'mixto', { reparto: { efectivo: 6000, debito: 4000 } });
  assert.equal(pago.monto_efectivo, 6000);
  assert.equal(pago.monto_debito, 4000);
  assert.equal(caja().efectivo, 6000);
  assert.equal(caja().tarjeta, 4000);
});

test('un producto ya pagado no se puede corregir, anular ni cambiar de precio', () => {
  cobrar('Pablo', [{ item_id: 'coca', cantidad: 1 }]);
  const p = pedidoGuardado();
  assert.match(api.bloqueoItemPagado(p, 'coca'), /ya lo pagó alguien/);
  assert.equal(api.bloqueoItemPagado(p, 'light'), null);
  assert.throws(() => api.anularItem(p, 'coca', 'se cayó', { ...cajera, rol: 'admin' }), /ya lo pagó alguien/);
  assert.throws(() => api.cambiarPrecioItem(p, 'coca', 5000, 'otra', cajera), /ya lo pagó alguien/);
});

test('anular un pago parcial devuelve la plata y deja esos productos otra vez sin pagar', () => {
  const { pago } = cobrar('Pablo', [{ item_id: 'avocado', cantidad: 1 }]);
  assert.throws(() => api.anularPagoParcial(pago, cajera, '  '), /por qué/);
  api.anularPagoParcial(pago, cajera, 'se equivocó de persona');
  const p = pedidoGuardado();
  assert.equal(api.unidadesPagadas(p, 'avocado'), 0);
  assert.equal(api.totalPorPagar(p), 34000);
  assert.equal(get('pagos').length, 0);
  assert.equal(caja().efectivo, 0);
  assert.equal(caja().total_ventas, 0);
  assert.equal(saldo(api.cuentaCajaDiaId), 0);
  assert.equal(p.historial.at(-1).tipo, 'pago_parcial_anulado');
});

test('anular el pago que cerró la mesa la vuelve a abrir y devuelve el stock', () => {
  cobrar('Pablo', [{ item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 2 }]);
  const { pago, cerrado } = cobrar('Ana', [{ item_id: 'light', cantidad: 1 }, { item_id: 'pizza', cantidad: 1 }]);
  assert.equal(cerrado, true);
  assert.equal(stockCoca(), 8);
  api.anularPagoParcial(pago, cajera, 'pagó con otra tarjeta');
  const p = pedidoGuardado();
  assert.equal(p.estado, 'entregado');
  assert.equal(p.hora_cierre, undefined);
  assert.equal(p.total, 34000);
  assert.equal(api.totalPorPagar(p), 16000);
  assert.equal(stockCoca(), 10);
  assert.equal(get('mesas')[0].estado, 'ocupada');
});

test('dos cajeros cobran partes de la misma mesa en dos equipos: al juntar no se pierde ningún pago', () => {
  const base = { ...pedido(), pagos_parciales: [] };
  const parcial = (id, persona, item_id) => ({ pago_id: id, persona, items: [{ item_id, cantidad: 1 }], subtotal: 1, descuento: 0, recargo: 0, total: 1, metodo_pago: 'efectivo', at: '' });
  const local = { ...base, pagos_parciales: [parcial('pago-a', 'Pablo', 'avocado')] };
  const remoto = { ...base, pagos_parciales: [parcial('pago-b', 'Ana', 'light')] };
  for (const [l, r] of [[local, remoto], [remoto, local]]) {
    const { valor } = api.resolverConflicto('restaurant-demo-pedidos', l, r, base);
    assert.deepEqual(valor.pagos_parciales.map(p => p.pago_id).sort(), ['pago-a', 'pago-b']);
  }
  // Uno anulado en un equipo no vuelve a aparecer.
  const conAmbos = { ...base, pagos_parciales: [parcial('pago-a', 'Pablo', 'avocado'), parcial('pago-b', 'Ana', 'light')] };
  const anulado = { ...conAmbos, pagos_parciales: [parcial('pago-b', 'Ana', 'light')] };
  const { valor } = api.resolverConflicto('restaurant-demo-pedidos', anulado, { ...conAmbos, mesa: { numero: 6 } }, conAmbos);
  assert.deepEqual(valor.pagos_parciales.map(p => p.pago_id), ['pago-b']);
});

// ---------- La moza divide la cuenta al pedir el cobro ----------

const moza = { id: 'u2', nombre: 'Flor', rol: 'mozo' };
const personas = () => [
  { persona: 'Pablo', items: [{ item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 1 }], metodo_pago: 'efectivo' },
  { persona: 'Ana', items: [{ item_id: 'light', cantidad: 1 }], metodo_pago: 'debito' },
  { persona: '', items: [{ item_id: 'coca', cantidad: 1 }, { item_id: 'pizza', cantidad: 1 }], metodo_pago: 'transferencia' },
];

test('la moza manda la cuenta dividida: caja la recibe con cada persona, su parte y su medio', () => {
  const p = api.nuevaSolicitudDividida(pedido(), personas(), moza);
  const s = p.solicitud_cobro;
  assert.equal(s.estado, 'solicitado');
  assert.equal(s.metodo_pago, 'mixto');
  assert.equal(s.total, 34000);
  assert.deepEqual(s.division.map(d => [d.persona, d.subtotal, d.metodo_pago]), [
    ['Pablo', 14000, 'efectivo'], ['Ana', 8000, 'debito'], ['Persona 3', 12000, 'transferencia'],
  ]);
  assert.equal(p.historial.at(-1).tipo, 'cobro_solicitado');
  assert.match(p.historial.at(-1).detalle, /Cuenta dividida: Pablo \$14\.000 Efectivo/);
  assert.equal(api.propuestasPendientes(p).length, 3);
});

test('no deja mandar una división incompleta o pasada', () => {
  const base = personas();
  assert.match(api.errorDivision(pedido(), base.slice(0, 2)), /Falta decir quién paga: 1 Coca-Cola, 1 Pizza/);
  assert.match(api.errorDivision(pedido(), [{ ...base[0], items: [{ item_id: 'coca', cantidad: 3 }] }, base[1]]), /Coca-Cola: hay 2 y anotaste 3/);
  assert.match(api.errorDivision(pedido(), [base[0], { ...base[1], metodo_pago: null }, base[2]]), /Elegí cómo paga Ana/);
  assert.match(api.errorDivision(pedido(), [...base, { persona: 'Juan', items: [], metodo_pago: 'efectivo' }]), /Juan no tiene productos/);
  assert.match(api.errorDivision(pedido(), [{ persona: 'Todo', items: pedido().items.map(i => ({ item_id: i.id, cantidad: i.cantidad })), metodo_pago: 'efectivo' }]), /dos personas/);
  assert.equal(api.errorDivision(pedido(), base), null);
  assert.throws(() => api.nuevaSolicitudDividida(pedido(), base.slice(0, 2), moza), /Falta decir quién paga/);
});

test('caja cobra cada persona de la división; si anula un pago, esa persona vuelve a quedar pendiente', () => {
  put('demo-pedidos', [api.nuevaSolicitudDividida(pedido(), personas(), moza)]);
  const [pablo, ana, lu] = pedidoGuardado().solicitud_cobro.division;
  assert.deepEqual(api.seleccionDePropuesta(pedidoGuardado(), pablo), pablo.items);
  const { pago } = cobrar(pablo.persona, pablo.items, 'efectivo', { propuesta_id: pablo.id });
  assert.deepEqual(api.propuestasPendientes(pedidoGuardado()).map(d => d.persona), ['Ana', 'Persona 3']);
  api.anularPagoParcial(get('pagos').find(x => x.id === pago.id), cajera, 'se equivocó de medio');
  assert.deepEqual(api.propuestasPendientes(pedidoGuardado()).map(d => d.persona), ['Pablo', 'Ana', 'Persona 3']);
  cobrar(pablo.persona, pablo.items, 'debito', { propuesta_id: pablo.id });
  cobrar(ana.persona, ana.items, 'debito', { propuesta_id: ana.id });
  const { cerrado, pedido: final } = cobrar(lu.persona, lu.items, 'transferencia', { propuesta_id: lu.id });
  assert.equal(cerrado, true);
  assert.equal(final.solicitud_cobro.estado, 'pagada');
  assert.equal(api.propuestasPendientes(final).length, 0);
  assert.equal(caja().total_ventas, 34000);
});

test('si caja ya cobró algo distinto, la parte de la moza se ajusta a lo que queda', () => {
  put('demo-pedidos', [api.nuevaSolicitudDividida(pedido(), personas(), moza)]);
  // Alguien pagó las dos Coca-Cola sin seguir la división.
  cobrar('Otro', [{ item_id: 'coca', cantidad: 2 }]);
  const [pablo, , lu] = pedidoGuardado().solicitud_cobro.division;
  assert.deepEqual(api.seleccionDePropuesta(pedidoGuardado(), pablo), [{ item_id: 'avocado', cantidad: 1 }]);
  assert.deepEqual(api.seleccionDePropuesta(pedidoGuardado(), lu), [{ item_id: 'pizza', cantidad: 1 }]);
});

// ---------- Partes iguales y productos compartidos ----------

test('una pizza para dos: cada uno paga la mitad', () => {
  cobrar('Pablo', [{ item_id: 'pizza', cantidad: 0.5 }]);
  assert.equal(api.totalPorPagar(pedidoGuardado()), 30000);
  assert.equal(api.unidadesPagadas(pedidoGuardado(), 'pizza'), 0.5);
  const { pago } = cobrar('Ana', [{ item_id: 'pizza', cantidad: 0.5 }]);
  assert.equal(pago.total_cobrado, 4000);
  assert.equal(pago.pedido.items[0].cantidad, 0.5);
  assert.match(pedidoGuardado().historial.at(-1).detalle, /½ Pizza/);
  assert.equal(api.itemsPorPagar(pedidoGuardado()).some(f => f.item.id === 'pizza'), false);
});

test('un producto entre tres: los centavos suman justo lo que vale', () => {
  const tercio = 1 / 3;
  const a = cobrar('A', [{ item_id: 'pizza', cantidad: tercio }]).pago.total_cobrado;
  const b = cobrar('B', [{ item_id: 'pizza', cantidad: tercio }]).pago.total_cobrado;
  const c = cobrar('C', [{ item_id: 'pizza', cantidad: tercio }]).pago.total_cobrado;
  assert.deepEqual([a, b, c], [2666.67, 2666.67, 2666.67]);
  assert.throws(() => cobrar('D', [{ item_id: 'pizza', cantidad: 0.1 }]), /quedan 0 sin pagar/);
  // Quien paga lo último de la mesa paga justo lo que falta: la mesa suma lo que vale, al centavo.
  const resto = cobrar('Resto', [{ item_id: 'light', cantidad: 1 }, { item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 2 }]);
  assert.equal(resto.pago.total_cobrado, 25999.99);
  assert.equal(resto.cerrado, true);
  assert.equal(caja().total_ventas, 34000);
});

test('caja divide lo que falta en partes iguales y la mesa cierra justo', () => {
  const totales = [];
  for (let faltan = 3; faltan >= 1; faltan--) {
    const seleccion = api.parteIgualDeLoQueFalta(pedidoGuardado(), faltan);
    const r = cobrar(`Parte ${4 - faltan}`, seleccion);
    totales.push(r.pago.total_cobrado);
    if (faltan === 1) assert.equal(r.cerrado, true);
  }
  assert.deepEqual(totales, [11333.33, 11333.33, 11333.34]);
  assert.equal(caja().total_ventas, 34000);
  assert.equal(pedidoGuardado().estado, 'cobrado');
  // El stock se descuenta entero, una vez.
  assert.equal(stockCoca(), 8);
});

test('la moza divide en partes iguales con un toque', () => {
  const personas = api.repartirEnPartesIguales(pedido(), 3, [{ persona: 'Pablo', items: [], metodo_pago: 'efectivo' }]);
  assert.equal(personas.length, 3);
  assert.equal(personas[0].persona, 'Pablo');
  assert.equal(personas[0].metodo_pago, 'efectivo');
  const subtotales = api.subtotalesDivision(pedido(), personas);
  assert.equal(Math.round(subtotales.reduce((a, b) => a + b, 0) * 100) / 100, 34000);
  assert.match(api.errorDivision(pedido(), personas), /Elegí cómo paga Persona 2/);
  const listas = personas.map(p => ({ ...p, metodo_pago: p.metodo_pago || 'debito' }));
  assert.equal(api.errorDivision(pedido(), listas), null);
  const p = api.nuevaSolicitudDividida(pedido(), listas, moza);
  assert.deepEqual(p.solicitud_cobro.division.map(d => d.subtotal), subtotales);
});

test('la moza comparte un producto entre dos personas', () => {
  const base = [
    { persona: 'Pablo', items: [{ item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 1 }, { item_id: 'light', cantidad: 1 }], metodo_pago: 'efectivo' },
    { persona: 'Ana', items: [{ item_id: 'coca', cantidad: 1 }], metodo_pago: 'debito' },
  ];
  const conPizza = api.compartirUnidad(base, 'pizza', [0, 1]);
  assert.deepEqual(conPizza.map(p => p.items.find(i => i.item_id === 'pizza').cantidad), [0.5, 0.5]);
  assert.deepEqual(api.subtotalesDivision(pedido(), conPizza), [26000, 8000]);
  assert.equal(api.errorDivision(pedido(), conPizza), null);
});

test('las cantidades se muestran como fracciones', () => {
  assert.equal(api.textoCantidad(2), '2');
  assert.equal(api.textoCantidad(0.5), '½');
  assert.equal(api.textoCantidad(1 / 3), '⅓');
  assert.equal(api.textoCantidad(1.5), '1 ½');
  assert.equal(api.textoCantidad(0.333333334), '⅓');
  assert.equal(api.textoCantidad(0.35), '0,35');
  // En el ticket: "2x Coca-Cola" como siempre, o "½ Pizza" si es una parte.
  assert.equal(api.cantidadYProducto(2, 'Coca-Cola'), '2x Coca-Cola');
  assert.equal(api.cantidadYProducto(0.5, 'Pizza'), '½ Pizza');
});


// ---------- Personas sueltas a caja (se van antes) ----------

const pablo = { persona: 'Pablo', items: [{ item_id: 'avocado', cantidad: 1 }, { item_id: 'coca', cantidad: 1 }], metodo_pago: 'efectivo' };
const ana = { persona: 'Ana', items: [{ item_id: 'light', cantidad: 1 }], metodo_pago: 'debito' };

test('la moza manda a Pablo solo a caja: la mesa sigue abierta y lo suyo queda reservado', () => {
  const p = api.mandarPersonaACaja(pedido(), pablo, 0, moza);
  assert.equal(p.solicitud_cobro, undefined, 'no es un pedido de cobro de la mesa');
  assert.deepEqual(api.enviosEnCaja(p).map(e => [e.persona, e.subtotal, e.metodo_pago]), [['Pablo', 14000, 'efectivo']]);
  assert.equal(api.unidadesReservadas(p, 'coca'), 1);
  // Para repartir entre los demás quedan: light, 1 coca, pizza.
  assert.deepEqual(api.itemsLibresParaDividir(p).map(f => [f.item.id, f.libres]), [['light', 1], ['coca', 1], ['pizza', 1]]);
  // Lo de Pablo no se puede cambiar mientras está en caja; lo demás sí.
  assert.match(api.bloqueoItemPagado(p, 'avocado'), /en caja para cobrarle a Pablo/);
  assert.equal(api.bloqueoItemPagado(p, 'pizza'), null);
  assert.match(p.historial.at(-1).detalle, /Pablo: \$14\.000 Efectivo/);
});

test('se pueden mandar varias personas sueltas a la vez, sin pisarse los productos', () => {
  let p = api.mandarPersonaACaja(pedido(), pablo, 0, moza);
  p = api.mandarPersonaACaja(p, ana, 1, moza);
  assert.deepEqual(api.enviosEnCaja(p).map(e => e.persona), ['Pablo', 'Ana']);
  // Otra persona no puede llevarse lo reservado.
  assert.match(api.errorEnvioPersona(p, { persona: 'Lu', items: [{ item_id: 'avocado', cantidad: 1 }], metodo_pago: 'efectivo' }, 'Lu'), /ya está en caja para otra persona/);
  assert.match(api.errorEnvioPersona(p, { persona: 'Lu', items: [{ item_id: 'coca', cantidad: 2 }], metodo_pago: 'efectivo' }, 'Lu'), /quedan 1 y elegiste 2/);
  assert.match(api.errorEnvioPersona(p, { persona: 'Lu', items: [{ item_id: 'pizza', cantidad: 1 }], metodo_pago: null }, 'Lu'), /Elegí cómo paga Lu/);
  // Mientras haya gente en caja no se manda la mesa entera.
  assert.throws(() => api.nuevaSolicitud(p, 'efectivo', moza), /Pablo, Ana están en caja/);
  assert.throws(() => api.nuevaSolicitudDividida(p, [{ persona: 'Lu', items: [{ item_id: 'coca', cantidad: 1 }, { item_id: 'pizza', cantidad: 1 }], metodo_pago: 'efectivo' }, { persona: 'X', items: [], metodo_pago: 'efectivo' }], moza), /en caja/);
});

test('caja cobra a cada persona enviada; la mesa sigue abierta y se cierra con el último pago', () => {
  let p = api.mandarPersonaACaja(pedido(), pablo, 0, moza);
  p = api.mandarPersonaACaja(p, ana, 1, moza);
  put('demo-pedidos', [p]);
  const [envPablo] = api.propuestasPendientes(pedidoGuardado());
  assert.equal(envPablo.persona, 'Pablo');
  const r1 = cobrar('Pablo', api.seleccionDePropuesta(pedidoGuardado(), envPablo), 'efectivo', { propuesta_id: envPablo.id });
  assert.equal(r1.cerrado, false);
  assert.notEqual(pedidoGuardado().estado, 'cobrado');
  assert.deepEqual(api.enviosEnCaja(pedidoGuardado()).map(e => e.persona), ['Ana']);
  assert.equal(api.bloqueoItemPagado(pedidoGuardado(), 'light') !== null, true);
  const envAna = api.propuestasPendientes(pedidoGuardado())[0];
  cobrar('Ana', api.seleccionDePropuesta(pedidoGuardado(), envAna), 'debito', { propuesta_id: envAna.id });
  assert.equal(api.enviosEnCaja(pedidoGuardado()).length, 0);
  // Ya sin nadie en caja, la moza puede pedir el cobro del resto como siempre.
  const conResto = api.nuevaSolicitud(pedidoGuardado(), 'transferencia', moza);
  assert.equal(conResto.solicitud_cobro.estado, 'solicitado');
  const { cerrado } = cobrar('Resto', [{ item_id: 'coca', cantidad: 1 }, { item_id: 'pizza', cantidad: 1 }], 'transferencia');
  assert.equal(cerrado, true);
  assert.equal(caja().total_ventas, 34000);
});

test('caja devuelve a una persona: la moza ve el motivo y los productos vuelven a quedar libres', () => {
  const p = api.mandarPersonaACaja(pedido(), pablo, 0, moza);
  const envio = api.enviosEnCaja(p)[0];
  assert.throws(() => api.devolverEnvio(p, envio.id, cajera, '  '), /Escribí por qué/);
  const devuelto = api.devolverEnvio(p, envio.id, cajera, 'Paga con tarjeta, no efectivo');
  assert.equal(api.enviosEnCaja(devuelto).length, 0);
  assert.deepEqual(api.enviosDevueltos(devuelto).map(e => [e.persona, e.motivo]), [['Pablo', 'Paga con tarjeta, no efectivo']]);
  assert.equal(api.bloqueoItemPagado(devuelto, 'avocado'), null);
  assert.equal(api.unidadesReservadas(devuelto, 'coca'), 0);
  // La moza lo descarta (o lo vuelve a mandar).
  const limpio = api.cancelarEnvio(devuelto, envio.id, moza);
  assert.equal((limpio.envios_caja || []).length, 0);
});

test('la moza cancela un envío antes de que lo cobren; si ya lo cobraron, no', () => {
  const p = api.mandarPersonaACaja(pedido(), pablo, 0, moza);
  const envio = api.enviosEnCaja(p)[0];
  const cancelado = api.cancelarEnvio(p, envio.id, moza);
  assert.equal(api.enviosEnCaja(cancelado).length, 0);
  assert.equal(cancelado.historial.at(-1).tipo, 'persona_cancelada');
  put('demo-pedidos', [p]);
  cobrar('Pablo', envio.items, 'efectivo', { propuesta_id: envio.id });
  assert.throws(() => api.cancelarEnvio(pedidoGuardado(), envio.id, moza), /Caja ya le cobró a Pablo/);
  assert.throws(() => api.devolverEnvio(pedidoGuardado(), envio.id, cajera, 'x'), /ya no está en caja|Ya le cobraste/);
});

test('dos equipos a la vez: la moza manda a otra persona mientras caja devuelve a Pablo, y no se pierde nada', () => {
  const base = api.mandarPersonaACaja(pedido(), pablo, 0, moza);
  const envio = api.enviosEnCaja(base)[0];
  const enCaja = api.devolverEnvio(base, envio.id, cajera, 'Revisá el medio de pago');
  const enMoza = api.mandarPersonaACaja(base, ana, 1, moza);
  const { valor } = api.resolverConflicto('restaurant-demo-pedidos', enMoza, enCaja, base);
  assert.deepEqual(valor.envios_caja.map(e => [e.persona, e.estado]).sort(), [['Ana', 'en_caja'], ['Pablo', 'devuelto']]);
  // Y si la moza canceló a Pablo mientras caja lo devolvía, queda cancelado.
  const cancelado = api.cancelarEnvio(base, envio.id, moza);
  const r = api.resolverConflicto('restaurant-demo-pedidos', cancelado, enCaja, base).valor;
  assert.deepEqual((r.envios_caja || []).map(e => e.persona), []);
});
