import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cloud,
  CloudOff,
  Database as DatabaseIcon,
  ExternalLink,
  FileText,
  HardDrive,
  Info,
  Loader2,
  Lock,
  Mail,
  RefreshCw,
  Send,
  Server,
  ShieldAlert,
  ShieldCheck,
  XCircle,
  Clock,
  Check,
  Building2,
} from 'lucide-react';
import {
  MonitoringClient,
  MonitoringDashboardResponse,
  MonitoringSeverity,
  PlatformOwnerAuthState,
  DocumentThresholdLevel,
} from '../../services/monitoringClient';
import { toast } from '../../services/toast';

type MonitoringSubTab = 'firebase' | 'documentos' | 'sincronizacao' | 'backups' | 'saude_email';

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDateOnly(dateStr: string): string {
  const parts = dateStr.split('-');
  if (parts.length === 3) {
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }
  return dateStr;
}

function formatKb(bytes: number): string {
  const kb = bytes / 1024;
  return `${kb.toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} KB`;
}

function formatNumber(n: number): string {
  return Math.round(n || 0).toLocaleString('pt-BR');
}

function severityBadgeClass(severity: MonitoringSeverity | DocumentThresholdLevel): string {
  switch (severity) {
    case 'critico':
      return 'bg-rose-100 text-rose-800 border-rose-200';
    case 'atencao':
      return 'bg-amber-100 text-amber-800 border-amber-200';
    case 'informativo':
      return 'bg-blue-100 text-blue-800 border-blue-200';
    default:
      return 'bg-emerald-100 text-emerald-800 border-emerald-200';
  }
}

function severityLabel(severity: MonitoringSeverity | DocumentThresholdLevel): string {
  switch (severity) {
    case 'critico':
      return 'Crítico';
    case 'atencao':
      return 'Atenção';
    case 'informativo':
      return 'Informativo';
    default:
      return 'Normal';
  }
}

function syncStatusMeta(status: string): { label: string; badgeClass: string } {
  switch (status) {
    case 'connected':
      return { label: 'Conectado', badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
    case 'syncing':
      return { label: 'Sincronizando', badgeClass: 'bg-blue-100 text-blue-800 border-blue-200' };
    case 'pending':
      return { label: 'Pendente', badgeClass: 'bg-amber-100 text-amber-800 border-amber-200' };
    case 'offline':
      return { label: 'Offline', badgeClass: 'bg-slate-200 text-slate-700 border-slate-300' };
    case 'error':
      return { label: 'Falha', badgeClass: 'bg-rose-100 text-rose-800 border-rose-200' };
    default:
      return { label: status, badgeClass: 'bg-slate-100 text-slate-700 border-slate-200' };
  }
}

function emailStatusMeta(status: string): { label: string; badgeClass: string } {
  switch (status) {
    case 'sent':
      return { label: 'Enviado', badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200' };
    case 'skipped_duplicate':
      return { label: 'Deduplicado (Cooldown)', badgeClass: 'bg-slate-100 text-slate-700 border-slate-200' };
    case 'provider_not_configured':
      return { label: 'Provedor não configurado', badgeClass: 'bg-amber-100 text-amber-800 border-amber-200' };
    case 'failed':
      return { label: 'Falha no envio', badgeClass: 'bg-rose-100 text-rose-800 border-rose-200' };
    default:
      return { label: status, badgeClass: 'bg-slate-100 text-slate-700 border-slate-200' };
  }
}

export const MonitoringCenterView: React.FC = () => {
  const [authState, setAuthState] = useState<PlatformOwnerAuthState>(() =>
    MonitoringClient.getAuthState()
  );
  const [activeSubTab, setActiveSubTab] = useState<MonitoringSubTab>('firebase');
  const [selectedInstallationId, setSelectedInstallationId] = useState<string>('all');
  const [dashboard, setDashboard] = useState<MonitoringDashboardResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isSendingTestEmail, setIsSendingTestEmail] = useState<boolean>(false);
  const [ackingEventId, setAckingEventId] = useState<string | null>(null);

  useEffect(() => {
    const unsubscribe = MonitoringClient.subscribeAuth((next) => {
      setAuthState(next);
    });
    if (!MonitoringClient.getAuthState().checked) {
      void MonitoringClient.verifyPlatformOwnerAccess(false);
    }
    return unsubscribe;
  }, []);

  const loadDashboard = useCallback(
    async (installationFilter = selectedInstallationId) => {
      if (!authState.checked || !authState.authorized) return;
      setIsLoading(true);
      setLoadError(null);
      try {
        const data = await MonitoringClient.fetchDashboard(installationFilter);
        setDashboard(data);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Falha ao consultar os dados da Central de Monitoramento.';
        setLoadError(message);
      } finally {
        setIsLoading(false);
      }
    },
    [authState.checked, authState.authorized, selectedInstallationId]
  );

  useEffect(() => {
    if (authState.checked && authState.authorized) {
      void loadDashboard(selectedInstallationId);
    }
  }, [authState.checked, authState.authorized, selectedInstallationId, loadDashboard]);

  const handleAcknowledgeEvent = async (eventId: string) => {
    setAckingEventId(eventId);
    try {
      await MonitoringClient.acknowledgeHealthEvent(eventId);
      toast.success('Evento marcado como revisado.', 'Central de Monitoramento');
      await loadDashboard(selectedInstallationId);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Não foi possível confirmar a leitura do evento.'
      );
    } finally {
      setAckingEventId(null);
    }
  };

  const handleSendTestEmail = async () => {
    setIsSendingTestEmail(true);
    try {
      const result = await MonitoringClient.sendTestEmail();
      if (result.log.status === 'sent') {
        toast.success(
          `E-mail de teste enviado para ${result.config.recipient}.`,
          'Notificação Confirmada'
        );
      } else if (result.log.status === 'provider_not_configured') {
        toast.warning(
          'Teste registrado, mas nenhum provedor SMTP ou Resend está configurado no servidor.',
          'Configuração de E-mail Pendente'
        );
      } else {
        toast.error(
          result.log.errorDetail || 'Falha ao disparar o e-mail de teste.',
          'Erro no Envio de E-mail'
        );
      }
      await loadDashboard(selectedInstallationId);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Erro ao solicitar envio do e-mail de teste.'
      );
    } finally {
      setIsSendingTestEmail(false);
    }
  };

  const highestDoc = useMemo(() => {
    if (!dashboard || dashboard.documentMonitoring.documents.length === 0) return null;
    return dashboard.documentMonitoring.documents[0];
  }, [dashboard]);

  // Estado de verificação de permissão no backend
  if (!authState.checked || authState.checking) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-10 flex flex-col items-center justify-center text-center shadow-xs">
        <Loader2 size={28} className="text-blue-600 animate-spin mb-3" />
        <h3 className="text-sm font-bold text-slate-800">
          Validando autorização exclusiva do Administrador Geral...
        </h3>
        <p className="text-xs text-slate-500 mt-1">
          A autenticação está sendo verificada diretamente no servidor com assinatura criptográfica.
        </p>
      </div>
    );
  }

  // Bloqueio defensivo absoluto caso o backend não autorize
  if (!authState.authorized) {
    return (
      <div className="bg-white rounded-2xl border border-rose-200 p-10 flex flex-col items-center justify-center text-center shadow-xs">
        <div className="w-14 h-14 rounded-2xl bg-rose-50 text-rose-600 border border-rose-200 flex items-center justify-center mb-3">
          <Lock size={26} />
        </div>
        <h3 className="text-base font-bold text-slate-800">
          Acesso Exclusivo do Administrador Geral da Plataforma
        </h3>
        <p className="text-xs text-slate-600 max-w-md mt-1.5 leading-relaxed">
          Esta Central de Monitoramento é restrita ao proprietário do Gestão Fácil ERP e validada
          exclusivamente no servidor. Perfis operacionais e administradores de empresas clientes não
          possuem autorização de acesso.
        </p>
      </div>
    );
  }

  const freeRef = dashboard?.firebaseProject.freeTierReference;
  const todayUsage = dashboard?.firebaseUsage.today;

  const readsPct =
    freeRef && todayUsage ? Math.min(100, (todayUsage.reads / freeRef.dailyReads) * 100) : 0;
  const writesStdPct =
    freeRef && todayUsage
      ? Math.min(100, (todayUsage.writes / freeRef.dailyWritesStandard) * 100)
      : 0;
  const deletesPct =
    freeRef && todayUsage ? Math.min(100, (todayUsage.deletes / freeRef.dailyDeletes) * 100) : 0;

  return (
    <div className="space-y-4">
      {/* Cabeçalho da Central de Monitoramento */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-4 sm:p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-9 h-9 rounded-xl bg-slate-900 text-emerald-400 flex items-center justify-center shadow-xs shrink-0">
                <Activity size={19} />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-bold text-slate-900">
                    Central de Monitoramento Administrativo
                  </h3>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200 text-[11px] font-bold">
                    <ShieldCheck size={12} />
                    Exclusivo Administrador Geral
                  </span>
                </div>
                <p className="text-xs text-slate-500">
                  Acompanhamento técnico de Firebase/Firestore, documentos, sincronização, backups e
                  alertas exclusivos para{' '}
                  <span className="font-semibold text-slate-700">
                    {dashboard?.ownerEmail || authState.email}
                  </span>
                  .
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Seletor de Instalação / Empresa (compatível com futuras implantações multi-cliente) */}
            <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5">
              <Building2 size={14} className="text-slate-500 shrink-0" />
              <select
                value={selectedInstallationId}
                onChange={(e) => setSelectedInstallationId(e.target.value)}
                aria-label="Filtrar por empresa ou instalação"
                className="bg-transparent text-xs font-semibold text-slate-700 outline-none cursor-pointer max-w-[240px]"
              >
                <option value="all">
                  Todas as Instalações ({dashboard?.installations.length || 0})
                </option>
                {(dashboard?.installations || []).map((inst) => (
                  <option key={inst.installationId} value={inst.installationId}>
                    {inst.companyTradeName || inst.companyName} •{' '}
                    {inst.installationMode === 'local' ? 'Local' : 'Cloud'}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={() => void loadDashboard(selectedInstallationId)}
              disabled={isLoading}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
            >
              <RefreshCw size={13} className={isLoading ? 'animate-spin' : ''} />
              <span>{isLoading ? 'Atualizando...' : 'Atualizar'}</span>
            </button>
          </div>
        </div>

        {/* Metadados da Instância / Projeto Firebase */}
        {dashboard && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 pt-1">
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center justify-between">
                <span>Documento Principal</span>
                <FileText size={13} className="text-slate-400" />
              </div>
              {highestDoc ? (
                <>
                  <div className="mt-1 flex items-baseline justify-between gap-2">
                    <span className="text-lg font-black text-slate-900 tabular-nums">
                      {highestDoc.currentPercent.toFixed(1)}%
                    </span>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${severityBadgeClass(
                        highestDoc.currentLevel
                      )}`}
                    >
                      {severityLabel(highestDoc.currentLevel)}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5 truncate" title={highestDoc.documentPath}>
                    {formatKb(highestDoc.currentBytes)} / 1.024 KB • {highestDoc.documentPath}
                  </div>
                </>
              ) : (
                <div className="mt-1 text-xs text-slate-500">Aguardando primeira medição</div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center justify-between">
                <span>Sincronização</span>
                <Cloud size={13} className="text-slate-400" />
              </div>
              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span className="text-lg font-black text-slate-900 tabular-nums">
                  {dashboard.syncMonitoring.totals.pendingOperations} pend.
                </span>
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                    dashboard.syncMonitoring.totals.failedOperations > 0
                      ? 'bg-rose-100 text-rose-800 border-rose-200'
                      : dashboard.syncMonitoring.totals.pendingOperations > 0
                      ? 'bg-amber-100 text-amber-800 border-amber-200'
                      : 'bg-emerald-100 text-emerald-800 border-emerald-200'
                  }`}
                >
                  {dashboard.syncMonitoring.totals.failedOperations > 0
                    ? `${dashboard.syncMonitoring.totals.failedOperations} falha(s)`
                    : dashboard.syncMonitoring.totals.pendingOperations > 0
                    ? 'Aguardando envio'
                    : 'Estável'}
                </span>
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                {dashboard.syncMonitoring.totals.retryAttempts} tentativa(s) •{' '}
                {dashboard.syncMonitoring.totals.communicationErrorsCount} erro(s) de rede
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center justify-between">
                <span>Backups</span>
                <HardDrive size={13} className="text-slate-400" />
              </div>
              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span className="text-lg font-black text-slate-900 tabular-nums">
                  {dashboard.backupMonitoring.totalExecuted} exec.
                </span>
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                    dashboard.backupMonitoring.recoveryStatus.level === 'critico'
                      ? 'bg-rose-100 text-rose-800 border-rose-200'
                      : dashboard.backupMonitoring.recoveryStatus.level === 'atencao'
                      ? 'bg-amber-100 text-amber-800 border-amber-200'
                      : 'bg-emerald-100 text-emerald-800 border-emerald-200'
                  }`}
                >
                  {dashboard.backupMonitoring.recoveryStatus.level === 'saudavel'
                    ? 'Pronto'
                    : dashboard.backupMonitoring.recoveryStatus.level === 'atencao'
                    ? 'Atenção'
                    : 'Crítico'}
                </span>
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5 truncate">
                Último:{' '}
                {dashboard.backupMonitoring.latestBackup
                  ? formatDateTime(dashboard.backupMonitoring.latestBackup.timestamp)
                  : 'Nenhum registrado'}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
              <div className="text-[11px] font-semibold text-slate-500 flex items-center justify-between">
                <span>Saúde & Alertas</span>
                <ShieldAlert size={13} className="text-slate-400" />
              </div>
              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span className="text-lg font-black text-slate-900 tabular-nums">
                  {dashboard.systemHealth.unacknowledgedCount} aberto(s)
                </span>
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md border ${
                    dashboard.systemHealth.criticalOpenCount > 0
                      ? 'bg-rose-100 text-rose-800 border-rose-200'
                      : dashboard.systemHealth.unacknowledgedCount > 0
                      ? 'bg-amber-100 text-amber-800 border-amber-200'
                      : 'bg-emerald-100 text-emerald-800 border-emerald-200'
                  }`}
                >
                  {dashboard.systemHealth.criticalOpenCount > 0
                    ? `${dashboard.systemHealth.criticalOpenCount} crítico(s)`
                    : 'Sob controle'}
                </span>
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                E-mail:{' '}
                {dashboard.emailNotifications.config.configured
                  ? `Ativo (${dashboard.emailNotifications.config.provider.toUpperCase()})`
                  : 'Provedor não configurado'}
              </div>
            </div>
          </div>
        )}

        {/* Sub-abas das 5 Áreas da Central */}
        <div className="flex flex-wrap gap-1 bg-slate-100 p-1 rounded-xl text-xs font-bold">
          <button
            type="button"
            onClick={() => setActiveSubTab('firebase')}
            className={`px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'firebase'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <DatabaseIcon size={14} />
            <span>A. Firebase & Firestore</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveSubTab('documentos')}
            className={`px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'documentos'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <FileText size={14} />
            <span>B. Documentos (1 MB)</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveSubTab('sincronizacao')}
            className={`px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'sincronizacao'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Cloud size={14} />
            <span>C. Sincronização</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveSubTab('backups')}
            className={`px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'backups'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <HardDrive size={14} />
            <span>D. Backups</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveSubTab('saude_email')}
            className={`px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer ${
              activeSubTab === 'saude_email'
                ? 'bg-white text-blue-700 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Mail size={14} />
            <span>E. Saúde & E-mail</span>
            {dashboard && dashboard.systemHealth.unacknowledgedCount > 0 && (
              <span className="ml-0.5 px-1.5 py-0.2 rounded-md bg-rose-600 text-white text-[10px] font-black">
                {dashboard.systemHealth.unacknowledgedCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Erro de carregamento */}
      {loadError && (
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 flex items-start gap-3 text-rose-800">
          <AlertTriangle size={18} className="shrink-0 mt-0.5" />
          <div className="text-xs">
            <div className="font-bold">Não foi possível carregar os dados da Central</div>
            <p className="mt-0.5">{loadError}</p>
          </div>
        </div>
      )}

      {!dashboard && isLoading && (
        <div className="bg-white rounded-2xl border border-slate-200 p-10 flex flex-col items-center justify-center text-slate-500">
          <Loader2 size={24} className="animate-spin text-blue-600 mb-2" />
          <span className="text-xs font-semibold">Consultando telemetria do servidor...</span>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA A: FIREBASE E FIRESTORE                                          */}
      {/* ===================================================================== */}
      {dashboard && activeSubTab === 'firebase' && (
        <div className="space-y-4">
          {/* Aviso obrigatório de transparência de origem de dados */}
          <div className="bg-blue-50/80 border border-blue-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <Info size={18} className="text-blue-700 shrink-0 mt-0.5" />
              <div className="text-xs text-blue-950 space-y-1">
                <div className="font-bold">
                  Transparência de Medição • Projeto: {dashboard.firebaseProject.projectId || '—'} •
                  Banco: {dashboard.firebaseProject.databaseId || '—'}
                </div>
                <p className="text-blue-900/90 leading-relaxed">
                  {dashboard.firebaseProject.dataSourceTransparency.limitationNotice}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {dashboard.firebaseProject.consoleUsageUrl && (
                <a
                  href={dashboard.firebaseProject.consoleUsageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-blue-200 text-blue-800 hover:bg-blue-100 text-[11px] font-bold transition-colors"
                >
                  <span>Uso Oficial Firebase</span>
                  <ExternalLink size={12} />
                </a>
              )}
              {dashboard.firebaseProject.consoleBillingUrl && (
                <a
                  href={dashboard.firebaseProject.consoleBillingUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white border border-blue-200 text-blue-800 hover:bg-blue-100 text-[11px] font-bold transition-colors"
                >
                  <span>Faturamento Blaze</span>
                  <ExternalLink size={12} />
                </a>
              )}
            </div>
          </div>

          {/* Consumo Observado Hoje vs Referência Gratuita */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
              <div>
                <h4 className="text-sm font-bold text-slate-800">
                  Operações Observadas pelo ERP Hoje ({formatDateOnly(dashboard.firebaseUsage.today.date)})
                </h4>
                <p className="text-xs text-slate-500">
                  Comparativo com os limites diários de referência da camada gratuita do Cloud Firestore.
                </p>
              </div>
              <span className="text-[11px] font-semibold text-slate-500 flex items-center gap-1">
                <Clock size={12} />
                Última atualização: {formatDateTime(dashboard.firebaseUsage.today.lastUpdatedAt)}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
              {/* Leituras */}
              <div className="rounded-xl border border-slate-200 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-600">Leituras (Reads)</span>
                  {dashboard.firebaseUsage.exceedsFreeTierReference.reads && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                      Acima da ref. gratuita
                    </span>
                  )}
                </div>
                <div className="text-2xl font-black text-slate-900 tabular-nums">
                  {formatNumber(dashboard.firebaseUsage.today.reads)}
                </div>
                <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      readsPct >= 90 ? 'bg-rose-500' : readsPct >= 70 ? 'bg-amber-500' : 'bg-blue-600'
                    }`}
                    style={{ width: `${readsPct}%` }}
                  />
                </div>
                <div className="text-[11px] text-slate-500">
                  Ref. gratuita: {formatNumber(dashboard.firebaseProject.freeTierReference.dailyReads)}/dia
                </div>
              </div>

              {/* Gravações */}
              <div className="rounded-xl border border-slate-200 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-600">Gravações (Writes)</span>
                  {dashboard.firebaseUsage.exceedsFreeTierReference.writesStandard && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                      Acima da ref. gratuita
                    </span>
                  )}
                </div>
                <div className="text-2xl font-black text-slate-900 tabular-nums">
                  {formatNumber(dashboard.firebaseUsage.today.writes)}
                </div>
                <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      writesStdPct >= 90
                        ? 'bg-rose-500'
                        : writesStdPct >= 70
                        ? 'bg-amber-500'
                        : 'bg-emerald-600'
                    }`}
                    style={{ width: `${writesStdPct}%` }}
                  />
                </div>
                <div className="text-[11px] text-slate-500">
                  Ref. gratuita: {formatNumber(dashboard.firebaseProject.freeTierReference.dailyWritesStandard)}/dia (Std)
                </div>
              </div>

              {/* Exclusões */}
              <div className="rounded-xl border border-slate-200 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-600">Exclusões (Deletes)</span>
                  {dashboard.firebaseUsage.exceedsFreeTierReference.deletes && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                      Acima da ref. gratuita
                    </span>
                  )}
                </div>
                <div className="text-2xl font-black text-slate-900 tabular-nums">
                  {formatNumber(dashboard.firebaseUsage.today.deletes)}
                </div>
                <div className="h-2 w-full rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      deletesPct >= 90 ? 'bg-rose-500' : deletesPct >= 70 ? 'bg-amber-500' : 'bg-indigo-600'
                    }`}
                    style={{ width: `${deletesPct}%` }}
                  />
                </div>
                <div className="text-[11px] text-slate-500">
                  Ref. gratuita: {formatNumber(dashboard.firebaseProject.freeTierReference.dailyDeletes)}/dia
                </div>
              </div>

              {/* Atualizações em Tempo Real */}
              <div className="rounded-xl border border-slate-200 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-600">Snapshots Realtime</span>
                  <span className="text-[10px] font-semibold text-slate-500">onSnapshot</span>
                </div>
                <div className="text-2xl font-black text-slate-900 tabular-nums">
                  {formatNumber(dashboard.firebaseUsage.today.realtimeUpdates)}
                </div>
                <p className="text-[11px] text-slate-500 leading-snug pt-1">
                  Recebimentos em tempo real do documento sincronizado nas estações conectadas hoje.
                </p>
              </div>
            </div>
          </div>

          {/* Histórico Diário de Consumo */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
            <div>
              <h4 className="text-sm font-bold text-slate-800">Histórico Diário de Operações Observadas</h4>
              <p className="text-xs text-slate-500">
                Consolidado diário registrado pelo ERP (até 90 dias retidos no servidor de monitoramento).
              </p>
            </div>
            {dashboard.firebaseUsage.history.length === 0 ? (
              <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl p-4">
                Nenhuma operação registrada para o filtro selecionado até o momento.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2.5 font-bold">Data</th>
                      <th className="px-3 py-2.5 font-bold text-right">Leituras</th>
                      <th className="px-3 py-2.5 font-bold text-right">Gravações</th>
                      <th className="px-3 py-2.5 font-bold text-right">Exclusões</th>
                      <th className="px-3 py-2.5 font-bold text-right">Realtime</th>
                      <th className="px-3 py-2.5 font-bold">Ref. Camada Gratuita</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dashboard.firebaseUsage.history.slice(0, 30).map((row) => {
                      const exceeded =
                        row.reads > dashboard.firebaseProject.freeTierReference.dailyReads ||
                        row.writes > dashboard.firebaseProject.freeTierReference.dailyWritesStandard ||
                        row.deletes > dashboard.firebaseProject.freeTierReference.dailyDeletes;
                      return (
                        <tr key={row.date} className="hover:bg-slate-50/70">
                          <td className="px-3 py-2 font-semibold text-slate-800">
                            {formatDateOnly(row.date)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                            {formatNumber(row.reads)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                            {formatNumber(row.writes)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                            {formatNumber(row.deletes)}
                          </td>
                          <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                            {formatNumber(row.realtimeUpdates)}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={`inline-flex px-2 py-0.5 rounded-md border text-[10px] font-bold ${
                                exceeded
                                  ? 'bg-amber-100 text-amber-800 border-amber-200'
                                  : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              }`}
                            >
                              {exceeded ? 'Excesso sobre ref. gratuita' : 'Dentro da ref. gratuita'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA B: MONITORAMENTO DE DOCUMENTOS (1 MB / erp_sync/comp-matriz)     */}
      {/* ===================================================================== */}
      {dashboard && activeSubTab === 'documentos' && (
        <div className="space-y-4">
          <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 flex items-start gap-2.5 text-xs text-slate-700">
            <ShieldCheck size={17} className="text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <span className="font-bold text-slate-900">Monitoramento 100% passivo e seguro:</span>{' '}
              este painel apenas observa o tamanho dos documentos do Firestore e dispara alertas
              preventivos por e-mail ao Administrador Geral nos patamares de{' '}
              <strong>70% (Informativo)</strong>, <strong>85% (Atenção)</strong> e{' '}
              <strong>95% (Crítico)</strong> do limite de 1 MiB (1.024 KB). Nenhum dado é apagado,
              alterado ou compactado automaticamente.
            </div>
          </div>

          {dashboard.documentMonitoring.documents.length === 0 ? (
            <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-xs text-slate-500">
              Nenhuma medição de documento registrada ainda para o filtro selecionado. Assim que o
              ERP sincronizar com o Firestore, as medições aparecerão aqui automaticamente.
            </div>
          ) : (
            dashboard.documentMonitoring.documents.map((doc) => (
              <div
                key={`${doc.installationId}::${doc.documentPath}`}
                className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h4 className="text-sm font-bold text-slate-900 font-mono">
                        {doc.documentPath}
                      </h4>
                      <span
                        className={`text-[11px] font-bold px-2 py-0.5 rounded-md border ${severityBadgeClass(
                          doc.currentLevel
                        )}`}
                      >
                        {severityLabel(doc.currentLevel)} • {doc.currentPercent.toFixed(1)}%
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Empresa: <strong className="text-slate-700">{doc.companyName}</strong> •
                      Última medição: {formatDateTime(doc.lastMeasuredAt)}
                    </p>
                  </div>
                  <div className="text-right">
                    <div className="text-lg font-black text-slate-900 tabular-nums">
                      {formatKb(doc.currentBytes)}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Limite Firestore: 1.024,0 KB (1 MiB)
                    </div>
                  </div>
                </div>

                {/* Barra de Progresso com Marcadores de 70%, 85%, 95% */}
                <div className="space-y-1.5">
                  <div className="relative h-4 w-full rounded-full bg-slate-100 overflow-hidden border border-slate-200">
                    <div
                      className={`h-full transition-all duration-300 ${
                        doc.currentPercent >= 95
                          ? 'bg-rose-600'
                          : doc.currentPercent >= 85
                          ? 'bg-amber-500'
                          : doc.currentPercent >= 70
                          ? 'bg-blue-600'
                          : 'bg-emerald-500'
                      }`}
                      style={{ width: `${Math.min(100, doc.currentPercent)}%` }}
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-blue-700/70"
                      style={{ left: '70%' }}
                      title="70% — Alerta Informativo"
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-amber-700/80"
                      style={{ left: '85%' }}
                      title="85% — Alerta de Atenção"
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-rose-800/90"
                      style={{ left: '95%' }}
                      title="95% — Alerta Crítico"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between text-[11px] text-slate-500 gap-2">
                    <span>0%</span>
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="text-blue-700 font-semibold">70%: Informativo</span>
                      <span className="text-amber-700 font-semibold">85%: Atenção</span>
                      <span className="text-rose-700 font-semibold">95%: Crítico</span>
                    </div>
                    <span>100% (1 MiB)</span>
                  </div>
                </div>

                {/* Composição por Coleção/Estrutura + Histórico de Evolução */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-1">
                  {/* Maiores Consumidores */}
                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <div className="bg-slate-50 px-3.5 py-2 border-b border-slate-200 text-xs font-bold text-slate-700">
                      Principais Estruturas no Documento
                    </div>
                    {doc.collectionBreakdown.length === 0 ? (
                      <div className="p-3.5 text-xs text-slate-500">
                        Detalhamento por estrutura indisponível nesta medição.
                      </div>
                    ) : (
                      <table className="w-full text-xs text-left">
                        <thead className="bg-slate-50/50 text-slate-500 border-b border-slate-100">
                          <tr>
                            <th className="px-3 py-2 font-semibold">Coleção / Campo</th>
                            <th className="px-3 py-2 font-semibold text-right">Itens</th>
                            <th className="px-3 py-2 font-semibold text-right">Tamanho</th>
                            <th className="px-3 py-2 font-semibold text-right">% Doc</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {doc.collectionBreakdown.map((item) => (
                            <tr key={item.key}>
                              <td className="px-3 py-1.5 font-mono text-[11px] font-semibold text-slate-800">
                                {item.key}
                              </td>
                              <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">
                                {formatNumber(item.count)}
                              </td>
                              <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-slate-800">
                                {formatKb(item.bytes)}
                              </td>
                              <td className="px-3 py-1.5 text-right tabular-nums text-slate-600">
                                {item.percentOfDoc.toFixed(1)}%
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>

                  {/* Evolução Histórica */}
                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <div className="bg-slate-50 px-3.5 py-2 border-b border-slate-200 text-xs font-bold text-slate-700">
                      Evolução Histórica do Tamanho (Últimas Medições)
                    </div>
                    {doc.history.length === 0 ? (
                      <div className="p-3.5 text-xs text-slate-500">Sem histórico acumulado ainda.</div>
                    ) : (
                      <div className="max-h-64 overflow-y-auto">
                        <table className="w-full text-xs text-left">
                          <thead className="bg-slate-50/50 text-slate-500 border-b border-slate-100 sticky top-0">
                            <tr>
                              <th className="px-3 py-2 font-semibold">Data / Hora</th>
                              <th className="px-3 py-2 font-semibold text-right">Tamanho</th>
                              <th className="px-3 py-2 font-semibold text-right">Uso</th>
                              <th className="px-3 py-2 font-semibold">Nível</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {[...doc.history]
                              .reverse()
                              .slice(0, 25)
                              .map((point, idx) => (
                                <tr key={`${point.timestamp}-${idx}`}>
                                  <td className="px-3 py-1.5 text-slate-600">
                                    {formatDateTime(point.timestamp)}
                                  </td>
                                  <td className="px-3 py-1.5 text-right tabular-nums font-semibold text-slate-800">
                                    {formatKb(point.bytes)}
                                  </td>
                                  <td className="px-3 py-1.5 text-right tabular-nums text-slate-700">
                                    {point.percent.toFixed(1)}%
                                  </td>
                                  <td className="px-3 py-1.5">
                                    <span
                                      className={`inline-flex px-1.5 py-0.5 rounded border text-[10px] font-bold ${severityBadgeClass(
                                        point.level
                                      )}`}
                                    >
                                      {severityLabel(point.level)}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA C: SINCRONIZAÇÃO                                                 */}
      {/* ===================================================================== */}
      {dashboard && activeSubTab === 'sincronizacao' && (
        <div className="space-y-4">
          {/* Status por Instalação / Empresa */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
            <div>
              <h4 className="text-sm font-bold text-slate-800">
                Status Atual da Sincronização por Instalação
              </h4>
              <p className="text-xs text-slate-500">
                Visão em tempo real de operações pendentes, falhas, reenvios e comunicação com o Firestore.
              </p>
            </div>

            {dashboard.syncMonitoring.snapshots.length === 0 ? (
              <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl p-4">
                Nenhum estado de sincronização reportado ainda para o filtro selecionado.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2.5 font-bold">Empresa / Instalação</th>
                      <th className="px-3 py-2.5 font-bold">Status</th>
                      <th className="px-3 py-2.5 font-bold text-right">Pendentes</th>
                      <th className="px-3 py-2.5 font-bold text-right">Falhas</th>
                      <th className="px-3 py-2.5 font-bold text-right">Tentativas</th>
                      <th className="px-3 py-2.5 font-bold">Última Sincronização</th>
                      <th className="px-3 py-2.5 font-bold">Último Erro</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dashboard.syncMonitoring.snapshots.map((snap) => {
                      const meta = syncStatusMeta(snap.status);
                      return (
                        <tr key={snap.installationId} className="hover:bg-slate-50/70">
                          <td className="px-3 py-2.5">
                            <div className="font-bold text-slate-800">{snap.companyName}</div>
                            <div className="text-[10px] font-mono text-slate-500">
                              {snap.installationId}
                            </div>
                          </td>
                          <td className="px-3 py-2.5">
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-bold ${meta.badgeClass}`}
                            >
                              {snap.isOnline ? <Cloud size={11} /> : <CloudOff size={11} />}
                              {meta.label}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums font-bold text-slate-800">
                            {snap.pendingCount}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums font-bold text-rose-700">
                            {snap.failedCount}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-slate-700">
                            {snap.retryAttemptsTotal}
                          </td>
                          <td className="px-3 py-2.5 text-slate-600">
                            <div>{formatDateTime(snap.lastSyncAt)}</div>
                            {snap.lastAttemptAt && (
                              <div className="text-[10px] text-slate-400">
                                Tentativa: {formatDateTime(snap.lastAttemptAt)}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 max-w-xs">
                            {snap.lastErrorMessage ? (
                              <div className="text-rose-700 text-[11px] leading-snug">
                                {snap.lastErrorCode && (
                                  <span className="font-mono font-bold mr-1">
                                    [{snap.lastErrorCode}]
                                  </span>
                                )}
                                {snap.lastErrorMessage}
                              </div>
                            ) : (
                              <span className="text-emerald-700 font-semibold">Sem erros</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Eventos Recentes de Sincronização */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
            <div>
              <h4 className="text-sm font-bold text-slate-800">
                Log Recente de Eventos de Sincronização e Comunicação
              </h4>
              <p className="text-xs text-slate-500">
                Registro de falhas de envio, reenvios automáticos, indisponibilidade de rede e erros de gravação.
              </p>
            </div>
            {dashboard.syncMonitoring.recentEvents.length === 0 ? (
              <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl p-4">
                Nenhum evento de sincronização registrado ainda.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-200 rounded-xl max-h-96 overflow-y-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200 sticky top-0">
                    <tr>
                      <th className="px-3 py-2 font-bold">Data / Hora</th>
                      <th className="px-3 py-2 font-bold">Empresa</th>
                      <th className="px-3 py-2 font-bold">Tipo</th>
                      <th className="px-3 py-2 font-bold">Severidade</th>
                      <th className="px-3 py-2 font-bold">Detalhes</th>
                      <th className="px-3 py-2 font-bold text-right">Pend.</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dashboard.syncMonitoring.recentEvents.slice(0, 60).map((ev) => (
                      <tr key={ev.id} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2 text-slate-600 whitespace-nowrap">
                          {formatDateTime(ev.timestamp)}
                        </td>
                        <td className="px-3 py-2 font-semibold text-slate-800">{ev.companyName}</td>
                        <td className="px-3 py-2 font-mono text-[11px] text-slate-700">
                          {ev.eventType}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded border text-[10px] font-bold ${severityBadgeClass(
                              ev.severity
                            )}`}
                          >
                            {severityLabel(ev.severity)}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-slate-700">
                          {ev.errorCode && (
                            <span className="font-mono font-bold text-rose-700 mr-1">
                              [{ev.errorCode}]
                            </span>
                          )}
                          {ev.message}
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-600">
                          {ev.pendingCount}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA D: BACKUPS                                                       */}
      {/* ===================================================================== */}
      {dashboard && activeSubTab === 'backups' && (
        <div className="space-y-4">
          {/* Status de Prontidão para Recuperação */}
          <div
            className={`rounded-2xl border p-4 flex items-start gap-3 ${
              dashboard.backupMonitoring.recoveryStatus.level === 'critico'
                ? 'bg-rose-50 border-rose-200 text-rose-900'
                : dashboard.backupMonitoring.recoveryStatus.level === 'atencao'
                ? 'bg-amber-50 border-amber-200 text-amber-900'
                : 'bg-emerald-50 border-emerald-200 text-emerald-900'
            }`}
          >
            {dashboard.backupMonitoring.recoveryStatus.level === 'saudavel' ? (
              <CheckCircle2 size={20} className="shrink-0 mt-0.5 text-emerald-600" />
            ) : (
              <AlertTriangle size={20} className="shrink-0 mt-0.5" />
            )}
            <div className="text-xs space-y-1">
              <div className="font-bold text-sm">
                Prontidão para Recuperação:{' '}
                {dashboard.backupMonitoring.recoveryStatus.level === 'saudavel'
                  ? 'Saudável'
                  : dashboard.backupMonitoring.recoveryStatus.level === 'atencao'
                  ? 'Atenção Recomendada'
                  : 'Intervenção Necessária'}
              </div>
              <p>{dashboard.backupMonitoring.recoveryStatus.summary}</p>
              <p className="opacity-80">
                A lógica atual de geração e restauração de backups do Gestão Fácil permanece
                integralmente preservada; este painel apenas registra os eventos executados.
              </p>
            </div>
          </div>

          {/* Cards de Resumo de Backups */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <div className="text-[11px] font-bold text-slate-500">Último Backup Executado</div>
              {dashboard.backupMonitoring.latestBackup ? (
                <div className="mt-1.5 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-black text-slate-900">
                      {formatDateTime(dashboard.backupMonitoring.latestBackup.timestamp)}
                    </span>
                    <span
                      className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                        dashboard.backupMonitoring.latestBackup.status === 'sucesso'
                          ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                          : 'bg-rose-100 text-rose-800 border-rose-200'
                      }`}
                    >
                      {dashboard.backupMonitoring.latestBackup.status === 'sucesso'
                        ? 'Sucesso'
                        : 'Falha'}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-600 truncate">
                    {dashboard.backupMonitoring.latestBackup.fileName ||
                      (dashboard.backupMonitoring.latestBackup.backupType === 'remote_firestore'
                        ? 'Backup Remoto (Nuvem Firestore)'
                        : 'Backup Local (ZIP)')}
                  </div>
                </div>
              ) : (
                <div className="mt-1.5 text-xs text-slate-500">Nenhum backup registrado ainda.</div>
              )}
            </div>

            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <div className="text-[11px] font-bold text-slate-500">Último Backup Bem-Sucedido</div>
              {dashboard.backupMonitoring.latestSuccessfulBackup ? (
                <div className="mt-1.5 space-y-1">
                  <div className="text-sm font-black text-emerald-800">
                    {formatDateTime(dashboard.backupMonitoring.latestSuccessfulBackup.timestamp)}
                  </div>
                  <div className="text-[11px] text-slate-600">
                    {formatNumber(dashboard.backupMonitoring.latestSuccessfulBackup.totalRecords)}{' '}
                    registros •{' '}
                    {dashboard.backupMonitoring.latestSuccessfulBackup.confirmedInCloud
                      ? 'Confirmado na nuvem'
                      : 'Origem local'}
                  </div>
                </div>
              ) : (
                <div className="mt-1.5 text-xs text-slate-500">Sem confirmação bem-sucedida.</div>
              )}
            </div>

            <div className="bg-white rounded-xl border border-slate-200 p-4">
              <div className="text-[11px] font-bold text-slate-500">Total & Falhas Registradas</div>
              <div className="mt-1.5 flex items-baseline gap-4">
                <div>
                  <span className="text-2xl font-black text-slate-900 tabular-nums">
                    {dashboard.backupMonitoring.totalExecuted}
                  </span>
                  <span className="text-xs text-slate-500 ml-1">executado(s)</span>
                </div>
                <div>
                  <span
                    className={`text-2xl font-black tabular-nums ${
                      dashboard.backupMonitoring.failureCount > 0
                        ? 'text-rose-700'
                        : 'text-emerald-700'
                    }`}
                  >
                    {dashboard.backupMonitoring.failureCount}
                  </span>
                  <span className="text-xs text-slate-500 ml-1">falha(s)</span>
                </div>
              </div>
            </div>
          </div>

          {/* Histórico de Backups */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
            <div>
              <h4 className="text-sm font-bold text-slate-800">Histórico de Execuções de Backup</h4>
              <p className="text-xs text-slate-500">
                Auditoria de backups locais (ZIP) e backups remotos do Firestore.
              </p>
            </div>
            {dashboard.backupMonitoring.history.length === 0 ? (
              <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl p-4">
                Nenhum backup executado desde a ativação da Central de Monitoramento.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2.5 font-bold">Data / Hora</th>
                      <th className="px-3 py-2.5 font-bold">Empresa</th>
                      <th className="px-3 py-2.5 font-bold">Tipo</th>
                      <th className="px-3 py-2.5 font-bold">Resultado</th>
                      <th className="px-3 py-2.5 font-bold text-right">Registros</th>
                      <th className="px-3 py-2.5 font-bold">Operador / Detalhes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dashboard.backupMonitoring.history.map((bk) => (
                      <tr key={bk.id} className="hover:bg-slate-50/70">
                        <td className="px-3 py-2 whitespace-nowrap text-slate-600">
                          {formatDateTime(bk.timestamp)}
                        </td>
                        <td className="px-3 py-2 font-semibold text-slate-800">{bk.companyName}</td>
                        <td className="px-3 py-2 text-slate-700">
                          {bk.backupType === 'remote_firestore' ? 'Nuvem (Firestore)' : 'Local (ZIP)'}
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-bold ${
                              bk.status === 'sucesso'
                                ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                                : 'bg-rose-100 text-rose-800 border-rose-200'
                            }`}
                          >
                            {bk.status === 'sucesso' ? (
                              <CheckCircle2 size={11} />
                            ) : (
                              <XCircle size={11} />
                            )}
                            {bk.status === 'sucesso' ? 'Sucesso' : 'Falha'}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                          {formatNumber(bk.totalRecords)}
                        </td>
                        <td className="px-3 py-2 text-slate-600">
                          <div className="font-medium text-slate-800">
                            {bk.fileName || '—'}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {bk.operatorName ? `Por ${bk.operatorName}` : 'Sistema'}
                            {bk.confirmedInCloud ? ' • Confirmado na nuvem' : ''}
                            {bk.hasPendingSync ? ' • Com pendências locais' : ''}
                          </div>
                          {bk.errorMessage && (
                            <div className="text-[11px] text-rose-700 font-semibold mt-0.5">
                              {bk.errorMessage}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ÁREA E: SAÚDE GERAL DO SISTEMA & NOTIFICAÇÕES POR E-MAIL              */}
      {/* ===================================================================== */}
      {dashboard && activeSubTab === 'saude_email' && (
        <div className="space-y-4">
          {/* Painel de Configuração e Teste de E-mail Exclusivo */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100">
              <div className="space-y-1">
                <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Mail size={16} className="text-blue-600" />
                  <span>Notificações Exclusivas por E-mail do Administrador Geral</span>
                </h4>
                <p className="text-xs text-slate-500">
                  Alertas técnicos são bloqueados nas telas dos clientes e roteados exclusivamente
                  para o e-mail abaixo, com deduplicação e controle de frequência (cooldown).
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleSendTestEmail()}
                disabled={isSendingTestEmail}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-xs transition-colors cursor-pointer disabled:opacity-60"
              >
                {isSendingTestEmail ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Send size={14} />
                )}
                <span>Enviar E-mail de Teste</span>
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                <div className="text-[11px] font-semibold text-slate-500">Destinatário Fixo</div>
                <div className="mt-1 font-bold text-slate-900 font-mono text-xs">
                  {dashboard.emailNotifications.config.recipient}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Travado no backend — impossível redirecionar pelo frontend.
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                <div className="text-[11px] font-semibold text-slate-500">Status do Provedor</div>
                <div className="mt-1 flex items-center gap-2">
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-bold ${
                      dashboard.emailNotifications.config.configured
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-200'
                        : 'bg-amber-100 text-amber-800 border-amber-200'
                    }`}
                  >
                    <Server size={11} />
                    {dashboard.emailNotifications.config.configured
                      ? `Configurado (${dashboard.emailNotifications.config.provider.toUpperCase()})`
                      : 'Não configurado no servidor'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  {dashboard.emailNotifications.config.fromAddress
                    ? `Remetente: ${dashboard.emailNotifications.config.fromAddress}`
                    : dashboard.emailNotifications.config.setupHint}
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5">
                <div className="text-[11px] font-semibold text-slate-500">
                  Deduplicação & Cooldown
                </div>
                <div className="mt-1 font-bold text-slate-900">
                  Docs: {dashboard.emailNotifications.config.docAlertCooldownMinutes} min • Geral:{' '}
                  {dashboard.emailNotifications.config.cooldownMinutesDefault} min
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Escalonamentos de nível (70% → 85% → 95%) ignoram cooldown e notificam imediatamente.
                </div>
              </div>
            </div>
          </div>

          {/* Eventos de Saúde Geral do Sistema */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
            <div>
              <h4 className="text-sm font-bold text-slate-800">
                Saúde Geral do Sistema & Alertas Técnicos
              </h4>
              <p className="text-xs text-slate-500">
                Ocorrências técnicas de documento, sincronização, comunicação, backups, integridade e segurança.
              </p>
            </div>
            {dashboard.systemHealth.events.length === 0 ? (
              <div className="text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl p-4 flex items-center gap-2">
                <CheckCircle2 size={16} />
                <span>Nenhum alerta técnico pendente. O sistema está operando normalmente.</span>
              </div>
            ) : (
              <div className="space-y-2.5 max-h-[420px] overflow-y-auto pr-1">
                {dashboard.systemHealth.events.map((ev) => (
                  <div
                    key={ev.id}
                    className={`rounded-xl border p-3.5 flex flex-col sm:flex-row sm:items-start justify-between gap-3 ${
                      ev.acknowledged
                        ? 'bg-slate-50/60 border-slate-200 opacity-75'
                        : ev.severity === 'critico'
                        ? 'bg-rose-50/60 border-rose-200'
                        : ev.severity === 'atencao'
                        ? 'bg-amber-50/60 border-amber-200'
                        : 'bg-blue-50/40 border-blue-200'
                    }`}
                  >
                    <div className="space-y-1 text-xs min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`px-2 py-0.5 rounded border text-[10px] font-bold ${severityBadgeClass(
                            ev.severity
                          )}`}
                        >
                          {severityLabel(ev.severity)}
                        </span>
                        <span className="font-bold text-slate-900">{ev.title}</span>
                        <span className="text-[11px] text-slate-500">
                          • {ev.companyName} • {formatDateTime(ev.timestamp)}
                        </span>
                      </div>
                      <p className="text-slate-700 leading-relaxed">{ev.description}</p>
                      <p className="text-[11px] text-slate-600">
                        <strong className="text-slate-800">Orientação:</strong>{' '}
                        {ev.interventionGuidance}
                      </p>
                    </div>
                    <div className="shrink-0">
                      {ev.acknowledged ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-slate-200 text-slate-500 text-[11px] font-semibold">
                          <Check size={12} />
                          Revisado
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handleAcknowledgeEvent(ev.id)}
                          disabled={ackingEventId === ev.id}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-60"
                        >
                          <Check size={12} />
                          <span>Confirmar leitura</span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Histórico de Envios de E-mail */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
            <div>
              <h4 className="text-sm font-bold text-slate-800">
                Histórico de Disparos de E-mail ({dashboard.emailNotifications.logs.length})
              </h4>
              <p className="text-xs text-slate-500">
                Auditoria completa de envios, deduplicações e eventuais falhas do provedor de e-mail.
              </p>
            </div>
            {dashboard.emailNotifications.logs.length === 0 ? (
              <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-xl p-4">
                Nenhum disparo de e-mail registrado ainda. Clique em "Enviar E-mail de Teste" acima
                para validar a configuração.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-200 rounded-xl max-h-80 overflow-y-auto">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200 sticky top-0">
                    <tr>
                      <th className="px-3 py-2 font-bold">Data / Hora</th>
                      <th className="px-3 py-2 font-bold">Empresa</th>
                      <th className="px-3 py-2 font-bold">Severidade</th>
                      <th className="px-3 py-2 font-bold">Assunto</th>
                      <th className="px-3 py-2 font-bold">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dashboard.emailNotifications.logs.slice(0, 50).map((log) => {
                      const st = emailStatusMeta(log.status);
                      return (
                        <tr key={log.id} className="hover:bg-slate-50/70">
                          <td className="px-3 py-2 whitespace-nowrap text-slate-600">
                            {formatDateTime(log.timestamp)}
                          </td>
                          <td className="px-3 py-2 font-semibold text-slate-800">
                            {log.companyName}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={`inline-flex px-2 py-0.5 rounded border text-[10px] font-bold ${severityBadgeClass(
                                log.severity
                              )}`}
                            >
                              {severityLabel(log.severity)}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-slate-800">
                            <div className="font-medium">{log.subject}</div>
                            {log.errorDetail && (
                              <div className="text-[11px] text-rose-700 mt-0.5">
                                {log.errorDetail}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <span
                              className={`inline-flex px-2 py-0.5 rounded border text-[10px] font-bold ${st.badgeClass}`}
                            >
                              {st.label}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
