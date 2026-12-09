import React, { useState, useRef, useEffect } from 'react';
import { 
  Building2, 
  Bell, 
  Menu, 
  X, 
  ChevronDown,
  Keyboard,
  Search,
  KeyRound,
  LogOut,
  ShieldCheck,
  User as UserIcon,
  RefreshCw,
  CloudOff,
  CheckCircle2,
} from 'lucide-react';
import { Database } from '../../services/db';
import { toast } from '../../services/toast';
import { GestaoFacilLogo } from '../common/AppLogo';
import { ChangePasswordModal } from '../auth/ChangePasswordModal';
import { logoutFirebase } from '../../services/firebase';
import { FirebaseSyncService, FirebaseSyncStatus } from '../../services/firebaseSync';

interface HeaderProps {
  onToggleSidebar: () => void;
  sidebarOpen: boolean;
  onNavigate: (module: string) => void;
  currentModule: string;
  onOpenShortcuts?: () => void;
  onOpenCommandPalette?: () => void;
  onRequestLogout?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  onToggleSidebar,
  sidebarOpen,
  onNavigate,
  onOpenShortcuts,
  onOpenCommandPalette,
  onRequestLogout,
}) => {
  const dbState = Database.getState();
  const currentUser = Database.getCurrentUser();
  const availableCompanies = Database.getAvailableCompaniesForUser(currentUser);
  const currentCompany = Database.resolveAuthorizedCompanyForUser(currentUser, dbState.currentCompanyId);
  const isAdmin = Database.isAdmin(currentUser);
  const isGerente = Database.isGerente(currentUser);
  const isMasterAdmin = Database.isMasterAdmin(currentUser);
  const canSwitchCompany = availableCompanies.length > 1;

  // Garante que o companyId interno permaneça sempre sincronizado com uma empresa autorizada
  useEffect(() => {
    if (Database.isSessionAuthenticated() && dbState.currentCompanyId !== currentCompany.id) {
      Database.ensureValidCurrentCompanyForUser(currentUser);
    }
  }, [dbState.currentCompanyId, currentCompany.id, currentUser?.id]);

  const [isProfileMenuOpen, setIsProfileMenuOpen] = useState(false);
  const [isChangePassOpen, setIsChangePassOpen] = useState(false);
  const [syncStatus, setSyncStatus] = useState<FirebaseSyncStatus>(() => FirebaseSyncService.getStatus());
  const profileMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return FirebaseSyncService.subscribe((next) => {
      setSyncStatus(next);
    });
  }, []);

  const isSyncing = syncStatus.status === 'syncing';
  const hasSyncError =
    !isSyncing &&
    (syncStatus.status === 'error' ||
      syncStatus.status === 'offline' ||
      syncStatus.failedCount > 0);
  const isQuotaOrLimitError =
    hasSyncError && (syncStatus.lastErrorCode === 'QUOTA_EXCEEDED' || syncStatus.lastErrorCode === 'DOCUMENT_TOO_LARGE');
  const isOfflineError = hasSyncError && syncStatus.lastErrorCode === 'OFFLINE';
  const isPendingOnly = !isSyncing && !hasSyncError && syncStatus.pendingCount > 0;
  const syncLabel = isSyncing
    ? 'Sincronizando'
    : isQuotaOrLimitError
    ? 'Sync Pendente'
    : isOfflineError
    ? 'Offline'
    : hasSyncError
    ? 'Erro Sync'
    : isPendingOnly
    ? `Pendente (${syncStatus.pendingCount})`
    : 'Sincronizado';
  const syncIconTitle = isSyncing
    ? 'Sincronizando dados com a nuvem...'
    : isQuotaOrLimitError
    ? 'Sincronização temporariamente pendente — clique para tentar novamente'
    : hasSyncError
    ? `Falha na sincronização: ${syncStatus.lastError || 'erro ao enviar alterações'} — clique para tentar novamente`
    : isPendingOnly
    ? `${syncStatus.pendingCount} operação(ões) aguardando sincronização — clique para enviar agora`
    : syncStatus.lastSyncAt
    ? `Dados sincronizados com a nuvem (${new Date(syncStatus.lastSyncAt).toLocaleTimeString('pt-BR')}) — clique para verificar`
    : 'Dados sincronizados com a nuvem — clique para verificar';

  // Fecha o menu de perfil ao clicar fora
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setIsProfileMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleCompanyChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const newCompanyId = e.target.value;
    const changed = Database.setCurrentCompany(newCompanyId);
    if (!changed) {
      toast.error('Você não possui permissão para operar nesta empresa.', 'Empresa Não Autorizada');
      return;
    }
    const targetComp = availableCompanies.find((c) => c.id === newCompanyId);
    const compLabel = targetComp ? (targetComp.tradeName || targetComp.name) : newCompanyId;
    Database.addAuditLog(
      'TROCA_EMPRESA',
      'SISTEMA',
      newCompanyId,
      `Usuário alternou contexto para empresa: ${compLabel} (ID: ${newCompanyId})`
    );
    toast.success(`Visualizando dados da empresa: ${compLabel}`, 'Empresa Selecionada');
  };

  const handleUserChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const selectedUserId = e.target.value;
    Database.setCurrentUser(selectedUserId);
    const targetUser = dbState.users.find((u) => u.id === selectedUserId);
    if (targetUser && targetUser.role === 'balconista') {
      onNavigate('pos');
    }
    Database.addAuditLog(
      'TROCA_PERFIL_USUARIO',
      'SEGURANCA',
      selectedUserId,
      `Sessão simulada alterada para usuário ID: ${selectedUserId}`
    );
  };

  // Iniciais do usuário ativo para o avatar circular
  const initials = currentUser.name
    .split(' ')
    .map((n) => n[0])
    .slice(0, 2)
    .join('')
    .toUpperCase() || 'RM';

  return (
    <header className="sticky top-0 z-30 bg-white border-b border-slate-200 shadow-2xs">
      {/* Linha Principal do Cabeçalho */}
      <div className="h-16 flex items-center justify-between px-3 md:px-6">
        {/* Lado Esquerdo: Menu Mobile & Logo GestãoFácil ERP */}
      <div className="flex items-center gap-3">
        <button
          onClick={onToggleSidebar}
          className="p-2 rounded-lg text-slate-600 hover:bg-slate-100 focus:outline-hidden lg:hidden cursor-pointer"
          title="Alternar menu"
        >
          {sidebarOpen ? <X size={22} /> : <Menu size={22} />}
        </button>

        <div
          className="flex items-center gap-2 cursor-pointer select-none"
          onClick={() => onNavigate(Database.getDefaultModuleForCurrentUser())}
          title={
            currentUser.role === 'vendedor_externo'
              ? 'Ir para Vendas Mobile (Tela Inicial)'
              : currentUser.role === 'balconista'
              ? 'Ir para o PDV Balcão (Tela Inicial)'
              : Database.isDashboardButtonEnabledForUser(currentUser)
              ? 'Ir para o Painel Inicial (Dashboard)'
              : 'Ir para a Tela Inicial Permitida'
          }
        >
          <GestaoFacilLogo size={36} showSlogan={true} />
        </div>
      </div>

      {/* Lado Central: Busca Rápida [Ctrl+K] & Seletor de Empresa */}
      <div className="flex items-center gap-2">
        {onOpenCommandPalette && (
          <button
            type="button"
            onClick={onOpenCommandPalette}
            className="hidden md:flex items-center gap-2 bg-slate-50 hover:bg-slate-100 text-slate-500 hover:text-slate-800 text-xs px-3 py-1.5 rounded-xl border border-slate-200 transition-colors cursor-pointer select-none"
            title="Paleta de Comandos e Busca Global [Ctrl + K]"
          >
            <Search size={14} className="text-slate-400" />
            <span className="hidden lg:inline text-xs font-medium">Busca rápida / Ir para...</span>
            <span className="lg:hidden text-xs font-medium">Buscar</span>
            <kbd className="font-mono text-[10px] font-bold bg-white text-slate-600 px-1.5 py-0.5 rounded border border-slate-200 shadow-2xs">
              Ctrl K
            </kbd>
          </button>
        )}

        <div className="hidden sm:flex items-center gap-2 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5 max-w-xs sm:max-w-md">
          {currentCompany.logoUrl ? (
            <img
              src={currentCompany.logoUrl}
              alt={currentCompany.tradeName || currentCompany.name}
              className="w-5 h-5 rounded object-contain bg-white border border-slate-200 p-0.5 shadow-2xs shrink-0"
            />
          ) : (
            <Building2 size={16} className="text-slate-400 shrink-0" />
          )}
          {canSwitchCompany ? (
            <select
              value={currentCompany.id}
              onChange={handleCompanyChange}
              className="bg-transparent text-xs font-semibold text-slate-700 focus:outline-hidden cursor-pointer truncate w-full"
              title="Alternar entre Matriz e Filiais"
            >
              {availableCompanies.map((comp) => (
                <option key={comp.id} value={comp.id}>
                  {comp.tradeName || comp.name} ({comp.type === 'matriz' ? 'Matriz' : 'Filial'})
                </option>
              ))}
            </select>
          ) : (
            <span
              className="text-xs font-semibold text-slate-700 truncate"
              title={`Empresa ativa: ${currentCompany.tradeName || currentCompany.name}`}
            >
              {currentCompany.tradeName || currentCompany.name} ({currentCompany.type === 'matriz' ? 'Matriz' : 'Filial'})
            </span>
          )}
        </div>

        {/* Botão de status da sincronização com o Firebase (Sincronizando / Sincronizado / Erro) */}
        <button
          type="button"
          onClick={() => {
            if (!isSyncing) {
              FirebaseSyncService.retryPendingSync();
            }
          }}
          disabled={isSyncing}
          title={syncIconTitle}
          aria-label={syncIconTitle}
          className={`hidden sm:inline-flex items-center gap-1.5 h-8 px-2.5 rounded-xl border text-xs font-bold transition-colors cursor-pointer shrink-0 disabled:cursor-wait ${
            isSyncing
              ? 'bg-blue-50 text-blue-700 border-blue-200'
              : hasSyncError
              ? isOfflineError
                ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
                : 'bg-rose-50 text-rose-700 border-rose-300 hover:bg-rose-100'
              : isPendingOnly
              ? 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100'
              : 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
          }`}
        >
          {isSyncing ? (
            <RefreshCw size={14} className="animate-spin shrink-0" />
          ) : isQuotaOrLimitError ? (
            <span
              className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-amber-600 text-white text-[11px] font-black leading-none shrink-0"
              aria-hidden="true"
            >
              !
            </span>
          ) : hasSyncError ? (
            <CloudOff size={14} className="shrink-0" />
          ) : isPendingOnly ? (
            <RefreshCw size={14} className="shrink-0" />
          ) : (
            <CheckCircle2 size={14} className="shrink-0" />
          )}
          <span className="hidden lg:inline whitespace-nowrap">{syncLabel}</span>
        </button>
      </div>

      {/* Lado Direito: Atalhos F1, Notificações & Perfil de Usuário */}
      <div className="flex items-center gap-1.5 sm:gap-3">
        {/* Botão Atalhos de Teclado F1 */}
        {onOpenShortcuts && (
          <button
            type="button"
            onClick={onOpenShortcuts}
            className="flex items-center gap-1.5 text-xs font-bold text-slate-700 hover:text-emerald-700 bg-slate-50 hover:bg-emerald-50/70 px-2.5 py-1.5 rounded-xl border border-slate-200 hover:border-emerald-300 transition-all cursor-pointer select-none"
            title="Guia de Atalhos de Teclado [F1]"
          >
            <Keyboard size={16} className="text-emerald-600" />
            <span className="hidden sm:inline">Atalhos</span>
            <kbd className="hidden md:inline-block font-mono text-[10px] font-extrabold bg-white text-emerald-800 px-1.5 py-0.2 rounded border border-emerald-200 shadow-2xs">
              F1
            </kbd>
          </button>
        )}

        {/* Notificação de Sino com badge vermelha */}
        <button
          type="button"
          onClick={() => onNavigate('stock_movements')}
          className="relative p-2 rounded-full text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
          title="Notificações do Sistema"
        >
          <Bell size={18} />
          <span className="absolute top-1 right-1 flex items-center justify-center w-4 h-4 bg-rose-500 text-white text-[10px] font-bold rounded-full animate-pulse shadow-2xs">
            3
          </span>
        </button>

        {/* Perfil do Usuário com Menu de Opções e Logout */}
        <div className="relative pl-2 sm:pl-3 border-l border-slate-200" ref={profileMenuRef}>
          <button
            type="button"
            onClick={() => setIsProfileMenuOpen(!isProfileMenuOpen)}
            className="flex items-center gap-2.5 p-1 -m-1 rounded-xl hover:bg-slate-100/80 transition-colors cursor-pointer text-left select-none"
            title="Perfil do Usuário e Opções de Conta"
          >
            <div className="w-9 h-9 rounded-full bg-blue-600 text-white font-bold text-xs flex items-center justify-center shadow-xs shrink-0">
              {initials}
            </div>

            <div className="hidden md:flex flex-col text-left">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-bold text-slate-900 leading-tight">
                  {currentUser.name}
                </span>
                {isAdmin && (
                  <span className="text-[9px] font-black uppercase bg-blue-100 text-blue-800 px-1.5 py-0.2 rounded-full border border-blue-200">
                    Admin
                  </span>
                )}
              </div>
              <span className="text-[11px] font-medium text-slate-400 capitalize">
                @{currentUser.login} • {currentUser.role === 'admin' ? 'Administrador' : currentUser.role}
              </span>
            </div>

            <ChevronDown size={14} className={`text-slate-400 transition-transform ${isProfileMenuOpen ? 'rotate-180' : ''}`} />
          </button>

          {/* POPOVER DO PERFIL */}
          {isProfileMenuOpen && (
            <div className="absolute right-0 mt-2 w-64 bg-white rounded-2xl shadow-xl border border-slate-200 py-2 z-50 animate-in fade-in slide-in-from-top-2 duration-150">
              <div className="px-4 py-2.5 border-b border-slate-100">
                <span className="text-[10px] font-extrabold uppercase text-slate-400 tracking-wider block">
                  Usuário Conectado
                </span>
                <span className="text-xs font-bold text-slate-900 block truncate">
                  {currentUser.name}
                </span>
                <span className="text-[11px] text-slate-500 font-mono block">
                  Login: @{currentUser.login}
                </span>
                <span className="inline-block mt-1 text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                  Perfil: {currentUser.role}
                </span>
              </div>

              <div className="p-1 space-y-0.5 text-xs">
                {/* Opção Alterar Senha (Exclusivo do Admin Master) */}
                {isMasterAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsProfileMenuOpen(false);
                      setIsChangePassOpen(true);
                    }}
                    className="w-full flex items-center gap-2 px-3 py-2 text-slate-700 hover:text-blue-700 hover:bg-blue-50/70 rounded-xl font-semibold transition-colors cursor-pointer"
                  >
                    <KeyRound size={15} className="text-blue-600" />
                    <span>Alterar Senha do Admin</span>
                  </button>
                )}

                {(isAdmin || isGerente) && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsProfileMenuOpen(false);
                      onNavigate('settings');
                    }}
                    className="w-full flex items-center gap-2 px-3 py-2 text-slate-700 hover:text-slate-900 hover:bg-slate-100 rounded-xl font-semibold transition-colors cursor-pointer"
                  >
                    <ShieldCheck size={15} className="text-slate-500" />
                    <span>Empresas, Usuários & Auditoria</span>
                  </button>
                )}

                <div className="my-1 border-t border-slate-100" />

                {/* Opção Sair do Sistema / Logout */}
                <button
                  type="button"
                  onClick={async () => {
                    setIsProfileMenuOpen(false);
                    if (onRequestLogout) {
                      onRequestLogout();
                    } else {
                      await logoutFirebase();
                      toast.info('Sessão encerrada com sucesso.');
                    }
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-rose-600 hover:text-rose-700 hover:bg-rose-50 rounded-xl font-bold transition-colors cursor-pointer"
                >
                  <LogOut size={15} className="text-rose-600" />
                  <span>Sair do Sistema (Logout)</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Modal de Alteração de Senha (Exclusivo do Admin Master) */}
        {isMasterAdmin && (
          <ChangePasswordModal
            isOpen={isChangePassOpen}
            onClose={() => setIsChangePassOpen(false)}
            targetUser={currentUser}
          />
        )}
      </div>
      </div>

      {/* Barra Superior Mobile: Recurso de Seleção de Empresa no Topo da Tela */}
      <div className="sm:hidden bg-gradient-to-r from-slate-900 via-slate-850 to-slate-900 text-white px-3 py-2 border-t border-slate-750 shadow-xs flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 shrink-0 text-slate-300">
          <Building2 size={16} className="text-emerald-400 shrink-0 animate-pulse" />
          <span className="text-[10px] font-black uppercase tracking-wider text-slate-300">
            Empresa:
          </span>
        </div>

        <div className="flex-1 min-w-0 relative">
          {canSwitchCompany ? (
            <>
              <select
                value={currentCompany.id}
                onChange={handleCompanyChange}
                aria-label="Selecionar empresa para visualizar os dados"
                className="w-full bg-slate-800/95 hover:bg-slate-750 text-white text-xs font-bold py-1.5 pl-2.5 pr-7 rounded-lg border border-slate-700 focus:outline-hidden focus:ring-2 focus:ring-emerald-500 appearance-none cursor-pointer truncate shadow-inner"
              >
                {availableCompanies.map((comp) => (
                  <option key={comp.id} value={comp.id} className="bg-slate-900 text-white py-1">
                    {comp.tradeName || comp.name} ({comp.type === 'matriz' ? 'Matriz' : 'Filial'})
                  </option>
                ))}
              </select>
              <ChevronDown size={14} className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-slate-400" />
            </>
          ) : (
            <div className="w-full bg-slate-800/95 text-white text-xs font-bold py-1.5 px-2.5 rounded-lg border border-slate-700 truncate shadow-inner">
              {currentCompany.tradeName || currentCompany.name} ({currentCompany.type === 'matriz' ? 'Matriz' : 'Filial'})
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            if (!isSyncing) {
              FirebaseSyncService.retryPendingSync();
            }
          }}
          disabled={isSyncing}
          title={syncIconTitle}
          aria-label={syncIconTitle}
          className={`shrink-0 inline-flex items-center gap-1 h-7 px-2 rounded-lg border text-[10px] font-bold cursor-pointer disabled:cursor-wait ${
            isSyncing
              ? 'bg-blue-500/20 text-blue-200 border-blue-400/40'
              : hasSyncError
              ? isOfflineError
                ? 'bg-amber-500/20 text-amber-200 border-amber-400/40'
                : 'bg-rose-500/20 text-rose-200 border-rose-400/40'
              : isPendingOnly
              ? 'bg-amber-500/20 text-amber-200 border-amber-400/40'
              : 'bg-emerald-500/20 text-emerald-200 border-emerald-400/40'
          }`}
        >
          {isSyncing ? (
            <RefreshCw size={12} className="animate-spin shrink-0" />
          ) : hasSyncError ? (
            <CloudOff size={12} className="shrink-0" />
          ) : isPendingOnly ? (
            <RefreshCw size={12} className="shrink-0" />
          ) : (
            <CheckCircle2 size={12} className="shrink-0" />
          )}
          <span>{syncLabel}</span>
        </button>

        <span
          className={`shrink-0 text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${
            currentCompany.type === 'matriz'
              ? 'bg-blue-950 text-blue-300 border-blue-600/60'
              : 'bg-purple-950 text-purple-300 border-purple-600/60'
          }`}
        >
          {currentCompany.type === 'matriz' ? 'Matriz' : 'Filial'}
        </span>
      </div>
    </header>
  );
};
