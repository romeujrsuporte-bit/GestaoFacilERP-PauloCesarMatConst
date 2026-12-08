import React, { useEffect, useState } from 'react';
import { WifiOff, AlertTriangle, RefreshCw, X } from 'lucide-react';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { FirebaseSyncService, FirebaseSyncStatus } from '../../services/firebaseSync';
import { Database } from '../../services/db';

export const OfflineNoticeBanner: React.FC = () => {
  const isOnline = useOnlineStatus();
  const [syncStatus, setSyncStatus] = useState<FirebaseSyncStatus>(() => FirebaseSyncService.getStatus());
  const [dismissedSyncWarning, setDismissedSyncWarning] = useState(false);
  const [retryingSync, setRetryingSync] = useState(false);

  useEffect(() => {
    return FirebaseSyncService.subscribe((next) => {
      setSyncStatus(next);
      if (
        next.lastErrorCode !== 'QUOTA_EXCEEDED' &&
        next.lastErrorCode !== 'DOCUMENT_TOO_LARGE' &&
        next.lastErrorCode !== 'PERMISSION_DENIED' &&
        next.lastErrorCode !== 'AUTH_REQUIRED'
      ) {
        setDismissedSyncWarning(false);
      }
    });
  }, []);

  const hasPendingOrFailed = syncStatus.pendingCount > 0 || syncStatus.failedCount > 0;

  // 1. Dispositivo sem internet (aviso operacional obrigatório)
  if (!isOnline) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[120] w-[calc(100%-2rem)] max-w-lg bg-amber-600 text-white px-4 py-3 rounded-2xl shadow-xl border border-amber-400/60 flex items-center gap-3 animate-in fade-in slide-in-from-bottom-3 duration-200"
      >
        <div className="w-8 h-8 rounded-xl bg-white/20 flex items-center justify-center shrink-0">
          <WifiOff size={18} className="text-white" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-extrabold leading-snug">
            Sem conexão com a internet
            {hasPendingOrFailed ? ` • ${syncStatus.pendingCount + syncStatus.failedCount} pendência(s) na fila` : ''}
          </p>
          <p className="text-[11px] text-amber-50 leading-snug">
            Alterações ficam salvas apenas neste dispositivo e serão sincronizadas automaticamente ao reconectar.
          </p>
        </div>
      </div>
    );
  }

  // 2. Falha real de sincronização em nuvem que deixa operações pendentes no dispositivo
  //    (detalhes técnicos de infraestrutura/cota/tamanho são enviados exclusivamente à Central de Monitoramento e ao e-mail do Administrador Geral)
  if (
    (syncStatus.lastErrorCode === 'QUOTA_EXCEEDED' || syncStatus.lastErrorCode === 'DOCUMENT_TOO_LARGE') &&
    !dismissedSyncWarning &&
    Database.isSessionAuthenticated()
  ) {
    return (
      <div
        role="alert"
        className="fixed bottom-4 right-4 z-[120] w-[calc(100%-2rem)] max-w-md bg-amber-50 text-amber-950 px-4 py-3 rounded-2xl shadow-xl border border-amber-300 flex items-start gap-3"
      >
        <div className="w-8 h-8 rounded-xl bg-amber-200/80 flex items-center justify-center shrink-0 mt-0.5">
          <AlertTriangle size={16} className="text-amber-800" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-extrabold leading-snug">
            Sincronização temporariamente pendente
            {hasPendingOrFailed ? ` (${syncStatus.pendingCount + syncStatus.failedCount} operação(ões))` : ''}
          </p>
          <p className="text-[11px] text-amber-900 leading-snug mt-0.5">
            Suas alterações continuam salvas localmente neste dispositivo. Tente sincronizar novamente em instantes.
          </p>
          <div className="flex items-center gap-2 mt-2">
            <button
              type="button"
              disabled={retryingSync}
              onClick={async () => {
                setRetryingSync(true);
                try {
                  await FirebaseSyncService.retryPendingSync();
                } finally {
                  setRetryingSync(false);
                }
              }}
              className="inline-flex items-center gap-1 text-[11px] font-bold bg-white hover:bg-amber-100 text-amber-900 border border-amber-300 px-2.5 py-1 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
              title="Tentar sincronizar agora"
            >
              <RefreshCw size={11} className={retryingSync ? 'animate-spin' : ''} />
              {retryingSync ? 'Sincronizando...' : 'Tentar sincronizar'}
            </button>
            <button
              type="button"
              onClick={() => setDismissedSyncWarning(true)}
              className="p-1 text-amber-700 hover:text-amber-950 rounded-md hover:bg-amber-100 transition-colors cursor-pointer ml-auto"
              title="Fechar aviso"
              aria-label="Fechar aviso"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 2b. Permissão negada ou sessão expirada (aviso operacional obrigatório para evitar risco de perda de dados)
  if (
    (syncStatus.lastErrorCode === 'PERMISSION_DENIED' || syncStatus.lastErrorCode === 'AUTH_REQUIRED') &&
    !dismissedSyncWarning &&
    Database.isSessionAuthenticated()
  ) {
    return (
      <div
        role="alert"
        className="fixed bottom-4 right-4 z-[120] w-[calc(100%-2rem)] max-w-md bg-rose-50 text-rose-950 px-4 py-3.5 rounded-2xl shadow-xl border border-rose-300 flex items-start gap-3"
      >
        <div className="w-8 h-8 rounded-xl bg-rose-200/80 flex items-center justify-center shrink-0 mt-0.5">
          <AlertTriangle size={16} className="text-rose-800" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-extrabold leading-snug">
            {syncStatus.lastErrorCode === 'PERMISSION_DENIED'
              ? 'Sincronização bloqueada por permissão de acesso'
              : 'Sessão de autenticação expirada'}
          </p>
          <p className="text-[11px] text-rose-800 leading-snug mt-0.5">
            {syncStatus.lastError ||
              'Suas alterações continuam salvas localmente neste dispositivo.'}
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <button
              type="button"
              disabled={retryingSync}
              onClick={async () => {
                setRetryingSync(true);
                try {
                  await FirebaseSyncService.retryPendingSync();
                } finally {
                  setRetryingSync(false);
                }
              }}
              className="inline-flex items-center gap-1 text-[11px] font-bold bg-white hover:bg-rose-100 text-rose-800 border border-rose-300 px-2.5 py-1 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
            >
              <RefreshCw size={11} className={retryingSync ? 'animate-spin' : ''} />
              {retryingSync ? 'Testando...' : 'Tentar novamente'}
            </button>
            <button
              type="button"
              onClick={() => setDismissedSyncWarning(true)}
              className="text-[11px] font-bold text-rose-700 hover:text-rose-950 px-1.5 py-1 cursor-pointer ml-auto"
            >
              Fechar
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Nota: alertas técnicos de tamanho de documento (erp_sync/comp-matriz) foram retirados
  // das telas operacionais dos clientes e redirecionados exclusivamente para a
  // Central de Monitoramento e para o e-mail do Administrador Geral.
  return null;
};
