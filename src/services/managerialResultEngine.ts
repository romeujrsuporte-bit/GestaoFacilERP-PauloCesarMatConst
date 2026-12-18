/**
 * Motor de Apropriação por Competência de Despesas Fixas e Apuração do
 * Resultado Operacional Estimado (Gerencial) — Gestão Fácil ERP.
 *
 * Princípios obrigatórios:
 * 1) Cadastro de despesas fixas é estritamente gerencial: nunca lê, cria ou altera
 *    Contas a Pagar, Contas a Receber, Fluxo de Caixa ou Estoque.
 * 2) Apropriação diária por dias corridos reais do mês (28, 29 em anos bissextos, 30 e 31).
 *    - Mensal: VALOR DIÁRIO = VALOR MENSAL / DIAS REAIS DO MÊS.
 *    - Anual:  VALOR DIÁRIO = (VALOR ANUAL / 12) / DIAS REAIS DO MÊS.
 * 3) Preservação de histórico: alterações de valores aplicam-se a partir de `effectiveFrom`,
 *    sem alterar retroativamente períodos anteriores.
 * 4) Precisão decimal integral durante todos os cálculos; arredondamento apenas na apresentação.
 * 5) Zero duplicidade: descontos, devoluções, taxas de cartão/pagamento e comissões são
 *    computados uma única vez a partir das fontes oficiais (pedidos, devoluções, meios de pagamento, vendedores).
 * 6) Isolamento rigoroso Matriz x Filial (e consolidação limpa quando companyFilter === 'todas').
 */

import {
  Company,
  FixedExpenseAccrualSummarySegment,
  FixedExpenseCategory,
  FixedExpenseValueHistoryEntry,
  ManagerialFixedExpense,
  Order,
  PaymentMethodRecord,
  Product,
  SalesReturn,
  User,
} from '../types';
import { isBillableSaleOrder } from '../utils/orderUtils';

export const FIXED_EXPENSE_CATEGORIES: Array<{
  id: FixedExpenseCategory;
  label: string;
}> = [
  { id: 'aluguel', label: 'Aluguel' },
  { id: 'agua', label: 'Água' },
  { id: 'energia_eletrica', label: 'Energia elétrica' },
  { id: 'internet', label: 'Internet' },
  { id: 'telefone', label: 'Telefone' },
  { id: 'salarios_encargos', label: 'Salários e encargos' },
  { id: 'contabilidade', label: 'Contabilidade' },
  { id: 'sistemas_softwares', label: 'Sistemas e softwares' },
  { id: 'servicos_contratados', label: 'Serviços contratados' },
  { id: 'manutencao', label: 'Manutenção' },
  { id: 'seguros', label: 'Seguros' },
  { id: 'outras_despesas_fixas', label: 'Outras despesas fixas' },
];

export function getFixedExpenseCategoryLabel(category: FixedExpenseCategory): string {
  return FIXED_EXPENSE_CATEGORIES.find((c) => c.id === category)?.label || 'Outras despesas fixas';
}

export type ManagerialPeriodMode = 'dia' | 'semana' | 'mes';

export interface ResolvedPeriodRange {
  mode: ManagerialPeriodMode;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  label: string;
  daysCount: number;
  isPartialCurrentMonth: boolean;
  spansTwoMonths: boolean;
  comparisonStartDate: string;
  comparisonEndDate: string;
  comparisonLabel: string;
}

export interface FixedExpenseAccrualBreakdownItem {
  expenseId: string;
  companyId: string;
  companyName: string;
  description: string;
  category: FixedExpenseCategory;
  categoryLabel: string;
  periodicity: 'mensal' | 'anual';
  currentAmount: number;
  monthlyEquivalent: number;
  status: 'ativo' | 'inativo';
  activeDaysInPeriod: number;
  accruedAmount: number; // precisão decimal integral
  shareOfFixedPercent: number;
  shareOfNetRevenuePercent: number;
  dailyRatesSummary: Array<{
    monthKey: string; // YYYY-MM
    daysInMonth: number;
    daysAccrued: number;
    dailyRate: number;
    subtotal: number;
  }>;
}

export interface FixedExpenseCategoryBreakdownItem {
  category: FixedExpenseCategory;
  categoryLabel: string;
  expensesCount: number;
  monthlyEquivalentTotal: number;
  accruedAmount: number;
  shareOfFixedPercent: number;
  shareOfNetRevenuePercent: number;
}

export interface PeriodComparisonDelta {
  current: number;
  previous: number;
  diffValue: number;
  diffPercent: number | null; // null quando base anterior é zero/inválida
}

export interface ManagerialOperatingResult {
  range: ResolvedPeriodRange;
  companyFilter: string; // 'todas' | companyId
  salesCount: number;
  returnsCount: number;
  // 1. Receita
  grossRevenue: number;
  commercialDiscounts: number;
  salesReturnsDeduction: number;
  totalDeductions: number;
  netRevenue: number;
  // 2. Custos e Lucro Bruto
  grossCmv: number;
  cmvReversedByReturns: number;
  cmv: number;
  grossProfit: number;
  grossMarginPercent: number;
  // 3. Despesas Variáveis Aplicáveis (sem duplicidade com Contas a Pagar)
  paymentMethodFees: number;
  salesCommissions: number;
  variableExpenses: number;
  // 4. Despesas Fixas Apropriadas por Competência (cadastro gerencial independente)
  accruedFixedExpenses: number;
  fixedExpensesDailyAverage: number;
  // 5. Lucro Líquido Estimado & Margem Líquida Estimada (Gerencial)
  estimatedNetProfit: number;
  /** null quando Faturamento Líquido == 0 (evita divisão por zero; exibir "N/A") */
  estimatedNetMarginPercent: number | null;
  /** Aliases retrocompatíveis sincronizados com estimatedNetProfit / estimatedNetMarginPercent */
  estimatedOperatingResult: number;
  estimatedOperatingMarginPercent: number | null;
  // Detalhamentos
  byCategory: FixedExpenseCategoryBreakdownItem[];
  byExpense: FixedExpenseAccrualBreakdownItem[];
}

export interface ManagerialOperatingResultWithComparison {
  current: ManagerialOperatingResult;
  previous: ManagerialOperatingResult;
  comparison: {
    grossRevenue: PeriodComparisonDelta;
    netRevenue: PeriodComparisonDelta;
    cmv: PeriodComparisonDelta;
    grossProfit: PeriodComparisonDelta;
    variableExpenses: PeriodComparisonDelta;
    accruedFixedExpenses: PeriodComparisonDelta;
    estimatedNetProfit: PeriodComparisonDelta;
    estimatedNetMarginPoints: number | null; // variação em pontos percentuais (p.p.) ou null quando N/A
    estimatedOperatingResult: PeriodComparisonDelta;
    estimatedOperatingMarginPoints: number | null; // variação em pontos percentuais (p.p.) ou null quando N/A
  };
}

// =========================================================================
// UTILITÁRIOS DE CALENDÁRIO UTC (IMUNE A FUSO HORÁRIO / HORÁRIO DE VERÃO)
// =========================================================================

export function parseIsoDateParts(dateIso: string): { year: number; month: number; day: number } {
  const clean = (dateIso || '').slice(0, 10);
  const [yStr, mStr, dStr] = clean.split('-');
  const year = Number(yStr) || new Date().getFullYear();
  const month = Math.min(12, Math.max(1, Number(mStr) || 1));
  const day = Math.min(31, Math.max(1, Number(dStr) || 1));
  return { year, month, day };
}

export function formatIsoDateUTC(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatDatePtBr(dateIso: string): string {
  const { year, month, day } = parseIsoDateParts(dateIso);
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Retorna a quantidade real de dias corridos do mês (28, 29, 30 ou 31),
 * tratando automaticamente anos bissextos.
 */
export function getDaysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function addDaysIso(dateIso: string, deltaDays: number): string {
  const { year, month, day } = parseIsoDateParts(dateIso);
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatIsoDateUTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function enumerateDatesInclusive(startDateIso: string, endDateIso: string): string[] {
  if (!startDateIso || !endDateIso || startDateIso > endDateIso) return [];
  const dates: string[] = [];
  let cursor = startDateIso.slice(0, 10);
  const end = endDateIso.slice(0, 10);
  let safety = 0;
  while (cursor <= end && safety < 1500) {
    dates.push(cursor);
    cursor = addDaysIso(cursor, 1);
    safety += 1;
  }
  return dates;
}

/**
 * Calcula segunda-feira (início) e domingo (fim) da semana que contém `referenceDateIso`.
 */
export function getWeekBoundsMondayToSunday(referenceDateIso: string): {
  monday: string;
  sunday: string;
} {
  const { year, month, day } = parseIsoDateParts(referenceDateIso);
  const dt = new Date(Date.UTC(year, month - 1, day));
  const jsDay = dt.getUTCDay(); // 0 = Domingo, 1 = Segunda, ..., 6 = Sábado
  const offsetFromMonday = jsDay === 0 ? -6 : 1 - jsDay;
  const monday = addDaysIso(referenceDateIso, offsetFromMonday);
  const sunday = addDaysIso(monday, 6);
  return { monday, sunday };
}

const MONTH_NAMES_PT = [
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

export function resolveManagerialPeriodRange(params: {
  mode: ManagerialPeriodMode;
  dateIso: string; // usado em 'dia' e 'semana'
  month: number; // 1..12, usado em 'mes'
  year: number; // usado em 'mes'
  todayIso?: string; // data de referência (padrão: hoje)
}): ResolvedPeriodRange {
  const todayIso = (params.todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);

  if (params.mode === 'dia') {
    const day = params.dateIso.slice(0, 10);
    const prevDay = addDaysIso(day, -1);
    return {
      mode: 'dia',
      startDate: day,
      endDate: day,
      label: `Dia ${formatDatePtBr(day)}`,
      daysCount: 1,
      isPartialCurrentMonth: false,
      spansTwoMonths: false,
      comparisonStartDate: prevDay,
      comparisonEndDate: prevDay,
      comparisonLabel: `Dia anterior (${formatDatePtBr(prevDay)})`,
    };
  }

  if (params.mode === 'semana') {
    const { monday, sunday } = getWeekBoundsMondayToSunday(params.dateIso);
    const prevMonday = addDaysIso(monday, -7);
    const prevSunday = addDaysIso(sunday, -7);
    const spansTwoMonths = monday.slice(0, 7) !== sunday.slice(0, 7);
    return {
      mode: 'semana',
      startDate: monday,
      endDate: sunday,
      label: `Semana ${formatDatePtBr(monday)} a ${formatDatePtBr(sunday)}`,
      daysCount: 7,
      isPartialCurrentMonth: false,
      spansTwoMonths,
      comparisonStartDate: prevMonday,
      comparisonEndDate: prevSunday,
      comparisonLabel: `Semana anterior (${formatDatePtBr(prevMonday)} a ${formatDatePtBr(prevSunday)})`,
    };
  }

  // Modo 'mes'
  const year = params.year;
  const month = Math.min(12, Math.max(1, params.month));
  const lastDayOfMonth = getDaysInMonth(year, month);
  const startDate = formatIsoDateUTC(year, month, 1);
  const fullMonthEndDate = formatIsoDateUTC(year, month, lastDayOfMonth);

  const todayParts = parseIsoDateParts(todayIso);
  const isCurrentMonth = todayParts.year === year && todayParts.month === month;
  const isPartialCurrentMonth = isCurrentMonth && todayParts.day < lastDayOfMonth;
  const endDate = isCurrentMonth ? formatIsoDateUTC(year, month, Math.min(todayParts.day, lastDayOfMonth)) : fullMonthEndDate;
  const daysCount = enumerateDatesInclusive(startDate, endDate).length;

  // Período anterior equivalente (mês anterior, com mesma quantidade de dias transcorridos se o mês atual estiver em andamento)
  const prevMonthYear = month === 1 ? year - 1 : year;
  const prevMonthNum = month === 1 ? 12 : month - 1;
  const prevMonthLastDay = getDaysInMonth(prevMonthYear, prevMonthNum);
  const comparisonStartDate = formatIsoDateUTC(prevMonthYear, prevMonthNum, 1);
  const comparisonEndDay = isCurrentMonth
    ? Math.min(todayParts.day, prevMonthLastDay)
    : prevMonthLastDay;
  const comparisonEndDate = formatIsoDateUTC(prevMonthYear, prevMonthNum, comparisonEndDay);

  const monthName = MONTH_NAMES_PT[month - 1];
  const prevMonthName = MONTH_NAMES_PT[prevMonthNum - 1];

  return {
    mode: 'mes',
    startDate,
    endDate,
    label: isPartialCurrentMonth
      ? `${monthName}/${year} (até ${formatDatePtBr(endDate)})`
      : `${monthName}/${year}`,
    daysCount,
    isPartialCurrentMonth,
    spansTwoMonths: false,
    comparisonStartDate,
    comparisonEndDate,
    comparisonLabel: isPartialCurrentMonth
      ? `${prevMonthName}/${prevMonthYear} (${formatDatePtBr(comparisonStartDate)} a ${formatDatePtBr(comparisonEndDate)})`
      : `${prevMonthName}/${prevMonthYear}`,
  };
}

// =========================================================================
// MOTOR DE APROPRIAÇÃO DIÁRIA POR COMPETÊNCIA (HISTÓRICO DE VIGÊNCIAS)
// =========================================================================

/**
 * Retorna a faixa de valor vigente para uma despesa fixa em uma data específica `YYYY-MM-DD`,
 * respeitando início/término de vigência, inativação e histórico de reajustes sem retroatividade.
 */
export function getEffectiveFixedExpenseEntryForDate(
  expense: ManagerialFixedExpense,
  dateIso: string
): Pick<FixedExpenseValueHistoryEntry, 'amount' | 'periodicity' | 'effectiveFrom'> | null {
  const day = dateIso.slice(0, 10);
  const start = (expense.startDate || '').slice(0, 10);
  if (!start || day < start) return null;

  const end = expense.endDate ? expense.endDate.slice(0, 10) : '';
  if (end && day > end) return null;

  if (expense.status === 'inativo') {
    if (end) {
      // Se há data final explícita, respeita a vigência histórica até endDate
      if (day > end) return null;
    } else if (expense.inactiveFrom) {
      // Se foi inativada sem endDate, preserva dias anteriores à inativação e cessa a partir de inactiveFrom
      if (day >= expense.inactiveFrom.slice(0, 10)) return null;
    } else {
      return null;
    }
  }

  const history = Array.isArray(expense.valueHistory) ? expense.valueHistory : [];
  if (history.length > 0) {
    // Seleciona a entrada com maior effectiveFrom <= day (desempate por createdAt DESC)
    const eligible = history
      .filter((entry) => {
        if (!entry || !entry.effectiveFrom) return false;
        const from = entry.effectiveFrom.slice(0, 10);
        const to = entry.effectiveTo ? entry.effectiveTo.slice(0, 10) : '';
        if (day < from) return false;
        if (to && day > to) return false;
        return true;
      })
      .sort((a, b) => {
        const fa = a.effectiveFrom.slice(0, 10);
        const fb = b.effectiveFrom.slice(0, 10);
        if (fa !== fb) return fb.localeCompare(fa);
        return (b.changedAt || b.createdAt || '').localeCompare(a.changedAt || a.createdAt || '');
      });

    if (eligible.length > 0) {
      return eligible[0];
    }
  }

  return {
    amount: expense.amount,
    periodicity: expense.periodicity,
    effectiveFrom: start,
  };
}

/**
 * Calcula a parcela mensal equivalente de uma despesa (mensal = valor; anual = valor / 12).
 */
export function getMonthlyEquivalentAmount(amount: number, periodicity: 'mensal' | 'anual'): number {
  const safeAmount = Number.isFinite(amount) && amount > 0 ? amount : 0;
  return periodicity === 'anual' ? safeAmount / 12 : safeAmount;
}

/**
 * Calcula o valor apropriado de uma despesa fixa em um único dia calendário `YYYY-MM-DD`,
 * com precisão decimal integral (arredondar apenas na apresentação monetária).
 *
 * Fórmula:
 *   VALOR DIÁRIO = VALOR MENSAL EQUIVALENTE / DIAS REAIS DO MÊS (28, 29, 30 ou 31)
 */
export function calculateDailyFixedExpenseAccrual(
  expense: ManagerialFixedExpense,
  dateIso: string
): {
  accrued: number;
  monthlyEquivalent: number;
  daysInMonth: number;
  monthKey: string;
} {
  const { year, month } = parseIsoDateParts(dateIso);
  const daysInMonth = getDaysInMonth(year, month);
  const monthKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
  const entry = getEffectiveFixedExpenseEntryForDate(expense, dateIso);

  if (!entry || !Number.isFinite(entry.amount) || entry.amount <= 0) {
    return { accrued: 0, monthlyEquivalent: 0, daysInMonth, monthKey };
  }

  const monthlyEquivalent = getMonthlyEquivalentAmount(entry.amount, entry.periodicity);
  const accrued = monthlyEquivalent / daysInMonth;

  return { accrued, monthlyEquivalent, daysInMonth, monthKey };
}

// =========================================================================
// CÁLCULO DE FATURAMENTO LÍQUIDO ESTIMADO PARA O DASHBOARD (COMPARTILHADO)
// =========================================================================

/**
 * Calcula o faturamento líquido estimado das vendas de um conjunto de pedidos e devoluções do período,
 * preservando integralmente a metodologia atual do sistema (sem dupla dedução de descontos).
 */
export function calculateEstimatedNetRevenueForOrders(params: {
  orders: Order[];
  salesReturns: SalesReturn[];
  allOrdersForReturnValidation: Order[];
  companyId: string; // 'todas' ou ID da empresa
  startDateIso: string;
  endDateIso: string;
}): {
  grossRevenue: number;
  commercialDiscounts: number;
  salesReturnsDeduction: number;
  netRevenue: number;
} {
  const ordersById = new Map<string, Order>();
  params.allOrdersForReturnValidation.forEach((o) => ordersById.set(o.id, o));

  let grossRevenue = 0;
  let totalOrderNet = 0;

  params.orders.forEach((ord) => {
    const gross = ord.subtotal && ord.subtotal > 0 ? ord.subtotal : ord.total + (ord.discountTotal || 0);
    grossRevenue += gross;
    totalOrderNet += ord.total || 0;
  });

  const commercialDiscounts = Math.max(0, grossRevenue - totalOrderNet);

  const activeReturns = (params.salesReturns || []).filter((ret) => {
    if (params.companyId !== 'todas' && ret.companyId !== params.companyId) return false;
    if (ret.status === 'cancelada') return false;
    const linked = ordersById.get(ret.orderId);
    if (linked && linked.status === 'cancelado') return false;
    const retDate = (ret.date || ret.createdAt || '').slice(0, 10);
    return retDate >= params.startDateIso && retDate <= params.endDateIso;
  });

  const salesReturnsDeduction = activeReturns.reduce((s, r) => s + (r.totalReturned || 0), 0);
  const netRevenue = Math.max(0, totalOrderNet - salesReturnsDeduction);

  return {
    grossRevenue,
    commercialDiscounts,
    salesReturnsDeduction,
    netRevenue,
  };
}

// =========================================================================
// MOTOR COMPLETO DE APURAÇÃO DO RESULTADO OPERACIONAL ESTIMADO (GERENCIAL)
// =========================================================================

export function resolvePaymentMethodFeeRate(
  methodKey: string,
  paymentMethods: PaymentMethodRecord[]
): number {
  const normalized = (methodKey || '').trim().toLowerCase();
  if (!normalized || normalized === 'dinheiro' || normalized === 'bonificacao') return 0;

  const exact = paymentMethods.find(
    (m) =>
      m.type.toLowerCase() === normalized ||
      m.code.toLowerCase() === normalized ||
      m.name.toLowerCase() === normalized
  );
  if (exact && typeof exact.feePercent === 'number' && exact.feePercent > 0) {
    return exact.feePercent;
  }

  // Fallback por correspondência parcial do tipo (ex: 'credito' -> 'cartao_credito')
  const partial = paymentMethods.find((m) => {
    const t = m.type.toLowerCase();
    if (normalized.includes('credito') || normalized.includes('crédito')) return t === 'cartao_credito';
    if (normalized.includes('debito') || normalized.includes('débito')) return t === 'cartao_debito';
    if (normalized.includes('boleto')) return t === 'boleto';
    if (normalized.includes('pix')) return t === 'pix';
    return false;
  });
  return partial && typeof partial.feePercent === 'number' && partial.feePercent > 0
    ? partial.feePercent
    : 0;
}

/**
 * Gera resumo agregado e 100% anônimo por faixas de vigência (sem descrições, categorias,
 * contagens ou valores individuais) para permitir que usuários explicitamente autorizados
 * pelo Administrador Geral visualizem o Lucro Líquido Estimado exato no Dashboard sem
 * jamais acessar os lançamentos de despesas fixas gerenciais.
 */
export function buildAnonymousFixedExpenseAccrualSummary(
  fixedExpenses: ManagerialFixedExpense[]
): FixedExpenseAccrualSummarySegment[] {
  const byCompany = new Map<string, ManagerialFixedExpense[]>();
  (fixedExpenses || []).forEach((exp) => {
    if (!exp || !exp.companyId || !exp.startDate) return;
    const list = byCompany.get(exp.companyId) || [];
    list.push(exp);
    byCompany.set(exp.companyId, list);
  });

  const result: FixedExpenseAccrualSummarySegment[] = [];

  byCompany.forEach((companyExpenses, companyId) => {
    const boundarySet = new Set<string>();
    companyExpenses.forEach((exp) => {
      const start = (exp.startDate || '').slice(0, 10);
      if (start) boundarySet.add(start);
      const end = exp.endDate ? exp.endDate.slice(0, 10) : '';
      if (end) boundarySet.add(addDaysIso(end, 1));
      if (exp.status === 'inativo' && !end && exp.inactiveFrom) {
        boundarySet.add(exp.inactiveFrom.slice(0, 10));
      }
      if (Array.isArray(exp.valueHistory)) {
        exp.valueHistory.forEach((entry) => {
          if (entry?.effectiveFrom) boundarySet.add(entry.effectiveFrom.slice(0, 10));
          if (entry?.effectiveTo) boundarySet.add(addDaysIso(entry.effectiveTo.slice(0, 10), 1));
        });
      }
    });

    const boundaries = Array.from(boundarySet).sort();
    const companySegments: FixedExpenseAccrualSummarySegment[] = [];

    for (let i = 0; i < boundaries.length; i++) {
      const segStart = boundaries[i];
      const nextBoundary = boundaries[i + 1];
      const segEnd = nextBoundary ? addDaysIso(nextBoundary, -1) : undefined;

      let monthlyEquivalentTotal = 0;
      companyExpenses.forEach((exp) => {
        const entry = getEffectiveFixedExpenseEntryForDate(exp, segStart);
        if (entry) {
          monthlyEquivalentTotal += getMonthlyEquivalentAmount(entry.amount, entry.periodicity);
        }
      });

      if (monthlyEquivalentTotal <= 1e-9) continue;

      const prevSeg = companySegments[companySegments.length - 1];
      if (
        prevSeg &&
        prevSeg.effectiveTo &&
        addDaysIso(prevSeg.effectiveTo, 1) === segStart &&
        Math.abs(prevSeg.monthlyEquivalentTotal - monthlyEquivalentTotal) <= 1e-9
      ) {
        prevSeg.effectiveTo = segEnd;
      } else {
        companySegments.push({
          companyId,
          effectiveFrom: segStart,
          ...(segEnd ? { effectiveTo: segEnd } : {}),
          monthlyEquivalentTotal,
        });
      }
    }

    result.push(...companySegments);
  });

  return result.sort((a, b) =>
    a.companyId !== b.companyId
      ? a.companyId.localeCompare(b.companyId)
      : a.effectiveFrom.localeCompare(b.effectiveFrom)
  );
}

/**
 * Calcula a apropriação exata de despesas fixas no período a partir dos segmentos agregados
 * anônimos (mantém precisão integral por dias reais do mês 28/29/30/31).
 */
export function calculateAccruedFixedExpensesFromSummary(
  segments: FixedExpenseAccrualSummarySegment[],
  companyFilter: string,
  datesInRange: string[]
): number {
  const relevantSegments = (segments || []).filter(
    (seg) =>
      seg &&
      seg.monthlyEquivalentTotal > 0 &&
      (companyFilter === 'todas' || seg.companyId === companyFilter)
  );
  if (relevantSegments.length === 0 || datesInRange.length === 0) return 0;

  let totalAccrued = 0;
  for (const dayIso of datesInRange) {
    const { year, month } = parseIsoDateParts(dayIso);
    const daysInMonth = getDaysInMonth(year, month);
    for (const seg of relevantSegments) {
      if (dayIso >= seg.effectiveFrom && (!seg.effectiveTo || dayIso <= seg.effectiveTo)) {
        totalAccrued += seg.monthlyEquivalentTotal / daysInMonth;
      }
    }
  }
  return totalAccrued;
}

export function calculateManagerialOperatingResult(params: {
  orders: Order[];
  salesReturns: SalesReturn[];
  products: Product[];
  paymentMethods: PaymentMethodRecord[];
  users: User[];
  companies: Company[];
  fixedExpenses: ManagerialFixedExpense[];
  /** Opcional: resumo agregado anônimo usado exclusivamente no Dashboard por não-admins autorizados */
  fixedExpenseSummarySegments?: FixedExpenseAccrualSummarySegment[];
  companyFilter: string; // 'todas' ou ID da empresa
  range: ResolvedPeriodRange;
}): ManagerialOperatingResult {
  const {
    orders,
    salesReturns,
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses,
    fixedExpenseSummarySegments,
    companyFilter,
    range,
  } = params;

  const matchesCompany = (compId?: string) => {
    if (companyFilter === 'todas') return true;
    return compId === companyFilter;
  };

  const productMap = new Map<string, Product>();
  products.forEach((p) => productMap.set(p.id, p));

  const userMap = new Map<string, User>();
  users.forEach((u) => userMap.set(u.id, u));

  const companyNameMap = new Map<string, string>();
  companies.forEach((c) => companyNameMap.set(c.id, c.tradeName || c.name));

  const ordersById = new Map<string, Order>();
  orders.forEach((o) => ordersById.set(o.id, o));

  // 1. Filtrar vendas faturáveis no período e empresa (exclui canceladas, orçamentos e bonificações)
  const periodOrders = orders.filter((ord) => {
    if (!matchesCompany(ord.companyId)) return false;
    if (!isBillableSaleOrder(ord)) return false;
    const ordDate = (ord.createdAt || '').slice(0, 10);
    return ordDate >= range.startDate && ordDate <= range.endDate;
  });

  // 2. Filtrar devoluções oficiais ativas no período e empresa
  const activeReturns = (salesReturns || []).filter((ret) => {
    if (!matchesCompany(ret.companyId)) return false;
    if (ret.status === 'cancelada') return false;
    const linked = ordersById.get(ret.orderId);
    if (linked && linked.status === 'cancelado') return false;
    const retDate = (ret.date || ret.createdAt || '').slice(0, 10);
    return retDate >= range.startDate && retDate <= range.endDate;
  });

  // 3. Faturamento Bruto, Descontos, Devoluções, Faturamento Líquido, CMV e Despesas Variáveis
  let grossRevenue = 0;
  let totalOrderNet = 0;
  let grossCmv = 0;
  let paymentMethodFees = 0;
  let grossSalesCommissions = 0;

  periodOrders.forEach((ord) => {
    const gross = ord.subtotal && ord.subtotal > 0 ? ord.subtotal : ord.total + (ord.discountTotal || 0);
    grossRevenue += gross;
    totalOrderNet += ord.total || 0;

    // CMV: respeita o custo gravado no item ou o custo específico da empresa/catálogo
    (ord.items || []).forEach((item) => {
      const prod = productMap.get(item.productId);
      const companyCost = prod?.companyPrices?.[ord.companyId]?.costPrice;
      const unitCost =
        item.unitCost !== undefined && item.unitCost > 0
          ? item.unitCost
          : companyCost !== undefined && companyCost > 0
          ? companyCost
          : prod && prod.costPrice > 0
          ? prod.costPrice
          : 0;
      grossCmv += unitCost * (item.quantity || 0);
    });

    // Taxas de meios de pagamento (calculadas diretamente sobre a venda, sem duplicar com Contas a Pagar)
    if (
      ord.paymentMethod === 'multiplo' &&
      Array.isArray(ord.multiplePayments) &&
      ord.multiplePayments.length > 0
    ) {
      ord.multiplePayments.forEach((mp) => {
        const rate = resolvePaymentMethodFeeRate(mp.method, paymentMethods);
        if (rate > 0 && mp.amount > 0) {
          paymentMethodFees += (mp.amount * rate) / 100;
        }
      });
    } else {
      const rate = resolvePaymentMethodFeeRate(ord.paymentMethod, paymentMethods);
      if (rate > 0 && ord.total > 0) {
        paymentMethodFees += (ord.total * rate) / 100;
      }
    }

    // Comissões de vendedores (apenas se configurada no cadastro do vendedor; estornada em devoluções abaixo)
    const seller = userMap.get(ord.userId);
    if (seller?.commissionPercent && seller.commissionPercent > 0 && ord.total > 0) {
      grossSalesCommissions += (ord.total * seller.commissionPercent) / 100;
    }
  });

  const commercialDiscounts = Math.max(0, grossRevenue - totalOrderNet);
  const salesReturnsDeduction = activeReturns.reduce((s, r) => s + (r.totalReturned || 0), 0);
  const totalDeductions = commercialDiscounts + salesReturnsDeduction;
  const netRevenue = Math.max(0, grossRevenue - totalDeductions);

  const cmvReversedByReturns = activeReturns.reduce((s, r) => s + (r.totalCmvReversed || 0), 0);
  const cmv = Math.max(0, grossCmv - cmvReversedByReturns);
  const grossProfit = netRevenue - cmv;
  const grossMarginPercent = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;

  const reversedCommissions = activeReturns.reduce((s, r) => s + (r.reversedCommissionAmount || 0), 0);
  const salesCommissions = Math.max(0, grossSalesCommissions - reversedCommissions);
  const variableExpenses = paymentMethodFees + salesCommissions;

  // 4. Apropriação diária por competência das Despesas Fixas (exclusivamente cadastro gerencial, isolado por empresa)
  const relevantFixedExpenses = (fixedExpenses || []).filter((exp) => matchesCompany(exp.companyId));
  const datesInRange = enumerateDatesInclusive(range.startDate, range.endDate);

  let accruedFixedExpenses = 0;
  const byExpenseRaw: Array<Omit<FixedExpenseAccrualBreakdownItem, 'shareOfFixedPercent' | 'shareOfNetRevenuePercent'>> = [];
  const categoryAgg = new Map<
    FixedExpenseCategory,
    {
      expensesCount: number;
      monthlyEquivalentTotal: number;
      accruedAmount: number;
    }
  >();

  relevantFixedExpenses.forEach((exp) => {
    let expAccrued = 0;
    let activeDaysInPeriod = 0;
    const monthBuckets = new Map<
      string,
      { monthKey: string; daysInMonth: number; daysAccrued: number; dailyRate: number; subtotal: number }
    >();

    datesInRange.forEach((dayIso) => {
      const { accrued, daysInMonth, monthKey } = calculateDailyFixedExpenseAccrual(exp, dayIso);
      if (accrued > 0) {
        expAccrued += accrued;
        activeDaysInPeriod += 1;
        const bucketKey = `${monthKey}::${accrued.toFixed(8)}`;
        const existingBucket = monthBuckets.get(bucketKey);
        if (existingBucket) {
          existingBucket.daysAccrued += 1;
          existingBucket.subtotal += accrued;
        } else {
          monthBuckets.set(bucketKey, {
            monthKey,
            daysInMonth,
            daysAccrued: 1,
            dailyRate: accrued,
            subtotal: accrued,
          });
        }
      }
    });

    accruedFixedExpenses += expAccrued;
    const monthlyEq = getMonthlyEquivalentAmount(exp.amount, exp.periodicity);

    byExpenseRaw.push({
      expenseId: exp.id,
      companyId: exp.companyId,
      companyName: companyNameMap.get(exp.companyId) || exp.companyId,
      description: exp.description,
      category: exp.category,
      categoryLabel: getFixedExpenseCategoryLabel(exp.category),
      periodicity: exp.periodicity,
      currentAmount: exp.amount,
      monthlyEquivalent: monthlyEq,
      status: exp.status,
      activeDaysInPeriod,
      accruedAmount: expAccrued,
      dailyRatesSummary: Array.from(monthBuckets.values()),
    });

    if (expAccrued > 0 || exp.status === 'ativo') {
      const catEntry = categoryAgg.get(exp.category) || {
        expensesCount: 0,
        monthlyEquivalentTotal: 0,
        accruedAmount: 0,
      };
      catEntry.expensesCount += 1;
      if (exp.status === 'ativo') {
        catEntry.monthlyEquivalentTotal += monthlyEq;
      }
      catEntry.accruedAmount += expAccrued;
      categoryAgg.set(exp.category, catEntry);
    }
  });

  // Fallback seguro para Dashboard de não-admin explicitamente autorizado pelo Admin:
  // usa apenas o resumo agregado anônimo (zero acesso a itens individuais de despesas fixas)
  if (
    relevantFixedExpenses.length === 0 &&
    Array.isArray(fixedExpenseSummarySegments) &&
    fixedExpenseSummarySegments.length > 0
  ) {
    accruedFixedExpenses = calculateAccruedFixedExpensesFromSummary(
      fixedExpenseSummarySegments,
      companyFilter,
      datesInRange
    );
  }

  const byExpense: FixedExpenseAccrualBreakdownItem[] = byExpenseRaw
    .map((item) => ({
      ...item,
      shareOfFixedPercent: accruedFixedExpenses > 0 ? (item.accruedAmount / accruedFixedExpenses) * 100 : 0,
      shareOfNetRevenuePercent: netRevenue > 0 ? (item.accruedAmount / netRevenue) * 100 : 0,
    }))
    .sort((a, b) => b.accruedAmount - a.accruedAmount || a.description.localeCompare(b.description, 'pt-BR'));

  const byCategory: FixedExpenseCategoryBreakdownItem[] = Array.from(categoryAgg.entries())
    .map(([category, agg]) => ({
      category,
      categoryLabel: getFixedExpenseCategoryLabel(category),
      expensesCount: agg.expensesCount,
      monthlyEquivalentTotal: agg.monthlyEquivalentTotal,
      accruedAmount: agg.accruedAmount,
      shareOfFixedPercent: accruedFixedExpenses > 0 ? (agg.accruedAmount / accruedFixedExpenses) * 100 : 0,
      shareOfNetRevenuePercent: netRevenue > 0 ? (agg.accruedAmount / netRevenue) * 100 : 0,
    }))
    .sort((a, b) => b.accruedAmount - a.accruedAmount || a.categoryLabel.localeCompare(b.categoryLabel, 'pt-BR'));

  // 5. Lucro Líquido Estimado & Margem Líquida Estimada (Gerencial)
  // Regra obrigatória: quando Faturamento Líquido == 0, nunca dividir por zero -> retorna null ("N/A")
  const estimatedNetProfit = grossProfit - variableExpenses - accruedFixedExpenses;
  const estimatedNetMarginPercent: number | null =
    netRevenue > 0 ? (estimatedNetProfit / netRevenue) * 100 : null;
  const fixedExpensesDailyAverage =
    range.daysCount > 0 ? accruedFixedExpenses / range.daysCount : 0;

  return {
    range,
    companyFilter,
    salesCount: periodOrders.length,
    returnsCount: activeReturns.length,
    grossRevenue,
    commercialDiscounts,
    salesReturnsDeduction,
    totalDeductions,
    netRevenue,
    grossCmv,
    cmvReversedByReturns,
    cmv,
    grossProfit,
    grossMarginPercent,
    paymentMethodFees,
    salesCommissions,
    variableExpenses,
    accruedFixedExpenses,
    fixedExpensesDailyAverage,
    estimatedNetProfit,
    estimatedNetMarginPercent,
    estimatedOperatingResult: estimatedNetProfit,
    estimatedOperatingMarginPercent: estimatedNetMarginPercent,
    byCategory,
    byExpense,
  };
}

function buildComparisonDelta(current: number, previous: number): PeriodComparisonDelta {
  const diffValue = current - previous;
  const hasValidBase = Math.abs(previous) >= 0.005;
  const diffPercent = hasValidBase ? (diffValue / Math.abs(previous)) * 100 : null;
  return { current, previous, diffValue, diffPercent };
}

export function calculateManagerialOperatingResultWithComparison(params: {
  orders: Order[];
  salesReturns: SalesReturn[];
  products: Product[];
  paymentMethods: PaymentMethodRecord[];
  users: User[];
  companies: Company[];
  fixedExpenses: ManagerialFixedExpense[];
  fixedExpenseSummarySegments?: FixedExpenseAccrualSummarySegment[];
  companyFilter: string;
  range: ResolvedPeriodRange;
}): ManagerialOperatingResultWithComparison {
  const current = calculateManagerialOperatingResult(params);

  const prevRange: ResolvedPeriodRange = {
    mode: params.range.mode,
    startDate: params.range.comparisonStartDate,
    endDate: params.range.comparisonEndDate,
    label: params.range.comparisonLabel,
    daysCount: enumerateDatesInclusive(params.range.comparisonStartDate, params.range.comparisonEndDate).length,
    isPartialCurrentMonth: params.range.isPartialCurrentMonth,
    spansTwoMonths:
      params.range.comparisonStartDate.slice(0, 7) !== params.range.comparisonEndDate.slice(0, 7),
    comparisonStartDate: '',
    comparisonEndDate: '',
    comparisonLabel: '',
  };

  const previous = calculateManagerialOperatingResult({
    ...params,
    range: prevRange,
  });

  const netProfitDelta = buildComparisonDelta(
    current.estimatedNetProfit,
    previous.estimatedNetProfit
  );
  const netMarginPoints: number | null =
    current.estimatedNetMarginPercent !== null && previous.estimatedNetMarginPercent !== null
      ? current.estimatedNetMarginPercent - previous.estimatedNetMarginPercent
      : null;

  return {
    current,
    previous,
    comparison: {
      grossRevenue: buildComparisonDelta(current.grossRevenue, previous.grossRevenue),
      netRevenue: buildComparisonDelta(current.netRevenue, previous.netRevenue),
      cmv: buildComparisonDelta(current.cmv, previous.cmv),
      grossProfit: buildComparisonDelta(current.grossProfit, previous.grossProfit),
      variableExpenses: buildComparisonDelta(current.variableExpenses, previous.variableExpenses),
      accruedFixedExpenses: buildComparisonDelta(
        current.accruedFixedExpenses,
        previous.accruedFixedExpenses
      ),
      estimatedNetProfit: netProfitDelta,
      estimatedNetMarginPoints: netMarginPoints,
      estimatedOperatingResult: netProfitDelta,
      estimatedOperatingMarginPoints: netMarginPoints,
    },
  };
}
