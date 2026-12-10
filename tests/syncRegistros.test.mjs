import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';

/*
  Sincronización por registro con un Supabase simulado en memoria y dos "dispositivos"
  (cada uno con su propio localStorage). No toca ningún dato real.
*/

const compilar = async (contenido, nombre) => {
  const compiled = await build({
    stdin: { contents: contenido, resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'cjs', write: false,
    define: { 'import.meta.env': '{}' },
    plugins: [{
      name: 'supabase-falso',
      setup(b) {
        b.onResolve({ filter: /\/supabase$/ }, () => ({ path: 'supabase-falso', namespace: 'falso' }));
        b.onLoad({ filter: /.*/, namespace: 'falso' }, () => ({
          contents: 'export const supabase = globalThis.__supabaseFalso; export const isSupabaseConfigured = true;',
          loader: 'js',
        }));
      },
    }],
  });
  const mod = new Module(path.resolve(`tests/${nombre}.compiled.cjs`));
  mod.filename = path.resolve(`tests/${nombre}.compiled.cjs`);
  mod.paths = Module._nodeModulePaths(process.cwd());
  mod._compile(compiled.outputFiles[0].text, mod.filename);
  return mod.exports;
};

// ---------- Supabase en memoria ----------
const servidor = { filas: new Map(), documentos: [], reloj: 0, rol: 'admin', userId: 'u-admin', permiso: null };

const consulta = filasFn => {
  const filtros = [];
  let desde = 0;
  let hasta = Infinity;
  const q = {
    select: () => q,
    order: () => q,
    eq: (campo, valor) => { filtros.push(f => f[campo] === valor); return q; },
    gt: (campo, valor) => { filtros.push(f => f[campo] > valor); return q; },
    in: (campo, valores) => { filtros.push(f => valores.includes(f[campo])); return q; },
    range: (a, b) => { desde = a; hasta = b; return q; },
    then: (ok, mal) => Promise.resolve({
      data: filasFn().filter(f => filtros.every(fn => fn(f)))
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at)).slice(desde, hasta + 1).map(f => structuredClone(f)),
      error: null,
    }).then(ok, mal),
  };
  return q;
};

globalThis.__supabaseFalso = {
  rpc: async () => ({ data: 'local-1', error: null }),
  auth: { getSession: async () => ({ data: { session: { user: { id: servidor.userId } } } }) },
  from: tabla => ({
    select: () => (tabla === 'sync_documentos' ? consulta(() => servidor.documentos) : consulta(() => [...servidor.filas.values()])),
    upsert: async filas => {
      if (servidor.permiso && filas.some(f => !servidor.permiso(f))) {
        return { error: { code: '42501', message: 'new row violates row-level security policy' } };
      }
      filas.forEach(f => {
        servidor.reloj += 1;
        // Una hora real (ISO): el cliente vuelve un rato para atrás al pedir los cambios.
        const updated_at = new Date(Date.UTC(2026, 9, 13) + servidor.reloj * 1000).toISOString();
        servidor.filas.set(`${f.clave}|${f.registro_id}`, { ...structuredClone(f), updated_at });
      });
      return { error: null };
    },
  }),
};

const api = await compilar(`
  export * from './src/lib/sync/registros';
  export * from './src/lib/sync/permisos';
  export * from './src/lib/sync/cliente';
  export * from './src/lib/sync/estado';
  export * from './src/lib/storeSync';
  export * from './src/lib/ids';
  export { registrarLlegadasACocina, loadDemorasCocina } from './src/lib/sync/demoraCocina';
`, 'syncRegistros');

// ---------- Dispositivos ----------
const crearDispositivo = () => {
  const storage = new Map();
  // Como el navegador: si se pasa del límite (en caracteres), no guarda y avisa QuotaExceededError.
  const dispositivo = { storage, limite: Infinity };
  const usado = () => [...storage].reduce((suma, [k, v]) => suma + k.length + v.length, 0);
  const win = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => {
        const texto = String(v);
        if (usado() - (storage.has(k) ? k.length + storage.get(k).length : 0) + k.length + texto.length > dispositivo.limite) {
          const error = new Error('The quota has been exceeded.');
          error.name = 'QuotaExceededError';
          throw error;
        }
        storage.set(k, texto);
      },
      removeItem: k => storage.delete(k),
      key: i => [...storage.keys()][i] ?? null,
      get length() { return storage.size; },
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  dispositivo.win = win;
  return dispositivo;
};

let dispositivos;
/** Ejecuta una operación "en" un dispositivo: cada uno tiene su propio navegador. */
const en = async (nombre, fn) => {
  globalThis.window = dispositivos[nombre].win;
  api.resetLocalIdSync();
  return fn();
};
const leer = (nombre, clave) => {
  // Lo pesado se guarda comprimido: se lee como lo lee el sistema.
  globalThis.window = dispositivos[nombre].win;
  return JSON.parse(api.leerTexto(clave) ?? 'null');
};
const pedidos = 'restaurant-demo-pedidos';

beforeEach(() => {
  servidor.filas.clear();
  servidor.documentos = [];
  servidor.reloj = 0;
  servidor.permiso = null;
  dispositivos = { tablet: crearDispositivo(), caja: crearDispositivo() };
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true });
  api.configurarSesionSync({ rol: 'admin', userId: 'u-admin' });
  api.onStoreWrite(clave => api.encolarClave(clave));
  api.olvidarArchivados();
});

// ---------- Lógica pura ----------
test('una lista con ids se parte en un registro por elemento y se rearma igual', () => {
  const lista = [{ id: 'a', n: 1 }, { id: 'b', n: 2 }];
  const registros = api.aplanar(lista);
  assert.deepEqual([...registros.keys()], ['#a', '#b']);
  assert.deepEqual(api.rearmar(registros, lista), lista);
});

test('la cuenta corriente (objeto con listas) conserva sus listas aunque estén vacías', () => {
  const cuenta = { clientes: [{ id: 'c1', nombre: 'Juan' }], movimientos: [] };
  const registros = api.aplanar(cuenta);
  assert.deepEqual([...registros.keys()].sort(), ['.clientes', '.clientes#c1', '.movimientos']);
  assert.deepEqual(api.rearmar(registros, null), cuenta);
});

test('lo que no tiene ids viaja como documento entero', () => {
  const valor = [{ sinId: true }];
  assert.deepEqual([...api.aplanar(valor).keys()], ['=']);
  assert.deepEqual(api.rearmar(api.aplanar(valor), null), valor);
});

test('la huella no cambia si Postgres reordena las claves del JSON', () => {
  assert.equal(api.huella({ a: 1, b: { c: 2, d: 3 } }), api.huella({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(api.huella({ a: 1 }), api.huella({ a: 2 }));
});

test('solo se suben los registros que cambiaron y las bajas', () => {
  const base = api.baseDe([{ id: 'a', n: 1 }, { id: 'b', n: 1 }, { id: 'c', n: 1 }]);
  const cambios = api.cambiosDesde([{ id: 'a', n: 1 }, { id: 'b', n: 2 }, { id: 'd', n: 1 }], base);
  assert.deepEqual(cambios.map(c => `${c.registroId}:${c.eliminado}`).sort(), ['#b:false', '#c:true', '#d:false']);
});

test('un cambio remoto no pisa un registro modificado acá que todavía no se subió', () => {
  const base = api.baseDe([{ id: 'a', n: 1 }, { id: 'b', n: 1 }]);
  const local = [{ id: 'a', n: 99 }, { id: 'b', n: 1 }];
  const r = api.fusionarRemotos(local, base, [
    { registro_id: '#a', payload: { id: 'a', n: 2 }, eliminado: false },
    { registro_id: '#b', payload: { id: 'b', n: 2 }, eliminado: false },
  ]);
  assert.deepEqual(r.valor, [{ id: 'a', n: 99 }, { id: 'b', n: 2 }]);
});

test('los registros nuevos respetan el sentido de la lista (más reciente primero)', () => {
  const local = [{ id: 'b', created_at: '2026-10-02' }, { id: 'a', created_at: '2026-10-01' }];
  const r = api.fusionarRemotos(local, api.baseDe(local), [
    { registro_id: '#c', payload: { id: 'c', created_at: '2026-10-03' }, eliminado: false },
  ]);
  assert.deepEqual(r.valor.map(x => x.id), ['c', 'b', 'a']);
});

test('los permisos por rol coinciden con lo que hace cada pantalla', () => {
  assert.equal(api.puedeEscribirRegistro('moza', 'u1', pedidos, '#p1'), true);
  assert.equal(api.puedeEscribirRegistro('moza', 'u1', 'restaurant-pagos', '#x'), false);
  assert.equal(api.puedeEscribirRegistro('cajero', 'u1', 'restaurant-pagos', '#x'), true);
  assert.equal(api.puedeEscribirRegistro('cajero', 'u1', 'restaurant-gastos', '#gasto-1'), true);
  assert.equal(api.puedeEscribirRegistro('moza', 'u1', 'restaurant-gastos', '#gasto-1'), false);
  assert.equal(api.puedeEscribirRegistro('cajero', 'u1', 'restaurant-productos', '#x'), false);
  assert.equal(api.puedeEscribirRegistro('cocina', 'u1', 'restaurant-usuarios', '#u1'), true);
  assert.equal(api.puedeEscribirRegistro('cocina', 'u1', 'restaurant-usuarios', '#u2'), false);
  assert.equal(api.puedeEscribirRegistro('encargado', 'u1', 'restaurant-config-local', '.nombre'), true);
});

test('los ids son únicos aunque no exista crypto.randomUUID (http en la red del local)', () => {
  const original = globalThis.crypto.randomUUID;
  try {
    globalThis.crypto.randomUUID = undefined;
    const ids = new Set(Array.from({ length: 2000 }, () => api.nuevoId('pago')));
    assert.equal(ids.size, 2000);
    assert.match([...ids][0], /^pago-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  } finally {
    globalThis.crypto.randomUUID = original;
  }
});

// ---------- Dos dispositivos ----------
const guardarPedidos = lista => api.writeStore(pedidos, lista, 'restaurant-pedidos-updated');

test('dos dispositivos que cargan pedidos distintos al mismo tiempo no se pisan', async () => {
  await en('tablet', async () => { guardarPedidos([{ id: 'p-mesa1', total: 100 }]); });
  await en('caja', async () => { guardarPedidos([{ id: 'p-mesa2', total: 200 }]); });

  await en('tablet', () => api.vaciarColaSync());
  await en('caja', () => api.vaciarColaSync());
  await en('tablet', () => api.hidratarDesdeRemoto());
  await en('caja', () => api.hidratarDesdeRemoto());

  const ids = nombre => leer(nombre, pedidos).map(p => p.id).sort();
  assert.deepEqual(ids('tablet'), ['p-mesa1', 'p-mesa2']);
  assert.deepEqual(ids('caja'), ['p-mesa1', 'p-mesa2']);
  assert.equal(servidor.filas.size, 2);
});

test('editar un pedido sube solo ese registro y la baja llega al otro dispositivo', async () => {
  await en('tablet', async () => { guardarPedidos([{ id: 'p1', total: 1 }, { id: 'p2', total: 2 }]); });
  await en('tablet', () => api.vaciarColaSync());
  await en('caja', () => api.hidratarDesdeRemoto());
  const relojAntes = servidor.reloj;

  await en('caja', async () => { guardarPedidos([{ id: 'p1', total: 10 }]); });
  await en('caja', () => api.vaciarColaSync());
  assert.equal(servidor.reloj - relojAntes, 2, 'un cambio y una baja, nada más');

  await en('tablet', () => api.hidratarDesdeRemoto());
  assert.deepEqual(leer('tablet', pedidos), [{ id: 'p1', total: 10 }]);
});

test('el primer dispositivo actualizado migra los documentos del sistema anterior', async () => {
  servidor.documentos = [{ local_id: 'local-1', clave: pedidos, payload: [{ id: 'viejo', total: 5 }] }];
  await en('caja', () => api.hidratarDesdeRemoto());
  assert.deepEqual(leer('caja', pedidos), [{ id: 'viejo', total: 5 }]);
  assert.ok(servidor.filas.has(`${pedidos}|#viejo`));
});

test('si el servidor rechaza un cambio por permisos, el dato local vuelve a lo del servidor', async () => {
  await en('caja', async () => { api.writeStore('restaurant-pagos', [{ id: 'pg1', monto: 10 }], 'restaurant-pagos-updated'); });
  await en('caja', () => api.vaciarColaSync());

  servidor.permiso = fila => fila.clave !== 'restaurant-pagos';
  await en('caja', async () => { api.writeStore('restaurant-pagos', [{ id: 'pg1', monto: 999 }], 'restaurant-pagos-updated'); });
  await en('caja', () => api.vaciarColaSync());

  assert.deepEqual(leer('caja', 'restaurant-pagos'), [{ id: 'pg1', monto: 10 }]);
  assert.match(api.loadEstadoSync().error, /permiso/);
  assert.deepEqual(api.loadColaSync(), []);
});

// ---------- Choques: dos equipos cambian lo mismo antes de enterarse ----------
const cajas = 'restaurant-cajas-diarias';
const guardarCajas = lista => api.writeStore(cajas, lista, 'restaurant-cajas-updated');
const cajaBase = { id: 'c1', fecha: '2026-11-14', estado: 'abierta', monto_inicial: 0, efectivo: 1000, tarjeta: 0, transferencia: 0, total_ventas: 1000, monto_esperado_efectivo: 1000 };

const ambosCon = async (clave, guardar, valor) => {
  await en('caja', async () => { guardar(valor); });
  await en('caja', () => api.vaciarColaSync());
  await en('tablet', () => api.hidratarDesdeRemoto());
  assert.deepEqual(leer('tablet', clave), valor);
};

test('caja: un cobro en la PC y un gasto en el celular con copia vieja se suman los dos', async () => {
  await ambosCon(cajas, guardarCajas, [cajaBase]);
  // La PC cobra $500 en efectivo y lo sube.
  await en('caja', async () => { guardarCajas([{ ...cajaBase, efectivo: 1500, total_ventas: 1500, monto_esperado_efectivo: 1500 }]); });
  await en('caja', () => api.vaciarColaSync());
  // El celular todavía no se enteró y carga un gasto de $300 sobre su copia vieja.
  await en('tablet', async () => { guardarCajas([{ ...cajaBase, monto_esperado_efectivo: 700 }]); });
  await en('tablet', () => api.vaciarColaSync());

  const enServidor = servidor.filas.get(`${cajas}|#c1`).payload;
  assert.equal(enServidor.monto_esperado_efectivo, 1200, 'antes quedaba en 700: se perdía el cobro');
  assert.equal(enServidor.efectivo, 1500);
  assert.equal(leer('tablet', cajas)[0].monto_esperado_efectivo, 1200);
  await en('caja', () => api.hidratarDesdeRemoto());
  assert.equal(leer('caja', cajas)[0].monto_esperado_efectivo, 1200);
});

test('comandas: una tablet con copia vieja no reabre una mesa que la caja ya cobró', async () => {
  const abierta = { id: 'p1', estado: 'entregado', mesa: { numero: 5 }, items: [{ id: 'i1', subtotal: 100, estado: 'entregado' }], subtotal: 100, descuento: 0, recargo: 0, total: 100 };
  await ambosCon(pedidos, guardarPedidos, [abierta]);
  await en('caja', async () => { guardarPedidos([{ ...abierta, estado: 'cobrado' }]); });
  await en('caja', () => api.vaciarColaSync());
  await en('tablet', async () => { guardarPedidos([{ ...abierta, items: [...abierta.items, { id: 'i2', subtotal: 50, estado: 'pendiente' }] }]); });
  await en('tablet', () => api.vaciarColaSync());

  assert.equal(servidor.filas.get(`${pedidos}|#p1`).payload.estado, 'cobrado');
  assert.equal(leer('tablet', pedidos)[0].estado, 'cobrado', 'la tablet toma la comanda cobrada');
  assert.match(api.loadEstadoSync().error, /Mesa 5 ya estaba cerrada/);
});

test('comandas: si las dos siguen abiertas se juntan los productos de las dos', async () => {
  const abierta = { id: 'p1', estado: 'abierto', mesa: { numero: 3 }, items: [], subtotal: 0, descuento: 0, recargo: 0, total: 0 };
  await ambosCon(pedidos, guardarPedidos, [abierta]);
  await en('caja', async () => { guardarPedidos([{ ...abierta, items: [{ id: 'a', subtotal: 100, estado: 'pendiente' }] }]); });
  await en('caja', () => api.vaciarColaSync());
  await en('tablet', async () => { guardarPedidos([{ ...abierta, items: [{ id: 'b', subtotal: 40, estado: 'pendiente' }] }]); });
  await en('tablet', () => api.vaciarColaSync());

  const final = servidor.filas.get(`${pedidos}|#p1`).payload;
  assert.deepEqual(final.items.map(i => i.id).sort(), ['a', 'b']);
  assert.equal(final.total, 140);
});

test('sin choque se sube igual que siempre (no se pierde nada)', async () => {
  await ambosCon(cajas, guardarCajas, [cajaBase]);
  await en('tablet', async () => { guardarCajas([{ ...cajaBase, monto_esperado_efectivo: 900 }]); });
  await en('tablet', () => api.vaciarColaSync());
  assert.equal(servidor.filas.get(`${cajas}|#c1`).payload.monto_esperado_efectivo, 900);
  assert.equal(api.loadEstadoSync().error, '');
});

test('un cambio que el servidor selló con una hora anterior a lo último bajado igual llega', async () => {
  await en('tablet', () => {
    api.writeStore(pedidos, [{ id: 'p1', estado: 'abierto' }], 'restaurant-pedidos-updated');
    return api.vaciarColaSync();
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  // Otro equipo subió p2 en una transacción que empezó antes pero se confirmó después:
  // su hora es anterior a la de p1, que la caja ya bajó.
  const anterior = new Date(Date.parse(servidor.filas.get(`${pedidos}|#p1`).updated_at) - 5000).toISOString();
  servidor.filas.set(`${pedidos}|#p2`, {
    local_id: 'local-1', clave: pedidos, registro_id: '#p2', payload: { id: 'p2', estado: 'en_preparacion' }, eliminado: false, updated_at: anterior,
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  assert.deepEqual(leer('caja', pedidos).map(p => p.id).sort(), ['p1', 'p2']);
});

test('volver a bajar lo que ya se tenía no pisa un cambio local que todavía no se subió', async () => {
  await en('tablet', () => {
    api.writeStore(pedidos, [{ id: 'p1', estado: 'abierto', n: 1 }], 'restaurant-pedidos-updated');
    return api.vaciarColaSync();
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  globalThis.navigator.onLine = false;
  await en('caja', () => api.writeStore(pedidos, [{ id: 'p1', estado: 'abierto', n: 2 }], 'restaurant-pedidos-updated'));
  globalThis.navigator.onLine = true;
  // Relee el margen (incluye p1 como estaba en el servidor) antes de poder subir.
  await en('caja', () => api.hidratarDesdeRemoto());
  assert.equal(leer('caja', pedidos)[0].n, 2);
  assert.equal(servidor.filas.get(`${pedidos}|#p1`).payload.n, 2, 'después de releer, sube lo suyo');
});

test('el margen para releer cambios', () => {
  assert.equal(api.desdeConMargen(''), '');
  assert.equal(api.desdeConMargen('cualquier cosa'), '', 'si no se entiende la fecha, relee todo');
  assert.equal(api.desdeConMargen('2026-11-18T22:00:30.000Z'), '2026-11-18T22:00:00.000Z');
});

test('"volver a bajar todo" deja igual al servidor un equipo que quedó distinto, sin perder lo suyo', async () => {
  await en('tablet', () => {
    api.writeStore(pedidos, [{ id: 'p1', n: 1 }], 'restaurant-pedidos-updated');
    return api.vaciarColaSync();
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  // La caja se perdió un cambio: en el servidor p1 ya está en 2 y existe p2, pero la caja cree estar al día.
  servidor.filas.get(`${pedidos}|#p1`).payload = { id: 'p1', n: 2 };
  servidor.filas.set(`${pedidos}|#p2`, { local_id: 'local-1', clave: pedidos, registro_id: '#p2', payload: { id: 'p2', n: 1 }, eliminado: false, updated_at: '2020-01-01T00:00:00.000Z' });
  await en('caja', () => api.hidratarDesdeRemoto());
  assert.equal(leer('caja', pedidos).length, 1, 'sin el arreglo se quedaba así');
  await en('caja', () => api.resincronizarTodo());
  assert.deepEqual(leer('caja', pedidos).map(p => [p.id, p.n]).sort(), [['p1', 2], ['p2', 1]]);
});

test('"volver a bajar todo" primero sube lo pendiente de este equipo', async () => {
  await en('caja', () => api.writeStore(pedidos, [{ id: 'p9', n: 1 }], 'restaurant-pedidos-updated'));
  await en('caja', () => api.resincronizarTodo());
  assert.equal(servidor.filas.get(`${pedidos}|#p9`).payload.n, 1);
  assert.deepEqual(leer('caja', pedidos).map(p => p.id), ['p9']);
});

test('la verificación arregla sola a un equipo que se perdió cambios, aunque ya se le haya pasado la hora', async () => {
  await en('tablet', () => {
    api.writeStore(pedidos, [{ id: 'p78', mesa: 78, estado: 'abierto' }, { id: 'p79', mesa: 79, estado: 'abierto' }], 'restaurant-pedidos-updated');
    return api.vaciarColaSync();
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  // Ayer la PC cobró las dos mesas y abrió una nueva, pero el celular (la caja acá) no se enteró:
  // esos cambios quedaron con horas viejas que la revisión normal ya no mira.
  const viejo = '2020-01-01T00:00:00.000Z';
  servidor.filas.get(`${pedidos}|#p78`).payload = { id: 'p78', mesa: 78, estado: 'cobrado' };
  servidor.filas.get(`${pedidos}|#p78`).updated_at = viejo;
  servidor.filas.get(`${pedidos}|#p79`).payload = { id: 'p79', mesa: 79, estado: 'cobrado' };
  servidor.filas.get(`${pedidos}|#p79`).updated_at = viejo;
  servidor.filas.set(`${pedidos}|#nueva`, { local_id: 'local-1', clave: pedidos, registro_id: '#nueva', payload: { id: 'nueva', mesa: 79, estado: 'abierto' }, eliminado: false, updated_at: viejo });
  await en('caja', () => api.hidratarDesdeRemoto());
  assert.equal(leer('caja', pedidos).find(p => p.id === 'p78').estado, 'abierto', 'así quedaba el celular');

  const arreglados = await en('caja', () => api.verificarConServidor());
  assert.equal(arreglados, 1);
  const caja = Object.fromEntries(leer('caja', pedidos).map(p => [p.id, p.estado]));
  assert.deepEqual(caja, { p78: 'cobrado', p79: 'cobrado', nueva: 'abierto' });
  // Ya está igual: la próxima verificación no tiene nada que bajar.
  assert.equal(await en('caja', () => api.verificarConServidor()), 0);
});

test('la verificación no pisa lo que el equipo todavía no subió', async () => {
  await en('tablet', () => {
    api.writeStore(pedidos, [{ id: 'p1', n: 1 }], 'restaurant-pedidos-updated');
    return api.vaciarColaSync();
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  globalThis.navigator.onLine = false;
  await en('caja', () => api.writeStore(pedidos, [{ id: 'p1', n: 5 }], 'restaurant-pedidos-updated'));
  globalThis.navigator.onLine = true;
  await en('caja', () => api.verificarConServidor());
  assert.equal(leer('caja', pedidos)[0].n, 5);
  assert.equal(servidor.filas.get(`${pedidos}|#p1`).payload.n, 5, 'y lo sube');
});

// ---------- Lo que pasó el 18/11: un equipo con una copia vieja pisó el servidor ----------
test('un equipo con copia vieja no revive en el servidor un cobro que se borró', async () => {
  await en('tablet', () => {
    api.writeStore('restaurant-pagos', [{ id: 'viejo', total: 103100 }, { id: 'bueno', total: 1 }], 'restaurant-pagos-updated');
    return api.vaciarColaSync();
  });
  // Empezaron de cero: el cobro de prueba se borró en el servidor.
  await en('tablet', () => {
    api.writeStore('restaurant-pagos', [{ id: 'bueno', total: 1 }], 'restaurant-pagos-updated');
    return api.vaciarColaSync();
  });
  assert.equal(servidor.filas.get('restaurant-pagos|#viejo').eliminado, true);
  // El equipo de ori todavía tiene el cobro viejo y perdió su base (se quedó sin lugar).
  await en('caja', () => {
    dispositivos.caja.storage.set('restaurant-pagos', JSON.stringify([{ id: 'viejo', total: 103100 }, { id: 'bueno', total: 1 }]));
    api.encolarClave('restaurant-pagos');
    return api.vaciarColaSync();
  });
  assert.equal(servidor.filas.get('restaurant-pagos|#viejo').eliminado, true, 'sigue borrado en el servidor');
  assert.deepEqual(leer('caja', 'restaurant-pagos').map(p => p.id), ['bueno'], 'y el equipo viejo queda igual al servidor');
});

test('un equipo con copia incompleta no borra de golpe lo del servidor (freno)', async () => {
  const productos = Array.from({ length: 50 }, (_, i) => ({ id: `carta-${i}`, nombre: `Plato ${i}` }));
  await en('tablet', () => {
    api.writeStore('restaurant-productos', productos, 'restaurant-productos-updated');
    return api.vaciarColaSync();
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  // A la caja se le "perdieron" los productos (copia rota), pero su base sigue diciendo que los tenía.
  await en('caja', () => {
    api.writeStore('restaurant-productos', productos.slice(0, 3), 'restaurant-productos-updated');
    return api.vaciarColaSync();
  });
  const vivos = [...servidor.filas.values()].filter(f => f.clave === 'restaurant-productos' && !f.eliminado);
  assert.equal(vivos.length, 50, 'el servidor no perdió nada');
  assert.equal(leer('caja', 'restaurant-productos').length, 50, 'la caja volvió a tomar lo del servidor');
});

test('empezar de cero sí puede borrar todo (se pidió a propósito)', async () => {
  const pagos = Array.from({ length: 20 }, (_, i) => ({ id: `pago-${i}` }));
  await en('tablet', () => {
    api.writeStore('restaurant-pagos', pagos, 'restaurant-pagos-updated');
    return api.vaciarColaSync();
  });
  await en('tablet', () => {
    api.autorizarBorradoMasivo(['restaurant-pagos']);
    api.writeStore('restaurant-pagos', [], 'restaurant-pagos-updated');
    return api.vaciarColaSync();
  });
  const vivos = [...servidor.filas.values()].filter(f => f.clave === 'restaurant-pagos' && !f.eliminado);
  assert.equal(vivos.length, 0);
});

test('"volver a bajar todo" en un equipo con copia vieja no sube nada viejo', async () => {
  await en('tablet', () => {
    api.writeStore(pedidos, [{ id: 'actual', estado: 'abierto' }], 'restaurant-pedidos-updated');
    api.writeStore('restaurant-productos', [{ id: 'carta-1', nombre: 'Nuevo' }], 'restaurant-productos-updated');
    return api.vaciarColaSync();
  });
  await en('caja', () => {
    dispositivos.caja.storage.set(pedidos, JSON.stringify([{ id: 'prueba-2-nov', estado: 'abierto' }]));
    dispositivos.caja.storage.set('restaurant-productos', JSON.stringify([{ id: 'rest-x1', nombre: 'Viejo' }]));
    return api.resincronizarTodo();
  });
  assert.equal(servidor.filas.has(`${pedidos}|#prueba-2-nov`), false, 'no subió la comanda vieja');
  assert.equal(servidor.filas.has('restaurant-productos|#rest-x1'), false, 'no subió el producto viejo');
  assert.equal(servidor.filas.get('restaurant-productos|#carta-1').eliminado, false, 'no borró el actual');
  assert.deepEqual(leer('caja', pedidos).map(p => p.id), ['actual']);
  assert.deepEqual(leer('caja', 'restaurant-productos').map(p => p.id), ['carta-1']);
});

// ---------- Envío a cocina: prioridad y medición de la demora ----------
test('la comanda se sube antes que mesas, stock o caja', async () => {
  const orden = [];
  const upsertOriginal = globalThis.__supabaseFalso.from;
  globalThis.__supabaseFalso.from = tabla => {
    const t = upsertOriginal(tabla);
    return { ...t, upsert: async (filas, opciones) => { orden.push(filas[0].clave); return t.upsert(filas, opciones); } };
  };
  try {
    await en('tablet', async () => {
      api.writeStore('restaurant-mesas', [{ id: 'm1', estado: 'ocupada' }], 'restaurant-mesas-updated');
      api.writeStore('restaurant-cajas-diarias', [{ id: 'c1', estado: 'abierta' }], 'restaurant-cajas-updated');
      guardarPedidos([{ id: 'p1', estado: 'en_preparacion' }]);
      await api.vaciarColaSync();
    });
  } finally {
    globalThis.__supabaseFalso.from = upsertOriginal;
  }
  assert.equal(orden[0], pedidos);
  assert.deepEqual([...orden].sort(), [pedidos, 'restaurant-cajas-diarias', 'restaurant-mesas'].sort());
});

test('se anota cuánto tardó en llegar el envío a cocina, y el eco del propio envío no cuenta', async () => {
  const enviado = new Date(Date.now() - 4000).toISOString();
  const comanda = { id: 'p-cocina', estado: 'en_preparacion', mesa: { numero: 7 }, historial: [{ id: 'e1', at: enviado, tipo: 'enviado_cocina', detalle: '1x Flan', usuario_nombre: 'Ana' }] };
  // La pantalla de cocina ya estaba al día (no es la primera vez que abre el sistema).
  await en('tablet', async () => { guardarPedidos([{ id: 'p-otra', estado: 'cobrado' }]); await api.vaciarColaSync(); });
  await en('caja', () => api.hidratarDesdeRemoto());
  await en('tablet', async () => { guardarPedidos([comanda, { id: 'p-otra', estado: 'cobrado' }]); await api.vaciarColaSync(); });
  // Llega a cocina (la caja hace de pantalla de cocina en esta prueba).
  await en('caja', () => api.hidratarDesdeRemoto());
  const demoras = JSON.parse(dispositivos.caja.storage.get('restaurant-demora-cocina') || '[]');
  assert.equal(demoras.length, 1);
  assert.equal(demoras[0].mesa, '7');
  assert.equal(demoras[0].detalle, '1x Flan');
  assert.equal(demoras[0].moza, 'Ana');
  assert.equal(demoras[0].via, 'revision');
  assert.ok(demoras[0].servidor_at, 'guarda la hora del servidor');
  assert.ok(demoras[0].segundos >= 4 && demoras[0].segundos < 60, `tardó ${demoras[0].segundos} s`);
  // El equipo que lo mandó lo recibe de vuelta (eco): no se anota.
  await en('tablet', () => api.aplicarRegistrosRemotos(pedidos, [{ registro_id: '#p-cocina', payload: comanda, eliminado: false, updated_at: new Date().toISOString() }]));
  assert.equal(dispositivos.tablet.storage.get('restaurant-demora-cocina'), undefined);
  // Volver a recibirlo tampoco suma otra vez.
  await en('caja', () => api.verificarConServidor());
  assert.equal(JSON.parse(dispositivos.caja.storage.get('restaurant-demora-cocina')).length, 1);
});

test('los envíos viejos que bajan al abrir el sistema no cuentan como demora', async () => {
  const viejo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  await en('tablet', async () => { guardarPedidos([{ id: 'p-otra', estado: 'cobrado' }]); await api.vaciarColaSync(); });
  await en('caja', () => api.hidratarDesdeRemoto());
  await en('tablet', async () => {
    guardarPedidos([{ id: 'p-otra', estado: 'cobrado' }, { id: 'p-viejo', estado: 'en_preparacion', historial: [{ id: 'e', at: viejo, tipo: 'enviado_cocina', detalle: '', usuario_nombre: 'Ana' }] }]);
    await api.vaciarColaSync();
  });
  await en('caja', () => api.hidratarDesdeRemoto());
  assert.equal(dispositivos.caja.storage.get('restaurant-demora-cocina'), undefined);
});

test('cada envío se divide en lo que tardó el equipo de la moza y lo que tardó en llegar', async () => {
  await en('caja', async () => {
    const enviado = Date.parse('2026-12-05T18:00:00.000Z');
    const comanda = { id: 'p9', mesa: { numero: 9 }, historial: [{ id: 'e', at: new Date(enviado).toISOString(), tipo: 'enviado_cocina', detalle: '2x Milanesa', usuario_nombre: 'Lu' }] };
    // El celular la subió 150 s después (se bloqueó) y llegó a cocina 2 s más tarde, en vivo.
    api.registrarLlegadasACocina([{ payload: comanda, updated_at: new Date(enviado + 150_000).toISOString() }], 'en_vivo', enviado + 152_000);
    const [d] = api.loadDemorasCocina();
    assert.equal(d.segundos, 152);
    assert.equal(d.subida, 150);
    assert.equal(d.bajada, 2);
    assert.equal(d.via, 'en_vivo');
  });
});

// ---------- "Enviar a cocina" confirma si llegó ----------
test('confirmarSubida: la comanda sube ya y avisa que llegó', async () => {
  await en('tablet', async () => {
    guardarPedidos([{ id: 'p-conf', estado: 'en_preparacion' }]);
    assert.equal(api.claveSubida(pedidos), false);
    assert.equal(await api.confirmarSubida(pedidos), 'ok');
    assert.equal(api.claveSubida(pedidos), true);
  });
  const enServidor = servidor.filas.get(`${pedidos}|#p-conf`);
  assert.ok(enServidor, 'quedó en el servidor');
});

test('confirmarSubida: sin señal avisa que no llegó y queda para mandarse sola', async () => {
  await en('tablet', async () => {
    guardarPedidos([{ id: 'p-sin', estado: 'en_preparacion' }]);
    globalThis.navigator.onLine = false;
    try {
      assert.equal(await api.confirmarSubida(pedidos), 'sin_conexion');
      assert.equal(api.claveSubida(pedidos), false);
    } finally {
      globalThis.navigator.onLine = true;
    }
    assert.equal(await api.confirmarSubida(pedidos), 'ok');
  });
});

test('confirmarSubida: si el servidor falla avisa error', async () => {
  const fromOriginal = globalThis.__supabaseFalso.from;
  globalThis.__supabaseFalso.from = tabla => {
    const t = fromOriginal(tabla);
    return { ...t, upsert: async () => ({ error: { code: '500', message: 'caído' } }) };
  };
  try {
    await en('tablet', async () => {
      guardarPedidos([{ id: 'p-err', estado: 'en_preparacion' }]);
      assert.equal(await api.confirmarSubida(pedidos), 'error');
    });
  } finally {
    globalThis.__supabaseFalso.from = fromOriginal;
  }
});


// ---------- Cada equipo guarda solo el historial que usa ----------
const haceDias = dias => new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
const historial = () => [
  { id: 'vieja-cobrada', estado: 'cobrado', updated_at: haceDias(10), created_at: haceDias(10), total: 1 },
  { id: 'hoy-cobrada', estado: 'cobrado', updated_at: haceDias(0.1), created_at: haceDias(0.2), total: 2 },
  { id: 'vieja-abierta', estado: 'entregado', updated_at: haceDias(10), created_at: haceDias(10), total: 3 },
  { id: 'vieja-cuenta-corriente', estado: 'cuenta_corriente', updated_at: haceDias(10), created_at: haceDias(10), total: 4 },
  { id: 'vieja-cancelada', estado: 'cancelado', updated_at: haceDias(5), created_at: haceDias(5), total: 5 },
];
const pagosHistorial = () => [
  { id: 'pago-viejo', created_at: haceDias(10), total_cobrado: 1 },
  { id: 'pago-hoy', created_at: haceDias(0.1), total_cobrado: 2 },
];
const subirHistorial = async () => {
  await en('tablet', async () => {
    guardarPedidos(historial());
    api.writeStore('restaurant-pagos', pagosHistorial(), 'restaurant-pagos-updated');
  });
  await en('tablet', () => api.vaciarColaSync());
};
/** Texto al azar: no se comprime (como el contenido real de muchas comandas). */
const azar = largo => Array.from({ length: largo }, () => String.fromCharCode(33 + Math.floor(Math.random() * 90))).join('');
const borradosEnServidor = () => [...servidor.filas.values()].filter(f => f.eliminado).map(f => f.registro_id);
const comoRol = async (rol, nombre, fn) => {
  api.configurarSesionSync({ rol, userId: `u-${rol}` });
  try { return await en(nombre, fn); } finally { api.configurarSesionSync({ rol: 'admin', userId: 'u-admin' }); }
};

test('el celular de la moza guarda solo 3 días de comandas cerradas y pagos; nada se borra del servidor', async () => {
  await subirHistorial();
  const reloj = servidor.reloj;
  await comoRol('moza', 'caja', () => api.hidratarDesdeRemoto());
  assert.deepEqual(leer('caja', pedidos).map(p => p.id).sort(), ['hoy-cobrada', 'vieja-abierta', 'vieja-cuenta-corriente']);
  assert.deepEqual(leer('caja', 'restaurant-pagos').map(p => p.id), ['pago-hoy']);
  assert.equal(servidor.reloj, reloj, 'no subió nada');
  assert.equal(servidor.filas.size, 7);
  // La revisión periódica no los vuelve a bajar: ya sabe que están en el servidor.
  assert.equal(await comoRol('moza', 'caja', () => api.verificarConServidor()), 0);
  assert.equal(leer('caja', pedidos).length, 3);
});

test('admin y encargado siguen guardando todo; la caja, 40 días', async () => {
  await subirHistorial();
  await comoRol('encargado', 'caja', () => api.hidratarDesdeRemoto());
  assert.equal(leer('caja', pedidos).length, 5);
  await comoRol('cajero', 'tablet', () => api.hidratarDesdeRemoto());
  assert.equal(leer('tablet', pedidos).length, 5);
});

test('un equipo que ya tenía todo saca lo viejo al abrir, sin subir ningún borrado', async () => {
  await subirHistorial();
  await en('caja', () => api.hidratarDesdeRemoto()); // como admin: baja todo
  assert.equal(leer('caja', pedidos).length, 5);
  const reloj = servidor.reloj;
  await comoRol('moza', 'caja', async () => {
    await api.hidratarDesdeRemoto();
    await api.vaciarColaSync();
  });
  assert.equal(leer('caja', pedidos).length, 3);
  assert.equal(servidor.reloj, reloj);
  assert.deepEqual(borradosEnServidor(), []);
  // Y lo que llega después de otros equipos se sigue aplicando normal.
  await en('tablet', async () => { guardarPedidos([...historial(), { id: 'nueva', estado: 'pendiente', created_at: haceDias(0), updated_at: haceDias(0) }]); });
  await en('tablet', () => api.vaciarColaSync());
  await comoRol('moza', 'caja', () => api.hidratarDesdeRemoto());
  assert.ok(leer('caja', pedidos).some(p => p.id === 'nueva'));
  assert.ok(!leer('caja', pedidos).some(p => p.id === 'vieja-cobrada'));
});

test('lo que tiene cambios sin subir no se saca del equipo, aunque sea viejo', async () => {
  await subirHistorial();
  await en('caja', () => api.hidratarDesdeRemoto());
  await en('caja', async () => {
    guardarPedidos(leer('caja', pedidos).map(p => (p.id === 'vieja-cobrada' ? { ...p, nota: 'corregida' } : p)));
  });
  await comoRol('moza', 'caja', async () => { api.podarEquipo(); });
  assert.ok(leer('caja', pedidos).some(p => p.id === 'vieja-cobrada'), 'se queda hasta subirse');
  await comoRol('moza', 'caja', () => api.vaciarColaSync());
  assert.equal(servidor.filas.get(`${pedidos}|#vieja-cobrada`).payload.nota, 'corregida');
  assert.deepEqual(borradosEnServidor(), []);
});

test('si una subida en curso guarda una base vieja, lo sacado del equipo nunca se sube como borrado', async () => {
  await subirHistorial();
  await en('caja', () => api.hidratarDesdeRemoto());
  const baseVieja = dispositivos.caja.storage.get('restaurant-sync-base');
  await comoRol('moza', 'caja', async () => { api.podarEquipo(); });
  // Como si una subida que había empezado antes guardara la base que tenía en memoria.
  dispositivos.caja.storage.set('restaurant-sync-base', baseVieja);
  await comoRol('moza', 'caja', async () => {
    guardarPedidos([...leer('caja', pedidos), { id: 'otra', estado: 'pendiente', created_at: haceDias(0), updated_at: haceDias(0) }]);
    await api.vaciarColaSync();
  });
  assert.ok(servidor.filas.has(`${pedidos}|#otra`));
  assert.deepEqual(borradosEnServidor(), []);
});

test('si el equipo se llena, hace lugar solo: guarda lo nuevo, sube lo pendiente y no borra nada del servidor', async () => {
  const viejas = Array.from({ length: 20 }, (_, i) => ({ id: `v${i}`, estado: 'cobrado', updated_at: haceDias(20), created_at: haceDias(20), relleno: azar(3000) }));
  await en('tablet', async () => { guardarPedidos(viejas); });
  await en('tablet', () => api.vaciarColaSync());
  await comoRol('cajero', 'caja', () => api.hidratarDesdeRemoto());
  assert.equal(leer('caja', pedidos).length, 20, 'la caja guarda 40 días');
  // El navegador ya no deja guardar mucho más.
  const usado = [...dispositivos.caja.storage].reduce((s, [k, v]) => s + k.length + v.length, 0);
  dispositivos.caja.limite = usado + 500;
  await comoRol('cajero', 'caja', async () => {
    guardarPedidos([...leer('caja', pedidos), { id: 'mesa-hoy', estado: 'pendiente', created_at: haceDias(0), updated_at: haceDias(0), relleno: azar(3000) }]);
  });
  assert.ok(leer('caja', pedidos).some(p => p.id === 'mesa-hoy'), 'la comanda nueva se guardó');
  assert.equal(dispositivos.caja.storage.get('restaurant-equipo-dias'), '14');
  assert.equal(leer('caja', pedidos).length, 1);
  await comoRol('cajero', 'caja', () => api.vaciarColaSync());
  assert.ok(servidor.filas.has(`${pedidos}|#mesa-hoy`));
  assert.deepEqual(borradosEnServidor(), []);
  assert.equal(servidor.filas.size, 21);
});

test('si se llena con cambios sin subir, primero sube y nunca los saca', async () => {
  const relleno = 'x'.repeat(3000);
  await en('tablet', async () => { guardarPedidos([{ id: 'v1', estado: 'cobrado', updated_at: haceDias(20), created_at: haceDias(20), relleno }]); });
  await en('tablet', () => api.vaciarColaSync());
  await comoRol('cajero', 'caja', () => api.hidratarDesdeRemoto());
  // Una comanda vieja cambiada en este equipo, sin subir todavía.
  await comoRol('cajero', 'caja', async () => {
    guardarPedidos([{ ...leer('caja', pedidos)[0], nota: 'sin subir' }]);
  });
  const usado = [...dispositivos.caja.storage].reduce((s, [k, v]) => s + k.length + v.length, 0);
  dispositivos.caja.limite = usado + 100;
  await assert.rejects(
    comoRol('cajero', 'caja', async () => { guardarPedidos([...leer('caja', pedidos), { id: 'grande', estado: 'pendiente', created_at: haceDias(0), relleno }]); }),
    /sin espacio/,
  );
  api.configurarSesionSync({ rol: 'admin', userId: 'u-admin' });
  assert.equal(leer('caja', pedidos)[0].nota, 'sin subir', 'lo pendiente sigue en el equipo');
  dispositivos.caja.limite = Infinity;
  await comoRol('cajero', 'caja', () => api.vaciarColaSync());
  assert.equal(servidor.filas.get(`${pedidos}|#v1`).payload.nota, 'sin subir');
  assert.deepEqual(borradosEnServidor(), []);
});
