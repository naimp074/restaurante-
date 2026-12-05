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
import { loadColaSync, loadEstadoSync, setEstadoSync } from './estado';

/**
 * Revisión de respaldo: aunque el canal en vivo falle en silencio, cada equipo se pone al día solo.
 * Con el canal caído se revisa más seguido, para que nadie trabaje con datos viejos.
 */
const respaldoEnVivoMs = 10_000;
const respaldoSinVivoMs = 3_000;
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

    const iniciar = async () => {
      await hidratarDesdeRemoto();
      if (cancelado) return;
      const localId = await resolverLocalId().catch(() => '');
      if (cancelado || !localId) return;
      channel = client
        .channel(`sync-local-${localId}`)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'sync_registros', filter: `local_id=eq.${localId}` },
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
        )
        // Al suscribirse o reconectarse: lo que pasó mientras el canal estaba caído no llega solo.
        .subscribe(estado => {
          if (cancelado) return;
          setEstadoSync({ enVivo: estado === 'SUBSCRIBED' });
          if (estado === 'SUBSCRIBED') void hidratarDesdeRemoto();
        });
    };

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
      const cada = loadEstadoSync().enVivo ? respaldoEnVivoMs : respaldoSinVivoMs;
      if (Date.now() - ultimaRevision < cada) return;
      ultimaRevision = Date.now();
      void hidratarDesdeRemoto();
    }, 1_000);
    return () => {
      cancelado = true;
      window.clearInterval(respaldo);
      setEstadoSync({ enVivo: false });
      resetLocalIdSync();
      if (channel) void client.removeChannel(channel);
    };
  }, [loading, modoDemo, user]);

  return children;
}
