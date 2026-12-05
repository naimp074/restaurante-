import type { EventoComanda, Pedido } from './types';
import { conEvento, type Actor } from './cobroComanda';

/*
 * "Recibido" en cocina: cada envío a cocina (comanda nueva o agregado) aparece tapado en la pantalla de cocina
 * hasta que alguien toca "Recibido". Así se sabe cuándo apareció en pantalla y cuánto tardaron en verlo.
 *
 * El "Recibido" queda en el historial de la comanda (se sincroniza), y apunta al envío que se vio por su id,
 * no por la hora: si el reloj de la tablet está atrasado respecto del celular de la moza, igual cuenta.
 */

/**
 * Por ahora apagado: las comandas se ven directo, sin tocar "Recibido". Para volver a pedirlo, poner true.
 * Con false no se tapa ninguna comanda ni se muestra la columna "Cocina lo vio en".
 */
export const pedirRecibidoEnCocina = false;

/** Solo se pide "Recibido" para envíos recientes: al actualizar el sistema no se tapan comandas viejas. */
export const ventanaRecibidoMs = 60 * 60 * 1000;

const marca = /\[([^\]]+)\]$/;

/** El último "Enviar a cocina" de la comanda. */
export const ultimoEnvio = (pedido: Pedido): EventoComanda | undefined =>
  [...(pedido.historial || [])].reverse().find(evento => evento.tipo === 'enviado_cocina');

/** Los envíos que cocina ya marcó como vistos. */
const enviosVistos = (pedido: Pedido) => new Set(
  (pedido.historial || [])
    .filter(evento => evento.tipo === 'recibido_cocina')
    .map(evento => evento.detalle.match(marca)?.[1])
    .filter((id): id is string => Boolean(id)),
);

/** El envío que cocina todavía no marcó como "Recibido", si hay uno reciente. */
export const envioSinRecibir = (pedido: Pedido, ahora = Date.now(), pedir = pedirRecibidoEnCocina): EventoComanda | undefined => {
  if (!pedir) return undefined;
  const envio = ultimoEnvio(pedido);
  if (!envio) return undefined;
  const cuando = Date.parse(envio.at);
  if (!Number.isFinite(cuando) || ahora - cuando > ventanaRecibidoMs) return undefined;
  return enviosVistos(pedido).has(envio.id) ? undefined : envio;
};

/** Si es un agregado a una comanda que cocina ya había visto (y no la primera vez que llega). */
export const esAgregado = (pedido: Pedido) =>
  (pedido.historial || []).filter(evento => evento.tipo === 'enviado_cocina').length > 1;

/** Marca como visto en cocina el último envío. */
export const marcarRecibidoEnCocina = (pedido: Pedido, actor: Actor, at = new Date().toISOString()): Pedido => {
  const envio = envioSinRecibir(pedido, Date.parse(at), true);
  if (!envio) return pedido;
  const hora = new Date(envio.at).toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' });
  return conEvento(pedido, actor, 'recibido_cocina', `Cocina vio el envío de las ${hora} [${envio.id}]`, at);
};
