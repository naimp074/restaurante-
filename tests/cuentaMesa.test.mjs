import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

const compiled = await build({
  stdin: { contents: `export { htmlCuentaMesa } from './src/lib/cuentaMesa';`, resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const mod = new Module(path.resolve('tests/cuentaMesa.compiled.cjs'));
mod.filename = path.resolve('tests/cuentaMesa.compiled.cjs');
mod.paths = Module._nodeModulePaths(process.cwd());
mod._compile(compiled.outputFiles[0].text, mod.filename);
const { htmlCuentaMesa } = mod.exports;

const item = (id, nombre, subtotal, extra = {}) => ({ id, producto_id: `rest-${id}`, producto: { id: `rest-${id}`, nombre }, cantidad: 1, subtotal, estado: 'pendiente', opciones: [], observaciones: '', ...extra });
const pedido = {
  id: 'p1', numero: 1, estado: 'en_preparacion', canal: 'salon', mesa: { numero: 7 }, cantidad_personas: 2, empleado: { nombre: 'Ana' },
  subtotal: 37000, descuento: 0, recargo: 0, total: 37000,
  items: [item('050', 'Milanesa', 22000), item('001', 'Empanadas', 15000, { cantidad: 5 }), item('002', 'Chorizo', 5000, { estado: 'cancelado' })],
};

test('la cuenta con la mesa abierta lleva precios, total y entradas separadas', () => {
  const html = htmlCuentaMesa(pedido, 'La Parrilla', [], new Date('2026-11-17T21:00:00'));
  assert.match(html, /LA PARRILLA|La Parrilla/);
  assert.match(html, /NO VÁLIDO COMO FACTURA/);
  assert.match(html, /Mesa 7/);
  assert.match(html, /Total: \$37\.000/);
  assert.ok(html.indexOf('Empanadas') < html.indexOf('Milanesa'));
  assert.doesNotMatch(html, /Chorizo/);
});

test('muestra descuento y recargo cuando los hay', () => {
  const html = htmlCuentaMesa({ ...pedido, descuento: 2000, recargo: 0, total: 35000 }, 'X');
  assert.match(html, /Subtotal/);
  assert.match(html, /Descuento<\/span><span>-\$2\.000/);
  assert.match(html, /Total: \$35\.000/);
});

test('cuenta de una persona: su nombre, sus productos (también partes) y cuánto sería con cada medio', () => {
  const suyo = { ...pedido, items: [item('050', 'Milanesa', 22000), item('090', 'Pizza', 4000, { cantidad: 0.5 })], subtotal: 26000, total: 26000 };
  const html = htmlCuentaMesa(suyo, 'Aroma', [], new Date('2026-11-17T21:00:00'), {
    persona: 'Pablo',
    porMedio: [{ medio: 'Efectivo', total: 23400 }, { medio: 'Débito', total: 26000 }, { medio: 'Crédito', total: 28600 }],
  });
  assert.match(html, /Cuenta de Pablo/);
  assert.match(html, /½ Pizza/);
  assert.match(html, /1x Milanesa/);
  assert.match(html, /Según cómo pague/);
  assert.match(html, /Efectivo<\/span><strong>\$23\.400/);
  assert.match(html, /Crédito<\/span><strong>\$28\.600/);
  assert.doesNotMatch(html, /Personas<\/span>/);
});

test('si con todos los medios da lo mismo, va un solo total', () => {
  const html = htmlCuentaMesa(pedido, 'Aroma', [], new Date(), { persona: 'Ana', porMedio: [{ medio: 'Efectivo', total: 37000 }, { medio: 'Débito', total: 37000 }] });
  assert.match(html, /Total: \$37\.000/);
  assert.doesNotMatch(html, /Según cómo pague/);
});
