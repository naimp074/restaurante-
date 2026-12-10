import { supabase } from '../supabase';
import { alQuedarseSinEspacio, applyStoreLocally, emitStoreEvent, guardarTexto, leerTexto } from '../storeSync';
import type { Rol } from '../types';
import { clavesSync, documentoPorClave, documentosSync } from './documentos';
import { loadColaSync, loadEstadoSync, saveColaSync, setEstadoSync } from './estado';
import { puedeEscribirClave, puedeEscribirRegistro } from './permisos';
import { aplanar, baseDe, cambiosDesde, fusionarRemotos, huella, rearmar, reemplazarConRemotos, type CambioLocal, type RegistroRemoto } from './registros';
import { clavesConBaseCompleta, resolverConflicto } from './conflictos';
import { consumirAutorizacion, esBorradoMasivo } from './borradoMasivo';
import { demoraCocinaStorageKey, registrarLlegadasACocina, type ViaLlegada } from './demoraCocina';
import { clavesArchivables, diasDelEquipo, limiteEquipoStorageKey, seGuardaEnEquipo, siguientePaso } from './archivo';

export { autorizarBorradoMasivo, esBorradoMasivo } from './borradoMasivo';

type FilaRegistro = RegistroRemoto & {
  clave: string;
  updated_at: string;
};

/** Huella de cada registro tal como quedó en el servidor, por clave. */
const baseStorageKey = 'restaurant-sync-base';
/** Última fecha de cambio remoto vista: al reconectar solo se piden los posteriores. */
const ultimaStorageKey = 'restaurant-sync-ultima';
const tamanioLote = 200;
/**
 * Al pedir "lo que cambió desde la última vez" se vuelve un rato para atrás. El servidor sella cada
 * registro con la hora en que EMPEZÓ su transacción: uno que se confirmó tarde puede tener una hora
 * anterior a otro que ya se bajó, y sin este margen ese cambio no llegaba nunca a este equipo.
 * Volver a aplicar lo que ya se tenía no cambia nada.
 */
export const margenRelecturaMs = 30 * 1000;
/** Si subir falla (se cortó la conexión un momento), se reintenta solo. */
const reintentoMs = [1000, 2000, 5000, 10000, 20000];
let intentosFallidos = 0;
let reintentoTimer: number | undefined;

export const desdeConMargen = (ultima: string) => {
  if (!ultima) return '';
  const fecha = Date.parse(ultima);
  // Una fecha que no se entiende: mejor releer todo que perder cambios.
  return Number.isFinite(fecha) ? new Date(fecha - margenRelecturaMs).toISOString() : '';
};

let localIdActual = '';
let sesion: { rol?: Rol; userId?: string } = {};
let flushTimer: number | undefined;
let cadena: Promise<unknown> = Promise.resolve();
/** Cuenta los cambios locales por clave para no sacar de la cola algo que cambió mientras se subía. */
const versiones = new Map<string, number>();

/** Las operaciones de sync corren de a una: hidratar y subir a la vez mezclaría bases. */
const enSerie = <T,>(tarea: () => Promise<T>): Promise<T> => {
  const resultado = cadena.then(tarea, tarea);
  cadena = resultado.catch(() => undefined);
  return resultado;
};

export const configurarSesionSync = (datos: { rol?: Rol; userId?: string }) => {
  sesion = datos;
};

const leerJson = <T,>(clave: string, fallback: T): T => {
  try {
    const raw = leerTexto(clave);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};

type Bases = Record<string, Record<string, string>>;
const loadBases = () => leerJson<Bases>(baseStorageKey, {});

/**
 * Para la caja, las cuentas y las comandas abiertas se guarda también cómo era cada registro la última
 * vez que estuvo igual al servidor: si dos equipos lo cambian a la vez, se sabe qué cambió cada uno.
 */
const baseDatosStorageKey = 'restaurant-sync-base-datos';
type BaseDatos = Record<string, Record<string, { h: string; p: unknown }>>;
const loadBaseDatos = () => leerJson<BaseDatos>(baseDatosStorageKey, {});
const pedidoCerrado = (valor: unknown) =>
  typeof valor === 'object' && valor !== null && ['cobrado', 'cuenta_corriente', 'cancelado'].includes(String((valor as { estado?: unknown }).estado));

const parseLocal = (clave: string): unknown => leerJson<unknown>(clave, null);

const saveBase = (clave: string, base: Record<string, string>, extras?: Map<string, unknown>) => {
  const bases = loadBases();
  bases[clave] = sinArchivados(clave, base);
  guardarTexto(baseStorageKey, JSON.stringify(bases));
  if (!clavesConBaseCompleta.has(clave)) return;

  const todos = loadBaseDatos();
  const anterior = todos[clave] || {};
  const locales = aplanar(parseLocal(clave));
  const siguiente: Record<string, { h: string; p: unknown }> = {};
  Object.entries(base).forEach(([id, h]) => {
    if (anterior[id]?.h === h) { siguiente[id] = anterior[id]; return; }
    const candidato = [extras?.get(id), locales.get(id)].find(valor => valor !== undefined && huella(valor) === h);
    // Las comandas cerradas no se vuelven a editar: no hace falta guardarlas (y la lista crece mucho).
    if (candidato !== undefined && !(clave === 'restaurant-demo-pedidos' && pedidoCerrado(candidato))) siguiente[id] = { h, p: candidato };
  });
  todos[clave] = siguiente;
  try {
    guardarTexto(baseDatosStorageKey, JSON.stringify(todos));
  } catch {
    // Sin lugar: se resuelve igual, solo que sin saber qué cambió cada lado.
  }
};

/* ---------- Historial que este equipo no guarda (ver archivo.ts) ---------- */

/**
 * Registros que este equipo sacó de su copia porque son viejos (siguen en el servidor). Sirve de seguro:
 * si una subida que estaba en curso guarda su base vieja, estos no vuelven a figurar como "subidos", y
 * nunca se suben como borrados.
 */
const archivados = new Map<string, Map<string, string>>();
/** Anota qué se sacó y cómo era (su huella): solo se descarta algo si sigue igual a eso. */
/** Para las pruebas: cada prueba arranca como un equipo recién abierto. */
export const olvidarArchivados = () => archivados.clear();
const marcarArchivado = (clave: string, id: string, huellaArchivada: string) => {
  if (!archivados.has(clave)) archivados.set(clave, new Map());
  archivados.get(clave)!.set(id, huellaArchivada);
};

const idsLocales = (clave: string) => {
  const local = parseLocal(clave);
  return new Set(Array.isArray(local) ? local.map(item => `#${(item as { id?: unknown })?.id}`) : []);
};

/** La base sin los registros archivados que ya no están en este equipo. */
const sinArchivados = (clave: string, base: Record<string, string>) => {
  const deLaClave = archivados.get(clave);
  if (!deLaClave?.size) return base;
  // Casi siempre ninguno está: así no se relee la lista entera en cada subida (los envíos a cocina van rápido).
  const enBase = [...deLaClave.keys()].filter(id => id in base);
  if (!enBase.length) return base;
  const locales = idsLocales(clave);
  const limpia = { ...base };
  enBase.forEach(id => { if (!locales.has(id)) delete limpia[id]; });
  return limpia;
};

/** Lo que llega del servidor y este equipo no guarda se toma como "sacado de este equipo" (no como borrado). */
const archivarFilas = <T extends RegistroRemoto>(clave: string, filas: T[]): T[] => {
  const dias = clavesArchivables.includes(clave) ? diasDelEquipo(sesion.rol) : null;
  if (dias === null) return filas;
  const ahora = Date.now();
  return filas.map(fila => {
    if (fila.eliminado || seGuardaEnEquipo(clave, fila.payload, dias, ahora)) return fila;
    marcarArchivado(clave, fila.registro_id, huella(fila.payload));
    return { ...fila, eliminado: true, payload: null };
  });
};

/**
 * Saca de este equipo las comandas cerradas y los pagos más viejos que `dias`. Solo lo que ya está
 * igual en el servidor: lo que tiene cambios sin subir se queda. Primero se saca de la base (lo "ya
 * subido") y recién después de la copia: si algo se corta en el medio, a lo sumo se vuelve a subir
 * algo igual, nunca se sube un borrado.
 */
const podarClave = (clave: string, dias: number | null) => {
  if (dias === null) return 0;
  const local = parseLocal(clave);
  if (!Array.isArray(local)) return 0;
  const bases = loadBases();
  const base = { ...(bases[clave] || {}) };
  const ahora = Date.now();
  const quitar = new Set<string>();
  local.forEach(item => {
    if (seGuardaEnEquipo(clave, item, dias, ahora)) return;
    const id = `#${(item as { id?: unknown })?.id}`;
    if (base[id] && base[id] === huella(item)) quitar.add(id);
  });
  if (!quitar.size) return 0;
  quitar.forEach(id => { marcarArchivado(clave, id, base[id]); delete base[id]; });
  bases[clave] = base;
  guardarTexto(baseStorageKey, JSON.stringify(bases));
  try {
    const todos = loadBaseDatos();
    if (todos[clave]) {
      quitar.forEach(id => { delete todos[clave][id]; });
      guardarTexto(baseDatosStorageKey, JSON.stringify(todos));
    }
  } catch {
    // Es solo una ayuda para combinar cambios: si no se pudo, no pasa nada.
  }
  guardarLocal(clave, local.filter(item => !quitar.has(`#${(item as { id?: unknown })?.id}`)));
  return quitar.size;
};

/** Deja este equipo con el historial que le corresponde. */
export const podarEquipo = () => {
  const dias = diasDelEquipo(sesion.rol);
  return clavesArchivables.reduce((total, clave) => total + podarClave(clave, dias), 0);
};

/** Cuánto ocupa lo guardado (en caracteres). El navegador del iPhone deja unos 2,5 millones. */
export const capacidadAproximada = 2_500_000;
export const usoDelEquipo = () => {
  if (typeof window === 'undefined') return 0;
  let total = 0;
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const clave = window.localStorage.key(i) || '';
    total += clave.length + (window.localStorage.getItem(clave)?.length || 0);
  }
  return total;
};

/** Baja un paso los días que guarda el equipo y saca lo que sobra. Devuelve false si ya estaba al mínimo. */
const achicarUnPaso = () => {
  const siguiente = siguientePaso(diasDelEquipo(sesion.rol));
  if (siguiente === null) return false;
  window.localStorage.setItem(limiteEquipoStorageKey, String(siguiente));
  podarEquipo();
  return true;
};

/**
 * Cuando una escritura no entra: primero descarta ayudas que se pueden rearmar, después va guardando
 * menos días de historial hasta que entre. Lo que está sin subir nunca se saca.
 */
alQuedarseSinEspacio((clave, texto, probar) => {
  [baseDatosStorageKey, demoraCocinaStorageKey].forEach(k => { if (k !== clave) window.localStorage.removeItem(k); });
  if (clave === baseDatosStorageKey || clave === demoraCocinaStorageKey) return true; // Se descarta: no hace falta.
  if (probar(texto)) return true;
  const ajustar = (t: string) => {
    if (!clavesArchivables.includes(clave) || !archivados.get(clave)?.size) return t;
    try {
      const lista = JSON.parse(t);
      if (!Array.isArray(lista)) return t;
      const fuera = archivados.get(clave)!;
      // Si justo se estaba cambiando uno de esos registros, se queda (y se sube): solo sale si está igual.
      return JSON.stringify(lista.filter(item => fuera.get(`#${(item as { id?: unknown })?.id}`) !== huella(item)));
    } catch {
      return t;
    }
  };
  if (podarEquipo() && probar(ajustar(texto))) return true;
  while (achicarUnPaso()) {
    if (probar(ajustar(texto))) return true;
  }
  return false;
});

const guardarLocal = (clave: string, valor: unknown) => {
  const def = documentoPorClave(clave);
  if (!def) return;
  if (valor === null || valor === undefined) {
    window.localStorage.removeItem(clave);
    emitStoreEvent(def.evento);
    return;
  }
  applyStoreLocally(clave, valor, def.evento);
};

const registrarUltima = (filas: { updated_at?: string }[]) => {
  const actual = window.localStorage.getItem(ultimaStorageKey) || '';
  const maxima = filas.reduce((max, fila) => (fila.updated_at && fila.updated_at > max ? fila.updated_at : max), actual);
  if (maxima !== actual) window.localStorage.setItem(ultimaStorageKey, maxima);
};

/** Espera apenas para juntar los cambios de un mismo clic (comanda + mesa + stock) en una sola subida. */
export const esperaSubidaMs = 120;

export const programarVaciarCola = () => {
  if (typeof window === 'undefined') return;
  if (flushTimer) window.clearTimeout(flushTimer);
  flushTimer = window.setTimeout(() => {
    flushTimer = undefined;
    void vaciarColaSync();
  }, esperaSubidaMs);
};

const programarReintento = () => {
  if (typeof window === 'undefined' || reintentoTimer) return;
  const espera = reintentoMs[Math.min(intentosFallidos, reintentoMs.length - 1)];
  intentosFallidos += 1;
  reintentoTimer = window.setTimeout(() => {
    reintentoTimer = undefined;
    if (navigator.onLine) void vaciarColaSync();
  }, espera);
};

export const encolarClave = (clave: string) => {
  if (!clavesSync.has(clave) || typeof window === 'undefined') return;
  versiones.set(clave, (versiones.get(clave) || 0) + 1);
  const cola = loadColaSync();
  if (cola.includes(clave)) {
    setEstadoSync({ pendiente: cola.length });
    return;
  }
  saveColaSync([...cola, clave]);
};

export const resolverLocalId = async (): Promise<string> => {
  if (localIdActual) return localIdActual;
  if (!supabase) return '';
  const { data, error } = await supabase.rpc('asignar_local_si_falta');
  if (error || !data) throw new Error(error?.message || 'No pude identificar el local.');
  localIdActual = String(data);
  return localIdActual;
};

const esRechazoDePermiso = (error: { code?: string; message?: string }) =>
  error.code === '42501' || /row-level security|permission denied/i.test(error.message || '');

/** Trae del servidor todos los registros de una clave. */
const leerRemotos = async (localId: string, clave?: string, desde?: string): Promise<FilaRegistro[]> => {
  if (!supabase) return [];
  const filas: FilaRegistro[] = [];
  for (let desdeFila = 0; ; desdeFila += 1000) {
    let consulta = supabase
      .from('sync_registros')
      .select('clave, registro_id, payload, eliminado, updated_at')
      .eq('local_id', localId)
      .order('updated_at', { ascending: true })
      .range(desdeFila, desdeFila + 999);
    if (clave) consulta = consulta.eq('clave', clave);
    if (desde) consulta = consulta.gt('updated_at', desde);
    const { data, error } = await consulta;
    if (error) throw new Error(error.message);
    filas.push(...((data || []) as FilaRegistro[]));
    if (!data || data.length < 1000) return filas;
  }
};

/** Deja la clave igual al servidor. Se usa cuando el servidor rechazó un cambio local. */
/**
 * Qué versión de cada registro del servidor tiene ya este equipo (su hora de cambio, en ms).
 * Con esto la verificación periódica encuentra cualquier registro que no haya llegado, sin
 * volver a bajar todo: compara solo ids y horas.
 */
const vistosStorageKey = 'restaurant-sync-vistos';
type Vistos = Record<string, Record<string, number>>;
const loadVistos = () => leerJson<Vistos>(vistosStorageKey, {});
const horaMs = (iso?: string) => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/** Anota los registros remotos que quedaron aplicados (los que chocan con algo local sin subir, no). */
const registrarVistos = (clave: string, filas: (RegistroRemoto & { updated_at?: string })[], base: Record<string, string>) => {
  if (!filas.some(f => f.updated_at)) return;
  const vistos = loadVistos();
  const deLaClave = { ...(vistos[clave] || {}) };
  filas.forEach(fila => {
    const ms = horaMs(fila.updated_at);
    if (!ms) return;
    const aplicado = fila.eliminado ? !(fila.registro_id in base) : base[fila.registro_id] === huella(fila.payload);
    if (aplicado) deLaClave[fila.registro_id] = ms;
  });
  vistos[clave] = deLaClave;
  try {
    guardarTexto(vistosStorageKey, JSON.stringify(vistos));
  } catch {
    // Sin lugar: la verificación va a volver a pedir esos registros, nada más.
  }
};

const refrescarClave = async (localId: string, clave: string) => {
  const filas = archivarFilas(clave, await leerRemotos(localId, clave));
  const { valor, base } = reemplazarConRemotos(parseLocal(clave), filas);
  guardarLocal(clave, valor);
  saveBase(clave, base);
  registrarVistos(clave, filas, base);
};

const clavePedidos = 'restaurant-demo-pedidos';

export const aplicarRegistrosRemotos = (
  clave: string,
  filas: (RegistroRemoto & { updated_at?: string })[],
  via: ViaLlegada = 'revision',
) => {
  if (!documentoPorClave(clave) || !filas.length) return;
  const local = parseLocal(clave);
  if (clave === clavePedidos) {
    // Para medir cuánto tarda en llegar un envío a cocina (ver demoraCocina.ts).
    const previos = new Map<string, unknown>();
    if (Array.isArray(local)) local.forEach(item => { if (item && typeof item === 'object' && 'id' in item) previos.set(String((item as { id: unknown }).id), item); });
    registrarLlegadasACocina(filas
      .filter(fila => !fila.eliminado && fila.payload)
      .map(fila => ({ payload: fila.payload, local: previos.get(String((fila.payload as { id?: unknown }).id)), updated_at: fila.updated_at })), via);
  }
  const aGuardar = archivarFilas(clave, filas);
  const resultado = fusionarRemotos(local, loadBases()[clave] || {}, aGuardar);
  if (resultado) {
    if (resultado.valor !== local) guardarLocal(clave, resultado.valor);
    saveBase(clave, resultado.base);
  }
  registrarVistos(clave, aGuardar, resultado ? resultado.base : loadBases()[clave] || {});
  registrarUltima(filas);
};

/** Cómo están ahora en el servidor los registros que se van a subir. */
const leerActuales = async (localId: string, clave: string, ids: string[]) => {
  const actuales = new Map<string, RegistroRemoto>();
  if (!supabase) return actuales;
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase
      .from('sync_registros')
      .select('registro_id, payload, eliminado')
      .eq('local_id', localId)
      .eq('clave', clave)
      .in('registro_id', ids.slice(i, i + 100));
    if (error) throw new Error(error.message);
    ((data || []) as RegistroRemoto[]).forEach(fila => actuales.set(fila.registro_id, fila));
  }
  return actuales;
};

/**
 * Antes de subir, se mira si otro equipo cambió el mismo registro desde la última vez que se bajó.
 * Si lo cambió, no se pisa: se combinan los dos cambios (o se queda el del otro) y se avisa.
 */
const resolverChoques = async (localId: string, clave: string, base: Record<string, string>, cambios: CambioLocal[]) => {
  const actuales = await leerActuales(localId, clave, cambios.map(c => c.registroId));
  const aSubir: CambioLocal[] = [];
  const resueltos = new Map<string, unknown>();
  const delServidor = new Map<string, unknown>();
  const avisos: string[] = [];

  cambios.forEach(cambio => {
    const fila = actuales.get(cambio.registroId);
    const remoto = fila && !fila.eliminado ? fila.payload : undefined;
    const huellaRemota = remoto === undefined ? undefined : huella(remoto);
    const huellaLocal = cambio.eliminado ? undefined : cambio.huella;
    if (fila && !(cambio.registroId in base) && huellaRemota !== huellaLocal) {
      // El servidor ya tiene (o borró) este registro y este equipo nunca bajó esa versión: su copia es
      // vieja. Manda el servidor. Antes, un equipo con datos viejos revivía cobros y comandas borrados.
      resueltos.set(cambio.registroId, remoto);
      if (remoto === undefined) delete base[cambio.registroId];
      else { base[cambio.registroId] = huellaRemota as string; delServidor.set(cambio.registroId, remoto); }
      return;
    }
    if (huellaRemota === base[cambio.registroId] || huellaRemota === huellaLocal) {
      aSubir.push(cambio);
      return;
    }
    const baseDatos = loadBaseDatos()[clave]?.[cambio.registroId];
    const anterior = baseDatos && baseDatos.h === base[cambio.registroId] ? baseDatos.p : undefined;
    const { valor, aviso } = resolverConflicto(clave, cambio.eliminado ? undefined : cambio.payload, remoto, anterior);
    if (aviso && !avisos.includes(aviso)) avisos.push(aviso);
    resueltos.set(cambio.registroId, valor);
    if (huellaRemota === undefined) delete base[cambio.registroId];
    else { base[cambio.registroId] = huellaRemota; delServidor.set(cambio.registroId, remoto); }
    const huellaFinal = valor === undefined ? undefined : huella(valor);
    if (huellaFinal !== huellaRemota) {
      aSubir.push({ registroId: cambio.registroId, payload: valor ?? null, eliminado: valor === undefined, huella: huellaFinal });
    }
  });

  if (resueltos.size) {
    const local = parseLocal(clave);
    const registros = aplanar(local);
    resueltos.forEach((valor, id) => {
      if (valor === undefined) registros.delete(id);
      else registros.set(id, valor);
    });
    guardarLocal(clave, rearmar(registros, local));
    saveBase(clave, base, delServidor);
  }
  return { aSubir, avisos };
};

const subirClave = async (localId: string, clave: string): Promise<{ resultado: 'ok' | 'rechazado'; avisos: string[] }> => {
  if (!supabase) return { resultado: 'ok', avisos: [] };
  const base = { ...(loadBases()[clave] || {}) };
  const archivadosClave = archivados.get(clave);
  // Lo que este equipo sacó por viejo no se borró: sigue en el servidor.
  const cambios = cambiosDesde(parseLocal(clave), base).filter(c => !(c.eliminado && archivadosClave?.has(c.registroId)));
  const borrados = cambios.filter(c => c.eliminado).length;
  const autorizado = consumirAutorizacion(clave);
  if (esBorradoMasivo(borrados, Object.keys(base).length) && !autorizado) {
    // No se sube nada de esta clave: este equipo vuelve a tomar lo del servidor.
    await refrescarClave(localId, clave);
    return { resultado: 'ok', avisos: ['este equipo tenía una copia incompleta de los datos y se reemplazó por la del servidor'] };
  }
  const autorizados = cambios.filter(c => puedeEscribirRegistro(sesion.rol, sesion.userId, clave, c.registroId));
  // Lo que este rol no puede tocar se descarta en silencio: la pantalla ni siquiera es suya.
  let rechazado = autorizados.length < cambios.length;
  let rechazoDelServidor = false;
  const { aSubir: permitidos, avisos } = autorizados.length
    ? await resolverChoques(localId, clave, base, autorizados)
    : { aSubir: [], avisos: [] };

  for (let i = 0; i < permitidos.length; i += tamanioLote) {
    const lote = permitidos.slice(i, i + tamanioLote);
    const { error } = await supabase.from('sync_registros').upsert(
      lote.map(c => ({
        local_id: localId,
        clave,
        registro_id: c.registroId,
        payload: c.eliminado ? null : c.payload,
        eliminado: c.eliminado,
      })),
      { onConflict: 'local_id,clave,registro_id' },
    );
    if (error) {
      if (esRechazoDePermiso(error)) { rechazado = true; rechazoDelServidor = true; break; }
      throw new Error(error.message);
    }
    lote.forEach(c => {
      if (c.eliminado) delete base[c.registroId];
      else base[c.registroId] = c.huella!;
    });
    saveBase(clave, base);
  }

  if (rechazado) await refrescarClave(localId, clave);
  return { resultado: rechazoDelServidor ? 'rechazado' : 'ok', avisos };
};

export const vaciarColaSync = () => enSerie(async () => {
  if (!supabase || !navigator.onLine) return;
  const cola = loadColaSync();
  if (!cola.length) {
    setEstadoSync({ pendiente: 0, error: '' });
    return;
  }

  let aviso = '';
  try {
    const localId = await resolverLocalId();
    // Las comandas primero: un envío a cocina no espera a que se suban mesas, stock o caja.
    const orden = (clave: string) => (clave === clavePedidos ? -1 : documentosSync.findIndex(d => d.clave === clave));
    const pendientes = [...cola].sort((a, b) => orden(a) - orden(b));

    const choques: string[] = [];
    for (const clave of pendientes) {
      const version = versiones.get(clave) || 0;
      const { resultado, avisos } = await subirClave(localId, clave);
      if (resultado === 'rechazado') aviso = 'Algunos cambios no se guardaron: tu usuario no tiene permiso para modificarlos.';
      avisos.forEach(texto => { if (!choques.includes(texto)) choques.push(texto); });
      if ((versiones.get(clave) || 0) === version) {
        saveColaSync(loadColaSync().filter(item => item !== clave));
      }
    }
    if (choques.length) {
      const choque = `Se cambió lo mismo en otro equipo al mismo tiempo: ${choques.join('; ')}.`;
      aviso = aviso ? `${aviso} ${choque}` : choque;
    }
    setEstadoSync({ error: aviso });
    intentosFallidos = 0;
    if (loadColaSync().length) programarVaciarCola();
  } catch (error) {
    setEstadoSync({ error: error instanceof Error ? error.message : 'No se pudo sincronizar.' });
    // Sin esto, lo que no se pudo subir esperaba al próximo cambio o a la próxima revisión.
    programarReintento();
  }
});

export type ResultadoSubida = 'ok' | 'sin_conexion' | 'error';

/**
 * Sube ya lo pendiente, sin la espera corta de siempre, y dice si esa clave llegó al servidor.
 * La usa "Enviar a cocina": la moza ve "✓ En cocina" o un aviso si no llegó, en vez de bloquear el celular
 * con la comanda todavía sin subir (así salían demoras de varios minutos).
 */
export const confirmarSubida = async (clave = clavePedidos): Promise<ResultadoSubida> => {
  if (!supabase) return 'ok';
  if (typeof window !== 'undefined' && flushTimer) {
    window.clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  for (let intento = 0; intento < 3; intento += 1) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 'sin_conexion';
    await vaciarColaSync();
    if (!loadColaSync().includes(clave)) return 'ok';
    // Si cambió algo mientras se subía, queda en la cola sin error: se vuelve a subir enseguida.
    if (loadEstadoSync().error) break;
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) return 'sin_conexion';
  return loadColaSync().includes(clave) ? 'error' : 'ok';
};

/** Si esa clave ya no tiene nada sin subir (para saber cuándo se mandó sola tras un corte). */
export const claveSubida = (clave = clavePedidos) => !loadColaSync().includes(clave);

/** Primera vez con sync por registro: trae los documentos del sistema anterior. */
const migrarDocumentosViejos = async (localId: string) => {
  if (!supabase) return;
  const { data, error } = await supabase
    .from('sync_documentos')
    .select('clave, payload')
    .eq('local_id', localId);
  if (error) return;
  const cola = loadColaSync();
  (data || []).forEach(fila => {
    if (documentoPorClave(fila.clave) && !cola.includes(fila.clave)) guardarLocal(fila.clave, fila.payload);
  });
};

const tieneDatos = (valor: unknown) => {
  if (valor == null) return false;
  if (Array.isArray(valor)) return valor.length > 0;
  if (typeof valor === 'object') return Object.keys(valor as object).length > 0;
  return true;
};

export const hidratarDesdeRemoto = () => enSerie(async () => {
  if (!supabase) return;
  setEstadoSync({ hidratando: true });
  try {
    const localId = await resolverLocalId();
    const ultima = window.localStorage.getItem(ultimaStorageKey) || '';
    const completa = !ultima;
    const filas = await leerRemotos(localId, undefined, desdeConMargen(ultima) || undefined);

    const migrado = completa && !filas.length;
    if (migrado) await migrarDocumentosViejos(localId);

    const porClave = new Map<string, FilaRegistro[]>();
    filas.forEach(fila => {
      if (!porClave.has(fila.clave)) porClave.set(fila.clave, []);
      porClave.get(fila.clave)!.push(fila);
    });

    const bases = loadBases();
    const cola = loadColaSync();
    documentosSync.forEach(({ clave }) => {
      const remotos = porClave.get(clave) || [];
      const soloLectura = !puedeEscribirClave(sesion.rol, clave);
      if (soloLectura && migrado) {
        // Lo trajo el sistema anterior y lo va a subir quien tenga permiso: se toma como
        // ya sincronizado para que los cambios que lleguen después se apliquen.
        saveBase(clave, baseDe(parseLocal(clave)));
      } else if (completa && (soloLectura || (!bases[clave] && !cola.includes(clave) && remotos.length))) {
        // Dispositivo nuevo (o recién actualizado), o datos que este rol solo puede leer:
        // el servidor es la referencia.
        const aGuardar = archivarFilas(clave, remotos);
        const { valor, base } = reemplazarConRemotos(parseLocal(clave), aGuardar);
        guardarLocal(clave, valor);
        saveBase(clave, base);
        registrarVistos(clave, aGuardar, base);
      } else if (remotos.length) {
        aplicarRegistrosRemotos(clave, remotos);
      }

      const local = parseLocal(clave);
      if (!soloLectura && (tieneDatos(local) || bases[clave])) {
        if (cambiosDesde(local, loadBases()[clave] || {}).length) encolarClave(clave);
      }
    });
    registrarUltima(filas);
    // Cada equipo guarda solo el historial que usa; si igual está casi lleno, hace lugar antes de que falle.
    podarEquipo();
    if (usoDelEquipo() > capacidadAproximada * 0.85) achicarUnPaso();
    setEstadoSync({ ultimaRevision: new Date().toISOString(), errorBajar: '' });
  } catch (error) {
    setEstadoSync({ errorBajar: error instanceof Error ? error.message : 'No se pudieron leer los datos del local.' });
  } finally {
    setEstadoSync({ hidratando: false });
  }
}).then(() => vaciarColaSync());

/** Ids y horas de cambio de todo lo del local en el servidor, sin el contenido (es liviano). */
const leerIndice = async (localId: string) => {
  const filas: { clave: string; registro_id: string; updated_at: string }[] = [];
  if (!supabase) return filas;
  for (let desdeFila = 0; ; desdeFila += 1000) {
    const { data, error } = await supabase
      .from('sync_registros')
      .select('clave, registro_id, updated_at')
      .eq('local_id', localId)
      .order('updated_at', { ascending: true })
      .range(desdeFila, desdeFila + 999);
    if (error) throw new Error(error.message);
    filas.push(...((data || []) as typeof filas));
    if (!data || data.length < 1000) return filas;
  }
};

const leerPorIds = async (localId: string, clave: string, ids: string[]) => {
  const filas: FilaRegistro[] = [];
  if (!supabase) return filas;
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase
      .from('sync_registros')
      .select('clave, registro_id, payload, eliminado, updated_at')
      .eq('local_id', localId)
      .eq('clave', clave)
      .in('registro_id', ids.slice(i, i + 100));
    if (error) throw new Error(error.message);
    filas.push(...((data || []) as FilaRegistro[]));
  }
  return filas;
};

/**
 * Verificación completa: compara este equipo con el servidor registro por registro (solo ids y
 * horas) y baja lo que falte o esté viejo. Arregla sola a un equipo que se perdió un cambio por
 * cualquier motivo (pantalla apagada, conexión cortada, una versión vieja), aunque ya se le haya
 * pasado la hora. Lo que este equipo tiene sin subir no se pisa: se sube y se combina como siempre.
 */
export const verificarConServidor = async () => {
  if (!supabase || !navigator.onLine) return 0;
  let arreglados = 0;
  try {
    const localId = await resolverLocalId();
    // Leer el índice es solo una consulta (no toca nada de este equipo): se hace fuera de la fila, así
    // un envío a cocina no espera los segundos que tarda bajar los ids y horas de miles de registros.
    const indice = await leerIndice(localId);
    const vistos = loadVistos();
    const faltan = new Map<string, string[]>();
    indice.forEach(fila => {
      if (!documentoPorClave(fila.clave)) return;
      if (vistos[fila.clave]?.[fila.registro_id] === horaMs(fila.updated_at)) return;
      if (!faltan.has(fila.clave)) faltan.set(fila.clave, []);
      faltan.get(fila.clave)!.push(fila.registro_id);
    });

    // De a una clave por turno en la fila (comandas primero): entre una y otra puede pasar una subida.
    const claves = [...faltan.keys()].sort((a, b) => (a === clavePedidos ? -1 : b === clavePedidos ? 1 : 0));
    for (const clave of claves) {
      const ids = faltan.get(clave)!;
      const cambio = await enSerie(async () => {
        const filas = await leerPorIds(localId, clave, ids);
        const antes = leerTexto(clave);
        if (!puedeEscribirClave(sesion.rol, clave) && cambiosDesde(parseLocal(clave), loadBases()[clave] || {}).length) {
          // Datos que este rol solo puede leer y que quedaron distintos: manda el servidor.
          await refrescarClave(localId, clave);
        } else {
          aplicarRegistrosRemotos(clave, filas, 'verificacion');
          if (!loadColaSync().includes(clave) && cambiosDesde(parseLocal(clave), loadBases()[clave] || {}).length) encolarClave(clave);
        }
        return leerTexto(clave) !== antes;
      });
      if (cambio) arreglados += 1;
    }
    setEstadoSync({ ultimaRevision: new Date().toISOString(), errorBajar: '' });
  } catch (error) {
    setEstadoSync({ errorBajar: error instanceof Error ? error.message : 'No se pudo verificar con el servidor.' });
    arreglados = 0;
  }
  await vaciarColaSync();
  return arreglados;
};

/**
 * "Volver a bajar todo": para un equipo que quedó distinto. Primero sube lo que tenga pendiente
 * (no se pierde nada hecho acá) y después toma del servidor todo lo que no esté esperando subir.
 */
export const resincronizarTodo = async () => {
  await vaciarColaSync();
  const pendientes = loadColaSync();
  if (pendientes.length && navigator.onLine) {
    throw new Error('Hay cambios de este equipo que todavía no se pudieron subir. Probá de nuevo en un momento.');
  }
  await enSerie(async () => {
    const localId = await resolverLocalId();
    for (const { clave } of documentosSync) {
      if (pendientes.includes(clave)) continue;
      // Primero se vacía la copia y su base juntas (libera lugar sin que parezca que se borró algo),
      // después se guarda lo del servidor. Si algo falla en el medio, no queda nada para "subir".
      window.localStorage.removeItem(clave);
      const bases = loadBases();
      delete bases[clave];
      guardarTexto(baseStorageKey, JSON.stringify(bases));
      await refrescarClave(localId, clave);
    }
  });
};

export const resetLocalIdSync = () => {
  localIdActual = '';
};
