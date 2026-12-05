import { useEffect, type ReactNode } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { supabase } from '../supabase';
import { onStoreWrite } from '../storeSync';
import {
  aplicarRegistrosRemotos,
  configurarSesionSync,
  encolarClave,
  hidratarDesdeRemoto,
  programarVaciarCola,
  verificarConServidor,
  resetLocalIdSync,
  resolverLocalId,
} from './cliente';
import { hayRevisionRapida, loadColaSync, loadEstadoSync, setEstadoSync } from './estado';

/**
 * Revisión de respaldo: aunque el canal en vivo falle en silencio, cada equipo se pone al día solo.
 * Con el canal caído se revisa más seguido, para que nadie trabaje con datos viejos.
 */
const respaldoEnVivoMs = 10_000;
const respaldoSinVivoMs = 3_000;
/** En la pantalla de cocina se revisa cada pocos segundos, esté o no el canal en vivo. */
const respaldoRapidoMs = 3_000;
/** Si la pantalla estuvo apagada o el canal caído más que esto, se vuelve a conectar el canal en vivo. */
const reconectarTrasMs = 20_000;
/** Cada tanto se compara todo con el servidor (solo ids y horas): nada puede quedar distinto para siempre. */
const verificacionMs = 3 * 60_000;

export default function SyncProvider({ children }: { children: ReactNode }) {
  const { user, loading, modoDemo } = useAuth();

  useEffect(() => {
    configurarSesionSync({ rol: user?.rol, userId: user?.id });
    onStoreWrite(clave => {
      encolarClave(clave);
      if (navigator.onLine && !modoDemo && user) programarVaciarCola();
    });
    setEstadoSync({ pendiente: loadColaSync().length, online: navigator.onLine });
    return () => onStoreWrite(undefined);
  }, [modoDemo, user]);

  useEffect(() => {
    const activo = Boolean(user) && !modoDemo;
    // Al volver la conexión (o la pestaña) se piden los cambios que pudieron perderse.
    const online = () => {
      setEstadoSync({ online: true });
      if (activo) void hidratarDesdeRemoto();
    };
    const offline = () => setEstadoSync({ online: false });
    const visible = () => {
      if (activo && document.visibilityState === 'visible' && navigator.onLine) void hidratarDesdeRemoto();
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [modoDemo, user]);

  useEffect(() => {
    const client = supabase;
    if (loading || modoDemo || !user || !client) return;
    let cancelado = false;
    let channel: ReturnType<typeof client.channel> | null = null;

    let localIdCanal = '';
    let caidoDesde = 0;
    const conectarCanal = () => {
      if (cancelado || !localIdCanal) return;
      if (channel) { void client.removeChannel(channel); channel = null; }
      caidoDesde = Date.now();
      const este = client
        .channel(`sync-local-${localIdCanal}-${Date.now()}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'sync_registros', filter: `local_id=eq.${localIdCanal}` },
          payload => {
            const fila = payload.new as {
              clave?: string;
              registro_id?: string;
              payload?: unknown;
              eliminado?: boolean;
              updated_at?: string;
            } | null;
            if (!fila?.clave || !fila.registro_id) return;
            aplicarRegistrosRemotos(fila.clave, [{
              registro_id: fila.registro_id,
              payload: fila.payload ?? null,
              eliminado: Boolean(fila.eliminado),
              updated_at: fila.updated_at,
            }], 'en_vivo');
          },
        );
      channel = este;
      // Al suscribirse o reconectarse: lo que pasó mientras el canal estaba caído no llega solo.
      este.subscribe(estado => {
          // El aviso de cierre de un canal ya reemplazado no pisa el estado del nuevo.
          if (cancelado || channel !== este) return;
          setEstadoSync({ enVivo: estado === 'SUBSCRIBED' });
          if (estado === 'SUBSCRIBED') {
            caidoDesde = 0;
            void hidratarDesdeRemoto();
          } else if (!caidoDesde) {
            caidoDesde = Date.now();
          }
        });
    };

    const iniciar = async () => {
      await hidratarDesdeRemoto();
      if (cancelado) return;
      localIdCanal = await resolverLocalId().catch(() => '');
      if (cancelado || !localIdCanal) return;
      conectarCanal();
    };

    // Al volver a prender la pantalla después de un rato, el canal en vivo suele haber quedado muerto
    // aunque diga "conectado": se vuelve a conectar y se baja lo pendiente en el momento.
    let ocultaDesde = 0;
    const alCambiarVisibilidad = () => {
      if (document.visibilityState === 'hidden') { ocultaDesde = Date.now(); return; }
      if (ocultaDesde && Date.now() - ocultaDesde > reconectarTrasMs) conectarCanal();
      ocultaDesde = 0;
    };
    document.addEventListener('visibilitychange', alCambiarVisibilidad);

    let ultimaVerificacion = 0;
    const verificar = () => {
      ultimaVerificacion = Date.now();
      void verificarConServidor();
    };
    // Al abrir el sistema se verifica todo: así un equipo que quedó distinto se arregla solo.
    void iniciar().then(() => { if (!cancelado) verificar(); });
    // Una pantalla fija, como la de cocina, nunca cambia de pestaña: si el canal falla en silencio, esto la pone al día.
    let ultimaRevision = Date.now();
    const respaldo = window.setInterval(() => {
      if (!navigator.onLine || document.visibilityState !== 'visible') return;
      if (Date.now() - ultimaVerificacion >= verificacionMs) { verificar(); return; }
      const enVivo = loadEstadoSync().enVivo;
      // Canal caído hace rato: se reconecta solo (antes quedaba revisando cada 3 s para siempre).
      if (!enVivo && caidoDesde && Date.now() - caidoDesde > reconectarTrasMs) conectarCanal();
      const cada = hayRevisionRapida() ? respaldoRapidoMs : enVivo ? respaldoEnVivoMs : respaldoSinVivoMs;
      if (Date.now() - ultimaRevision < cada) return;
      ultimaRevision = Date.now();
      void hidratarDesdeRemoto();
    }, 1_000);
    return () => {
      cancelado = true;
      window.clearInterval(respaldo);
      document.removeEventListener('visibilitychange', alCambiarVisibilidad);
      setEstadoSync({ enVivo: false });
      resetLocalIdSync();
      if (channel) void client.removeChannel(channel);
    };
  }, [loading, modoDemo, user]);

  return children;
}
