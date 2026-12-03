/**
 * Cuánto tarda una comanda en llegar a otro equipo (la pantalla de cocina) desde que la moza tocó "Enviar a cocina".
 *
 * Cuando llega del servidor una comanda con un envío a cocina nuevo, se anota la demora: la hora del envío
 * (la del equipo de la moza) contra la hora de llegada en este equipo. Se guarda solo en este equipo, no se
 * sincroniza. Si los relojes de los dos equipos no coinciden, la demora puede salir corrida unos segundos.
 */

export const demoraCocinaStorageKey = 'restaurant-demora-cocina';
export const demoraCocinaEvento = 'restaurant-demora-cocina-updated';

export type DemoraCocina = {
  pedido_id: string;
  mesa?: string;
  enviado_at: string;
  llegado_at: string;
  segundos: number;
};

type EventoMinimo = { id?: string; at?: string; tipo?: string };
type PedidoMinimo = { id?: string; mesa?: { numero?: number | string } | null; historial?: EventoMinimo[] };

/** Solo se miden envíos recientes: al abrir el sistema baja todo lo atrasado y eso no es demora de envío. */
const ventanaMs = 15 * 60 * 1000;
const maximo = 60;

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
export const registrarLlegadasACocina = (
  llegadas: { payload: unknown; local?: unknown }[],
  ahora = Date.now(),
) => {
  if (typeof window === 'undefined') return;
  const nuevas: DemoraCocina[] = [];
  const previas = loadDemorasCocina();
  const yaAnotadas = new Set(previas.map(d => `${d.pedido_id}|${d.enviado_at}`));
  llegadas.forEach(({ payload, local }) => {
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
      nuevas.push({
        pedido_id: pedido.id as string,
        mesa: pedido.mesa?.numero !== undefined ? String(pedido.mesa.numero) : undefined,
        enviado_at: evento.at as string,
        llegado_at: new Date(ahora).toISOString(),
        segundos: Math.max(0, Math.round((ahora - enviado) / 100) / 10),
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
