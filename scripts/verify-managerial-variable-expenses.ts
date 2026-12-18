/**
 * Suíte automatizada 100% em memória — Etapa 1: Motor Independente de Rentabilidade por Pedido
 *
 * Valida integralmente as regras definitivas aprovadas:
 *  1. Isolamento absoluto do motor oficial (`managerialResultEngine.ts`) — Painel de Resultado e
 *     Dashboard 100% intactos e imunes às despesas variáveis gerenciais.
 *  2. Despesas variáveis gerais percentuais nas 3 bases (`faturamento_liquido`, `faturamento_bruto`,
 *     `lucro_bruto`), incluindo desconto por item, desconto global do pedido e item vendido com prejuízo.
 *  3. Despesas variáveis gerais fixas por unidade (`valor_fixo_unidade`) e por pedido (`valor_fixo_pedido`).
 *  4. Despesas variáveis específicas por produto (`adicional` vs `substituir_geral_categoria`,
 *     inclusive substituição de `valor_fixo_pedido`).
 *  5. Exclusão rigorosa de orçamentos, bonificações, pedidos cancelados e devoluções canceladas.
 *  6. Devoluções parciais, totais e parciais sucessivas (estorno proporcional exato, estorno único de
 *     `valor_fixo_pedido` ao completar 100%, guarda anti-duplicidade e perda de CMV por avaria).
 *  7. Vigência histórica, reajuste sem retroatividade, correção da faixa original, inativação
 *     e ancoragem de devolução pós-reajuste na data da venda original.
 *  8. Taxas de meios de pagamento (pagamento simples e múltiplo via `resolvePaymentMethodFeeRate`):
 *     mantém 100% da taxa original mesmo em devolução parcial/total; somente abate quando houver
 *     estorno efetivo e comprovado em `SalesReturn.reversedPaymentFeeAmount`.
 *  9. Comissões nativas dos vendedores com abatimento de `reversedCommissionAmount` e zero duplicidade
 *     com `comissoes_extras` cadastradas.
 * 10. Rateio mensal de despesas fixas em mês encerrado (28/29 bissexto/30/31 dias), denominador mensal
 *     imutável sob filtro parcial de datas, cliente, vendedor ou nº de pedido e conciliação exata
 *     (`accrued === allocatedToDisplayed + allocatedToOther + unabsorbed`).
 * 11. Mês em andamento (`todayIso` no meio do mês): apropria despesas fixas somente até `todayIso`,
 *     sinaliza `isProvisionalFixedAllocation === true` e concilia exatamente.
 * 12. Mês sem faturamento (0 pedidos ou 100% devolvido): zero divisão por zero (`allocated === 0`,
 *     margens `null`) e 100% em `unabsorbedFixedExpenses`; dias sem venda contabilizados e absorvidos
 *     dentro do próprio mês sem vazar para outros meses.
 * 13. Devolução posterior ao mês da venda (ex.: venda em Janeiro, devolução em Fevereiro):
 *     ao consultar Janeiro, o pedido reflete a devolução, sinaliza `hasReturnAfterSaleMonth` e
 *     `hasReturnAfterReportPeriodEnd`, e registra `returnsDetail` completo.
 * 14. Isolamento rigoroso Matriz x Filial e Consolidado (`'todas'`): despesas variáveis, despesas
 *     fixas e denominadores mensais independentes por empresa; Consolidado === Matriz + Filial.
 *
 * ZERO gravações no Firebase/Firestore ou alteração de dados reais.
 */

import {
  calculateManagerialOperatingResult,
  calculateManagerialOperatingResultWithComparison,
  resolveManagerialPeriodRange,
  resolvePaymentMethodFeeRate,
} from '../src/services/managerialResultEngine';
import {
  calculateMonthlyCompanyFixedAccrual,
  calculateOrderNativeCommission,
  calculateOrderPaymentMethodFees,
  calculateOrderProfitabilityReport,
  calculateOrderVariableExpenses,
  calculateSalesReturnVariableExpenseReversal,
  enumerateMonthsInRange,
  getEffectiveVariableExpenseEntryForDate,
} from '../src/services/orderProfitabilityEngine';
import {
  Company,
  ManagerialFixedExpense,
  ManagerialVariableExpense,
  Order,
  OrderItem,
  PaymentMethodRecord,
  Product,
  SalesReturn,
  SalesReturnItem,
  UnitOfMeasure,
  User,
  UserPermissions,
} from '../src/types';

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, details?: string) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ FALHA: ${label}${details ? ` — ${details}` : ''}`);
  }
}

function assertClose(actual: number, expected: number, label: string, tolerance = 1e-6) {
  const diff = Math.abs(actual - expected);
  assert(
    diff <= tolerance,
    label,
    `esperado=${expected.toFixed(6)}, obtido=${actual.toFixed(6)}, diff=${diff.toFixed(8)}`
  );
}

// =========================================================================
// FIXTURES EM MEMÓRIA (100% SINTÉTICAS — ZERO DADOS DE PRODUÇÃO)
// =========================================================================

const defaultPermissions: UserPermissions = {
  canViewCosts: false,
  canEditProducts: false,
  canDeleteRecords: false,
  canCancelSales: false,
  canAuthorizeDiscount: false,
  maxDiscountPercent: 5,
  canAccessFinancial: false,
  canAccessProduction: false,
  canAccessPurchases: false,
  canManageUsers: false,
  canAdjustStock: false,
  canCloseCashRegister: false,
};

const companies: Company[] = [
  {
    id: 'comp-matriz',
    name: 'Empresa Teste Matriz Ltda',
    tradeName: 'Teste Matriz',
    cnpjCpf: '00.000.000/0001-00',
    type: 'matriz',
    phone: '',
    email: '',
    address: {
      street: 'Rua Teste',
      number: '100',
      neighborhood: 'Centro',
      city: 'São Paulo',
      state: 'SP',
      zipCode: '01000-000',
    },
    status: 'ativo',
    createdAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'comp-filial',
    name: 'Empresa Teste Filial Ltda',
    tradeName: 'Teste Filial',
    cnpjCpf: '00.000.000/0002-00',
    type: 'filial',
    phone: '',
    email: '',
    address: {
      street: 'Av Filial',
      number: '200',
      neighborhood: 'Centro',
      city: 'São Paulo',
      state: 'SP',
      zipCode: '01000-000',
    },
    status: 'ativo',
    createdAt: '2025-01-01T00:00:00.000Z',
  },
];

function makeProduct(
  id: string,
  code: string,
  description: string,
  unit: UnitOfMeasure,
  costPrice: number,
  salePrice: number
): Product {
  return {
    id,
    code,
    description,
    unit,
    costPrice,
    salePrice,
    family: 'Teste',
    group: 'Geral',
    barcode: '',
    minStock: 5,
    productType: 'revenda',
    hasComposition: false,
    defaultLocationId: 'loc-1',
    status: 'ativo',
  };
}

const products: Product[] = [
  makeProduct('prod-a', 'CIM-50', 'Cimento CP-II 50kg (Teste)', 'UN', 25, 40),
  makeProduct('prod-b', 'TIN-18', 'Tinta Acrílica 18L (Teste)', 'L', 120, 200),
  makeProduct('prod-c', 'POR-60', 'Porcelanato 60x60 (Teste)', 'M²', 60, 100),
  makeProduct('prod-loss', 'LIQ-01', 'Item Liquidação Abaixo do Custo (Teste)', 'UN', 100, 80),
];

const paymentMethods: PaymentMethodRecord[] = [
  {
    id: 'pm-pix',
    code: 'PIX',
    name: 'PIX',
    type: 'pix',
    feePercent: 0,
    daysToReceive: 0,
    allowInstallments: false,
    maxInstallments: 1,
    status: 'ativo',
    createdAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'pm-deb',
    code: 'DEB',
    name: 'Cartão de Débito',
    type: 'cartao_debito',
    feePercent: 1.5,
    daysToReceive: 1,
    allowInstallments: false,
    maxInstallments: 1,
    status: 'ativo',
    createdAt: '2025-01-01T00:00:00.000Z',
  },
  {
    id: 'pm-cred',
    code: 'CRED',
    name: 'Cartão de Crédito',
    type: 'cartao_credito',
    feePercent: 3,
    daysToReceive: 30,
    allowInstallments: true,
    maxInstallments: 6,
    status: 'ativo',
    createdAt: '2025-01-01T00:00:00.000Z',
  },
];

const users: User[] = [
  {
    id: 'user-seller-1',
    name: 'Vendedor Teste 1',
    login: 'vendedor1',
    role: 'balconista',
    companyId: 'comp-matriz',
    status: 'ativo',
    permissions: defaultPermissions,
    commissionPercent: 2,
  },
  {
    id: 'user-seller-2',
    name: 'Vendedora Teste 2',
    login: 'vendedor2',
    role: 'balconista',
    companyId: 'comp-filial',
    status: 'ativo',
    permissions: defaultPermissions,
    commissionPercent: 3,
  },
  {
    id: 'user-seller-0',
    name: 'Vendedor Sem Comissão',
    login: 'vendedor0',
    role: 'balconista',
    companyId: 'comp-matriz',
    status: 'ativo',
    permissions: defaultPermissions,
    commissionPercent: 0,
  },
];

const userMap = new Map<string, User>(users.map((u) => [u.id, u]));

const baseFixedExpenses: ManagerialFixedExpense[] = [
  {
    id: 'fix-matriz-1',
    companyId: 'comp-matriz',
    description: 'Aluguel Matriz',
    category: 'aluguel',
    amount: 3100,
    periodicity: 'mensal',
    startDate: '2024-01-01',
    status: 'ativo',
    valueHistory: [
      {
        id: 'fh-m-1',
        amount: 3100,
        periodicity: 'mensal',
        effectiveFrom: '2024-01-01',
      },
    ],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  },
  {
    id: 'fix-filial-1',
    companyId: 'comp-filial',
    description: 'Aluguel Filial',
    category: 'aluguel',
    amount: 1550,
    periodicity: 'mensal',
    startDate: '2024-01-01',
    status: 'ativo',
    valueHistory: [
      {
        id: 'fh-f-1',
        amount: 1550,
        periodicity: 'mensal',
        effectiveFrom: '2024-01-01',
      },
    ],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  },
];

function makeOrderItem(
  overrides: Partial<OrderItem> & {
    id: string;
    productId: string;
    productCode: string;
    description: string;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
    unitCost: number;
  }
): OrderItem {
  return {
    unit: 'UN',
    discountPercent: 0,
    discountValue: 0,
    locationId: 'loc-1',
    ...overrides,
  };
}

function makeOrder(overrides: Partial<Order> & { id: string; items: OrderItem[] }): Order {
  const subtotal =
    overrides.subtotal ?? overrides.items.reduce((s, it) => s + it.unitPrice * it.quantity, 0);
  const total =
    overrides.total ?? overrides.items.reduce((s, it) => s + it.totalPrice, 0);
  const discountTotal = overrides.discountTotal ?? Math.max(0, subtotal - total);
  return {
    number: overrides.number || overrides.id,
    type: 'venda',
    orderKind: 'venda_normal',
    origin: 'balcao',
    companyId: 'comp-matriz',
    customerId: 'cust-1',
    customerName: 'Cliente Teste',
    userId: 'user-seller-0',
    userName: 'Vendedor Sem Comissão',
    subtotal,
    discountTotal,
    total,
    paymentMethod: 'pix',
    installmentsCount: 1,
    receivedAmount: total,
    changeAmount: 0,
    status: 'concluido',
    stockDeducted: true,
    financialGenerated: true,
    createdAt: '2026-01-15T10:00:00.000Z',
    updatedAt: '2026-01-15T10:00:00.000Z',
    ...overrides,
  };
}

function makeReturnItem(
  overrides: Partial<SalesReturnItem> & {
    id: string;
    orderItemId: string;
    productId: string;
    productCode: string;
    description: string;
    originalQuantity: number;
    previouslyReturnedQuantity: number;
    quantity: number;
    unitPrice: number;
    unitCost: number;
    totalPrice: number;
    totalNet: number;
  }
): SalesReturnItem {
  return {
    unit: 'UN',
    availableQuantity: Math.max(0, overrides.originalQuantity - overrides.previouslyReturnedQuantity),
    unitDiscount: 0,
    totalDiscount: 0,
    condition: 'revenda',
    locationId: 'loc-1',
    ...overrides,
  };
}

function makeSalesReturn(
  overrides: Partial<SalesReturn> & {
    id: string;
    orderId: string;
    date: string;
    returnType: SalesReturn['returnType'];
    items: SalesReturnItem[];
    subtotalReturned: number;
    discountProportional: number;
    totalReturned: number;
    totalCmvReversed: number;
  }
): SalesReturn {
  return {
    number: `DEV-${overrides.id}`,
    orderNumber: overrides.orderId,
    companyId: 'comp-matriz',
    customerId: 'cust-1',
    customerName: 'Cliente Teste',
    origin: 'balcao',
    channelLabel: 'Balcão',
    status: 'concluida',
    reason: 'produto_danificado',
    totalCmvLost: 0,
    financialResolution: 'estorno_restituicao',
    refundMethod: 'pix',
    reversedCommissionAmount: 0,
    userId: 'user-seller-0',
    userName: 'Vendedor',
    createdAt: `${overrides.date}T10:00:00.000Z`,
    updatedAt: `${overrides.date}T10:00:00.000Z`,
    ...overrides,
  };
}

function makeVarExpense(
  overrides: Partial<ManagerialVariableExpense> & {
    id: string;
    description: string;
    category: ManagerialVariableExpense['category'];
    scope: ManagerialVariableExpense['scope'];
    calculationType: ManagerialVariableExpense['calculationType'];
    rate: number;
  }
): ManagerialVariableExpense {
  const startDate = overrides.startDate || '2026-01-01';
  return {
    companyId: 'comp-matriz',
    applicationRule:
      overrides.scope === 'produto' ? overrides.applicationRule || 'adicional' : 'adicional',
    base:
      overrides.calculationType === 'percentual'
        ? overrides.base || 'faturamento_liquido'
        : undefined,
    startDate,
    status: 'ativo',
    valueHistory: overrides.valueHistory || [
      {
        id: `vh-${overrides.id}-1`,
        rate: overrides.rate,
        calculationType: overrides.calculationType,
        base:
          overrides.calculationType === 'percentual'
            ? overrides.base || 'faturamento_liquido'
            : undefined,
        effectiveFrom: startDate,
      },
    ],
    createdAt: `${startDate}T08:00:00.000Z`,
    updatedAt: `${startDate}T08:00:00.000Z`,
    ...overrides,
  };
}

// =========================================================================
// BLOCO 1: ISOLAMENTO ABSOLUTO DO MOTOR OFICIAL (PAINEL DE RESULTADO E DASHBOARD)
// =========================================================================

console.log('\n=== BLOCO 1: Isolamento absoluto do motor oficial (managerialResultEngine.ts) ===');
{
  const janRange = resolveManagerialPeriodRange({
    mode: 'mes',
    dateIso: '2026-01-31',
    month: 1,
    year: 2026,
    todayIso: '2026-03-31',
  });

  const ord1 = makeOrder({
    id: 'ord-iso-1',
    userId: 'user-seller-1',
    paymentMethod: 'cartao_credito',
    items: [
      makeOrderItem({
        id: 'oi-1',
        productId: 'prod-a',
        productCode: 'CIM-50',
        description: 'Cimento',
        quantity: 10,
        unitPrice: 40,
        totalPrice: 400,
        unitCost: 25,
      }),
    ],
  });

  const official = calculateManagerialOperatingResult({
    orders: [ord1],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    companyFilter: 'comp-matriz',
    range: janRange,
  });

  assertClose(official.paymentMethodFees, 12, 'Motor oficial: taxa cartão preservada (3% de 400 = 12)');
  assertClose(official.salesCommissions, 8, 'Motor oficial: comissão nativa preservada (2% de 400 = 8)');
  assertClose(official.variableExpenses, 20, 'Motor oficial: variableExpenses == apenas taxas + comissões (20)');
  assertClose(official.accruedFixedExpenses, 3100, 'Motor oficial: fixas de janeiro intactas (3100)');
  assertClose(
    official.estimatedNetProfit,
    150 - 20 - 3100,
    'Motor oficial: estimatedNetProfit intacto (-2970)'
  );
  assert(
    !('manualVariableExpenses' in official),
    'Motor oficial não expõe nem acopla manualVariableExpenses'
  );
  assertClose(
    resolvePaymentMethodFeeRate('cartao_credito', paymentMethods),
    3,
    'resolvePaymentMethodFeeRate exportado corretamente do motor oficial (3%)'
  );

  const officialComp = calculateManagerialOperatingResultWithComparison({
    orders: [ord1],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    companyFilter: 'comp-matriz',
    range: janRange,
  });
  assertClose(
    officialComp.current.estimatedNetProfit,
    official.estimatedNetProfit,
    'Comparativo oficial 100% íntegro e idêntico ao resultado oficial'
  );
}

// =========================================================================
// BLOCO 2: DESPESA GERAL PERCENTUAL NAS 3 BASES + DESCONTO GLOBAL + PREJUÍZO
// =========================================================================

console.log('\n=== BLOCO 2: Despesa geral percentual nas 3 bases + desconto global + item em prejuízo ===');
{
  const ordDisc = makeOrder({
    id: 'ord-disc-1',
    subtotal: 1000,
    discountTotal: 150,
    total: 850,
    items: [
      makeOrderItem({
        id: 'oi-d1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        discountPercent: 10,
        discountValue: 100,
        totalPrice: 900,
        unitCost: 50,
      }),
    ],
  });

  const expNet = makeVarExpense({
    id: 've-net',
    description: 'Simples Nacional 6%',
    category: 'impostos_sobre_vendas',
    scope: 'geral',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: 6,
  });
  const expGross = makeVarExpense({
    id: 've-gross',
    description: 'Taxa Canal 2% Bruto',
    category: 'taxas_marketplace',
    scope: 'geral',
    calculationType: 'percentual',
    base: 'faturamento_bruto',
    rate: 2,
  });
  const expGP = makeVarExpense({
    id: 've-gp',
    description: 'Bônus Margem 10% Lucro Bruto',
    category: 'comissoes_extras',
    scope: 'geral',
    calculationType: 'percentual',
    base: 'lucro_bruto',
    rate: 10,
  });

  const evalDisc = calculateOrderVariableExpenses({
    order: ordDisc,
    products,
    variableExpenses: [expNet, expGross, expGP],
  });

  assertClose(evalDisc.total, 106, 'Soma das 3 bases percentuais com desconto de item + global = 106.00');
  const byId = new Map(evalDisc.byExpense.map((e) => [e.expenseId, e.amount]));
  assertClose(byId.get('ve-net') || 0, 51, 'Base faturamento_liquido (6% de 850 = 51)');
  assertClose(byId.get('ve-gross') || 0, 20, 'Base faturamento_bruto (2% de 1000 = 20)');
  assertClose(byId.get('ve-gp') || 0, 35, 'Base lucro_bruto (10% de 350 = 35)');

  const ordLoss = makeOrder({
    id: 'ord-loss-1',
    subtotal: 80,
    discountTotal: 0,
    total: 80,
    items: [
      makeOrderItem({
        id: 'oi-loss',
        productId: 'prod-loss',
        productCode: 'LIQ-01',
        description: 'Liquidação',
        quantity: 1,
        unitPrice: 80,
        totalPrice: 80,
        unitCost: 100,
      }),
    ],
  });
  const evalLoss = calculateOrderVariableExpenses({
    order: ordLoss,
    products,
    variableExpenses: [expGP],
  });
  assertClose(evalLoss.total, 0, 'Venda com prejuízo gera 0 (nunca negativo) na base lucro_bruto');
}

// =========================================================================
// BLOCO 3: VALOR FIXO POR UNIDADE E VALOR FIXO POR PEDIDO
// =========================================================================

console.log('\n=== BLOCO 3: Valor fixo por unidade e valor fixo por pedido ===');
{
  const ordMulti = makeOrder({
    id: 'ord-fix-1',
    items: [
      makeOrderItem({
        id: 'oi-f1',
        productId: 'prod-a',
        productCode: 'CIM-50',
        description: 'Cimento',
        quantity: 3,
        unitPrice: 40,
        totalPrice: 120,
        unitCost: 25,
      }),
      makeOrderItem({
        id: 'oi-f2',
        productId: 'prod-b',
        productCode: 'TIN-18',
        description: 'Tinta',
        quantity: 2,
        unitPrice: 200,
        totalPrice: 400,
        unitCost: 120,
      }),
    ],
  });

  const expUnit = makeVarExpense({
    id: 've-unit',
    description: 'Embalagem por unidade',
    category: 'embalagens',
    scope: 'geral',
    calculationType: 'valor_fixo_unidade',
    rate: 4,
  });
  const expOrder = makeVarExpense({
    id: 've-order',
    description: 'Taxa fixa de entrega por pedido',
    category: 'frete_entrega',
    scope: 'geral',
    calculationType: 'valor_fixo_pedido',
    rate: 15,
  });

  const evalMulti = calculateOrderVariableExpenses({
    order: ordMulti,
    products,
    variableExpenses: [expUnit, expOrder],
  });

  assertClose(evalMulti.itemLevelTotal, 20, 'valor_fixo_unidade: 5 unid x R$ 4 = R$ 20');
  assertClose(evalMulti.orderLevelFixedTotal, 15, 'valor_fixo_pedido: 1x R$ 15 independentemente de 2 itens');
  assertClose(evalMulti.total, 35, 'Total combinado valor fixo unidade + pedido = R$ 35');
}

// =========================================================================
// BLOCO 4: PRODUTO ADICIONAL VS SUBSTITUIR_GERAL_CATEGORIA
// =========================================================================

console.log('\n=== BLOCO 4: Produto adicional vs substituir_geral_categoria ===');
{
  const ordMix = makeOrder({
    id: 'ord-mix-1',
    items: [
      makeOrderItem({
        id: 'oi-m1',
        productId: 'prod-a',
        productCode: 'CIM-50',
        description: 'Cimento',
        quantity: 25,
        unitPrice: 40,
        totalPrice: 1000,
        unitCost: 25,
      }),
      makeOrderItem({
        id: 'oi-m2',
        productId: 'prod-b',
        productCode: 'TIN-18',
        description: 'Tinta',
        quantity: 5,
        unitPrice: 200,
        totalPrice: 1000,
        unitCost: 120,
      }),
      makeOrderItem({
        id: 'oi-m3',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });

  const rules: ManagerialVariableExpense[] = [
    makeVarExpense({
      id: 've-gen-imp',
      description: 'Imposto Geral 6%',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 6,
    }),
    makeVarExpense({
      id: 've-gen-frete',
      description: 'Frete Geral 3%',
      category: 'frete_entrega',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 3,
    }),
    makeVarExpense({
      id: 've-prod-b-add-imp',
      description: 'ST Adicional Tinta 2%',
      category: 'impostos_sobre_vendas',
      scope: 'produto',
      productId: 'prod-b',
      applicationRule: 'adicional',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 2,
    }),
    makeVarExpense({
      id: 've-prod-b-add-emb',
      description: 'Embalagem Reforçada Tinta',
      category: 'embalagens',
      scope: 'produto',
      productId: 'prod-b',
      applicationRule: 'adicional',
      calculationType: 'valor_fixo_unidade',
      rate: 5,
    }),
    makeVarExpense({
      id: 've-prod-c-sub-imp',
      description: 'Regime Especial Porcelanato 2.5%',
      category: 'impostos_sobre_vendas',
      scope: 'produto',
      productId: 'prod-c',
      applicationRule: 'substituir_geral_categoria',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 2.5,
    }),
  ];

  const evalMix = calculateOrderVariableExpenses({
    order: ordMix,
    products,
    variableExpenses: rules,
  });

  const itemA = evalMix.byItem.find((i) => i.productId === 'prod-a')!;
  const itemB = evalMix.byItem.find((i) => i.productId === 'prod-b')!;
  const itemC = evalMix.byItem.find((i) => i.productId === 'prod-c')!;

  assertClose(itemA.variableExpenseAmount, 90, 'Produto A (somente gerais): 6% + 3% de 1000 = 90');
  assertClose(itemB.variableExpenseAmount, 135, 'Produto B (gerais + adicionais): 60 + 30 + 20 + 25 = 135');
  assertClose(
    itemC.variableExpenseAmount,
    55,
    'Produto C (substitui somente impostos 6%->2.5% e mantém frete 3%): 25 + 30 = 55'
  );
  assertClose(evalMix.total, 280, 'Total do pedido multi-produto = 90 + 135 + 55 = 280');

  const ordOnlyC = makeOrder({
    id: 'ord-only-c',
    items: [ordMix.items[2]],
  });
  const rulesSubOrderFee: ManagerialVariableExpense[] = [
    makeVarExpense({
      id: 've-gen-frete-ped',
      description: 'Frete Fixo Pedido',
      category: 'frete_entrega',
      scope: 'geral',
      calculationType: 'valor_fixo_pedido',
      rate: 30,
    }),
    makeVarExpense({
      id: 've-prod-c-sub-frete',
      description: 'Frete Específico Porcelanato por M2',
      category: 'frete_entrega',
      scope: 'produto',
      productId: 'prod-c',
      applicationRule: 'substituir_geral_categoria',
      calculationType: 'valor_fixo_unidade',
      rate: 2,
    }),
  ];
  const evalOnlyC = calculateOrderVariableExpenses({
    order: ordOnlyC,
    products,
    variableExpenses: rulesSubOrderFee,
  });
  assertClose(
    evalOnlyC.total,
    20,
    'Substituição de categoria substitui também valor_fixo_pedido quando todos os itens substituem a categoria (20)'
  );
}

// =========================================================================
// BLOCO 5: EXCLUSÃO RIGOROSA DE PEDIDOS NÃO FATURÁVEIS E DEVOLUÇÕES CANCELADAS
// =========================================================================

console.log('\n=== BLOCO 5: Exclusão de orçamentos, bonificações, cancelados e devoluções canceladas ===');
{
  const expGen = makeVarExpense({
    id: 've-gen-5',
    description: 'Imposto 5%',
    category: 'impostos_sobre_vendas',
    scope: 'geral',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: 5,
  });
  const sampleItems: OrderItem[] = [
    makeOrderItem({
      id: 'oi-nb',
      productId: 'prod-a',
      productCode: 'CIM-50',
      description: 'Cimento',
      quantity: 10,
      unitPrice: 40,
      totalPrice: 400,
      unitCost: 25,
    }),
  ];
  const ordOrc = makeOrder({ id: 'o-orc', type: 'orcamento', items: sampleItems });
  const ordBon = makeOrder({ id: 'o-bon', orderKind: 'bonificacao', items: sampleItems });
  const ordCan = makeOrder({ id: 'o-can', status: 'cancelado', items: sampleItems });
  const ordOk = makeOrder({ id: 'o-ok', items: sampleItems });

  const retCancelada = makeSalesReturn({
    id: 'ret-can-1',
    orderId: 'o-ok',
    date: '2026-01-20',
    status: 'cancelada',
    returnType: 'total',
    items: [
      makeReturnItem({
        id: 'ri-can',
        orderItemId: 'oi-nb',
        productId: 'prod-a',
        productCode: 'CIM-50',
        description: 'Cimento',
        originalQuantity: 10,
        previouslyReturnedQuantity: 0,
        quantity: 10,
        unitPrice: 40,
        unitCost: 25,
        totalPrice: 400,
        totalNet: 400,
      }),
    ],
    subtotalReturned: 400,
    discountProportional: 0,
    totalReturned: 400,
    totalCmvReversed: 250,
  });

  const rep = calculateOrderProfitabilityReport({
    orders: [ordOrc, ordBon, ordCan, ordOk],
    salesReturns: [retCancelada],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: [],
    variableExpenses: [expGen],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  });

  assert(rep.orders.length === 1 && rep.orders[0].orderId === 'o-ok', 'Somente venda faturável aparece no relatório');
  assertClose(rep.orders[0].returnsDeduction, 0, 'Devolução cancelada é totalmente ignorada');
  assertClose(rep.orders[0].netRevenue, 400, 'Faturamento líquido do pedido preservado (400)');
  assertClose(rep.orders[0].manualVariableExpenses, 20, 'Despesa variável 5% sobre 400 = 20');
}

// =========================================================================
// BLOCO 6: DEVOLUÇÕES PARCIAIS, TOTAIS E ESCALONADAS + AVARIA (CMV PERDIDO)
// =========================================================================

console.log('\n=== BLOCO 6: Devoluções parciais, totais, escalonadas e perda de CMV ===');
{
  const ordRet = makeOrder({
    id: 'ord-ret-1',
    createdAt: '2026-01-10T10:00:00.000Z',
    subtotal: 1000,
    discountTotal: 100,
    total: 900,
    items: [
      makeOrderItem({
        id: 'oi-r1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000, // desconto global de 100
        unitCost: 60,
      }),
    ],
  });

  const retRules: ManagerialVariableExpense[] = [
    makeVarExpense({
      id: 've-r-pct',
      description: 'Imposto 6% Líquido',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 6,
    }),
    makeVarExpense({
      id: 've-r-un',
      description: 'Embalagem R$ 3/un',
      category: 'embalagens',
      scope: 'geral',
      calculationType: 'valor_fixo_unidade',
      rate: 3,
    }),
    makeVarExpense({
      id: 've-r-ped',
      description: 'Frete Fixo R$ 25/pedido',
      category: 'frete_entrega',
      scope: 'geral',
      calculationType: 'valor_fixo_pedido',
      rate: 25,
    }),
  ];

  const origEval = calculateOrderVariableExpenses({
    order: ordRet,
    products,
    variableExpenses: retRules,
  });
  assertClose(origEval.total, 109, 'Venda original totaliza R$ 109,00 (54 + 30 + 25)');

  const retPartial1 = makeSalesReturn({
    id: 'ret-1',
    orderId: 'ord-ret-1',
    date: '2026-01-12',
    returnType: 'parcial',
    items: [
      makeReturnItem({
        id: 'ri-1',
        orderItemId: 'oi-r1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 0,
        quantity: 4,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 400,
        totalNet: 400,
      }),
    ],
    subtotalReturned: 400,
    discountProportional: 40,
    totalReturned: 360,
    totalCmvReversed: 240,
  });

  const retPartial2 = makeSalesReturn({
    id: 'ret-2',
    orderId: 'ord-ret-1',
    date: '2026-01-15',
    returnType: 'parcial',
    items: [
      makeReturnItem({
        id: 'ri-2',
        orderItemId: 'oi-r1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 4,
        quantity: 6,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 600,
        totalNet: 600,
      }),
    ],
    subtotalReturned: 600,
    discountProportional: 60,
    totalReturned: 540,
    totalCmvReversed: 360,
  });

  const allRets = [retPartial1, retPartial2];

  const rev1 = calculateSalesReturnVariableExpenseReversal({
    salesReturn: retPartial1,
    originalOrder: ordRet,
    allOrderActiveReturns: allRets,
    products,
    variableExpenses: retRules,
  });
  assertClose(rev1.itemLevelReversed, 33.6, 'Parcial 40% estorna exatamente 40% dos itens (33.60)');
  assertClose(rev1.orderLevelFixedReversed, 0, 'Parcial NÃO estorna valor_fixo_pedido');
  assert(!rev1.orderFixedFeeReversed, 'Flag orderFixedFeeReversed == false na parcial');

  const rev2 = calculateSalesReturnVariableExpenseReversal({
    salesReturn: retPartial2,
    originalOrder: ordRet,
    allOrderActiveReturns: allRets,
    products,
    variableExpenses: retRules,
  });
  assertClose(rev2.itemLevelReversed, 50.4, 'Segunda parcial (60%) estorna exatamente 50.40');
  assertClose(rev2.orderLevelFixedReversed, 25, 'Segunda parcial que completa 100% estorna valor_fixo_pedido 1 única vez (25)');
  assert(rev2.orderFixedFeeReversed, 'Flag orderFixedFeeReversed == true ao completar 100%');
  assertClose(
    rev1.totalReversed + rev2.totalReversed,
    origEval.total,
    'Soma dos estornos (33.60 + 75.40 = 109.00) zera 100% da venda original'
  );

  // Guarda anti-duplicidade com 3ª devolução redundante
  const retExtra3 = makeSalesReturn({
    id: 'ret-3',
    orderId: 'ord-ret-1',
    date: '2026-01-16',
    returnType: 'total',
    items: [
      makeReturnItem({
        id: 'ri-3',
        orderItemId: 'oi-r1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 10,
        quantity: 0,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 0,
        totalNet: 0,
      }),
    ],
    subtotalReturned: 0,
    discountProportional: 0,
    totalReturned: 0,
    totalCmvReversed: 0,
  });
  const rev3 = calculateSalesReturnVariableExpenseReversal({
    salesReturn: retExtra3,
    originalOrder: ordRet,
    allOrderActiveReturns: [...allRets, retExtra3],
    products,
    variableExpenses: retRules,
  });
  assertClose(rev3.orderLevelFixedReversed, 0, 'Guarda anti-duplicidade: valor_fixo_pedido nunca estorna 2x');

  // Cenário de avaria (totalCmvReversed = 0, totalCmvLost = 240): CMV perdido permanece no CMV do pedido
  const retAvaria = makeSalesReturn({
    ...retPartial1,
    id: 'ret-avaria',
    items: [{ ...retPartial1.items[0], condition: 'avaria_quarentena' }],
    totalCmvReversed: 0,
    totalCmvLost: 240,
  });
  const repAvaria = calculateOrderProfitabilityReport({
    orders: [ordRet],
    salesReturns: [retAvaria],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: [],
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  });
  assertClose(repAvaria.orders[0].cmv, 600, 'Devolução por avaria mantém CMV não recuperado (600)');
  assertClose(repAvaria.orders[0].cmvLostByReturns, 240, 'CMV perdido registrado explicitamente (240)');
  assertClose(repAvaria.orders[0].grossProfit, 540 - 600, 'Lucro bruto reflete perda de avaria (-60)');
}

// =========================================================================
// BLOCO 7: VIGÊNCIA HISTÓRICA, REAJUSTE, CORREÇÃO, INATIVAÇÃO E DEVOLUÇÃO PÓS-REAJUSTE
// =========================================================================

console.log('\n=== BLOCO 7: Vigência histórica, reajuste, correção, inativação e devolução pós-reajuste ===');
{
  const expHist = makeVarExpense({
    id: 've-hist',
    description: 'Imposto com Reajuste',
    category: 'impostos_sobre_vendas',
    scope: 'geral',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: 8,
    startDate: '2026-01-01',
    status: 'inativo',
    inactiveFrom: '2026-03-01',
    valueHistory: [
      {
        id: 'vh-1',
        rate: 5,
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-01-31',
      },
      {
        id: 'vh-2',
        rate: 8,
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        effectiveFrom: '2026-02-01',
      },
    ],
  });

  assert(getEffectiveVariableExpenseEntryForDate(expHist, '2025-12-31') === null, 'Antes do startDate => null');
  assertClose(getEffectiveVariableExpenseEntryForDate(expHist, '2026-01-20')?.rate || 0, 5, 'Jan aplica 5%');
  assertClose(getEffectiveVariableExpenseEntryForDate(expHist, '2026-02-15')?.rate || 0, 8, 'Fev aplica 8%');
  assert(getEffectiveVariableExpenseEntryForDate(expHist, '2026-03-01') === null, 'Data >= inactiveFrom => null');

  const ordJan = makeOrder({
    id: 'ord-jan-20',
    createdAt: '2026-01-20T12:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-j20',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });

  const retInFeb = makeSalesReturn({
    id: 'ret-feb-10',
    orderId: 'ord-jan-20',
    date: '2026-02-10',
    reason: 'desistencia_cliente',
    returnType: 'total',
    items: [
      makeReturnItem({
        id: 'ri-feb',
        orderItemId: 'oi-j20',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 0,
        quantity: 10,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 1000,
        totalNet: 1000,
      }),
    ],
    subtotalReturned: 1000,
    discountProportional: 0,
    totalReturned: 1000,
    totalCmvReversed: 600,
  });

  const saleJanEval = calculateOrderVariableExpenses({
    order: ordJan,
    products,
    variableExpenses: [expHist],
  });
  const revInFeb = calculateSalesReturnVariableExpenseReversal({
    salesReturn: retInFeb,
    originalOrder: ordJan,
    allOrderActiveReturns: [retInFeb],
    products,
    variableExpenses: [expHist],
  });

  assertClose(saleJanEval.total, 50, 'Venda de 20/01 calcula 5% = R$ 50,00');
  assertClose(
    revInFeb.totalReversed,
    50,
    'Devolução em 10/02 (após reajuste para 8%) ancora em 20/01 e estorna exatamente R$ 50,00 (5%)'
  );

  const expCorrected: ManagerialVariableExpense = {
    ...expHist,
    valueHistory: [
      { ...expHist.valueHistory[0], rate: 5.5 },
      expHist.valueHistory[1],
    ],
  };
  assertClose(getEffectiveVariableExpenseEntryForDate(expCorrected, '2026-01-20')?.rate || 0, 5.5, 'Correção da faixa original recalcula Jan para 5.5%');
  assertClose(getEffectiveVariableExpenseEntryForDate(expCorrected, '2026-02-15')?.rate || 0, 8, 'Correção da faixa original preserva Fev (8%)');
}

// =========================================================================
// BLOCO 8: TAXAS DE MEIOS DE PAGAMENTO (SIMPLES, MÚLTIPLO E POLÍTICA EM DEVOLUÇÃO)
// =========================================================================

console.log('\n=== BLOCO 8: Taxas de pagamento (simples, múltiplo e manutenção em devoluções) ===');
{
  // 8A: Pagamento único em Cartão de Crédito (3% de R$ 1.000 = R$ 30) com devolução SEM estorno da operadora
  const ordCard = makeOrder({
    id: 'ord-fee-1',
    paymentMethod: 'cartao_credito',
    items: [
      makeOrderItem({
        id: 'oi-fee-1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });

  const retSemEstornoTaxa = makeSalesReturn({
    id: 'ret-fee-no',
    orderId: 'ord-fee-1',
    date: '2026-01-18',
    returnType: 'parcial',
    items: [
      makeReturnItem({
        id: 'ri-fee-no',
        orderItemId: 'oi-fee-1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 0,
        quantity: 5,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 500,
        totalNet: 500,
      }),
    ],
    subtotalReturned: 500,
    discountProportional: 0,
    totalReturned: 500,
    totalCmvReversed: 300,
    // reversedPaymentFeeAmount OMITIDO!
  });

  const feeNoRev = calculateOrderPaymentMethodFees(ordCard, paymentMethods, [retSemEstornoTaxa]);
  assertClose(feeNoRev.grossFee, 30, 'Taxa bruta cartão crédito 3% de 1000 = 30');
  assertClose(
    feeNoRev.confirmedFeeReversed,
    0,
    'Devolução sem reversedPaymentFeeAmount NÃO presume estorno de taxa (0)'
  );
  assertClose(
    feeNoRev.netFee,
    30,
    'Taxa líquida mantém integralmente R$ 30,00 mesmo com devolução de 50%'
  );

  // 8B: Mesmo pedido com devolução COM estorno efetivo e comprovado pela operadora (R$ 12,00)
  const retComEstornoTaxa: SalesReturn = {
    ...retSemEstornoTaxa,
    id: 'ret-fee-yes',
    reversedPaymentFeeAmount: 12,
  };
  const feeWithRev = calculateOrderPaymentMethodFees(ordCard, paymentMethods, [retComEstornoTaxa]);
  assertClose(feeWithRev.confirmedFeeReversed, 12, 'Estorno efetivo comprovado registrado = 12');
  assertClose(feeWithRev.netFee, 18, 'Taxa líquida abate apenas o estorno comprovado (30 - 12 = 18)');

  // 8C: Pagamento múltiplo (R$ 400 débito 1.5% + R$ 600 crédito 3% = 6 + 18 = R$ 24)
  const ordMultiPay = makeOrder({
    id: 'ord-fee-multi',
    paymentMethod: 'multiplo',
    multiplePayments: [
      { method: 'cartao_debito', amount: 400 },
      { method: 'cartao_credito', amount: 600 },
    ],
    items: [
      makeOrderItem({
        id: 'oi-fee-m',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });
  const feeMulti = calculateOrderPaymentMethodFees(ordMultiPay, paymentMethods, []);
  assert(feeMulti.segments.length === 2, 'Pagamento múltiplo detalha 2 segmentos');
  assertClose(feeMulti.grossFee, 24, 'Pagamento múltiplo: 1.5% de 400 (6) + 3% de 600 (18) = 24');
  assertClose(feeMulti.netFee, 24, 'Taxa líquida múltipla = 24');
}

// =========================================================================
// BLOCO 9: COMISSÕES NATIVAS E ZERO DUPLICIDADE COM COMISSÕES EXTRAS
// =========================================================================

console.log('\n=== BLOCO 9: Comissões nativas dos vendedores + estorno + zero duplicidade ===');
{
  const ordComm = makeOrder({
    id: 'ord-comm-1',
    userId: 'user-seller-1', // 2%
    paymentMethod: 'cartao_credito', // 3%
    items: [
      makeOrderItem({
        id: 'oi-comm-1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });

  const retComm = makeSalesReturn({
    id: 'ret-comm-1',
    orderId: 'ord-comm-1',
    date: '2026-01-20',
    returnType: 'parcial',
    items: [
      makeReturnItem({
        id: 'ri-comm-1',
        orderItemId: 'oi-comm-1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 0,
        quantity: 2,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 200,
        totalNet: 200,
      }),
    ],
    subtotalReturned: 200,
    discountProportional: 0,
    totalReturned: 200,
    totalCmvReversed: 120,
    reversedCommissionAmount: 4, // 2% de 200
  });

  const commRes = calculateOrderNativeCommission(ordComm, userMap, [retComm]);
  assertClose(commRes.grossCommission, 20, 'Comissão nativa bruta = 2% de 1000 = 20');
  assertClose(commRes.reversedCommission, 4, 'Estorno de comissão nativa = 4');
  assertClose(commRes.netCommission, 16, 'Comissão nativa líquida = 16');

  const extraCommVar = makeVarExpense({
    id: 've-extra-comm',
    description: 'Bônus Extra Campanha 1%',
    category: 'comissoes_extras',
    scope: 'geral',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: 1,
  });

  const repComm = calculateOrderProfitabilityReport({
    orders: [ordComm],
    salesReturns: [retComm],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: [],
    variableExpenses: [extraCommVar],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  });

  const item = repComm.orders[0];
  assertClose(item.paymentMethodFees, 30, 'Taxa pagamento mantida integralmente (30)');
  assertClose(item.salesCommissions, 16, 'Comissão nativa líquida (16)');
  assertClose(item.manualVariableExpenses, 8, 'Comissão extra 1% sobre 800 líquido = 8 (10 - 2 estornado)');
  assertClose(item.totalVariableExpenses, 54, 'Total variáveis = 30 + 16 + 8 = 54 (sem duplicidade)');
  // Lucro bruto = 800 - 480 = 320; Lucro líquido estimado = 320 - 54 = 266
  assertClose(item.grossProfit, 320, 'Lucro bruto = 800 - 480 = 320');
  assertClose(item.estimatedNetProfit, 266, 'Lucro líquido estimado = 320 - 54 = 266');
}

// =========================================================================
// BLOCO 10: RATEIO MENSAL DE DESPESAS FIXAS (MÊS ENCERRADO, BISSEXTO, FILTRO PARCIAL)
// =========================================================================

console.log('\n=== BLOCO 10: Rateio mensal de fixas (mês encerrado, ano bissexto e filtros parciais) ===');
{
  // 10A: Verifica dias reais de Fevereiro 2024 (bissexto = 29) vs Fevereiro 2026 (28) vs Janeiro 2026 (31)
  const feb2024 = calculateMonthlyCompanyFixedAccrual({
    companyId: 'comp-matriz',
    monthKey: '2024-02',
    fixedExpenses: baseFixedExpenses,
    todayIso: '2026-03-31',
  });
  const feb2026 = calculateMonthlyCompanyFixedAccrual({
    companyId: 'comp-matriz',
    monthKey: '2026-02',
    fixedExpenses: baseFixedExpenses,
    todayIso: '2026-03-31',
  });
  const jan2026 = calculateMonthlyCompanyFixedAccrual({
    companyId: 'comp-matriz',
    monthKey: '2026-01',
    fixedExpenses: baseFixedExpenses,
    todayIso: '2026-03-31',
  });

  assert(feb2024.daysInMonth === 29 && feb2024.daysConsidered === 29 && !feb2024.isProvisional, 'Fev/2024 bissexto: 29/29 dias, definitivo');
  assertClose(feb2024.monthlyAccruedFixedExpenses, 3100, 'Fev/2024 fechado apropria 100% do valor mensal (3100)');
  assert(feb2026.daysInMonth === 28 && feb2026.daysConsidered === 28 && !feb2026.isProvisional, 'Fev/2026 comum: 28/28 dias, definitivo');
  assertClose(feb2026.monthlyAccruedFixedExpenses, 3100, 'Fev/2026 fechado apropria 100% do valor mensal (3100)');
  assert(jan2026.daysInMonth === 31 && jan2026.daysConsidered === 31 && !jan2026.isProvisional, 'Jan/2026: 31/31 dias, definitivo');
  assertClose(jan2026.monthlyAccruedFixedExpenses, 3100, 'Jan/2026 fechado apropria 100% do valor mensal (3100)');

  // 10B: 3 pedidos no mês de Janeiro/2026 na Matriz:
  // Pedido 1 (dia 05): R$ 1.000 (20% do mês) -> fixa rateada = 20% de 3100 = 620
  // Pedido 2 (dia 15): R$ 1.500 (30% do mês) -> fixa rateada = 30% de 3100 = 930
  // Pedido 3 (dia 25): R$ 2.500 (50% do mês) -> fixa rateada = 50% de 3100 = 1550
  // Total mensal = R$ 5.000; Soma rateada = 3100 (100% conciliado!)
  const ordJan1 = makeOrder({
    id: 'ord-jan-p1',
    number: 'PED-1001',
    customerName: 'Construtora Alpha',
    userId: 'user-seller-1',
    createdAt: '2026-01-05T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-jp1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });
  const ordJan2 = makeOrder({
    id: 'ord-jan-p2',
    number: 'PED-1002',
    customerName: 'Engenharia Beta',
    userId: 'user-seller-0',
    createdAt: '2026-01-15T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-jp2',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 15,
        unitPrice: 100,
        totalPrice: 1500,
        unitCost: 60,
      }),
    ],
  });
  const ordJan3 = makeOrder({
    id: 'ord-jan-p3',
    number: 'PED-1003',
    customerName: 'Obras Gama',
    userId: 'user-seller-0',
    createdAt: '2026-01-25T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-jp3',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 25,
        unitPrice: 100,
        totalPrice: 2500,
        unitCost: 60,
      }),
    ],
  });

  const repFullJan = calculateOrderProfitabilityReport({
    orders: [ordJan1, ordJan2, ordJan3],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  });

  const p1Full = repFullJan.orders.find((o) => o.orderId === 'ord-jan-p1')!;
  const p2Full = repFullJan.orders.find((o) => o.orderId === 'ord-jan-p2')!;
  const p3Full = repFullJan.orders.find((o) => o.orderId === 'ord-jan-p3')!;

  assertClose(p1Full.allocatedFixedExpense, 620, 'Mês completo: Pedido 1 (20%) recebe R$ 620,00 de fixa');
  assertClose(p2Full.allocatedFixedExpense, 930, 'Mês completo: Pedido 2 (30%) recebe R$ 930,00 de fixa');
  assertClose(p3Full.allocatedFixedExpense, 1550, 'Mês completo: Pedido 3 (50%) recebe R$ 1.550,00 de fixa');
  assertClose(
    repFullJan.summary.allocatedFixedExpenses,
    3100,
    'Soma do rateio nos pedidos do mês completo === 100% da despesa fixa do mês (3100)'
  );
  assertClose(
    repFullJan.fixedReconciliation.totals.totalAllocatedToOtherOrdersInMonth,
    0,
    'Sem filtro parcial, allocatedToOtherOrdersInMonth == 0'
  );

  // 10C: Filtro parcial de período (somente 01/01 a 10/01 -> exibe apenas Pedido 1)
  // Denominador DEVE continuar sendo R$ 5.000 (mês completo!), e Pedido 1 DEVE continuar com R$ 620,00!
  const repPartialDate = calculateOrderProfitabilityReport({
    orders: [ordJan1, ordJan2, ordJan3],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-10',
    todayIso: '2026-03-31',
  });

  assert(repPartialDate.orders.length === 1, 'Filtro parcial de datas exibe somente 1 pedido');
  assertClose(
    repPartialDate.orders[0].allocatedFixedExpense,
    620,
    'Filtro parcial de datas mantém denominador mensal intacto: Pedido 1 continua com R$ 620,00 (nunca 3100!)'
  );
  assertClose(
    repPartialDate.orders[0].monthlyCompanyNetRevenueBase,
    5000,
    'monthlyCompanyNetRevenueBase continua sendo o mês inteiro (5000)'
  );
  const recPartial = repPartialDate.fixedReconciliation.byCompanyMonth[0];
  assertClose(
    recPartial.allocatedToDisplayedOrders +
      recPartial.allocatedToOtherOrdersInMonth +
      recPartial.unabsorbedFixedExpenses,
    recPartial.monthlyAccruedFixedExpenses,
    'Conciliação exata sob filtro parcial: exibidos (620) + outros do mês (2480) + não absorvido (0) == 3100'
  );
  assertClose(recPartial.allocatedToOtherOrdersInMonth, 2480, 'Outros pedidos do mês absorvem exatamente 2480');

  // 10D: Filtro por cliente ("Beta") ou número de pedido ("1002") ou vendedor também NUNCA distorce o rateio
  const repByCustomer = calculateOrderProfitabilityReport({
    orders: [ordJan1, ordJan2, ordJan3],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
    searchCustomer: 'beta',
  });
  assert(repByCustomer.orders.length === 1 && repByCustomer.orders[0].orderNumber === 'PED-1002', 'Filtro por cliente retorna somente PED-1002');
  assertClose(
    repByCustomer.orders[0].allocatedFixedExpense,
    930,
    'Filtro por cliente mantém rateio exato do mês (930, nunca 3100)'
  );
  const recByCust = repByCustomer.fixedReconciliation.byCompanyMonth[0];
  assertClose(
    recByCust.allocatedToDisplayedOrders + recByCust.allocatedToOtherOrdersInMonth,
    3100,
    'Conciliação exata sob filtro por cliente: 930 + 2170 == 3100'
  );

  // 10E: Filtro por número do pedido ("1001") e por vendedor ("user-seller-1")
  const repBySeller = calculateOrderProfitabilityReport({
    orders: [ordJan1, ordJan2, ordJan3],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
    sellerId: 'user-seller-1',
    searchOrderNumber: '1001',
  });
  assert(repBySeller.orders.length === 1 && repBySeller.orders[0].orderId === 'ord-jan-p1', 'Filtro por vendedor + número do pedido funciona');
  assertClose(repBySeller.orders[0].allocatedFixedExpense, 620, 'Filtro por vendedor + nº pedido preserva rateio exato (620)');
}

// =========================================================================
// BLOCO 11: MÊS EM ANDAMENTO (APROPRIAÇÃO PROPORCIONAL ATÉ HOJE + PROVISÓRIO)
// =========================================================================

console.log('\n=== BLOCO 11: Mês em andamento (apropriação somente até todayIso + sinalização provisória) ===');
{
  // Março/2026 tem 31 dias; despesa fixa mensal da Matriz = R$ 3.100 (R$ 100/dia).
  // Com todayIso = '2026-03-10', deve apropriar EXATAMENTE 10 dias = R$ 1.000,00 (provisório).
  const ordMar1 = makeOrder({
    id: 'ord-mar-1',
    createdAt: '2026-03-04T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-m1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 6,
        unitPrice: 100,
        totalPrice: 600,
        unitCost: 60,
      }),
    ],
  });
  const ordMar2 = makeOrder({
    id: 'ord-mar-2',
    createdAt: '2026-03-09T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-m2',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 4,
        unitPrice: 100,
        totalPrice: 400,
        unitCost: 60,
      }),
    ],
  });

  const repMar = calculateOrderProfitabilityReport({
    orders: [ordMar1, ordMar2],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-03-01',
    endDate: '2026-03-31',
    todayIso: '2026-03-10',
  });

  const recMar = repMar.fixedReconciliation.byCompanyMonth[0];
  assert(recMar.isProvisional === true, 'Mês em andamento sinalizado como isProvisional === true');
  assert(recMar.daysConsidered === 10 && recMar.accrualEndDate === '2026-03-10', 'Considera exatamente 10 dias (01/03 a 10/03)');
  assertClose(recMar.monthlyAccruedFixedExpenses, 1000, 'Despesa fixa apropriada até dia 10/03 = 10/31 de 3100 = R$ 1.000,00');
  assert(repMar.summary.hasProvisionalFixedAllocation === true, 'Resumo sinaliza hasProvisionalFixedAllocation === true');

  const pMar1 = repMar.orders.find((o) => o.orderId === 'ord-mar-1')!;
  const pMar2 = repMar.orders.find((o) => o.orderId === 'ord-mar-2')!;
  assert(pMar1.isProvisionalFixedAllocation === true, 'Pedido em mês corrente carrega isProvisionalFixedAllocation === true');
  assertClose(pMar1.allocatedFixedExpense, 600, 'Pedido 1 (60% do mês até hoje) recebe 60% de 1000 = R$ 600,00');
  assertClose(pMar2.allocatedFixedExpense, 400, 'Pedido 2 (40% do mês até hoje) recebe 40% de 1000 = R$ 400,00');
  assertClose(repMar.summary.allocatedFixedExpenses, 1000, 'Conciliação exata no mês em andamento (600 + 400 == 1000)');

  // Mês futuro (Abril/2026 quando hoje é 10/03/2026): apropria 0
  const aprAccrual = calculateMonthlyCompanyFixedAccrual({
    companyId: 'comp-matriz',
    monthKey: '2026-04',
    fixedExpenses: baseFixedExpenses,
    todayIso: '2026-03-10',
  });
  assert(aprAccrual.isProvisional === true && aprAccrual.daysConsidered === 0, 'Mês futuro: provisório com 0 dias considerados');
  assertClose(aprAccrual.monthlyAccruedFixedExpenses, 0, 'Mês futuro apropria R$ 0,00');
}

// =========================================================================
// BLOCO 12: MÊS SEM FATURAMENTO (ZERO DIVISÃO POR ZERO) E DIAS SEM VENDA
// =========================================================================

console.log('\n=== BLOCO 12: Mês sem faturamento, 100% devolvido e dias sem venda ===');
{
  // 12A: Mês sem nenhum pedido na Matriz (Jan/2026) -> 0 divisão por zero, 100% em unabsorbedFixedExpenses
  const repZero = calculateOrderProfitabilityReport({
    orders: [],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  });
  const recZero = repZero.fixedReconciliation.byCompanyMonth[0];
  assert(repZero.orders.length === 0, 'Mês sem vendas retorna 0 pedidos');
  assert(repZero.summary.grossMarginPercent === null && repZero.summary.estimatedNetMarginPercent === null, 'Margens retornam null (N/A) quando faturamento líquido == 0');
  assert(recZero.fixedLoadPercentOfMonthlyNetRevenue === null, 'Carga fixa % retorna null (zero divisão por zero)');
  assertClose(recZero.unabsorbedFixedExpenses, 3100, '100% da despesa fixa do mês sem vendas vai para unabsorbedFixedExpenses (3100)');
  assert(recZero.daysWithSalesCount === 0 && recZero.daysWithoutSalesCount === 31, 'Contabiliza 0 dias com venda e 31 dias sem venda');

  // 12B: Período de 2 meses (Jan com 0 vendas + Fev com 1 venda em 1 único dia)
  // Fixas de Jan (3100) NÃO podem vazar para Fev! Fev absorve exatamente 3100 (seus 28 dias, sendo 27 dias sem venda).
  const ordFebOnly = makeOrder({
    id: 'ord-feb-only',
    createdAt: '2026-02-14T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-fo',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 100,
        unitPrice: 100,
        totalPrice: 10000,
        unitCost: 60,
      }),
    ],
  });

  const repTwoMonths = calculateOrderProfitabilityReport({
    orders: [ordFebOnly],
    salesReturns: [],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-02-28',
    todayIso: '2026-03-31',
  });

  assert(
    enumerateMonthsInRange('2026-01-01', '2026-02-28').join(',') === '2026-01,2026-02',
    'enumerateMonthsInRange enumera exatamente 2026-01 e 2026-02'
  );
  const recJan = repTwoMonths.fixedReconciliation.byCompanyMonth.find((m) => m.monthKey === '2026-01')!;
  const recFeb = repTwoMonths.fixedReconciliation.byCompanyMonth.find((m) => m.monthKey === '2026-02')!;

  assertClose(recJan.unabsorbedFixedExpenses, 3100, 'Janeiro sem vendas mantém 3100 não absorvidos em Janeiro');
  assertClose(recFeb.unabsorbedFixedExpenses, 0, 'Fevereiro absorve 100% de suas fixas');
  assert(recFeb.daysWithSalesCount === 1 && recFeb.daysWithoutSalesCount === 27, 'Fevereiro registra 1 dia com venda e 27 dias sem venda absorvidos no próprio mês');
  assertClose(
    repTwoMonths.orders[0].allocatedFixedExpense,
    3100,
    'Pedido de Fevereiro absorve APENAS as fixas de Fevereiro (3100) — fixas de Janeiro nunca vazam para Fevereiro!'
  );

  // 12C: Mês com 1 único pedido 100% devolvido (faturamento líquido == 0, taxa de cartão mantida!)
  const ordFullRet = makeOrder({
    id: 'ord-100ret',
    paymentMethod: 'cartao_credito', // 3% de 1000 = 30
    createdAt: '2026-01-12T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-100r',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });
  const ret100 = makeSalesReturn({
    id: 'ret-100',
    orderId: 'ord-100ret',
    date: '2026-01-15',
    returnType: 'total',
    items: [
      makeReturnItem({
        id: 'ri-100',
        orderItemId: 'oi-100r',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 0,
        quantity: 10,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 1000,
        totalNet: 1000,
      }),
    ],
    subtotalReturned: 1000,
    discountProportional: 0,
    totalReturned: 1000,
    totalCmvReversed: 600,
  });

  const rep100Ret = calculateOrderProfitabilityReport({
    orders: [ordFullRet],
    salesReturns: [ret100],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  });
  const o100 = rep100Ret.orders[0];
  assertClose(o100.netRevenue, 0, 'Pedido 100% devolvido tem netRevenue == 0');
  assertClose(o100.allocatedFixedExpense, 0, 'Pedido 100% devolvido recebe 0 de despesa fixa (sem NaN/Infinity)');
  assert(o100.grossMarginPercent === null && o100.estimatedNetMarginPercent === null, 'Margens do pedido 100% devolvido são null');
  assertClose(o100.estimatedNetProfit, -30, 'Prejuízo líquido exato = -R$ 30,00 (taxa de cartão não estornada pela operadora)');
  assertClose(
    rep100Ret.fixedReconciliation.byCompanyMonth[0].unabsorbedFixedExpenses,
    3100,
    'Fixas do mês com faturamento líquido zerado ficam em unabsorbedFixedExpenses (3100)'
  );
}

// =========================================================================
// BLOCO 13: DEVOLUÇÃO POSTERIOR AO MÊS DA VENDA (VENDA EM JAN, DEVOLUÇÃO EM FEV)
// =========================================================================

console.log('\n=== BLOCO 13: Devolução posterior ao mês da venda (venda Jan -> devolução Fev) ===');
{
  const ordJanSale = makeOrder({
    id: 'ord-jan-postret',
    number: 'PED-JAN-28',
    userId: 'user-seller-1', // 2% comissão
    paymentMethod: 'cartao_credito', // 3% taxa
    createdAt: '2026-01-28T15:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-jpr',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });

  // Devolução parcial de 20% ocorrida em 05/02/2026 (mês posterior!)
  const retFebPost = makeSalesReturn({
    id: 'ret-feb-post',
    orderId: 'ord-jan-postret',
    date: '2026-02-05',
    returnType: 'parcial',
    items: [
      makeReturnItem({
        id: 'ri-fp',
        orderItemId: 'oi-jpr',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        originalQuantity: 10,
        previouslyReturnedQuantity: 0,
        quantity: 2,
        unitPrice: 100,
        unitCost: 60,
        totalPrice: 200,
        totalNet: 200,
      }),
    ],
    subtotalReturned: 200,
    discountProportional: 0,
    totalReturned: 200,
    totalCmvReversed: 120,
    reversedCommissionAmount: 4, // 2% de 200
  });

  // Regra de imposto 5% em Jan e 8% em Fev (devolução deve estornar 5%!)
  const expTaxShift = makeVarExpense({
    id: 've-shift',
    description: 'Imposto 5% Jan -> 8% Fev',
    category: 'impostos_sobre_vendas',
    scope: 'geral',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: 8,
    startDate: '2026-01-01',
    valueHistory: [
      {
        id: 'vh-sh1',
        rate: 5,
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-01-31',
      },
      {
        id: 'vh-sh2',
        rate: 8,
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        effectiveFrom: '2026-02-01',
      },
    ],
  });

  // Consulta exclusiva de JANEIRO/2026
  const repJan = calculateOrderProfitabilityReport({
    orders: [ordJanSale],
    salesReturns: [retFebPost],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: [expTaxShift],
    companyFilter: 'comp-matriz',
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  });

  const o = repJan.orders[0];
  assert(o.hasReturns === true, 'Pedido sinaliza hasReturns === true');
  assert(o.hasReturnAfterSaleMonth === true, 'Pedido sinaliza hasReturnAfterSaleMonth === true');
  assert(o.hasReturnAfterReportPeriodEnd === true, 'Pedido sinaliza hasReturnAfterReportPeriodEnd === true');
  assert(o.latestReturnDate === '2026-02-05', 'latestReturnDate registra 2026-02-05');
  assert(repJan.summary.ordersWithPostSaleReturnCount === 1, 'Resumo contabiliza 1 pedido com devolução posterior');
  assertClose(o.returnsDeduction, 200, 'Devolução de Fevereiro abatida do pedido de Janeiro (200)');
  assertClose(o.netRevenue, 800, 'Faturamento líquido do pedido de Janeiro ajustado para 800');
  assertClose(o.cmv, 480, 'CMV ajustado para 480 (600 - 120)');
  assertClose(o.grossProfit, 320, 'Lucro bruto ajustado para 320');
  assertClose(o.paymentMethodFees, 30, 'Taxa de cartão mantida integralmente (30)');
  assertClose(o.salesCommissions, 16, 'Comissão nativa ajustada para 16 (20 - 4)');
  assertClose(o.manualVariableExpenses, 40, 'Imposto estornado pela alíquota de Janeiro (50 - 10 = 40, nunca 8%!)');
  assertClose(o.allocatedFixedExpense, 3100, 'Rateio fixo de Janeiro = 100% de 3100 (único pedido de Janeiro)');
  assertClose(
    o.returnsDetail[0].reversedVariableExpenses,
    10,
    'returnsDetail registra exatamente R$ 10,00 de variável estornada com data 2026-02-05'
  );
  assert(
    o.returnsDetail[0].isAfterSaleMonth && o.returnsDetail[0].isAfterReportPeriodEnd,
    'returnsDetail sinaliza devolução posterior ao mês e ao período'
  );
}

// =========================================================================
// BLOCO 14: ISOLAMENTO RIGOROSO MATRIZ X FILIAL E CONSOLIDADO ('todas')
// =========================================================================

console.log('\n=== BLOCO 14: Isolamento Matriz x Filial e soma exata no Consolidado ===');
{
  // Matriz: 2 pedidos em Jan (R$ 1.000 e R$ 3.000 -> total R$ 4.000; fixa Matriz = R$ 3.100; imposto Matriz = 6%)
  // Filial: 2 pedidos em Jan (R$ 1.000 e R$ 1.000 -> total R$ 2.000; fixa Filial = R$ 1.550; imposto Filial = 9% + taxa pedido R$ 20)
  const ordM1 = makeOrder({
    id: 'ord-m-1',
    companyId: 'comp-matriz',
    userId: 'user-seller-1', // 2%
    paymentMethod: 'cartao_credito', // 3%
    createdAt: '2026-01-10T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-m1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });
  const ordM2 = makeOrder({
    id: 'ord-m-2',
    companyId: 'comp-matriz',
    userId: 'user-seller-0',
    paymentMethod: 'pix',
    createdAt: '2026-01-20T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-m2',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 30,
        unitPrice: 100,
        totalPrice: 3000,
        unitCost: 60,
      }),
    ],
  });

  const ordF1 = makeOrder({
    id: 'ord-f-1',
    companyId: 'comp-filial',
    userId: 'user-seller-2', // 3%
    paymentMethod: 'cartao_debito', // 1.5%
    createdAt: '2026-01-11T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-f1',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });
  const ordF2 = makeOrder({
    id: 'ord-f-2',
    companyId: 'comp-filial',
    userId: 'user-seller-0',
    paymentMethod: 'pix',
    createdAt: '2026-01-22T10:00:00.000Z',
    items: [
      makeOrderItem({
        id: 'oi-f2',
        productId: 'prod-c',
        productCode: 'POR-60',
        description: 'Porcelanato',
        quantity: 10,
        unitPrice: 100,
        totalPrice: 1000,
        unitCost: 60,
      }),
    ],
  });

  const multiCompanyVars: ManagerialVariableExpense[] = [
    makeVarExpense({
      id: 've-m-6',
      companyId: 'comp-matriz',
      description: 'Simples Matriz 6%',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 6,
    }),
    makeVarExpense({
      id: 've-f-9',
      companyId: 'comp-filial',
      description: 'Imposto Filial 9%',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 9,
    }),
    makeVarExpense({
      id: 've-f-ped',
      companyId: 'comp-filial',
      description: 'Entrega Filial R$ 20/pedido',
      category: 'frete_entrega',
      scope: 'geral',
      calculationType: 'valor_fixo_pedido',
      rate: 20,
    }),
  ];

  const sharedInput = {
    orders: [ordM1, ordM2, ordF1, ordF2],
    salesReturns: [] as SalesReturn[],
    products,
    paymentMethods,
    users,
    companies,
    fixedExpenses: baseFixedExpenses,
    variableExpenses: multiCompanyVars,
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    todayIso: '2026-03-31',
  };

  const repMatriz = calculateOrderProfitabilityReport({
    ...sharedInput,
    companyFilter: 'comp-matriz',
  });
  const repFilial = calculateOrderProfitabilityReport({
    ...sharedInput,
    companyFilter: 'comp-filial',
  });
  const repConsol = calculateOrderProfitabilityReport({
    ...sharedInput,
    companyFilter: 'todas',
  });

  // Confere isolamento das despesas fixas (Matriz 3100 / 4000 => ordM1 25% = 775; Filial 1550 / 2000 => ordF1 50% = 775)
  const m1InMatriz = repMatriz.orders.find((o) => o.orderId === 'ord-m-1')!;
  const m1InConsol = repConsol.orders.find((o) => o.orderId === 'ord-m-1')!;
  const f1InFilial = repFilial.orders.find((o) => o.orderId === 'ord-f-1')!;
  const f1InConsol = repConsol.orders.find((o) => o.orderId === 'ord-f-1')!;

  assertClose(m1InMatriz.allocatedFixedExpense, 775, 'Matriz isolada: ordM1 (25% de 4000) recebe 775 de fixa');
  assertClose(f1InFilial.allocatedFixedExpense, 775, 'Filial isolada: ordF1 (50% de 2000) recebe 775 de fixa');
  assertClose(
    m1InConsol.allocatedFixedExpense,
    m1InMatriz.allocatedFixedExpense,
    'Consolidado preserva EXATAMENTE o rateio isolado de ordM1 (775 — não mistura denominador com Filial!)'
  );
  assertClose(
    f1InConsol.allocatedFixedExpense,
    f1InFilial.allocatedFixedExpense,
    'Consolidado preserva EXATAMENTE o rateio isolado de ordF1 (775 — não mistura denominador com Matriz!)'
  );

  // Confere isolamento das despesas variáveis
  assertClose(repMatriz.summary.manualVariableExpenses, 240, 'Matriz variáveis: 6% de 4000 = 240 (sem vazar Filial)');
  assertClose(repFilial.summary.manualVariableExpenses, 220, 'Filial variáveis: 9% de 2000 (180) + 2x20 (40) = 220 (sem vazar Matriz)');

  // Confere soma aritmética exata no Consolidado
  assertClose(
    repConsol.summary.netRevenue,
    repMatriz.summary.netRevenue + repFilial.summary.netRevenue,
    'Consolidado netRevenue == Matriz + Filial (6000)'
  );
  assertClose(
    repConsol.summary.grossProfit,
    repMatriz.summary.grossProfit + repFilial.summary.grossProfit,
    'Consolidado grossProfit == Matriz + Filial (2400)'
  );
  assertClose(
    repConsol.summary.manualVariableExpenses,
    repMatriz.summary.manualVariableExpenses + repFilial.summary.manualVariableExpenses,
    'Consolidado manualVariableExpenses == Matriz + Filial (460)'
  );
  assertClose(
    repConsol.summary.totalVariableExpenses,
    repMatriz.summary.totalVariableExpenses + repFilial.summary.totalVariableExpenses,
    'Consolidado totalVariableExpenses == Matriz + Filial'
  );
  assertClose(
    repConsol.summary.allocatedFixedExpenses,
    repMatriz.summary.allocatedFixedExpenses + repFilial.summary.allocatedFixedExpenses,
    'Consolidado allocatedFixedExpenses == Matriz + Filial (4650)'
  );
  assertClose(
    repConsol.summary.estimatedNetProfit,
    repMatriz.summary.estimatedNetProfit + repFilial.summary.estimatedNetProfit,
    'Consolidado estimatedNetProfit == Matriz + Filial (sem duplicidade)'
  );

  // Confere detalhamento byCompany dentro do Consolidado
  const byMatriz = repConsol.byCompany.find((c) => c.companyId === 'comp-matriz')!;
  const byFilial = repConsol.byCompany.find((c) => c.companyId === 'comp-filial')!;
  assertClose(byMatriz.estimatedNetProfit, repMatriz.summary.estimatedNetProfit, 'byCompany[Matriz] == consulta individual da Matriz');
  assertClose(byFilial.estimatedNetProfit, repFilial.summary.estimatedNetProfit, 'byCompany[Filial] == consulta individual da Filial');
  assertClose(
    repConsol.fixedReconciliation.totals.totalAccruedFixedExpenses,
    4650,
    'Conciliação de fixas consolidada: 3100 (Matriz) + 1550 (Filial) = 4650'
  );
}

console.log(`\n=============================================================`);
console.log(`RESULTADO FINAL: ${passed} passou(aram) | ${failed} falhou(aram)`);
console.log(`=============================================================\n`);

if (failed > 0) {
  process.exit(1);
}
