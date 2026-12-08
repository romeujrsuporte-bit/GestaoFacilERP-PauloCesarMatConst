import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  DatabaseBackup,
  Download,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  BackupProgressState,
  BackupStepId,
  createLocalDatabaseBackupZip,
  GeneratedBackupResult,
  triggerBackupZipDownload,
} from '../../services/firebaseBackup';
import { FirebaseSyncService, LogoutSyncFlushResult } from '../../services/firebaseSync';

interface LogoutBackupModalProps {
  isOpen: boolean;
  onCompleteLogout: () => Promise<void> | void;
  onCancel: () => void;
}

type ModalPhase = 'running' | 'success' | 'error' | 'confirm_skip';
type LogoutStepId = 'syncing' | BackupStepId;

interface LogoutProgressState {
  step: LogoutStepId;
  stepLabel: string;
  percent: number;
  detail?: string;
}

const ORDERED_STEPS: Array<{ id: LogoutStepId; label: string }> = [
  { id: 'syncing', label: 'Sincronizando alterações pendentes' },
  { id: 'preparing', label: 'Preparando backup' },
  { id: 'exporting', label: 'Exportando dados' },
  { id: 'compressing', label: 'Compactando arquivos' },
  { id: 'downloading', label: 'Preparando download' },
  { id: 'completed', label: 'Backup concluído' },
];

const ROLE_DISPLAY_LABELS: Record<string, string> = {
  admin: 'Administrador',
  gerente: 'Gerente Geral',
  financeiro: 'Financeiro',
  balconista: 'Balconista de PDV',
  vendedor_externo: 'Vendedor Externo',
};

export const LogoutBackupModal: React.FC<LogoutBackupModalProps> = ({
  isOpen,
  onCompleteLogout,
  onCancel,
}) => {
  const [phase, setPhase] = useState<ModalPhase>('running');
  const [progress, setProgress] = useState<LogoutProgressState>({
    step: 'syncing',
    stepLabel: 'Sincronizando alterações pendentes',
    percent: 5,
  });
  const [backupResult, setBackupResult] = useState<GeneratedBackupResult | null>(null);
  const [syncFlushResult, setSyncFlushResult] = useState<LogoutSyncFlushResult | null>(null);
  const [errorDetail, setErrorDetail] = useState<string>('');
  const [downloadWarning, setDownloadWarning] = useState<string>('');
  const [isLoggingOut, setIsLoggingOut] = useState<boolean>(false);

  const logoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRunIdRef = useRef<number>(0);
  const isRunningRef = useRef<boolean>(false);
  const isLoggingOutRef = useRef<boolean>(false);

  const clearLogoutTimer = () => {
    if (logoutTimerRef.current) {
      clearTimeout(logoutTimerRef.current);
      logoutTimerRef.current = null;
    }
  };

  const finishLogout = async () => {
    if (isLoggingOutRef.current) return;
    isLoggingOutRef.current = true;
    clearLogoutTimer();
    setIsLoggingOut(true);
    try {
      await onCompleteLogout();
    } finally {
      isLoggingOutRef.current = false;
      setIsLoggingOut(false);
    }
  };

  const handleManualCancel = () => {
    if (isRunningRef.current || isLoggingOutRef.current) return;
    clearLogoutTimer();
    onCancel();
  };

  const handleRedownload = () => {
    if (!backupResult) return;
    setDownloadWarning('');
    try {
      triggerBackupZipDownload(backupResult.zipBlob, backupResult.fileName);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err || '');
      setDownloadWarning(msg || 'Não foi possível reiniciar o download do arquivo ZIP.');
    }
  };

  const startBackupProcess = async () => {
    if (isRunningRef.current) return;
    isRunningRef.current = true;
    clearLogoutTimer();
    const runId = ++activeRunIdRef.current;

    setPhase('running');
    setBackupResult(null);
    setSyncFlushResult(null);
    setErrorDetail('');
    setDownloadWarning('');
    setIsLoggingOut(false);
    isLoggingOutRef.current = false;
    setProgress({
      step: 'syncing',
      stepLabel: 'Sincronizando alterações pendentes',
      percent: 6,
      detail: 'Verificando e enviando alterações pendentes ao Firebase...',
    });

    try {
      // Etapa 1: Tenta sincronizar todas as alterações pendentes (incluindo auditLogs)
      // e aguarda confirmação efetiva do Firebase ANTES de gerar o backup local.
      const flushRes = await FirebaseSyncService.flushPendingSyncBeforeLogout({
        timeoutMs: 15000,
        reason: 'pre_logout_backup',
      });
      if (activeRunIdRef.current !== runId) return;
      setSyncFlushResult(flushRes);

      setProgress({
        step: 'preparing',
        stepLabel: 'Preparando backup',
        percent: 16,
        detail: flushRes.confirmedInCloud
          ? 'Alterações confirmadas na nuvem. Gerando backup local...'
          : 'Gerando backup local preservando todas as alterações pendentes...',
      });

      // Etapa 2: Gera o backup local ZIP já refletindo o resultado real da sincronização
      const result = await createLocalDatabaseBackupZip((nextProgress: BackupProgressState) => {
        if (activeRunIdRef.current !== runId) return;
        const scaledPercent =
          nextProgress.step === 'completed'
            ? 100
            : Math.min(99, Math.max(16, Math.round(14 + nextProgress.percent * 0.86)));
        setProgress({
          step: nextProgress.step,
          stepLabel: nextProgress.stepLabel,
          percent: scaledPercent,
          detail: nextProgress.detail,
        });
      });

      if (activeRunIdRef.current !== runId) return;

      isRunningRef.current = false;
      setBackupResult(result);
      setPhase('success');

      const hasPendingOrOffline =
        result.info.sincronizacao.possuiPendenciasLocais ||
        !result.info.sincronizacao.dispositivoOnline;

      // Quando não há pendências de sincronização nem modo offline, conclui o logout
      // automaticamente após breve intervalo para visualização e processamento do download.
      // Quando há pendências locais/offline, aguarda decisão explícita do operador para que
      // o aviso de que o backup local não confirma gravação na nuvem seja lido com clareza.
      if (!hasPendingOrOffline) {
        logoutTimerRef.current = setTimeout(() => {
          if (activeRunIdRef.current !== runId) return;
          finishLogout();
        }, 2200);
      }
    } catch (err: unknown) {
      isRunningRef.current = false;
      if (activeRunIdRef.current !== runId) return;
      const msg = err instanceof Error ? err.message : String(err || '');
      setErrorDetail(msg);
      setPhase('error');
    }
  };

  useEffect(() => {
    if (isOpen) {
      startBackupProcess();
    } else {
      activeRunIdRef.current++;
      isRunningRef.current = false;
      isLoggingOutRef.current = false;
      clearLogoutTimer();
      setBackupResult(null);
      setSyncFlushResult(null);
      setErrorDetail('');
      setDownloadWarning('');
      setIsLoggingOut(false);
    }

    return () => {
      activeRunIdRef.current++;
      isRunningRef.current = false;
      clearLogoutTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  if (!isOpen) return null;

  const currentStepIndex = ORDERED_STEPS.findIndex((s) => s.id === progress.step);
  const syncInfo = backupResult?.info.sincronizacao;
  const hasPendingOrOffline = Boolean(
    syncInfo && (syncInfo.possuiPendenciasLocais || !syncInfo.dispositivoOnline)
  );
  const roleLabel =
    ROLE_DISPLAY_LABELS[backupResult?.info.operadorResponsavel.role || ''] ||
    backupResult?.info.operadorResponsavel.role ||
    'Operador';

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4">
      <div className="bg-white rounded-2xl max-w-lg w-full border border-slate-200 shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Cabeçalho */}
        <div
          className={`px-5 py-4 border-b flex items-center justify-between gap-3 ${
            phase === 'error' || phase === 'confirm_skip'
              ? 'bg-rose-50 border-rose-200'
              : phase === 'success'
              ? hasPendingOrOffline
                ? 'bg-amber-50 border-amber-200'
                : 'bg-emerald-50 border-emerald-200'
              : 'bg-slate-900 border-slate-800 text-white'
          }`}
        >
          <div className="flex items-center gap-3">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                phase === 'error' || phase === 'confirm_skip'
                  ? 'bg-rose-100 text-rose-600'
                  : phase === 'success'
                  ? hasPendingOrOffline
                    ? 'bg-amber-500 text-white'
                    : 'bg-emerald-600 text-white'
                  : 'bg-blue-600 text-white'
              }`}
            >
              {phase === 'running' && <DatabaseBackup size={20} />}
              {phase === 'success' && <CheckCircle2 size={20} />}
              {(phase === 'error' || phase === 'confirm_skip') && <AlertTriangle size={20} />}
            </div>

            <div>
              <h3
                className={`font-extrabold text-sm ${
                  phase === 'running' ? 'text-white' : 'text-slate-900'
                }`}
              >
                {phase === 'running' && 'Backup Automático antes de Sair'}
                {phase === 'success' &&
                  (hasPendingOrOffline
                    ? 'Backup Local Concluído (Com Pendências na Nuvem)'
                    : 'Backup Concluído com Sucesso')}
                {phase === 'error' && 'Falha ao Realizar o Backup'}
                {phase === 'confirm_skip' && 'Confirmar Saída sem Backup'}
              </h3>
              <p
                className={`text-[11px] font-medium ${
                  phase === 'running' ? 'text-slate-300' : 'text-slate-600'
                }`}
              >
                Gestão Fácil ERP • Backup Local Inteligente (Zero Leituras Extras)
              </p>
            </div>
          </div>

          {phase !== 'running' && !(phase === 'success' && !hasPendingOrOffline) && !isLoggingOut && (
            <button
              type="button"
              onClick={handleManualCancel}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-white/70 transition-colors cursor-pointer"
              title="Cancelar e permanecer no sistema"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Corpo */}
        <div className="p-5 space-y-4">
          {phase === 'running' && (
            <>
              <div className="bg-blue-50 border border-blue-200 rounded-xl p-3.5 text-xs text-blue-950 font-medium leading-relaxed flex items-start gap-2.5">
                <Loader2 size={18} className="text-blue-600 shrink-0 mt-0.5 animate-spin" />
                <span>
                  {progress.step === 'syncing'
                    ? 'Sincronizando alterações locais pendentes com a nuvem e aguardando confirmação do Firebase antes de gerar o backup local.'
                    : 'Preparando backup local dos dados do Gestão Fácil ERP. Aguarde enquanto geramos e baixamos o arquivo ZIP antes de encerrar sua sessão.'}
                </span>
              </div>

              {/* Barra de Progresso */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-slate-700">{progress.stepLabel}</span>
                  <span className="font-mono font-extrabold text-blue-600">{progress.percent}%</span>
                </div>
                <div className="w-full h-2.5 bg-slate-100 rounded-full overflow-hidden border border-slate-200">
                  <div
                    className="h-full bg-gradient-to-r from-blue-600 to-emerald-500 transition-all duration-200"
                    style={{ width: `${Math.max(4, Math.min(100, progress.percent))}%` }}
                  />
                </div>
                {progress.detail && (
                  <p className="text-[11px] text-slate-500 truncate">{progress.detail}</p>
                )}
              </div>

              {/* Etapas */}
              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 space-y-2">
                {ORDERED_STEPS.map((step, idx) => {
                  const isDone = idx < currentStepIndex || progress.step === 'completed';
                  const isCurrent = idx === currentStepIndex && progress.step !== 'completed';
                  return (
                    <div
                      key={step.id}
                      className={`flex items-center gap-2 text-xs ${
                        isDone
                          ? 'text-emerald-700 font-bold'
                          : isCurrent
                          ? 'text-blue-700 font-bold'
                          : 'text-slate-400 font-medium'
                      }`}
                    >
                      {isDone ? (
                        <CheckCircle2 size={14} className="text-emerald-600 shrink-0" />
                      ) : isCurrent ? (
                        <Loader2 size={14} className="text-blue-600 shrink-0 animate-spin" />
                      ) : (
                        <span className="w-3.5 h-3.5 rounded-full border border-slate-300 inline-block shrink-0" />
                      )}
                      <span>{step.label}</span>
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center gap-1.5 text-[11px] text-slate-500 justify-center pt-1">
                <ShieldCheck size={13} className="text-emerald-600" />
                <span>Exportação local em formato ZIP padrão (sem consultas extras ao Firestore).</span>
              </div>
            </>
          )}

          {phase === 'success' && (
            <>
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-4 text-xs text-emerald-950 font-semibold leading-relaxed flex items-start gap-2.5">
                <CheckCircle2 size={18} className="text-emerald-600 shrink-0 mt-0.5" />
                <span>
                  {hasPendingOrOffline
                    ? 'Backup local gerado e baixado com sucesso, incluindo todas as alterações locais pendentes deste dispositivo.'
                    : 'Backup realizado com sucesso! O arquivo de segurança foi gerado e o download foi iniciado. Sua sessão será encerrada.'}
                </span>
              </div>

              {hasPendingOrOffline && syncInfo && (
                <div className="bg-amber-50 border border-amber-300 rounded-xl p-3.5 space-y-1.5 text-xs text-amber-950">
                  <div className="flex items-center gap-2 font-extrabold text-amber-900">
                    {!syncInfo.dispositivoOnline ? (
                      <CloudOff size={15} className="text-amber-700 shrink-0" />
                    ) : (
                      <AlertTriangle size={15} className="text-amber-700 shrink-0" />
                    )}
                    <span>
                      {!syncInfo.dispositivoOnline
                        ? 'Dispositivo offline — alterações aguardando nuvem'
                        : 'Alterações locais pendentes de sincronização'}
                    </span>
                  </div>
                  <p className="leading-relaxed text-[11px]">
                    {syncInfo.operacoesPendentesFila > 0 || syncInfo.operacoesComFalhaFila > 0
                      ? `Fila local preservada: ${syncInfo.operacoesPendentesFila} operação(ões) pendente(s)${
                          syncInfo.operacoesComFalhaFila > 0
                            ? ` e ${syncInfo.operacoesComFalhaFila} com falha`
                            : ''
                        }. `
                      : ''}
                    {syncInfo.modulosPendentesSincronizacao.length > 0
                      ? `Módulos com alterações locais ainda não enviadas: ${syncInfo.modulosPendentesSincronizacao.join(', ')}. `
                      : ''}
                    Todas essas alterações foram incluídas no ZIP e a fila de sincronização <strong>não foi apagada</strong>.
                  </p>
                  {(syncInfo.ultimoErroMensagem || (syncFlushResult && !syncFlushResult.synced && syncFlushResult.message)) && (
                    <p className="text-[11px] text-amber-900/90 bg-white/70 border border-amber-200 rounded-lg px-2.5 py-1.5">
                      {syncInfo.ultimoErroMensagem || syncFlushResult?.message}
                    </p>
                  )}
                  <p className="text-[11px] font-bold text-amber-900">
                    Importante: este backup local não confirma que os dados pendentes já estão salvos na nuvem.
                  </p>
                </div>
              )}

              {downloadWarning && (
                <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 text-[11px] text-rose-800 font-medium">
                  {downloadWarning}
                </div>
              )}

              {backupResult && (
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500 font-medium flex items-center gap-1.5">
                      <Archive size={14} className="text-indigo-600" />
                      Arquivo gerado:
                    </span>
                    <span
                      className="font-mono font-bold text-slate-800 text-[11px] truncate max-w-[260px]"
                      title={backupResult.fileName}
                    >
                      {backupResult.fileName}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500 font-medium">Registros exportados:</span>
                    <span className="font-mono font-extrabold text-emerald-700">
                      {backupResult.info.totalGeralRegistros} registro(s) em{' '}
                      {backupResult.info.colecoesExportadas.length} arquivos
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500 font-medium">Escopo do backup:</span>
                    <span className="font-semibold text-slate-700 text-[11px]">
                      {backupResult.info.escopoBackup === 'completo'
                        ? `Completo (${roleLabel})`
                        : `Conforme permissões (${roleLabel})`}
                    </span>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                {backupResult && (
                  <button
                    type="button"
                    onClick={handleRedownload}
                    className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download size={14} />
                    <span>Baixar Novamente</span>
                  </button>
                )}

                <div className="flex flex-wrap items-center gap-2 ml-auto">
                  {hasPendingOrOffline && syncInfo?.dispositivoOnline && (
                    <button
                      type="button"
                      disabled={isLoggingOut}
                      onClick={startBackupProcess}
                      className="px-3 py-2 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-bold rounded-xl transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                    >
                      <RefreshCw size={14} />
                      <span>Tentar Sincronizar</span>
                    </button>
                  )}
                  {hasPendingOrOffline && (
                    <button
                      type="button"
                      disabled={isLoggingOut}
                      onClick={handleManualCancel}
                      className="px-3 py-2 border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-bold rounded-xl transition-colors cursor-pointer disabled:opacity-60"
                    >
                      Permanecer no Sistema
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={isLoggingOut}
                    onClick={finishLogout}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                  >
                    {isLoggingOut ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        <span>Encerrando Sessão...</span>
                      </>
                    ) : (
                      <>
                        <LogOut size={14} />
                        <span>Encerrar Sessão Agora</span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </>
          )}

          {phase === 'error' && (
            <>
              <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 space-y-2">
                <p className="text-xs font-bold text-rose-900 leading-relaxed">
                  Não foi possível concluir o backup local dos dados. Nenhum dado foi perdido e sua fila de sincronização permanece intacta.
                </p>
                {errorDetail && (
                  <p className="text-[11px] text-rose-700/90 font-mono break-words bg-white/70 px-2.5 py-1.5 rounded-lg border border-rose-200/80">
                    {errorDetail}
                  </p>
                )}
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handleManualCancel}
                  className="px-3.5 py-2 border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs font-bold rounded-xl transition-colors cursor-pointer"
                >
                  Cancelar
                </button>

                <button
                  type="button"
                  onClick={() => setPhase('confirm_skip')}
                  className="px-3.5 py-2 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold rounded-xl transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <LogOut size={14} />
                  <span>Sair sem realizar o backup</span>
                </button>

                <button
                  type="button"
                  onClick={startBackupProcess}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw size={14} />
                  <span>Tentar novamente</span>
                </button>
              </div>
            </>
          )}

          {phase === 'confirm_skip' && (
            <>
              <div className="bg-amber-50 border border-amber-300 rounded-xl p-4 space-y-1.5 text-xs text-amber-950">
                <p className="font-extrabold">Confirmação explícita necessária</p>
                <p className="leading-relaxed">
                  Tem certeza de que deseja encerrar sua sessão sem gerar o arquivo de backup? Nenhum arquivo ZIP de segurança será baixado nesta saída (seus dados locais e pendências de sincronização permanecerão preservados no dispositivo).
                </p>
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={isLoggingOut}
                  onClick={() => setPhase('error')}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-colors cursor-pointer"
                >
                  Voltar
                </button>

                <button
                  type="button"
                  disabled={isLoggingOut}
                  onClick={finishLogout}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-xl shadow-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {isLoggingOut ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      <span>Encerrando...</span>
                    </>
                  ) : (
                    <>
                      <LogOut size={14} />
                      <span>Confirmar Saída sem Backup</span>
                    </>
                  )}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
