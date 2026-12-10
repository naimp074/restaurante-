import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

// Pago rápido de sueldos y estado de cuenta por persona.
const compiled = await build({ stdin: { contents: `
  export * from './src/lib/sueldos';
  export * from './src/lib/gastosStore';
  export * from './src/lib/finance';
  export * from './src/lib/cajaStore';
  export * from './src/lib/storeSync';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'cjs', write: false, define: { 'import.meta.env': '{}' } });
const mod = new Module(path.resolve('tests/sueldos.compiled.cjs'));
mod.filename = path.resolve('tests/sueldos.compiled.cjs');
mod.paths = Module._nodeModulePaths(process.cwd());
mod._compile(compiled.outputFiles[0].text, mod.filename);
const api = mod.exports;

let storage;
const leer = clave => JSON.parse(storage.get(`restaurant-${clave}`) || 'null');
const ana = { id: 'emp-ana', nombre: 'Ana', apellido: 'Gómez', rol: 'moza', activo: true, sueldo: 600000, created_at: '', updated_at: '' };

beforeEach(() => {
  storage = new Map();
  globalThis.window = Object.assign(new EventTarget(), { localStorage: {
    getItem: k => storage.get(k) ?? null,
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k),
  } });
  api.resetStoreWriteMarks();
});

const pagar = (extra = {}) => api.pagarSueldo({
  usuario: ana, periodo: '2026-11', monto: 200000, fecha: '2026-11-04', metodo_pago: 'transferencia',
  cuenta_id: api.cuentaBancoId, desde_caja_dia: false, cuenta_caja_dia_id: api.cuentaCajaDiaId, ...extra,
});

test('el pago rápido queda como gasto de sueldo y descuenta la plata de la cuenta', () => {
  const saldoAntes = api.loadCuentasDinero().find(c => c.id === api.cuentaBancoId).saldo;
  const gasto = pagar();
  assert.equal(gasto.categoria, 'sueldo');
  assert.equal(gasto.empleado_id, 'emp-ana');
  assert.equal(gasto.periodo, '2026-11');
  assert.equal(gasto.concepto, 'Sueldo Ana Gómez · noviembre 2026');
  assert.equal(api.loadGastos().length, 1);
  const saldoDespues = api.loadCuentasDinero().find(c => c.id === api.cuentaBancoId).saldo;
  assert.equal(saldoAntes - saldoDespues, 200000);
});

test('pago parcial y después completo', () => {
  pagar();
  let mes = api.mesDeSueldo(ana, api.loadGastos(), '2026-11');
  assert.equal(mes.estado, 'parcial');
  assert.equal(mes.resta, 400000);
  pagar({ monto: 400000 });
  mes = api.mesDeSueldo(ana, api.loadGastos(), '2026-11');
  assert.equal(mes.estado, 'pagado');
  assert.equal(mes.resta, 0);
});

test('el estado de cuenta muestra como impagos los meses sin pago desde el primer pago', () => {
  pagar({ periodo: '2026-09', monto: 600000 });
  const cuenta = api.estadoDeCuenta(ana, api.loadGastos(), '2026-11');
  assert.deepEqual(cuenta.meses.map(m => [m.periodo, m.estado]), [
    ['2026-11', 'sin_pagar'], ['2026-10', 'sin_pagar'], ['2026-09', 'pagado'],
  ]);
  assert.equal(cuenta.totalAdeudado, 1200000);
  assert.equal(cuenta.totalPagado, 600000);
});

test('si sube el sueldo, los meses ya pagados conservan el de entonces', () => {
  pagar({ periodo: '2026-10', monto: 600000 });
  const conAumento = { ...ana, sueldo: 700000 };
  assert.equal(api.mesDeSueldo(conAumento, api.loadGastos(), '2026-10').estado, 'pagado');
  assert.equal(api.mesDeSueldo(conAumento, api.loadGastos(), '2026-11').resta, 700000);
});

test('un sueldo cargado como pendiente no cuenta como pagado ni mueve plata', () => {
  api.registrarGasto({ id: 'g1', fecha: '2026-11-04', concepto: 'Sueldo Ana', categoria: 'sueldo', alcance: 'general',
    metodo_pago: 'efectivo', monto: 600000, observaciones: '', created_at: '', estado: 'pendiente',
    cuenta_origen_id: api.cuentaCajaGrandeId, empleado_id: 'emp-ana', periodo: '2026-11' });
  assert.equal(api.mesDeSueldo(ana, api.loadGastos(), '2026-11').estado, 'sin_pagar');
  assert.equal(leer('movimientos-financieros')?.length || 0, 0);
});

test('en efectivo desde la caja del día baja lo esperado en el arqueo', () => {
  storage.set('restaurant-cajas-diarias', JSON.stringify([{ id: 'c1', fecha: '2026-11-04', estado: 'abierta', monto_esperado_efectivo: 300000 }]));
  pagar({ metodo_pago: 'efectivo', desde_caja_dia: true, monto: 50000 });
  const caja = api.loadCajasDiarias().find(c => c.id === 'c1');
  assert.equal(caja.monto_esperado_efectivo, 250000);
  assert.equal(api.loadGastos()[0].alcance, 'caja_dia');
});

test('no deja pagar cero', () => {
  assert.throws(() => pagar({ monto: 0 }), /mayor que cero/);
});

test('caja del día: no deja pagar en efectivo más de lo que hay en el cajón', () => {
  storage.set('restaurant-cajas-diarias', JSON.stringify([{ id: 'c1', fecha: '2026-11-04', estado: 'abierta', monto_esperado_efectivo: 100000 }]));
  assert.throws(() => pagar({ metodo_pago: 'efectivo', desde_caja_dia: true, monto: 150000 }), /Caja grande/);
  assert.equal(api.loadGastos().length, 0, 'no queda nada a medias');
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 100000);
  pagar({ metodo_pago: 'efectivo', desde_caja_dia: false, cuenta_id: api.cuentaCajaGrandeId, monto: 150000 });
  assert.equal(api.loadGastos().length, 1, 'desde la Caja grande sí');
});

test('pago a proveedor desde la caja del día por transferencia no resta efectivo del cajón', () => {
  storage.set('restaurant-cajas-diarias', JSON.stringify([{ id: 'c1', fecha: '2026-11-04', estado: 'abierta', monto_esperado_efectivo: 50000 }]));
  const base = { proveedor_id: 'prov-1', cuenta_origen_id: api.cuentaCajaDiaId, fecha: '2026-11-04', monto: 80000 };
  api.registrarPagoProveedor({ ...base, metodo_pago: 'transferencia' });
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 50000);
  api.registrarPagoProveedor({ ...base, metodo_pago: 'efectivo', monto: 20000 });
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 30000);
  assert.throws(() => api.registrarPagoProveedor({ ...base, metodo_pago: 'efectivo', monto: 40000 }), /Caja grande/, 'el cajón ya no tiene 40.000');
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 30000);
});

test('un gasto en efectivo con la cuenta Caja del día elegida a mano también baja el cajón', () => {
  storage.set('restaurant-cajas-diarias', JSON.stringify([{ id: 'c1', fecha: '2026-11-04', estado: 'abierta', monto_esperado_efectivo: 300000 }]));
  pagar({ metodo_pago: 'efectivo', desde_caja_dia: false, cuenta_id: api.cuentaCajaDiaId, monto: 12500 });
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 287500);
  pagar({ metodo_pago: 'efectivo', desde_caja_dia: false, cuenta_id: api.cuentaCajaGrandeId, monto: 10000 });
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 287500, 'desde la caja grande no toca el cajón');
});

// ---------- Sueldo en partes, de varias cuentas ----------
const saldo = id => api.loadCuentasDinero().find(c => c.id === id).saldo;
// Como una caja real: lo esperado sale de lo que entró en efectivo al cajón durante el turno.
const abrirCaja = esperado => {
  storage.set('restaurant-cajas-diarias', JSON.stringify([{ id: 'c1', fecha: '2026-11-04', estado: 'abierta', monto_esperado_efectivo: esperado }]));
  api.registrarEntradaCuenta({ cuenta_id: api.cuentaCajaDiaId, monto: esperado, descripcion: 'Ventas en efectivo', origen: 'venta', fecha: '2026-11-04', metodo_pago: 'efectivo' });
};

test('no alcanza con la caja del día: una parte sale del cajón y el resto de la caja grande', () => {
  abrirCaja(80000);
  const grandeAntes = saldo(api.cuentaCajaGrandeId);
  const gasto = pagar({ monto: 200000, partes: [{ cuenta_id: api.cuentaCajaDiaId, monto: 80000 }, { cuenta_id: api.cuentaCajaGrandeId, monto: 120000 }] });
  assert.equal(gasto.metodo_pago, 'mixto');
  assert.equal(gasto.monto, 200000);
  assert.deepEqual(gasto.pagos_divididos.map(p => [p.cuenta_id, p.metodo_pago, p.monto]), [
    [api.cuentaCajaDiaId, 'efectivo', 80000], [api.cuentaCajaGrandeId, 'efectivo', 120000],
  ]);
  // Solo la parte del cajón baja lo esperado del arqueo.
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 0);
  assert.equal(grandeAntes - saldo(api.cuentaCajaGrandeId), 120000);
  // En el estado de cuenta cuenta como un solo pago de 200.000.
  assert.equal(api.mesDeSueldo(ana, api.loadGastos(), '2026-11').pagado, 200000);
});

test('una parte en efectivo y otra por transferencia', () => {
  const bancoAntes = saldo(api.cuentaBancoId);
  const grandeAntes = saldo(api.cuentaCajaGrandeId);
  pagar({ monto: 150000, partes: [{ cuenta_id: api.cuentaCajaGrandeId, monto: 50000 }, { cuenta_id: api.cuentaBancoId, monto: 100000 }] });
  assert.equal(grandeAntes - saldo(api.cuentaCajaGrandeId), 50000);
  assert.equal(bancoAntes - saldo(api.cuentaBancoId), 100000);
  assert.deepEqual(api.loadGastos()[0].pagos_divididos.map(p => p.metodo_pago), ['efectivo', 'transferencia']);
  // Una parte en efectivo y otra por transferencia: se sigue pudiendo editar desde Gastos, como siempre.
  assert.equal(api.seEditaEnFormulario(api.loadGastos()[0]), true);
});

test('tres cuentas a la vez', () => {
  abrirCaja(30000);
  pagar({ monto: 100000, partes: [
    { cuenta_id: api.cuentaCajaDiaId, monto: 30000 }, { cuenta_id: api.cuentaCajaGrandeId, monto: 40000 }, { cuenta_id: api.cuentaBancoId, monto: 30000 },
  ] });
  const gasto = api.loadGastos()[0];
  assert.equal(gasto.pagos_divididos.length, 3);
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 0);
  // El formulario de "Editar gasto" no sabe manejar tres partes: se corrige borrando y cargando de nuevo.
  assert.equal(api.seEditaEnFormulario(gasto), false);
});

test('las partes tienen que sumar el total, y el cajón no puede dar más de lo que tiene', () => {
  abrirCaja(50000);
  assert.throws(() => pagar({ monto: 200000, partes: [{ cuenta_id: api.cuentaCajaDiaId, monto: 50000 }, { cuenta_id: api.cuentaCajaGrandeId, monto: 100000 }] }), /Tienen que coincidir/);
  assert.throws(() => pagar({ monto: 200000, partes: [{ cuenta_id: api.cuentaCajaDiaId, monto: 80000 }, { cuenta_id: api.cuentaCajaGrandeId, monto: 120000 }] }), /En la caja del día hay \$50\.000/);
  assert.equal(api.loadGastos().length, 0, 'no queda nada a medias');
  assert.equal(leer('cajas-diarias')[0].monto_esperado_efectivo, 50000);
});

test('con la caja cerrada no deja pagar una parte desde el cajón', () => {
  assert.throws(() => pagar({ monto: 100000, partes: [{ cuenta_id: api.cuentaCajaDiaId, monto: 50000 }, { cuenta_id: api.cuentaBancoId, monto: 50000 }] }), /caja del día está cerrada/);
});

test('partes de la misma cuenta se juntan; si queda una sola, es un pago común', () => {
  const gasto = pagar({ monto: 100000, partes: [{ cuenta_id: api.cuentaBancoId, monto: 60000 }, { cuenta_id: api.cuentaBancoId, monto: 40000 }, { cuenta_id: api.cuentaCajaGrandeId, monto: 0 }] });
  assert.equal(gasto.metodo_pago, 'transferencia');
  assert.equal(gasto.cuenta_origen_id, api.cuentaBancoId);
  assert.equal(gasto.pagos_divididos, undefined);
});
