import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

// Gastos: queda solo "Cuenta de salida". Si el efectivo sale de la Caja del día, baja lo esperado del cajón.
const compiled = await build({
  stdin: { contents: `export { alcanceSegunCuenta, efectivoDelCajon } from './src/lib/sueldos'; export { cuentaCajaDiaId, cuentaCajaGrandeId } from './src/lib/finance';`, resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false, define: { 'import.meta.env': '{}' },
});
const mod = new Module(path.resolve('tests/cuentaSalidaGasto.compiled.cjs'));
mod.filename = path.resolve('tests/cuentaSalidaGasto.compiled.cjs');
mod.paths = Module._nodeModulePaths(process.cwd());
mod._compile(compiled.outputFiles[0].text, mod.filename);
const api = mod.exports;
const dia = api.cuentaCajaDiaId;
const grande = api.cuentaCajaGrandeId;
const gasto = (metodo_pago, cuenta_origen_id, extra = {}) => ({
  id: 'g', fecha: '2026-12-08', concepto: 'Extra', categoria: 'extra', monto: 1000, metodo_pago, cuenta_origen_id,
  alcance: api.alcanceSegunCuenta(metodo_pago, cuenta_origen_id, extra.efectivoDesde), ...extra,
});

test('en efectivo desde la Caja del día: sale del cajón', () => {
  const g = gasto('efectivo', dia);
  assert.equal(g.alcance, 'caja_dia');
  assert.equal(api.efectivoDelCajon(g), 1000);
});

test('en efectivo desde la Caja grande, tarjeta o banco: no toca el cajón', () => {
  assert.equal(api.efectivoDelCajon(gasto('efectivo', grande)), 0);
  assert.equal(gasto('efectivo', grande).alcance, 'general');
  assert.equal(api.efectivoDelCajon(gasto('transferencia', 'cuenta-banco')), 0);
  assert.equal(api.efectivoDelCajon(gasto('tarjeta', 'cuenta-tarjeta')), 0);
});

test('mixto: solo la parte en efectivo que sale de la Caja del día baja el cajón', () => {
  const g = gasto('mixto', grande, {
    efectivoDesde: dia,
    pagos_divididos: [
      { metodo_pago: 'efectivo', cuenta_id: dia, monto: 400 },
      { metodo_pago: 'transferencia', cuenta_id: 'cuenta-banco', monto: 600 },
    ],
  });
  assert.equal(g.alcance, 'caja_dia');
  assert.equal(api.efectivoDelCajon(g), 400);
  const deGrande = gasto('mixto', grande, {
    efectivoDesde: grande,
    pagos_divididos: [
      { metodo_pago: 'efectivo', cuenta_id: grande, monto: 400 },
      { metodo_pago: 'transferencia', cuenta_id: 'cuenta-banco', monto: 600 },
    ],
  });
  assert.equal(api.efectivoDelCajon(deGrande), 0);
});
