import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  Building2,
  Calendar,
  ChevronDown,
  ChevronRight,
  Edit2,
  Filter,
  History,
  Info,
  Lock,
  Plus,
  Power,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Database } from '../../services/db';
import { auth, getCachedFirestoreUserProfile } from '../../services/firebase';
import { formatCurrency } from '../../services/pricingEngine';
import { toast } from '../../services/toast';
import {
  ManagerialVariableExpense,
  VariableExpenseApplicationRule,
  VariableExpenseBase,
  VariableExpenseCalculationType,
  VariableExpenseCategory,
  VariableExpenseScope,
  VariableExpenseValueHistoryEntry,
} from '../../types';
import {
  calculateOrderProfitabilityReport,
  getVariableExpenseCategoryLabel,
  OrderProfitabilityItem,
  VARIABLE_EXPENSE_CATEGORIES,
} from '../../services/orderProfitabilityEngine';

type ActiveTab = 'relatorio' | 'despesas_variaveis';
export type MonthlyPeriodPreset =
  | 'mes_atual'
  | 'mes_anterior'
  | 'dois_meses_anteriores'
  | 'manual';

export interface ResolvedMonthlyPeriod {
  monthKey: string; // YYYY-MM
  year: number;
  month: number; // 1..12
  startDate: string; // YYYY-MM-01
  endDate: string; // YYYY-MM-DD (último dia real do mês: 28, 29, 30 ou 31)
  daysInMonth: number;
  monthLabel: string; // Ex.: "Abril/2026"
  shortLabel: string; // Ex.: "Abr/2026"
  isCurrentMonth: boolean;
}

export interface OrderProfitabilityViewProps {
  /** Opcional (uso em testes/diagnóstico): mês inicial no formato YYYY-MM. Padrão: mês atual. */
  initialMonthKey?: string;
  /** Opcional (uso em testes/diagnóstico): data de referência YYYY-MM-DD. Padrão: hoje local. */
  referenceTodayIso?: string;
}
type SortField =
  | 'orderDate'
  | 'orderNumber'
  | 'netRevenue'
  | 'grossProfit'
  | 'estimatedNetProfit'
  | 'estimatedNetMarginPercent';

interface VariableExpenseFormState {
  companyId: string;
  description: string;
  category: VariableExpenseCategory;
  scope: VariableExpenseScope;
  productId: string;
  productSearch: string;
  applicationRule: VariableExpenseApplicationRule;
  calculationType: VariableExpenseCalculationType;
  base: VariableExpenseBase;
  rate: string;
  startDate: string;
  endDate: string;
  notes: string;
  valueChangeMode: '' | 'keep_values' | 'correct_original' | 'register_adjustment';
  valueChangeEffectiveFrom: string;
  valueChangeNote: string;
}

export interface VariableExpenseEditHistoryContext {
  sortedHistory: VariableExpenseValueHistoryEntry[];
  hasMultipleRevisions: boolean;
  originalEntry: VariableExpenseValueHistoryEntry | null;
  currentEntry: VariableExpenseValueHistoryEntry | null;
}

export function resolveVariableExpenseEditContext(
  expense: ManagerialVariableExpense | null
): VariableExpenseEditHistoryContext {
  if (!expense) {
    return {
      sortedHistory: [],
      hasMultipleRevisions: false,
      originalEntry: null,
      currentEntry: null,
    };
  }
  const sortedHistory = Array.isArray(expense.valueHistory)
    ? [...expense.valueHistory].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
    : [];
  const originalEntry = sortedHistory[0] || null;
  const currentEntry =
    sortedHistory.length > 0 ? sortedHistory[sortedHistory.length - 1] : null;
  return {
    sortedHistory,
    hasMultipleRevisions: sortedHistory.length >= 2,
    originalEntry,
    currentEntry,
  };
}

export function getCostOriginShortLabel(item: Pick<OrderProfitabilityItem, 'costOrigin' | 'isMixedCostOrigin'>): string {
  switch (item.costOrigin) {
    case 'historico':
      return 'Custo histórico';
    case 'custo_atual_empresa':
      return item.isMixedCostOrigin ? 'Parcial custo atual empresa' : 'Custo atual empresa';
    case 'custo_atual_geral':
      return item.isMixedCostOrigin ? 'Parcial custo atual geral' : 'Custo atual geral';
    case 'ausente':
      return item.isMixedCostOrigin ? 'Custo parcial ausente' : 'Sem custo (R$ 0,00)';
    default:
      return 'Estimado';
  }
}

export function formatCostOriginMemoryDetail(
  item: Pick<OrderProfitabilityItem, 'costOrigin' | 'costOriginItemCounts' | 'isMixedCostOrigin'>
): string {
  const c = item.costOriginItemCounts;
  if (!item.isMixedCostOrigin) {
    switch (item.costOrigin) {
      case 'historico':
        return 'Histórico gravado na venda';
      case 'custo_atual_empresa':
        return 'Custo atual cadastrado na empresa (estimativa)';
      case 'custo_atual_geral':
        return 'Custo geral atual do produto (estimativa)';
      case 'ausente':
        return 'Sem custo disponível — utilizado R$ 0,00';
      default:
        return 'Estimado';
    }
  }
  const parts: string[] = [];
  if (c.historico > 0) parts.push(`Histórico: ${c.historico}`);
  if (c.custo_atual_empresa > 0) parts.push(`Atual empresa: ${c.custo_atual_empresa}`);
  if (c.custo_atual_geral > 0) parts.push(`Atual geral: ${c.custo_atual_geral}`);
  if (c.ausente > 0) parts.push(`Sem custo: ${c.ausente}`);
  return parts.join(' · ');
}

function formatTodayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatDateBr(dateIso?: string): string {
  if (!dateIso || dateIso.length < 10) return '—';
  const [y, m, d] = dateIso.slice(0, 10).split('-');
  if (!y || !m || !d) return dateIso;
  return `${d}/${m}/${y}`;
}

const MONTH_NAMES_PT_FULL = [
  'Janeiro',
  'Fevereiro',
  'Março',
  'Abril',
  'Maio',
  'Junho',
  'Julho',
  'Agosto',
  'Setembro',
  'Outubro',
  'Novembro',
  'Dezembro',
];

function formatMonthBr(monthKey: string): string {
  if (!monthKey || monthKey.length < 7) return monthKey;
  const [y, m] = monthKey.split('-');
  const names = [
    'Jan',
    'Fev',
    'Mar',
    'Abr',
    'Mai',
    'Jun',
    'Jul',
    'Ago',
    'Set',
    'Out',
    'Nov',
    'Dez',
  ];
  const idx = Number(m) - 1;
  return `${names[idx] || m}/${y}`;
}

export function isValidMonthKey(value?: string | null): value is string {
  if (!value || typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

/**
 * Desloca uma competência YYYY-MM por `deltaMonths` meses usando calendário UTC,
 * tratando automaticamente viradas de ano (ex.: 2026-01 - 2 meses => 2025-11).
 */
export function shiftMonthKey(baseMonthKey: string, deltaMonths: number): string {
  const safeBase = isValidMonthKey(baseMonthKey)
    ? baseMonthKey.trim()
    : formatTodayLocalIso().slice(0, 7);
  const [yStr, mStr] = safeBase.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1 + deltaMonths, 1));
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  return `${String(y).padStart(4, '0')}-${m}`;
}

/**
 * Resolve o intervalo completo de um mês-calendário YYYY-MM (do dia 01 ao último dia real
 * do mês: 28, 29 em anos bissextos, 30 ou 31), usando aritmética UTC imune a fuso horário.
 */
export function resolveMonthlyPeriod(
  monthKey: string,
  todayIso: string
): ResolvedMonthlyPeriod {
  const cleanToday = (todayIso || formatTodayLocalIso()).slice(0, 10);
  const todayMonthKey = cleanToday.slice(0, 7);
  const safeMonthKey = isValidMonthKey(monthKey) ? monthKey.trim() : todayMonthKey;
  const [yStr, mStr] = safeMonthKey.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, '0');
  const dd = String(daysInMonth).padStart(2, '0');
  const monthName = MONTH_NAMES_PT_FULL[month - 1] || mm;

  return {
    monthKey: safeMonthKey,
    year,
    month,
    startDate: `${String(year).padStart(4, '0')}-${mm}-01`,
    endDate: `${String(year).padStart(4, '0')}-${mm}-${dd}`,
    daysInMonth,
    monthLabel: `${monthName}/${year}`,
    shortLabel: formatMonthBr(safeMonthKey),
    isCurrentMonth: safeMonthKey === todayMonthKey,
  };
}

/**
 * Identifica qual atalho mensal corresponde à competência informada frente à data atual.
 */
export function resolvePresetForMonthKey(
  monthKey: string,
  todayIso: string
): MonthlyPeriodPreset {
  const currentMonthKey = (todayIso || formatTodayLocalIso()).slice(0, 7);
  if (monthKey === currentMonthKey) return 'mes_atual';
  if (monthKey === shiftMonthKey(currentMonthKey, -1)) return 'mes_anterior';
  if (monthKey === shiftMonthKey(currentMonthKey, -2)) return 'dois_meses_anteriores';
  return 'manual';
}

/**
 * Resolve a seleção de qualquer atalho mensal obrigatório do relatório:
 * 1. Mês atual | 2. Mês anterior | 3. Dois meses anteriores | 4. Seleção manual de mês/ano.
 */
export function resolveMonthlyPresetSelection(
  preset: MonthlyPeriodPreset,
  todayIso: string,
  manualMonthKey?: string
): { preset: MonthlyPeriodPreset; period: ResolvedMonthlyPeriod } {
  const currentMonthKey = (todayIso || formatTodayLocalIso()).slice(0, 7);
  let targetMonthKey = currentMonthKey;

  if (preset === 'mes_anterior') {
    targetMonthKey = shiftMonthKey(currentMonthKey, -1);
  } else if (preset === 'dois_meses_anteriores') {
    targetMonthKey = shiftMonthKey(currentMonthKey, -2);
  } else if (preset === 'manual') {
    targetMonthKey = isValidMonthKey(manualMonthKey) ? manualMonthKey.trim() : currentMonthKey;
  }

  return {
    preset,
    period: resolveMonthlyPeriod(targetMonthKey, todayIso),
  };
}

function formatPercent(val: number | null | undefined, decimals = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'N/A';
  return `${val.toFixed(decimals).replace('.', ',')}%`;
}

function getCalculationTypeLabel(type: VariableExpenseCalculationType): string {
  switch (type) {
    case 'percentual':
      return 'Percentual (%)';
    case 'valor_fixo_unidade':
      return 'Valor fixo por unidade (R$)';
    case 'valor_fixo_pedido':
      return 'Valor fixo por pedido (R$)';
    default:
      return type;
  }
}

function getBaseLabel(base?: VariableExpenseBase): string {
  switch (base) {
    case 'faturamento_liquido':
      return 'Faturamento Líquido';
    case 'faturamento_bruto':
      return 'Faturamento Bruto';
    case 'lucro_bruto':
      return 'Lucro Bruto';
    default:
      return 'Faturamento Líquido';
  }
}

function formatRuleRateDisplay(
  rate: number,
  calculationType: VariableExpenseCalculationType,
  base?: VariableExpenseBase
): string {
  if (calculationType === 'percentual') {
    return `${rate.toFixed(2).replace('.', ',')}% s/ ${getBaseLabel(base)}`;
  }
  if (calculationType === 'valor_fixo_unidade') {
    return `${formatCurrency(rate)} / un.`;
  }
  return `${formatCurrency(rate)} / pedido`;
}

function getCategoryGuidanceHint(category: VariableExpenseCategory): string | null {
  switch (category) {
    case 'impostos_sobre_vendas':
      return 'Imposto estimado sobre vendas (ex.: Simples Nacional, ICMS gerencial). Incide apenas neste relatório.';
    case 'comissoes_extras':
      return 'Comissão adicional à comissão nativa do vendedor já calculada automaticamente pelo cadastro do usuário.';
    case 'taxas_financeiras':
      return 'Taxa financeira adicional às taxas nativas dos meios de pagamento (cartão/Pix/boleto já apurados automaticamente).';
    default:
      return null;
  }
}

function getCategoryShortClassification(category: VariableExpenseCategory): string {
  switch (category) {
    case 'impostos_sobre_vendas':
      return 'Imposto estimado';
    case 'comissoes_extras':
      return 'Comissão adicional';
    case 'taxas_financeiras':
      return 'Taxa adicional';
    default:
      return getVariableExpenseCategoryLabel(category);
  }
}

export const OrderProfitabilityView: React.FC<OrderProfitabilityViewProps> = ({
  initialMonthKey,
  referenceTodayIso,
} = {}) => {
  const [dbState, setDbState] = useState(Database.getState());

  useEffect(() => {
    return Database.subscribe(() => {
      setDbState({ ...Database.getState() });
    });
  }, []);

  const currentUser = Database.getCurrentUser();
  const currentCompany = Database.getCurrentCompany();

  // Verificação dupla de segurança: perfil local ERP + perfil Firestore em cache quando autenticado
  const isAuthorizedGeneralAdmin = useMemo(() => {
    if (!Database.isGeneralAdminAuthorized(currentUser)) return false;
    const fbUid = auth.currentUser?.uid;
    if (fbUid) {
      const cached = getCachedFirestoreUserProfile(fbUid);
      if (cached && (cached.role !== 'admin' || cached.status === 'inativo')) {
        return false;
      }
    }
    return true;
  }, [currentUser, dbState.users, dbState.currentUserId]);

  const todayIso = useMemo(
    () =>
      referenceTodayIso && /^\d{4}-\d{2}-\d{2}$/.test(referenceTodayIso)
        ? referenceTodayIso
        : formatTodayLocalIso(),
    [referenceTodayIso]
  );
  const companies = dbState.companies || [];
  const products = dbState.products || [];
  const users = dbState.users || [];

  const companyDisplayNameById = useMemo(() => {
    const map = new Map<string, string>();
    companies.forEach((c) => {
      const unitTag = c.type === 'matriz' ? 'Matriz' : 'Filial';
      map.set(c.id, `${c.tradeName || c.name} (${unitTag})`);
    });
    return map;
  }, [companies]);

  // Navegação interna entre as duas abas
  const [activeTab, setActiveTab] = useState<ActiveTab>('relatorio');

  // Filtros — Aba 1 (Relatório de Rentabilidade — Seleção Mensal Padronizada)
  const initialResolvedMonthKey = isValidMonthKey(initialMonthKey)
    ? initialMonthKey.trim()
    : todayIso.slice(0, 7);
  const [selectedMonthKey, setSelectedMonthKey] = useState<string>(initialResolvedMonthKey);
  const [periodPreset, setPeriodPreset] = useState<MonthlyPeriodPreset>(() =>
    resolvePresetForMonthKey(initialResolvedMonthKey, todayIso)
  );
  const monthInputRef = useRef<HTMLInputElement | null>(null);
  const resolvedPeriod = useMemo(
    () => resolveMonthlyPeriod(selectedMonthKey, todayIso),
    [selectedMonthKey, todayIso]
  );
  const startDate = resolvedPeriod.startDate;
  const endDate = resolvedPeriod.endDate;
  const [companyFilter, setCompanyFilter] = useState<string>(
    currentCompany?.id || companies[0]?.id || 'comp-matriz'
  );
  const [searchOrderNumber, setSearchOrderNumber] = useState<string>('');
  const [searchCustomer, setSearchCustomer] = useState<string>('');
  const [selectedSellerId, setSelectedSellerId] = useState<string>('');
  const [searchSellerText, setSearchSellerText] = useState<string>('');
  const [sortField, setSortField] = useState<SortField>('orderDate');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [expandedOrderIds, setExpandedOrderIds] = useState<Record<string, boolean>>({});
  const [showReconciliation, setShowReconciliation] = useState<boolean>(true);

  // Filtros — Aba 2 (Despesas Variáveis)
  const [varCompanyFilter, setVarCompanyFilter] = useState<string>('todas');
  const [varSearchTerm, setVarSearchTerm] = useState<string>('');
  const [varCategoryFilter, setVarCategoryFilter] = useState<string>('todas');
  const [varScopeFilter, setVarScopeFilter] = useState<'todos' | VariableExpenseScope>('todos');
  const [varStatusFilter, setVarStatusFilter] = useState<'todos' | 'ativo' | 'inativo'>('todos');

  // Modais — Aba 2 (Cadastro/Edição, Histórico, Inativação, Exclusão)
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<ManagerialVariableExpense | null>(null);
  const [historyExpense, setHistoryExpense] = useState<ManagerialVariableExpense | null>(null);
  const [inactivateTarget, setInactivateTarget] = useState<ManagerialVariableExpense | null>(null);
  const [inactivateDate, setInactivateDate] = useState<string>(todayIso);
  const [deleteTarget, setDeleteTarget] = useState<ManagerialVariableExpense | null>(null);

  const defaultValidCompanyId = useMemo(() => {
    if (companyFilter && companyFilter !== 'todas' && companies.some((c) => c.id === companyFilter)) {
      return companyFilter;
    }
    if (currentCompany?.id && companies.some((c) => c.id === currentCompany.id)) {
      return currentCompany.id;
    }
    return companies[0]?.id || 'comp-matriz';
  }, [companyFilter, currentCompany?.id, companies]);

  const [formState, setFormState] = useState<VariableExpenseFormState>({
    companyId: defaultValidCompanyId,
    description: '',
    category: 'impostos_sobre_vendas',
    scope: 'geral',
    productId: '',
    productSearch: '',
    applicationRule: 'adicional',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: '',
    startDate: `${todayIso.slice(0, 7)}-01`,
    endDate: '',
    notes: '',
    valueChangeMode: '',
    valueChangeEffectiveFrom: todayIso,
    valueChangeNote: '',
  });

  // Dados exclusivos de Despesas Variáveis (consultados somente quando Admin Geral)
  const allVariableExpenses = useMemo(() => {
    if (!isAuthorizedGeneralAdmin) return [];
    return Database.getVariableExpenses(undefined, currentUser);
  }, [isAuthorizedGeneralAdmin, dbState.variableExpenses, currentUser]);

  const allFixedExpenses = useMemo(() => {
    if (!isAuthorizedGeneralAdmin) return [];
    return Database.getFixedExpenses(undefined, currentUser);
  }, [isAuthorizedGeneralAdmin, dbState.fixedExpenses, currentUser]);

  // Motor Oficial de Rentabilidade Estimada por Pedido (ZERO duplicação de fórmulas)
  const report = useMemo(() => {
    if (!isAuthorizedGeneralAdmin) return null;
    const safeStart = startDate && endDate && startDate <= endDate ? startDate : endDate || todayIso;
    const safeEnd = startDate && endDate && startDate <= endDate ? endDate : startDate || todayIso;
    return calculateOrderProfitabilityReport({
      orders: dbState.orders || [],
      salesReturns: dbState.salesReturns || [],
      products,
      paymentMethods: dbState.paymentMethods || [],
      users,
      companies,
      fixedExpenses: allFixedExpenses,
      variableExpenses: allVariableExpenses,
      companyFilter,
      startDate: safeStart,
      endDate: safeEnd,
      todayIso,
      searchOrderNumber,
      searchCustomer,
      searchSeller: searchSellerText,
      sellerId: selectedSellerId || undefined,
    });
  }, [
    isAuthorizedGeneralAdmin,
    dbState.orders,
    dbState.salesReturns,
    products,
    dbState.paymentMethods,
    users,
    companies,
    allFixedExpenses,
    allVariableExpenses,
    companyFilter,
    startDate,
    endDate,
    todayIso,
    searchOrderNumber,
    searchCustomer,
    searchSellerText,
    selectedSellerId,
  ]);

  const sortedOrders = useMemo(() => {
    if (!report) return [];
    const list = [...report.orders];
    list.sort((a, b) => {
      let cmp = 0;
      switch (sortField) {
        case 'orderDate':
          cmp = a.orderDate.localeCompare(b.orderDate) || a.orderNumber.localeCompare(b.orderNumber);
          break;
        case 'orderNumber':
          cmp = a.orderNumber.localeCompare(b.orderNumber, 'pt-BR', { numeric: true });
          break;
        case 'netRevenue':
          cmp = a.netRevenue - b.netRevenue;
          break;
        case 'grossProfit':
          cmp = a.grossProfit - b.grossProfit;
          break;
        case 'estimatedNetProfit':
          cmp = a.estimatedNetProfit - b.estimatedNetProfit;
          break;
        case 'estimatedNetMarginPercent':
          cmp = (a.estimatedNetMarginPercent ?? -999999) - (b.estimatedNetMarginPercent ?? -999999);
          break;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
    return list;
  }, [report, sortField, sortDir]);

  const filteredVariableExpenses = useMemo(() => {
    const q = varSearchTerm.trim().toLowerCase();
    return allVariableExpenses.filter((item) => {
      if (varCompanyFilter !== 'todas' && item.companyId !== varCompanyFilter) return false;
      if (varCategoryFilter !== 'todas' && item.category !== varCategoryFilter) return false;
      if (varScopeFilter !== 'todos' && item.scope !== varScopeFilter) return false;
      if (varStatusFilter !== 'todos' && item.status !== varStatusFilter) return false;
      if (q) {
        const matchDesc = item.description.toLowerCase().includes(q);
        const matchProd =
          (item.productDescription || '').toLowerCase().includes(q) ||
          (item.productCode || '').toLowerCase().includes(q);
        const matchCat = getVariableExpenseCategoryLabel(item.category).toLowerCase().includes(q);
        const matchNotes = (item.notes || '').toLowerCase().includes(q);
        if (!matchDesc && !matchProd && !matchCat && !matchNotes) return false;
      }
      return true;
    });
  }, [
    allVariableExpenses,
    varCompanyFilter,
    varCategoryFilter,
    varScopeFilter,
    varStatusFilter,
    varSearchTerm,
  ]);

  const activeVariableCount = useMemo(
    () => allVariableExpenses.filter((v) => v.status === 'ativo').length,
    [allVariableExpenses]
  );

  const filteredProductsForForm = useMemo(() => {
    const q = formState.productSearch.trim().toLowerCase();
    const list = products.filter((p) => p.status !== 'inativo' || p.id === formState.productId);
    if (!q) return list.slice(0, 80);
    return list
      .filter(
        (p) =>
          (p.description || '').toLowerCase().includes(q) ||
          (p.code || '').toLowerCase().includes(q) ||
          (p.barcode || '').toLowerCase().includes(q)
      )
      .slice(0, 80);
  }, [products, formState.productSearch, formState.productId]);

  const sellerOptions = useMemo(() => {
    return [...users].sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  }, [users]);

  // Handlers de filtros da Aba 1 (Período Mensal)
  const handleSelectPeriodPreset = (preset: MonthlyPeriodPreset) => {
    if (preset === 'manual') {
      setPeriodPreset('manual');
      try {
        monthInputRef.current?.focus();
      } catch {
        // Ambiente sem DOM interativo
      }
      return;
    }
    const { period } = resolveMonthlyPresetSelection(preset, todayIso, selectedMonthKey);
    setPeriodPreset(preset);
    setSelectedMonthKey(period.monthKey);
  };

  const handleSelectManualMonth = (rawMonthKey: string) => {
    if (!isValidMonthKey(rawMonthKey)) return;
    const normalized = rawMonthKey.trim();
    setSelectedMonthKey(normalized);
    setPeriodPreset(resolvePresetForMonthKey(normalized, todayIso));
  };

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir('desc');
    }
  };

  const toggleOrderExpansion = (orderId: string) => {
    setExpandedOrderIds((prev) => ({ ...prev, [orderId]: !prev[orderId] }));
  };

  const hasSecondaryFilters = Boolean(
    searchOrderNumber.trim() ||
      searchCustomer.trim() ||
      selectedSellerId ||
      searchSellerText.trim()
  );

  const clearSecondaryFilters = () => {
    setSearchOrderNumber('');
    setSearchCustomer('');
    setSelectedSellerId('');
    setSearchSellerText('');
  };

  // Handlers do CRUD de Despesas Variáveis (Aba 2)
  const openCreateModal = () => {
    if (!isAuthorizedGeneralAdmin) return;
    const preselectedCompany =
      varCompanyFilter !== 'todas' ? varCompanyFilter : defaultValidCompanyId;
    setEditingExpense(null);
    setFormState({
      companyId: preselectedCompany,
      description: '',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      productId: '',
      productSearch: '',
      applicationRule: 'adicional',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: '',
      startDate: `${todayIso.slice(0, 7)}-01`,
      endDate: '',
      notes: '',
      valueChangeMode: '',
      valueChangeEffectiveFrom: todayIso,
      valueChangeNote: '',
    });
    setIsFormOpen(true);
  };

  const editingEditContext = useMemo(
    () => resolveVariableExpenseEditContext(editingExpense),
    [editingExpense]
  );

  const openEditModal = (expense: ManagerialVariableExpense) => {
    if (!isAuthorizedGeneralAdmin) return;
    const ctx = resolveVariableExpenseEditContext(expense);
    setEditingExpense(expense);
    setFormState({
      companyId: expense.companyId,
      description: expense.description,
      category: expense.category,
      scope: expense.scope,
      productId: expense.productId || '',
      productSearch: expense.productDescription || expense.productCode || '',
      applicationRule: expense.applicationRule || 'adicional',
      calculationType: expense.calculationType,
      base: expense.base || 'faturamento_liquido',
      rate: String(expense.rate),
      startDate: expense.startDate,
      endDate: expense.endDate || '',
      notes: expense.notes || '',
      valueChangeMode: ctx.hasMultipleRevisions ? 'keep_values' : '',
      valueChangeEffectiveFrom: todayIso,
      valueChangeNote: '',
    });
    setIsFormOpen(true);
  };

  const handleSelectMultiRevisionMode = (
    mode: 'keep_values' | 'correct_original' | 'register_adjustment'
  ) => {
    if (!editingExpense) return;
    if (mode === 'correct_original' && editingEditContext.originalEntry) {
      const orig = editingEditContext.originalEntry;
      setFormState((prev) => ({
        ...prev,
        valueChangeMode: 'correct_original',
        rate: String(orig.rate),
        calculationType: orig.calculationType || editingExpense.calculationType,
        base: orig.base || 'faturamento_liquido',
      }));
      return;
    }
    setFormState((prev) => ({
      ...prev,
      valueChangeMode: mode,
      rate: String(editingExpense.rate),
      calculationType: editingExpense.calculationType,
      base: editingExpense.base || 'faturamento_liquido',
    }));
  };

  const isEditingValueOrRuleChanged = useMemo(() => {
    if (!editingExpense) return false;
    const parsedRate = Number(String(formState.rate).replace(',', '.'));
    const rateChanged = Number.isFinite(parsedRate) && Math.abs(parsedRate - editingExpense.rate) > 1e-9;
    const typeChanged = formState.calculationType !== editingExpense.calculationType;
    const nextBase = formState.calculationType === 'percentual' ? formState.base : undefined;
    const baseChanged = nextBase !== (editingExpense.base || undefined);
    return rateChanged || typeChanged || baseChanged;
  }, [editingExpense, formState.rate, formState.calculationType, formState.base]);

  const handleSaveVariableExpense = (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthorizedGeneralAdmin) {
      toast.error('Acesso exclusivo do Administrador Geral.', 'Acesso Negado');
      return;
    }

    const parsedRate = Number(String(formState.rate).replace(',', '.'));
    const isKeepingMultiValues =
      Boolean(editingExpense) &&
      editingEditContext.hasMultipleRevisions &&
      formState.valueChangeMode === 'keep_values';

    if (!isKeepingMultiValues && (!Number.isFinite(parsedRate) || parsedRate <= 0)) {
      toast.error('Informe uma taxa ou valor válido maior que zero.', 'Validação');
      return;
    }

    if (!formState.companyId || formState.companyId === 'todas') {
      toast.error(
        'Selecione explicitamente a empresa responsável pelo lançamento (Matriz ou Filial).',
        'Empresa Obrigatória'
      );
      return;
    }

    if (formState.scope === 'produto') {
      if (!formState.productId) {
        toast.error('Selecione o produto para despesas com escopo por produto.', 'Produto Obrigatório');
        return;
      }
      if (formState.calculationType === 'valor_fixo_pedido') {
        toast.error(
          'Despesas específicas por produto não permitem "Valor fixo por pedido". Use percentual ou valor fixo por unidade.',
          'Regra de Cálculo'
        );
        return;
      }
    }

    try {
      if (!editingExpense) {
        Database.createVariableExpense(
          {
            companyId: formState.companyId,
            description: formState.description.trim(),
            category: formState.category,
            scope: formState.scope,
            productId: formState.scope === 'produto' ? formState.productId : undefined,
            applicationRule:
              formState.scope === 'produto' ? formState.applicationRule : 'adicional',
            calculationType: formState.calculationType,
            base: formState.calculationType === 'percentual' ? formState.base : undefined,
            rate: parsedRate,
            startDate: formState.startDate,
            endDate: formState.endDate || undefined,
            notes: formState.notes.trim() || undefined,
          },
          currentUser
        );
        toast.success('Despesa variável gerencial cadastrada com sucesso.', 'Cadastro Salvo');
      } else if (editingEditContext.hasMultipleRevisions) {
        // Fluxo explícito para despesas com 2 ou mais vigências no histórico
        const mode = formState.valueChangeMode || 'keep_values';

        if (mode === 'register_adjustment' && !isEditingValueOrRuleChanged) {
          toast.error(
            'Para registrar um novo reajuste, informe uma taxa, forma de cálculo ou base diferente do valor atualmente vigente.',
            'Reajuste Sem Alteração'
          );
          return;
        }

        if (mode === 'keep_values') {
          Database.updateVariableExpense(
            editingExpense.id,
            {
              expectedCompanyId: editingExpense.companyId,
              description: formState.description.trim(),
              category: formState.category,
              scope: formState.scope,
              productId: formState.scope === 'produto' ? formState.productId : null,
              applicationRule:
                formState.scope === 'produto' ? formState.applicationRule : 'adicional',
              calculationType: editingExpense.calculationType,
              base:
                editingExpense.calculationType === 'percentual'
                  ? editingExpense.base || 'faturamento_liquido'
                  : null,
              rate: editingExpense.rate,
              startDate: formState.startDate,
              endDate: formState.endDate || null,
              notes: formState.notes.trim(),
            },
            currentUser
          );
          toast.success(
            'Dados cadastrais atualizados preservando todas as vigências existentes.',
            'Atualização Concluída'
          );
        } else if (mode === 'correct_original') {
          Database.updateVariableExpense(
            editingExpense.id,
            {
              expectedCompanyId: editingExpense.companyId,
              description: formState.description.trim(),
              category: formState.category,
              scope: formState.scope,
              productId: formState.scope === 'produto' ? formState.productId : null,
              applicationRule:
                formState.scope === 'produto' ? formState.applicationRule : 'adicional',
              calculationType: editingExpense.calculationType,
              base:
                editingExpense.calculationType === 'percentual'
                  ? editingExpense.base || 'faturamento_liquido'
                  : null,
              rate: editingExpense.rate,
              startDate: formState.startDate,
              endDate: formState.endDate || null,
              notes: formState.notes.trim(),
              valueChangeMode: 'correct_original',
              originalRate: parsedRate,
              originalCalculationType: formState.calculationType,
              originalBase: formState.calculationType === 'percentual' ? formState.base : null,
            },
            currentUser
          );
          toast.success(
            'Lançamento original corrigido preservando integralmente os reajustes posteriores.',
            'Atualização Concluída'
          );
        } else {
          Database.updateVariableExpense(
            editingExpense.id,
            {
              expectedCompanyId: editingExpense.companyId,
              description: formState.description.trim(),
              category: formState.category,
              scope: formState.scope,
              productId: formState.scope === 'produto' ? formState.productId : null,
              applicationRule:
                formState.scope === 'produto' ? formState.applicationRule : 'adicional',
              calculationType: formState.calculationType,
              base: formState.calculationType === 'percentual' ? formState.base : null,
              rate: parsedRate,
              startDate: formState.startDate,
              endDate: formState.endDate || null,
              notes: formState.notes.trim(),
              valueChangeMode: 'register_adjustment',
              valueChangeEffectiveFrom: formState.valueChangeEffectiveFrom || todayIso,
              valueChangeNote: formState.valueChangeNote.trim() || undefined,
            },
            currentUser
          );
          toast.success('Novo reajuste registrado com nova vigência histórica.', 'Atualização Concluída');
        }
      } else {
        // Fluxo simples preservado para despesas com apenas 1 vigência
        if (isEditingValueOrRuleChanged && !formState.valueChangeMode) {
          toast.error(
            'Selecione se a alteração de taxa/valor é uma correção do lançamento original ou um reajuste com nova vigência.',
            'Modo de Alteração Obrigatório'
          );
          return;
        }

        const singleMode =
          formState.valueChangeMode === 'correct_original' ||
          formState.valueChangeMode === 'register_adjustment'
            ? formState.valueChangeMode
            : undefined;

        Database.updateVariableExpense(
          editingExpense.id,
          {
            expectedCompanyId: editingExpense.companyId,
            description: formState.description.trim(),
            category: formState.category,
            scope: formState.scope,
            productId: formState.scope === 'produto' ? formState.productId : null,
            applicationRule:
              formState.scope === 'produto' ? formState.applicationRule : 'adicional',
            calculationType: formState.calculationType,
            base: formState.calculationType === 'percentual' ? formState.base : null,
            rate: parsedRate,
            startDate: formState.startDate,
            endDate: formState.endDate || null,
            notes: formState.notes.trim(),
            ...(isEditingValueOrRuleChanged && singleMode
              ? {
                  valueChangeMode: singleMode,
                  ...(singleMode === 'correct_original'
                    ? {
                        originalRate: parsedRate,
                        originalCalculationType: formState.calculationType,
                        originalBase:
                          formState.calculationType === 'percentual' ? formState.base : null,
                      }
                    : {
                        valueChangeEffectiveFrom: formState.valueChangeEffectiveFrom || todayIso,
                        valueChangeNote: formState.valueChangeNote.trim() || undefined,
                      }),
                }
              : {}),
          },
          currentUser
        );
        toast.success(
          singleMode === 'correct_original'
            ? 'Lançamento original corrigido preservando o histórico existente.'
            : singleMode === 'register_adjustment'
            ? 'Reajuste registrado com nova vigência histórica.'
            : 'Despesa variável atualizada com sucesso.',
          'Atualização Concluída'
        );
      }
      setIsFormOpen(false);
      setEditingExpense(null);
    } catch (err: any) {
      toast.error(err?.message || 'Não foi possível salvar a despesa variável.', 'Erro ao Salvar');
    }
  };

  const handleConfirmInactivate = () => {
    if (!inactivateTarget || !isAuthorizedGeneralAdmin) return;
    try {
      Database.toggleVariableExpenseStatus(
        inactivateTarget.id,
        {
          inactiveFrom: inactivateDate || todayIso,
          expectedCompanyId: inactivateTarget.companyId,
        },
        currentUser
      );
      toast.success(
        `Despesa "${inactivateTarget.description}" inativada a partir de ${formatDateBr(
          inactivateDate || todayIso
        )}.`,
        'Status Atualizado'
      );
      setInactivateTarget(null);
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao inativar despesa variável.', 'Erro');
    }
  };

  const handleReactivate = (expense: ManagerialVariableExpense) => {
    if (!isAuthorizedGeneralAdmin) return;
    try {
      Database.toggleVariableExpenseStatus(
        expense.id,
        { expectedCompanyId: expense.companyId },
        currentUser
      );
      toast.success(`Despesa "${expense.description}" reativada com sucesso.`, 'Status Atualizado');
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao reativar despesa variável.', 'Erro');
    }
  };

  const handleConfirmDelete = () => {
    if (!deleteTarget || !isAuthorizedGeneralAdmin) return;
    try {
      Database.deleteVariableExpense(deleteTarget.id, currentUser, deleteTarget.companyId);
      toast.success(`Despesa "${deleteTarget.description}" excluída com sucesso.`, 'Registro Excluído');
      setDeleteTarget(null);
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao excluir despesa variável.', 'Erro');
    }
  };

  // Trava de segurança de camada de componente (bloqueia renderização para qualquer perfil não autorizado)
  if (!isAuthorizedGeneralAdmin) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-slate-50 min-h-[60vh]">
        <div className="w-12 h-12 rounded-xl bg-slate-100 text-slate-500 flex items-center justify-center mb-3 border border-slate-200">
          <Lock size={22} />
        </div>
        <h2 className="text-base font-semibold text-slate-900">
          Acesso Exclusivo do Administrador Geral
        </h2>
        <p className="text-xs text-slate-600 max-w-md mt-1.5 leading-relaxed">
          O relatório Rentabilidade Estimada por Pedido e o cadastro de Despesas Variáveis
          Gerenciais são restritos exclusivamente ao perfil Administrador Geral.
        </p>
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 max-w-[1600px] mx-auto space-y-5">
      {/* Cabeçalho Principal + Abas Internas */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-4 border-b border-slate-200">
        <div className="space-y-1">
          <div className="text-xs text-slate-500 flex items-center gap-1.5">
            <span>Relatórios Gerenciais</span>
            <span aria-hidden="true">/</span>
            <span className="text-slate-700 font-medium">Rentabilidade por Pedido</span>
          </div>
          <h1 className="text-xl sm:text-2xl font-semibold text-slate-900 tracking-tight">
            Rentabilidade Estimada por Pedido
          </h1>
          <p className="text-xs text-slate-500 max-w-3xl">
            Lucro bruto e lucro líquido estimado por pedido com cálculo independente por empresa,
            despesas variáveis gerenciais e rateio mensal de despesas fixas.
          </p>
        </div>

        {/* Controle Segmentado de Abas */}
        <div
          role="tablist"
          aria-label="Seções de Rentabilidade por Pedido"
          className="inline-flex items-center p-1 bg-slate-100 border border-slate-200 rounded-lg self-start lg:self-auto shrink-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'relatorio'}
            onClick={() => setActiveTab('relatorio')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === 'relatorio'
                ? 'bg-white text-slate-900 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Relatório de Rentabilidade
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'despesas_variaveis'}
            onClick={() => setActiveTab('despesas_variaveis')}
            className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === 'despesas_variaveis'
                ? 'bg-white text-slate-900 shadow-2xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Despesas Variáveis ({activeVariableCount}/{allVariableExpenses.length})
          </button>
        </div>
      </div>

      {/* ===================================================================== */}
      {/* ABA 1 — RELATÓRIO DE RENTABILIDADE                                    */}
      {/* ===================================================================== */}
      {activeTab === 'relatorio' && report && (
        <div className="space-y-5">
          {/* Painel de Filtros */}
          <section
            aria-label="Filtros do relatório"
            className="bg-white border border-slate-200 rounded-xl p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                <Filter size={14} className="text-slate-500" />
                <span>Filtros de Consulta</span>
              </div>

              {/* Atalhos de Período Mensal */}
              <div className="flex flex-wrap items-center gap-1 p-0.5 bg-slate-100 rounded-lg">
                {(
                  [
                    { id: 'mes_atual', label: 'Mês Atual' },
                    { id: 'mes_anterior', label: 'Mês Anterior' },
                    { id: 'dois_meses_anteriores', label: 'Dois Meses Anteriores' },
                    { id: 'manual', label: 'Selecionar Mês/Ano' },
                  ] as Array<{ id: MonthlyPeriodPreset; label: string }>
                ).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleSelectPeriodPreset(preset.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      periodPreset === preset.id
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Resumo da Competência Mensal Ativa (padrão dos relatórios gerenciais) */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 pb-1 border-b border-slate-100 text-xs text-slate-600">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-slate-800">
                  Período: {resolvedPeriod.monthLabel} ({formatDateBr(resolvedPeriod.startDate)} a{' '}
                  {formatDateBr(resolvedPeriod.endDate)})
                </span>
                <span className="text-slate-400">·</span>
                <span className="font-mono tabular-nums text-slate-600">
                  {resolvedPeriod.daysInMonth} dias
                </span>
                {resolvedPeriod.isCurrentMonth && (
                  <>
                    <span className="text-slate-400">·</span>
                    <span className="text-amber-700 font-medium">
                      Mês em andamento (fixas apropriadas até {formatDateBr(todayIso)})
                    </span>
                  </>
                )}
              </div>
              <span className="text-[11px] font-medium text-slate-500">
                Relatório gerencial — Lucro líquido em estimativa gerencial
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              {/* Seleção Manual de Mês e Ano (padrão input[type=month] dos relatórios gerenciais) */}
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  Mês / Ano de Referência
                </label>
                <div className="relative">
                  <Calendar
                    size={14}
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                  />
                  <input
                    ref={monthInputRef}
                    type="month"
                    aria-label="Selecionar mês e ano de referência"
                    value={selectedMonthKey}
                    onChange={(e) => handleSelectManualMonth(e.target.value)}
                    className="w-full pl-8 pr-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800 font-medium focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400 tabular-nums cursor-pointer"
                  />
                </div>
              </div>

              {/* Empresa */}
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  Empresa / Unidade
                </label>
                <div className="relative">
                  <Building2
                    size={14}
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                  />
                  <select
                    value={companyFilter}
                    onChange={(e) => setCompanyFilter(e.target.value)}
                    className="w-full pl-8 pr-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.tradeName || c.name} ({c.type === 'matriz' ? 'Matriz' : 'Filial'})
                      </option>
                    ))}
                    <option value="todas">Consolidado (Todas as Unidades)</option>
                  </select>
                </div>
              </div>

              {/* Número do Pedido */}
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">
                  Nº do Pedido
                </label>
                <div className="relative">
                  <Search
                    size={14}
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                  />
                  <input
                    type="text"
                    value={searchOrderNumber}
                    onChange={(e) => setSearchOrderNumber(e.target.value)}
                    placeholder="Ex.: PED-1042"
                    className="w-full pl-8 pr-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400"
                  />
                </div>
              </div>

              {/* Cliente */}
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Cliente</label>
                <input
                  type="text"
                  value={searchCustomer}
                  onChange={(e) => setSearchCustomer(e.target.value)}
                  placeholder="Nome do cliente..."
                  className="w-full px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400"
                />
              </div>

              {/* Vendedor */}
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Vendedor</label>
                <select
                  value={selectedSellerId}
                  onChange={(e) => setSelectedSellerId(e.target.value)}
                  className="w-full px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800 focus:outline-none focus:ring-2 focus:ring-slate-900/10 focus:border-slate-400"
                >
                  <option value="">Todos os vendedores</option>
                  {sellerOptions.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {hasSecondaryFilters && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs text-slate-500">
                <span>
                  O denominador mensal do rateio das despesas fixas permanece calculado sobre todo o
                  faturamento líquido mensal da empresa, sem distorção pelos filtros de visualização.
                </span>
                <button
                  type="button"
                  onClick={clearSecondaryFilters}
                  className="text-slate-700 hover:text-slate-900 font-medium underline underline-offset-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Limpar filtros de pedido/cliente/vendedor
                </button>
              </div>
            )}
          </section>

          {/* Avisos Contextuais de Rateio Provisório, Fixas Não Absorvidas, Devoluções e Origem do Custo */}
          {(report.summary.hasProvisionalFixedAllocation ||
            report.fixedReconciliation.totals.totalUnabsorbedFixedExpenses > 0.005 ||
            report.summary.ordersWithPostSaleReturnCount > 0 ||
            report.summary.ordersWithMissingCostCount > 0 ||
            report.summary.ordersWithNonHistoricalCostCount > 0) && (
            <div className="space-y-2">
              {report.summary.hasProvisionalFixedAllocation && (
                <div className="flex items-start gap-2.5 px-4 py-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900">
                  <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong className="font-semibold">Rateio provisório no mês em andamento:</strong>{' '}
                    as despesas fixas do mês corrente são apropriadas somente até hoje (
                    <span className="tabular-nums font-medium">{formatDateBr(report.todayIso)}</span>
                    ). A parcela rateada por pedido poderá variar conforme novos faturamentos até o
                    fechamento do mês-calendário.
                  </p>
                </div>
              )}

              {report.fixedReconciliation.totals.totalUnabsorbedFixedExpenses > 0.005 && (
                <div className="flex items-start gap-2.5 px-4 py-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900">
                  <Info size={15} className="text-rose-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong className="font-semibold">Despesas fixas não absorvidas identificadas:</strong>{' '}
                    há{' '}
                    <span className="font-mono tabular-nums font-semibold">
                      {formatCurrency(
                        report.fixedReconciliation.totals.totalUnabsorbedFixedExpenses
                      )}
                    </span>{' '}
                    em despesas fixas apropriadas no período sem faturamento líquido correspondente na
                    unidade/mês. Consulte o quadro de Conciliação Mensal abaixo.
                  </p>
                </div>
              )}

              {report.summary.ordersWithPostSaleReturnCount > 0 && (
                <div className="flex items-start gap-2.5 px-4 py-3 bg-slate-100 border border-slate-200 rounded-xl text-xs text-slate-800">
                  <Info size={15} className="text-slate-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong className="font-semibold">Devoluções posteriores vinculadas:</strong>{' '}
                    <span className="tabular-nums font-semibold">
                      {report.summary.ordersWithPostSaleReturnCount}
                    </span>{' '}
                    {report.summary.ordersWithPostSaleReturnCount === 1
                      ? 'pedido exibido possui devolução ocorrida em mês posterior à venda'
                      : 'pedidos exibidos possuem devoluções ocorridas em mês posterior à venda'}
                    , já abatidas diretamente na rentabilidade do pedido original sem duplicar
                    estornos.
                  </p>
                </div>
              )}

              {report.summary.ordersWithMissingCostCount > 0 && (
                <div className="flex items-start gap-2.5 px-4 py-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900">
                  <AlertTriangle size={15} className="text-amber-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong className="font-semibold">
                      Pedidos com itens sem custo disponível:
                    </strong>{' '}
                    <span className="tabular-nums font-semibold">
                      {report.summary.ordersWithMissingCostCount}
                    </span>{' '}
                    {report.summary.ordersWithMissingCostCount === 1
                      ? 'pedido exibido utiliza'
                      : 'pedidos exibidos utilizam'}{' '}
                    custo <span className="font-mono tabular-nums font-medium">R$ 0,00</span> em{' '}
                    <span className="tabular-nums font-semibold">
                      {report.summary.costOriginItemCounts.ausente}
                    </span>{' '}
                    {report.summary.costOriginItemCounts.ausente === 1 ? 'item' : 'itens'} sem
                    custo histórico nem cadastrado. O lucro desses pedidos é uma estimativa
                    aproximada e não deve ser considerado exato.
                  </p>
                </div>
              )}

              {report.summary.ordersWithNonHistoricalCostCount >
                report.summary.ordersWithMissingCostCount && (
                <div className="flex items-start gap-2.5 px-4 py-3 bg-slate-100 border border-slate-200 rounded-xl text-xs text-slate-800">
                  <Info size={15} className="text-slate-600 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    <strong className="font-semibold">
                      Estimativa com custo atual do cadastro:
                    </strong>{' '}
                    <span className="tabular-nums font-semibold">
                      {report.summary.ordersWithNonHistoricalCostCount -
                        report.summary.ordersWithMissingCostCount}
                    </span>{' '}
                    {report.summary.ordersWithNonHistoricalCostCount -
                      report.summary.ordersWithMissingCostCount ===
                    1
                      ? 'pedido utiliza'
                      : 'pedidos utilizam'}{' '}
                    custo atual cadastrado (empresa:{' '}
                    <span className="tabular-nums font-medium">
                      {report.summary.costOriginItemCounts.custo_atual_empresa}
                    </span>{' '}
                    {report.summary.costOriginItemCounts.custo_atual_empresa === 1
                      ? 'item'
                      : 'itens'}
                    ; geral:{' '}
                    <span className="tabular-nums font-medium">
                      {report.summary.costOriginItemCounts.custo_atual_geral}
                    </span>{' '}
                    {report.summary.costOriginItemCounts.custo_atual_geral === 1
                      ? 'item'
                      : 'itens'}
                    ) por ausência de custo histórico gravado na venda.
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Indicadores Consolidados (Grade Única Plana com Divisores Sutis) */}
          <section
            aria-label="Indicadores consolidados"
            className="bg-white border border-slate-200 rounded-xl overflow-hidden"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
              {/* 1. Faturamento Líquido */}
              <div className="p-4 space-y-1">
                <div className="text-xs text-slate-500">Faturamento Líquido</div>
                <div className="text-lg font-semibold text-slate-900 font-mono tabular-nums">
                  {formatCurrency(report.summary.netRevenue)}
                </div>
                <div className="text-[11px] text-slate-500 tabular-nums">
                  Bruto {formatCurrency(report.summary.grossRevenue)} · Desc.{' '}
                  {formatCurrency(report.summary.commercialDiscounts)} · Devol.{' '}
                  {formatCurrency(report.summary.returnsDeduction)}
                </div>
              </div>

              {/* 2. CMV */}
              <div className="p-4 space-y-1">
                <div className="text-xs text-slate-500">CMV (Custo Mercadorias)</div>
                <div className="text-lg font-semibold text-slate-900 font-mono tabular-nums">
                  {formatCurrency(report.summary.cmv)}
                </div>
                <div className="text-[11px] text-slate-500 tabular-nums">
                  {report.summary.ordersCount}{' '}
                  {report.summary.ordersCount === 1 ? 'pedido faturável' : 'pedidos faturáveis'}
                  {report.summary.cmvLostByReturns > 0
                    ? ` · Perda avaria ${formatCurrency(report.summary.cmvLostByReturns)}`
                    : ''}
                  {report.summary.ordersWithMissingCostCount > 0
                    ? ` · ${report.summary.ordersWithMissingCostCount} s/ custo`
                    : report.summary.ordersWithNonHistoricalCostCount > 0
                    ? ` · ${report.summary.ordersWithNonHistoricalCostCount} custo atual`
                    : ''}
                </div>
              </div>

              {/* 3. Lucro Bruto */}
              <div className="p-4 space-y-1">
                <div className="text-xs text-slate-500">Lucro Bruto</div>
                <div
                  className={`text-lg font-semibold font-mono tabular-nums ${
                    report.summary.grossProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                  }`}
                >
                  {formatCurrency(report.summary.grossProfit)}
                </div>
                <div className="text-[11px] text-slate-500 tabular-nums">
                  Margem Bruta:{' '}
                  <strong className="text-slate-700">
                    {formatPercent(report.summary.grossMarginPercent)}
                  </strong>
                </div>
              </div>

              {/* 4. Despesas Variáveis Totais */}
              <div className="p-4 space-y-1">
                <div className="text-xs text-slate-500">Despesas Variáveis Totais</div>
                <div className="text-lg font-semibold text-slate-900 font-mono tabular-nums">
                  {formatCurrency(report.summary.totalVariableExpenses)}
                </div>
                <div className="text-[11px] text-slate-500 tabular-nums">
                  Taxas {formatCurrency(report.summary.paymentMethodFees)} · Comissões{' '}
                  {formatCurrency(report.summary.salesCommissions)} · Ger.{' '}
                  {formatCurrency(report.summary.manualVariableExpenses)}
                </div>
              </div>

              {/* 5. Parcela Despesas Fixas */}
              <div className="p-4 space-y-1">
                <div className="text-xs text-slate-500">Parcela Despesas Fixas</div>
                <div className="text-lg font-semibold text-slate-900 font-mono tabular-nums">
                  {formatCurrency(report.summary.allocatedFixedExpenses)}
                </div>
                <div className="text-[11px] text-slate-500">
                  {report.summary.hasProvisionalFixedAllocation
                    ? 'Inclui rateio provisório (mês atual)'
                    : 'Rateio fechado por mês-calendário'}
                </div>
              </div>

              {/* 6. Lucro Líquido Estimado */}
              <div className="p-4 space-y-1 bg-slate-50/70">
                <div className="text-xs font-medium text-slate-700">
                  Lucro Líquido Estimado
                </div>
                <div
                  className={`text-lg font-semibold font-mono tabular-nums ${
                    report.summary.estimatedNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                  }`}
                >
                  {formatCurrency(report.summary.estimatedNetProfit)}
                </div>
                <div className="text-[11px] text-slate-600 tabular-nums">
                  Estimativa gerencial · Margem Líquida:{' '}
                  <strong
                    className={
                      report.summary.estimatedNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                    }
                  >
                    {formatPercent(report.summary.estimatedNetMarginPercent)}
                  </strong>
                  {' · '}
                  {report.summary.estimatedNetProfit >= 0 ? 'Positivo' : 'Negativo'}
                </div>
              </div>
            </div>
          </section>

          {/* Resumo por Unidade no Modo Consolidado (Matriz e Filial calculadas independentemente) */}
          {companyFilter === 'todas' && report.byCompany.length > 1 && (
            <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">
                    Consolidado por Unidade Empresarial
                  </h2>
                  <p className="text-xs text-slate-500">
                    Cada unidade aplica estritamente suas próprias despesas variáveis e denominador
                    mensal de despesas fixas.
                  </p>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="text-left font-semibold px-4 py-2.5">Unidade</th>
                      <th className="text-right font-semibold px-3 py-2.5">Pedidos</th>
                      <th className="text-right font-semibold px-3 py-2.5">Fat. Líquido</th>
                      <th className="text-right font-semibold px-3 py-2.5">CMV</th>
                      <th className="text-right font-semibold px-3 py-2.5">Lucro Bruto</th>
                      <th className="text-right font-semibold px-3 py-2.5">Desp. Variáveis</th>
                      <th className="text-right font-semibold px-3 py-2.5">Fixas Rateadas</th>
                      <th className="text-right font-semibold px-3 py-2.5">Não Absorvidas</th>
                      <th className="text-right font-semibold px-4 py-2.5">Lucro Líq. Est.</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {report.byCompany.map((row) => (
                      <tr key={row.companyId} className="hover:bg-slate-50/70">
                        <td className="px-4 py-2.5 font-medium text-slate-900">
                          {companyDisplayNameById.get(row.companyId) || row.companyName}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                          {row.ordersCount}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-900">
                          {formatCurrency(row.netRevenue)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                          {formatCurrency(row.cmv)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-900">
                          <div>{formatCurrency(row.grossProfit)}</div>
                          <div className="text-[11px] text-slate-500">
                            {formatPercent(row.grossMarginPercent)}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                          {formatCurrency(row.totalVariableExpenses)}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                          {formatCurrency(row.allocatedFixedExpenses)}
                        </td>
                        <td
                          className={`px-3 py-2.5 text-right font-mono tabular-nums ${
                            row.unabsorbedFixedExpenses > 0.005
                              ? 'text-rose-700 font-semibold'
                              : 'text-slate-500'
                          }`}
                        >
                          {formatCurrency(row.unabsorbedFixedExpenses)}
                        </td>
                        <td
                          className={`px-4 py-2.5 text-right font-mono tabular-nums font-semibold ${
                            row.estimatedNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          <div>{formatCurrency(row.estimatedNetProfit)}</div>
                          <div className="text-[11px] font-normal">
                            {formatPercent(row.estimatedNetMarginPercent)}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Tabela Individual de Rentabilidade por Pedido */}
          <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Rentabilidade Individual por Pedido
                </h2>
                <p className="text-xs text-slate-500">
                  Clique em qualquer pedido para expandir a memória completa de cálculo (receita,
                  CMV, taxas, comissões, despesas variáveis, rateio fixo e devoluções).
                </p>
              </div>
              <div className="text-xs text-slate-500 tabular-nums">
                {sortedOrders.length}{' '}
                {sortedOrders.length === 1 ? 'pedido listado' : 'pedidos listados'}
                {report.summary.ordersWithReturnsCount > 0
                  ? ` · ${report.summary.ordersWithReturnsCount} com devolução`
                  : ''}
              </div>
            </div>

            {sortedOrders.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <p className="text-sm font-medium text-slate-700">
                  Nenhum pedido faturável encontrado para os filtros selecionados.
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Ajuste o intervalo de datas, a unidade empresarial ou limpe os filtros de número
                  do pedido, cliente e vendedor.
                </p>
                {hasSecondaryFilters && (
                  <button
                    type="button"
                    onClick={clearSecondaryFilters}
                    className="mt-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
                  >
                    Limpar filtros de busca
                  </button>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="text-left font-semibold px-3 py-2.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleSort('orderDate')}
                          className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                        >
                          <span>Pedido / Data</span>
                          <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th className="text-left font-semibold px-3 py-2.5 whitespace-nowrap">
                        Cliente / Vendedor
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        Fat. Bruto
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        Desc. / Devol.
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleSort('netRevenue')}
                          className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                        >
                          <span>Fat. Líquido</span>
                          <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        CMV
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleSort('grossProfit')}
                          className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                        >
                          <span>Lucro Bruto</span>
                          <ArrowUpDown size={12} />
                        </button>
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        Taxas Pgto
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        Comissões
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        Desp. Var.
                      </th>
                      <th className="text-right font-semibold px-3 py-2.5 whitespace-nowrap">
                        Parcela Fixa
                      </th>
                      <th className="text-right font-semibold px-4 py-2.5 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => handleSort('estimatedNetProfit')}
                          className="inline-flex items-center gap-1 hover:text-slate-900 cursor-pointer"
                        >
                          <span>Lucro Líq. Est.</span>
                          <ArrowUpDown size={12} />
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {sortedOrders.map((item) => {
                      const isExpanded = Boolean(expandedOrderIds[item.orderId]);
                      return (
                        <React.Fragment key={item.orderId}>
                          <tr
                            onClick={() => toggleOrderExpansion(item.orderId)}
                            className={`transition-colors cursor-pointer ${
                              isExpanded ? 'bg-slate-50' : 'hover:bg-slate-50/70'
                            }`}
                          >
                            <td className="px-3 py-2.5 align-top">
                              <div className="flex items-start gap-1.5">
                                <span className="text-slate-400 mt-0.5 shrink-0">
                                  {isExpanded ? (
                                    <ChevronDown size={14} />
                                  ) : (
                                    <ChevronRight size={14} />
                                  )}
                                </span>
                                <div className="min-w-0">
                                  <div className="font-semibold text-slate-900 font-mono tabular-nums">
                                    #{item.orderNumber}
                                  </div>
                                  <div className="text-[11px] text-slate-500 tabular-nums">
                                    {formatDateBr(item.orderDate)}
                                    {companyFilter === 'todas' && (
                                      <>
                                        {' · '}
                                        <span className="text-slate-600">{item.companyName}</span>
                                      </>
                                    )}
                                  </div>
                                  {(item.hasReturnAfterSaleMonth ||
                                    item.hasReturns ||
                                    item.isProvisionalFixedAllocation) && (
                                    <div className="text-[11px] mt-0.5 space-x-1.5">
                                      {item.hasReturnAfterSaleMonth ? (
                                        <span className="text-amber-700 font-medium">
                                          Devolução posterior
                                        </span>
                                      ) : item.hasReturns ? (
                                        <span className="text-slate-600">Com devolução</span>
                                      ) : null}
                                      {item.isProvisionalFixedAllocation && (
                                        <span className="text-amber-700">
                                          {item.hasReturns ? '· ' : ''}Rateio provisório
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-2.5 align-top max-w-[200px]">
                              <div className="font-medium text-slate-800 truncate" title={item.customerName}>
                                {item.customerName}
                              </div>
                              <div className="text-[11px] text-slate-500 truncate" title={item.sellerName}>
                                Vend.: {item.sellerName}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 align-top whitespace-nowrap">
                              {formatCurrency(item.grossRevenue)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums align-top whitespace-nowrap">
                              <div className="text-slate-600">
                                {item.commercialDiscounts > 0
                                  ? `-${formatCurrency(item.commercialDiscounts)}`
                                  : 'R$ 0,00'}
                              </div>
                              {item.returnsDeduction > 0 && (
                                <div className="text-[11px] text-rose-700">
                                  Dev. -{formatCurrency(item.returnsDeduction)}
                                </div>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 align-top whitespace-nowrap">
                              {formatCurrency(item.netRevenue)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 align-top whitespace-nowrap">
                              <div>{formatCurrency(item.cmv)}</div>
                              {item.hasMissingCost ? (
                                <div
                                  className="text-[10px] font-sans font-medium text-amber-700"
                                  title={formatCostOriginMemoryDetail(item)}
                                >
                                  {getCostOriginShortLabel(item)}
                                </div>
                              ) : item.hasNonHistoricalCost ? (
                                <div
                                  className="text-[10px] font-sans text-slate-500"
                                  title={formatCostOriginMemoryDetail(item)}
                                >
                                  {getCostOriginShortLabel(item)}
                                </div>
                              ) : null}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums align-top whitespace-nowrap">
                              <div
                                className={`font-medium ${
                                  item.grossProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                                }`}
                              >
                                {formatCurrency(item.grossProfit)}
                              </div>
                              <div className="text-[11px] text-slate-500">
                                {formatPercent(item.grossMarginPercent)}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 align-top whitespace-nowrap">
                              {formatCurrency(item.paymentMethodFees)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 align-top whitespace-nowrap">
                              {formatCurrency(item.salesCommissions)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 align-top whitespace-nowrap">
                              {formatCurrency(item.manualVariableExpenses)}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700 align-top whitespace-nowrap">
                              <div>{formatCurrency(item.allocatedFixedExpense)}</div>
                              <div className="text-[11px] text-slate-500">
                                {formatPercent(item.fixedAllocationSharePercent, 2)}
                              </div>
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums align-top whitespace-nowrap">
                              <div
                                className={`font-semibold ${
                                  item.estimatedNetProfit >= 0
                                    ? 'text-emerald-700'
                                    : 'text-rose-700'
                                }`}
                              >
                                {formatCurrency(item.estimatedNetProfit)}
                              </div>
                              <div
                                className={`text-[11px] ${
                                  item.estimatedNetProfit >= 0
                                    ? 'text-emerald-700/80'
                                    : 'text-rose-700/80'
                                }`}
                              >
                                {formatPercent(item.estimatedNetMarginPercent)}
                              </div>
                              {item.hasMissingCost && (
                                <div
                                  className="text-[10px] font-sans text-amber-700"
                                  title="Pedido possui itens sem custo cadastrado (R$ 0,00); lucro aproximado"
                                >
                                  Est. s/ custo
                                </div>
                              )}
                            </td>
                          </tr>

                          {/* Memória de Cálculo Expansível */}
                          {isExpanded && (
                            <tr className="bg-slate-50/90">
                              <td colSpan={12} className="px-4 py-4 border-t border-slate-200">
                                <OrderCalculationMemoryPanel item={item} />
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Conciliação Mensal de Despesas Fixas */}
          <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowReconciliation((prev) => !prev)}
              className="w-full px-4 py-3 flex items-center justify-between gap-2 text-left hover:bg-slate-50/70 transition-colors cursor-pointer"
            >
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  Conciliação Mensal de Despesas Fixas
                </h2>
                <p className="text-xs text-slate-500">
                  Prova real da apropriação por mês-calendário e empresa: Apropriadas = Alocadas aos
                  pedidos exibidos + Alocadas a outros pedidos do mês + Não absorvidas.
                </p>
              </div>
              <span className="text-slate-500 shrink-0">
                {showReconciliation ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </span>
            </button>

            {showReconciliation && (
              <div className="border-t border-slate-200 overflow-x-auto">
                {report.fixedReconciliation.byCompanyMonth.length === 0 ? (
                  <div className="p-6 text-center text-xs text-slate-500">
                    Nenhuma competência mensal abrangida no período selecionado.
                  </div>
                ) : (
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                      <tr>
                        <th className="text-left font-semibold px-4 py-2.5">Unidade</th>
                        <th className="text-left font-semibold px-3 py-2.5">Competência</th>
                        <th className="text-left font-semibold px-3 py-2.5">Apropriação</th>
                        <th className="text-right font-semibold px-3 py-2.5">Pedidos Mês</th>
                        <th className="text-right font-semibold px-3 py-2.5">
                          Fat. Líq. Mensal
                        </th>
                        <th className="text-right font-semibold px-3 py-2.5">
                          Fixas Apropriadas
                        </th>
                        <th className="text-right font-semibold px-3 py-2.5">Carga Fixa %</th>
                        <th className="text-right font-semibold px-3 py-2.5">
                          Alocada Exibidos
                        </th>
                        <th className="text-right font-semibold px-3 py-2.5">
                          Outros Pedidos Mês
                        </th>
                        <th className="text-right font-semibold px-4 py-2.5">Não Absorvida</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {report.fixedReconciliation.byCompanyMonth.map((rec) => (
                        <tr
                          key={`${rec.companyId}-${rec.monthKey}`}
                          className="hover:bg-slate-50/70"
                        >
                          <td className="px-4 py-2.5 font-medium text-slate-900">
                            {companyDisplayNameById.get(rec.companyId) || rec.companyName}
                          </td>
                          <td className="px-3 py-2.5 text-slate-800 font-medium tabular-nums">
                            {formatMonthBr(rec.monthKey)}
                          </td>
                          <td className="px-3 py-2.5 text-slate-600 tabular-nums">
                            <span>
                              {rec.daysConsidered}/{rec.daysInMonth} dias
                            </span>
                            {' · '}
                            {rec.isProvisional ? (
                              <span className="text-amber-700 font-medium">
                                Provisório até {formatDateBr(rec.accrualEndDate)}
                              </span>
                            ) : (
                              <span className="text-emerald-700">Mês fechado</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-700">
                            {rec.monthlyBillableOrdersCount}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-900">
                            {formatCurrency(rec.monthlyNetRevenue)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums font-medium text-slate-900">
                            {formatCurrency(rec.monthlyAccruedFixedExpenses)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-600">
                            {formatPercent(rec.fixedLoadPercentOfMonthlyNetRevenue)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-800">
                            {formatCurrency(rec.allocatedToDisplayedOrders)}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono tabular-nums text-slate-600">
                            {formatCurrency(rec.allocatedToOtherOrdersInMonth)}
                          </td>
                          <td
                            className={`px-4 py-2.5 text-right font-mono tabular-nums ${
                              rec.unabsorbedFixedExpenses > 0.005
                                ? 'text-rose-700 font-semibold'
                                : 'text-slate-500'
                            }`}
                          >
                            {formatCurrency(rec.unabsorbedFixedExpenses)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="bg-slate-50 border-t border-slate-200 font-semibold text-slate-900">
                      <tr>
                        <td colSpan={5} className="px-4 py-2.5 text-left">
                          Totais Conciliados do Período
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                          {formatCurrency(
                            report.fixedReconciliation.totals.totalAccruedFixedExpenses
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right text-slate-400">—</td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                          {formatCurrency(
                            report.fixedReconciliation.totals.totalAllocatedToDisplayedOrders
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                          {formatCurrency(
                            report.fixedReconciliation.totals.totalAllocatedToOtherOrdersInMonth
                          )}
                        </td>
                        <td
                          className={`px-4 py-2.5 text-right font-mono tabular-nums ${
                            report.fixedReconciliation.totals.totalUnabsorbedFixedExpenses > 0.005
                              ? 'text-rose-700'
                              : 'text-slate-700'
                          }`}
                        >
                          {formatCurrency(
                            report.fixedReconciliation.totals.totalUnabsorbedFixedExpenses
                          )}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ===================================================================== */}
      {/* ABA 2 — DESPESAS VARIÁVEIS GERENCIAIS                                 */}
      {/* ===================================================================== */}
      {activeTab === 'despesas_variaveis' && (
        <div className="space-y-4">
          {/* Orientação Gerencial (Sem Duplicidade) */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3 bg-white border border-slate-200 rounded-xl">
            <div className="flex items-start gap-2.5 text-xs text-slate-600">
              <Info size={15} className="text-slate-500 shrink-0 mt-0.5" />
              <p className="leading-relaxed">
                Cadastro exclusivamente gerencial deste relatório (sem impacto em Contas a Pagar,
                Caixa ou Estoque). Cadastre aqui{' '}
                <strong className="text-slate-800">impostos estimados</strong>,{' '}
                <strong className="text-slate-800">comissões adicionais</strong> e{' '}
                <strong className="text-slate-800">taxas financeiras adicionais</strong> — as taxas
                dos meios de pagamento e comissões nativas dos vendedores já são apuradas
                automaticamente.
              </p>
            </div>
            <button
              type="button"
              onClick={openCreateModal}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus size={14} />
              <span>Nova Despesa Variável</span>
            </button>
          </div>

          {/* Filtros da Aba 2 */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Empresa</label>
              <select
                value={varCompanyFilter}
                onChange={(e) => setVarCompanyFilter(e.target.value)}
                className="w-full px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
              >
                <option value="todas">Todas as empresas</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.tradeName || c.name} ({c.type === 'matriz' ? 'Matriz' : 'Filial'})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Buscar</label>
              <div className="relative">
                <Search
                  size={14}
                  className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                />
                <input
                  type="text"
                  value={varSearchTerm}
                  onChange={(e) => setVarSearchTerm(e.target.value)}
                  placeholder="Descrição, produto ou categoria..."
                  className="w-full pl-8 pr-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Categoria</label>
              <select
                value={varCategoryFilter}
                onChange={(e) => setVarCategoryFilter(e.target.value)}
                className="w-full px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
              >
                <option value="todas">Todas as categorias</option>
                {VARIABLE_EXPENSE_CATEGORIES.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Escopo</label>
              <select
                value={varScopeFilter}
                onChange={(e) => setVarScopeFilter(e.target.value as 'todos' | VariableExpenseScope)}
                className="w-full px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
              >
                <option value="todos">Todos os escopos</option>
                <option value="geral">Geral da unidade</option>
                <option value="produto">Específica por produto</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1">Status</label>
              <select
                value={varStatusFilter}
                onChange={(e) =>
                  setVarStatusFilter(e.target.value as 'todos' | 'ativo' | 'inativo')
                }
                className="w-full px-2.5 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-800"
              >
                <option value="todos">Todos</option>
                <option value="ativo">Somente ativas</option>
                <option value="inativo">Somente inativas</option>
              </select>
            </div>
          </div>

          {/* Tabela de Despesas Variáveis */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            {filteredVariableExpenses.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <p className="text-sm font-medium text-slate-700">
                  Nenhuma despesa variável gerencial encontrada.
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Cadastre impostos estimados, frete por venda, embalagens, comissões adicionais ou
                  taxas específicas por empresa ou produto.
                </p>
                <button
                  type="button"
                  onClick={openCreateModal}
                  className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                >
                  <Plus size={14} />
                  <span>Cadastrar Primeira Despesa Variável</span>
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="text-left font-semibold px-4 py-2.5">Descrição / Categoria</th>
                      <th className="text-left font-semibold px-3 py-2.5">Unidade</th>
                      <th className="text-left font-semibold px-3 py-2.5">Escopo / Regra</th>
                      <th className="text-right font-semibold px-3 py-2.5">Taxa / Valor Vigente</th>
                      <th className="text-left font-semibold px-3 py-2.5">Vigência</th>
                      <th className="text-left font-semibold px-3 py-2.5">Status</th>
                      <th className="text-right font-semibold px-4 py-2.5">Ações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredVariableExpenses.map((exp) => (
                      <tr key={exp.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 align-top">
                          <div className="font-semibold text-slate-900">{exp.description}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            <span>{getCategoryShortClassification(exp.category)}</span>
                            {' · '}
                            <span>{getVariableExpenseCategoryLabel(exp.category)}</span>
                          </div>
                          {exp.notes && (
                            <div className="text-[11px] text-slate-500 mt-0.5 line-clamp-1">
                              {exp.notes}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3 align-top text-slate-700 font-medium whitespace-nowrap">
                          {companyDisplayNameById.get(exp.companyId) || exp.companyId}
                        </td>
                        <td className="px-3 py-3 align-top">
                          {exp.scope === 'geral' ? (
                            <div className="text-slate-700">Geral da unidade</div>
                          ) : (
                            <div>
                              <div className="text-slate-800 font-medium">
                                Produto:{' '}
                                {exp.productCode ? `[${exp.productCode}] ` : ''}
                                {exp.productDescription || exp.productId}
                              </div>
                              <div className="text-[11px] text-slate-500">
                                {exp.applicationRule === 'substituir_geral_categoria'
                                  ? 'Substitui regra geral da mesma categoria'
                                  : 'Adicional à regra geral'}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3 align-top text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                          {formatRuleRateDisplay(exp.rate, exp.calculationType, exp.base)}
                        </td>
                        <td className="px-3 py-3 align-top text-slate-600 tabular-nums whitespace-nowrap">
                          <div>
                            Início {formatDateBr(exp.startDate)}
                            {exp.endDate ? ` · Fim ${formatDateBr(exp.endDate)}` : ' · Contínua'}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {exp.valueHistory.length}{' '}
                            {exp.valueHistory.length === 1
                              ? 'faixa de vigência'
                              : 'faixas no histórico'}
                          </div>
                        </td>
                        <td className="px-3 py-3 align-top whitespace-nowrap">
                          {exp.status === 'ativo' ? (
                            <span className="text-emerald-700 font-medium">Ativo</span>
                          ) : (
                            <div>
                              <span className="text-slate-600 font-medium">Inativo</span>
                              {exp.inactiveFrom && (
                                <div className="text-[11px] text-slate-500 tabular-nums">
                                  Desde {formatDateBr(exp.inactiveFrom)}
                                </div>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditModal(exp)}
                              title="Editar, corrigir lançamento original ou registrar reajuste"
                              className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                            >
                              <Edit2 size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setHistoryExpense(exp)}
                              title="Ver histórico de vigências"
                              className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md transition-colors cursor-pointer"
                            >
                              <History size={14} />
                            </button>
                            {exp.status === 'ativo' ? (
                              <button
                                type="button"
                                onClick={() => {
                                  setInactivateTarget(exp);
                                  setInactivateDate(todayIso);
                                }}
                                title="Inativar preservando histórico"
                                className="p-1.5 text-amber-700 hover:text-amber-900 hover:bg-amber-50 rounded-md transition-colors cursor-pointer"
                              >
                                <Power size={14} />
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleReactivate(exp)}
                                title="Reativar despesa variável"
                                className="p-1.5 text-emerald-700 hover:text-emerald-900 hover:bg-emerald-50 rounded-md transition-colors cursor-pointer"
                              >
                                <RotateCcw size={14} />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(exp)}
                              title="Excluir despesa variável"
                              className="p-1.5 text-rose-600 hover:text-rose-800 hover:bg-rose-50 rounded-md transition-colors cursor-pointer"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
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
      {/* MODAL: CADASTRAR / EDITAR DESPESA VARIÁVEL                            */}
      {/* ===================================================================== */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  {editingExpense
                    ? 'Editar Despesa Variável Gerencial'
                    : 'Nova Despesa Variável Gerencial'}
                </h2>
                <p className="text-xs text-slate-500">
                  Vínculo obrigatório por unidade empresarial — sem compartilhamento involuntário
                  entre Matriz e Filial.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsFormOpen(false)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveVariableExpense} className="p-5 space-y-4 overflow-y-auto">
              {/* Empresa Obrigatória */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Empresa Responsável <span className="text-rose-600">*</span>
                  </label>
                  <select
                    required
                    disabled={Boolean(editingExpense)}
                    value={formState.companyId}
                    onChange={(e) =>
                      setFormState((prev) => ({ ...prev, companyId: e.target.value }))
                    }
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 disabled:bg-slate-100 disabled:text-slate-600"
                  >
                    <option value="">Selecione Matriz ou Filial...</option>
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.tradeName || c.name} ({c.type === 'matriz' ? 'Matriz' : 'Filial'})
                      </option>
                    ))}
                  </select>
                  {editingExpense && (
                    <p className="text-[11px] text-slate-500 mt-1">
                      A unidade empresarial não pode ser alterada após o cadastro (isolamento
                      Matriz/Filial).
                    </p>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Categoria <span className="text-rose-600">*</span>
                  </label>
                  <select
                    required
                    value={formState.category}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        category: e.target.value as VariableExpenseCategory,
                      }))
                    }
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900"
                  >
                    {VARIABLE_EXPENSE_CATEGORIES.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {getCategoryGuidanceHint(formState.category) && (
                <div className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-[11px] text-slate-600">
                  {getCategoryGuidanceHint(formState.category)}
                </div>
              )}

              {/* Descrição */}
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Descrição da Despesa <span className="text-rose-600">*</span>
                </label>
                <input
                  type="text"
                  required
                  maxLength={200}
                  value={formState.description}
                  onChange={(e) =>
                    setFormState((prev) => ({ ...prev, description: e.target.value }))
                  }
                  placeholder="Ex.: Simples Nacional Estimado, Frete Terceirizado, Embalagem Especial..."
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900"
                />
              </div>

              {/* Escopo */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Escopo de Aplicação <span className="text-rose-600">*</span>
                  </label>
                  <select
                    value={formState.scope}
                    onChange={(e) => {
                      const nextScope = e.target.value as VariableExpenseScope;
                      setFormState((prev) => ({
                        ...prev,
                        scope: nextScope,
                        calculationType:
                          nextScope === 'produto' && prev.calculationType === 'valor_fixo_pedido'
                            ? 'valor_fixo_unidade'
                            : prev.calculationType,
                      }));
                    }}
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900"
                  >
                    <option value="geral">Geral da unidade (todas as vendas da empresa)</option>
                    <option value="produto">Específica por produto</option>
                  </select>
                </div>

                {formState.scope === 'produto' && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Regra com Despesa Geral
                    </label>
                    <select
                      value={formState.applicationRule}
                      onChange={(e) =>
                        setFormState((prev) => ({
                          ...prev,
                          applicationRule: e.target.value as VariableExpenseApplicationRule,
                        }))
                      }
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900"
                    >
                      <option value="adicional">Adicional à regra geral</option>
                      <option value="substituir_geral_categoria">
                        Substituir regra geral da mesma categoria
                      </option>
                    </select>
                  </div>
                )}
              </div>

              {/* Seleção de Produto (quando escopo == produto) */}
              {formState.scope === 'produto' && (
                <div className="space-y-2 p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <label className="block text-xs font-medium text-slate-700">
                    Produto Vinculado <span className="text-rose-600">*</span>
                  </label>
                  <input
                    type="text"
                    value={formState.productSearch}
                    onChange={(e) =>
                      setFormState((prev) => ({ ...prev, productSearch: e.target.value }))
                    }
                    placeholder="Filtrar produto por código ou descrição..."
                    className="w-full px-3 py-1.5 text-xs bg-white border border-slate-200 rounded-lg text-slate-900"
                  />
                  <select
                    required
                    value={formState.productId}
                    onChange={(e) =>
                      setFormState((prev) => ({ ...prev, productId: e.target.value }))
                    }
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900"
                  >
                    <option value="">Selecione um produto...</option>
                    {filteredProductsForForm.map((p) => (
                      <option key={p.id} value={p.id}>
                        [{p.code}] {p.description}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Seletor Explícito de Vigências quando a Despesa possui 2 ou mais faixas no histórico */}
              {editingExpense &&
                editingEditContext.hasMultipleRevisions &&
                editingEditContext.originalEntry &&
                editingEditContext.currentEntry && (
                  <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl space-y-3">
                    <div className="space-y-1">
                      <div className="text-xs font-semibold text-amber-950">
                        Histórico com {editingEditContext.sortedHistory.length} vigências — escolha
                        o que deseja alterar
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                        <div className="px-2.5 py-1.5 bg-white border border-amber-200 rounded-lg">
                          <div className="text-slate-500">Lançamento original</div>
                          <div className="font-mono font-semibold text-slate-900 tabular-nums">
                            {formatRuleRateDisplay(
                              editingEditContext.originalEntry.rate,
                              editingEditContext.originalEntry.calculationType,
                              editingEditContext.originalEntry.base
                            )}
                          </div>
                          <div className="text-slate-500 tabular-nums">
                            Início em {formatDateBr(editingEditContext.originalEntry.effectiveFrom)}
                          </div>
                        </div>
                        <div className="px-2.5 py-1.5 bg-white border border-amber-200 rounded-lg">
                          <div className="text-slate-500">Valor atualmente vigente</div>
                          <div className="font-mono font-semibold text-slate-900 tabular-nums">
                            {formatRuleRateDisplay(
                              editingEditContext.currentEntry.rate,
                              editingEditContext.currentEntry.calculationType,
                              editingEditContext.currentEntry.base
                            )}
                          </div>
                          <div className="text-slate-500 tabular-nums">
                            Vigente desde{' '}
                            {formatDateBr(editingEditContext.currentEntry.effectiveFrom)}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <label className="flex items-start gap-2 p-2.5 bg-white border border-amber-200 rounded-lg cursor-pointer">
                        <input
                          type="radio"
                          name="multiRevisionMode"
                          checked={formState.valueChangeMode === 'keep_values'}
                          onChange={() => handleSelectMultiRevisionMode('keep_values')}
                          className="mt-0.5"
                        />
                        <div className="text-xs">
                          <div className="font-semibold text-slate-900">
                            Manter os dados sem alteração
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Edita apenas dados cadastrais, preservando todos os valores.
                          </div>
                        </div>
                      </label>

                      <label className="flex items-start gap-2 p-2.5 bg-white border border-amber-200 rounded-lg cursor-pointer">
                        <input
                          type="radio"
                          name="multiRevisionMode"
                          checked={formState.valueChangeMode === 'correct_original'}
                          onChange={() => handleSelectMultiRevisionMode('correct_original')}
                          className="mt-0.5"
                        />
                        <div className="text-xs">
                          <div className="font-semibold text-slate-900">
                            Corrigir o lançamento original
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Altera apenas a vigência inicial (
                            {formatDateBr(editingEditContext.originalEntry.effectiveFrom)}) e
                            preserva os reajustes posteriores.
                          </div>
                        </div>
                      </label>

                      <label className="flex items-start gap-2 p-2.5 bg-white border border-amber-200 rounded-lg cursor-pointer">
                        <input
                          type="radio"
                          name="multiRevisionMode"
                          checked={formState.valueChangeMode === 'register_adjustment'}
                          onChange={() => handleSelectMultiRevisionMode('register_adjustment')}
                          className="mt-0.5"
                        />
                        <div className="text-xs">
                          <div className="font-semibold text-slate-900">
                            Registrar um novo reajuste
                          </div>
                          <div className="text-[11px] text-slate-500">
                            Cria nova vigência preservando o original e reajustes anteriores.
                          </div>
                        </div>
                      </label>
                    </div>
                  </div>
                )}

              {/* Forma de Cálculo, Base e Taxa/Valor */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Forma de Cálculo <span className="text-rose-600">*</span>
                  </label>
                  <select
                    disabled={
                      Boolean(editingExpense) &&
                      editingEditContext.hasMultipleRevisions &&
                      formState.valueChangeMode === 'keep_values'
                    }
                    value={formState.calculationType}
                    onChange={(e) =>
                      setFormState((prev) => ({
                        ...prev,
                        calculationType: e.target.value as VariableExpenseCalculationType,
                      }))
                    }
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 disabled:bg-slate-100 disabled:text-slate-500"
                  >
                    <option value="percentual">Percentual (%)</option>
                    <option value="valor_fixo_unidade">Valor fixo por unidade (R$)</option>
                    {formState.scope === 'geral' && (
                      <option value="valor_fixo_pedido">Valor fixo por pedido (R$)</option>
                    )}
                  </select>
                </div>

                {formState.calculationType === 'percentual' && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Base de Cálculo <span className="text-rose-600">*</span>
                    </label>
                    <select
                      disabled={
                        Boolean(editingExpense) &&
                        editingEditContext.hasMultipleRevisions &&
                        formState.valueChangeMode === 'keep_values'
                      }
                      value={formState.base}
                      onChange={(e) =>
                        setFormState((prev) => ({
                          ...prev,
                          base: e.target.value as VariableExpenseBase,
                        }))
                      }
                      className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 disabled:bg-slate-100 disabled:text-slate-500"
                    >
                      <option value="faturamento_liquido">Faturamento Líquido</option>
                      <option value="faturamento_bruto">Faturamento Bruto</option>
                      <option value="lucro_bruto">Lucro Bruto</option>
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {editingExpense &&
                    editingEditContext.hasMultipleRevisions &&
                    formState.valueChangeMode === 'correct_original'
                      ? formState.calculationType === 'percentual'
                        ? 'Alíquota do lançamento original (%)'
                        : 'Valor do lançamento original (R$)'
                      : formState.calculationType === 'percentual'
                      ? 'Alíquota (%)'
                      : 'Valor (R$)'}{' '}
                    <span className="text-rose-600">*</span>
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    disabled={
                      Boolean(editingExpense) &&
                      editingEditContext.hasMultipleRevisions &&
                      formState.valueChangeMode === 'keep_values'
                    }
                    value={formState.rate}
                    onChange={(e) => setFormState((prev) => ({ ...prev, rate: e.target.value }))}
                    placeholder={formState.calculationType === 'percentual' ? 'Ex.: 6.50' : 'Ex.: 15.00'}
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 font-mono tabular-nums disabled:bg-slate-100 disabled:text-slate-500"
                  />
                </div>
              </div>

              {/* Detalhes contextuais para multi-vigência (correção original ou novo reajuste) */}
              {editingExpense &&
                editingEditContext.hasMultipleRevisions &&
                editingEditContext.originalEntry &&
                editingEditContext.currentEntry &&
                formState.valueChangeMode === 'correct_original' && (
                  <div className="px-3.5 py-2.5 bg-amber-50 border border-amber-200 rounded-xl text-[11px] text-amber-900 leading-relaxed">
                    Editando exclusivamente o <strong>lançamento original</strong> (início em{' '}
                    <span className="tabular-nums font-medium">
                      {formatDateBr(editingEditContext.originalEntry.effectiveFrom)}
                    </span>
                    ). Os reajustes posteriores, incluindo o valor vigente atual de{' '}
                    <span className="font-mono font-semibold tabular-nums">
                      {formatRuleRateDisplay(
                        editingEditContext.currentEntry.rate,
                        editingEditContext.currentEntry.calculationType,
                        editingEditContext.currentEntry.base
                      )}
                    </span>
                    , permanecerão preservados integralmente.
                  </div>
                )}

              {editingExpense &&
                editingEditContext.hasMultipleRevisions &&
                formState.valueChangeMode === 'register_adjustment' && (
                  <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-amber-950 mb-1">
                        Vigência do reajuste a partir de
                      </label>
                      <input
                        type="date"
                        required
                        value={formState.valueChangeEffectiveFrom}
                        onChange={(e) =>
                          setFormState((prev) => ({
                            ...prev,
                            valueChangeEffectiveFrom: e.target.value,
                          }))
                        }
                        className="w-full px-3 py-1.5 text-xs bg-white border border-amber-300 rounded-lg text-slate-900 tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-amber-950 mb-1">
                        Observação do reajuste (opcional)
                      </label>
                      <input
                        type="text"
                        value={formState.valueChangeNote}
                        onChange={(e) =>
                          setFormState((prev) => ({ ...prev, valueChangeNote: e.target.value }))
                        }
                        placeholder="Ex.: Mudança de faixa do Simples"
                        className="w-full px-3 py-1.5 text-xs bg-white border border-amber-300 rounded-lg text-slate-900"
                      />
                    </div>
                  </div>
                )}

              {/* Modo explícito ao alterar taxa/valor na edição (fluxo simples para 1 vigência) */}
              {editingExpense && !editingEditContext.hasMultipleRevisions && isEditingValueOrRuleChanged && (
                <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl space-y-3">
                  <div className="text-xs font-semibold text-amber-900">
                    Como deseja aplicar esta alteração de taxa/valor?
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <label className="flex items-start gap-2 p-2.5 bg-white border border-amber-200 rounded-lg cursor-pointer">
                      <input
                        type="radio"
                        name="valueChangeMode"
                        checked={formState.valueChangeMode === 'correct_original'}
                        onChange={() =>
                          setFormState((prev) => ({
                            ...prev,
                            valueChangeMode: 'correct_original',
                          }))
                        }
                        className="mt-0.5"
                      />
                      <div className="text-xs">
                        <div className="font-semibold text-slate-900">
                          Corrigir lançamento original
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Ajusta o valor inicial cadastrado sem gerar nova faixa de reajuste.
                        </div>
                      </div>
                    </label>

                    <label className="flex items-start gap-2 p-2.5 bg-white border border-amber-200 rounded-lg cursor-pointer">
                      <input
                        type="radio"
                        name="valueChangeMode"
                        checked={formState.valueChangeMode === 'register_adjustment'}
                        onChange={() =>
                          setFormState((prev) => ({
                            ...prev,
                            valueChangeMode: 'register_adjustment',
                          }))
                        }
                        className="mt-0.5"
                      />
                      <div className="text-xs">
                        <div className="font-semibold text-slate-900">
                          Registrar reajuste (nova vigência)
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Preserva períodos anteriores intactos e aplica o novo valor a partir da
                          data informada.
                        </div>
                      </div>
                    </label>
                  </div>

                  {formState.valueChangeMode === 'register_adjustment' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                      <div>
                        <label className="block text-xs font-medium text-amber-950 mb-1">
                          Vigência do reajuste a partir de
                        </label>
                        <input
                          type="date"
                          required
                          value={formState.valueChangeEffectiveFrom}
                          onChange={(e) =>
                            setFormState((prev) => ({
                              ...prev,
                              valueChangeEffectiveFrom: e.target.value,
                            }))
                          }
                          className="w-full px-3 py-1.5 text-xs bg-white border border-amber-300 rounded-lg text-slate-900 tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-amber-950 mb-1">
                          Observação do reajuste (opcional)
                        </label>
                        <input
                          type="text"
                          value={formState.valueChangeNote}
                          onChange={(e) =>
                            setFormState((prev) => ({ ...prev, valueChangeNote: e.target.value }))
                          }
                          placeholder="Ex.: Mudança de faixa do Simples"
                          className="w-full px-3 py-1.5 text-xs bg-white border border-amber-300 rounded-lg text-slate-900"
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Vigência */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Início de Vigência <span className="text-rose-600">*</span>
                  </label>
                  <input
                    type="date"
                    required
                    value={formState.startDate}
                    onChange={(e) =>
                      setFormState((prev) => ({ ...prev, startDate: e.target.value }))
                    }
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Término de Vigência (opcional)
                  </label>
                  <input
                    type="date"
                    value={formState.endDate}
                    onChange={(e) =>
                      setFormState((prev) => ({ ...prev, endDate: e.target.value }))
                    }
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 tabular-nums"
                  />
                </div>
              </div>

              {/* Observações */}
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Observações (opcional)
                </label>
                <textarea
                  rows={2}
                  value={formState.notes}
                  onChange={(e) => setFormState((prev) => ({ ...prev, notes: e.target.value }))}
                  placeholder="Anotações internas sobre a origem ou critério desta despesa..."
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 resize-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setIsFormOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                >
                  {editingExpense ? 'Salvar Alterações' : 'Cadastrar Despesa Variável'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: HISTÓRICO DE VIGÊNCIAS                                         */}
      {/* ===================================================================== */}
      {historyExpense && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl shadow-xl w-full max-w-xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900">Histórico de Vigências</h2>
                <p className="text-xs text-slate-500">
                  {historyExpense.description} ·{' '}
                  {companyDisplayNameById.get(historyExpense.companyId) || historyExpense.companyId}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryExpense(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="p-5 overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="text-left font-semibold px-3 py-2">Vigência</th>
                    <th className="text-right font-semibold px-3 py-2">Taxa / Valor</th>
                    <th className="text-left font-semibold px-3 py-2">Observação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {[...historyExpense.valueHistory]
                    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))
                    .map((h) => (
                      <tr key={h.id}>
                        <td className="px-3 py-2.5 tabular-nums text-slate-800 whitespace-nowrap">
                          {formatDateBr(h.effectiveFrom)} até{' '}
                          {h.effectiveTo ? formatDateBr(h.effectiveTo) : 'Vigente'}
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                          {formatRuleRateDisplay(h.rate, h.calculationType, h.base)}
                        </td>
                        <td className="px-3 py-2.5 text-slate-600">
                          <div>{h.note || h.notes || getCalculationTypeLabel(h.calculationType)}</div>
                          {h.changedByUserName && (
                            <div className="text-[11px] text-slate-400">
                              Por {h.changedByUserName}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 flex justify-end">
              <button
                type="button"
                onClick={() => setHistoryExpense(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: INATIVAR DESPESA VARIÁVEL                                      */}
      {/* ===================================================================== */}
      {inactivateTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl shadow-xl w-full max-w-md p-5 space-y-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-slate-900">
                Inativar Despesa Variável
              </h2>
              <p className="text-xs text-slate-600 leading-relaxed">
                A despesa <strong>{inactivateTarget.description}</strong> deixará de incidir sobre
                pedidos a partir da data informada, preservando integralmente o cálculo histórico de
                vendas anteriores.
              </p>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Inativa a partir de
              </label>
              <input
                type="date"
                value={inactivateDate}
                onChange={(e) => setInactivateDate(e.target.value)}
                className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 tabular-nums"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setInactivateTarget(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmInactivate}
                className="px-4 py-2 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded-lg cursor-pointer"
              >
                Confirmar Inativação
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* MODAL: EXCLUIR DESPESA VARIÁVEL                                       */}
      {/* ===================================================================== */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white border border-slate-200 rounded-2xl shadow-xl w-full max-w-md p-5 space-y-4">
            <div className="space-y-1">
              <h2 className="text-base font-semibold text-slate-900">Excluir Despesa Variável</h2>
              <p className="text-xs text-slate-600 leading-relaxed">
                Deseja excluir permanentemente a despesa{' '}
                <strong>{deleteTarget.description}</strong> (
                {companyDisplayNameById.get(deleteTarget.companyId) || deleteTarget.companyId})? Se
                desejar manter o impacto em pedidos passados, prefira inativar o registro.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-lg cursor-pointer"
              >
                Excluir Permanentemente
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// ============================================================================
// SUBCOMPONENTE: MEMÓRIA DE CÁLCULO EXPANSÍVEL POR PEDIDO
// ============================================================================
const OrderCalculationMemoryPanel: React.FC<{ item: OrderProfitabilityItem }> = ({ item }) => {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Bloco 1: Formação de Receita, CMV e Lucro Bruto */}
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-900 pb-1.5 border-b border-slate-200">
            1. Receita, CMV e Lucro Bruto
          </h3>
          <dl className="space-y-1 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Faturamento Bruto ({item.itemsCount} itens)</dt>
              <dd className="font-mono tabular-nums text-slate-900">
                {formatCurrency(item.grossRevenue)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">(-) Descontos Comerciais</dt>
              <dd className="font-mono tabular-nums text-slate-700">
                -{formatCurrency(item.commercialDiscounts)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">(-) Devoluções Vinculadas</dt>
              <dd className="font-mono tabular-nums text-rose-700">
                -{formatCurrency(item.returnsDeduction)}
              </dd>
            </div>
            <div className="flex justify-between gap-2 pt-1 border-t border-slate-200 font-semibold">
              <dt className="text-slate-900">(=) Faturamento Líquido</dt>
              <dd className="font-mono tabular-nums text-slate-900">
                {formatCurrency(item.netRevenue)}
              </dd>
            </div>
            <div className="flex justify-between gap-2 pt-1">
              <dt className="text-slate-600">CMV Bruto Original</dt>
              <dd className="font-mono tabular-nums text-slate-700">
                {formatCurrency(item.grossCmv)}
              </dd>
            </div>
            {item.cmvReversedByReturns > 0 && (
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600">(-) CMV Estornado (retorno estoque)</dt>
                <dd className="font-mono tabular-nums text-emerald-700">
                  -{formatCurrency(item.cmvReversedByReturns)}
                </dd>
              </div>
            )}
            {item.cmvLostByReturns > 0 && (
              <div className="flex justify-between gap-2">
                <dt className="text-slate-600">CMV Mantido como Perda / Avaria</dt>
                <dd className="font-mono tabular-nums text-amber-700">
                  {formatCurrency(item.cmvLostByReturns)}
                </dd>
              </div>
            )}
            <div className="flex justify-between gap-2 font-medium">
              <dt className="text-slate-800">(-) CMV Líquido Considerado</dt>
              <dd className="font-mono tabular-nums text-slate-900">
                -{formatCurrency(item.cmv)}
              </dd>
            </div>
            <div className="flex justify-between gap-2 pt-1 border-t border-slate-200 font-semibold">
              <dt className="text-slate-900">(=) Lucro Bruto ({formatPercent(item.grossMarginPercent)})</dt>
              <dd
                className={`font-mono tabular-nums ${
                  item.grossProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                }`}
              >
                {formatCurrency(item.grossProfit)}
              </dd>
            </div>
            <div className="flex justify-between gap-2 pt-1 text-[11px]">
              <dt className="text-slate-500">Origem do CMV</dt>
              <dd
                className={`text-right font-medium ${
                  item.hasMissingCost
                    ? 'text-amber-700'
                    : item.hasNonHistoricalCost
                    ? 'text-slate-700'
                    : 'text-emerald-700'
                }`}
              >
                {formatCostOriginMemoryDetail(item)}
              </dd>
            </div>
          </dl>
          {item.hasMissingCost ? (
            <div className="px-2.5 py-2 bg-amber-50 border border-amber-200 rounded-lg text-[11px] text-amber-900 leading-relaxed">
              <strong>Atenção (estimativa sem custo completo):</strong>{' '}
              {item.costOriginItemCounts.ausente}{' '}
              {item.costOriginItemCounts.ausente === 1 ? 'item não possui' : 'itens não possuem'}{' '}
              custo histórico nem cadastrado (aplicado R$ 0,00). O lucro exibido é aproximado e não
              deve ser tratado como exato.
            </div>
          ) : item.hasNonHistoricalCost ? (
            <div className="px-2.5 py-2 bg-slate-100 border border-slate-200 rounded-lg text-[11px] text-slate-700 leading-relaxed">
              <strong>Estimativa gerencial:</strong> parte ou a totalidade do CMV utilizou o custo
              atual do cadastro por ausência de custo histórico gravado na venda.
            </div>
          ) : null}
        </div>

        {/* Bloco 2: Despesas Variáveis (Taxas, Comissões e Gerenciais) */}
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-900 pb-1.5 border-b border-slate-200">
            2. Despesas Variáveis (Zero Duplicidade)
          </h3>
          <div className="space-y-2 text-xs">
            {/* Taxas dos Meios de Pagamento */}
            <div className="space-y-1">
              <div className="flex justify-between font-medium text-slate-800">
                <span>Taxas dos Meios de Pagamento</span>
                <span className="font-mono tabular-nums">
                  {formatCurrency(item.paymentMethodFees)}
                </span>
              </div>
              {item.paymentFeeSegments.length > 0 ? (
                <div className="pl-2.5 space-y-0.5 text-[11px] text-slate-500">
                  {item.paymentFeeSegments.map((seg, idx) => (
                    <div key={`${seg.method}-${idx}`} className="flex justify-between gap-2">
                      <span>
                        {seg.method} ({seg.feeRatePercent.toFixed(2).replace('.', ',')}% s/{' '}
                        {formatCurrency(seg.amount)})
                      </span>
                      <span className="font-mono tabular-nums">{formatCurrency(seg.feeAmount)}</span>
                    </div>
                  ))}
                  {item.paymentMethodFeesReversedConfirmed > 0 && (
                    <div className="flex justify-between gap-2 text-emerald-700">
                      <span>Estorno efetivo confirmado de taxa</span>
                      <span className="font-mono tabular-nums">
                        -{formatCurrency(item.paymentMethodFeesReversedConfirmed)}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="pl-2.5 text-[11px] text-slate-400">
                  Sem taxa de pagamento incidente neste pedido.
                </div>
              )}
            </div>

            {/* Comissões Nativas */}
            <div className="space-y-0.5 pt-1 border-t border-slate-200/70">
              <div className="flex justify-between font-medium text-slate-800">
                <span>
                  Comissão Nativa ({formatPercent(item.salesCommissionRatePercent)})
                </span>
                <span className="font-mono tabular-nums">
                  {formatCurrency(item.salesCommissions)}
                </span>
              </div>
              {item.salesCommissionsReversed > 0 && (
                <div className="pl-2.5 flex justify-between text-[11px] text-slate-500">
                  <span>
                    Bruta {formatCurrency(item.salesCommissionsGross)} · Estornada{' '}
                    -{formatCurrency(item.salesCommissionsReversed)}
                  </span>
                </div>
              )}
            </div>

            {/* Despesas Variáveis Gerenciais */}
            <div className="space-y-1 pt-1 border-t border-slate-200/70">
              <div className="flex justify-between font-medium text-slate-800">
                <span>Despesas Variáveis Gerenciais</span>
                <span className="font-mono tabular-nums">
                  {formatCurrency(item.manualVariableExpenses)}
                </span>
              </div>
              {item.manualVariableBreakdown.length > 0 ? (
                <div className="pl-2.5 space-y-1 text-[11px] text-slate-600">
                  {item.manualVariableBreakdown.map((entry) => (
                    <div key={entry.expenseId} className="flex justify-between gap-2">
                      <span className="truncate" title={entry.description}>
                        {entry.description} ({entry.scope === 'produto' ? 'Produto' : 'Geral'} ·{' '}
                        {formatRuleRateDisplay(entry.rate, entry.calculationType, entry.base)})
                      </span>
                      <span className="font-mono tabular-nums shrink-0">
                        {formatCurrency(entry.netAmount)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="pl-2.5 text-[11px] text-slate-400">
                  Nenhuma despesa variável gerencial vigente para este pedido.
                </div>
              )}
            </div>

            <div className="flex justify-between pt-1.5 border-t border-slate-200 font-semibold text-slate-900">
              <span>Total Despesas Variáveis</span>
              <span className="font-mono tabular-nums">
                -{formatCurrency(item.totalVariableExpenses)}
              </span>
            </div>
          </div>
        </div>

        {/* Bloco 3: Rateio Mensal das Despesas Fixas e Resultado Líquido */}
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-slate-900 pb-1.5 border-b border-slate-200">
            3. Rateio Mensal de Despesas Fixas e Lucro Líquido
          </h3>
          <dl className="space-y-1 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Empresa / Competência</dt>
              <dd className="font-medium text-slate-800">
                {item.companyName} · {formatMonthBr(item.monthKey)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Base Fixa Mensal da Unidade</dt>
              <dd className="font-mono tabular-nums text-slate-800">
                {formatCurrency(item.monthlyCompanyFixedBase)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Fat. Líquido Mensal da Unidade</dt>
              <dd className="font-mono tabular-nums text-slate-800">
                {formatCurrency(item.monthlyCompanyNetRevenueBase)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Participação deste Pedido</dt>
              <dd className="font-mono tabular-nums text-slate-800">
                {formatPercent(item.fixedAllocationSharePercent, 4)}
              </dd>
            </div>
            <div className="flex justify-between gap-2 font-medium">
              <dt className="text-slate-800">(-) Parcela Apropriada</dt>
              <dd className="font-mono tabular-nums text-slate-900">
                -{formatCurrency(item.allocatedFixedExpense)}
              </dd>
            </div>
            <div className="flex justify-between gap-2 text-[11px]">
              <dt className="text-slate-500">Status do Rateio</dt>
              <dd
                className={
                  item.isProvisionalFixedAllocation
                    ? 'text-amber-700 font-medium'
                    : 'text-emerald-700'
                }
              >
                {item.isProvisionalFixedAllocation ? 'Provisório (mês em andamento)' : 'Mês fechado'}
              </dd>
            </div>
            <div className="flex justify-between gap-2 pt-2 mt-1 border-t border-slate-200 font-semibold">
              <dt className="text-slate-900">
                (=) Lucro Líquido Estimado ({formatPercent(item.estimatedNetMarginPercent)})
              </dt>
              <dd
                className={`font-mono tabular-nums ${
                  item.estimatedNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                }`}
              >
                {formatCurrency(item.estimatedNetProfit)}
              </dd>
            </div>
          </dl>
        </div>
      </div>

      {/* Bloco 4: Devoluções Vinculadas ao Pedido (se houver) */}
      {item.returnsDetail.length > 0 && (
        <div className="pt-3 border-t border-slate-200 space-y-2">
          <h4 className="text-xs font-semibold text-slate-900">
            Devoluções Vinculadas ao Pedido ({item.returnsDetail.length})
          </h4>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead className="text-slate-500 border-b border-slate-200">
                <tr>
                  <th className="text-left font-medium py-1.5 pr-3">Devolução</th>
                  <th className="text-left font-medium py-1.5 px-2">Data</th>
                  <th className="text-left font-medium py-1.5 px-2">Tipo</th>
                  <th className="text-right font-medium py-1.5 px-2">Valor Devolvido</th>
                  <th className="text-right font-medium py-1.5 px-2">CMV Estorn. / Perdido</th>
                  <th className="text-right font-medium py-1.5 px-2">Comissão Estorn.</th>
                  <th className="text-right font-medium py-1.5 px-2">Desp. Var. Estorn.</th>
                  <th className="text-left font-medium py-1.5 pl-3">Observação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {item.returnsDetail.map((ret) => (
                  <tr key={ret.returnId}>
                    <td className="py-1.5 pr-3 font-mono font-medium text-slate-800">
                      #{ret.returnNumber}
                    </td>
                    <td className="py-1.5 px-2 tabular-nums text-slate-700">
                      {formatDateBr(ret.returnDate)}
                    </td>
                    <td className="py-1.5 px-2 text-slate-700">{ret.returnType}</td>
                    <td className="py-1.5 px-2 text-right font-mono tabular-nums text-rose-700">
                      -{formatCurrency(ret.totalReturned)}
                    </td>
                    <td className="py-1.5 px-2 text-right font-mono tabular-nums text-slate-700">
                      {formatCurrency(ret.cmvReversed)} / {formatCurrency(ret.cmvLost)}
                    </td>
                    <td className="py-1.5 px-2 text-right font-mono tabular-nums text-slate-700">
                      {formatCurrency(ret.reversedCommission)}
                    </td>
                    <td className="py-1.5 px-2 text-right font-mono tabular-nums text-slate-700">
                      {formatCurrency(ret.reversedVariableExpenses)}
                    </td>
                    <td className="py-1.5 pl-3 text-slate-600">
                      {ret.isAfterSaleMonth ? (
                        <span className="text-amber-700 font-medium">
                          Devolução posterior ao mês da venda
                        </span>
                      ) : ret.isAfterReportPeriodEnd ? (
                        <span className="text-amber-700 font-medium">
                          Devolução posterior ao período filtrado
                        </span>
                      ) : (
                        'Mesmo mês da venda'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
