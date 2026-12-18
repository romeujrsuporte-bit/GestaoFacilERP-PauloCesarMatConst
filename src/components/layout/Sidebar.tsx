import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Building2,
  Home,
  ShoppingCart,
  Smartphone,
  ClipboardList,
  Package,
  Users,
  Truck,
  Warehouse,
  ShoppingBag,
  ArrowLeftRight,
  ClipboardCheck,
  History,
  Boxes,
  Layers,
  Calculator,
  Percent,
  CircleDollarSign,
  TrendingDown,
  TrendingUp,
  Vault,
  FileSpreadsheet,
  BarChart3,
  Settings,
  PanelLeftClose,
  PanelLeftOpen,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  LogOut,
  Tag,
  Activity,
  ScanBarcode,
} from 'lucide-react';
import { Database } from '../../services/db';
import { MonitoringClient } from '../../services/monitoringClient';
import { useExclusiveMasterAdmin } from '../../hooks/useExclusiveMasterAdmin';
import { toast } from '../../services/toast';
import { CashRegister } from '../common/icons/CashRegisterIcon';
import {
  computeSmartSidebarScrollTarget,
  measureRelativeGroupBounds,
  scrollElementVertically,
} from '../../utils/sidebarScroll';

interface SidebarProps {
  currentModule: string;
  onNavigate: (moduleId: string) => void;
  isOpen: boolean;
  onCloseMobile: () => void;
  isMinimized?: boolean;
  onToggleMinimize?: () => void;
  onRequestLogout?: () => void;
}

interface SubMenuItem {
  id: string;
  label: string;
  shortcut?: string;
  icon?: React.ReactNode;
}

interface MenuGroupItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  defaultModule: string;
  shortcut?: string;
  subItems?: SubMenuItem[];
  requiredPermission?: 'canAccessFinancial' | 'canAccessProduction' | 'canAccessPurchases' | 'canManageUsers';
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentModule,
  onNavigate,
  isOpen,
  onCloseMobile,
  isMinimized = false,
  onToggleMinimize,
  onRequestLogout,
}) => {
  const currentUser = Database.getCurrentUser();
  const permissions = currentUser.permissions;

  const [dbState, setDbState] = useState(Database.getState());
  const isExclusiveMasterAdmin = useExclusiveMasterAdmin();
  const [isPlatformOwner, setIsPlatformOwner] = useState<boolean>(() =>
    MonitoringClient.isPlatformOwnerVerified()
  );

  useEffect(() => {
    const unsubDb = Database.subscribe(() => {
      setDbState({ ...Database.getState() });
    });
    const unsubAuth = MonitoringClient.subscribeAuth((st) => {
      setIsPlatformOwner(st.checked && st.authorized);
    });
    return () => {
      unsubDb();
      unsubAuth();
    };
  }, []);

  const menuConfig = useMemo(() => {
    return Database.getSidebarMenuConfig();
  }, [dbState]);

  // Controla quais seções acordeão estão abertas
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    vendas: true,
    cadastros: false,
    compras: false,
    estoque: false,
    producao: false,
    expedicao: false,
    precificacao: false,
    financeiro: false,
    relatorios: false,
    modulos_adicionais: false,
    importacao: false,
    configuracoes: false,
  });

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const sectionRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const lastExpandedSectionRef = useRef<string | null>(null);

  const toggleSection = (sectionKey: string) => {
    const willOpen = !openSections[sectionKey];
    lastExpandedSectionRef.current = willOpen ? sectionKey : null;
    setOpenSections((prev) => ({
      ...prev,
      [sectionKey]: !prev[sectionKey],
    }));
  };

  // Rolagem automática inteligente ao expandir um menu com submenus fora da área visível
  useEffect(() => {
    const expandedSectionId = lastExpandedSectionRef.current;
    if (!expandedSectionId) return;
    lastExpandedSectionRef.current = null;

    if (!openSections[expandedSectionId]) return;

    const scrollContainer = scrollContainerRef.current;
    const sectionEl = sectionRefs.current[expandedSectionId];
    if (!scrollContainer || !sectionEl || scrollContainer.clientHeight <= 0) {
      return;
    }

    let cancelled = false;
    let rafId: number | null = null;

    const cleanupManualListeners = () => {
      scrollContainer.removeEventListener('wheel', handleManualInteraction);
      scrollContainer.removeEventListener('touchstart', handleManualInteraction);
      scrollContainer.removeEventListener('pointerdown', handleManualInteraction);
    };

    function handleManualInteraction() {
      cancelled = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      cleanupManualListeners();
    }

    scrollContainer.addEventListener('wheel', handleManualInteraction, { passive: true });
    scrollContainer.addEventListener('touchstart', handleManualInteraction, { passive: true });
    scrollContainer.addEventListener('pointerdown', handleManualInteraction, { passive: true });

    rafId = requestAnimationFrame(() => {
      rafId = null;
      cleanupManualListeners();
      if (cancelled) return;

      const currentContainer = scrollContainerRef.current;
      const currentSection = sectionRefs.current[expandedSectionId];
      if (!currentContainer || !currentSection || currentContainer.clientHeight <= 0) {
        return;
      }

      const bounds = measureRelativeGroupBounds(
        currentContainer.getBoundingClientRect(),
        currentSection.getBoundingClientRect(),
        currentContainer.scrollTop
      );

      const targetScrollTop = computeSmartSidebarScrollTarget({
        currentScrollTop: currentContainer.scrollTop,
        clientHeight: currentContainer.clientHeight,
        scrollHeight: currentContainer.scrollHeight,
        groupTop: bounds.groupTop,
        groupBottom: bounds.groupBottom,
        groupHeight: bounds.groupHeight,
      });

      if (targetScrollTop !== null) {
        scrollElementVertically(currentContainer, targetScrollTop);
      }
    });

    return () => {
      cancelled = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      cleanupManualListeners();
    };
  }, [openSections]);

  const isBalconista = currentUser?.role === 'balconista';

  const menuSections: MenuGroupItem[] = [
    {
      id: 'inicio',
      label: isBalconista ? 'PDV Balcão' : 'Início',
      icon: isBalconista ? <CashRegister size={18} /> : <Home size={18} />,
      defaultModule: isBalconista ? 'pos' : 'dashboard',
      shortcut: isBalconista ? 'F2' : 'F10',
    },
    {
      id: 'vendas',
      label: 'Vendas',
      icon: <ShoppingCart size={18} />,
      defaultModule: 'pos',
      subItems: [
        { id: 'pos', label: 'PDV Balcão', shortcut: 'F2' },
        { id: 'orders', label: 'Pedido de Venda', shortcut: 'F3' },
        { id: 'external_sales', label: 'Vendas Mobile', shortcut: 'F7' },
        { id: 'sales_returns', label: 'Devolução de Vendas' },
        { id: 'orders_history', label: 'Histórico de Vendas', shortcut: 'F9' },
        { id: 'sales_reports', label: 'Relatórios' },
      ],
    },
    {
      id: 'cadastros',
      label: 'Cadastros',
      icon: <FolderOpen size={18} />,
      defaultModule: 'products',
      subItems: [
        { id: 'products', label: 'Produtos & Insumos', shortcut: 'F4' },
        { id: 'customers', label: 'Clientes', shortcut: 'F8' },
        { id: 'suppliers', label: 'Fornecedores' },
        { id: 'stock_locations', label: 'Locais de Estoque' },
      ],
    },
    {
      id: 'compras',
      label: 'Compras',
      icon: <ShoppingBag size={18} />,
      defaultModule: 'purchases',
      requiredPermission: 'canAccessPurchases',
      subItems: [
        { id: 'purchases', label: 'Pedidos de Compra' },
        { id: 'purchases_nfe', label: 'Importar NF-e (XML)' },
      ],
    },
    {
      id: 'estoque',
      label: 'Estoque',
      icon: <Warehouse size={18} />,
      defaultModule: 'stock_locations',
      subItems: [
        { id: 'stock_transfers', label: 'Transferência entre Locais' },
        { id: 'inventory', label: 'Inventário & Ajustes' },
        { id: 'stock_movements', label: 'Extrato de Estoque' },
      ],
    },
    {
      id: 'producao',
      label: 'Produção',
      icon: <Boxes size={18} />,
      defaultModule: 'bom_composition',
      requiredPermission: 'canAccessProduction',
      subItems: [
        { id: 'bom_composition', label: 'Composição' },
        { id: 'components_catalog', label: 'Componentes' },
        { id: 'production_orders', label: 'Ordens de Produção' },
      ],
    },
    {
      id: 'expedicao',
      label: 'Expedição',
      icon: <Truck size={18} />,
      defaultModule: 'delivery_manifests',
      subItems: [
        { id: 'delivery_manifests', label: 'Romaneio de Entrega' },
        { id: 'delivery_routes', label: 'Rotas de Entrega' },
        { id: 'delivery_drivers', label: 'Motoristas' },
        { id: 'delivery_vehicles', label: 'Veículos' },
        { id: 'delivery_market_areas', label: 'Praças Comerciais' },
        { id: 'delivery_neighborhoods', label: 'Bairros' },
        { id: 'delivery_cities', label: 'Cidades' },
        { id: 'delivery_states', label: 'Estados (UF)' },
        { id: 'expedition_reports', label: 'Relatórios de Entrega' },
      ],
    },
    {
      id: 'precificacao',
      label: 'Precificação',
      icon: <Calculator size={18} />,
      defaultModule: 'pricing_calculator',
      subItems: [
        { id: 'pricing_calculator', label: 'Formação de Preço' },
        { id: 'batch_pricing', label: 'Atualização em Lote' },
      ],
    },
    {
      id: 'financeiro',
      label: 'Financeiro',
      icon: <CircleDollarSign size={18} />,
      defaultModule: 'cash_flow',
      requiredPermission: 'canAccessFinancial',
      subItems: [
        { id: 'cash_flow', label: 'Fluxo de Caixa', shortcut: 'F6' },
        { id: 'accounts_receivable', label: 'Contas a Receber' },
        { id: 'accounts_payable', label: 'Contas a Pagar' },
        { id: 'customer_vouchers', label: 'Vale' },
        { id: 'chart_of_accounts', label: 'Plano de Contas' },
        { id: 'dre_gerencial', label: 'DRE Gerencial' },
        { id: 'cash_register', label: 'Controle de Caixa PDV' },
        { id: 'payment_methods', label: 'Formas de Pagamento' },
        { id: 'financial_accounts', label: 'Contas Bancárias & Caixa' },
        { id: 'payment_terms', label: 'Prazos de Pagamento' },
        { id: 'financial_reports', label: 'Relatórios' },
      ],
    },
    {
      id: 'relatorios',
      label: 'Relatórios Gerenciais',
      icon: <BarChart3 size={18} />,
      defaultModule: 'reports_sales',
      subItems: [
        { id: 'reports_sales', label: 'Vendas & Canais' },
        { id: 'reports_bonifications', label: 'Bonificações' },
        { id: 'reports_stock', label: 'Estoque Crítico' },
        { id: 'reports_production', label: 'Produção Realizada' },
        { id: 'reports_dre_gerencial', label: 'DRE Gerencial' },
        ...(Database.isGeneralAdminAuthorized(currentUser)
          ? [
              { id: 'managerial_result_analysis', label: 'Resultado e Despesas Fixas' },
              { id: 'order_profitability', label: 'Rentabilidade por Pedido' },
            ]
          : []),
      ],
    },
    {
      id: 'modulos_adicionais',
      label: 'Módulos Adicionais',
      icon: <Layers size={18} />,
      defaultModule: 'gestao_facil_scan',
      subItems: [
        { id: 'gestao_facil_scan', label: 'Gestão Fácil Scan', icon: <ScanBarcode size={12} /> },
        { id: 'settings_labels', label: 'Etiquetas de Produtos', icon: <Tag size={12} /> },
        { id: 'inventario_scan', label: 'Inventário Scan', icon: <ClipboardCheck size={12} /> },
      ],
    },
    {
      id: 'importacao',
      label: 'Importação/Exportação',
      icon: <FileSpreadsheet size={18} />,
      defaultModule: 'excel_tools',
      subItems: [
        { id: 'excel_tools', label: 'Planilhas Excel (.xlsx)' },
      ],
    },
    {
      id: 'configuracoes',
      label: 'Configurações',
      icon: <Settings size={18} />,
      defaultModule: 'settings',
      subItems: [
        { id: 'settings', label: 'Empresas, Usuários & Auditoria' },
        { id: 'settings_menus', label: 'Menus do Sistema' },
        { id: 'settings_preferences', label: 'Preferências & Alertas' },
        { id: 'settings_printer', label: 'Configuração de Impressão' },
        { id: 'settings_cleanup', label: 'Limpeza de Dados' },
        ...(isPlatformOwner
          ? [
              {
                id: 'settings_monitoring',
                label: 'Central de Monitoramento',
                icon: <Activity size={12} />,
              },
            ]
          : []),
      ],
    },
  ];

  const isAdmin = Database.isAdmin(currentUser);
  const isGerente = Database.isGerente(currentUser);

  const visibleMenuSections = useMemo(() => {
    return menuSections
      .filter((section) => {
        // Importação/Exportação (Planilhas Excel) é estritamente exclusiva de romeujr.suporte@gmail.com
        if (section.id === 'importacao') {
          return isExclusiveMasterAdmin;
        }
        // Controle administrativo de visibilidade: oculta completamente o botão Dashboard quando desabilitado
        if (section.defaultModule === 'dashboard' && !Database.isDashboardButtonEnabledForUser(currentUser)) {
          return false;
        }
        // Seção oculta nas preferências do sistema
        if (section.id !== 'configuracoes' && menuConfig.hiddenSections.includes(section.id)) {
          return false;
        }
        // Permissões gerais de perfil
        if (section.requiredPermission && !permissions[section.requiredPermission]) {
          return false;
        }
        // Permissões granulares de menus definidas pelo administrador para este usuário
        if (!isAdmin && !Database.isMenuSectionAllowedForCurrentUser(section.id)) {
          return false;
        }
        return true;
      })
      .map((section) => {
        if (!section.subItems) return section;
        const visibleSubs = section.subItems.filter((sub) => {
          // Central de Monitoramento é estritamente exclusiva do Administrador Geral validado no backend
          if (sub.id === 'settings_monitoring') {
            return isPlatformOwner;
          }
          // Planilhas Excel e Limpeza de Dados são estritamente exclusivos de romeujr.suporte@gmail.com (bloqueado inclusive para outros admins)
          if (sub.id === 'excel_tools' || sub.id === 'settings_cleanup') {
            return isExclusiveMasterAdmin;
          }
          // Análise de Resultado e Despesas Fixas é estritamente exclusiva do Administrador Geral
          if (sub.id === 'managerial_result_analysis') {
            return Database.isGeneralAdminAuthorized(currentUser);
          }
          // Rentabilidade Estimada por Pedido é estritamente exclusiva do Administrador Geral
          if (sub.id === 'order_profitability') {
            return Database.isGeneralAdminAuthorized(currentUser);
          }
          // Menus do Sistema é exclusivo do usuário "admin" (oculto inclusive para Gerente Geral)
          if (!isAdmin && sub.id === 'settings_menus') {
            return false;
          }
          // Empresas, Usuários & Auditoria apenas para Admin e Gerente Geral
          if (!isAdmin && !isGerente && sub.id === 'settings') {
            return false;
          }
          const canonicalSubId = Database.getCanonicalPermissionSubItemId(sub.id);
          // Submenu oculto globalmente nas preferências (protege 'settings' para Admin e Gerente Geral; respeita IDs herdados como 'reports' e 'dre_gerencial')
          if (
            !(sub.id === 'settings' && (isAdmin || isGerente)) &&
            (menuConfig.hiddenSubItems.includes(sub.id) ||
              (canonicalSubId !== sub.id && menuConfig.hiddenSubItems.includes(canonicalSubId)))
          ) {
            return false;
          }
          // Atalho DRE Gerencial dentro de Relatórios Gerenciais preserva integralmente a exigência de permissão financeira
          if (!isAdmin && sub.id === 'reports_dre_gerencial' && !permissions.canAccessFinancial) {
            return false;
          }
          // Permissão granular do submenu definida pelo admin para este usuário
          if (!isAdmin && !Database.isSubItemAllowedForCurrentUser(sub.id)) {
            return false;
          }
          return true;
        });

        const resolvedDefaultModule =
          !isAdmin && !isGerente && section.id === 'configuracoes'
            ? 'settings_preferences'
            : section.id === 'relatorios'
            ? visibleSubs[0]?.id || section.defaultModule
            : section.defaultModule;

        return {
          ...section,
          defaultModule: resolvedDefaultModule,
          subItems: visibleSubs,
        };
      })
      .filter((section) => {
        if (section.subItems && section.subItems.length === 0 && section.id !== 'inicio') {
          return false;
        }
        return true;
      });
  }, [menuSections, menuConfig, permissions, currentUser, isAdmin, isGerente, isPlatformOwner, isExclusiveMasterAdmin]);

  const handleSubItemClick = (id: string) => {
    onNavigate(id);
    onCloseMobile();
  };

  return (
    <>
      {/* Overlay escuro no mobile */}
      {isOpen && (
        <div
          onClick={onCloseMobile}
          className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs z-40 lg:hidden"
        />
      )}

      {/* Barra Lateral Preta Harmonizada com suporte ao Modo Minimizado */}
      <aside
        className={`fixed lg:sticky top-0 lg:top-16 left-0 h-full lg:h-[calc(100vh-4rem)] bg-zinc-950 text-zinc-200 z-50 lg:z-20 transition-all duration-200 ease-in-out border-r border-zinc-800/90 shadow-md flex flex-col justify-between ${
          isOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        } ${isMinimized ? 'w-64 lg:w-[68px]' : 'w-64'}`}
      >
        {/* Topo / Lista de Menus */}
        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto">
          {/* Cabeçalho Mobile */}
          <div className="p-3.5 flex items-center justify-between lg:hidden border-b border-zinc-800/80">
            <span className="font-bold text-white text-sm">Menu de Navegação</span>
            <button
              onClick={onCloseMobile}
              className="text-zinc-400 hover:text-white p-1 rounded-md hover:bg-zinc-900 transition-colors"
            >
              ✕
            </button>
          </div>

          {/* Seletor Rápido de Empresa no Menu Mobile */}
          <div className="p-3 lg:hidden border-b border-zinc-800/80 bg-zinc-900/60">
            <div className="flex items-center gap-1.5 text-zinc-300 mb-1.5">
              <Building2 size={15} className="text-emerald-400" />
              <span className="text-[10px] font-black uppercase tracking-wider text-zinc-400">
                Empresa Ativa:
              </span>
            </div>
            <select
              value={Database.getCurrentCompany().id}
              onChange={(e) => {
                const newCompanyId = e.target.value;
                Database.setCurrentCompany(newCompanyId);
                const comp = dbState.companies.find((c) => c.id === newCompanyId);
                const compName = comp ? (comp.tradeName || comp.name) : newCompanyId;
                Database.addAuditLog(
                  'TROCA_EMPRESA',
                  'SISTEMA',
                  newCompanyId,
                  `Usuário alternou empresa no menu mobile para: ${compName}`
                );
                toast.success(`Empresa alterada para: ${compName}`, 'Empresa Selecionada');
              }}
              className="w-full bg-zinc-950 border border-zinc-700/80 text-white text-xs font-semibold rounded-lg px-2.5 py-1.5 focus:outline-hidden focus:border-emerald-500 cursor-pointer"
            >
              {Database.getAvailableCompaniesForUser(currentUser).map((comp) => (
                <option key={comp.id} value={comp.id}>
                  {comp.tradeName || comp.name} ({comp.type === 'matriz' ? 'Matriz' : 'Filial'})
                </option>
              ))}
            </select>
          </div>

          {/* Botão de Toggle Minimizar Desktop */}
          {onToggleMinimize && (
            <div className="hidden lg:flex items-center justify-between px-3 py-2 border-b border-zinc-800/80">
              {!isMinimized && (
                <span className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider">
                  Menu Principal
                </span>
              )}
              <button
                type="button"
                onClick={onToggleMinimize}
                className={`p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-900 transition-colors ${
                  isMinimized ? 'mx-auto' : ''
                }`}
                title={isMinimized ? 'Expandir Menu Completo' : 'Minimizar Menu (Apenas Ícones)'}
              >
                {isMinimized ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
              </button>
            </div>
          )}

          {/* Navegação Estilo GestãoFácil ERP */}
          <nav className={`p-2 space-y-1 text-xs ${isMinimized ? 'px-1.5' : ''}`}>
            {visibleMenuSections.map((section) => {
              if (section.requiredPermission && !permissions[section.requiredPermission]) {
                return null;
              }

              const hasSubItems = section.subItems && section.subItems.length > 0;
              const isSectionOpen = openSections[section.id];
              const effectiveModule =
                currentModule === 'orders_history_profit'
                  ? 'orders_history'
                  : currentModule === 'reports'
                  ? 'reports_sales'
                  : currentModule;
              const isSectionActive =
                effectiveModule === section.defaultModule ||
                (section.subItems && section.subItems.some((s) => s.id === effectiveModule));

              if (isMinimized) {
                // Modo Apenas Ícones
                return (
                  <button
                    key={section.id}
                    onClick={() => {
                      onNavigate(section.defaultModule);
                      onCloseMobile();
                    }}
                    title={section.label}
                    className={`w-full flex items-center justify-center p-2.5 rounded-xl transition-all relative group cursor-pointer ${
                      isSectionActive
                        ? 'bg-emerald-600 text-white shadow-xs font-bold ring-1 ring-emerald-400/60'
                        : 'text-zinc-400 hover:bg-zinc-900/90 hover:text-white'
                    }`}
                  >
                    <span>{section.icon}</span>

                    {/* Tooltip flutuante */}
                    <div className="absolute left-full ml-2 px-2.5 py-1 bg-zinc-900 text-white text-xs font-semibold rounded-md shadow-xl whitespace-nowrap opacity-0 pointer-events-none group-hover:opacity-100 transition-opacity z-50 border border-zinc-700 flex items-center gap-1.5">
                      <span>{section.label}</span>
                      {section.shortcut && (
                        <span className="font-mono text-[10px] text-emerald-400 font-bold">
                          [{section.shortcut}]
                        </span>
                      )}
                    </div>
                  </button>
                );
              }

              // Modo Completo com Accordions
              return (
                <div
                  key={section.id}
                  ref={(el) => {
                    sectionRefs.current[section.id] = el;
                  }}
                  className="space-y-0.5"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (hasSubItems) {
                        toggleSection(section.id);
                      } else {
                        onNavigate(section.defaultModule);
                        onCloseMobile();
                      }
                    }}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-xl font-semibold transition-all text-left cursor-pointer ${
                      isSectionActive
                        ? 'bg-emerald-600 text-white font-bold shadow-xs border border-emerald-500/50'
                        : 'text-zinc-300 hover:bg-zinc-900/90 hover:text-white'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className={isSectionActive ? 'text-white' : 'text-zinc-400'}>
                        {section.icon}
                      </span>
                      <span className="text-xs truncate">{section.label}</span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {section.shortcut && !hasSubItems && (
                        <kbd
                          className={`font-mono text-[9px] font-bold px-1.5 py-0.2 rounded border shadow-2xs ${
                            isSectionActive
                              ? 'bg-emerald-700 text-emerald-100 border-emerald-500'
                              : 'bg-zinc-900 text-zinc-400 border-zinc-800'
                          }`}
                        >
                          {section.shortcut}
                        </kbd>
                      )}
                      {hasSubItems && (
                        <span className={isSectionActive ? 'text-emerald-100' : 'text-zinc-500'}>
                          {isSectionOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </span>
                      )}
                    </div>
                  </button>

                  {/* Sub-itens expandidos */}
                  {hasSubItems && isSectionOpen && (
                    <div className="pl-7 pr-1 py-1 space-y-0.5">
                      {section.subItems?.map((sub) => {
                        const isSubActive = effectiveModule === sub.id;

                        return (
                          <button
                            key={sub.id}
                            type="button"
                            onClick={() => handleSubItemClick(sub.id)}
                            className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left transition-colors cursor-pointer text-[11px] ${
                              isSubActive
                                ? 'text-emerald-400 font-extrabold bg-zinc-900/90 border border-emerald-500/30 shadow-2xs'
                                : 'text-zinc-400 hover:text-white hover:bg-zinc-900/60'
                            }`}
                          >
                            <div className="flex items-center gap-1.5 truncate">
                              {sub.icon ? (
                                <span className={isSubActive ? 'text-emerald-400 shrink-0' : 'text-zinc-500 shrink-0'}>
                                  {sub.icon}
                                </span>
                              ) : (
                                <span className={isSubActive ? 'text-emerald-400 font-bold' : 'text-zinc-600'}>
                                  {isSubActive ? '•' : '◦'}
                                </span>
                              )}
                              <span className="truncate">{sub.label}</span>
                            </div>

                            {sub.shortcut && (
                              <kbd
                                className={`font-mono text-[9px] font-bold px-1 py-0.2 rounded border shadow-2xs shrink-0 ${
                                  isSubActive
                                    ? 'bg-zinc-800 text-emerald-300 border-zinc-700'
                                    : 'bg-zinc-900 text-zinc-400 border-zinc-800'
                                }`}
                              >
                                {sub.shortcut}
                              </kbd>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </nav>
        </div>

        {/* Botão Sair do Sistema / Logout */}
        <div className="p-2 border-t border-zinc-800/80">
          <button
            type="button"
            onClick={() => {
              onCloseMobile();
              if (onRequestLogout) {
                onRequestLogout();
              } else {
                Database.logout();
                toast.info('Sessão encerrada com sucesso.');
              }
            }}
            className={`w-full flex items-center ${
              isMinimized ? 'justify-center p-2' : 'justify-between px-3 py-2'
            } text-zinc-400 hover:text-rose-400 hover:bg-rose-950/20 border border-transparent hover:border-rose-900/40 rounded-xl transition-all text-xs font-bold cursor-pointer group`}
            title="Encerrar sessão e voltar para a tela de login"
          >
            <div className="flex items-center gap-2">
              <LogOut size={16} className="text-zinc-500 group-hover:text-rose-400" />
              {!isMinimized && <span>Sair do Sistema</span>}
            </div>
            {!isMinimized && (
              <span className="text-[10px] text-zinc-500 group-hover:text-rose-400 font-mono">
                {currentUser.login}
              </span>
            )}
          </button>
        </div>

        {/* Rodapé da Barra Lateral: GestãoFácil ERP v1.0.0 */}
        <div className="p-2.5 border-t border-zinc-800/80 text-[11px] text-zinc-400 font-medium text-center shrink-0">
          {!isMinimized ? (
            <div className="flex flex-col items-start gap-0.5 text-left">
              <div className="flex items-center justify-between w-full">
                <span className="font-bold text-white tracking-wide">GestãoFácil ERP</span>
                <span className="font-mono text-[10px] text-emerald-400 bg-emerald-950/70 border border-emerald-800/60 px-1 py-0.2 rounded">
                  v1.0.0
                </span>
              </div>
              <span className="text-[9px] text-zinc-500 truncate w-full">
                Crescimento inteligente, gestão de verdade
              </span>
            </div>
          ) : (
            <span className="font-mono text-[9px] block text-emerald-400 font-bold">GF</span>
          )}
        </div>
      </aside>
    </>
  );
};
