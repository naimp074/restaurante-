/**
 * Cuánto tarda una comanda en llegar a otro equipo (la pantalla de cocina) desde que la moza tocó "Enviar a cocina".
 *
 * Cuando llega del servidor una comanda con un envío a cocina nuevo, se anota la demora: la hora del envío
 * (la del equipo de la moza) contra la hora de llegada en este equipo. Se guarda solo en este equipo, no se
 * sincroniza. Si los relojes de los dos equipos no coinciden, la demora puede salir corrida unos segundos.
 */

export const demoraCocinaStorageKey = 'restaurant-demora-cocina';
export const demoraCocinaEvento = 'restaurant-demora-cocina-updated';

/** Cómo llegó a este equipo: por el canal en vivo, por la revisión de respaldo o por la verificación completa. */
export type ViaLlegada = 'en_vivo' | 'revision' | 'verificacion';

export type DemoraCocina = {
  pedido_id: string;
  mesa?: string;
  /** Lo que se mandó a cocina en ese envío (ej: "2x Milanesa, 1x Flan"). */
  detalle?: string;
  /** Quién lo mandó. */
  moza?: string;
  /** Hora en que la moza tocó "Enviar a cocina" (reloj del equipo de la moza). */
  enviado_at: string;
  /** Hora en que el servidor guardó esa versión de la comanda (reloj del servidor). */
  servidor_at?: string;
  /** Hora en que llegó a este equipo (reloj de este equipo). */
  llegado_at: string;
  /** Total: desde que se tocó "Enviar" hasta que llegó acá. */
  segundos: number;
  /** De la moza al servidor: lo que tardó el celular en subirla. */
  subida?: number;
  /** Del servidor a este equipo. */
  bajada?: number;
  via?: ViaLlegada;
  /** Cuándo tocaron "Recibido" en la pantalla de cocina (reloj de este equipo). */
  recibido_at?: string;
  /** Desde que apareció en pantalla hasta que la cocina tocó "Recibido". */
  visto?: number;
};

type EventoMinimo = { id?: string; at?: string; tipo?: string; detalle?: string; usuario_nombre?: string };
type PedidoMinimo = { id?: string; mesa?: { numero?: number | string } | null; historial?: EventoMinimo[] };

/** Solo se miden envíos recientes: al abrir el sistema baja todo lo atrasado y eso no es demora de envío. */
const ventanaMs = 15 * 60 * 1000;
const maximo = 150;

export const loadDemorasCocina = (): DemoraCocina[] => {
  try {
    const crudo = window.localStorage.getItem(demoraCocinaStorageKey);
    return crudo ? (JSON.parse(crudo) as DemoraCocina[]) : [];
  } catch {
    return [];
  }
};

const envios = (pedido: PedidoMinimo | null | undefined) =>
  (pedido?.historial || []).filter(evento => evento.tipo === 'enviado_cocina' && evento.at);

/**
 * Anota la demora de los envíos a cocina que traen las comandas que llegaron del servidor.
 * `local` es la comanda como estaba en este equipo antes de aplicar lo que llegó: un envío que ya estaba
 * (por ejemplo, el que hizo este mismo equipo y vuelve como eco) no se cuenta.
 */
const seg = (ms: number) => Math.round(ms / 100) / 10;

export const registrarLlegadasACocina = (
  llegadas: { payload: unknown; local?: unknown; updated_at?: string }[],
  via: ViaLlegada = 'revision',
  ahora = Date.now(),
) => {
  if (typeof window === 'undefined') return;
  const nuevas: DemoraCocina[] = [];
  const previas = loadDemorasCocina();
  const yaAnotadas = new Set(previas.map(d => `${d.pedido_id}|${d.enviado_at}`));
  llegadas.forEach(({ payload, local, updated_at }) => {
    const pedido = payload as PedidoMinimo | null;
    if (!pedido?.id) return;
    const conocidos = new Set(envios(local as PedidoMinimo).map(evento => evento.at));
    envios(pedido).forEach(evento => {
      const enviado = Date.parse(evento.at as string);
      if (!Number.isFinite(enviado) || conocidos.has(evento.at)) return;
      if (ahora - enviado > ventanaMs) return;
      const clave = `${pedido.id}|${evento.at}`;
      if (yaAnotadas.has(clave)) return;
      yaAnotadas.add(clave);
      const servidor = updated_at ? Date.parse(updated_at) : NaN;
      const conServidor = Number.isFinite(servidor);
      nuevas.push({
        pedido_id: pedido.id as string,
        mesa: pedido.mesa?.numero !== undefined ? String(pedido.mesa.numero) : undefined,
        detalle: evento.detalle,
        moza: evento.usuario_nombre,
        enviado_at: evento.at as string,
        servidor_at: conServidor ? new Date(servidor).toISOString() : undefined,
        llegado_at: new Date(ahora).toISOString(),
        segundos: Math.max(0, seg(ahora - enviado)),
        // Con relojes distintos puede dar algo negativo: se muestra en cero.
        subida: conServidor ? Math.max(0, seg(servidor - enviado)) : undefined,
        bajada: conServidor ? Math.max(0, seg(ahora - servidor)) : undefined,
        via,
      });
    });
  });
  if (!nuevas.length) return;
  try {
    window.localStorage.setItem(demoraCocinaStorageKey, JSON.stringify([...nuevas, ...previas].slice(0, maximo)));
    window.dispatchEvent(new Event(demoraCocinaEvento));
  } catch {
    // Sin lugar: no es importante, es solo para medir.
  }
};

/** Resumen de las últimas demoras: promedio y la más lenta. */
export const resumenDemoras = (demoras: DemoraCocina[], cuantas = 20) => {
  const ultimas = demoras.slice(0, cuantas);
  if (!ultimas.length) return null;
  const promedio = ultimas.reduce((suma, d) => suma + d.segundos, 0) / ultimas.length;
  const peor = ultimas.reduce((max, d) => (d.segundos > max.segundos ? d : max), ultimas[0]);
  return { cantidad: ultimas.length, promedio: Math.round(promedio * 10) / 10, peor };
};

/** Anota cuándo la cocina tocó "Recibido" en ese envío (si este equipo había medido su llegada). */
export const registrarVistoEnCocina = (pedidoId: string, enviadoAt: string, ahora = Date.now()) => {
  if (typeof window === 'undefined') return;
  const demoras = loadDemorasCocina();
  const i = demoras.findIndex(d => d.pedido_id === pedidoId && d.enviado_at === enviadoAt);
  if (i < 0 || demoras[i].recibido_at) return;
  const llegado = Date.parse(demoras[i].llegado_at);
  demoras[i] = {
    ...demoras[i],
    recibido_at: new Date(ahora).toISOString(),
    visto: Number.isFinite(llegado) ? Math.max(0, seg(ahora - llegado)) : undefined,
  };
  try {
    window.localStorage.setItem(demoraCocinaStorageKey, JSON.stringify(demoras));
    window.dispatchEvent(new Event(demoraCocinaEvento));
  } catch {
    // Sin lugar: es solo para medir.
  }
};
