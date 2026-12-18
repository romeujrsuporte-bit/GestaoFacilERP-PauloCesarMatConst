/**
 * Motor Independente de Rentabilidade Estimada por Pedido — Gestão Fácil ERP.
 *
 * Princípios arquiteturais obrigatórios:
 * 1) Isolamento funcional absoluto: este motor NÃO altera nem alimenta o Painel de Resultado atual
 *    (`managerialResultEngine.ts`), Dashboard, DRE Gerencial, Relatórios de Vendas existentes,
 *    Financeiro, Contas a Pagar/Receber, Fluxo de Caixa, Estoque ou PDV.
 * 2) Cadastro de Despesas Variáveis Gerenciais exclusivo deste relatório, com vínculo obrigatório
 *    por empresa (`companyId`). Matriz e Filial são sempre calculadas de forma independente.
 * 3) Rateio de Despesas Fixas por mês-calendário e por empresa:
 *    - Mês encerrado: apropriação integral de todos os dias corridos reais (28/29/30/31).
 *    - Mês em andamento: apropriação somente até a data atual (`todayIso`), sinalizada como provisória.
 *    - Denominador: faturamento líquido mensal de TODOS os pedidos faturáveis daquela empresa no mês,
 *      independentemente dos filtros da tela (período parcial, cliente, vendedor ou número de pedido).
 *    - Sem divisão por zero: quando faturamento líquido mensal == 0, o saldo permanece registrado
 *      como despesa fixa não absorvida, garantindo conciliação exata.
 * 4) Taxas de pagamento: reutiliza `resolvePaymentMethodFeeRate` sem duplicar regras. Mantém
 *    integralmente a taxa originalmente calculada sobre a transação; só abate eventual estorno
 *    efetivo e comprovado explicitamente registrado em `SalesReturn.reversedPaymentFeeAmount`.
 * 5) Devoluções: considera todas as devoluções ativas vinculadas ao pedido (`orderId`), inclusive
 *    quando ocorridas em mês posterior à venda, evitando estornos duplicados de CMV, comissões
 *    e despesas variáveis (especialmente `valor_fixo_pedido`).
 * 6) Precisão decimal integral durante todos os cálculos; arredondamento apenas na apresentação.
 */

import {
  Company,
  ManagerialFixedExpense,
  ManagerialVariableExpense,
  Order,
  OrderItem,
  PaymentMethodRecord,
  Product,
  SalesReturn,
  User,
  VariableExpenseApplicationRule,
  VariableExpenseBase,
  VariableExpenseCalculationType,
  VariableExpenseCategory,
  VariableExpenseScope,
  VariableExpenseValueHistoryEntry,
} from '../types';
import { isBillableSaleOrder } from '../utils/orderUtils';
import {
  calculateDailyFixedExpenseAccrual,
  enumerateDatesInclusive,
  formatIsoDateUTC,
  getDaysInMonth,
  parseIsoDateParts,
  resolvePaymentMethodFeeRate,
} from './managerialResultEngine';

// =========================================================================
// CATEGORIAS E RÓTULOS DE DESPESAS VARIÁVEIS GERENCIAIS
// =========================================================================

export const VARIABLE_EXPENSE_CATEGORIES: Array<{
  id: VariableExpenseCategory;
  label: string;
}> = [
  { id: 'impostos_sobre_vendas', label: 'Impostos sobre vendas' },
  { id: 'comissoes_extras', label: 'Comissões extras (adicionais à comissão nativa)' },
  { id: 'taxas_financeiras', label: 'Taxas financeiras adicionais' },
  { id: 'frete_entrega', label: 'Frete e entrega' },
  { id: 'embalagens', label: 'Embalagens' },
  { id: 'taxas_marketplace', label: 'Taxas de marketplace / canal' },
  { id: 'bonificacoes_promocionais', label: 'Bonificações / ações promocionais' },
  { id: 'royalties_franquia', label: 'Royalties / franquia' },
  { id: 'outras_despesas_variaveis', label: 'Outras despesas variáveis' },
];

export function getVariableExpenseCategoryLabel(category: VariableExpenseCategory): string {
  return (
    VARIABLE_EXPENSE_CATEGORIES.find((c) => c.id === category)?.label ||
    'Outras despesas variáveis'
  );
}

// =========================================================================
// INTERFACES DE SAÍDA DO MOTOR DE RENTABILIDADE POR PEDIDO
// =========================================================================

export interface OrderVariableExpenseBreakdownEntry {
  expenseId: string;
  companyId: string;
  category: VariableExpenseCategory;
  categoryLabel: string;
  description: string;
  scope: VariableExpenseScope;
  productId?: string;
  applicationRule: VariableExpenseApplicationRule;
  calculationType: VariableExpenseCalculationType;
  base?: VariableExpenseBase;
  rate: number;
  amount: number;
}

export interface OrderVariableExpenseItemContribution {
  orderItemId: string;
  productId: string;
  quantity: number;
  itemGross: number;
  itemNet: number;
  itemCmv: number;
  itemGrossProfit: number;
  variableExpenseAmount: number;
  appliedRules: OrderVariableExpenseBreakdownEntry[];
}

export interface OrderVariableExpenseEvaluation {
  orderId: string;
  companyId: string;
  orderDate: string;
  total: number;
  orderLevelFixedTotal: number;
  itemLevelTotal: number;
  byExpense: OrderVariableExpenseBreakdownEntry[];
  byItem: OrderVariableExpenseItemContribution[];
}

export interface SalesReturnVariableExpenseReversal {
  salesReturnId: string;
  orderId: string;
  companyId: string;
  anchorOrderDate: string;
  totalReversed: number;
  orderLevelFixedReversed: number;
  itemLevelReversed: number;
  orderFixedFeeReversed: boolean;
  byExpense: OrderVariableExpenseBreakdownEntry[];
}

export interface OrderPaymentFeeSegment {
  method: string;
  amount: number;
  feeRatePercent: number;
  feeAmount: number;
}

export interface OrderPaymentFeeResult {
  grossFee: number;
  confirmedFeeReversed: number;
  netFee: number;
  segments: OrderPaymentFeeSegment[];
}

export interface OrderNativeCommissionResult {
  sellerId: string;
  sellerName: string;
  commissionRatePercent: number;
  grossCommission: number;
  reversedCommission: number;
  netCommission: number;
}

export interface OrderProfitabilityReturnDetail {
  returnId: string;
  returnNumber: string;
  returnDate: string; // YYYY-MM-DD
  returnType: SalesReturn['returnType'];
  totalReturned: number;
  cmvReversed: number;
  cmvLost: number;
  reversedCommission: number;
  reversedPaymentFeeConfirmed: number;
  reversedVariableExpenses: number;
  orderFixedFeeReversed: boolean;
  /** true quando a devolução ocorreu em mês-calendário posterior ao mês da venda */
  isAfterSaleMonth: boolean;
  /** true quando a devolução ocorreu após a data final do período consultado */
  isAfterReportPeriodEnd: boolean;
}

export interface OrderVariableExpenseNetEntry {
  expenseId: string;
  companyId: string;
  category: VariableExpenseCategory;
  categoryLabel: string;
  description: string;
  scope: VariableExpenseScope;
  productId?: string;
  applicationRule: VariableExpenseApplicationRule;
  calculationType: VariableExpenseCalculationType;
  base?: VariableExpenseBase;
  rate: number;
  grossAmount: number;
  reversedAmount: number;
  netAmount: number;
}

export type OrderItemCostOrigin =
  | 'historico'
  | 'custo_atual_empresa'
  | 'custo_atual_geral'
  | 'ausente';

export interface OrderCostOriginCounts {
  historico: number;
  custo_atual_empresa: number;
  custo_atual_geral: number;
  ausente: number;
}

export interface OrderProfitabilityItem {
  orderId: string;
  orderNumber: string;
  companyId: string;
  companyName: string;
  orderDate: string; // YYYY-MM-DD
  monthKey: string; // YYYY-MM
  customerId?: string;
  customerName: string;
  sellerId: string;
  sellerName: string;
  paymentMethod: Order['paymentMethod'];
  itemsCount: number;
  // 1. Receita e Devoluções
  grossRevenue: number;
  commercialDiscounts: number;
  orderTotalOriginal: number;
  returnsDeduction: number;
  netRevenue: number;
  // 2. Custo e Lucro Bruto
  grossCmv: number;
  cmvReversedByReturns: number;
  cmvLostByReturns: number;
  cmv: number;
  grossProfit: number;
  /** null quando Faturamento Líquido == 0 (exibir "N/A") */
  grossMarginPercent: number | null;
  // 2.1 Transparência da origem do custo (não altera nenhum cálculo nem cadastro)
  costOrigin: OrderItemCostOrigin;
  costOriginItemCounts: OrderCostOriginCounts;
  hasNonHistoricalCost: boolean;
  hasMissingCost: boolean;
  isMixedCostOrigin: boolean;
  // 3. Despesas Variáveis (separadas por origem, zero duplicidade)
  paymentMethodFeesGross: number;
  paymentMethodFeesReversedConfirmed: number;
  paymentMethodFees: number;
  paymentFeeSegments: OrderPaymentFeeSegment[];
  salesCommissionRatePercent: number;
  salesCommissionsGross: number;
  salesCommissionsReversed: number;
  salesCommissions: number;
  manualVariableExpensesGross: number;
  manualVariableExpensesReversed: number;
  manualVariableExpenses: number;
  manualVariableBreakdown: OrderVariableExpenseNetEntry[];
  /** Total de despesas variáveis = taxas de pagamento + comissões nativas + despesas variáveis adicionais */
  totalVariableExpenses: number;
  // 4. Parcela das Despesas Fixas (rateio por mês-calendário da respectiva empresa)
  monthlyCompanyFixedBase: number;
  monthlyCompanyNetRevenueBase: number;
  fixedAllocationSharePercent: number; // % do faturamento mensal da empresa representado por este pedido
  allocatedFixedExpense: number;
  isProvisionalFixedAllocation: boolean;
  // 5. Lucro Líquido Estimado e Margem Líquida
  estimatedNetProfit: number;
  /** null quando Faturamento Líquido == 0 (exibir "N/A") */
  estimatedNetMarginPercent: number | null;
  // 6. Rastreabilidade de Devoluções
  hasReturns: boolean;
  hasReturnAfterSaleMonth: boolean;
  hasReturnAfterReportPeriodEnd: boolean;
  latestReturnDate?: string;
  returnsDetail: OrderProfitabilityReturnDetail[];
}

export interface CompanyMonthFixedReconciliation {
  companyId: string;
  companyName: string;
  monthKey: string; // YYYY-MM
  monthStartDate: string;
  accrualEndDate: string; // YYYY-MM-DD (vazio se mês futuro)
  daysInMonth: number;
  daysConsidered: number;
  daysWithSalesCount: number;
  daysWithoutSalesCount: number;
  isProvisional: boolean;
  monthlyBillableOrdersCount: number;
  monthlyNetRevenue: number;
  monthlyAccruedFixedExpenses: number;
  allocatedToDisplayedOrders: number;
  allocatedToOtherOrdersInMonth: number;
  /** Valor de despesa fixa não absorvida (ex.: mês sem faturamento líquido) */
  unabsorbedFixedExpenses: number;
  /** Percentual equivalente de carga fixa sobre o faturamento mensal (null se faturamento == 0) */
  fixedLoadPercentOfMonthlyNetRevenue: number | null;
}

export interface CompanyProfitabilitySummary {
  companyId: string;
  companyName: string;
  ordersCount: number;
  grossRevenue: number;
  commercialDiscounts: number;
  returnsDeduction: number;
  netRevenue: number;
  cmv: number;
  grossProfit: number;
  grossMarginPercent: number | null;
  paymentMethodFees: number;
  salesCommissions: number;
  manualVariableExpenses: number;
  totalVariableExpenses: number;
  allocatedFixedExpenses: number;
  unabsorbedFixedExpenses: number;
  estimatedNetProfit: number;
  estimatedNetMarginPercent: number | null;
  hasProvisionalFixedAllocation: boolean;
}

export interface OrderProfitabilitySummary {
  ordersCount: number;
  ordersWithReturnsCount: number;
  ordersWithPostSaleReturnCount: number;
  grossRevenue: number;
  commercialDiscounts: number;
  returnsDeduction: number;
  netRevenue: number;
  grossCmv: number;
  cmvReversedByReturns: number;
  cmvLostByReturns: number;
  cmv: number;
  grossProfit: number;
  grossMarginPercent: number | null;
  paymentMethodFeesGross: number;
  paymentMethodFeesReversedConfirmed: number;
  paymentMethodFees: number;
  salesCommissionsGross: number;
  salesCommissionsReversed: number;
  salesCommissions: number;
  manualVariableExpensesGross: number;
  manualVariableExpensesReversed: number;
  manualVariableExpenses: number;
  totalVariableExpenses: number;
  allocatedFixedExpenses: number;
  estimatedNetProfit: number;
  estimatedNetMarginPercent: number | null;
  hasProvisionalFixedAllocation: boolean;
  /** Contadores de transparência da origem do custo (por pedido e por item) */
  costOriginOrderCounts: OrderCostOriginCounts;
  costOriginItemCounts: OrderCostOriginCounts;
  ordersWithNonHistoricalCostCount: number;
  ordersWithMissingCostCount: number;
}

export interface OrderProfitabilityReportResult {
  companyFilter: string;
  startDate: string;
  endDate: string;
  todayIso: string;
  monthsCovered: string[];
  orders: OrderProfitabilityItem[];
  summary: OrderProfitabilitySummary;
  byCompany: CompanyProfitabilitySummary[];
  fixedReconciliation: {
    byCompanyMonth: CompanyMonthFixedReconciliation[];
    totals: {
      totalAccruedFixedExpenses: number;
      totalAllocatedToDisplayedOrders: number;
      totalAllocatedToOtherOrdersInMonth: number;
      totalUnabsorbedFixedExpenses: number;
    };
  };
}

// =========================================================================
// UTILITÁRIOS INTERNOS DE VIGÊNCIA, ITENS E CALENDÁRIO
// =========================================================================

interface NormalizedActiveVariableRule {
  expenseId: string;
  companyId: string;
  category: VariableExpenseCategory;
  description: string;
  scope: VariableExpenseScope;
  productId?: string;
  applicationRule: VariableExpenseApplicationRule;
  calculationType: VariableExpenseCalculationType;
  base?: VariableExpenseBase;
  rate: number;
}

interface ResolvedOrderItemMetric {
  orderItemId: string;
  productId: string;
  quantity: number;
  itemGross: number;
  itemNet: number;
  itemCmv: number;
  itemGrossProfit: number;
}

/**
 * Enumera todos os meses-calendário (`YYYY-MM`) abrangidos entre `startDateIso` e `endDateIso`.
 */
export function enumerateMonthsInRange(startDateIso: string, endDateIso: string): string[] {
  const start = (startDateIso || '').slice(0, 10);
  const end = (endDateIso || '').slice(0, 10);
  if (!start || !end || start > end) return [];

  const startParts = parseIsoDateParts(start);
  const endParts = parseIsoDateParts(end);

  const months: string[] = [];
  let y = startParts.year;
  let m = startParts.month;
  let safety = 0;

  while ((y < endParts.year || (y === endParts.year && m <= endParts.month)) && safety < 240) {
    months.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    safety += 1;
  }

  return months;
}

/**
 * Retorna a faixa de taxa/valor vigente para uma despesa variável gerencial em uma data `YYYY-MM-DD`,
 * respeitando início/término de vigência, inativação e histórico de reajustes sem retroatividade.
 */
export function getEffectiveVariableExpenseEntryForDate(
  expense: ManagerialVariableExpense,
  dateIso: string
): Pick<
  VariableExpenseValueHistoryEntry,
  'rate' | 'calculationType' | 'base' | 'effectiveFrom'
> | null {
  const day = (dateIso || '').slice(0, 10);
  const start = (expense.startDate || '').slice(0, 10);
  if (!day || !start || day < start) return null;

  const end = expense.endDate ? expense.endDate.slice(0, 10) : '';
  if (end && day > end) return null;

  if (expense.status === 'inativo') {
    if (end) {
      if (day > end) return null;
    } else if (expense.inactiveFrom) {
      if (day >= expense.inactiveFrom.slice(0, 10)) return null;
    } else {
      return null;
    }
  }

  const history = Array.isArray(expense.valueHistory) ? expense.valueHistory : [];
  if (history.length > 0) {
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
      const top = eligible[0];
      return {
        rate: top.rate,
        calculationType: top.calculationType || expense.calculationType,
        base: top.base ?? expense.base,
        effectiveFrom: top.effectiveFrom.slice(0, 10),
      };
    }
  }

  return {
    rate: expense.rate,
    calculationType: expense.calculationType,
    base: expense.base,
    effectiveFrom: start,
  };
}

/**
 * Resolve o custo unitário de um item de pedido e identifica sua origem exata:
 * 1) `historico`: `item.unitCost > 0` gravado na venda.
 * 2) `custo_atual_empresa`: custo atual cadastrado para a empresa (`companyPrices[companyId].costPrice > 0`).
 * 3) `custo_atual_geral`: custo geral atual do produto (`product.costPrice > 0`).
 * 4) `ausente`: nenhum custo disponível (utiliza 0 sem alterar cadastros ou pedidos).
 */
export function resolveOrderItemUnitCostWithOrigin(
  item: OrderItem,
  companyId: string,
  productMap: Map<string, Product>
): { unitCost: number; costOrigin: OrderItemCostOrigin } {
  const prod = productMap.get(item.productId);
  const companyCost = prod?.companyPrices?.[companyId]?.costPrice;
  if (item.unitCost !== undefined && Number.isFinite(item.unitCost) && item.unitCost > 0) {
    return { unitCost: item.unitCost, costOrigin: 'historico' };
  }
  if (companyCost !== undefined && Number.isFinite(companyCost) && companyCost > 0) {
    return { unitCost: companyCost, costOrigin: 'custo_atual_empresa' };
  }
  if (prod && Number.isFinite(prod.costPrice) && prod.costPrice > 0) {
    return { unitCost: prod.costPrice, costOrigin: 'custo_atual_geral' };
  }
  return { unitCost: 0, costOrigin: 'ausente' };
}

function resolveOrderItemUnitCost(
  item: OrderItem,
  companyId: string,
  productMap: Map<string, Product>
): number {
  return resolveOrderItemUnitCostWithOrigin(item, companyId, productMap).unitCost;
}

function summarizeOrderCostOrigin(counts: OrderCostOriginCounts): {
  costOrigin: OrderItemCostOrigin;
  hasNonHistoricalCost: boolean;
  hasMissingCost: boolean;
  isMixedCostOrigin: boolean;
} {
  const activeOriginsCount =
    (counts.historico > 0 ? 1 : 0) +
    (counts.custo_atual_empresa > 0 ? 1 : 0) +
    (counts.custo_atual_geral > 0 ? 1 : 0) +
    (counts.ausente > 0 ? 1 : 0);

  // Prioridade conservadora: nunca apresentar o pedido como custo histórico se algum item não for histórico
  let costOrigin: OrderItemCostOrigin = 'historico';
  if (counts.ausente > 0) {
    costOrigin = 'ausente';
  } else if (counts.custo_atual_geral > 0) {
    costOrigin = 'custo_atual_geral';
  } else if (counts.custo_atual_empresa > 0) {
    costOrigin = 'custo_atual_empresa';
  }

  return {
    costOrigin,
    hasNonHistoricalCost:
      counts.custo_atual_empresa > 0 || counts.custo_atual_geral > 0 || counts.ausente > 0,
    hasMissingCost: counts.ausente > 0,
    isMixedCostOrigin: activeOriginsCount > 1,
  };
}

/**
 * Resolve bases financeiras item a item de um pedido com reconciliação exata:
 * - Distribui proporcionalmente eventual desconto global do pedido sobre os itens,
 *   garantindo que a soma de `itemNet` coincida integralmente com `order.total`.
 * - Preserva `itemGross` compatível com `order.subtotal` (ou `order.total + order.discountTotal`).
 * - Aplica piso 0 em `itemGrossProfit` para que itens vendidos com prejuízo nunca gerem despesa negativa.
 */
function resolveOrderItemMetrics(
  order: Order,
  productMap: Map<string, Product>
): ResolvedOrderItemMetric[] {
  const items = Array.isArray(order.items) ? order.items : [];
  if (items.length === 0) return [];

  const orderTotal = Math.max(0, Number(order.total) || 0);
  const orderGross =
    order.subtotal && order.subtotal > 0
      ? order.subtotal
      : orderTotal + Math.max(0, Number(order.discountTotal) || 0);

  const rawItems = items.map((item) => {
    const qty = Math.max(0, Number(item.quantity) || 0);
    const unitPrice = Math.max(0, Number(item.unitPrice) || 0);
    const rawNet =
      item.totalPrice !== undefined && Number.isFinite(item.totalPrice)
        ? Math.max(0, item.totalPrice)
        : Math.max(0, unitPrice * qty - (item.discountValue || 0) + (item.additionValue || 0));
    const rawGross = Math.max(unitPrice * qty + Math.max(0, item.additionValue || 0), rawNet);
    const unitCost = resolveOrderItemUnitCost(item, order.companyId, productMap);
    return {
      orderItemId: item.id,
      productId: item.productId,
      quantity: qty,
      rawGross,
      rawNet,
      itemCmv: unitCost * qty,
    };
  });

  const sumRawNet = rawItems.reduce((acc, r) => acc + r.rawNet, 0);
  const sumRawGross = rawItems.reduce((acc, r) => acc + r.rawGross, 0);

  const netScale = sumRawNet > 0 ? orderTotal / sumRawNet : 0;
  const grossScale = sumRawGross > 0 && orderGross > 0 ? orderGross / sumRawGross : 1;

  return rawItems.map((r) => {
    const itemNet = sumRawNet > 0 ? r.rawNet * netScale : 0;
    const itemGross = r.rawGross * grossScale;
    const itemGrossProfit = Math.max(0, itemNet - r.itemCmv);
    return {
      orderItemId: r.orderItemId,
      productId: r.productId,
      quantity: r.quantity,
      itemGross,
      itemNet,
      itemCmv: r.itemCmv,
      itemGrossProfit,
    };
  });
}

function getActiveRulesForCompanyAndDate(
  companyId: string,
  dateIso: string,
  variableExpenses?: ManagerialVariableExpense[]
): NormalizedActiveVariableRule[] {
  const day = (dateIso || '').slice(0, 10);
  if (!companyId || !day) return [];

  const active: NormalizedActiveVariableRule[] = [];
  for (const exp of variableExpenses || []) {
    if (!exp || exp.companyId !== companyId) continue;
    const entry = getEffectiveVariableExpenseEntryForDate(exp, day);
    if (!entry || !Number.isFinite(entry.rate) || entry.rate <= 0) continue;
    if (exp.scope === 'produto' && entry.calculationType === 'valor_fixo_pedido') continue;
    if (exp.scope === 'produto' && !exp.productId) continue;

    active.push({
      expenseId: exp.id,
      companyId: exp.companyId,
      category: exp.category,
      description: exp.description,
      scope: exp.scope,
      productId: exp.scope === 'produto' ? exp.productId : undefined,
      applicationRule: exp.scope === 'produto' ? exp.applicationRule : 'adicional',
      calculationType: entry.calculationType,
      base:
        entry.calculationType === 'percentual'
          ? entry.base || 'faturamento_liquido'
          : undefined,
      rate: entry.rate,
    });
  }

  return active;
}

function evaluateSingleItemRule(
  rule: NormalizedActiveVariableRule,
  metrics: {
    quantity: number;
    itemGross: number;
    itemNet: number;
    itemGrossProfit: number;
  }
): number {
  if (!Number.isFinite(rule.rate) || rule.rate <= 0) return 0;

  if (rule.calculationType === 'valor_fixo_unidade') {
    return rule.rate * metrics.quantity;
  }

  if (rule.calculationType === 'percentual') {
    const base = rule.base || 'faturamento_liquido';
    if (base === 'faturamento_bruto') {
      return (metrics.itemGross * rule.rate) / 100;
    }
    if (base === 'lucro_bruto') {
      return (Math.max(0, metrics.itemGrossProfit) * rule.rate) / 100;
    }
    return (metrics.itemNet * rule.rate) / 100;
  }

  return 0;
}

function getReplacedCategoriesForProduct(
  activeRules: NormalizedActiveVariableRule[],
  productId: string
): Set<VariableExpenseCategory> {
  const replaced = new Set<VariableExpenseCategory>();
  for (const r of activeRules) {
    if (
      r.scope === 'produto' &&
      r.productId === productId &&
      r.applicationRule === 'substituir_geral_categoria'
    ) {
      replaced.add(r.category);
    }
  }
  return replaced;
}

function accumulateExpenseBreakdown(
  map: Map<string, OrderVariableExpenseBreakdownEntry>,
  rule: NormalizedActiveVariableRule,
  amount: number
): void {
  if (amount <= 0) return;
  const existing = map.get(rule.expenseId);
  if (existing) {
    existing.amount += amount;
  } else {
    map.set(rule.expenseId, {
      expenseId: rule.expenseId,
      companyId: rule.companyId,
      category: rule.category,
      categoryLabel: getVariableExpenseCategoryLabel(rule.category),
      description: rule.description,
      scope: rule.scope,
      ...(rule.productId ? { productId: rule.productId } : {}),
      applicationRule: rule.applicationRule,
      calculationType: rule.calculationType,
      ...(rule.base ? { base: rule.base } : {}),
      rate: rule.rate,
      amount,
    });
  }
}

// =========================================================================
// CÁLCULO DE DESPESAS VARIÁVEIS GERENCIAIS POR PEDIDO E POR DEVOLUÇÃO
// =========================================================================

/**
 * Calcula as despesas variáveis gerenciais cadastradas incidentes sobre um único pedido faturável,
 * respeitando isolamento por empresa (`companyId`), data da venda (vigência histórica),
 * escopo geral vs produto (`adicional` ou `substituir_geral_categoria`), percentuais e valores fixos.
 */
export function calculateOrderVariableExpenses(params: {
  order: Order;
  products: Product[];
  productMap?: Map<string, Product>;
  variableExpenses: ManagerialVariableExpense[];
}): OrderVariableExpenseEvaluation {
  const { order, products, variableExpenses } = params;
  const orderDate = (order.createdAt || '').slice(0, 10);

  if (!isBillableSaleOrder(order)) {
    return {
      orderId: order.id,
      companyId: order.companyId,
      orderDate,
      total: 0,
      orderLevelFixedTotal: 0,
      itemLevelTotal: 0,
      byExpense: [],
      byItem: [],
    };
  }

  const productMap =
    params.productMap ||
    (() => {
      const m = new Map<string, Product>();
      (products || []).forEach((p) => m.set(p.id, p));
      return m;
    })();

  const activeRules = getActiveRulesForCompanyAndDate(order.companyId, orderDate, variableExpenses);
  const resolvedItems = resolveOrderItemMetrics(order, productMap);

  if (activeRules.length === 0) {
    return {
      orderId: order.id,
      companyId: order.companyId,
      orderDate,
      total: 0,
      orderLevelFixedTotal: 0,
      itemLevelTotal: 0,
      byExpense: [],
      byItem: resolvedItems.map((it) => ({
        ...it,
        variableExpenseAmount: 0,
        appliedRules: [],
      })),
    };
  }

  const generalItemRules = activeRules.filter(
    (r) => r.scope === 'geral' && r.calculationType !== 'valor_fixo_pedido'
  );
  const orderLevelFixedRules = activeRules.filter(
    (r) => r.scope === 'geral' && r.calculationType === 'valor_fixo_pedido'
  );

  const byExpenseMap = new Map<string, OrderVariableExpenseBreakdownEntry>();
  const byItem: OrderVariableExpenseItemContribution[] = [];
  const itemReplacedSets: Array<Set<VariableExpenseCategory>> = [];
  let itemLevelTotal = 0;

  for (const item of resolvedItems) {
    const productRules = activeRules.filter(
      (r) =>
        r.scope === 'produto' &&
        r.productId === item.productId &&
        r.calculationType !== 'valor_fixo_pedido'
    );
    const replacedCategories = getReplacedCategoriesForProduct(activeRules, item.productId);
    itemReplacedSets.push(replacedCategories);

    const appliedForItem = [
      ...generalItemRules.filter((r) => !replacedCategories.has(r.category)),
      ...productRules,
    ];

    let itemVarTotal = 0;
    const itemAppliedEntries: OrderVariableExpenseBreakdownEntry[] = [];

    for (const rule of appliedForItem) {
      const amount = evaluateSingleItemRule(rule, item);
      if (amount > 0) {
        itemVarTotal += amount;
        accumulateExpenseBreakdown(byExpenseMap, rule, amount);
        itemAppliedEntries.push({
          expenseId: rule.expenseId,
          companyId: rule.companyId,
          category: rule.category,
          categoryLabel: getVariableExpenseCategoryLabel(rule.category),
          description: rule.description,
          scope: rule.scope,
          ...(rule.productId ? { productId: rule.productId } : {}),
          applicationRule: rule.applicationRule,
          calculationType: rule.calculationType,
          ...(rule.base ? { base: rule.base } : {}),
          rate: rule.rate,
          amount,
        });
      }
    }

    itemLevelTotal += itemVarTotal;
    byItem.push({
      ...item,
      variableExpenseAmount: itemVarTotal,
      appliedRules: itemAppliedEntries,
    });
  }

  let orderLevelFixedTotal = 0;
  if (resolvedItems.length > 0 || (order.total || 0) > 0) {
    for (const rule of orderLevelFixedRules) {
      const allItemsReplaceCategory =
        itemReplacedSets.length > 0 && itemReplacedSets.every((set) => set.has(rule.category));
      if (allItemsReplaceCategory) continue;
      if (rule.rate > 0) {
        orderLevelFixedTotal += rule.rate;
        accumulateExpenseBreakdown(byExpenseMap, rule, rule.rate);
      }
    }
  }

  return {
    orderId: order.id,
    companyId: order.companyId,
    orderDate,
    total: itemLevelTotal + orderLevelFixedTotal,
    orderLevelFixedTotal,
    itemLevelTotal,
    byExpense: Array.from(byExpenseMap.values()),
    byItem,
  };
}

/**
 * Calcula o estorno de despesas variáveis gerenciais gerado por uma devolução ativa:
 * - Usa SEMPRE a vigência da data da venda original (`originalOrder.createdAt`).
 * - Percentuais e `valor_fixo_unidade` estornam exatamente na proporção devolvida.
 * - `valor_fixo_pedido` NÃO estorna em devolução parcial e estorna 1 única vez no evento
 *   que completa 100% da devolução do pedido (evita estorno duplicado em parciais sucessivas).
 */
export function calculateSalesReturnVariableExpenseReversal(params: {
  salesReturn: SalesReturn;
  originalOrder?: Order;
  allOrderActiveReturns?: SalesReturn[];
  products: Product[];
  productMap?: Map<string, Product>;
  variableExpenses: ManagerialVariableExpense[];
}): SalesReturnVariableExpenseReversal {
  const { salesReturn, originalOrder, products, variableExpenses } = params;

  const companyId = originalOrder?.companyId || salesReturn.companyId;
  const anchorOrderDate = (
    originalOrder?.createdAt ||
    salesReturn.date ||
    salesReturn.createdAt ||
    ''
  ).slice(0, 10);

  if (
    salesReturn.status === 'cancelada' ||
    (originalOrder && !isBillableSaleOrder(originalOrder))
  ) {
    return {
      salesReturnId: salesReturn.id,
      orderId: salesReturn.orderId,
      companyId,
      anchorOrderDate,
      totalReversed: 0,
      orderLevelFixedReversed: 0,
      itemLevelReversed: 0,
      orderFixedFeeReversed: false,
      byExpense: [],
    };
  }

  const activeRules = getActiveRulesForCompanyAndDate(companyId, anchorOrderDate, variableExpenses);
  if (activeRules.length === 0) {
    return {
      salesReturnId: salesReturn.id,
      orderId: salesReturn.orderId,
      companyId,
      anchorOrderDate,
      totalReversed: 0,
      orderLevelFixedReversed: 0,
      itemLevelReversed: 0,
      orderFixedFeeReversed: false,
      byExpense: [],
    };
  }

  const productMap =
    params.productMap ||
    (() => {
      const m = new Map<string, Product>();
      (products || []).forEach((p) => m.set(p.id, p));
      return m;
    })();

  const origMetrics = originalOrder ? resolveOrderItemMetrics(originalOrder, productMap) : [];
  const origByItemId = new Map<string, ResolvedOrderItemMetric>();
  const origByProductId = new Map<string, ResolvedOrderItemMetric>();
  origMetrics.forEach((m) => {
    origByItemId.set(m.orderItemId, m);
    if (!origByProductId.has(m.productId)) {
      origByProductId.set(m.productId, m);
    }
  });

  const generalItemRules = activeRules.filter(
    (r) => r.scope === 'geral' && r.calculationType !== 'valor_fixo_pedido'
  );
  const orderLevelFixedRules = activeRules.filter(
    (r) => r.scope === 'geral' && r.calculationType === 'valor_fixo_pedido'
  );

  const byExpenseMap = new Map<string, OrderVariableExpenseBreakdownEntry>();
  let itemLevelReversed = 0;

  for (const retItem of salesReturn.items || []) {
    const retQty = Math.max(0, Number(retItem.quantity) || 0);
    if (retQty <= 0) continue;

    const orig = origByItemId.get(retItem.orderItemId) || origByProductId.get(retItem.productId);

    let retGross = 0;
    let retNet = 0;
    let retGrossProfit = 0;

    if (orig && orig.quantity > 0) {
      const ratio = retQty / orig.quantity;
      retGross = orig.itemGross * ratio;
      retNet = orig.itemNet * ratio;
      retGrossProfit = orig.itemGrossProfit * ratio;
    } else {
      retGross = Math.max(0, (Number(retItem.unitPrice) || 0) * retQty);
      retNet =
        retItem.totalNet !== undefined && Number.isFinite(retItem.totalNet)
          ? Math.max(0, retItem.totalNet)
          : Math.max(0, retGross - (Number(retItem.totalDiscount) || 0));
      const retCmv = Math.max(0, (Number(retItem.unitCost) || 0) * retQty);
      retGrossProfit = Math.max(0, retNet - retCmv);
    }

    const productRules = activeRules.filter(
      (r) =>
        r.scope === 'produto' &&
        r.productId === retItem.productId &&
        r.calculationType !== 'valor_fixo_pedido'
    );
    const replacedCategories = getReplacedCategoriesForProduct(activeRules, retItem.productId);

    const appliedRules = [
      ...generalItemRules.filter((r) => !replacedCategories.has(r.category)),
      ...productRules,
    ];

    for (const rule of appliedRules) {
      const amount = evaluateSingleItemRule(rule, {
        quantity: retQty,
        itemGross: retGross,
        itemNet: retNet,
        itemGrossProfit: retGrossProfit,
      });
      if (amount > 0) {
        itemLevelReversed += amount;
        accumulateExpenseBreakdown(byExpenseMap, rule, amount);
      }
    }
  }

  let shouldReverseOrderFixed = false;
  if (orderLevelFixedRules.length > 0) {
    if (originalOrder && origMetrics.length > 0) {
      const totalOriginalQty = origMetrics.reduce((s, m) => s + m.quantity, 0);
      const orderReturns = (
        params.allOrderActiveReturns && params.allOrderActiveReturns.length > 0
          ? params.allOrderActiveReturns
          : [salesReturn]
      )
        .filter((r) => r && r.orderId === salesReturn.orderId && r.status !== 'cancelada')
        .slice()
        .sort((a, b) => {
          const da = a.date || a.createdAt || '';
          const db = b.date || b.createdAt || '';
          if (da !== db) return da.localeCompare(db);
          return (a.id || '').localeCompare(b.id || '');
        });

      const currentIdx = orderReturns.findIndex((r) => r.id === salesReturn.id);
      const sumQty = (r: SalesReturn) =>
        (r.items || []).reduce((s, it) => s + Math.max(0, Number(it.quantity) || 0), 0);

      let cumBefore = 0;
      if (currentIdx > 0) {
        for (let i = 0; i < currentIdx; i++) {
          cumBefore += sumQty(orderReturns[i]);
        }
      }
      const cumAfter = cumBefore + sumQty(salesReturn);

      if (
        totalOriginalQty > 0 &&
        cumBefore < totalOriginalQty - 1e-9 &&
        (cumAfter >= totalOriginalQty - 1e-9 || salesReturn.returnType === 'total')
      ) {
        shouldReverseOrderFixed = true;
      }
    } else if (!originalOrder && salesReturn.returnType === 'total') {
      shouldReverseOrderFixed = true;
    }
  }

  let orderLevelFixedReversed = 0;
  let orderFixedFeeReversed = false;

  if (shouldReverseOrderFixed) {
    const origReplacedSets = origMetrics.map((m) =>
      getReplacedCategoriesForProduct(activeRules, m.productId)
    );
    for (const rule of orderLevelFixedRules) {
      const allItemsReplacedCategory =
        origReplacedSets.length > 0 && origReplacedSets.every((set) => set.has(rule.category));
      if (allItemsReplacedCategory) continue;
      if (rule.rate > 0) {
        orderLevelFixedReversed += rule.rate;
        orderFixedFeeReversed = true;
        accumulateExpenseBreakdown(byExpenseMap, rule, rule.rate);
      }
    }
  }

  return {
    salesReturnId: salesReturn.id,
    orderId: salesReturn.orderId,
    companyId,
    anchorOrderDate,
    totalReversed: itemLevelReversed + orderLevelFixedReversed,
    orderLevelFixedReversed,
    itemLevelReversed,
    orderFixedFeeReversed,
    byExpense: Array.from(byExpenseMap.values()),
  };
}

// =========================================================================
// TAXAS DE PAGAMENTO E COMISSÕES NATIVAS POR PEDIDO
// =========================================================================

/**
 * Sanitiza uma cópia defensiva da lista de formas de pagamento exclusivamente para o fluxo
 * da Rentabilidade por Pedido, protegendo a chamada a `resolvePaymentMethodFeeRate` contra
 * cadastros legados incompletos (`type`, `code` ou `name` nulos/indefinidos) sem modificar
 * `managerialResultEngine.ts` nem mutar os registros originais do ERP.
 */
export function sanitizePaymentMethodsForOrderProfitability(
  paymentMethods?: PaymentMethodRecord[] | null
): PaymentMethodRecord[] {
  if (!Array.isArray(paymentMethods)) return [];

  const sanitized: PaymentMethodRecord[] = [];
  for (const raw of paymentMethods) {
    if (!raw || typeof raw !== 'object') continue;
    const rawType = typeof raw.type === 'string' ? raw.type : '';
    const rawCode = typeof raw.code === 'string' ? raw.code : '';
    const rawName = typeof raw.name === 'string' ? raw.name : '';

    // Descarta registros completamente vazios/inválidos sem interromper o relatório
    if (!rawType.trim() && !rawCode.trim() && !rawName.trim()) continue;

    const rawFee = Number(raw.feePercent);
    sanitized.push({
      ...raw,
      type: rawType as PaymentMethodRecord['type'],
      code: rawCode,
      name: rawName,
      feePercent: Number.isFinite(rawFee) && rawFee > 0 ? rawFee : 0,
    });
  }
  return sanitized;
}

/**
 * Calcula a taxa do meio de pagamento de um pedido reutilizando `resolvePaymentMethodFeeRate`
 * sobre uma cópia sanitizada dos métodos de pagamento.
 * Regra definitiva: mantém integralmente a taxa originalmente calculada sobre a transação;
 * somente abate eventual estorno efetivo e comprovado registrado explicitamente em
 * `SalesReturn.reversedPaymentFeeAmount` (jamais presume estorno apenas pela devolução).
 */
export function calculateOrderPaymentMethodFees(
  order: Order,
  paymentMethods: PaymentMethodRecord[],
  linkedActiveReturns: SalesReturn[]
): OrderPaymentFeeResult {
  if (!isBillableSaleOrder(order)) {
    return { grossFee: 0, confirmedFeeReversed: 0, netFee: 0, segments: [] };
  }

  const safePaymentMethods = sanitizePaymentMethodsForOrderProfitability(paymentMethods);
  const segments: OrderPaymentFeeSegment[] = [];
  let grossFee = 0;

  if (
    order.paymentMethod === 'multiplo' &&
    Array.isArray(order.multiplePayments) &&
    order.multiplePayments.length > 0
  ) {
    for (const mp of order.multiplePayments) {
      if (!mp || typeof mp !== 'object') continue;
      const safeMethodKey = typeof mp.method === 'string' ? mp.method : '';
      const rate = resolvePaymentMethodFeeRate(safeMethodKey, safePaymentMethods);
      const amount = Math.max(0, Number(mp.amount) || 0);
      const feeAmount = rate > 0 && amount > 0 ? (amount * rate) / 100 : 0;
      grossFee += feeAmount;
      segments.push({
        method: safeMethodKey,
        amount,
        feeRatePercent: rate,
        feeAmount,
      });
    }
  } else {
    const safeMethodKey = typeof order.paymentMethod === 'string' ? order.paymentMethod : '';
    const rate = resolvePaymentMethodFeeRate(safeMethodKey, safePaymentMethods);
    const amount = Math.max(0, Number(order.total) || 0);
    const feeAmount = rate > 0 && amount > 0 ? (amount * rate) / 100 : 0;
    grossFee = feeAmount;
    segments.push({
      method: safeMethodKey,
      amount,
      feeRatePercent: rate,
      feeAmount,
    });
  }

  const confirmedFeeReversed = (linkedActiveReturns || []).reduce((sum, ret) => {
    if (!ret || ret.status === 'cancelada') return sum;
    const confirmed = Number(ret.reversedPaymentFeeAmount);
    return sum + (Number.isFinite(confirmed) && confirmed > 0 ? confirmed : 0);
  }, 0);

  return {
    grossFee,
    confirmedFeeReversed,
    netFee: Math.max(0, grossFee - confirmedFeeReversed),
    segments,
  };
}

/**
 * Calcula a comissão nativa do vendedor vinculada ao pedido, abatendo comissões
 * efetivamente estornadas nas devoluções ativas vinculadas ao pedido (sem duplicidade).
 */
export function calculateOrderNativeCommission(
  order: Order,
  userMap: Map<string, User>,
  linkedActiveReturns: SalesReturn[]
): OrderNativeCommissionResult {
  const seller = userMap.get(order.userId);
  const sellerName = seller?.name || order.userName || 'Não informado';
  const rate =
    seller?.commissionPercent && Number.isFinite(seller.commissionPercent) && seller.commissionPercent > 0
      ? seller.commissionPercent
      : 0;

  if (!isBillableSaleOrder(order)) {
    return {
      sellerId: order.userId,
      sellerName,
      commissionRatePercent: rate,
      grossCommission: 0,
      reversedCommission: 0,
      netCommission: 0,
    };
  }

  const orderTotal = Math.max(0, Number(order.total) || 0);
  const grossCommission = rate > 0 && orderTotal > 0 ? (orderTotal * rate) / 100 : 0;

  const reversedCommission = (linkedActiveReturns || []).reduce((sum, ret) => {
    if (!ret || ret.status === 'cancelada') return sum;
    const rev = Number(ret.reversedCommissionAmount);
    return sum + (Number.isFinite(rev) && rev > 0 ? rev : 0);
  }, 0);

  return {
    sellerId: order.userId,
    sellerName,
    commissionRatePercent: rate,
    grossCommission,
    reversedCommission,
    netCommission: Math.max(0, grossCommission - reversedCommission),
  };
}

// =========================================================================
// APROPRIAÇÃO MENSAL DE DESPESAS FIXAS POR EMPRESA (MÊS ENCERRADO VS EM ANDAMENTO)
// =========================================================================

export interface MonthlyCompanyFixedAccrualBase {
  companyId: string;
  monthKey: string; // YYYY-MM
  monthStartDate: string;
  accrualEndDate: string; // vazio se mês futuro
  daysInMonth: number;
  daysConsidered: number;
  isProvisional: boolean;
  monthlyAccruedFixedExpenses: number;
}

/**
 * Calcula o total de despesas fixas apropriadas para uma empresa específica em um mês-calendário:
 * - Mês encerrado (`monthKey < todayMonthKey`): apropria todos os dias reais do mês (28/29/30/31).
 * - Mês em andamento (`monthKey === todayMonthKey`): apropria somente de 01 até `todayIso` (`isProvisional = true`).
 * - Mês futuro (`monthKey > todayMonthKey`): apropriação 0 (`isProvisional = true`).
 * Respeita integralmente vigências, reajustes, correções e inativações via `calculateDailyFixedExpenseAccrual`.
 */
export function calculateMonthlyCompanyFixedAccrual(params: {
  companyId: string;
  monthKey: string; // YYYY-MM
  fixedExpenses: ManagerialFixedExpense[];
  todayIso: string;
}): MonthlyCompanyFixedAccrualBase {
  const { companyId, monthKey, fixedExpenses, todayIso } = params;
  const [yStr, mStr] = (monthKey || '').split('-');
  const year = Number(yStr) || new Date().getFullYear();
  const month = Math.min(12, Math.max(1, Number(mStr) || 1));
  const daysInMonth = getDaysInMonth(year, month);
  const monthStartDate = formatIsoDateUTC(year, month, 1);
  const monthEndDate = formatIsoDateUTC(year, month, daysInMonth);

  const todayClean = (todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const todayMonthKey = todayClean.slice(0, 7);

  let accrualEndDate = '';
  let isProvisional = false;

  if (monthKey < todayMonthKey) {
    accrualEndDate = monthEndDate;
    isProvisional = false;
  } else if (monthKey === todayMonthKey) {
    isProvisional = true;
    if (todayClean < monthStartDate) {
      accrualEndDate = '';
    } else if (todayClean > monthEndDate) {
      accrualEndDate = monthEndDate;
    } else {
      accrualEndDate = todayClean;
    }
  } else {
    isProvisional = true;
    accrualEndDate = '';
  }

  const dates = accrualEndDate ? enumerateDatesInclusive(monthStartDate, accrualEndDate) : [];
  const companyFixed = (fixedExpenses || []).filter(
    (exp) => exp && exp.companyId === companyId
  );

  let monthlyAccruedFixedExpenses = 0;
  for (const exp of companyFixed) {
    for (const dayIso of dates) {
      const { accrued } = calculateDailyFixedExpenseAccrual(exp, dayIso);
      if (accrued > 0) {
        monthlyAccruedFixedExpenses += accrued;
      }
    }
  }

  return {
    companyId,
    monthKey,
    monthStartDate,
    accrualEndDate,
    daysInMonth,
    daysConsidered: dates.length,
    isProvisional,
    monthlyAccruedFixedExpenses,
  };
}

// =========================================================================
// MOTOR COMPLETO DO RELATÓRIO DE RENTABILIDADE ESTIMADA POR PEDIDO
// =========================================================================

interface EvaluatedOrderBase {
  order: Order;
  orderDate: string;
  monthKey: string;
  grossRevenue: number;
  commercialDiscounts: number;
  orderTotalOriginal: number;
  returnsDeduction: number;
  netRevenue: number;
  grossCmv: number;
  cmvReversedByReturns: number;
  cmvLostByReturns: number;
  cmv: number;
  grossProfit: number;
  costOrigin: OrderItemCostOrigin;
  costOriginItemCounts: OrderCostOriginCounts;
  hasNonHistoricalCost: boolean;
  hasMissingCost: boolean;
  isMixedCostOrigin: boolean;
  paymentFees: OrderPaymentFeeResult;
  commission: OrderNativeCommissionResult;
  manualVariableExpensesGross: number;
  manualVariableExpensesReversed: number;
  manualVariableExpenses: number;
  manualVariableBreakdown: OrderVariableExpenseNetEntry[];
  totalVariableExpenses: number;
  returnsDetail: OrderProfitabilityReturnDetail[];
  hasReturnAfterSaleMonth: boolean;
  hasReturnAfterReportPeriodEnd: boolean;
  latestReturnDate?: string;
}

function evaluateOrderBaseBeforeFixedAllocation(params: {
  order: Order;
  linkedActiveReturns: SalesReturn[];
  products: Product[];
  productMap: Map<string, Product>;
  paymentMethods: PaymentMethodRecord[];
  userMap: Map<string, User>;
  variableExpenses: ManagerialVariableExpense[];
  reportPeriodEndDate: string;
}): EvaluatedOrderBase {
  const {
    order,
    linkedActiveReturns,
    products,
    productMap,
    paymentMethods,
    userMap,
    variableExpenses,
    reportPeriodEndDate,
  } = params;

  const orderDate = (order.createdAt || '').slice(0, 10);
  const monthKey = orderDate.slice(0, 7);

  const orderTotalOriginal = Math.max(0, Number(order.total) || 0);
  const grossRevenue =
    order.subtotal && order.subtotal > 0
      ? order.subtotal
      : orderTotalOriginal + Math.max(0, Number(order.discountTotal) || 0);
  const commercialDiscounts = Math.max(0, grossRevenue - orderTotalOriginal);

  // CMV bruto do pedido + rastreamento de origem do custo (somente transparência, sem alterar valores)
  let grossCmv = 0;
  const costOriginItemCounts: OrderCostOriginCounts = {
    historico: 0,
    custo_atual_empresa: 0,
    custo_atual_geral: 0,
    ausente: 0,
  };
  for (const item of order.items || []) {
    const { unitCost, costOrigin } = resolveOrderItemUnitCostWithOrigin(
      item,
      order.companyId,
      productMap
    );
    costOriginItemCounts[costOrigin] += 1;
    grossCmv += unitCost * Math.max(0, Number(item.quantity) || 0);
  }
  const costOriginSummary = summarizeOrderCostOrigin(costOriginItemCounts);

  // Devoluções ativas vinculadas ao pedido (ordenadas cronologicamente para controle exato de valor_fixo_pedido)
  const sortedReturns = (linkedActiveReturns || [])
    .filter((r) => r && r.status !== 'cancelada')
    .slice()
    .sort((a, b) => {
      const da = a.date || a.createdAt || '';
      const db = b.date || b.createdAt || '';
      if (da !== db) return da.localeCompare(db);
      return (a.id || '').localeCompare(b.id || '');
    });

  // Despesas variáveis gerenciais brutas do pedido
  const varGrossEval = calculateOrderVariableExpenses({
    order,
    products,
    productMap,
    variableExpenses,
  });

  const breakdownMap = new Map<string, OrderVariableExpenseNetEntry>();
  for (const entry of varGrossEval.byExpense) {
    breakdownMap.set(entry.expenseId, {
      expenseId: entry.expenseId,
      companyId: entry.companyId,
      category: entry.category,
      categoryLabel: entry.categoryLabel,
      description: entry.description,
      scope: entry.scope,
      ...(entry.productId ? { productId: entry.productId } : {}),
      applicationRule: entry.applicationRule,
      calculationType: entry.calculationType,
      ...(entry.base ? { base: entry.base } : {}),
      rate: entry.rate,
      grossAmount: entry.amount,
      reversedAmount: 0,
      netAmount: entry.amount,
    });
  }

  let returnsDeduction = 0;
  let cmvReversedByReturns = 0;
  let cmvLostByReturns = 0;
  let manualVariableExpensesReversed = 0;
  let hasReturnAfterSaleMonth = false;
  let hasReturnAfterReportPeriodEnd = false;
  let latestReturnDate: string | undefined;
  const returnsDetail: OrderProfitabilityReturnDetail[] = [];

  for (const ret of sortedReturns) {
    const retDate = (ret.date || ret.createdAt || '').slice(0, 10);
    const retMonthKey = retDate.slice(0, 7);
    const isAfterSaleMonth = Boolean(retMonthKey && monthKey && retMonthKey > monthKey);
    const isAfterReportPeriodEnd = Boolean(
      retDate && reportPeriodEndDate && retDate > reportPeriodEndDate
    );

    if (isAfterSaleMonth) hasReturnAfterSaleMonth = true;
    if (isAfterReportPeriodEnd) hasReturnAfterReportPeriodEnd = true;
    if (!latestReturnDate || retDate > latestReturnDate) {
      latestReturnDate = retDate;
    }

    const retReturned = Math.max(0, Number(ret.totalReturned) || 0);
    const retCmvRev = Math.max(0, Number(ret.totalCmvReversed) || 0);
    const retCmvLost = Math.max(0, Number(ret.totalCmvLost) || 0);
    const retCommRev = Math.max(0, Number(ret.reversedCommissionAmount) || 0);
    const retFeeRevConfirmed = Math.max(0, Number(ret.reversedPaymentFeeAmount) || 0);

    const varReversal = calculateSalesReturnVariableExpenseReversal({
      salesReturn: ret,
      originalOrder: order,
      allOrderActiveReturns: sortedReturns,
      products,
      productMap,
      variableExpenses,
    });

    returnsDeduction += retReturned;
    cmvReversedByReturns += retCmvRev;
    cmvLostByReturns += retCmvLost;
    manualVariableExpensesReversed += varReversal.totalReversed;

    for (const revEntry of varReversal.byExpense) {
      const existing = breakdownMap.get(revEntry.expenseId);
      if (existing) {
        existing.reversedAmount += revEntry.amount;
        existing.netAmount = Math.max(0, existing.grossAmount - existing.reversedAmount);
      } else {
        breakdownMap.set(revEntry.expenseId, {
          expenseId: revEntry.expenseId,
          companyId: revEntry.companyId,
          category: revEntry.category,
          categoryLabel: revEntry.categoryLabel,
          description: revEntry.description,
          scope: revEntry.scope,
          ...(revEntry.productId ? { productId: revEntry.productId } : {}),
          applicationRule: revEntry.applicationRule,
          calculationType: revEntry.calculationType,
          ...(revEntry.base ? { base: revEntry.base } : {}),
          rate: revEntry.rate,
          grossAmount: 0,
          reversedAmount: revEntry.amount,
          netAmount: 0,
        });
      }
    }

    returnsDetail.push({
      returnId: ret.id,
      returnNumber: ret.number || ret.id,
      returnDate: retDate,
      returnType: ret.returnType,
      totalReturned: retReturned,
      cmvReversed: retCmvRev,
      cmvLost: retCmvLost,
      reversedCommission: retCommRev,
      reversedPaymentFeeConfirmed: retFeeRevConfirmed,
      reversedVariableExpenses: varReversal.totalReversed,
      orderFixedFeeReversed: varReversal.orderFixedFeeReversed,
      isAfterSaleMonth,
      isAfterReportPeriodEnd,
    });
  }

  const netRevenue = Math.max(0, orderTotalOriginal - returnsDeduction);
  const cmv = Math.max(0, grossCmv - cmvReversedByReturns);
  const grossProfit = netRevenue - cmv;

  const paymentFees = calculateOrderPaymentMethodFees(order, paymentMethods, sortedReturns);
  const commission = calculateOrderNativeCommission(order, userMap, sortedReturns);

  const manualVariableExpensesGross = varGrossEval.total;
  const manualVariableExpenses = Math.max(
    0,
    manualVariableExpensesGross - manualVariableExpensesReversed
  );

  const totalVariableExpenses =
    paymentFees.netFee + commission.netCommission + manualVariableExpenses;

  const manualVariableBreakdown = Array.from(breakdownMap.values()).sort(
    (a, b) => b.netAmount - a.netAmount || a.description.localeCompare(b.description, 'pt-BR')
  );

  return {
    order,
    orderDate,
    monthKey,
    grossRevenue,
    commercialDiscounts,
    orderTotalOriginal,
    returnsDeduction,
    netRevenue,
    grossCmv,
    cmvReversedByReturns,
    cmvLostByReturns,
    cmv,
    grossProfit,
    costOrigin: costOriginSummary.costOrigin,
    costOriginItemCounts,
    hasNonHistoricalCost: costOriginSummary.hasNonHistoricalCost,
    hasMissingCost: costOriginSummary.hasMissingCost,
    isMixedCostOrigin: costOriginSummary.isMixedCostOrigin,
    paymentFees,
    commission,
    manualVariableExpensesGross,
    manualVariableExpensesReversed,
    manualVariableExpenses,
    manualVariableBreakdown,
    totalVariableExpenses,
    returnsDetail,
    hasReturnAfterSaleMonth,
    hasReturnAfterReportPeriodEnd,
    latestReturnDate,
  };
}

/**
 * Calcula o relatório completo de Rentabilidade Estimada por Pedido para Matriz, Filial ou Consolidado.
 *
 * Garantias:
 * - Denominador do rateio fixo é sempre o faturamento líquido mensal da empresa no mês-calendário,
 *   calculado sobre TODOS os pedidos faturáveis do mês independentemente dos filtros de data parcial,
 *   número de pedido, cliente ou vendedor.
 * - Matriz e Filial nunca compartilham regras, despesas ou denominadores.
 * - No Consolidado, cada pedido utiliza estritamente sua própria empresa e o resultado consolidado
 *   é a soma aritmética exata das unidades.
 */
export function calculateOrderProfitabilityReport(params: {
  orders: Order[];
  salesReturns: SalesReturn[];
  products: Product[];
  paymentMethods: PaymentMethodRecord[];
  users: User[];
  companies: Company[];
  fixedExpenses: ManagerialFixedExpense[];
  variableExpenses: ManagerialVariableExpense[];
  companyFilter: string; // 'todas' ou ID da empresa
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  /** Data de referência do dia atual (padrão: hoje UTC YYYY-MM-DD) */
  todayIso?: string;
  /** Filtros de visualização opcionais (NUNCA alteram o denominador mensal do rateio fixo) */
  searchOrderNumber?: string;
  searchCustomer?: string;
  searchSeller?: string;
  sellerId?: string;
}): OrderProfitabilityReportResult {
  const {
    orders,
    salesReturns,
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses,
    variableExpenses,
    companyFilter,
  } = params;

  const startDate = (params.startDate || '').slice(0, 10);
  const endDate = (params.endDate || '').slice(0, 10);
  const todayIso = (params.todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const monthsCovered = enumerateMonthsInRange(startDate, endDate);
  const monthsCoveredSet = new Set(monthsCovered);

  const productMap = new Map<string, Product>();
  (products || []).forEach((p) => productMap.set(p.id, p));

  const userMap = new Map<string, User>();
  (users || []).forEach((u) => userMap.set(u.id, u));

  const companyNameMap = new Map<string, string>();
  (companies || []).forEach((c) => companyNameMap.set(c.id, c.tradeName || c.name));

  // Determina empresas-alvo respeitando companyFilter
  const targetCompanyIds: string[] = (() => {
    if (companyFilter && companyFilter !== 'todas') {
      return [companyFilter];
    }
    const ids = new Set<string>();
    (companies || []).forEach((c) => {
      if (c?.id) ids.add(c.id);
    });
    (orders || []).forEach((o) => {
      if (o?.companyId && isBillableSaleOrder(o)) ids.add(o.companyId);
    });
    (fixedExpenses || []).forEach((f) => {
      if (f?.companyId) ids.add(f.companyId);
    });
    (variableExpenses || []).forEach((v) => {
      if (v?.companyId) ids.add(v.companyId);
    });
    return Array.from(ids);
  })();
  const targetCompanySet = new Set(targetCompanyIds);

  // Indexa pedidos por ID para validar cancelamento de devoluções vinculadas
  const ordersById = new Map<string, Order>();
  (orders || []).forEach((o) => {
    if (o?.id) ordersById.set(o.id, o);
  });

  // Indexa TODAS as devoluções ativas por orderId (independentemente da data da devolução!)
  const activeReturnsByOrderId = new Map<string, SalesReturn[]>();
  (salesReturns || []).forEach((ret) => {
    if (!ret || ret.status === 'cancelada') return;
    const linked = ordersById.get(ret.orderId);
    if (linked && !isBillableSaleOrder(linked)) return;
    const list = activeReturnsByOrderId.get(ret.orderId) || [];
    list.push(ret);
    activeReturnsByOrderId.set(ret.orderId, list);
  });

  // Agrupa TODOS os pedidos faturáveis das empresas-alvo nos meses-calendário abrangidos
  // (fundamental: garante que o denominador mensal considere o mês inteiro da empresa)
  const monthOrdersByKey = new Map<string, EvaluatedOrderBase[]>();
  const makeCompanyMonthKey = (compId: string, monthKey: string) => `${compId}::${monthKey}`;

  for (const ord of orders || []) {
    if (!ord || !targetCompanySet.has(ord.companyId)) continue;
    if (!isBillableSaleOrder(ord)) continue;
    const orderDate = (ord.createdAt || '').slice(0, 10);
    const monthKey = orderDate.slice(0, 7);
    if (!monthsCoveredSet.has(monthKey)) continue;

    const evaluated = evaluateOrderBaseBeforeFixedAllocation({
      order: ord,
      linkedActiveReturns: activeReturnsByOrderId.get(ord.id) || [],
      products,
      productMap,
      paymentMethods,
      userMap,
      variableExpenses: variableExpenses || [],
      reportPeriodEndDate: endDate,
    });

    const key = makeCompanyMonthKey(ord.companyId, monthKey);
    const list = monthOrdersByKey.get(key) || [];
    list.push(evaluated);
    monthOrdersByKey.set(key, list);
  }

  // Normaliza filtros opcionais de visualização
  const qOrderNumber = (params.searchOrderNumber || '').trim().toLowerCase();
  const qCustomer = (params.searchCustomer || '').trim().toLowerCase();
  const qSeller = (params.searchSeller || '').trim().toLowerCase();
  const filterSellerId = (params.sellerId || '').trim();

  const matchesDisplayFilters = (base: EvaluatedOrderBase): boolean => {
    if (base.orderDate < startDate || base.orderDate > endDate) return false;
    if (qOrderNumber) {
      const num = (base.order.number || base.order.id || '').toLowerCase();
      if (!num.includes(qOrderNumber)) return false;
    }
    if (qCustomer) {
      const cust = (base.order.customerName || '').toLowerCase();
      if (!cust.includes(qCustomer)) return false;
    }
    if (filterSellerId && base.order.userId !== filterSellerId) {
      return false;
    }
    if (qSeller) {
      const seller = base.commission.sellerName.toLowerCase();
      if (!seller.includes(qSeller)) return false;
    }
    return true;
  };

  // Processa cada par (empresa, mês-calendário) de forma totalmente independente
  const displayedOrders: OrderProfitabilityItem[] = [];
  const byCompanyMonth: CompanyMonthFixedReconciliation[] = [];

  for (const companyId of targetCompanyIds) {
    const companyName = companyNameMap.get(companyId) || companyId;

    for (const monthKey of monthsCovered) {
      const fixedBase = calculateMonthlyCompanyFixedAccrual({
        companyId,
        monthKey,
        fixedExpenses: fixedExpenses || [],
        todayIso,
      });

      const key = makeCompanyMonthKey(companyId, monthKey);
      const allMonthOrders = monthOrdersByKey.get(key) || [];

      const monthlyNetRevenue = allMonthOrders.reduce((s, o) => s + o.netRevenue, 0);

      // Conta dias com vendas dentro do intervalo de apropriação do mês
      const saleDaysInAccrualWindow = new Set<string>();
      for (const ord of allMonthOrders) {
        if (
          fixedBase.accrualEndDate &&
          ord.orderDate >= fixedBase.monthStartDate &&
          ord.orderDate <= fixedBase.accrualEndDate
        ) {
          saleDaysInAccrualWindow.add(ord.orderDate);
        }
      }
      const daysWithSalesCount = saleDaysInAccrualWindow.size;
      const daysWithoutSalesCount = Math.max(0, fixedBase.daysConsidered - daysWithSalesCount);

      let allocatedToDisplayedOrders = 0;
      let allocatedToOtherOrdersInMonth = 0;

      for (const base of allMonthOrders) {
        const shareRatio =
          monthlyNetRevenue > 0 && base.netRevenue > 0 ? base.netRevenue / monthlyNetRevenue : 0;
        const allocatedFixedExpense =
          shareRatio > 0 ? shareRatio * fixedBase.monthlyAccruedFixedExpenses : 0;

        if (matchesDisplayFilters(base)) {
          allocatedToDisplayedOrders += allocatedFixedExpense;

          const grossMarginPercent =
            base.netRevenue > 0 ? (base.grossProfit / base.netRevenue) * 100 : null;
          const estimatedNetProfit =
            base.grossProfit - base.totalVariableExpenses - allocatedFixedExpense;
          const estimatedNetMarginPercent =
            base.netRevenue > 0 ? (estimatedNetProfit / base.netRevenue) * 100 : null;

          displayedOrders.push({
            orderId: base.order.id,
            orderNumber: base.order.number || base.order.id,
            companyId: base.order.companyId,
            companyName,
            orderDate: base.orderDate,
            monthKey: base.monthKey,
            ...(base.order.customerId ? { customerId: base.order.customerId } : {}),
            customerName: base.order.customerName || 'Consumidor Final',
            sellerId: base.commission.sellerId,
            sellerName: base.commission.sellerName,
            paymentMethod: base.order.paymentMethod,
            itemsCount: Array.isArray(base.order.items) ? base.order.items.length : 0,
            grossRevenue: base.grossRevenue,
            commercialDiscounts: base.commercialDiscounts,
            orderTotalOriginal: base.orderTotalOriginal,
            returnsDeduction: base.returnsDeduction,
            netRevenue: base.netRevenue,
            grossCmv: base.grossCmv,
            cmvReversedByReturns: base.cmvReversedByReturns,
            cmvLostByReturns: base.cmvLostByReturns,
            cmv: base.cmv,
            grossProfit: base.grossProfit,
            grossMarginPercent,
            costOrigin: base.costOrigin,
            costOriginItemCounts: base.costOriginItemCounts,
            hasNonHistoricalCost: base.hasNonHistoricalCost,
            hasMissingCost: base.hasMissingCost,
            isMixedCostOrigin: base.isMixedCostOrigin,
            paymentMethodFeesGross: base.paymentFees.grossFee,
            paymentMethodFeesReversedConfirmed: base.paymentFees.confirmedFeeReversed,
            paymentMethodFees: base.paymentFees.netFee,
            paymentFeeSegments: base.paymentFees.segments,
            salesCommissionRatePercent: base.commission.commissionRatePercent,
            salesCommissionsGross: base.commission.grossCommission,
            salesCommissionsReversed: base.commission.reversedCommission,
            salesCommissions: base.commission.netCommission,
            manualVariableExpensesGross: base.manualVariableExpensesGross,
            manualVariableExpensesReversed: base.manualVariableExpensesReversed,
            manualVariableExpenses: base.manualVariableExpenses,
            manualVariableBreakdown: base.manualVariableBreakdown,
            totalVariableExpenses: base.totalVariableExpenses,
            monthlyCompanyFixedBase: fixedBase.monthlyAccruedFixedExpenses,
            monthlyCompanyNetRevenueBase: monthlyNetRevenue,
            fixedAllocationSharePercent: shareRatio * 100,
            allocatedFixedExpense,
            isProvisionalFixedAllocation: fixedBase.isProvisional,
            estimatedNetProfit,
            estimatedNetMarginPercent,
            hasReturns: base.returnsDetail.length > 0,
            hasReturnAfterSaleMonth: base.hasReturnAfterSaleMonth,
            hasReturnAfterReportPeriodEnd: base.hasReturnAfterReportPeriodEnd,
            ...(base.latestReturnDate ? { latestReturnDate: base.latestReturnDate } : {}),
            returnsDetail: base.returnsDetail,
          });
        } else {
          allocatedToOtherOrdersInMonth += allocatedFixedExpense;
        }
      }

      const unabsorbedFixedExpenses =
        monthlyNetRevenue > 0 ? 0 : fixedBase.monthlyAccruedFixedExpenses;

      byCompanyMonth.push({
        companyId,
        companyName,
        monthKey,
        monthStartDate: fixedBase.monthStartDate,
        accrualEndDate: fixedBase.accrualEndDate,
        daysInMonth: fixedBase.daysInMonth,
        daysConsidered: fixedBase.daysConsidered,
        daysWithSalesCount,
        daysWithoutSalesCount,
        isProvisional: fixedBase.isProvisional,
        monthlyBillableOrdersCount: allMonthOrders.length,
        monthlyNetRevenue,
        monthlyAccruedFixedExpenses: fixedBase.monthlyAccruedFixedExpenses,
        allocatedToDisplayedOrders,
        allocatedToOtherOrdersInMonth,
        unabsorbedFixedExpenses,
        fixedLoadPercentOfMonthlyNetRevenue:
          monthlyNetRevenue > 0
            ? (fixedBase.monthlyAccruedFixedExpenses / monthlyNetRevenue) * 100
            : null,
      });
    }
  }

  // Ordenação padrão: data mais recente primeiro, desempate por número do pedido
  displayedOrders.sort((a, b) => {
    if (a.orderDate !== b.orderDate) return b.orderDate.localeCompare(a.orderDate);
    return b.orderNumber.localeCompare(a.orderNumber, 'pt-BR');
  });

  // Consolidação dos indicadores dos pedidos exibidos
  let grossRevenue = 0;
  let commercialDiscounts = 0;
  let returnsDeduction = 0;
  let netRevenue = 0;
  let grossCmv = 0;
  let cmvReversedByReturns = 0;
  let cmvLostByReturns = 0;
  let cmv = 0;
  let grossProfit = 0;
  let paymentMethodFeesGross = 0;
  let paymentMethodFeesReversedConfirmed = 0;
  let paymentMethodFees = 0;
  let salesCommissionsGross = 0;
  let salesCommissionsReversed = 0;
  let salesCommissions = 0;
  let manualVariableExpensesGross = 0;
  let manualVariableExpensesReversed = 0;
  let manualVariableExpenses = 0;
  let totalVariableExpenses = 0;
  let allocatedFixedExpenses = 0;
  let estimatedNetProfit = 0;
  let ordersWithReturnsCount = 0;
  let ordersWithPostSaleReturnCount = 0;
  let hasProvisionalFixedAllocation = false;
  const costOriginOrderCounts: OrderCostOriginCounts = {
    historico: 0,
    custo_atual_empresa: 0,
    custo_atual_geral: 0,
    ausente: 0,
  };
  const costOriginItemCounts: OrderCostOriginCounts = {
    historico: 0,
    custo_atual_empresa: 0,
    custo_atual_geral: 0,
    ausente: 0,
  };
  let ordersWithNonHistoricalCostCount = 0;
  let ordersWithMissingCostCount = 0;

  for (const item of displayedOrders) {
    grossRevenue += item.grossRevenue;
    commercialDiscounts += item.commercialDiscounts;
    returnsDeduction += item.returnsDeduction;
    netRevenue += item.netRevenue;
    grossCmv += item.grossCmv;
    cmvReversedByReturns += item.cmvReversedByReturns;
    cmvLostByReturns += item.cmvLostByReturns;
    cmv += item.cmv;
    grossProfit += item.grossProfit;
    paymentMethodFeesGross += item.paymentMethodFeesGross;
    paymentMethodFeesReversedConfirmed += item.paymentMethodFeesReversedConfirmed;
    paymentMethodFees += item.paymentMethodFees;
    salesCommissionsGross += item.salesCommissionsGross;
    salesCommissionsReversed += item.salesCommissionsReversed;
    salesCommissions += item.salesCommissions;
    manualVariableExpensesGross += item.manualVariableExpensesGross;
    manualVariableExpensesReversed += item.manualVariableExpensesReversed;
    manualVariableExpenses += item.manualVariableExpenses;
    totalVariableExpenses += item.totalVariableExpenses;
    allocatedFixedExpenses += item.allocatedFixedExpense;
    estimatedNetProfit += item.estimatedNetProfit;
    if (item.hasReturns) ordersWithReturnsCount += 1;
    if (item.hasReturnAfterSaleMonth || item.hasReturnAfterReportPeriodEnd) {
      ordersWithPostSaleReturnCount += 1;
    }
    if (item.isProvisionalFixedAllocation) hasProvisionalFixedAllocation = true;
    costOriginOrderCounts[item.costOrigin] += 1;
    costOriginItemCounts.historico += item.costOriginItemCounts.historico;
    costOriginItemCounts.custo_atual_empresa += item.costOriginItemCounts.custo_atual_empresa;
    costOriginItemCounts.custo_atual_geral += item.costOriginItemCounts.custo_atual_geral;
    costOriginItemCounts.ausente += item.costOriginItemCounts.ausente;
    if (item.hasNonHistoricalCost) ordersWithNonHistoricalCostCount += 1;
    if (item.hasMissingCost) ordersWithMissingCostCount += 1;
  }

  if (!hasProvisionalFixedAllocation) {
    hasProvisionalFixedAllocation = byCompanyMonth.some((r) => r.isProvisional);
  }

  const summary: OrderProfitabilitySummary = {
    ordersCount: displayedOrders.length,
    ordersWithReturnsCount,
    ordersWithPostSaleReturnCount,
    grossRevenue,
    commercialDiscounts,
    returnsDeduction,
    netRevenue,
    grossCmv,
    cmvReversedByReturns,
    cmvLostByReturns,
    cmv,
    grossProfit,
    grossMarginPercent: netRevenue > 0 ? (grossProfit / netRevenue) * 100 : null,
    paymentMethodFeesGross,
    paymentMethodFeesReversedConfirmed,
    paymentMethodFees,
    salesCommissionsGross,
    salesCommissionsReversed,
    salesCommissions,
    manualVariableExpensesGross,
    manualVariableExpensesReversed,
    manualVariableExpenses,
    totalVariableExpenses,
    allocatedFixedExpenses,
    estimatedNetProfit,
    estimatedNetMarginPercent: netRevenue > 0 ? (estimatedNetProfit / netRevenue) * 100 : null,
    hasProvisionalFixedAllocation,
    costOriginOrderCounts,
    costOriginItemCounts,
    ordersWithNonHistoricalCostCount,
    ordersWithMissingCostCount,
  };

  // Resumo separado por empresa (especialmente útil no Consolidado para conferir Matriz + Filial)
  const byCompany: CompanyProfitabilitySummary[] = targetCompanyIds.map((companyId) => {
    const compOrders = displayedOrders.filter((o) => o.companyId === companyId);
    const compMonths = byCompanyMonth.filter((m) => m.companyId === companyId);

    const cGross = compOrders.reduce((s, o) => s + o.grossRevenue, 0);
    const cDisc = compOrders.reduce((s, o) => s + o.commercialDiscounts, 0);
    const cRet = compOrders.reduce((s, o) => s + o.returnsDeduction, 0);
    const cNet = compOrders.reduce((s, o) => s + o.netRevenue, 0);
    const cCmv = compOrders.reduce((s, o) => s + o.cmv, 0);
    const cGP = compOrders.reduce((s, o) => s + o.grossProfit, 0);
    const cPayFee = compOrders.reduce((s, o) => s + o.paymentMethodFees, 0);
    const cComm = compOrders.reduce((s, o) => s + o.salesCommissions, 0);
    const cManVar = compOrders.reduce((s, o) => s + o.manualVariableExpenses, 0);
    const cTotVar = compOrders.reduce((s, o) => s + o.totalVariableExpenses, 0);
    const cAllocFix = compOrders.reduce((s, o) => s + o.allocatedFixedExpense, 0);
    const cUnabsFix = compMonths.reduce((s, m) => s + m.unabsorbedFixedExpenses, 0);
    const cNetProfit = compOrders.reduce((s, o) => s + o.estimatedNetProfit, 0);

    return {
      companyId,
      companyName: companyNameMap.get(companyId) || companyId,
      ordersCount: compOrders.length,
      grossRevenue: cGross,
      commercialDiscounts: cDisc,
      returnsDeduction: cRet,
      netRevenue: cNet,
      cmv: cCmv,
      grossProfit: cGP,
      grossMarginPercent: cNet > 0 ? (cGP / cNet) * 100 : null,
      paymentMethodFees: cPayFee,
      salesCommissions: cComm,
      manualVariableExpenses: cManVar,
      totalVariableExpenses: cTotVar,
      allocatedFixedExpenses: cAllocFix,
      unabsorbedFixedExpenses: cUnabsFix,
      estimatedNetProfit: cNetProfit,
      estimatedNetMarginPercent: cNet > 0 ? (cNetProfit / cNet) * 100 : null,
      hasProvisionalFixedAllocation: compMonths.some((m) => m.isProvisional),
    };
  });

  // Totais da conciliação de despesas fixas
  const fixedTotals = byCompanyMonth.reduce(
    (acc, row) => {
      acc.totalAccruedFixedExpenses += row.monthlyAccruedFixedExpenses;
      acc.totalAllocatedToDisplayedOrders += row.allocatedToDisplayedOrders;
      acc.totalAllocatedToOtherOrdersInMonth += row.allocatedToOtherOrdersInMonth;
      acc.totalUnabsorbedFixedExpenses += row.unabsorbedFixedExpenses;
      return acc;
    },
    {
      totalAccruedFixedExpenses: 0,
      totalAllocatedToDisplayedOrders: 0,
      totalAllocatedToOtherOrdersInMonth: 0,
      totalUnabsorbedFixedExpenses: 0,
    }
  );

  return {
    companyFilter,
    startDate,
    endDate,
    todayIso,
    monthsCovered,
    orders: displayedOrders,
    summary,
    byCompany,
    fixedReconciliation: {
      byCompanyMonth,
      totals: fixedTotals,
    },
  };
}

// =========================================================================
// MOTOR INDEPENDENTE DE LUCRO BRUTO POR PEDIDO (ETAPA 1 — ESCOPO SIMPLIFICADO)
// =========================================================================

/**
 * Status oficiais que representam vendas efetivamente concluídas/faturadas no ERP
 * (incluindo etapas logísticas pós-conclusão da venda e compatibilidade legada `'faturado'`).
 * Exclui estritamente orçamentos, bonificações, cancelados e quaisquer pedidos ainda em aberto
 * (`em_elaboracao`, `aberto`, `aguardando_aprovacao`, `aprovado`, `convertido_em_venda`).
 */
export const CONCLUDED_SALE_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'concluido',
  'em_romaneio',
  'em_transito',
  'entregue',
  'nao_entregue',
  'faturado',
]);

/**
 * Filtro restritivo exclusivo do módulo Lucro Bruto por Pedido.
 * Aceita somente pedidos de venda comercial (não orçamento, não bonificação) que estejam
 * efetivamente concluídos — excluindo cancelados e todos os pedidos ainda em aberto.
 * Não altera o comportamento de `isBillableSaleOrder` utilizado nos demais módulos do ERP.
 */
export function isConcludedSaleOrderForGrossProfit(order?: Partial<Order> | null): boolean {
  if (!order) return false;
  if (!isBillableSaleOrder(order)) return false;
  const normalizedStatus = String(order.status || '')
    .trim()
    .toLowerCase();
  if (!normalizedStatus) return false;
  return CONCLUDED_SALE_ORDER_STATUSES.has(normalizedStatus);
}

export interface OrderGrossProfitReturnDetail {
  returnId: string;
  returnNumber: string;
  returnDate: string; // YYYY-MM-DD
  returnType: SalesReturn['returnType'];
  totalReturned: number;
  cmvReversed: number; // CMV estornado (mercadoria retornada ao estoque vendável)
  cmvLost: number; // CMV mantido no pedido por perda/avaria
  isAfterSaleMonth: boolean;
  isAfterReportPeriodEnd: boolean;
}

export interface OrderGrossProfitItem {
  orderId: string;
  orderNumber: string;
  orderDate: string; // YYYY-MM-DD
  monthKey: string; // YYYY-MM
  companyId: string;
  companyName: string;
  companyType?: Company['type'];
  customerId?: string;
  customerName: string;
  sellerId: string;
  sellerName: string;
  itemsCount: number;
  // 1. Formação da Receita Líquida
  grossRevenue: number; // Valor bruto dos produtos
  discounts: number; // Descontos (sem duplicidade)
  returnsDeduction: number; // Devoluções vinculadas (inclusive posteriores)
  /** Faturamento líquido = Valor bruto − Descontos − Devoluções */
  netRevenue: number;
  // 2. CMV (custo histórico na venda, com distinção entre CMV estornado e CMV perdido por avaria)
  grossCmv: number;
  cmvReversedByReturns: number;
  cmvLostByReturns: number;
  cmv: number;
  // 3. Lucro Bruto e Margem Bruta
  /** Lucro bruto = Faturamento líquido − CMV */
  grossProfit: number;
  /** Margem bruta (%) = (Lucro bruto ÷ Faturamento líquido) × 100; null quando Faturamento líquido <= 0 */
  grossMarginPercent: number | null;
  // 4. Transparência da origem do custo
  costOrigin: OrderItemCostOrigin;
  costOriginItemCounts: OrderCostOriginCounts;
  hasNonHistoricalCost: boolean;
  hasMissingCost: boolean;
  isMixedCostOrigin: boolean;
  // 5. Rastreabilidade de devoluções
  hasReturns: boolean;
  hasReturnAfterSaleMonth: boolean;
  hasReturnAfterReportPeriodEnd: boolean;
  latestReturnDate?: string;
  returnsDetail: OrderGrossProfitReturnDetail[];
}

export interface CompanyGrossProfitSummary {
  companyId: string;
  companyName: string;
  companyType?: Company['type'];
  ordersCount: number;
  ordersWithReturnsCount: number;
  grossRevenue: number;
  discounts: number;
  returnsDeduction: number;
  netRevenue: number;
  grossCmv: number;
  cmvReversedByReturns: number;
  cmvLostByReturns: number;
  cmv: number;
  grossProfit: number;
  grossMarginPercent: number | null;
}

export interface OrderGrossProfitSummary {
  ordersCount: number;
  ordersWithReturnsCount: number;
  ordersWithPostSaleReturnCount: number;
  grossRevenue: number;
  discounts: number;
  returnsDeduction: number;
  netRevenue: number;
  grossCmv: number;
  cmvReversedByReturns: number;
  cmvLostByReturns: number;
  cmv: number;
  grossProfit: number;
  grossMarginPercent: number | null;
  costOriginOrderCounts: OrderCostOriginCounts;
  costOriginItemCounts: OrderCostOriginCounts;
  ordersWithNonHistoricalCostCount: number;
  ordersWithMissingCostCount: number;
}

export interface OrderGrossProfitReportResult {
  companyFilter: string; // 'todas' | companyId
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  orders: OrderGrossProfitItem[];
  summary: OrderGrossProfitSummary;
  byCompany: CompanyGrossProfitSummary[];
}

/**
 * Resolve o CMV estornado (condição 'revenda') e o CMV mantido por perda/avaria
 * de uma devolução vinculada, preservando os totais já gravados na devolução e
 * aplicando fallback determinístico por item apenas em registros legados sem esses totais.
 */
function resolveSalesReturnCmvBreakdown(
  ret: SalesReturn,
  companyId: string,
  productMap: Map<string, Product>
): { cmvReversed: number; cmvLost: number } {
  const hasExplicitTotals =
    typeof ret.totalCmvReversed === 'number' || typeof ret.totalCmvLost === 'number';
  if (hasExplicitTotals) {
    return {
      cmvReversed: Math.max(0, Number(ret.totalCmvReversed) || 0),
      cmvLost: Math.max(0, Number(ret.totalCmvLost) || 0),
    };
  }

  let cmvReversed = 0;
  let cmvLost = 0;
  for (const retItem of ret.items || []) {
    const qty = Math.max(0, Number(retItem?.quantity) || 0);
    if (qty <= 0) continue;
    const { unitCost } = resolveOrderItemUnitCostWithOrigin(
      {
        productId: retItem.productId,
        unitCost: retItem.unitCost,
      } as OrderItem,
      companyId,
      productMap
    );
    const lineCmv = unitCost * qty;
    if (!retItem.condition || retItem.condition === 'revenda') {
      cmvReversed += lineCmv;
    } else {
      cmvLost += lineCmv;
    }
  }
  return { cmvReversed, cmvLost };
}

/**
 * Calcula exclusivamente o relatório independente de **Lucro Bruto por Pedido**
 * para Matriz, Filial ou Consolidado.
 *
 * Fórmulas oficiais:
 * - Faturamento líquido = Valor bruto − Descontos − Devoluções
 * - Lucro bruto = Faturamento líquido − CMV
 * - Margem bruta (%) = (Lucro bruto ÷ Faturamento líquido) × 100
 *
 * Garantias:
 * - Considera apenas vendas concluídas (`isConcludedSaleOrderForGrossProfit`).
 * - Utiliza o custo histórico registrado na venda (`item.unitCost`), com fallback
 *   transparente e rastreado somente quando ausente.
 * - Vincula todas as devoluções ativas do pedido (parciais, totais e posteriores à venda),
 *   sem duplicar devoluções ou descontos e preservando a distinção entre CMV estornado e
 *   CMV mantido por perda/avaria.
 * - Não calcula nem deduz lucro líquido estimado, despesas fixas, despesas variáveis,
 *   impostos estimados, comissões ou taxas de pagamento.
 * - Isolamento rigoroso entre Matriz e Filial; Consolidado = soma exata das unidades.
 */
export function calculateOrderGrossProfitReport(params: {
  orders: Order[];
  salesReturns: SalesReturn[];
  products: Product[];
  companies: Company[];
  users?: User[];
  companyFilter: string; // 'todas' ou ID da empresa
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  /** Filtros opcionais de visualização */
  searchOrderNumber?: string;
  searchCustomer?: string;
  searchSeller?: string;
  sellerId?: string;
}): OrderGrossProfitReportResult {
  const { orders, salesReturns, products, companies, users, companyFilter } = params;

  const rawStart = (params.startDate || '').slice(0, 10);
  const rawEnd = (params.endDate || '').slice(0, 10);
  const startDate = rawStart && rawEnd && rawStart <= rawEnd ? rawStart : rawEnd || rawStart;
  const endDate = rawStart && rawEnd && rawStart <= rawEnd ? rawEnd : rawStart || rawEnd;

  const productMap = new Map<string, Product>();
  (products || []).forEach((p) => {
    if (p?.id) productMap.set(p.id, p);
  });

  const userMap = new Map<string, User>();
  (users || []).forEach((u) => {
    if (u?.id) userMap.set(u.id, u);
  });

  const companyById = new Map<string, Company>();
  (companies || []).forEach((c) => {
    if (c?.id) companyById.set(c.id, c);
  });

  // Determina empresas-alvo respeitando companyFilter e evitando mistura entre Matriz e Filial
  const targetCompanyIds: string[] = (() => {
    if (companyFilter && companyFilter !== 'todas') {
      return [companyFilter];
    }
    const ids = new Set<string>();
    (companies || []).forEach((c) => {
      if (c?.id) ids.add(c.id);
    });
    (orders || []).forEach((o) => {
      if (o?.companyId && isConcludedSaleOrderForGrossProfit(o)) {
        ids.add(o.companyId);
      }
    });
    return Array.from(ids);
  })();
  const targetCompanySet = new Set(targetCompanyIds);

  // Deduplica pedidos por ID (defesa contra duplicidade na entrada) e indexa para validar devoluções
  const ordersById = new Map<string, Order>();
  const uniqueEligibleOrders: Order[] = [];
  for (const ord of orders || []) {
    if (!ord?.id || ordersById.has(ord.id)) continue;
    ordersById.set(ord.id, ord);
    if (!targetCompanySet.has(ord.companyId)) continue;
    if (!isConcludedSaleOrderForGrossProfit(ord)) continue;
    uniqueEligibleOrders.push(ord);
  }

  // Indexa TODAS as devoluções ativas por orderId (independentemente da data da devolução),
  // deduplicadas por ID e respeitando a empresa do pedido original
  const activeReturnsByOrderId = new Map<string, SalesReturn[]>();
  const seenReturnIds = new Set<string>();
  for (const ret of salesReturns || []) {
    if (!ret || ret.status === 'cancelada') continue;
    if (ret.id) {
      if (seenReturnIds.has(ret.id)) continue;
      seenReturnIds.add(ret.id);
    }
    const linked = ordersById.get(ret.orderId);
    if (!linked || !isConcludedSaleOrderForGrossProfit(linked)) continue;
    // Garante isolamento entre unidades: uma devolução de outra empresa não contamina o pedido
    if (ret.companyId && linked.companyId && ret.companyId !== linked.companyId) continue;
    const list = activeReturnsByOrderId.get(ret.orderId) || [];
    list.push(ret);
    activeReturnsByOrderId.set(ret.orderId, list);
  }

  // Filtros opcionais de visualização
  const qOrderNumber = (params.searchOrderNumber || '').trim().toLowerCase();
  const qCustomer = (params.searchCustomer || '').trim().toLowerCase();
  const qSeller = (params.searchSeller || '').trim().toLowerCase();
  const filterSellerId = (params.sellerId || '').trim();

  const displayedOrders: OrderGrossProfitItem[] = [];

  for (const ord of uniqueEligibleOrders) {
    const orderDate = (ord.createdAt || '').slice(0, 10);
    if (!orderDate) continue;
    if (startDate && orderDate < startDate) continue;
    if (endDate && orderDate > endDate) continue;

    const sellerId = ord.userId || '';
    const sellerName =
      userMap.get(sellerId)?.name || ord.userName || 'Vendedor não identificado';

    if (qOrderNumber) {
      const num = (ord.number || ord.id || '').toLowerCase();
      if (!num.includes(qOrderNumber)) continue;
    }
    if (qCustomer) {
      const cust = (ord.customerName || '').toLowerCase();
      if (!cust.includes(qCustomer)) continue;
    }
    if (filterSellerId && sellerId !== filterSellerId) continue;
    if (qSeller && !sellerName.toLowerCase().includes(qSeller)) continue;

    const monthKey = orderDate.slice(0, 7);
    const companyRecord = companyById.get(ord.companyId);
    const companyName = companyRecord
      ? companyRecord.tradeName || companyRecord.name
      : ord.companyId;
    const companyType = companyRecord?.type;

    // 1. Valor bruto dos produtos e descontos (sem duplicar desconto por item + desconto global)
    const orderTotalOriginal = Math.max(0, Number(ord.total) || 0);
    const declaredSubtotal = Math.max(0, Number(ord.subtotal) || 0);
    const declaredDiscount = Math.max(0, Number(ord.discountTotal) || 0);
    const itemsGrossSum = (ord.items || []).reduce((sum, item) => {
      const qty = Math.max(0, Number(item?.quantity) || 0);
      const unitPrice = Math.max(0, Number(item?.unitPrice) || 0);
      return sum + qty * unitPrice;
    }, 0);

    const grossRevenue =
      declaredSubtotal > 0
        ? declaredSubtotal
        : itemsGrossSum > 0
        ? itemsGrossSum
        : orderTotalOriginal + declaredDiscount;

    const extraCharges =
      Math.max(0, Number(ord.freightTotal) || 0) +
      Math.max(0, Number(ord.additionTotal) || 0);

    const discounts =
      extraCharges > 0
        ? Math.min(grossRevenue, declaredDiscount)
        : Math.min(
            grossRevenue,
            grossRevenue >= orderTotalOriginal
              ? grossRevenue - orderTotalOriginal
              : declaredDiscount
          );

    // 2. CMV bruto dos itens com prioridade absoluta para custo histórico registrado na venda
    let grossCmv = 0;
    const costOriginItemCounts: OrderCostOriginCounts = {
      historico: 0,
      custo_atual_empresa: 0,
      custo_atual_geral: 0,
      ausente: 0,
    };
    for (const item of ord.items || []) {
      const { unitCost, costOrigin } = resolveOrderItemUnitCostWithOrigin(
        item,
        ord.companyId,
        productMap
      );
      costOriginItemCounts[costOrigin] += 1;
      grossCmv += unitCost * Math.max(0, Number(item.quantity) || 0);
    }
    const costOriginSummary = summarizeOrderCostOrigin(costOriginItemCounts);

    // 3. Devoluções vinculadas (parciais, totais e posteriores à venda)
    const sortedReturns = (activeReturnsByOrderId.get(ord.id) || [])
      .slice()
      .sort((a, b) => {
        const da = a.date || a.createdAt || '';
        const db = b.date || b.createdAt || '';
        if (da !== db) return da.localeCompare(db);
        return (a.id || '').localeCompare(b.id || '');
      });

    let returnsDeduction = 0;
    let cmvReversedByReturns = 0;
    let cmvLostByReturns = 0;
    let hasReturnAfterSaleMonth = false;
    let hasReturnAfterReportPeriodEnd = false;
    let latestReturnDate: string | undefined;
    const returnsDetail: OrderGrossProfitReturnDetail[] = [];

    for (const ret of sortedReturns) {
      const retDate = (ret.date || ret.createdAt || '').slice(0, 10);
      const retMonthKey = retDate.slice(0, 7);
      const isAfterSaleMonth = Boolean(retMonthKey && monthKey && retMonthKey > monthKey);
      const isAfterReportPeriodEnd = Boolean(retDate && endDate && retDate > endDate);

      if (isAfterSaleMonth) hasReturnAfterSaleMonth = true;
      if (isAfterReportPeriodEnd) hasReturnAfterReportPeriodEnd = true;
      if (!latestReturnDate || retDate > latestReturnDate) {
        latestReturnDate = retDate;
      }

      const retReturned = Math.max(0, Number(ret.totalReturned) || 0);
      const { cmvReversed, cmvLost } = resolveSalesReturnCmvBreakdown(
        ret,
        ord.companyId,
        productMap
      );

      returnsDeduction += retReturned;
      cmvReversedByReturns += cmvReversed;
      cmvLostByReturns += cmvLost;

      returnsDetail.push({
        returnId: ret.id,
        returnNumber: ret.number || ret.id,
        returnDate: retDate,
        returnType: ret.returnType,
        totalReturned: retReturned,
        cmvReversed,
        cmvLost,
        isAfterSaleMonth,
        isAfterReportPeriodEnd,
      });
    }

    // 4. Fórmulas oficiais do Lucro Bruto por Pedido
    // Faturamento líquido = Valor bruto − Descontos − Devoluções
    const netRevenue = Math.max(0, grossRevenue - discounts - returnsDeduction);
    // CMV líquido = CMV bruto − CMV estornado (CMV perdido por avaria permanece no custo)
    const cmv = Math.max(0, grossCmv - cmvReversedByReturns);
    // Lucro bruto = Faturamento líquido − CMV
    const grossProfit = netRevenue - cmv;
    // Margem bruta (%) = (Lucro bruto ÷ Faturamento líquido) × 100
    const grossMarginPercent = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : null;

    displayedOrders.push({
      orderId: ord.id,
      orderNumber: ord.number || ord.id,
      orderDate,
      monthKey,
      companyId: ord.companyId,
      companyName,
      ...(companyType ? { companyType } : {}),
      ...(ord.customerId ? { customerId: ord.customerId } : {}),
      customerName: ord.customerName || 'Consumidor Final',
      sellerId,
      sellerName,
      itemsCount: Array.isArray(ord.items) ? ord.items.length : 0,
      grossRevenue,
      discounts,
      returnsDeduction,
      netRevenue,
      grossCmv,
      cmvReversedByReturns,
      cmvLostByReturns,
      cmv,
      grossProfit,
      grossMarginPercent,
      costOrigin: costOriginSummary.costOrigin,
      costOriginItemCounts,
      hasNonHistoricalCost: costOriginSummary.hasNonHistoricalCost,
      hasMissingCost: costOriginSummary.hasMissingCost,
      isMixedCostOrigin: costOriginSummary.isMixedCostOrigin,
      hasReturns: returnsDetail.length > 0,
      hasReturnAfterSaleMonth,
      hasReturnAfterReportPeriodEnd,
      ...(latestReturnDate ? { latestReturnDate } : {}),
      returnsDetail,
    });
  }

  // Ordenação padrão: data mais recente primeiro, desempate por número do pedido
  displayedOrders.sort((a, b) => {
    if (a.orderDate !== b.orderDate) return b.orderDate.localeCompare(a.orderDate);
    return b.orderNumber.localeCompare(a.orderNumber, 'pt-BR');
  });

  // Resumo por unidade (isolamento Matriz x Filial; Consolidado = soma aritmética exata das unidades)
  const byCompany: CompanyGrossProfitSummary[] = targetCompanyIds.map((companyId) => {
    const companyRecord = companyById.get(companyId);
    const companyName = companyRecord
      ? companyRecord.tradeName || companyRecord.name
      : companyId;
    const companyType = companyRecord?.type;
    const compOrders = displayedOrders.filter((o) => o.companyId === companyId);

    const cGross = compOrders.reduce((s, o) => s + o.grossRevenue, 0);
    const cDisc = compOrders.reduce((s, o) => s + o.discounts, 0);
    const cRet = compOrders.reduce((s, o) => s + o.returnsDeduction, 0);
    const cNet = compOrders.reduce((s, o) => s + o.netRevenue, 0);
    const cGrossCmv = compOrders.reduce((s, o) => s + o.grossCmv, 0);
    const cCmvRev = compOrders.reduce((s, o) => s + o.cmvReversedByReturns, 0);
    const cCmvLost = compOrders.reduce((s, o) => s + o.cmvLostByReturns, 0);
    const cCmv = compOrders.reduce((s, o) => s + o.cmv, 0);
    const cGP = compOrders.reduce((s, o) => s + o.grossProfit, 0);
    const cWithReturns = compOrders.filter((o) => o.hasReturns).length;

    return {
      companyId,
      companyName,
      ...(companyType ? { companyType } : {}),
      ordersCount: compOrders.length,
      ordersWithReturnsCount: cWithReturns,
      grossRevenue: cGross,
      discounts: cDisc,
      returnsDeduction: cRet,
      netRevenue: cNet,
      grossCmv: cGrossCmv,
      cmvReversedByReturns: cCmvRev,
      cmvLostByReturns: cCmvLost,
      cmv: cCmv,
      grossProfit: cGP,
      grossMarginPercent: cNet > 0 ? (cGP / cNet) * 100 : null,
    };
  });

  // Consolidação geral exata (soma direta dos pedidos exibidos == soma das unidades em byCompany)
  let grossRevenue = 0;
  let discounts = 0;
  let returnsDeduction = 0;
  let netRevenue = 0;
  let grossCmv = 0;
  let cmvReversedByReturns = 0;
  let cmvLostByReturns = 0;
  let cmv = 0;
  let grossProfit = 0;
  let ordersWithReturnsCount = 0;
  let ordersWithPostSaleReturnCount = 0;
  const costOriginOrderCounts: OrderCostOriginCounts = {
    historico: 0,
    custo_atual_empresa: 0,
    custo_atual_geral: 0,
    ausente: 0,
  };
  const costOriginItemCounts: OrderCostOriginCounts = {
    historico: 0,
    custo_atual_empresa: 0,
    custo_atual_geral: 0,
    ausente: 0,
  };
  let ordersWithNonHistoricalCostCount = 0;
  let ordersWithMissingCostCount = 0;

  for (const item of displayedOrders) {
    grossRevenue += item.grossRevenue;
    discounts += item.discounts;
    returnsDeduction += item.returnsDeduction;
    netRevenue += item.netRevenue;
    grossCmv += item.grossCmv;
    cmvReversedByReturns += item.cmvReversedByReturns;
    cmvLostByReturns += item.cmvLostByReturns;
    cmv += item.cmv;
    grossProfit += item.grossProfit;
    if (item.hasReturns) ordersWithReturnsCount += 1;
    if (item.hasReturnAfterSaleMonth || item.hasReturnAfterReportPeriodEnd) {
      ordersWithPostSaleReturnCount += 1;
    }
    costOriginOrderCounts[item.costOrigin] += 1;
    costOriginItemCounts.historico += item.costOriginItemCounts.historico;
    costOriginItemCounts.custo_atual_empresa += item.costOriginItemCounts.custo_atual_empresa;
    costOriginItemCounts.custo_atual_geral += item.costOriginItemCounts.custo_atual_geral;
    costOriginItemCounts.ausente += item.costOriginItemCounts.ausente;
    if (item.hasNonHistoricalCost) ordersWithNonHistoricalCostCount += 1;
    if (item.hasMissingCost) ordersWithMissingCostCount += 1;
  }

  const summary: OrderGrossProfitSummary = {
    ordersCount: displayedOrders.length,
    ordersWithReturnsCount,
    ordersWithPostSaleReturnCount,
    grossRevenue,
    discounts,
    returnsDeduction,
    netRevenue,
    grossCmv,
    cmvReversedByReturns,
    cmvLostByReturns,
    cmv,
    grossProfit,
    grossMarginPercent: netRevenue > 0 ? (grossProfit / netRevenue) * 100 : null,
    costOriginOrderCounts,
    costOriginItemCounts,
    ordersWithNonHistoricalCostCount,
    ordersWithMissingCostCount,
  };

  return {
    companyFilter,
    startDate,
    endDate,
    orders: displayedOrders,
    summary,
    byCompany,
  };
}

