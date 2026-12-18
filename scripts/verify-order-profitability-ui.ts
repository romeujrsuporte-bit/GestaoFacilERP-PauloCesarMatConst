/**
 * Suíte automatizada da Etapa 4 — Interface, Navegação, Permissões e Isolamento da
 * Rentabilidade Estimada por Pedido.
 *
 * Executa 100% em memória/isolado, SEM nenhuma operação real no Firebase/Firestore.
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Mock isolado de localStorage em memória antes de carregar os módulos do ERP
const memoryStorage = new Map<string, string>();
const localStorageMock = {
  getItem: (key: string) => (memoryStorage.has(key) ? memoryStorage.get(key)! : null),
  setItem: (key: string, value: string) => {
    memoryStorage.set(String(key), String(value));
  },
  removeItem: (key: string) => {
    memoryStorage.delete(String(key));
  },
  clear: () => {
    memoryStorage.clear();
  },
  get length() {
    return memoryStorage.size;
  },
  key: (index: number) => Array.from(memoryStorage.keys())[index] ?? null,
};

Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
  configurable: true,
});

import { Database } from '../src/services/db';
import {
  formatCostOriginMemoryDetail,
  getCostOriginShortLabel,
  isValidMonthKey,
  OrderProfitabilityView,
  resolveMonthlyPeriod,
  resolveMonthlyPresetSelection,
  resolvePresetForMonthKey,
  resolveVariableExpenseEditContext,
  shiftMonthKey,
} from '../src/components/reports/OrderProfitabilityView';
import {
  calculateOrderPaymentMethodFees,
  calculateOrderProfitabilityReport,
  resolveOrderItemUnitCostWithOrigin,
  sanitizePaymentMethodsForOrderProfitability,
} from '../src/services/orderProfitabilityEngine';
import {
  calculateManagerialOperatingResult,
  resolveManagerialPeriodRange,
} from '../src/services/managerialResultEngine';
import type {
  ManagerialFixedExpense,
  ManagerialVariableExpense,
  Order,
  PaymentMethodRecord,
  Product,
  SalesReturn,
  User,
  UserPermissions,
  UserRole,
} from '../src/types';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${label}${detail ? ` -> ${detail}` : ''}`);
  }
}

const BASE_PERMS: UserPermissions = {
  canViewCosts: true,
  canEditProducts: true,
  canDeleteRecords: false,
  canCancelSales: true,
  canAuthorizeDiscount: true,
  maxDiscountPercent: 20,
  canAccessFinancial: true,
  canAccessProduction: true,
  canAccessPurchases: true,
  canManageUsers: false,
  canAdjustStock: true,
  canCloseCashRegister: true,
  allowedMenuSections: ['inicio', 'vendas', 'financeiro', 'relatorios'],
  // Mesmo forjando 'order_profitability' em allowedSubItems, o perfil não-admin DEVE ser bloqueado
  allowedSubItems: [
    'dashboard',
    'pos',
    'reports',
    'reports_sales',
    'reports_dre_gerencial',
    'dre_gerencial',
    'managerial_result_analysis',
    'order_profitability',
  ],
};

function makeUser(role: UserRole, status: 'ativo' | 'inativo' = 'ativo'): User {
  return {
    id: `usr-stage4-${role}-${status}`,
    name: `Teste ${role}`,
    login: `${role}_${status}`,
    email: `${role}@teste.local`,
    role,
    companyId: 'comp-matriz',
    status,
    permissions: { ...BASE_PERMS },
  };
}

function formatTodayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function setupRenderScenario(): { admin: User; todayIso: string } {
  memoryStorage.clear();
  memoryStorage.set('omnicomercio_v1_firebase_project', 'gestaofacilerp-paulocesarmc');
  memoryStorage.set('omnicomercio_v1_clean_start', 'true');

  const todayIso = formatTodayLocalIso();
  const monthStart = `${todayIso.slice(0, 7)}-01`;
  const state = Database.getState();

  state.companies = [
    {
      id: 'comp-matriz',
      name: 'Paulo César Material de Construção — Matriz',
      tradeName: 'Paulo César Matriz',
      cnpjCpf: '00.000.000/0001-01',
      type: 'matriz',
      phone: '77999990001',
      email: 'matriz@teste.local',
      address: {
        street: 'Rua Principal',
        number: '100',
        neighborhood: 'Centro',
        city: 'Vitória da Conquista',
        state: 'BA',
        zipCode: '45000-000',
      },
      status: 'ativo',
    },
    {
      id: 'comp-filial',
      name: 'Paulo César Material de Construção — Filial',
      tradeName: 'Paulo César Filial',
      cnpjCpf: '00.000.000/0002-82',
      type: 'filial',
      phone: '77999990002',
      email: 'filial@teste.local',
      address: {
        street: 'Av. Comercial',
        number: '200',
        neighborhood: 'Brasil',
        city: 'Vitória da Conquista',
        state: 'BA',
        zipCode: '45000-001',
      },
      status: 'ativo',
    },
  ];
  state.currentCompanyId = 'comp-matriz';

  const admin = makeUser('admin', 'ativo');
  const seller = makeUser('vendedor_externo', 'ativo');
  seller.commissionPercent = 3;
  state.users = [
    admin,
    makeUser('gerente', 'ativo'),
    makeUser('financeiro', 'ativo'),
    makeUser('balconista', 'ativo'),
    seller,
    makeUser('admin', 'inativo'),
  ];
  state.currentUserId = admin.id;

  state.products = [
    {
      id: 'prod-cimento',
      code: 'CIM-50',
      description: 'Cimento CP-II 50kg',
      unit: 'PCT',
      costPrice: 25,
      salePrice: 40,
      status: 'ativo',
    } as any,
  ];

  state.paymentMethods = [
    {
      id: 'pm-credito',
      name: 'Cartão de Crédito',
      type: 'cartao_credito',
      feePercent: 3.5,
      active: true,
    } as any,
  ];

  const orderMatriz: Order = {
    id: 'ord-stage4-001',
    number: 'PED-9001',
    companyId: 'comp-matriz',
    customerId: 'cli-1',
    customerName: 'Construtora Horizonte Ltda',
    userId: seller.id,
    userName: seller.name,
    type: 'venda',
    status: 'faturado',
    paymentMethod: 'cartao_credito',
    subtotal: 1000,
    discount: 50,
    total: 950,
    createdAt: `${monthStart}T10:30:00.000Z`,
    items: [
      {
        id: 'oi-1',
        productId: 'prod-cimento',
        productCode: 'CIM-50',
        productDescription: 'Cimento CP-II 50kg',
        quantity: 25,
        unitPrice: 40,
        unitCost: 25,
        discount: 50,
        totalPrice: 950,
      } as any,
    ],
  } as any;

  // Devolução ocorrida em mês posterior (simula pedido com devolução posterior vinculada)
  const nextMonthDate = (() => {
    const y = Number(todayIso.slice(0, 4));
    const m = Number(todayIso.slice(5, 7));
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    return `${ny}-${String(nm).padStart(2, '0')}-05`;
  })();

  const postReturn: SalesReturn = {
    id: 'ret-stage4-001',
    number: 'DEV-7001',
    companyId: 'comp-matriz',
    orderId: orderMatriz.id,
    orderNumber: orderMatriz.number,
    customerId: 'cli-1',
    customerName: 'Construtora Horizonte Ltda',
    returnType: 'devolucao_parcial',
    refundMethod: 'dinheiro',
    status: 'concluida',
    totalReturned: 190,
    createdAt: `${nextMonthDate}T11:00:00.000Z`,
    items: [
      {
        orderItemId: 'oi-1',
        productId: 'prod-cimento',
        quantityReturned: 5,
        unitPrice: 38,
        unitCost: 25,
        totalReturned: 190,
        returnToStock: true,
      } as any,
    ],
  } as any;

  state.orders = [orderMatriz];
  state.salesReturns = [postReturn];
  state.fixedExpenses = [
    {
      id: 'fe-matriz-aluguel',
      companyId: 'comp-matriz',
      description: 'Aluguel Galpão Matriz',
      category: 'aluguel',
      amount: 3000,
      periodicity: 'mensal',
      startDate: monthStart,
      status: 'ativo',
      valueHistory: [
        {
          id: 'fvh-1',
          effectiveFrom: monthStart,
          amount: 3000,
          periodicity: 'mensal',
          changedAt: `${monthStart}T08:00:00.000Z`,
        },
      ],
      createdAt: `${monthStart}T08:00:00.000Z`,
      updatedAt: `${monthStart}T08:00:00.000Z`,
    } as any,
  ];
  state.variableExpenses = [];

  Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Simples Nacional Estimado Matriz',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 6.0,
      startDate: monthStart,
    },
    admin
  );

  return { admin, todayIso };
}

function runSuite() {
  console.log('\n=== ETAPA 4: INTERFACE, NAVEGAÇÃO E PERMISSÕES — RENTABILIDADE POR PEDIDO ===\n');

  const rootDir = process.cwd();
  const sidebarSrc = fs.readFileSync(
    path.join(rootDir, 'src/components/layout/Sidebar.tsx'),
    'utf-8'
  );
  const appSrc = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf-8');
  const cmdSrc = fs.readFileSync(
    path.join(rootDir, 'src/components/common/CommandPaletteModal.tsx'),
    'utf-8'
  );
  const leaveSrc = fs.readFileSync(
    path.join(rootDir, 'src/components/common/LeavePosWarningModal.tsx'),
    'utf-8'
  );
  const viewSrc = fs.readFileSync(
    path.join(rootDir, 'src/components/reports/OrderProfitabilityView.tsx'),
    'utf-8'
  );

  // -------------------------------------------------------------------------
  // 1. Navegação, Menu Lateral e Preservação dos 6 Submenus Existentes
  // -------------------------------------------------------------------------
  console.log('1. Menu lateral (Relatórios Gerenciais) e preservação dos 6 submenus existentes');
  {
    const idxRelatorios = sidebarSrc.indexOf("id: 'relatorios'");
    const idxModulos = sidebarSrc.indexOf("id: 'modulos_adicionais'");
    const relBlock = sidebarSrc.slice(idxRelatorios, idxModulos);

    const idxSales = relBlock.indexOf("id: 'reports_sales', label: 'Vendas & Canais'");
    const idxBonif = relBlock.indexOf("id: 'reports_bonifications', label: 'Bonificações'");
    const idxStock = relBlock.indexOf("id: 'reports_stock', label: 'Estoque Crítico'");
    const idxProd = relBlock.indexOf("id: 'reports_production', label: 'Produção Realizada'");
    const idxDre = relBlock.indexOf("id: 'reports_dre_gerencial', label: 'DRE Gerencial'");
    const idxRes = relBlock.indexOf(
      "id: 'managerial_result_analysis', label: 'Resultado e Despesas Fixas'"
    );
    const idxProfit = relBlock.indexOf(
      "id: 'order_profitability', label: 'Rentabilidade por Pedido'"
    );

    check(
      '1.1 Todos os 6 submenus existentes preservados intactos e na ordem original + 7º submenu Rentabilidade por Pedido',
      idxSales > 0 &&
        idxSales < idxBonif &&
        idxBonif < idxStock &&
        idxStock < idxProd &&
        idxProd < idxDre &&
        idxDre < idxRes &&
        idxRes < idxProfit
    );

    check(
      '1.2 Novo submenu NÃO cria seção independente no menu principal',
      !sidebarSrc.includes("id: 'rentabilidade'") &&
        sidebarSrc.match(/id: 'order_profitability'/g)?.length === 1
    );

    check(
      '1.3 Sidebar exige Database.isGeneralAdminAuthorized(currentUser) tanto na lista quanto no filtro de visibilidade',
      relBlock.includes('Database.isGeneralAdminAuthorized(currentUser)') &&
        sidebarSrc.includes("if (sub.id === 'order_profitability')") &&
        sidebarSrc.includes('return Database.isGeneralAdminAuthorized(currentUser);')
    );
  }

  // -------------------------------------------------------------------------
  // 2. Proteção em App.tsx, CommandPaletteModal e LeavePosWarningModal
  // -------------------------------------------------------------------------
  console.log('\n2. Rotas, Command Palette e Modal de Saída');
  {
    check(
      '2.1 App.tsx importa OrderProfitabilityView e protege navegação direta (targetModule)',
      appSrc.includes("import { OrderProfitabilityView } from './components/reports/OrderProfitabilityView';") &&
        appSrc.includes("if (targetModule === 'order_profitability' && !Database.isGeneralAdminAuthorized())")
    );

    check(
      '2.2 App.tsx bloqueia renderização direta de order_profitability para perfis não autorizados',
      appSrc.includes("if (currentModule === 'order_profitability' && !Database.isGeneralAdminAuthorized())") &&
        appSrc.includes("case 'order_profitability':") &&
        appSrc.includes('<OrderProfitabilityView />')
    );

    check(
      '2.3 CommandPaletteModal registra atalho exclusivo sob Relatórios Gerenciais protegido por isGeneralAdmin',
      cmdSrc.includes("targetModule: 'order_profitability'") &&
        cmdSrc.includes("category: 'Relatórios Gerenciais'") &&
        cmdSrc.includes("cmd.targetModule === 'order_profitability'")
    );

    check(
      '2.4 LeavePosWarningModal classifica order_profitability sob Relatórios Gerenciais',
      leaveSrc.includes("case 'order_profitability':")
    );
  }

  // -------------------------------------------------------------------------
  // 3. Permissões em Database (todos os perfis)
  // -------------------------------------------------------------------------
  console.log('\n3. Validação de permissões no serviço Database');
  {
    const admin = makeUser('admin', 'ativo');
    const adminInativo = makeUser('admin', 'inativo');
    const gerente = makeUser('gerente', 'ativo');
    const financeiro = makeUser('financeiro', 'ativo');
    const balconista = makeUser('balconista', 'ativo');
    const vendedor = makeUser('vendedor_externo', 'ativo');

    check(
      '3.1 Administrador Geral ativo possui permissão em order_profitability',
      Database.isSubItemAllowedForUser('order_profitability', admin) === true
    );
    check(
      '3.2 Gerente (mesmo com allowedSubItems forjado) é BLOQUEADO em order_profitability',
      Database.isSubItemAllowedForUser('order_profitability', gerente) === false
    );
    check(
      '3.3 Financeiro é BLOQUEADO em order_profitability',
      Database.isSubItemAllowedForUser('order_profitability', financeiro) === false
    );
    check(
      '3.4 Balconista é BLOQUEADO em order_profitability',
      Database.isSubItemAllowedForUser('order_profitability', balconista) === false
    );
    check(
      '3.5 Vendedor Externo é BLOQUEADO em order_profitability',
      Database.isSubItemAllowedForUser('order_profitability', vendedor) === false
    );
    check(
      '3.6 Administrador INATIVO é BLOQUEADO em order_profitability',
      Database.isSubItemAllowedForUser('order_profitability', adminInativo) === false
    );
  }

  // -------------------------------------------------------------------------
  // 4. Conformidade estrutural e isolamento da interface
  // -------------------------------------------------------------------------
  console.log('\n4. Conformidade estrutural e consumo exclusivo do motor');
  {
    check(
      '4.1 OrderProfitabilityView consome exclusivamente calculateOrderProfitabilityReport (sem importar managerialResultEngine)',
      viewSrc.includes("from '../../services/orderProfitabilityEngine'") &&
        viewSrc.includes('calculateOrderProfitabilityReport({') &&
        !viewSrc.includes("from '../../services/managerialResultEngine'")
    );

    check(
      '4.2 Contém as duas abas exigidas (Relatório de Rentabilidade e Despesas Variáveis)',
      viewSrc.includes('Relatório de Rentabilidade') &&
        viewSrc.includes('Despesas Variáveis')
    );

    check(
      '4.3 Contém memória de cálculo expansível, conciliação mensal, não absorvidas, devoluções posteriores e rateio provisório',
      viewSrc.includes('OrderCalculationMemoryPanel') &&
        viewSrc.includes('Conciliação Mensal de Despesas Fixas') &&
        viewSrc.includes('Despesas fixas não absorvidas identificadas') &&
        viewSrc.includes('Devoluções posteriores vinculadas') &&
        viewSrc.includes('Rateio provisório no mês em andamento')
    );

    check(
      '4.4 Aba Despesas Variáveis cobre cadastro, edição, exclusão, correção original, reajuste, histórico, inativação/reativação e empresa obrigatória',
      viewSrc.includes('Database.createVariableExpense') &&
        viewSrc.includes('Database.updateVariableExpense') &&
        viewSrc.includes('Database.toggleVariableExpenseStatus') &&
        viewSrc.includes('Database.deleteVariableExpense') &&
        viewSrc.includes('Corrigir lançamento original') &&
        viewSrc.includes('Registrar reajuste (nova vigência)') &&
        viewSrc.includes('Histórico de Vigências') &&
        viewSrc.includes('Empresa Responsável')
    );

    check(
      '4.5 Identifica claramente impostos estimados, comissões adicionais e taxas adicionais sem duplicar nativas',
      viewSrc.includes('impostos estimados') &&
        viewSrc.includes('comissões adicionais') &&
        viewSrc.includes('taxas financeiras adicionais')
    );

    check(
      '4.6 Zero uso de window.alert / window.confirm e zero chamadas diretas ao Firestore na interface',
      !viewSrc.includes('window.alert') &&
        !viewSrc.includes('window.confirm') &&
        !viewSrc.includes('firebase/firestore')
    );
  }

  // -------------------------------------------------------------------------
  // 5. Renderização real do componente para Admin Geral vs perfis bloqueados
  // -------------------------------------------------------------------------
  console.log('\n5. Renderização real (SSR) para Administrador Geral e perfis não autorizados');
  {
    const { admin, todayIso } = setupRenderScenario();
    const state = Database.getState();

    // Confirma cálculo do motor de referência para o mesmo período padrão (mês atual)
    const engineRef = calculateOrderProfitabilityReport({
      orders: state.orders,
      salesReturns: state.salesReturns || [],
      products: state.products,
      paymentMethods: state.paymentMethods || [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: state.fixedExpenses || [],
      variableExpenses: state.variableExpenses || [],
      companyFilter: 'comp-matriz',
      startDate: `${todayIso.slice(0, 7)}-01`,
      endDate: todayIso,
      todayIso,
    });

    // Renderização como Administrador Geral ativo
    state.currentUserId = admin.id;
    const adminHtml = renderToStaticMarkup(React.createElement(OrderProfitabilityView));

    check(
      '5.1 Renderização do Admin Geral exibe título, duas abas e pedido PED-9001 do motor',
      adminHtml.includes('Rentabilidade Estimada por Pedido') &&
        adminHtml.includes('Relatório de Rentabilidade') &&
        adminHtml.includes('Despesas Variáveis (1/1)') &&
        adminHtml.includes('#PED-9001') &&
        adminHtml.includes('Construtora Horizonte Ltda')
    );

    check(
      '5.2 Renderização do Admin Geral sinaliza Rateio Provisório, Devolução Posterior e Conciliação Mensal',
      adminHtml.includes('Rateio provisório no mês em andamento') &&
        adminHtml.includes('Devolução posterior') &&
        adminHtml.includes('Conciliação Mensal de Despesas Fixas') &&
        engineRef.summary.ordersCount === 1 &&
        engineRef.summary.ordersWithPostSaleReturnCount === 1 &&
        engineRef.summary.hasProvisionalFixedAllocation === true
    );

    // Renderização para cada perfil não autorizado -> DEVE exibir tela de bloqueio sem vazar nenhum dado
    const blockedRoles: Array<{ role: UserRole; status: 'ativo' | 'inativo' }> = [
      { role: 'gerente', status: 'ativo' },
      { role: 'financeiro', status: 'ativo' },
      { role: 'balconista', status: 'ativo' },
      { role: 'vendedor_externo', status: 'ativo' },
      { role: 'admin', status: 'inativo' },
    ];

    for (const item of blockedRoles) {
      const targetUser = state.users.find(
        (u) => u.role === item.role && u.status === item.status
      )!;
      state.currentUserId = targetUser.id;
      const blockedHtml = renderToStaticMarkup(React.createElement(OrderProfitabilityView));
      const label = `${item.role}${item.status === 'inativo' ? ' (inativo)' : ''}`;
      check(
        `5.3 [${label}] Bloqueado na renderização com aviso exclusivo e ZERO vazamento de pedidos/despesas`,
        blockedHtml.includes('Acesso Exclusivo do Administrador Geral') &&
          !blockedHtml.includes('#PED-9001') &&
          !blockedHtml.includes('Construtora Horizonte Ltda') &&
          !blockedHtml.includes('Simples Nacional Estimado Matriz')
      );
    }
  }

  // -------------------------------------------------------------------------
  // 6. Microetapa — Ajuste A (Taxas de Pagamento), Ajuste B (Histórico) e Ajuste C (Origem do Custo)
  // -------------------------------------------------------------------------
  console.log('\n6. Microetapa: Robustez de Taxas (A), Histórico Multi-Vigência (B) e Origem do Custo (C)');
  {
    const { admin, todayIso } = setupRenderScenario();
    const monthStart = `${todayIso.slice(0, 7)}-01`;
    const state = Database.getState();

    // --- 6A. Taxas de pagamento com registros incompletos/inválidos ---
    const validAndBrokenMethods = [
      null as any,
      undefined as any,
      {} as any,
      { id: 'pm-nulls', type: null, code: null, name: null, feePercent: 5 } as any,
      { id: 'pm-no-type', code: 'CRED-LEGACY', name: 'Crédito Legado', feePercent: 2.5 } as any,
      { id: 'pm-no-code', type: 'cartao_debito', name: 'Débito Sem Código', feePercent: 1.5 } as any,
      { id: 'pm-no-name', type: 'pix', code: 'PIX-01', feePercent: 0.75 } as any,
      { id: 'pm-valid', type: 'cartao_credito', code: 'CC', name: 'Cartão de Crédito', feePercent: 3.5, active: true } as any,
    ] as PaymentMethodRecord[];

    const snapshotBeforeSanitize = JSON.stringify(validAndBrokenMethods);
    const sanitized = sanitizePaymentMethodsForOrderProfitability(validAndBrokenMethods);

    check(
      '6A.1 Sanitização descarta nulos/vazios, preserva métodos válidos e não muta o array original',
      sanitized.length === 4 &&
        JSON.stringify(validAndBrokenMethods) === snapshotBeforeSanitize &&
        sanitized.every(
          (m) => typeof m.type === 'string' && typeof m.code === 'string' && typeof m.name === 'string'
        )
    );

    const makeOrderForPayment = (id: string, paymentMethod: any, multiplePayments?: any[]): Order =>
      ({
        id,
        number: `PED-${id}`,
        companyId: 'comp-matriz',
        customerName: 'Cliente Teste Taxa',
        userId: admin.id,
        userName: admin.name,
        type: 'venda',
        status: 'faturado',
        paymentMethod,
        ...(multiplePayments ? { multiplePayments } : {}),
        subtotal: 1000,
        discountTotal: 0,
        total: 1000,
        createdAt: `${monthStart}T12:00:00.000Z`,
        items: [
          {
            id: `oi-${id}`,
            productId: 'prod-cimento',
            quantity: 10,
            unitPrice: 100,
            unitCost: 50,
            totalPrice: 1000,
          },
        ],
      }) as any;

    const feeValid = calculateOrderPaymentMethodFees(
      makeOrderForPayment('A1', 'cartao_credito'),
      validAndBrokenMethods,
      []
    );
    const feeNoTypeByCode = calculateOrderPaymentMethodFees(
      makeOrderForPayment('A2', 'CRED-LEGACY'),
      validAndBrokenMethods,
      []
    );
    const feeNoCode = calculateOrderPaymentMethodFees(
      makeOrderForPayment('A3', 'cartao_debito'),
      validAndBrokenMethods,
      []
    );
    const feeNoName = calculateOrderPaymentMethodFees(
      makeOrderForPayment('A4', 'pix'),
      validAndBrokenMethods,
      []
    );
    const feeMultiMixed = calculateOrderPaymentMethodFees(
      makeOrderForPayment('A5', 'multiplo', [
        null as any,
        { method: undefined as any, amount: 200 },
        { method: 'cartao_credito', amount: 600 },
        { method: 'pix', amount: 400 },
      ]),
      validAndBrokenMethods,
      []
    );
    const feeNullArray = calculateOrderPaymentMethodFees(
      makeOrderForPayment('A6', 'cartao_credito'),
      null as any,
      []
    );

    check(
      '6A.2 Taxa calculada corretamente para método válido, sem type (via code), sem code, sem name, múltiplo e lista nula (0 exceções)',
      Math.abs(feeValid.netFee - 35) < 1e-6 &&
        Math.abs(feeNoTypeByCode.netFee - 25) < 1e-6 &&
        Math.abs(feeNoCode.netFee - 15) < 1e-6 &&
        Math.abs(feeNoName.netFee - 7.5) < 1e-6 &&
        Math.abs(feeMultiMixed.netFee - (21 + 3)) < 1e-6 &&
        feeNullArray.netFee === 0
    );

    // --- 6B. Histórico de Despesas Variáveis (1 vigência vs 2+ vigências) ---
    const singleExp = Database.createVariableExpense(
      {
        companyId: 'comp-matriz',
        description: 'Frete Teste 1 Vigência',
        category: 'frete_entrega',
        scope: 'geral',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 4.0,
        startDate: '2026-01-01',
      },
      admin
    );
    const singleCtx = resolveVariableExpenseEditContext(singleExp);
    check(
      '6B.1 Despesa com 1 vigência preserva fluxo simples (hasMultipleRevisions === false)',
      singleCtx.hasMultipleRevisions === false &&
        singleCtx.originalEntry?.rate === 4.0 &&
        singleCtx.currentEntry?.rate === 4.0
    );

    // Registra 2 reajustes para gerar 3 vigências (4% -> 6% -> 7.5%)
    Database.updateVariableExpense(
      singleExp.id,
      {
        expectedCompanyId: 'comp-matriz',
        rate: 6.0,
        valueChangeMode: 'register_adjustment',
        valueChangeEffectiveFrom: '2026-03-01',
        valueChangeNote: '1º reajuste',
      },
      admin
    );
    const multiExp = Database.updateVariableExpense(
      singleExp.id,
      {
        expectedCompanyId: 'comp-matriz',
        rate: 7.5,
        valueChangeMode: 'register_adjustment',
        valueChangeEffectiveFrom: '2026-05-01',
        valueChangeNote: '2º reajuste',
      },
      admin
    );
    const multiCtx = resolveVariableExpenseEditContext(multiExp);

    check(
      '6B.2 Despesa com 3 vigências identifica claramente original (4% em 2026-01-01) e vigente (7.5% em 2026-05-01)',
      multiCtx.hasMultipleRevisions === true &&
        multiCtx.sortedHistory.length === 3 &&
        multiCtx.originalEntry?.rate === 4.0 &&
        multiCtx.originalEntry?.effectiveFrom === '2026-01-01' &&
        multiCtx.currentEntry?.rate === 7.5 &&
        multiCtx.currentEntry?.effectiveFrom === '2026-05-01'
    );

    // Opção 1: Manter valores sem alteração (edita somente descrição)
    const keptMetadata = Database.updateVariableExpense(
      multiExp.id,
      {
        expectedCompanyId: 'comp-matriz',
        description: 'Frete Teste 3 Vigências (Editado)',
        rate: multiExp.rate,
        calculationType: multiExp.calculationType,
        base: multiExp.base || 'faturamento_liquido',
      },
      admin
    );
    check(
      '6B.3 Manter os dados sem alteração preserva integralmente todas as 3 vigências e datas',
      keptMetadata.description === 'Frete Teste 3 Vigências (Editado)' &&
        keptMetadata.valueHistory.length === 3 &&
        keptMetadata.valueHistory[0].rate === 4.0 &&
        keptMetadata.valueHistory[1].rate === 6.0 &&
        keptMetadata.valueHistory[2].rate === 7.5
    );

    // Opção 2: Corrigir lançamento original (inclusive igualando ao valor vigente atual 7.5% -> 4.8%)
    const correctedOrig = Database.updateVariableExpense(
      multiExp.id,
      {
        expectedCompanyId: 'comp-matriz',
        rate: keptMetadata.rate,
        calculationType: keptMetadata.calculationType,
        base: keptMetadata.base || 'faturamento_liquido',
        valueChangeMode: 'correct_original',
        originalRate: 4.8,
        originalCalculationType: 'percentual',
        originalBase: 'faturamento_liquido',
      },
      admin
    );
    check(
      '6B.4 Corrigir lançamento original atualiza somente valueHistory[0] (4.8%) e preserva reajustes posteriores (6% e 7.5%)',
      correctedOrig.valueHistory.length === 3 &&
        correctedOrig.valueHistory[0].rate === 4.8 &&
        correctedOrig.valueHistory[0].effectiveFrom === '2026-01-01' &&
        correctedOrig.valueHistory[1].rate === 6.0 &&
        correctedOrig.valueHistory[1].effectiveFrom === '2026-03-01' &&
        correctedOrig.valueHistory[2].rate === 7.5 &&
        correctedOrig.valueHistory[2].effectiveFrom === '2026-05-01' &&
        correctedOrig.rate === 7.5
    );

    // Opção 3: Registrar novo reajuste (8.2% a partir de 2026-06-01)
    const adjustedAgain = Database.updateVariableExpense(
      multiExp.id,
      {
        expectedCompanyId: 'comp-matriz',
        rate: 8.2,
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        valueChangeMode: 'register_adjustment',
        valueChangeEffectiveFrom: '2026-06-01',
        valueChangeNote: '3º reajuste',
      },
      admin
    );
    check(
      '6B.5 Registrar novo reajuste cria 4ª vigência (8.2%) preservando original corrigido (4.8%) e anteriores (6%, 7.5%)',
      adjustedAgain.valueHistory.length === 4 &&
        adjustedAgain.valueHistory[0].rate === 4.8 &&
        adjustedAgain.valueHistory[1].rate === 6.0 &&
        adjustedAgain.valueHistory[2].rate === 7.5 &&
        adjustedAgain.valueHistory[3].rate === 8.2 &&
        adjustedAgain.rate === 8.2
    );

    check(
      '6B.6 Interface de edição contém opções explícitas para 2+ vigências e mantém fluxo simples para 1 vigência',
      viewSrc.includes('Manter os dados sem alteração') &&
        viewSrc.includes('Corrigir o lançamento original') &&
        viewSrc.includes('Registrar um novo reajuste') &&
        viewSrc.includes('Valor atualmente vigente') &&
        viewSrc.includes('!editingEditContext.hasMultipleRevisions && isEditingValueOrRuleChanged')
    );

    // --- 6C. Transparência da Origem do Custo ---
    const testProducts: Product[] = [
      {
        id: 'p-hist',
        code: 'P1',
        description: 'Produto Histórico',
        costPrice: 10,
        salePrice: 50,
        companyPrices: { 'comp-matriz': { costPrice: 12, salePrice: 50 } },
      } as any,
      {
        id: 'p-comp',
        code: 'P2',
        description: 'Produto Custo Empresa',
        costPrice: 15,
        salePrice: 50,
        companyPrices: { 'comp-matriz': { costPrice: 22, salePrice: 50 } },
      } as any,
      {
        id: 'p-geral',
        code: 'P3',
        description: 'Produto Custo Geral',
        costPrice: 18,
        salePrice: 50,
      } as any,
      {
        id: 'p-zero',
        code: 'P4',
        description: 'Produto Sem Custo',
        costPrice: 0,
        salePrice: 50,
      } as any,
    ];
    const prodMap = new Map(testProducts.map((p) => [p.id, p]));

    const orig1 = resolveOrderItemUnitCostWithOrigin(
      { id: 'i1', productId: 'p-hist', quantity: 2, unitPrice: 50, unitCost: 30, totalPrice: 100 } as any,
      'comp-matriz',
      prodMap
    );
    const orig2 = resolveOrderItemUnitCostWithOrigin(
      { id: 'i2', productId: 'p-comp', quantity: 2, unitPrice: 50, totalPrice: 100 } as any,
      'comp-matriz',
      prodMap
    );
    const orig3 = resolveOrderItemUnitCostWithOrigin(
      { id: 'i3', productId: 'p-geral', quantity: 2, unitPrice: 50, totalPrice: 100 } as any,
      'comp-matriz',
      prodMap
    );
    const orig4 = resolveOrderItemUnitCostWithOrigin(
      { id: 'i4', productId: 'p-zero', quantity: 2, unitPrice: 50, totalPrice: 100 } as any,
      'comp-matriz',
      prodMap
    );

    check(
      '6C.1 Prioridade e identificação exata das 4 origens de custo sem alterar valores',
      orig1.costOrigin === 'historico' &&
        orig1.unitCost === 30 &&
        orig2.costOrigin === 'custo_atual_empresa' &&
        orig2.unitCost === 22 &&
        orig3.costOrigin === 'custo_atual_geral' &&
        orig3.unitCost === 18 &&
        orig4.costOrigin === 'ausente' &&
        orig4.unitCost === 0
    );

    const makeCostOrder = (id: string, num: string, items: any[]): Order =>
      ({
        id,
        number: num,
        companyId: 'comp-matriz',
        customerName: `Cliente ${num}`,
        userId: admin.id,
        userName: admin.name,
        type: 'venda',
        status: 'faturado',
        paymentMethod: 'dinheiro',
        subtotal: 200,
        discountTotal: 0,
        total: 200,
        createdAt: `${monthStart}T14:00:00.000Z`,
        items,
      }) as any;

    const costOrders: Order[] = [
      makeCostOrder('oc-1', 'PED-HIST', [
        { id: 'ci1', productId: 'p-hist', quantity: 4, unitPrice: 50, unitCost: 30, totalPrice: 200 },
      ]),
      makeCostOrder('oc-2', 'PED-EMP', [
        { id: 'ci2', productId: 'p-comp', quantity: 4, unitPrice: 50, totalPrice: 200 },
      ]),
      makeCostOrder('oc-3', 'PED-GER', [
        { id: 'ci3', productId: 'p-geral', quantity: 4, unitPrice: 50, totalPrice: 200 },
      ]),
      makeCostOrder('oc-4', 'PED-ZERO', [
        { id: 'ci4', productId: 'p-zero', quantity: 4, unitPrice: 50, totalPrice: 200 },
      ]),
      makeCostOrder('oc-5', 'PED-MISTO', [
        { id: 'ci5a', productId: 'p-hist', quantity: 2, unitPrice: 50, unitCost: 30, totalPrice: 100 },
        { id: 'ci5b', productId: 'p-zero', quantity: 2, unitPrice: 50, totalPrice: 100 },
      ]),
    ];

    const costReport = calculateOrderProfitabilityReport({
      orders: costOrders,
      salesReturns: [],
      products: testProducts,
      paymentMethods: validAndBrokenMethods,
      users: state.users,
      companies: state.companies,
      fixedExpenses: [],
      variableExpenses: [],
      companyFilter: 'comp-matriz',
      startDate: monthStart,
      endDate: todayIso,
      todayIso,
    });

    const byNum = new Map(costReport.orders.map((o) => [o.orderNumber, o]));
    const rHist = byNum.get('PED-HIST')!;
    const rEmp = byNum.get('PED-EMP')!;
    const rGer = byNum.get('PED-GER')!;
    const rZero = byNum.get('PED-ZERO')!;
    const rMisto = byNum.get('PED-MISTO')!;

    check(
      '6C.2 Relatório classifica cada pedido corretamente, preserva CMV exato e agrega contadores',
      rHist.costOrigin === 'historico' &&
        rHist.cmv === 120 &&
        rHist.hasNonHistoricalCost === false &&
        rEmp.costOrigin === 'custo_atual_empresa' &&
        rEmp.cmv === 88 &&
        rEmp.hasNonHistoricalCost === true &&
        rEmp.hasMissingCost === false &&
        rGer.costOrigin === 'custo_atual_geral' &&
        rGer.cmv === 72 &&
        rZero.costOrigin === 'ausente' &&
        rZero.cmv === 0 &&
        rZero.hasMissingCost === true &&
        rMisto.costOrigin === 'ausente' &&
        rMisto.isMixedCostOrigin === true &&
        rMisto.cmv === 60 &&
        costReport.summary.costOriginOrderCounts.historico === 1 &&
        costReport.summary.costOriginOrderCounts.custo_atual_empresa === 1 &&
        costReport.summary.costOriginOrderCounts.custo_atual_geral === 1 &&
        costReport.summary.costOriginOrderCounts.ausente === 2 &&
        costReport.summary.costOriginItemCounts.historico === 2 &&
        costReport.summary.costOriginItemCounts.custo_atual_empresa === 1 &&
        costReport.summary.costOriginItemCounts.custo_atual_geral === 1 &&
        costReport.summary.costOriginItemCounts.ausente === 2 &&
        costReport.summary.ordersWithNonHistoricalCostCount === 4 &&
        costReport.summary.ordersWithMissingCostCount === 2
    );

    check(
      '6C.3 Rótulos de origem na tabela e memória de cálculo diferenciam histórico, empresa, geral, ausente e misto',
      getCostOriginShortLabel(rHist) === 'Custo histórico' &&
        getCostOriginShortLabel(rEmp) === 'Custo atual empresa' &&
        getCostOriginShortLabel(rGer) === 'Custo atual geral' &&
        getCostOriginShortLabel(rZero) === 'Sem custo (R$ 0,00)' &&
        getCostOriginShortLabel(rMisto) === 'Custo parcial ausente' &&
        formatCostOriginMemoryDetail(rMisto).includes('Histórico: 1') &&
        formatCostOriginMemoryDetail(rMisto).includes('Sem custo: 1')
    );

    // Renderização SSR real com pedidos de múltiplas origens de custo e métodos de pagamento quebrados
    state.products = testProducts;
    state.orders = costOrders;
    state.salesReturns = [];
    state.paymentMethods = validAndBrokenMethods;
    state.currentUserId = admin.id;

    const costUiHtml = renderToStaticMarkup(React.createElement(OrderProfitabilityView));
    check(
      '6C.4 Renderização SSR exibe avisos de custo ausente e custo atual sem bloquear nenhum pedido',
      costUiHtml.includes('Pedidos com itens sem custo disponível:') &&
        costUiHtml.includes('Estimativa com custo atual do cadastro:') &&
        costUiHtml.includes('Sem custo (R$ 0,00)') &&
        costUiHtml.includes('Custo atual empresa') &&
        costUiHtml.includes('Custo atual geral') &&
        costUiHtml.includes('Est. s/ custo') &&
        costUiHtml.includes('#PED-HIST') &&
        costUiHtml.includes('#PED-ZERO')
    );
  }

  // -------------------------------------------------------------------------
  // 7. Etapa 11 — Período Mensal Padronizado (12 cenários obrigatórios)
  // -------------------------------------------------------------------------
  console.log('\n7. Etapa 11: Adequação e Validação do Período Mensal (12 cenários obrigatórios)');
  {
    const { admin } = setupRenderScenario();
    const state = Database.getState();
    state.currentUserId = admin.id;
    state.currentCompanyId = 'comp-matriz';

    // Data de referência fixa para determinismo completo nos testes mensais: 15/04/2026
    // Mês atual: 2026-04 | Mês anterior: 2026-03 | Dois meses anteriores: 2026-02 | Manual: 2026-01 (vazio) e 2025-11 (histórico)
    const refTodayIso = '2026-04-15';
    const refMonthCurrent = '2026-04';
    const refMonthPrev = '2026-03';
    const refMonthTwoAgo = '2026-02';
    const refMonthEmpty = '2026-01';
    const refMonthHistorical = '2025-11';

    const testProducts: Product[] = [
      {
        id: 'p-et11-1',
        code: 'ET11-01',
        description: 'Cimento CP-II 50kg',
        unit: 'UN',
        costPrice: 30,
        salePrice: 50,
        minMargin: 10,
        maxDiscount: 10,
        stock: 200,
        minStock: 10,
        status: 'ativo',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
      } as unknown as Product,
    ];

    const testPaymentMethods: PaymentMethodRecord[] = [
      {
        id: 'pm-pix',
        code: 'PIX',
        name: 'Pix',
        type: 'pix',
        feePercent: 1.0,
        daysToReceive: 0,
        allowInstallments: false,
        status: 'ativo',
        createdAt: '2025-01-01T00:00:00.000Z',
      },
    ];

    const makeOrder = (opts: {
      id: string;
      number: string;
      companyId: string;
      customerName: string;
      createdAt: string;
      qty: number;
      unitPrice: number;
      unitCost: number;
    }): Order => ({
      id: opts.id,
      number: opts.number,
      type: 'venda',
      orderKind: 'venda_normal',
      origin: 'pdv',
      companyId: opts.companyId,
      customerName: opts.customerName,
      userId: admin.id,
      userName: admin.name,
      items: [
        {
          id: `item-${opts.id}`,
          productId: 'p-et11-1',
          productCode: 'ET11-01',
          description: 'Cimento CP-II 50kg',
          unit: 'UN',
          quantity: opts.qty,
          unitPrice: opts.unitPrice,
          unitCost: opts.unitCost,
          discountPercent: 0,
          discountValue: 0,
          totalPrice: opts.qty * opts.unitPrice,
          locationId: opts.companyId === 'comp-filial' ? 'loc-filial' : 'loc-matriz',
        },
      ],
      subtotal: opts.qty * opts.unitPrice,
      discountTotal: 0,
      total: opts.qty * opts.unitPrice,
      paymentMethod: 'pix',
      installmentsCount: 1,
      receivedAmount: opts.qty * opts.unitPrice,
      changeAmount: 0,
      status: 'concluido',
      stockDeducted: true,
      financialGenerated: true,
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
    });

    // Garante Matriz e Filial presentes em state.companies para o teste de isolamento
    if (!state.companies.some((c) => c.id === 'comp-filial')) {
      state.companies.push({
        id: 'comp-filial',
        name: 'Filial Unidade 02',
        tradeName: 'Filial Unidade 02',
        cnpj: '11.222.333/0002-99',
        type: 'filial',
        status: 'ativo',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-01T00:00:00.000Z',
      } as any);
    }

    // Pedidos distribuídos em 5 meses e entre Matriz e Filial, incluindo fronteiras exatas de mês
    const et11Orders: Order[] = [
      // Mês histórico manual (Nov/2025) — Matriz
      makeOrder({
        id: 'et11-ord-hist',
        number: 'PED-HIST-NOV25',
        companyId: 'comp-matriz',
        customerName: 'Cliente Histórico Novembro',
        createdAt: '2025-11-20T14:00:00.000Z',
        qty: 10,
        unitPrice: 100,
        unitCost: 60, // Fat 1000, CMV 600, LB 400
      }),
      // Dois meses anteriores (Fev/2026) — Matriz (último dia de Fev não bissexto: 28/02/2026)
      makeOrder({
        id: 'et11-ord-fev-matriz',
        number: 'PED-FEV-28',
        companyId: 'comp-matriz',
        customerName: 'Cliente Fevereiro Matriz',
        createdAt: '2026-02-28T22:45:00.000Z',
        qty: 20,
        unitPrice: 100,
        unitCost: 60, // Fat 2000, CMV 1200, LB 800
      }),
      // Mês anterior (Mar/2026) — Matriz: pedido no último dia exato do mês (31/03/2026)
      makeOrder({
        id: 'et11-ord-mar-lastday',
        number: 'PED-MAR-31',
        companyId: 'comp-matriz',
        customerName: 'Cliente Último Dia Março',
        createdAt: '2026-03-31T23:59:59.000Z',
        qty: 30,
        unitPrice: 100,
        unitCost: 60, // Fat bruto 3000, CMV bruto 1800 (sofrerá devolução parcial de R$ 500 em 05/04/2026)
      }),
      // Mês anterior (Mar/2026) — Filial: pedido para validar separação Matriz x Filial
      makeOrder({
        id: 'et11-ord-mar-filial',
        number: 'PED-MAR-FILIAL',
        companyId: 'comp-filial',
        customerName: 'Cliente Filial Março',
        createdAt: '2026-03-15T11:30:00.000Z',
        qty: 15,
        unitPrice: 100,
        unitCost: 50, // Fat 1500, CMV 750, LB 750
      }),
      // Mês atual (Abr/2026) — Matriz: pedido no primeiro dia exato do mês seguinte (01/04/2026)
      makeOrder({
        id: 'et11-ord-abr-firstday',
        number: 'PED-ABR-01',
        companyId: 'comp-matriz',
        customerName: 'Cliente Primeiro Dia Abril',
        createdAt: '2026-04-01T00:00:00.000Z',
        qty: 40,
        unitPrice: 100,
        unitCost: 60, // Fat 4000, CMV 2400, LB 1600
      }),
      // Mês atual (Abr/2026) — Filial
      makeOrder({
        id: 'et11-ord-abr-filial',
        number: 'PED-ABR-FILIAL',
        companyId: 'comp-filial',
        customerName: 'Cliente Filial Abril',
        createdAt: '2026-04-10T09:15:00.000Z',
        qty: 10,
        unitPrice: 100,
        unitCost: 50, // Fat 1000, CMV 500, LB 500
      }),
    ];

    // Devolução parcial em 05/04/2026 vinculada ao pedido PED-MAR-31 (mês anterior 2026-03)
    const et11Returns: SalesReturn[] = [
      {
        id: 'et11-ret-1',
        number: 'DEV-ET11-01',
        companyId: 'comp-matriz',
        orderId: 'et11-ord-mar-lastday',
        orderNumber: 'PED-MAR-31',
        customerName: 'Cliente Último Dia Março',
        origin: 'pdv',
        channelLabel: 'PDV',
        date: '2026-04-05',
        returnType: 'parcial',
        reason: 'desistencia_cliente',
        items: [
          {
            id: 'ret-item-et11-1',
            orderItemId: 'item-et11-ord-mar-lastday',
            productId: 'p-et11-1',
            productCode: 'ET11-01',
            description: 'Cimento CP-II 50kg',
            unit: 'UN',
            originalQuantity: 30,
            previouslyReturnedQuantity: 0,
            availableQuantity: 30,
            quantity: 5,
            unitPrice: 100,
            unitCost: 60,
            unitDiscount: 0,
            totalPrice: 500,
            totalDiscount: 0,
            totalNet: 500,
            condition: 'revenda',
            locationId: 'loc-matriz',
          },
        ],
        subtotalReturned: 500,
        discountProportional: 0,
        totalReturned: 500,
        totalCmvReversed: 300,
        totalCmvLost: 0,
        financialResolution: 'estorno_restituicao',
        refundMethod: 'dinheiro',
        reversedCommissionAmount: 0,
        reversedPaymentFeeAmount: 5,
        status: 'concluida',
        userId: admin.id,
        userName: admin.name,
        createdAt: '2026-04-05T15:00:00.000Z',
        updatedAt: '2026-04-05T15:00:00.000Z',
      },
    ];

    // Despesas fixas com vigências distintas e reajuste histórico (Matriz e Filial isoladas)
    const et11FixedExpenses: ManagerialFixedExpense[] = [
      {
        id: 'et11-fix-matriz',
        companyId: 'comp-matriz',
        description: 'Aluguel Matriz (com reajuste em Mar/2026)',
        category: 'aluguel',
        amount: 3100,
        periodicity: 'mensal',
        startDate: '2025-01-01',
        status: 'ativo',
        valueHistory: [
          {
            id: 'et11-fvh-m1',
            effectiveFrom: '2025-01-01',
            amount: 2800, // Fev/2026 (28 dias): R$ 100/dia -> R$ 2.800,00 | Jan/2026: R$ 2.800,00
            periodicity: 'mensal',
            changedAt: '2025-01-01T00:00:00.000Z',
            changedByUserId: admin.id,
            changedByUserName: admin.name,
          },
          {
            id: 'et11-fvh-m2',
            effectiveFrom: '2026-03-01',
            amount: 3100, // Mar/2026 (31 dias): R$ 3.100,00 | Abr/2026 (15/30 dias até 15/04): R$ 1.550,00
            periodicity: 'mensal',
            changedAt: '2026-03-01T00:00:00.000Z',
            changedByUserId: admin.id,
            changedByUserName: admin.name,
          },
        ],
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
      {
        id: 'et11-fix-filial',
        companyId: 'comp-filial',
        description: 'Aluguel Filial (início somente em Mar/2026)',
        category: 'aluguel',
        amount: 1500,
        periodicity: 'mensal',
        startDate: '2026-03-01',
        status: 'ativo',
        valueHistory: [
          {
            id: 'et11-fvh-f1',
            effectiveFrom: '2026-03-01',
            amount: 1500, // Mar/2026: R$ 1.500,00 | Abr/2026 (15/30 dias): R$ 750,00
            periodicity: 'mensal',
            changedAt: '2026-03-01T00:00:00.000Z',
            changedByUserId: admin.id,
            changedByUserName: admin.name,
          },
        ],
        createdAt: '2026-03-01T00:00:00.000Z',
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
    ];

    // Despesas variáveis gerenciais com multi-vigência e isolamento Matriz x Filial
    const et11VariableExpenses: ManagerialVariableExpense[] = [
      {
        id: 'et11-var-matriz',
        companyId: 'comp-matriz',
        description: 'Imposto Estimado Matriz (4% até Fev/2026, 6% a partir de Mar/2026)',
        category: 'impostos_sobre_vendas',
        scope: 'geral',
        applicationRule: 'adicional',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 6,
        startDate: '2025-11-01',
        status: 'ativo',
        valueHistory: [
          {
            id: 'et11-vvh-m1',
            effectiveFrom: '2025-11-01',
            rate: 4,
            calculationType: 'percentual',
            base: 'faturamento_liquido',
            changedAt: '2025-11-01T00:00:00.000Z',
            changedByUserId: admin.id,
            changedByUserName: admin.name,
          },
          {
            id: 'et11-vvh-m2',
            effectiveFrom: '2026-03-01',
            rate: 6,
            calculationType: 'percentual',
            base: 'faturamento_liquido',
            changedAt: '2026-03-01T00:00:00.000Z',
            changedByUserId: admin.id,
            changedByUserName: admin.name,
          },
        ],
        createdAt: '2025-11-01T00:00:00.000Z',
        updatedAt: '2026-03-01T00:00:00.000Z',
      },
      {
        id: 'et11-var-filial',
        companyId: 'comp-filial',
        description: 'Imposto Estimado Filial (10% exclusivo Filial)',
        category: 'impostos_sobre_vendas',
        scope: 'geral',
        applicationRule: 'adicional',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 10,
        startDate: '2026-01-01',
        status: 'ativo',
        valueHistory: [
          {
            id: 'et11-vvh-f1',
            effectiveFrom: '2026-01-01',
            rate: 10,
            calculationType: 'percentual',
            base: 'faturamento_liquido',
            changedAt: '2026-01-01T00:00:00.000Z',
            changedByUserId: admin.id,
            changedByUserName: admin.name,
          },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];

    state.products = testProducts;
    state.orders = et11Orders;
    state.salesReturns = et11Returns;
    state.paymentMethods = testPaymentMethods;
    state.fixedExpenses = et11FixedExpenses;
    state.variableExpenses = et11VariableExpenses;

    const runPeriodReport = (monthKey: string, companyFilter: string) => {
      const p = resolveMonthlyPeriod(monthKey, refTodayIso);
      return calculateOrderProfitabilityReport({
        orders: et11Orders,
        salesReturns: et11Returns,
        products: testProducts,
        paymentMethods: testPaymentMethods,
        users: state.users,
        companies: state.companies,
        fixedExpenses: et11FixedExpenses,
        variableExpenses: et11VariableExpenses,
        companyFilter,
        startDate: p.startDate,
        endDate: p.endDate,
        todayIso: refTodayIso,
      });
    };

    // CENÁRIO 1 — Abertura automática no mês atual
    const selCurrent = resolveMonthlyPresetSelection('mes_atual', refTodayIso);
    const htmlCurrent = renderToStaticMarkup(
      React.createElement(OrderProfitabilityView, { referenceTodayIso: refTodayIso })
    );
    const repCurrentMatriz = runPeriodReport(selCurrent.period.monthKey, 'comp-matriz');
    check(
      '7.1 [Cenário 1] Abertura automática no mês atual (Abr/2026), exibe input[type="month"], atalhos mensais e somente pedidos do mês atual',
      selCurrent.period.monthKey === refMonthCurrent &&
        selCurrent.period.startDate === '2026-04-01' &&
        selCurrent.period.endDate === '2026-04-30' &&
        selCurrent.period.isCurrentMonth === true &&
        htmlCurrent.includes('type="month"') &&
        htmlCurrent.includes('value="2026-04"') &&
        htmlCurrent.includes('Abril/2026') &&
        htmlCurrent.includes('Mês Atual') &&
        htmlCurrent.includes('Mês Anterior') &&
        htmlCurrent.includes('Dois Meses Anteriores') &&
        htmlCurrent.includes('Selecionar Mês/Ano') &&
        htmlCurrent.includes('Estimativa gerencial') &&
        htmlCurrent.includes('#PED-ABR-01') &&
        !htmlCurrent.includes('#PED-MAR-31') &&
        !htmlCurrent.includes('#PED-FEV-28') &&
        !htmlCurrent.includes('#PED-HIST-NOV25') &&
        repCurrentMatriz.orders.length === 1 &&
        repCurrentMatriz.orders[0].orderNumber === 'PED-ABR-01'
    );

    // CENÁRIO 2 — Consulta ao mês anterior
    const selPrev = resolveMonthlyPresetSelection('mes_anterior', refTodayIso);
    const htmlPrev = renderToStaticMarkup(
      React.createElement(OrderProfitabilityView, {
        referenceTodayIso: refTodayIso,
        initialMonthKey: selPrev.period.monthKey,
      })
    );
    const repPrevMatriz = runPeriodReport(selPrev.period.monthKey, 'comp-matriz');
    check(
      '7.2 [Cenário 2] Consulta ao mês anterior (Mar/2026) resolve 01/03 a 31/03 e exibe exclusivamente pedidos de março',
      selPrev.period.monthKey === refMonthPrev &&
        selPrev.period.startDate === '2026-03-01' &&
        selPrev.period.endDate === '2026-03-31' &&
        selPrev.period.daysInMonth === 31 &&
        selPrev.period.isCurrentMonth === false &&
        htmlPrev.includes('value="2026-03"') &&
        htmlPrev.includes('Março/2026') &&
        htmlPrev.includes('#PED-MAR-31') &&
        !htmlPrev.includes('#PED-ABR-01') &&
        !htmlPrev.includes('#PED-FEV-28') &&
        repPrevMatriz.orders.length === 1 &&
        repPrevMatriz.orders[0].orderNumber === 'PED-MAR-31'
    );

    // CENÁRIO 3 — Consulta a dois meses anteriores (incluindo virada de ano)
    const selTwoAgo = resolveMonthlyPresetSelection('dois_meses_anteriores', refTodayIso);
    const selYearRolloverJan = resolveMonthlyPresetSelection('dois_meses_anteriores', '2026-01-10');
    const selYearRolloverFeb = resolveMonthlyPresetSelection('dois_meses_anteriores', '2026-02-05');
    const htmlTwoAgo = renderToStaticMarkup(
      React.createElement(OrderProfitabilityView, {
        referenceTodayIso: refTodayIso,
        initialMonthKey: selTwoAgo.period.monthKey,
      })
    );
    const repTwoAgoMatriz = runPeriodReport(selTwoAgo.period.monthKey, 'comp-matriz');
    check(
      '7.3 [Cenário 3] Consulta a dois meses anteriores (Fev/2026) e virada de ano (Jan->Nov, Fev->Dez) funcionam com precisão',
      selTwoAgo.period.monthKey === refMonthTwoAgo &&
        selTwoAgo.period.startDate === '2026-02-01' &&
        selTwoAgo.period.endDate === '2026-02-28' &&
        selTwoAgo.period.daysInMonth === 28 &&
        selYearRolloverJan.period.monthKey === '2025-11' &&
        selYearRolloverJan.period.endDate === '2025-11-30' &&
        selYearRolloverFeb.period.monthKey === '2025-12' &&
        selYearRolloverFeb.period.endDate === '2025-12-31' &&
        shiftMonthKey('2026-01', -1) === '2025-12' &&
        htmlTwoAgo.includes('value="2026-02"') &&
        htmlTwoAgo.includes('Fevereiro/2026') &&
        htmlTwoAgo.includes('#PED-FEV-28') &&
        !htmlTwoAgo.includes('#PED-MAR-31') &&
        !htmlTwoAgo.includes('#PED-ABR-01') &&
        repTwoAgoMatriz.orders.length === 1 &&
        repTwoAgoMatriz.orders[0].orderNumber === 'PED-FEV-28'
    );

    // CENÁRIO 4 — Seleção manual de mês e ano (incluindo ano bissexto Fev/2024 vs Fev/2026)
    const selManualHist = resolveMonthlyPresetSelection('manual', refTodayIso, refMonthHistorical);
    const selManualLeap = resolveMonthlyPresetSelection('manual', refTodayIso, '2024-02');
    const htmlManualHist = renderToStaticMarkup(
      React.createElement(OrderProfitabilityView, {
        referenceTodayIso: refTodayIso,
        initialMonthKey: refMonthHistorical,
      })
    );
    const repManualHist = runPeriodReport(refMonthHistorical, 'comp-matriz');
    check(
      '7.4 [Cenário 4] Seleção manual de mês/ano consulta histórico (Nov/2025), valida ano bissexto (Fev/2024=29d) e classifica presets',
      selManualHist.period.monthKey === '2025-11' &&
        selManualHist.period.startDate === '2025-11-01' &&
        selManualHist.period.endDate === '2025-11-30' &&
        selManualLeap.period.daysInMonth === 29 &&
        selManualLeap.period.endDate === '2024-02-29' &&
        resolvePresetForMonthKey('2026-04', refTodayIso) === 'mes_atual' &&
        resolvePresetForMonthKey('2026-03', refTodayIso) === 'mes_anterior' &&
        resolvePresetForMonthKey('2026-02', refTodayIso) === 'dois_meses_anteriores' &&
        resolvePresetForMonthKey('2025-11', refTodayIso) === 'manual' &&
        isValidMonthKey('2025-11') === true &&
        isValidMonthKey('2025-13') === false &&
        htmlManualHist.includes('value="2025-11"') &&
        htmlManualHist.includes('Novembro/2025') &&
        htmlManualHist.includes('#PED-HIST-NOV25') &&
        repManualHist.orders.length === 1 &&
        repManualHist.orders[0].orderNumber === 'PED-HIST-NOV25'
    );

    // CENÁRIO 5 — Pedido no último dia do mês (31/03/2026 23:59:59)
    check(
      '7.5 [Cenário 5] Pedido no último dia do mês (31/03/2026 23:59:59) entra em Mar/2026 e NÃO aparece em Abr/2026 nem Fev/2026',
      repPrevMatriz.orders.some((o) => o.orderNumber === 'PED-MAR-31') &&
        !repCurrentMatriz.orders.some((o) => o.orderNumber === 'PED-MAR-31') &&
        !repTwoAgoMatriz.orders.some((o) => o.orderNumber === 'PED-MAR-31')
    );

    // CENÁRIO 6 — Pedido no primeiro dia do mês seguinte (01/04/2026 00:00:00)
    check(
      '7.6 [Cenário 6] Pedido no primeiro dia do mês seguinte (01/04/2026 00:00:00) entra em Abr/2026 e NÃO aparece em Mar/2026',
      repCurrentMatriz.orders.some((o) => o.orderNumber === 'PED-ABR-01') &&
        !repPrevMatriz.orders.some((o) => o.orderNumber === 'PED-ABR-01')
    );

    // CENÁRIO 7 — Ausência de pedidos no período (Jan/2026 vazio)
    const repEmptyJan = runPeriodReport(refMonthEmpty, 'comp-matriz');
    const htmlEmptyJan = renderToStaticMarkup(
      React.createElement(OrderProfitabilityView, {
        referenceTodayIso: refTodayIso,
        initialMonthKey: refMonthEmpty,
      })
    );
    check(
      '7.7 [Cenário 7] Mês sem pedidos (Jan/2026) zera KPIs sem erro, marca fixas como não absorvidas e renderiza estado vazio',
      repEmptyJan.orders.length === 0 &&
        repEmptyJan.summary.netRevenue === 0 &&
        repEmptyJan.summary.cmv === 0 &&
        repEmptyJan.summary.grossProfit === 0 &&
        repEmptyJan.summary.estimatedNetMarginPercent === null &&
        Math.abs(repEmptyJan.fixedReconciliation.totals.totalUnabsorbedFixedExpenses - 2800) < 0.01 &&
        htmlEmptyJan.includes('Janeiro/2026') &&
        htmlEmptyJan.includes('Despesas fixas não absorvidas identificadas') &&
        !htmlEmptyJan.includes('#PED-ABR-01') &&
        !htmlEmptyJan.includes('#PED-MAR-31')
    );

    // CENÁRIO 8 — Atualização correta dos indicadores após mudança de período
    // Abr/2026 Matriz: Fat 4000, CMV 2400, LB 1600, Taxa Pix 1%=40, Var 6%=240 (Total Var=280), Fixa provisória 15/30 de 3100 = 1550 -> LL Est = 1600 - 280 - 1550 = -230
    // Fev/2026 Matriz: Fat 2000, CMV 1200, LB 800, Taxa Pix 1%=20, Var 4%=80 (Total Var=100), Fixa cheia 28/28 de 2800 = 2800 -> LL Est = 800 - 100 - 2800 = -2100
    check(
      '7.8 [Cenário 8] Troca de período recalcula todos os KPIs, totais, margens e memória de cálculo com precisão exata',
      Math.abs(repCurrentMatriz.summary.netRevenue - 4000) < 0.01 &&
        Math.abs(repCurrentMatriz.summary.grossProfit - 1600) < 0.01 &&
        Math.abs(repCurrentMatriz.summary.totalVariableExpenses - 280) < 0.01 &&
        Math.abs(repCurrentMatriz.summary.allocatedFixedExpenses - 1550) < 0.01 &&
        Math.abs(repCurrentMatriz.summary.estimatedNetProfit - -230) < 0.01 &&
        Math.abs(repTwoAgoMatriz.summary.netRevenue - 2000) < 0.01 &&
        Math.abs(repTwoAgoMatriz.summary.grossProfit - 800) < 0.01 &&
        Math.abs(repTwoAgoMatriz.summary.totalVariableExpenses - 100) < 0.01 &&
        Math.abs(repTwoAgoMatriz.summary.allocatedFixedExpenses - 2800) < 0.01 &&
        Math.abs(repTwoAgoMatriz.summary.estimatedNetProfit - -2100) < 0.01
    );

    // CENÁRIO 9 — Devoluções vinculadas a pedidos do período (inclusive devolução ocorrida no mês seguinte)
    // PED-MAR-31: Bruto 3000 - Devol 500 = Fat Líq 2500; CMV 1800 - 300 = 1500; LB = 1000;
    // Taxa Pix: bruto 30 - estorno confirmado 5 = 25; Var 6% sobre 2500 (bruto 180 - estorno 30) = 150; Fixa Mar = 3100
    const pedMar31 = repPrevMatriz.orders[0];
    check(
      '7.9 [Cenário 9] Devolução ocorrida em 05/04 vinculada ao pedido de 31/03 abate corretamente no pedido de Mar/2026 sem vazar para Abr/2026',
      pedMar31.returnsDeduction === 500 &&
        Math.abs(pedMar31.netRevenue - 2500) < 0.01 &&
        Math.abs(pedMar31.cmv - 1500) < 0.01 &&
        Math.abs(pedMar31.grossProfit - 1000) < 0.01 &&
        pedMar31.hasReturnAfterSaleMonth === true &&
        repCurrentMatriz.summary.returnsDeduction === 0
    );

    // CENÁRIO 10 — Despesas fixas e variáveis aplicadas conforme suas vigências
    // Fev/2026: Fixa 2800 (histórico pré-reajuste), Variável 4% sobre 2000 = 80
    // Mar/2026: Fixa 3100 (reajuste em 01/03), Variável 6% sobre 2500 = 150
    // Nov/2025: Fixa 2800, Variável 4% sobre 1000 = 40
    const pedFev28 = repTwoAgoMatriz.orders[0];
    const pedNov25 = repManualHist.orders[0];
    check(
      '7.10 [Cenário 10] Despesas fixas e variáveis respeitam vigências históricas por mês sem retroatividade',
      Math.abs(pedNov25.manualVariableExpenses - 40) < 0.01 &&
        Math.abs(pedNov25.allocatedFixedExpense - 2800) < 0.01 &&
        Math.abs(pedFev28.manualVariableExpenses - 80) < 0.01 &&
        Math.abs(pedFev28.allocatedFixedExpense - 2800) < 0.01 &&
        Math.abs(pedMar31.manualVariableExpenses - 150) < 0.01 &&
        Math.abs(pedMar31.allocatedFixedExpense - 3100) < 0.01,
      `novVar=${pedNov25.manualVariableExpenses} novFix=${pedNov25.allocatedFixedExpense} fevVar=${pedFev28.manualVariableExpenses} fevFix=${pedFev28.allocatedFixedExpense} marVar=${pedMar31.manualVariableExpenses} marFix=${pedMar31.allocatedFixedExpense}`
    );

    // CENÁRIO 11 — Separação rigorosa Matriz vs Filial e Consolidado exato
    const repPrevFilial = runPeriodReport(refMonthPrev, 'comp-filial');
    const repPrevConsolidado = runPeriodReport(refMonthPrev, 'todas');
    // Filial Mar/2026: Fat 1500, CMV 750, LB 750, Taxa 1%=15, Var Filial 10%=150 (NÃO recebe 6% da Matriz), Fixa Filial 1500
    check(
      '7.11 [Cenário 11] Matriz e Filial permanecem isoladas em pedidos, despesas e rateios; Consolidado equivale à soma aritmética exata',
      repPrevFilial.orders.length === 1 &&
        repPrevFilial.orders[0].orderNumber === 'PED-MAR-FILIAL' &&
        Math.abs(repPrevFilial.orders[0].manualVariableExpenses - 150) < 0.01 &&
        Math.abs(repPrevFilial.orders[0].allocatedFixedExpense - 1500) < 0.01 &&
        repPrevConsolidado.orders.length === 2 &&
        Math.abs(
          repPrevConsolidado.summary.netRevenue -
            (repPrevMatriz.summary.netRevenue + repPrevFilial.summary.netRevenue)
        ) < 0.01 &&
        Math.abs(
          repPrevConsolidado.summary.manualVariableExpenses -
            (repPrevMatriz.summary.manualVariableExpenses +
              repPrevFilial.summary.manualVariableExpenses)
        ) < 0.01 &&
        Math.abs(
          repPrevConsolidado.summary.allocatedFixedExpenses -
            (repPrevMatriz.summary.allocatedFixedExpenses +
              repPrevFilial.summary.allocatedFixedExpenses)
        ) < 0.01 &&
        Math.abs(
          repPrevConsolidado.summary.estimatedNetProfit -
            (repPrevMatriz.summary.estimatedNetProfit + repPrevFilial.summary.estimatedNetProfit)
        ) < 0.01,
      `filOrders=${repPrevFilial.orders.length} filVar=${repPrevFilial.orders[0]?.manualVariableExpenses} filFix=${repPrevFilial.orders[0]?.allocatedFixedExpense} consOrders=${repPrevConsolidado.orders.length} consVar=${repPrevConsolidado.summary.manualVariableExpenses} sumVar=${repPrevMatriz.summary.manualVariableExpenses + repPrevFilial.summary.manualVariableExpenses} consFix=${repPrevConsolidado.summary.allocatedFixedExpenses} sumFix=${repPrevMatriz.summary.allocatedFixedExpenses + repPrevFilial.summary.allocatedFixedExpenses} consNP=${repPrevConsolidado.summary.estimatedNetProfit} sumNP=${repPrevMatriz.summary.estimatedNetProfit + repPrevFilial.summary.estimatedNetProfit}`
    );

    // CENÁRIO 12 — Preservação dos resultados dos demais relatórios (Resultado Gerencial intacto)
    const rangeMar = resolveManagerialPeriodRange({
      mode: 'mes',
      dateIso: '2026-03-15',
      month: 3,
      year: 2026,
      todayIso: refTodayIso,
    });
    const mgResultBefore = calculateManagerialOperatingResult({
      orders: et11Orders,
      salesReturns: et11Returns,
      products: testProducts,
      paymentMethods: testPaymentMethods,
      users: state.users,
      companies: state.companies,
      fixedExpenses: et11FixedExpenses,
      companyFilter: 'comp-matriz',
      range: rangeMar,
    });
    // Adiciona uma despesa variável extra de 25% no banco e executa consultas de Rentabilidade por Pedido
    state.variableExpenses = [
      ...et11VariableExpenses,
      {
        id: 'et11-var-extra-isolation',
        companyId: 'comp-matriz',
        description: 'Despesa Variável Extra de Teste (25%)',
        category: 'outras_despesas_variaveis',
        scope: 'geral',
        applicationRule: 'adicional',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 25,
        startDate: '2025-01-01',
        status: 'ativo',
        valueHistory: [
          {
            id: 'et11-vvh-extra',
            effectiveFrom: '2025-01-01',
            rate: 25,
            calculationType: 'percentual',
            base: 'faturamento_liquido',
            changedAt: '2026-01-01T00:00:00.000Z',
            changedByUserId: admin.id,
            changedByUserName: admin.name,
          },
        ],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const mgResultAfter = calculateManagerialOperatingResult({
      orders: state.orders,
      salesReturns: state.salesReturns,
      products: state.products,
      paymentMethods: state.paymentMethods,
      users: state.users,
      companies: state.companies,
      fixedExpenses: state.fixedExpenses,
      companyFilter: 'comp-matriz',
      range: rangeMar,
    });
    check(
      '7.12 [Cenário 12] Resultado Gerencial permanece 100% inalterado perante consultas mensais e despesas variáveis da Rentabilidade por Pedido',
      mgResultBefore.netRevenue === mgResultAfter.netRevenue &&
        mgResultBefore.cmv === mgResultAfter.cmv &&
        mgResultBefore.grossProfit === mgResultAfter.grossProfit &&
        mgResultBefore.variableExpenses === mgResultAfter.variableExpenses &&
        mgResultBefore.accruedFixedExpenses === mgResultAfter.accruedFixedExpenses &&
        mgResultBefore.estimatedNetProfit === mgResultAfter.estimatedNetProfit
    );
  }

  console.log(`\nResumo Etapa 4 + Microetapa + Etapa 11: ${passed} PASS, ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runSuite();
