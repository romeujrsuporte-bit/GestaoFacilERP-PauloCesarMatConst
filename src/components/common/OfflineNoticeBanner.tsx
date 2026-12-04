import React, { useEffect, useState } from 'react';
import { WifiOff, Database as DatabaseIcon, AlertTriangle, RefreshCw, ExternalLink } from 'lucide-react';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { FirebaseSyncService, FirebaseSyncStatus } from '../../services/firebaseSync';
import { FIRESTORE_QUOTA_UPGRADE_URL } from '../../services/firebase';
import { Database } from '../../services/db';

export const OfflineNoticeBanner: React.FC = () => {
  const isOnline = useOnlineStatus();
  const [syncStatus, setSyncStatus] = useState<FirebaseSyncStatus>(() => FirebaseSyncService.getStatus());
  const [dismissedSizeWarning, setDismissedSizeWarning] = useState(false);
  const [dismissedQuotaWarning, setDismissedQuotaWarning] = useState(false);
  const [retryingQuota, setRetryingQuota] = useState(false);

  useEffect(() => {
    return FirebaseSyncService.subscribe((next) => {
      setSyncStatus(next);
      if (next.lastErrorCode !== 'QUOTA_EXCEEDED') {
        setDismissedQuotaWarning(false);
      }
    });
  }, []);

  const hasPendingOrFailed = syncStatus.pendingCount > 0 || syncStatus.failedCount > 0;

  // 1. Dispositivo sem internet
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
            Alterações ficam salvas apenas neste dispositivo e serão sincronizadas automaticamente com o Firebase ao reconectar.
          </p>
        </div>
      </div>
    );
  }

  // 2. Cota diária gratuita de gravações do Firebase Firestore atingida
  if (
    syncStatus.lastErrorCode === 'QUOTA_EXCEEDED' &&
    !dismissedQuotaWarning &&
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
            Cota diária gratuita do Firebase atingida
          </p>
          <p className="text-[11px] text-rose-800 leading-snug mt-0.5">
            Suas alterações continuam salvas localmente. A cota gratuita reinicia à meia-noite (horário do Pacífico) ou pode ser ampliada no Console do Firebase.
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <a
              href={FIRESTORE_QUOTA_UPGRADE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[11px] font-bold bg-rose-700 hover:bg-rose-800 text-white px-2.5 py-1 rounded-lg transition-colors"
            >
              Ampliar plano
              <ExternalLink size={11} />
            </a>
            <button
              type="button"
              disabled={retryingQuota}
              onClick={async () => {
                setRetryingQuota(true);
                try {
                  await FirebaseSyncService.retryPendingSync();
                } finally {
                  setRetryingQuota(false);
                }
              }}
              className="inline-flex items-center gap-1 text-[11px] font-bold bg-white hover:bg-rose-100 text-rose-800 border border-rose-300 px-2.5 py-1 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
            >
              <RefreshCw size={11} className={retryingQuota ? 'animate-spin' : ''} />
              {retryingQuota ? 'Testando...' : 'Tentar novamente'}
            </button>
            <button
              type="button"
              onClick={() => setDismissedQuotaWarning(true)}
              className="text-[11px] font-bold text-rose-700 hover:text-rose-950 px-1.5 py-1 cursor-pointer ml-auto"
            >
              Fechar
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 2b. Permissão negada ou sessão Firebase expirada (não confundir com erro de internet)
  if (
    (syncStatus.lastErrorCode === 'PERMISSION_DENIED' || syncStatus.lastErrorCode === 'AUTH_REQUIRED') &&
    !dismissedQuotaWarning &&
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
              ? 'Permissão negada no Firebase Firestore'
              : 'Sessão do Firebase expirada'}
          </p>
          <p className="text-[11px] text-rose-800 leading-snug mt-0.5">
            {syncStatus.lastError ||
              'Suas alterações continuam salvas localmente neste dispositivo.'}
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <button
              type="button"
              disabled={retryingQuota}
              onClick={async () => {
                setRetryingQuota(true);
                try {
                  await FirebaseSyncService.retryPendingSync();
                } finally {
                  setRetryingQuota(false);
                }
              }}
              className="inline-flex items-center gap-1 text-[11px] font-bold bg-white hover:bg-rose-100 text-rose-800 border border-rose-300 px-2.5 py-1 rounded-lg transition-colors cursor-pointer disabled:opacity-60"
            >
              <RefreshCw size={11} className={retryingQuota ? 'animate-spin' : ''} />
              {retryingQuota ? 'Testando...' : 'Tentar novamente'}
            </button>
            <button
              type="button"
              onClick={() => setDismissedQuotaWarning(true)}
              className="text-[11px] font-bold text-rose-700 hover:text-rose-950 px-1.5 py-1 cursor-pointer ml-auto"
            >
              Fechar
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 3. Alerta preventivo para Admin/Gerente caso o documento centralizado se aproxime do limite de 1 MB
  if (
    syncStatus.documentSizeWarning &&
    !dismissedSizeWarning &&
    Database.isSessionAuthenticated() &&
    Database.isManagerOrAdminUser()
  ) {
    const kb = Math.round(syncStatus.estimatedPayloadBytes / 1024);
    return (
      <div
        role="status"
        className="fixed bottom-4 right-4 z-[115] w-[calc(100%-2rem)] max-w-md bg-amber-50 text-amber-950 px-4 py-3 rounded-2xl shadow-lg border border-amber-300 flex items-start gap-3"
      >
        <div className="w-8 h-8 rounded-xl bg-amber-200/80 flex items-center justify-center shrink-0 mt-0.5">
          <DatabaseIcon size={16} className="text-amber-800" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-extrabold leading-snug">
            Uso elevado do documento Firestore ({syncStatus.documentSizePercent}% • {kb} KB / 1024 KB)
          </p>
          <p className="text-[11px] text-amber-800 leading-snug mt-0.5">
            O banco centralizado está próximo do limite de 1 MB por documento. Planeje o arquivamento ou particionamento em subcoleções.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setDismissedSizeWarning(true)}
          className="text-xs font-bold text-amber-700 hover:text-amber-950 px-1.5 py-0.5 cursor-pointer"
        >
          OK
        </button>
      </div>
    );
  }

  return null;
};
