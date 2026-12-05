import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

// "Recibido" en cocina: cada envío aparece tapado hasta que la cocina lo marca como visto.
const compiled = await build({
  stdin: { contents: `export * from './src/lib/recibidoCocina'; export { enviarACocina } from './src/lib/cobroComanda'; export { registrarLlegadasACocina, registrarVistoEnCocina, loadDemorasCocina } from './src/lib/sync/demoraCocina';`, resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false, define: { 'import.meta.env': '{}' },
});
const mod = new Module(path.resolve('tests/recibidoCocina.compiled.cjs'));
mod.filename = path.resolve('tests/recibidoCocina.compiled.cjs');
mod.paths = Module._nodeModulePaths(process.cwd());
mod._compile(compiled.outputFiles[0].text, mod.filename);
const api = mod.exports;

let storage;
beforeEach(() => {
  storage = new Map();
  globalThis.window = Object.assign(new EventTarget(), { localStorage: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
  } });
});

const item = (id, extra = {}) => ({ id, producto_id: id, producto: { id, nombre: id }, cantidad: 1, precio_unitario: 100, subtotal: 100, estado: 'pendiente', sin_enviar: true, ...extra });
const moza = { id: 'u1', nombre: 'Sofy', rol: 'moza' };
const cocina = { id: 'u2', nombre: 'Cocina', rol: 'cocina' };
const pedido = items => ({ id: 'ped-abc123xyz', estado: 'abierto', mesa: { numero: 10 }, descuento: 0, recargo: 0, items, historial: [] });

test('una comanda recién enviada queda tapada hasta que tocan Recibido', () => {
  const enviado = Date.parse('2026-12-05T18:00:00.000Z');
  const p = api.enviarACocina(pedido([item('lomo')]), moza, new Date(enviado).toISOString());
  assert.ok(api.envioSinRecibir(p, enviado + 5000, true));
  assert.equal(api.esAgregado(p), false);
  const visto = api.marcarRecibidoEnCocina(p, cocina, new Date(enviado + 40_000).toISOString());
  assert.equal(api.envioSinRecibir(visto, enviado + 41_000, true), undefined);
  const evento = visto.historial.at(-1);
  assert.equal(evento.tipo, 'recibido_cocina');
  assert.equal(evento.usuario_nombre, 'Cocina');
});

test('aunque el reloj de la tablet esté atrasado respecto del celular, el Recibido cuenta', () => {
  const enviado = Date.parse('2026-12-05T18:00:00.000Z');
  const p = api.enviarACocina(pedido([item('lomo')]), moza, new Date(enviado).toISOString());
  // La tablet marca la hora 20 s antes que el celular.
  const visto = api.marcarRecibidoEnCocina(p, cocina, new Date(enviado - 20_000).toISOString());
  assert.equal(api.envioSinRecibir(visto, enviado + 1000, true), undefined);
});

test('un agregado vuelve a tapar la comanda y dice que es un agregado', () => {
  const t = Date.parse('2026-12-05T18:00:00.000Z');
  let p = api.enviarACocina(pedido([item('lomo')]), moza, new Date(t).toISOString());
  p = api.marcarRecibidoEnCocina(p, cocina, new Date(t + 10_000).toISOString());
  p = { ...p, items: [...p.items, item('flan')] };
  p = api.enviarACocina(p, moza, new Date(t + 600_000).toISOString());
  assert.ok(api.envioSinRecibir(p, t + 601_000, true));
  assert.equal(api.esAgregado(p), true);
});

test('las comandas enviadas hace más de una hora no se tapan', () => {
  const t = Date.parse('2026-12-05T18:00:00.000Z');
  const p = api.enviarACocina(pedido([item('lomo')]), moza, new Date(t).toISOString());
  assert.equal(api.envioSinRecibir(p, t + 61 * 60_000, true), undefined);
});

test('la medición anota cuánto tardó la cocina en verla desde que apareció en pantalla', () => {
  const t = Date.now() - 60_000;
  const p = api.enviarACocina(pedido([item('lomo')]), moza, new Date(t).toISOString());
  // Llega a la tablet 3 s después del envío; la cocina toca Recibido 45 s después de que apareció.
  api.registrarLlegadasACocina([{ payload: p, updated_at: new Date(t + 2000).toISOString() }], 'en_vivo', t + 3000);
  api.registrarVistoEnCocina(p.id, api.ultimoEnvio(p).at, t + 48_000);
  const [d] = api.loadDemorasCocina();
  assert.equal(d.segundos, 3);
  assert.equal(d.visto, 45);
  assert.ok(d.recibido_at);
  // Un segundo toque no cambia lo anotado.
  api.registrarVistoEnCocina(p.id, api.ultimoEnvio(p).at, t + 90_000);
  assert.equal(api.loadDemorasCocina()[0].visto, 45);
});

test('apagado: ninguna comanda queda tapada', () => {
  const t = Date.now();
  const p = api.enviarACocina(pedido([item('lomo')]), moza, new Date(t).toISOString());
  assert.equal(api.pedirRecibidoEnCocina, false);
  assert.equal(api.envioSinRecibir(p, t + 1000), undefined);
});
