import React, { useState, useEffect, useMemo } from 'react';
import {
  Building2,
  Calendar,
  TrendingUp,
  TrendingDown,
  Lock,
  Plus,
  Edit2,
  History,
  Power,
  RotateCcw,
  Search,
  Info,
  X,
  BarChart3,
  Receipt,
  CheckCircle2,
  Layers,
  AlertTriangle,
} from 'lucide-react';
import { Database } from '../../services/db';
import { auth, getCachedFirestoreUserProfile } from '../../services/firebase';
import { formatCurrency } from '../../services/pricingEngine';
import { toast } from '../../services/toast';
import {
  FixedExpenseCategory,
  FixedExpensePeriodicity,
  ManagerialFixedExpense,
} from '../../types';
import {
  FIXED_EXPENSE_CATEGORIES,
  ManagerialPeriodMode,
  calculateManagerialOperatingResult,
  calculateManagerialOperatingResultWithComparison,
  getDaysInMonth,
  getFixedExpenseCategoryLabel,
  getMonthlyEquivalentAmount,
  resolveManagerialPeriodRange,
} from '../../services/managerialResultEngine';

interface ManagerialResultAnalysisViewProps {
  /** Permite herdar o filtro de empresa quando embutido na tela de Relatórios */
  embeddedCompanyFilter?: string;
}

function formatDateBr(dateIso?: string): string {
  if (!dateIso || dateIso.length < 10) return '—';
  const [y, m, d] = dateIso.slice(0, 10).split('-');
  if (!y || !m || !d) return dateIso;
  return `${d}/${m}/${y}`;
}

function formatSignedCurrency(val: number): string {
  if (!Number.isFinite(val)) return 'R$ 0,00';
  const sign = val > 0 ? '+' : val < 0 ? '-' : '';
  return `${sign}${formatCurrency(Math.abs(val))}`;
}

function formatSignedPercent(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(1)}%`;
}

function formatTodayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getFirstDayOfMonthIso(monthOrDateIso?: string): string {
  const clean = (monthOrDateIso || '').trim();
  if (/^\d{4}-\d{2}/.test(clean)) {
    return `${clean.slice(0, 7)}-01`;
  }
  return `${formatTodayLocalIso().slice(0, 7)}-01`;
}

interface ExpenseFormState {
  description: string;
  category: FixedExpenseCategory;
  amount: string;
  periodicity: FixedExpensePeriodicity;
  startDate: string;
  endDate: string;
  companyId: string;
  status: 'ativo' | 'inativo';
  notes: string;
  valueChangeMode: '' | 'correct_original' | 'register_adjustment';
  originalAmount: string;
  originalPeriodicity: FixedExpensePeriodicity;
  valueChangeEffectiveFrom: string;
  valueChangeNote: string;
}

export const ManagerialResultAnalysisView: React.FC<ManagerialResultAnalysisViewProps> = ({
  embeddedCompanyFilter,
}) => {
  const [dbState, setDbState] = useState(Database.getState());

  useEffect(() => {
    return Database.subscribe(() => {
      setDbState({ ...Database.getState() });
    });
  }, []);

  const currentUser = Database.getCurrentUser();
  const currentCompany = Database.getCurrentCompany();

  // Verificação dupla (estado ERP + perfil Firestore em cache quando autenticado)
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

  const todayIso = useMemo(() => formatTodayLocalIso(), []);

  const [activeTab, setActiveTab] = useState<'painel' | 'despesas'>('painel');
  const [selectedCompanyId, setSelectedCompanyId] = useState<string>(
    embeddedCompanyFilter || currentCompany?.id || 'comp-matriz'
  );
  const [periodType, setPeriodType] = useState<ManagerialPeriodMode>('mes');
  const [referenceDate, setReferenceDate] = useState<string>(todayIso);
  const [referenceMonth, setReferenceMonth] = useState<string>(todayIso.slice(0, 7));

  // Filtros da aba Cadastro de Despesas Fixas
  const [searchTerm, setSearchTerm] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('todas');
  const [statusFilter, setStatusFilter] = useState<'todos' | 'ativo' | 'inativo'>('todos');

  // Modais de Cadastro/Edição e Histórico
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<ManagerialFixedExpense | null>(null);
  const [historyExpense, setHistoryExpense] = useState<ManagerialFixedExpense | null>(null);
  const [inactivateTarget, setInactivateTarget] = useState<ManagerialFixedExpense | null>(null);
  const [inactivateDate, setInactivateDate] = useState<string>(todayIso);

  const [formState, setFormState] = useState<ExpenseFormState>({
    description: '',
    category: 'aluguel',
    amount: '',
    periodicity: 'mensal',
    startDate: getFirstDayOfMonthIso(todayIso),
    endDate: '',
    companyId: currentCompany?.id || 'comp-matriz',
    status: 'ativo',
    notes: '',
    valueChangeMode: '',
    originalAmount: '',
    originalPeriodicity: 'mensal',
    valueChangeEffectiveFrom: todayIso,
    valueChangeNote: '',
  });

  useEffect(() => {
    if (embeddedCompanyFilter) {
      setSelectedCompanyId(embeddedCompanyFilter);
    }
  }, [embeddedCompanyFilter]);

  const companies = dbState.companies || [];
  const companyNameById = useMemo(() => {
    const map = new Map<string, string>();
    companies.forEach((c) => {
      map.set(c.id, `${c.tradeName || c.name} (${c.type === 'matriz' ? 'Matriz' : 'Filial'})`);
    });
    return map;
  }, [companies]);

  const resolvedRange = useMemo(() => {
    const [yStr, mStr] = (referenceMonth || todayIso.slice(0, 7)).split('-');
    const year = Number(yStr) || Number(todayIso.slice(0, 4));
    const month = Number(mStr) || Number(todayIso.slice(5, 7));
    return resolveManagerialPeriodRange({
      mode: periodType,
      dateIso: referenceDate || todayIso,
      month,
      year,
      todayIso,
    });
  }, [periodType, referenceDate, referenceMonth, todayIso]);

  const fixedExpenses = useMemo(() => {
    if (!isAuthorizedGeneralAdmin) return [];
    return Database.getFixedExpenses(selectedCompanyId === 'todas' ? undefined : selectedCompanyId);
  }, [isAuthorizedGeneralAdmin, dbState.fixedExpenses, selectedCompanyId]);

  const comparison = useMemo(() => {
    if (!isAuthorizedGeneralAdmin) return null;
    return calculateManagerialOperatingResultWithComparison({
      orders: dbState.orders || [],
      salesReturns: dbState.salesReturns || [],
      products: dbState.products || [],
      paymentMethods: dbState.paymentMethods || [],
      users: dbState.users || [],
      companies,
      fixedExpenses: Database.getFixedExpenses(),
      companyFilter: selectedCompanyId,
      range: resolvedRange,
    });
  }, [
    isAuthorizedGeneralAdmin,
    resolvedRange,
    selectedCompanyId,
    companies,
    dbState.orders,
    dbState.products,
    dbState.salesReturns,
    dbState.paymentMethods,
    dbState.users,
    dbState.fixedExpenses,
  ]);

  // Quebra por empresa quando a visão consolidada está ativa
  const companyBreakdownRows = useMemo(() => {
    if (!isAuthorizedGeneralAdmin || selectedCompanyId !== 'todas' || companies.length <= 1) {
      return [];
    }
    const allFixed = Database.getFixedExpenses();
    return companies.map((comp) => {
      const res = calculateManagerialOperatingResult({
        orders: dbState.orders || [],
        salesReturns: dbState.salesReturns || [],
        products: dbState.products || [],
        paymentMethods: dbState.paymentMethods || [],
        users: dbState.users || [],
        companies,
        fixedExpenses: allFixed,
        companyFilter: comp.id,
        range: resolvedRange,
      });
      return { company: comp, result: res };
    });
  }, [
    isAuthorizedGeneralAdmin,
    selectedCompanyId,
    companies,
    resolvedRange,
    dbState.orders,
    dbState.products,
    dbState.salesReturns,
    dbState.paymentMethods,
    dbState.users,
    dbState.fixedExpenses,
  ]);

  const filteredExpenses = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return fixedExpenses.filter((item) => {
      if (categoryFilter !== 'todas' && item.category !== categoryFilter) return false;
      if (statusFilter !== 'todos' && item.status !== statusFilter) return false;
      if (q) {
        const hay = `${item.description} ${item.notes || ''} ${getFixedExpenseCategoryLabel(item.category)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [fixedExpenses, searchTerm, categoryFilter, statusFilter]);

  // BLOQUEIO ESTRITO PARA PERFIS NÃO-ADMINISTRADORES
  if (!isAuthorizedGeneralAdmin) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-8 sm:p-12 text-center max-w-xl mx-auto my-8 shadow-xs">
        <div className="w-14 h-14 rounded-2xl bg-slate-100 text-slate-500 border border-slate-200 flex items-center justify-center mx-auto mb-4">
          <Lock size={26} />
        </div>
        <h2 className="text-base sm:text-lg font-extrabold text-slate-900">
          Acesso Exclusivo do Administrador Geral
        </h2>
        <p className="text-xs sm:text-sm text-slate-600 mt-2 leading-relaxed">
          O módulo <strong>Análise de Resultado e Despesas Fixas</strong> contém informações gerenciais estratégicas
          e está disponível exclusivamente para o perfil <strong>Administrador Geral</strong>.
        </p>
      </div>
    );
  }

  const openCreateModal = () => {
    setEditingExpense(null);
    setFormState({
      description: '',
      category: 'aluguel',
      amount: '',
      periodicity: 'mensal',
      startDate: getFirstDayOfMonthIso(referenceMonth || todayIso),
      endDate: '',
      companyId: selectedCompanyId === 'todas' ? currentCompany?.id || companies[0]?.id || 'comp-matriz' : selectedCompanyId,
      status: 'ativo',
      notes: '',
      valueChangeMode: '',
      originalAmount: '',
      originalPeriodicity: 'mensal',
      valueChangeEffectiveFrom: todayIso,
      valueChangeNote: '',
    });
    setIsFormOpen(true);
  };

  const openEditModal = (expense: ManagerialFixedExpense) => {
    const sortedHist = [...(expense.valueHistory || [])].sort((a, b) =>
      a.effectiveFrom.localeCompare(b.effectiveFrom)
    );
    const initialEntry = sortedHist[0];
    setEditingExpense(expense);
    setFormState({
      description: expense.description,
      category: expense.category,
      amount: String(expense.amount),
      periodicity: expense.periodicity,
      startDate: expense.startDate,
      endDate: expense.endDate || '',
      companyId: expense.companyId,
      status: expense.status,
      notes: expense.notes || '',
      valueChangeMode: '',
      originalAmount: String(initialEntry?.amount ?? expense.amount),
      originalPeriodicity: initialEntry?.periodicity ?? expense.periodicity,
      valueChangeEffectiveFrom: todayIso,
      valueChangeNote: '',
    });
    setIsFormOpen(true);
  };

  const editingSortedHistory = editingExpense
    ? [...(editingExpense.valueHistory || [])].sort((a, b) =>
        a.effectiveFrom.localeCompare(b.effectiveFrom)
      )
    : [];

  const editingOriginalEntry = editingSortedHistory[0] || null;
  const editingHasSubsequentAdjustments = editingSortedHistory.length > 1;

  const parsedFormAmount = Number(String(formState.amount).replace(',', '.'));
  const parsedOriginalAmount = Number(String(formState.originalAmount).replace(',', '.'));

  const isEditingCurrentValueChanged = Boolean(
    editingExpense &&
      Number.isFinite(parsedFormAmount) &&
      (Math.abs(parsedFormAmount - editingExpense.amount) > 1e-9 ||
        formState.periodicity !== editingExpense.periodicity)
  );

  const isEditingOriginalEntryChanged = Boolean(
    editingExpense &&
      editingOriginalEntry &&
      Number.isFinite(parsedOriginalAmount) &&
      (Math.abs(parsedOriginalAmount - editingOriginalEntry.amount) > 1e-9 ||
        formState.originalPeriodicity !== editingOriginalEntry.periodicity)
  );

  const handleSaveExpense = (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const numericAmount = Number(String(formState.amount).replace(',', '.'));
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
        toast.error('Informe um valor numérico válido maior que zero.');
        return;
      }

      if (editingExpense) {
        if (!editingHasSubsequentAdjustments) {
          // Sem reajustes posteriores: se o valor/periodicidade mudou, exige escolha explícita
          // (impede registrar uma correção de digitação automaticamente como reajuste)
          if (isEditingCurrentValueChanged && !formState.valueChangeMode) {
            toast.error(
              'Selecione se deseja "Corrigir valor do lançamento original" ou "Registrar reajuste de preço" antes de salvar.'
            );
            return;
          }

          const mode = isEditingCurrentValueChanged ? formState.valueChangeMode : undefined;

          Database.updateFixedExpense(editingExpense.id, {
            description: formState.description,
            category: formState.category,
            amount: numericAmount,
            periodicity: formState.periodicity,
            startDate: formState.startDate,
            endDate: formState.endDate.trim() ? formState.endDate.trim() : null,
            companyId: formState.companyId,
            status: formState.status,
            notes: formState.notes,
            ...(mode === 'correct_original'
              ? {
                  valueChangeMode: 'correct_original' as const,
                  originalAmount: numericAmount,
                  originalPeriodicity: formState.periodicity,
                }
              : mode === 'register_adjustment'
              ? {
                  valueChangeMode: 'register_adjustment' as const,
                  valueChangeEffectiveFrom: formState.valueChangeEffectiveFrom || todayIso,
                  valueChangeNote: formState.valueChangeNote || 'Reajuste de valor',
                }
              : {}),
          });

          toast.success(
            mode === 'correct_original'
              ? 'Valor original da despesa corrigido com recálculo retroativo desde a data inicial (sem criar reajuste).'
              : mode === 'register_adjustment'
              ? 'Reajuste registrado preservando integralmente o histórico de valores anteriores.'
              : 'Despesa fixa gerencial atualizada com sucesso.'
          );
        } else {
          // Com reajustes legítimos posteriores: separa claramente correção do valor original vs novo reajuste
          if (isEditingCurrentValueChanged && formState.valueChangeMode !== 'register_adjustment') {
            toast.error(
              'Para alterar o valor vigente atual, selecione "Registrar reajuste de preço". Para corrigir o valor inicial, selecione "Corrigir valor do lançamento original".'
            );
            return;
          }

          if (formState.valueChangeMode === 'correct_original') {
            const origNumeric = Number(String(formState.originalAmount).replace(',', '.'));
            if (!Number.isFinite(origNumeric) || origNumeric <= 0) {
              toast.error('Informe um valor original corrigido válido maior que zero.');
              return;
            }
            Database.updateFixedExpense(editingExpense.id, {
              description: formState.description,
              category: formState.category,
              amount: editingExpense.amount,
              periodicity: editingExpense.periodicity,
              startDate: formState.startDate,
              endDate: formState.endDate.trim() ? formState.endDate.trim() : null,
              companyId: formState.companyId,
              status: formState.status,
              notes: formState.notes,
              valueChangeMode: 'correct_original',
              originalAmount: origNumeric,
              originalPeriodicity: formState.originalPeriodicity,
            });
            toast.success(
              isEditingOriginalEntryChanged
                ? 'Valor original corrigido retroativamente. Os reajustes posteriores foram preservados intactos.'
                : 'Despesa fixa gerencial atualizada com sucesso.'
            );
          } else if (formState.valueChangeMode === 'register_adjustment' && isEditingCurrentValueChanged) {
            Database.updateFixedExpense(editingExpense.id, {
              description: formState.description,
              category: formState.category,
              amount: numericAmount,
              periodicity: formState.periodicity,
              startDate: formState.startDate,
              endDate: formState.endDate.trim() ? formState.endDate.trim() : null,
              companyId: formState.companyId,
              status: formState.status,
              notes: formState.notes,
              valueChangeMode: 'register_adjustment',
              valueChangeEffectiveFrom: formState.valueChangeEffectiveFrom || todayIso,
              valueChangeNote: formState.valueChangeNote || 'Reajuste de valor',
            });
            toast.success('Reajuste registrado preservando integralmente o histórico de valores anteriores.');
          } else {
            Database.updateFixedExpense(editingExpense.id, {
              description: formState.description,
              category: formState.category,
              amount: editingExpense.amount,
              periodicity: editingExpense.periodicity,
              startDate: formState.startDate,
              endDate: formState.endDate.trim() ? formState.endDate.trim() : null,
              companyId: formState.companyId,
              status: formState.status,
              notes: formState.notes,
            });
            toast.success('Despesa fixa gerencial atualizada com sucesso.');
          }
        }
      } else {
        Database.createFixedExpense({
          description: formState.description,
          category: formState.category,
          amount: numericAmount,
          periodicity: formState.periodicity,
          startDate: formState.startDate,
          endDate: formState.endDate.trim() || undefined,
          companyId: formState.companyId,
          status: formState.status,
          notes: formState.notes,
        });
        toast.success('Despesa fixa gerencial cadastrada com sucesso.');
      }

      setIsFormOpen(false);
      setEditingExpense(null);
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao salvar despesa fixa gerencial.');
    }
  };

  const handleConfirmInactivate = () => {
    if (!inactivateTarget) return;
    try {
      Database.inactivateFixedExpense(inactivateTarget.id, inactivateDate || todayIso);
      toast.success(
        `Despesa "${inactivateTarget.description}" inativada a partir de ${formatDateBr(inactivateDate || todayIso)}. Períodos anteriores foram preservados.`
      );
      setInactivateTarget(null);
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao inativar despesa.');
    }
  };

  const handleReactivate = (expense: ManagerialFixedExpense) => {
    try {
      Database.reactivateFixedExpense(expense.id);
      toast.success(`Despesa "${expense.description}" reativada com sucesso.`);
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao reativar despesa.');
    }
  };

  const current = comparison?.current;
  const previous = comparison?.previous;
  const deltas = comparison?.comparison;

  const expenseById = new Map<string, ManagerialFixedExpense>();
  fixedExpenses.forEach((exp) => expenseById.set(exp.id, exp));

  const midPeriodActiveExpenses =
    current && current.range.daysCount > 1
      ? fixedExpenses.filter(
          (exp) =>
            exp.status === 'ativo' &&
            exp.startDate > current.range.startDate &&
            exp.startDate <= current.range.endDate
        )
      : [];

  const accruedExpensesList = current
    ? current.byExpense.filter((e) => e.accruedAmount > 0)
    : [];

  const activeDailyRateTotal = accruedExpensesList.reduce(
    (sum, item) =>
      sum + (item.activeDaysInPeriod > 0 ? item.accruedAmount / item.activeDaysInPeriod : 0),
    0
  );

  const handleAlignMidPeriodStartDates = () => {
    if (!current || midPeriodActiveExpenses.length === 0) return;
    try {
      let updatedCount = 0;
      midPeriodActiveExpenses.forEach((exp) => {
        Database.updateFixedExpense(exp.id, {
          startDate: current.range.startDate,
        });
        updatedCount += 1;
      });
      toast.success(
        `${updatedCount} despesa${updatedCount === 1 ? '' : 's'} ajustada${
          updatedCount === 1 ? '' : 's'
        } para iniciar em ${formatDateBr(current.range.startDate)} (${
          current.range.daysCount
        } ${current.range.daysCount === 1 ? 'dia acumulado' : 'dias acumulados'}).`
      );
    } catch (err: any) {
      toast.error(err?.message || 'Erro ao ajustar a data de início das despesas fixas.');
    }
  };

  const activeMonthlyEquivalentTotal = useMemo(() => {
    return fixedExpenses
      .filter((item) => item.status === 'ativo')
      .reduce((acc, item) => acc + getMonthlyEquivalentAmount(item.amount, item.periodicity), 0);
  }, [fixedExpenses]);

  return (
    <div className="space-y-4">
      {/* Cabeçalho principal + Seletor de Empresa e Sub-abas */}
      <div className="bg-white p-4 sm:p-5 rounded-xl border border-slate-200 shadow-2xs space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <BarChart3 size={19} className="text-indigo-600 shrink-0" />
              <h2 className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight">
                Análise de Resultado e Despesas Fixas
              </h2>
              <span className="text-[11px] font-semibold text-slate-500 border-l border-slate-200 pl-2">
                Estimado · Gerencial · Exclusivo Administrador Geral
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-1">
              Apuração gerencial do <strong>Lucro Líquido Estimado</strong> após deduções, CMV, despesas variáveis e despesas fixas apropriadas pelos dias reais do mês (28/29/30/31) — independente de Contas a Pagar e sem caráter contábil/fiscal.
            </p>
          </div>

          <div className="flex items-center flex-wrap gap-2">
            {/* Filtro de Unidade / Empresa */}
            <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 px-2.5 py-1.5 rounded-lg text-xs">
              <Building2 size={14} className="text-indigo-600 shrink-0" />
              <select
                aria-label="Selecionar empresa para análise gerencial"
                value={selectedCompanyId}
                onChange={(e) => setSelectedCompanyId(e.target.value)}
                className="bg-transparent font-semibold text-slate-800 text-xs focus:outline-hidden cursor-pointer"
              >
                <option value="todas">Todas as Empresas (Consolidado)</option>
                {companies.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.tradeName || c.name} ({c.type === 'matriz' ? 'Matriz' : 'Filial'})
                  </option>
                ))}
              </select>
            </div>

            {/* Abas do Módulo */}
            <div className="inline-flex bg-slate-100 p-1 rounded-lg text-xs font-bold">
              <button
                type="button"
                onClick={() => setActiveTab('painel')}
                className={`px-3 py-1.5 rounded-md transition-colors cursor-pointer ${
                  activeTab === 'painel'
                    ? 'bg-white text-indigo-700 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Painel de Resultado
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('despesas')}
                className={`px-3 py-1.5 rounded-md transition-colors cursor-pointer ${
                  activeTab === 'despesas'
                    ? 'bg-white text-indigo-700 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Despesas Fixas ({fixedExpenses.length})
              </button>
            </div>
          </div>
        </div>

        {/* Barra de Filtros de Período (apenas na aba Painel) */}
        {activeTab === 'painel' && current && (
          <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center flex-wrap gap-2">
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs font-bold">
                {(
                  [
                    { id: 'dia', label: 'Dia' },
                    { id: 'semana', label: 'Semana (Seg–Dom)' },
                    { id: 'mes', label: 'Mês' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setPeriodType(opt.id)}
                    className={`px-3 py-1.5 rounded-md transition-colors cursor-pointer ${
                      periodType === opt.id
                        ? 'bg-indigo-600 text-white shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {periodType === 'mes' ? (
                <div className="flex items-center gap-1.5 bg-white border border-slate-200 px-2.5 py-1.5 rounded-lg text-xs">
                  <Calendar size={14} className="text-slate-400" />
                  <input
                    type="month"
                    value={referenceMonth}
                    onChange={(e) => e.target.value && setReferenceMonth(e.target.value)}
                    className="bg-transparent font-semibold text-slate-800 focus:outline-hidden cursor-pointer"
                  />
                </div>
              ) : (
                <div className="flex items-center gap-1.5 bg-white border border-slate-200 px-2.5 py-1.5 rounded-lg text-xs">
                  <Calendar size={14} className="text-slate-400" />
                  <input
                    type="date"
                    value={referenceDate}
                    onChange={(e) => e.target.value && setReferenceDate(e.target.value)}
                    className="bg-transparent font-semibold text-slate-800 focus:outline-hidden cursor-pointer"
                  />
                </div>
              )}
            </div>

            <div className="text-xs text-slate-600 flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-slate-800">
                Período: {formatDateBr(current.range.startDate)}
                {current.range.startDate !== current.range.endDate
                  ? ` a ${formatDateBr(current.range.endDate)}`
                  : ''}
              </span>
              <span className="text-slate-400">·</span>
              <span className="font-mono tabular-nums text-slate-600">
                {current.range.daysCount} {current.range.daysCount === 1 ? 'dia' : 'dias'}
              </span>
              {current.range.isPartialCurrentMonth && (
                <>
                  <span className="text-slate-400">·</span>
                  <span className="text-indigo-700 font-semibold">
                    Mês em andamento (dias decorridos até hoje)
                  </span>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ================================================================= */}
      {/* ABA 1: PAINEL DE RESULTADO OPERACIONAL ESTIMADO                   */}
      {/* ================================================================= */}
      {activeTab === 'painel' && current && previous && deltas && (
        <div className="space-y-4">
          {/* KPIs Principais (4 cards de elevação limpa) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {/* KPI 1: Faturamento Líquido */}
            <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Faturamento Líquido
              </span>
              <div className="text-xl font-black text-slate-900 font-mono tabular-nums mt-1.5">
                {formatCurrency(current.netRevenue)}
              </div>
              <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between text-[11px]">
                <span className="text-slate-500">{current.salesCount} vendas</span>
                <span
                  className={`font-semibold font-mono tabular-nums ${
                    deltas.netRevenue.diffValue >= 0 ? 'text-emerald-700' : 'text-rose-600'
                  }`}
                >
                  {formatSignedCurrency(deltas.netRevenue.diffValue)} ({formatSignedPercent(deltas.netRevenue.diffPercent)})
                </span>
              </div>
            </div>

            {/* KPI 2: Lucro Bruto */}
            <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Lucro Bruto
              </span>
              <div className="text-xl font-black text-slate-900 font-mono tabular-nums mt-1.5">
                {formatCurrency(current.grossProfit)}
              </div>
              <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between text-[11px]">
                <span className="text-slate-500">
                  Margem: <strong className="text-slate-700 font-mono">{current.grossMarginPercent.toFixed(1)}%</strong>
                </span>
                <span
                  className={`font-semibold font-mono tabular-nums ${
                    deltas.grossProfit.diffValue >= 0 ? 'text-emerald-700' : 'text-rose-600'
                  }`}
                >
                  {formatSignedPercent(deltas.grossProfit.diffPercent)}
                </span>
              </div>
            </div>

            {/* KPI 3: Despesas Fixas Apropriadas */}
            <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                Despesas Fixas Apropriadas
              </span>
              <div className="text-xl font-black text-slate-900 font-mono tabular-nums mt-1.5">
                {formatCurrency(current.accruedFixedExpenses)}
              </div>
              {accruedExpensesList.length > 0 && (
                <div className="text-[10.5px] font-mono tabular-nums text-slate-500 mt-0.5">
                  {midPeriodActiveExpenses.length > 0 ? (
                    <span className="text-amber-700 font-semibold">
                      {formatCurrency(activeDailyRateTotal)}/dia · vigência parcial no período
                    </span>
                  ) : (
                    <span>
                      {formatCurrency(current.fixedExpensesDailyAverage)}/dia ×{' '}
                      {current.range.daysCount} {current.range.daysCount === 1 ? 'dia' : 'dias'}
                    </span>
                  )}
                </div>
              )}
              <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between text-[11px]">
                <span className="text-slate-500">
                  {accruedExpensesList.length} despesa
                  {accruedExpensesList.length === 1 ? '' : 's'} no período
                </span>
                <span className="font-semibold font-mono tabular-nums text-slate-600">
                  {formatSignedCurrency(deltas.accruedFixedExpenses.diffValue)}
                </span>
              </div>
            </div>

            {/* KPI 4: Lucro Líquido Estimado */}
            <div
              className={`p-4 rounded-xl border shadow-2xs ${
                current.estimatedNetProfit >= 0
                  ? 'bg-emerald-50/40 border-emerald-200'
                  : 'bg-rose-50/40 border-rose-200'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">
                  Lucro Líquido Estimado
                </span>
                {current.estimatedNetProfit >= 0 ? (
                  <TrendingUp size={16} className="text-emerald-600" />
                ) : (
                  <TrendingDown size={16} className="text-rose-600" />
                )}
              </div>
              <div
                className={`text-xl font-black font-mono tabular-nums mt-1.5 ${
                  current.estimatedNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                }`}
              >
                {formatCurrency(current.estimatedNetProfit)}
              </div>
              <div className="mt-2 pt-2 border-t border-slate-200/70 flex items-center justify-between text-[11px]">
                <span className="text-slate-600">
                  Margem Líq. Est.:{' '}
                  <strong className="font-mono tabular-nums text-slate-800">
                    {current.estimatedNetMarginPercent !== null
                      ? `${current.estimatedNetMarginPercent.toFixed(1)}%`
                      : 'N/A'}
                  </strong>
                </span>
                <span
                  className={`font-semibold font-mono tabular-nums ${
                    deltas.estimatedNetProfit.diffValue >= 0 ? 'text-emerald-700' : 'text-rose-600'
                  }`}
                >
                  {formatSignedCurrency(deltas.estimatedNetProfit.diffValue)} (
                  {formatSignedPercent(deltas.estimatedNetProfit.diffPercent)})
                </span>
              </div>
            </div>
          </div>

          {/* Alerta orientativo quando houver despesas com Data de Início no meio do período */}
          {midPeriodActiveExpenses.length > 0 && (
            <div className="bg-amber-50/90 border border-amber-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
              <div className="flex items-start gap-2.5 text-amber-900">
                <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <strong className="font-extrabold">
                    {midPeriodActiveExpenses.length}{' '}
                    {midPeriodActiveExpenses.length === 1
                      ? 'despesa fixa ativa possui Data de Início'
                      : 'despesas fixas ativas possuem Data de Início'}{' '}
                    posterior a {formatDateBr(current.range.startDate)}
                  </strong>
                  <p className="text-[11px] text-amber-800 mt-0.5 leading-relaxed">
                    A apropriação por competência contabiliza apenas os dias a partir da Data de Início cadastrada (por isso o total acumulado considera menos do que os{' '}
                    <strong>{current.range.daysCount} dias</strong> do período). Se essas despesas são válidas desde o início do mês, ajuste a Data de Início para{' '}
                    <strong>{formatDateBr(current.range.startDate)}</strong>.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleAlignMidPeriodStartDates}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer whitespace-nowrap"
                >
                  Ajustar início para {formatDateBr(current.range.startDate)} ({current.range.daysCount} dias)
                </button>
              </div>
            </div>
          )}

          {/* Demonstrativo Estruturado (Cascata do Lucro Líquido Estimado) */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">
                  Demonstrativo do Lucro Líquido Estimado (Competência · Gerencial)
                </h3>
                <p className="text-[11px] text-slate-500">
                  Comparado ao período anterior equivalente: {formatDateBr(previous.range.startDate)}
                  {previous.range.startDate !== previous.range.endDate
                    ? ` a ${formatDateBr(previous.range.endDate)}`
                    : ''}{' '}
                  ({previous.range.daysCount} {previous.range.daysCount === 1 ? 'dia' : 'dias'}) · Não substitui apuração contábil/fiscal
                </p>
              </div>
              <span className="text-[11px] font-medium text-slate-500">
                Sem duplicidade com Contas a Pagar
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase text-[10.5px] tracking-wider">
                    <th className="text-left font-bold py-2.5 px-5">Linha Gerencial</th>
                    <th className="text-right font-bold py-2.5 px-4">Período Atual</th>
                    <th className="text-right font-bold py-2.5 px-4">% Rec. Líq.</th>
                    <th className="text-right font-bold py-2.5 px-4">Período Anterior</th>
                    <th className="text-right font-bold py-2.5 px-5">Variação</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {[
                    {
                      label: 'Faturamento Bruto',
                      curr: current.grossRevenue,
                      prev: previous.grossRevenue,
                      diffValue: deltas.grossRevenue.diffValue,
                      diffPercent: deltas.grossRevenue.diffPercent,
                      isSubtotal: false,
                      isDeduction: false,
                    },
                    {
                      label: '(-) Descontos Concedidos',
                      curr: -current.commercialDiscounts,
                      prev: -previous.commercialDiscounts,
                      diffValue: current.commercialDiscounts - previous.commercialDiscounts,
                      diffPercent: null as number | null,
                      isSubtotal: false,
                      isDeduction: true,
                    },
                    {
                      label: '(-) Devoluções Oficiais',
                      curr: -current.salesReturnsDeduction,
                      prev: -previous.salesReturnsDeduction,
                      diffValue: current.salesReturnsDeduction - previous.salesReturnsDeduction,
                      diffPercent: null as number | null,
                      isSubtotal: false,
                      isDeduction: true,
                    },
                    {
                      label: '(=) Faturamento Líquido',
                      curr: current.netRevenue,
                      prev: previous.netRevenue,
                      diffValue: deltas.netRevenue.diffValue,
                      diffPercent: deltas.netRevenue.diffPercent,
                      isSubtotal: true,
                      isDeduction: false,
                    },
                    {
                      label: '(-) CMV (Custo da Mercadoria Vendida)',
                      curr: -current.cmv,
                      prev: -previous.cmv,
                      diffValue: deltas.cmv.diffValue,
                      diffPercent: deltas.cmv.diffPercent,
                      isSubtotal: false,
                      isDeduction: true,
                    },
                    {
                      label: '(=) Lucro Bruto',
                      curr: current.grossProfit,
                      prev: previous.grossProfit,
                      diffValue: deltas.grossProfit.diffValue,
                      diffPercent: deltas.grossProfit.diffPercent,
                      isSubtotal: true,
                      isDeduction: false,
                    },
                    {
                      label: '(-) Despesas Variáveis — Taxas de Meios de Pagamento',
                      curr: -current.paymentMethodFees,
                      prev: -previous.paymentMethodFees,
                      diffValue: current.paymentMethodFees - previous.paymentMethodFees,
                      diffPercent: null as number | null,
                      isSubtotal: false,
                      isDeduction: true,
                    },
                    {
                      label: '(-) Despesas Variáveis — Comissões Líquidas de Vendas',
                      curr: -current.salesCommissions,
                      prev: -previous.salesCommissions,
                      diffValue: current.salesCommissions - previous.salesCommissions,
                      diffPercent: null as number | null,
                      isSubtotal: false,
                      isDeduction: true,
                    },
                    {
                      label: '(-) Despesas Fixas Apropriadas por Competência',
                      sublabel:
                        current.accruedFixedExpenses > 0
                          ? midPeriodActiveExpenses.length > 0
                            ? `${current.range.daysCount} ${
                                current.range.daysCount === 1 ? 'dia' : 'dias'
                              } no período · inclui despesa(s) iniciada(s) após ${formatDateBr(
                                current.range.startDate
                              )}`
                            : `${formatCurrency(current.fixedExpensesDailyAverage)}/dia × ${
                                current.range.daysCount
                              } ${current.range.daysCount === 1 ? 'dia' : 'dias'} no período`
                          : undefined,
                      curr: -current.accruedFixedExpenses,
                      prev: -previous.accruedFixedExpenses,
                      diffValue: deltas.accruedFixedExpenses.diffValue,
                      diffPercent: deltas.accruedFixedExpenses.diffPercent,
                      isSubtotal: false,
                      isDeduction: true,
                    },
                  ].map((row: {
                    label: string;
                    sublabel?: string;
                    curr: number;
                    prev: number;
                    diffValue: number;
                    diffPercent: number | null;
                    isSubtotal: boolean;
                    isDeduction: boolean;
                  }) => {
                    const pctOfNet =
                      current.netRevenue > 0 ? (Math.abs(row.curr) / current.netRevenue) * 100 : 0;
                    return (
                      <tr
                        key={row.label}
                        className={row.isSubtotal ? 'bg-slate-50/80 font-bold' : 'hover:bg-slate-50/40'}
                      >
                        <td
                          className={`py-2.5 px-5 ${
                            row.isSubtotal
                              ? 'text-slate-900 font-extrabold'
                              : row.isDeduction
                              ? 'text-slate-600 pl-7'
                              : 'text-slate-800 font-semibold'
                          }`}
                        >
                          <div>{row.label}</div>
                          {row.sublabel && (
                            <div className="text-[10.5px] font-mono tabular-nums text-slate-400 font-normal mt-0.5">
                              {row.sublabel}
                            </div>
                          )}
                        </td>
                        <td
                          className={`py-2.5 px-4 text-right font-mono tabular-nums ${
                            row.isSubtotal
                              ? 'text-slate-900 font-extrabold'
                              : row.isDeduction && row.curr < 0
                              ? 'text-rose-700'
                              : 'text-slate-800'
                          }`}
                        >
                          {row.curr < 0 ? `-${formatCurrency(Math.abs(row.curr))}` : formatCurrency(row.curr)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">
                          {current.netRevenue > 0 ? `${pctOfNet.toFixed(1)}%` : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">
                          {row.prev < 0 ? `-${formatCurrency(Math.abs(row.prev))}` : formatCurrency(row.prev)}
                        </td>
                        <td className="py-2.5 px-5 text-right font-mono tabular-nums text-slate-600">
                          {formatSignedCurrency(row.diffValue)}
                          {row.diffPercent !== null ? ` (${formatSignedPercent(row.diffPercent)})` : ''}
                        </td>
                      </tr>
                    );
                  })}

                  {/* Linha Final: Lucro Líquido Estimado */}
                  <tr
                    className={
                      current.estimatedNetProfit >= 0
                        ? 'bg-emerald-50/70 border-t-2 border-emerald-200'
                        : 'bg-rose-50/70 border-t-2 border-rose-200'
                    }
                  >
                    <td className="py-3 px-5 font-black text-slate-900">
                      (=) Lucro Líquido Estimado
                    </td>
                    <td
                      className={`py-3 px-4 text-right font-black font-mono tabular-nums text-sm ${
                        current.estimatedNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                      }`}
                    >
                      {formatCurrency(current.estimatedNetProfit)}
                    </td>
                    <td className="py-3 px-4 text-right font-extrabold font-mono tabular-nums text-slate-800">
                      {current.estimatedNetMarginPercent !== null
                        ? `${current.estimatedNetMarginPercent.toFixed(1)}%`
                        : 'N/A'}
                    </td>
                    <td className="py-3 px-4 text-right font-semibold font-mono tabular-nums text-slate-600">
                      {formatCurrency(previous.estimatedNetProfit)}
                    </td>
                    <td
                      className={`py-3 px-5 text-right font-bold font-mono tabular-nums ${
                        deltas.estimatedNetProfit.diffValue >= 0 ? 'text-emerald-700' : 'text-rose-700'
                      }`}
                    >
                      {formatSignedCurrency(deltas.estimatedNetProfit.diffValue)} (
                      {formatSignedPercent(deltas.estimatedNetProfit.diffPercent)})
                    </td>
                  </tr>

                  {/* Linha complementar: Margem Líquida Estimada */}
                  <tr className="bg-slate-50/60 border-t border-slate-200">
                    <td className="py-2 px-5 font-bold text-slate-700">
                      Margem Líquida Estimada (% sobre Faturamento Líquido)
                    </td>
                    <td className="py-2 px-4 text-right font-bold font-mono tabular-nums text-slate-800">
                      {current.estimatedNetMarginPercent !== null
                        ? `${current.estimatedNetMarginPercent.toFixed(1)}%`
                        : 'N/A'}
                    </td>
                    <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-400">
                      —
                    </td>
                    <td className="py-2 px-4 text-right font-mono tabular-nums text-slate-500">
                      {previous.estimatedNetMarginPercent !== null
                        ? `${previous.estimatedNetMarginPercent.toFixed(1)}%`
                        : 'N/A'}
                    </td>
                    <td className="py-2 px-5 text-right font-mono tabular-nums text-slate-600">
                      {deltas.estimatedNetMarginPoints !== null
                        ? `${deltas.estimatedNetMarginPoints >= 0 ? '+' : ''}${deltas.estimatedNetMarginPoints.toFixed(1)} p.p.`
                        : 'N/A'}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Detalhamento das Despesas Fixas Apropriadas (por Categoria e por Despesa) */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Por Categoria */}
            <div className="lg:col-span-5 bg-white rounded-xl border border-slate-200 shadow-2xs p-4 sm:p-5 space-y-3">
              <div className="flex items-center justify-between border-b border-slate-100 pb-2.5">
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
                  <Layers size={14} className="text-indigo-600" />
                  <span>Despesas Fixas por Categoria</span>
                </h3>
                <span className="text-xs font-mono font-bold text-slate-700 tabular-nums">
                  {formatCurrency(current.accruedFixedExpenses)}
                </span>
              </div>

              {current.byCategory.filter((c) => c.accruedAmount > 0).length === 0 ? (
                <div className="py-6 text-center space-y-2">
                  <p className="text-xs text-slate-500">
                    Nenhuma despesa fixa vigente apropriada neste período.
                  </p>
                  <button
                    type="button"
                    onClick={() => setActiveTab('despesas')}
                    className="text-xs font-bold text-indigo-600 hover:underline cursor-pointer"
                  >
                    Cadastrar despesas fixas gerenciais
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  {current.byCategory
                    .filter((cat) => cat.accruedAmount > 0)
                    .map((cat) => (
                      <div key={cat.category} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-semibold text-slate-800">
                            {cat.categoryLabel}{' '}
                            <span className="text-slate-400 font-normal">({cat.expensesCount})</span>
                          </span>
                          <span className="font-mono font-bold text-slate-900 tabular-nums">
                            {formatCurrency(cat.accruedAmount)}{' '}
                            <span className="text-[10.5px] font-normal text-slate-500">
                              ({cat.shareOfFixedPercent.toFixed(1)}%)
                            </span>
                          </span>
                        </div>
                        <div className="h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-indigo-600 rounded-full"
                            style={{ width: `${Math.min(100, Math.max(2, cat.shareOfFixedPercent))}%` }}
                          />
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>

            {/* Por Despesa Individual */}
            <div className="lg:col-span-7 bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
              <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
                  <Receipt size={14} className="text-indigo-600" />
                  <span>Detalhamento por Despesa Apropriada</span>
                </h3>
                <button
                  type="button"
                  onClick={() => setActiveTab('despesas')}
                  className="text-xs font-bold text-indigo-600 hover:text-indigo-800 cursor-pointer"
                >
                  Gerenciar cadastro
                </button>
              </div>

              {current.byExpense.filter((e) => e.accruedAmount > 0).length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  Não há despesas fixas com vigência ativa dentro do intervalo consultado.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[10.5px] uppercase text-slate-500">
                        <th className="text-left font-bold py-2 px-4">Despesa / Unidade</th>
                        <th className="text-right font-bold py-2 px-3">Dias</th>
                        <th className="text-right font-bold py-2 px-3">Valor/Dia</th>
                        <th className="text-right font-bold py-2 px-4">Apropriado</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {accruedExpensesList.map((item) => {
                        const averageDailyRate =
                          item.activeDaysInPeriod > 0
                            ? item.accruedAmount / item.activeDaysInPeriod
                            : 0;
                        const sourceExpense = expenseById.get(item.expenseId);
                        const isPartialInPeriod =
                          item.activeDaysInPeriod < current.range.daysCount;
                        return (
                          <tr key={item.expenseId} className="hover:bg-slate-50/50">
                            <td className="py-2.5 px-4">
                              <div className="font-semibold text-slate-800">{item.description}</div>
                              <div className="text-[10.5px] text-slate-500">
                                {item.categoryLabel} · {companyNameById.get(item.companyId) || item.companyId}
                                {isPartialInPeriod && sourceExpense && (
                                  <span className="text-amber-700 font-semibold">
                                    {' '}
                                    · início {formatDateBr(sourceExpense.startDate)}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td
                              className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                                isPartialInPeriod
                                  ? 'text-amber-700 font-bold'
                                  : 'text-slate-600'
                              }`}
                              title={
                                isPartialInPeriod && sourceExpense
                                  ? `Vigência a partir de ${formatDateBr(sourceExpense.startDate)} (${item.activeDaysInPeriod} de ${current.range.daysCount} dias do período)`
                                  : `${item.activeDaysInPeriod} dias apropriados no período`
                              }
                            >
                              {isPartialInPeriod
                                ? `${item.activeDaysInPeriod}/${current.range.daysCount}`
                                : item.activeDaysInPeriod}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600">
                              {formatCurrency(averageDailyRate)}
                            </td>
                            <td className="py-2.5 px-4 text-right font-mono font-bold tabular-nums text-slate-900">
                              {formatCurrency(item.accruedAmount)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-slate-50/80 border-t border-slate-200 font-bold text-slate-800">
                        <td className="py-2.5 px-4">
                          Total Apropriado ({current.range.daysCount}{' '}
                          {current.range.daysCount === 1 ? 'dia' : 'dias'})
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-600">
                          {current.range.daysCount}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700">
                          {formatCurrency(activeDailyRateTotal)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono font-black tabular-nums text-slate-900">
                          {formatCurrency(current.accruedFixedExpenses)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              )}
            </div>
          </div>

          {/* Visão Multi-Unidade quando Consolidado estiver ativo */}
          {companyBreakdownRows.length > 0 && (
            <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
              <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
                <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-800 flex items-center gap-1.5">
                  <Building2 size={14} className="text-indigo-600" />
                  <span>Composição por Unidade (Matriz e Filiais)</span>
                </h3>
                <span className="text-[11px] text-slate-500">
                  Isolamento rigoroso por unidade · Soma = Consolidado
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[10.5px] uppercase text-slate-500">
                      <th className="text-left font-bold py-2 px-5">Unidade</th>
                      <th className="text-right font-bold py-2 px-4">Fat. Líquido</th>
                      <th className="text-right font-bold py-2 px-4">Lucro Bruto</th>
                      <th className="text-right font-bold py-2 px-4">Desp. Fixas</th>
                      <th className="text-right font-bold py-2 px-5">Lucro Líq. Est.</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {companyBreakdownRows.map(({ company, result }) => (
                      <tr key={company.id} className="hover:bg-slate-50/40">
                        <td className="py-2.5 px-5 font-semibold text-slate-800">
                          {company.tradeName || company.name}{' '}
                          <span className="text-slate-400 font-normal">
                            ({company.type === 'matriz' ? 'Matriz' : 'Filial'})
                          </span>
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-800">
                          {formatCurrency(result.netRevenue)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-800">
                          {formatCurrency(result.grossProfit)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                          {formatCurrency(result.accruedFixedExpenses)}
                        </td>
                        <td
                          className={`py-2.5 px-5 text-right font-mono font-bold tabular-nums ${
                            result.estimatedNetProfit >= 0 ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          {formatCurrency(result.estimatedNetProfit)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ================================================================= */}
      {/* ABA 2: CADASTRO INDEPENDENTE DE DESPESAS FIXAS GERENCIAIS         */}
      {/* ================================================================= */}
      {activeTab === 'despesas' && (
        <div className="space-y-4">
          {/* Aviso claro de separação financeira */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 flex items-start gap-3 text-xs text-slate-700">
            <Info size={16} className="text-indigo-600 shrink-0 mt-0.5" />
            <div>
              <strong className="text-slate-900">Cadastro exclusivamente gerencial:</strong> as despesas fixas registradas aqui
              servem apenas para apuração do <strong>Lucro Líquido Estimado</strong> por competência.{' '}
              <strong>Não geram, alteram ou importam lançamentos em Contas a Pagar, Contas a Receber, Caixa ou Estoque</strong> e nunca provocam desconto em duplicidade caso a mesma despesa também conste em Contas a Pagar.
            </div>
          </div>

          {/* Barra de ações e filtros */}
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div className="flex items-center flex-wrap gap-2 flex-1">
              <div className="relative flex-1 min-w-[200px] max-w-xs">
                <Search size={14} className="text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Buscar por descrição, categoria ou observação..."
                  className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-200 rounded-lg focus:outline-hidden focus:border-indigo-500"
                />
              </div>

              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-700 font-medium cursor-pointer"
              >
                <option value="todas">Todas as Categorias</option>
                {FIXED_EXPENSE_CATEGORIES.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.label}
                  </option>
                ))}
              </select>

              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'todos' | 'ativo' | 'inativo')}
                className="text-xs border border-slate-200 rounded-lg px-2.5 py-1.5 bg-white text-slate-700 font-medium cursor-pointer"
              >
                <option value="todos">Todos os Status</option>
                <option value="ativo">Somente Ativas</option>
                <option value="inativo">Somente Inativas</option>
              </select>
            </div>

            <div className="flex items-center gap-3">
              <div className="text-right hidden sm:block">
                <div className="text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
                  Base Mensal Ativa
                </div>
                <div className="text-sm font-black font-mono tabular-nums text-slate-900">
                  {formatCurrency(activeMonthlyEquivalentTotal)}
                </div>
              </div>
              <button
                type="button"
                onClick={openCreateModal}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold shadow-2xs transition-colors cursor-pointer"
              >
                <Plus size={15} />
                <span>Nova Despesa Fixa</span>
              </button>
            </div>
          </div>

          {/* Tabela de Despesas Fixas */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden">
            {filteredExpenses.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <p className="text-sm font-bold text-slate-700">
                  Nenhuma despesa fixa gerencial encontrada
                </p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Cadastre despesas fixas mensais ou anuais (como aluguel, energia, internet, salários, contabilidade) para compor o Resultado Operacional Estimado por competência.
                </p>
                <button
                  type="button"
                  onClick={openCreateModal}
                  className="mt-2 inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold cursor-pointer"
                >
                  <Plus size={14} />
                  <span>Cadastrar primeira despesa fixa</span>
                </button>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[10.5px] uppercase text-slate-500">
                      <th className="text-left font-bold py-2.5 px-4">Descrição</th>
                      <th className="text-left font-bold py-2.5 px-3">Categoria</th>
                      <th className="text-left font-bold py-2.5 px-3">Unidade</th>
                      <th className="text-right font-bold py-2.5 px-3">Valor / Periodicidade</th>
                      <th className="text-left font-bold py-2.5 px-3">Vigência</th>
                      <th className="text-center font-bold py-2.5 px-3">Status</th>
                      <th className="text-right font-bold py-2.5 px-4">Ações</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredExpenses.map((exp) => {
                      const monthlyEq = getMonthlyEquivalentAmount(exp.amount, exp.periodicity);
                      const historyCount = exp.valueHistory?.length || 1;
                      return (
                        <tr
                          key={exp.id}
                          className={`hover:bg-slate-50/50 ${exp.status === 'inativo' ? 'opacity-65' : ''}`}
                        >
                          <td className="py-3 px-4">
                            <div className="font-bold text-slate-900">{exp.description}</div>
                            {exp.notes && (
                              <div className="text-[11px] text-slate-500 truncate max-w-xs" title={exp.notes}>
                                {exp.notes}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 text-slate-700">
                            {getFixedExpenseCategoryLabel(exp.category)}
                          </td>
                          <td className="py-3 px-3 text-slate-600">
                            {companyNameById.get(exp.companyId) || exp.companyId}
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums">
                            <div className="font-bold text-slate-900">
                              {formatCurrency(exp.amount)}{' '}
                              <span className="text-[10.5px] font-sans font-semibold text-slate-500">
                                /{exp.periodicity === 'anual' ? 'ano' : 'mês'}
                              </span>
                            </div>
                            {exp.periodicity === 'anual' && (
                              <div className="text-[10.5px] text-slate-500">
                                Eq. {formatCurrency(monthlyEq)}/mês
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 text-slate-600 font-mono text-[11px]">
                            <div>Início: {formatDateBr(exp.startDate)}</div>
                            {exp.endDate ? (
                              <div>Fim: {formatDateBr(exp.endDate)}</div>
                            ) : exp.status === 'inativo' && exp.inactiveFrom ? (
                              <div className="text-rose-600">Inativa desde: {formatDateBr(exp.inactiveFrom)}</div>
                            ) : (
                              <div className="text-slate-400 font-sans">Vigência contínua</div>
                            )}
                          </td>
                          <td className="py-3 px-3 text-center">
                            <span
                              className={`inline-block px-2 py-0.5 rounded-md text-[10.5px] font-bold border ${
                                exp.status === 'ativo'
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                  : 'bg-slate-100 text-slate-600 border-slate-200'
                              }`}
                            >
                              {exp.status === 'ativo' ? 'Ativa' : 'Inativa'}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => setHistoryExpense(exp)}
                                title="Ver histórico de valores"
                                className="p-1.5 rounded-md text-slate-500 hover:text-indigo-700 hover:bg-indigo-50 cursor-pointer flex items-center gap-0.5"
                              >
                                <History size={14} />
                                {historyCount > 1 && (
                                  <span className="text-[10px] font-bold">{historyCount}</span>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditModal(exp)}
                                title="Editar despesa fixa"
                                className="p-1.5 rounded-md text-slate-500 hover:text-blue-700 hover:bg-blue-50 cursor-pointer"
                              >
                                <Edit2 size={14} />
                              </button>
                              {exp.status === 'ativo' ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setInactivateTarget(exp);
                                    setInactivateDate(todayIso);
                                  }}
                                  title="Inativar despesa preservando períodos anteriores"
                                  className="p-1.5 rounded-md text-slate-500 hover:text-rose-700 hover:bg-rose-50 cursor-pointer"
                                >
                                  <Power size={14} />
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleReactivate(exp)}
                                  title="Reativar despesa fixa"
                                  className="p-1.5 rounded-md text-slate-500 hover:text-emerald-700 hover:bg-emerald-50 cursor-pointer"
                                >
                                  <RotateCcw size={14} />
                                </button>
                              )}
                            </div>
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

      {/* ================================================================= */}
      {/* MODAL: CRIAR / EDITAR DESPESA FIXA GERENCIAL                      */}
      {/* ================================================================= */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">
                  {editingExpense ? 'Editar Despesa Fixa Gerencial' : 'Nova Despesa Fixa Gerencial'}
                </h3>
                <p className="text-[11px] text-slate-500">
                  Uso exclusivo no cálculo de Resultado Operacional Estimado por competência.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsFormOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveExpense} className="p-5 space-y-3.5 text-xs">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Descrição *</label>
                <input
                  type="text"
                  required
                  value={formState.description}
                  onChange={(e) => setFormState((s) => ({ ...s, description: e.target.value }))}
                  placeholder="Ex.: Aluguel da Loja Matriz, Energia Elétrica, Contabilidade"
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg focus:outline-hidden focus:border-indigo-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Categoria *</label>
                  <select
                    value={formState.category}
                    onChange={(e) =>
                      setFormState((s) => ({ ...s, category: e.target.value as FixedExpenseCategory }))
                    }
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-white focus:outline-hidden focus:border-indigo-500"
                  >
                    {FIXED_EXPENSE_CATEGORIES.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Empresa / Unidade *</label>
                  <select
                    value={formState.companyId}
                    onChange={(e) => setFormState((s) => ({ ...s, companyId: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-white focus:outline-hidden focus:border-indigo-500"
                  >
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.tradeName || c.name} ({c.type === 'matriz' ? 'Matriz' : 'Filial'})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Periodicidade *</label>
                  <select
                    value={formState.periodicity}
                    onChange={(e) =>
                      setFormState((s) => ({
                        ...s,
                        periodicity: e.target.value as FixedExpensePeriodicity,
                      }))
                    }
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-white focus:outline-hidden focus:border-indigo-500"
                  >
                    <option value="mensal">Mensal (valor / dias reais do mês)</option>
                    <option value="anual">Anual ((valor / 12) / dias reais do mês)</option>
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    Valor ({formState.periodicity === 'anual' ? 'Anual' : 'Mensal'}) R$ *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={formState.amount}
                    onChange={(e) => setFormState((s) => ({ ...s, amount: e.target.value }))}
                    placeholder="0,00"
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg font-mono focus:outline-hidden focus:border-indigo-500"
                  />
                </div>
              </div>

              {/* Escolha explícita na edição: Corrigir valor original vs Registrar reajuste de preço */}
              {editingExpense && (isEditingCurrentValueChanged || editingHasSubsequentAdjustments || formState.valueChangeMode !== '') && (
                <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[11px] font-extrabold text-slate-900 flex items-center gap-1.5">
                      <History size={14} className="text-indigo-600 shrink-0" />
                      <span>Como aplicar a alteração de valor?</span>
                    </div>
                    {isEditingCurrentValueChanged && !formState.valueChangeMode && (
                      <span className="text-[10px] font-bold text-amber-800 bg-amber-100 border border-amber-200 px-2 py-0.5 rounded-md">
                        Escolha obrigatória
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {/* OPÇÃO A: Corrigir valor do lançamento original */}
                    <button
                      type="button"
                      onClick={() =>
                        setFormState((s) => ({
                          ...s,
                          valueChangeMode: 'correct_original',
                          ...(editingHasSubsequentAdjustments
                            ? {
                                amount: String(editingExpense.amount),
                                periodicity: editingExpense.periodicity,
                              }
                            : {}),
                        }))
                      }
                      className={`text-left p-2.5 rounded-xl border transition-all cursor-pointer ${
                        formState.valueChangeMode === 'correct_original'
                          ? 'bg-emerald-50/80 border-emerald-500 ring-1 ring-emerald-500/40'
                          : 'bg-white border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                            formState.valueChangeMode === 'correct_original'
                              ? 'border-emerald-600 bg-emerald-600'
                              : 'border-slate-300 bg-white'
                          }`}
                        >
                          {formState.valueChangeMode === 'correct_original' && (
                            <span className="w-1.5 h-1.5 rounded-full bg-white" />
                          )}
                        </span>
                        <span className="text-[11px] font-extrabold text-slate-900">
                          Corrigir valor do lançamento original
                        </span>
                      </div>
                      <p className="text-[10.5px] text-slate-600 mt-1.5 leading-snug">
                        Para erro de digitação no cadastro inicial. Substitui{' '}
                        <strong>
                          {formatCurrency(editingOriginalEntry?.amount ?? editingExpense.amount)}
                        </strong>{' '}
                        desde <strong>{formatDateBr(formState.startDate)}</strong> sem criar reajuste no histórico
                        {editingHasSubsequentAdjustments
                          ? ' (preservando os reajustes posteriores).'
                          : '.'}
                      </p>
                    </button>

                    {/* OPÇÃO B: Registrar reajuste de preço */}
                    <button
                      type="button"
                      onClick={() =>
                        setFormState((s) => ({
                          ...s,
                          valueChangeMode: 'register_adjustment',
                        }))
                      }
                      className={`text-left p-2.5 rounded-xl border transition-all cursor-pointer ${
                        formState.valueChangeMode === 'register_adjustment'
                          ? 'bg-indigo-50/80 border-indigo-500 ring-1 ring-indigo-500/40'
                          : 'bg-white border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className={`w-3.5 h-3.5 rounded-full border flex items-center justify-center shrink-0 ${
                            formState.valueChangeMode === 'register_adjustment'
                              ? 'border-indigo-600 bg-indigo-600'
                              : 'border-slate-300 bg-white'
                          }`}
                        >
                          {formState.valueChangeMode === 'register_adjustment' && (
                            <span className="w-1.5 h-1.5 rounded-full bg-white" />
                          )}
                        </span>
                        <span className="text-[11px] font-extrabold text-slate-900">
                          Registrar reajuste de preço
                        </span>
                      </div>
                      <p className="text-[10.5px] text-slate-600 mt-1.5 leading-snug">
                        Para aumento ou redução real do custo. Mantém{' '}
                        <strong>{formatCurrency(editingExpense.amount)}</strong> no histórico anterior e aplica o novo valor a partir da data abaixo.
                      </p>
                    </button>
                  </div>

                  {/* Detalhe OPÇÃO A quando já existem reajustes legítimos posteriores */}
                  {formState.valueChangeMode === 'correct_original' && editingHasSubsequentAdjustments && editingOriginalEntry && (
                    <div className="p-3 rounded-lg bg-emerald-50/70 border border-emerald-200 space-y-2">
                      <p className="text-[10.5px] text-emerald-900 leading-relaxed">
                        <strong>Vigência original:</strong> {formatDateBr(editingOriginalEntry.effectiveFrom)} até{' '}
                        {editingOriginalEntry.effectiveTo ? formatDateBr(editingOriginalEntry.effectiveTo) : 'atual'}. Os{' '}
                        <strong>{editingSortedHistory.length - 1}</strong>{' '}
                        {editingSortedHistory.length - 1 === 1
                          ? 'reajuste posterior permanecerá'
                          : 'reajustes posteriores permanecerão'}{' '}
                        intactos (valor vigente atual: <strong>{formatCurrency(editingExpense.amount)}</strong>).
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-bold text-emerald-900 mb-1">
                            Periodicidade original *
                          </label>
                          <select
                            value={formState.originalPeriodicity}
                            onChange={(e) =>
                              setFormState((s) => ({
                                ...s,
                                originalPeriodicity: e.target.value as FixedExpensePeriodicity,
                              }))
                            }
                            className="w-full px-2.5 py-1.5 border border-emerald-300 bg-white rounded-lg text-xs"
                          >
                            <option value="mensal">Mensal</option>
                            <option value="anual">Anual</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-emerald-900 mb-1">
                            Valor original corrigido (R$) *
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            required
                            value={formState.originalAmount}
                            onChange={(e) =>
                              setFormState((s) => ({ ...s, originalAmount: e.target.value }))
                            }
                            className="w-full px-2.5 py-1.5 border border-emerald-300 bg-white rounded-lg text-xs font-mono"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Detalhe OPÇÃO B: Campos de vigência e motivo do reajuste */}
                  {formState.valueChangeMode === 'register_adjustment' && (
                    <div className="p-3 rounded-lg bg-indigo-50/70 border border-indigo-200 space-y-2">
                      <p className="text-[10.5px] text-indigo-800 leading-relaxed">
                        O valor anterior ({formatCurrency(editingExpense.amount)} / {editingExpense.periodicity}) será preservado até a véspera da data abaixo, sem alterar cálculos de períodos passados.
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-bold text-indigo-900 mb-1">
                            Novo valor válido a partir de *
                          </label>
                          <input
                            type="date"
                            required
                            min={formState.startDate}
                            value={formState.valueChangeEffectiveFrom}
                            onChange={(e) =>
                              setFormState((s) => ({ ...s, valueChangeEffectiveFrom: e.target.value }))
                            }
                            className="w-full px-2.5 py-1.5 border border-indigo-300 bg-white rounded-lg text-xs"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-indigo-900 mb-1">
                            Motivo / Observação (opcional)
                          </label>
                          <input
                            type="text"
                            value={formState.valueChangeNote}
                            onChange={(e) =>
                              setFormState((s) => ({ ...s, valueChangeNote: e.target.value }))
                            }
                            placeholder="Ex.: Reajuste anual contrato"
                            className="w-full px-2.5 py-1.5 border border-indigo-300 bg-white rounded-lg text-xs"
                          />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Data de Início *</label>
                  <input
                    type="date"
                    required
                    value={formState.startDate}
                    onChange={(e) => setFormState((s) => ({ ...s, startDate: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg focus:outline-hidden focus:border-indigo-500"
                  />
                  <p className="text-[10.5px] text-slate-500 mt-1 leading-snug">
                    A apropriação diária inicia nesta data (padrão: 1º dia do mês para acumular todos os dias decorridos).
                  </p>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1">Data de Término (opcional)</label>
                  <input
                    type="date"
                    min={formState.startDate}
                    value={formState.endDate}
                    onChange={(e) => setFormState((s) => ({ ...s, endDate: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg focus:outline-hidden focus:border-indigo-500"
                  />
                  {Number.isFinite(parsedFormAmount) && parsedFormAmount > 0 && formState.startDate.length >= 7 && (() => {
                    const [yStr, mStr] = formState.startDate.split('-');
                    const y = Number(yStr);
                    const m = Number(mStr);
                    if (!y || !m) return null;
                    const days = getDaysInMonth(y, m);
                    const monthlyEq = getMonthlyEquivalentAmount(parsedFormAmount, formState.periodicity);
                    const daily = monthlyEq / days;
                    return (
                      <p className="text-[10.5px] text-indigo-700 font-mono tabular-nums mt-1">
                        Rateio em {String(m).padStart(2, '0')}/{y} ({days} dias):{' '}
                        <strong>{formatCurrency(daily)}/dia</strong>
                      </p>
                    );
                  })()}
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">Observações</label>
                <textarea
                  rows={2}
                  value={formState.notes}
                  onChange={(e) => setFormState((s) => ({ ...s, notes: e.target.value }))}
                  placeholder="Detalhes contratuais ou gerenciais (opcional)..."
                  className="w-full px-3 py-2 border border-slate-200 rounded-lg focus:outline-hidden focus:border-indigo-500"
                />
              </div>

              <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setIsFormOpen(false)}
                  className="px-4 py-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 font-bold cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold shadow-2xs cursor-pointer inline-flex items-center gap-1.5"
                >
                  <CheckCircle2 size={14} />
                  <span>{editingExpense ? 'Salvar Alterações' : 'Cadastrar Despesa'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL: HISTÓRICO DE VALORES                                       */}
      {/* ================================================================= */}
      {historyExpense && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">
                  Histórico de Valores — {historyExpense.description}
                </h3>
                <p className="text-[11px] text-slate-500">
                  Alterações de valor aplicam-se somente a partir da respectiva data de vigência.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setHistoryExpense(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="p-4 max-h-96 overflow-y-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[10.5px] uppercase text-slate-500">
                    <th className="text-left font-bold py-2 px-3">Vigência</th>
                    <th className="text-right font-bold py-2 px-3">Valor</th>
                    <th className="text-left font-bold py-2 px-3">Registro</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(historyExpense.valueHistory || []).map((entry) => (
                    <tr key={entry.id}>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-slate-700">
                        {formatDateBr(entry.effectiveFrom)} até{' '}
                        {entry.effectiveTo ? formatDateBr(entry.effectiveTo) : 'atual'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold tabular-nums text-slate-900">
                        {formatCurrency(entry.amount)}/{entry.periodicity === 'anual' ? 'ano' : 'mês'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">
                        <div className="font-medium text-slate-800">{entry.note || entry.notes || 'Atualização'}</div>
                        {(entry.changedByUserName || entry.createdBy) && (
                          <div className="text-[10.5px] text-slate-400">
                            {entry.changedByUserName || entry.createdBy}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL: INATIVAR DESPESA FIXA                                      */}
      {/* ================================================================= */}
      {inactivateTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-md p-5 space-y-4 text-xs">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">Inativar Despesa Fixa</h3>
                <p className="text-slate-500 mt-0.5">{inactivateTarget.description}</p>
              </div>
              <button
                type="button"
                onClick={() => setInactivateTarget(null)}
                className="p-1 rounded-lg text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
            <p className="text-slate-600 leading-relaxed">
              A inativação interrompe a apropriação diária a partir da data informada abaixo, preservando integralmente o histórico e os resultados de períodos anteriores.
            </p>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Inativar a partir de</label>
              <input
                type="date"
                value={inactivateDate}
                onChange={(e) => setInactivateDate(e.target.value)}
                className="w-full px-3 py-2 border border-slate-200 rounded-lg"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setInactivateTarget(null)}
                className="px-3.5 py-2 rounded-lg border border-slate-200 text-slate-600 font-bold cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirmInactivate}
                className="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer"
              >
                Confirmar Inativação
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
