import { applyStoreLocally, emitStoreEvent, readStore } from '../storeSync';

export const syncEstadoEvent = 'restaurant-sync-estado-updated';

export type EstadoSync = {
  online: boolean;
  pendiente: number;
  hidratando: boolean;
  error: string;
  /** El canal en vivo con Supabase está conectado: lo que hacen los otros equipos llega al instante. */
  enVivo: boolean;
  /**
   * Error al bajar del servidor. Va aparte de `error` (el de subir): antes, una subida bien hecha
   * borraba el aviso de que no se había podido bajar y el equipo mostraba "En vivo" igual.
   */
  errorBajar: string;
  /** Cuándo se trajeron por última vez los cambios del servidor (ISO). */
  ultimaRevision: string;
};

const estadoMemoria: EstadoSync = {
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
  pendiente: 0,
  hidratando: false,
  error: '',
  enVivo: false,
  ultimaRevision: '',
  errorBajar: '',
};

export const loadEstadoSync = (): EstadoSync => ({ ...estadoMemoria });

export const setEstadoSync = (parcial: Partial<EstadoSync>) => {
  Object.assign(estadoMemoria, parcial);
  if (typeof window !== 'undefined') emitStoreEvent(syncEstadoEvent);
};

export const colaStorageKey = 'restaurant-sync-cola';

export const loadColaSync = (): string[] => {
  const cola = readStore<string[]>(colaStorageKey, []);
  return Array.isArray(cola) ? cola : [];
};

export const saveColaSync = (cola: string[]) => {
  if (typeof window === 'undefined') return;
  applyStoreLocally(colaStorageKey, cola, syncEstadoEvent);
  setEstadoSync({ pendiente: cola.length });
};

/**
 * Pantalla que tiene que estar al segundo (la de cocina): mientras está abierta se revisa más seguido,
 * aunque el canal en vivo diga que está conectado (a veces queda "conectado" sin recibir nada).
 */
let revisionRapida = 0;
export const pedirRevisionRapida = () => {
  revisionRapida += 1;
  return () => { revisionRapida = Math.max(0, revisionRapida - 1); };
};
export const hayRevisionRapida = () => revisionRapida > 0;
