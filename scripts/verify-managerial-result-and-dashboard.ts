/**
 * Testes automatizados completos — Faturamento Líquido Estimado no Dashboard +
 * Despesas Fixas por Competência e Resultado Operacional Estimado.
 *
 * IMPORTANTE: Executa 100% em memória/local (ZERO gravações no Firebase de produção).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

const storageMap = new Map<string, string>();
const sessionMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};
(globalThis as any).sessionStorage = {
  getItem: (k: string) => (sessionMap.has(k) ? sessionMap.get(k)! : null),
  setItem: (k: string, v: string) => sessionMap.set(k, String(v)),
  removeItem: (k: string) => sessionMap.delete(k),
  clear: () => sessionMap.clear(),
};
(globalThis as any).window = globalThis;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  get: () => ({ onLine: true }),
});

import { Database, DatabaseState } from '../src/services/db';
import { auth, buildUserProfilePayload } from '../src/services/firebase';
import { FirebaseSyncService, prepareErpSyncPayload } from '../src/services/firebaseSync';
import { COLLECTION_EXPORT_MAP, createLocalDatabaseBackupZip } from '../src/services/firebaseBackup';
import {
  buildAnonymousFixedExpenseAccrualSummary,
  calculateDailyFixedExpenseAccrual,
  calculateEstimatedNetRevenueForOrders,
  calculateManagerialOperatingResult,
  calculateManagerialOperatingResultWithComparison,
  getDaysInMonth,
  getWeekBoundsMondayToSunday,
  resolveManagerialPeriodRange,
} from '../src/services/managerialResultEngine';
import { ManagerialFixedExpense, Order, PaymentMethodRecord, Product, SalesReturn, User, UserRole } from '../src/types';

function approxEqual(actual: number, expected: number, eps: number = 1e-6, message?: string) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${message || 'Valores divergentes'}: esperado=${expected}, obtido=${actual} (diff=${Math.abs(actual - expected)})`
  );
}

function makeUser(id: string, role: UserRole, overrides?: Partial<User>): User {
  return {
    id,
    name: `Usuário ${role} (${id})`,
    login: role === 'admin' ? 'admin' : `login_${id}`,
    email: role === 'admin' ? 'romeujr.suporte@gmail.com' : `${id}@empresa.com`,
    role,
    companyId: 'comp-matriz',
    defaultCompanyId: 'comp-matriz',
    status: 'ativo',
    commissionPercent: 5,
    permissions: {} as User['permissions'],
    ...overrides,
  };
}

async function readZipFiles(zipBlob: Blob): Promise<Record<string, any>> {
  const buf = await zipBlob.arrayBuffer();
  const loaded = await JSZip.loadAsync(buf);
  const out: Record<string, any> = {};
  for (const fullName of Object.keys(loaded.files)) {
    const file = loaded.files[fullName];
    if (file.dir) continue;
    const text = await file.async('string');
    out[fullName] = JSON.parse(text);
  }
  return out;
}

async function runTest(name: string, fn: () => void | Promise<void>) {
  await fn();
  console.log(`✅ [PASS] ${name}`);
}

function setupCleanDatabaseWithUsers(): {
  admin: User;
  gerente: User;
  financeiro: User;
  balconista: User;
  vendedor: User;
  inactiveAdmin: User;
} {
  storageMap.clear();
  sessionMap.clear();
  storageMap.set('omnicomercio_v1_firebase_project', 'gestaofacilerp-paulocesarmc');

  const state = Database.getState();
  const admin = makeUser('usr-admin', 'admin');
  const gerente = makeUser('usr-gerente', 'gerente');
  const financeiro = makeUser('usr-financeiro', 'financeiro');
  const balconista = makeUser('usr-balconista', 'balconista');
  const vendedor = makeUser('usr-vendedor', 'vendedor_externo');
  const inactiveAdmin = makeUser('usr-admin-inativo', 'admin', {
    login: 'admin_old',
    email: 'admin_old@empresa.com',
    status: 'inativo',
  });

  state.companies = [
    {
      id: 'comp-matriz',
      name: 'Empresa Matriz Ltda',
      tradeName: 'Loja Matriz',
      cnpjCpf: '11.111.111/0001-11',
      type: 'matriz',
      phone: '71999990001',
      email: 'matriz@empresa.com',
      address: { street: 'Rua A', number: '1', neighborhood: 'Centro', city: 'Salvador', state: 'BA', zipCode: '40000-000' },
      status: 'ativo',
    },
    {
      id: 'comp-filial-1',
      name: 'Empresa Filial Ltda',
      tradeName: 'Loja Filial 01',
      cnpjCpf: '11.111.111/0002-92',
      type: 'filial',
      phone: '71999990002',
      email: 'filial@empresa.com',
      address: { street: 'Av B', number: '2', neighborhood: 'Norte', city: 'Salvador', state: 'BA', zipCode: '40001-000' },
      status: 'ativo',
    },
  ];
  state.currentCompanyId = 'comp-matriz';
  state.users = [admin, gerente, financeiro, balconista, vendedor, inactiveAdmin];
  state.currentUserId = admin.id;
  state.userDashboardPreferences = {};
  state.fixedExpenses = [];
  state.accountsPayable = [];
  state.accountsReceivable = [];
  state.cashRegisters = [];
  state.stockMovements = [];
  state.orders = [];
  state.salesReturns = [];

  return { admin, gerente, financeiro, balconista, vendedor, inactiveAdmin };
}

async function main() {
  // 1. Dashboard: Faturamento Bruto preservado integralmente + linha complementar discreta Lucro Líquido Estimado
  await runTest('1. Dashboard preserva Faturamento Bruto intacto e adiciona linha discreta Lucro Líquido Estimado no mesmo bloco', () => {
    const dashSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/dashboard/DashboardView.tsx'),
      'utf-8'
    );
    assert.ok(dashSrc.includes('Faturamento Bruto'), 'Título Faturamento Bruto deve permanecer intacto');
    assert.ok(dashSrc.includes('{formatCurrency(salesGrossTotal)}'), 'Valor salesGrossTotal deve permanecer intacto');
    assert.ok(dashSrc.includes('Lucro Líquido Estimado'), 'Linha complementar deve exibir Lucro Líquido Estimado');
    assert.ok(
      dashSrc.includes('Database.shouldShowEstimatedNetProfitOnDashboard(currentUser)') &&
        dashSrc.includes('shouldShowEstimatedNetProfit && estimatedNetProfitResult'),
      'Linha complementar deve respeitar a autorização administrativa e preferência individual do usuário'
    );
  });

  // 2. Cálculo do Faturamento Líquido Estimado para o Dashboard (sem dupla dedução)
  await runTest('2. Faturamento Líquido Estimado deduz descontos e devoluções oficiais sem dupla dedução', () => {
    const orders: Order[] = [
      {
        id: 'ord-1',
        number: 'PED-001',
        companyId: 'comp-matriz',
        type: 'venda',
        status: 'faturado',
        origin: 'pdv',
        userId: 'usr-admin',
        userName: 'Admin',
        customerName: 'Cliente 1',
        items: [],
        subtotal: 1000,
        discountTotal: 100,
        total: 900,
        paymentMethod: 'PIX',
        createdAt: '2026-04-05T10:00:00.000Z',
      } as any,
    ];
    const returns: SalesReturn[] = [
      {
        id: 'ret-1',
        number: 'DEV-001',
        companyId: 'comp-matriz',
        orderId: 'ord-1',
        orderNumber: 'PED-001',
        customerName: 'Cliente 1',
        date: '2026-04-06T12:00:00.000Z',
        reason: 'produto_defeito',
        items: [],
        totalReturned: 150,
        totalCmvReversed: 80,
        status: 'concluida',
        userId: 'usr-admin',
        userName: 'Admin',
        createdAt: '2026-04-06T12:00:00.000Z',
      } as unknown as SalesReturn,
      {
        id: 'ret-cancelled',
        number: 'DEV-002',
        companyId: 'comp-matriz',
        orderId: 'ord-1',
        orderNumber: 'PED-001',
        customerName: 'Cliente 1',
        date: '2026-04-06T13:00:00.000Z',
        reason: 'desistencia_cliente',
        items: [],
        totalReturned: 500,
        totalCmvReversed: 200,
        status: 'cancelada',
        userId: 'usr-admin',
        userName: 'Admin',
        createdAt: '2026-04-06T13:00:00.000Z',
      } as unknown as SalesReturn,
    ];

    const res = calculateEstimatedNetRevenueForOrders({
      orders,
      salesReturns: returns,
      allOrdersForReturnValidation: orders,
      companyId: 'comp-matriz',
      startDateIso: '2026-04-01',
      endDateIso: '2026-04-30',
    });

    assert.equal(res.grossRevenue, 1000);
    assert.equal(res.commercialDiscounts, 100);
    assert.equal(res.salesReturnsDeduction, 150);
    assert.equal(res.netRevenue, 750);
  });

  // 3 e 4. Preferência individual por usuário: padrão habilitado, isolamento entre usuários, logout/login e reconciliação
  await runTest('3 & 4. Preferência individual por usuário (padrão Exibir, isolamento por usuário, persiste após logout/login e sync)', () => {
    const { admin, gerente, balconista } = setupCleanDatabaseWithUsers();

    // Padrão para usuários sem preferência salva deve ser true
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(admin), true);
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(gerente), true);
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(balconista), true);

    // Admin oculta para si — não afeta Gerente nem Balconista
    Database.setShowEstimatedNetRevenueOnDashboard(false, admin);
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(admin), false);
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(gerente), true);
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(balconista), true);

    // Simula logout e novo login do Admin
    Database.logout({ skipAuditLog: true });
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(admin), false);
    assert.equal(Database.getShowEstimatedNetRevenueOnDashboard(gerente), true);

    // Reconciliação entre dispositivos preserva preferência mais recente de cada usuário sem sobrescrever o outro
    const localState = JSON.parse(JSON.stringify(Database.getState())) as DatabaseState;
    const remoteState = JSON.parse(JSON.stringify(Database.getState())) as DatabaseState;
    remoteState.userDashboardPreferences = {
      [gerente.id]: {
        userId: gerente.id,
        showEstimatedNetRevenueOnDashboard: false,
        updatedAt: '2026-12-09T10:00:00.000Z',
      },
    };
    const reconciled = Database.computeReconciledState(localState, remoteState, '2026-12-09T10:00:00.000Z', {
      hasPriorRemoteSync: true,
    });
    assert.equal(reconciled.mergedState.userDashboardPreferences?.[admin.id]?.showEstimatedNetRevenueOnDashboard, false);
    assert.equal(reconciled.mergedState.userDashboardPreferences?.[gerente.id]?.showEstimatedNetRevenueOnDashboard, false);
    assert.equal(reconciled.localUnsyncedChanges, true, 'Preferência local do Admin ausente no remoto deve marcar pendência para envio');

    // Payload de sync de operadores não-administradores permite gravar userDashboardPreferences
    const payloadGerente = prepareErpSyncPayload({
      rawState: localState,
      companyId: 'comp-matriz',
      updatedByUid: 'uid-gerente',
      isCurrentAdmin: false,
      overwriteAll: false,
      actorRole: 'gerente',
      actorCompanyId: 'comp-matriz',
      lastRemoteStateSnapshot: { ...localState, userDashboardPreferences: {} },
      lastRemoteUsersSnapshot: null,
      lastRemoteRegisteredCompanyIds: null,
    });
    assert.ok('userDashboardPreferences' in payloadGerente.payload.state, 'Gerente deve sincronizar userDashboardPreferences');
  });

  // 5. Cadastro de Despesas Fixas Gerenciais: 100% independente de Contas a Pagar / Caixa / Estoque
  await runTest('5. Despesas Fixas Gerenciais não geram nem alteram Contas a Pagar, Contas a Receber, Caixa ou Estoque', () => {
    const { admin } = setupCleanDatabaseWithUsers();
    const state = Database.getState();

    // Pré-insere uma conta a pagar real para confirmar que permanece intocada e nunca é importada
    state.accountsPayable = [
      {
        id: 'ap-real-1',
        companyId: 'comp-matriz',
        supplierName: 'Fornecedor Real',
        description: 'Boleto Aluguel Financeiro',
        amount: 5000,
        dueDate: '2026-04-10',
        status: 'aberto',
      } as any,
    ];

    const created = Database.createFixedExpense(
      {
        description: 'Aluguel Loja Matriz',
        category: 'aluguel',
        amount: 3000,
        periodicity: 'mensal',
        startDate: '2026-01-01',
        companyId: 'comp-matriz',
      },
      admin
    );

    Database.updateFixedExpense(
      created.id,
      { amount: 3300, valueChangeEffectiveFrom: '2026-04-01', valueChangeNote: 'Reajuste IGPM' },
      admin
    );
    Database.inactivateFixedExpense(created.id, '2026-05-01', admin);
    Database.reactivateFixedExpense(created.id, admin);

    const afterState = Database.getState();
    assert.equal(afterState.accountsPayable.length, 1, 'Nenhuma conta a pagar deve ser criada');
    assert.equal(afterState.accountsPayable[0].id, 'ap-real-1', 'Conta a pagar existente deve permanecer intocada');
    assert.equal(afterState.accountsReceivable.length, 0);
    assert.equal(afterState.cashRegisters.length, 0);
    assert.equal(afterState.stockMovements.length, 0);
    assert.equal(Database.getFixedExpenses(undefined, admin).length, 1, 'Contas a pagar não devem ser importadas para despesas fixas');
  });

  // 6. Rateio diário exato para 28, 29 (bissexto), 30 e 31 dias + periodicidade anual
  await runTest('6. Rateio diário exato por dias reais do mês (28, 29 bissexto, 30, 31) e periodicidade anual', () => {
    assert.equal(getDaysInMonth(2025, 2), 28);
    assert.equal(getDaysInMonth(2024, 2), 29);
    assert.equal(getDaysInMonth(2026, 4), 30);
    assert.equal(getDaysInMonth(2026, 1), 31);

    const monthlyExpense: ManagerialFixedExpense = {
      id: 'fx-m',
      companyId: 'comp-matriz',
      description: 'Aluguel',
      category: 'aluguel',
      amount: 3100,
      periodicity: 'mensal',
      startDate: '2024-01-01',
      status: 'ativo',
      valueHistory: [{ id: 'h1', effectiveFrom: '2024-01-01', amount: 3100, periodicity: 'mensal', changedAt: '2024-01-01T00:00:00Z' }],
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    };

    approxEqual(calculateDailyFixedExpenseAccrual(monthlyExpense, '2026-01-15').accrued, 3100 / 31);
    approxEqual(calculateDailyFixedExpenseAccrual(monthlyExpense, '2026-04-15').accrued, 3100 / 30);
    approxEqual(calculateDailyFixedExpenseAccrual(monthlyExpense, '2025-02-15').accrued, 3100 / 28);
    approxEqual(calculateDailyFixedExpenseAccrual(monthlyExpense, '2024-02-29').accrued, 3100 / 29);

    const annualExpense: ManagerialFixedExpense = {
      id: 'fx-a',
      companyId: 'comp-matriz',
      description: 'Seguro Patrimonial Anual',
      category: 'seguros',
      amount: 12000,
      periodicity: 'anual',
      startDate: '2024-01-01',
      status: 'ativo',
      valueHistory: [{ id: 'h2', effectiveFrom: '2024-01-01', amount: 12000, periodicity: 'anual', changedAt: '2024-01-01T00:00:00Z' }],
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    };

    // Anual 12.000 -> mensal equivalente 1.000 -> diário = 1000 / diasReaisDoMes
    approxEqual(calculateDailyFixedExpenseAccrual(annualExpense, '2024-02-10').accrued, 1000 / 29);
    approxEqual(calculateDailyFixedExpenseAccrual(annualExpense, '2026-04-10').accrued, 1000 / 30);

    // Soma de todos os dias do mês inteiro deve fechar exatamente o valor mensal equivalente (precisão decimal cheia)
    const febLeapRange = resolveManagerialPeriodRange({
      mode: 'mes',
      dateIso: '2024-02-01',
      month: 2,
      year: 2024,
      todayIso: '2026-04-15',
    });
    const fullFebLeap = calculateManagerialOperatingResult({
      range: febLeapRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: [monthlyExpense, annualExpense],
    });
    approxEqual(fullFebLeap.accruedFixedExpenses, 3100 + 1000, 1e-9, 'Mês bissexto inteiro deve somar 3100 + 1000 exatos');
  });

  // 7. Consultas por Dia, Semana (Seg-Dom) e Mês (fechado vs mês atual em andamento)
  await runTest('7. Consultas por Dia, Semana (Seg–Dom) e Mês (mês em andamento considera somente dias decorridos)', () => {
    // 2026-04-08 é quarta-feira -> semana Seg 2026-04-06 a Dom 2026-04-12
    assert.deepEqual(getWeekBoundsMondayToSunday('2026-04-08'), {
      monday: '2026-04-06',
      sunday: '2026-04-12',
    });
    // Domingo 2026-04-12 pertence à mesma semana Seg 2026-04-06 .. Dom 2026-04-12
    assert.deepEqual(getWeekBoundsMondayToSunday('2026-04-12'), {
      monday: '2026-04-06',
      sunday: '2026-04-12',
    });

    // Mês em andamento: hoje é 2026-04-10 -> considerar somente 01/04 a 10/04 (10 dias decorridos)
    const inProgress = resolveManagerialPeriodRange({
      mode: 'mes',
      dateIso: '2026-04-10',
      month: 4,
      year: 2026,
      todayIso: '2026-04-10',
    });
    assert.equal(inProgress.startDate, '2026-04-01');
    assert.equal(inProgress.endDate, '2026-04-10');
    assert.equal(inProgress.daysCount, 10);
    assert.equal(inProgress.isPartialCurrentMonth, true);

    // Mês anterior fechado: março/2026 completo (31 dias)
    const closedMonth = resolveManagerialPeriodRange({
      mode: 'mes',
      dateIso: '2026-03-01',
      month: 3,
      year: 2026,
      todayIso: '2026-04-10',
    });
    assert.equal(closedMonth.startDate, '2026-03-01');
    assert.equal(closedMonth.endDate, '2026-03-31');
    assert.equal(closedMonth.daysCount, 31);
    assert.equal(closedMonth.isPartialCurrentMonth, false);
  });

  // 8. Semana cruzando dois meses utiliza o divisor real de cada mês
  await runTest('8. Semana cruzando meses diferentes usa divisor real de cada mês (28/31 e 29/31)', () => {
    const exp: ManagerialFixedExpense = {
      id: 'fx-cross',
      companyId: 'comp-matriz',
      description: 'Energia Elétrica',
      category: 'energia_eletrica',
      amount: 2800,
      periodicity: 'mensal',
      startDate: '2024-01-01',
      status: 'ativo',
      valueHistory: [{ id: 'hc', effectiveFrom: '2024-01-01', amount: 2800, periodicity: 'mensal', changedAt: '2024-01-01T00:00:00Z' }],
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    };

    // Semana 2026-02-23 (Seg) a 2026-03-01 (Dom): 6 dias em fev/2026 (28d) + 1 dia em mar/2026 (31d)
    const nonLeapRange = resolveManagerialPeriodRange({
      mode: 'semana',
      dateIso: '2026-02-25',
      month: 2,
      year: 2026,
      todayIso: '2026-04-10',
    });
    const nonLeapCross = calculateManagerialOperatingResult({
      range: nonLeapRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: [exp],
    });
    assert.equal(nonLeapCross.range.startDate, '2026-02-23');
    assert.equal(nonLeapCross.range.endDate, '2026-03-01');
    approxEqual(nonLeapCross.accruedFixedExpenses, 6 * (2800 / 28) + 1 * (2800 / 31), 1e-9);

    // Semana bissexta 2024-02-26 (Seg) a 2024-03-03 (Dom): 4 dias em fev/2024 (29d) + 3 dias em mar/2024 (31d)
    const leapRange = resolveManagerialPeriodRange({
      mode: 'semana',
      dateIso: '2024-02-29',
      month: 2,
      year: 2024,
      todayIso: '2026-04-10',
    });
    const leapCross = calculateManagerialOperatingResult({
      range: leapRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: [exp],
    });
    assert.equal(leapCross.range.startDate, '2024-02-26');
    assert.equal(leapCross.range.endDate, '2024-03-03');
    approxEqual(leapCross.accruedFixedExpenses, 4 * (2800 / 29) + 3 * (2800 / 31), 1e-9);
  });

  // 9. Alteração de valor e inativação preservando histórico sem alterar períodos passados
  await runTest('9. Alteração de valor e inativação preservam integralmente períodos passados (histórico imutável)', () => {
    const { admin } = setupCleanDatabaseWithUsers();
    const exp = Database.createFixedExpense(
      {
        description: 'Internet Fibra',
        category: 'internet',
        amount: 2800,
        periodicity: 'mensal',
        startDate: '2026-01-01',
        companyId: 'comp-matriz',
      },
      admin
    );

    // Reajuste a partir de 2026-04-01 para R$ 3.100,00
    Database.updateFixedExpense(
      exp.id,
      {
        amount: 3100,
        valueChangeEffectiveFrom: '2026-04-01',
        valueChangeNote: 'Novo plano empresarial',
      },
      admin
    );

    const expensesAfterEdit = Database.getFixedExpenses(undefined, admin);
    assert.equal(expensesAfterEdit[0].valueHistory.length, 2);
    assert.equal(expensesAfterEdit[0].valueHistory[0].effectiveTo, '2026-03-31');
    assert.equal(expensesAfterEdit[0].valueHistory[1].effectiveFrom, '2026-04-01');

    const marchRange = resolveManagerialPeriodRange({ mode: 'mes', dateIso: '2026-03-01', month: 3, year: 2026, todayIso: '2026-06-01' });
    const aprilRange = resolveManagerialPeriodRange({ mode: 'mes', dateIso: '2026-04-01', month: 4, year: 2026, todayIso: '2026-06-01' });
    const mayRange = resolveManagerialPeriodRange({ mode: 'mes', dateIso: '2026-05-01', month: 5, year: 2026, todayIso: '2026-06-01' });

    // Março/2026 deve permanecer exatamente R$ 2.800,00
    const marchRes = calculateManagerialOperatingResult({
      range: marchRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: expensesAfterEdit,
    });
    approxEqual(marchRes.accruedFixedExpenses, 2800, 1e-9);

    // Abril/2026 inteiro deve ser R$ 3.100,00
    const aprilRes = calculateManagerialOperatingResult({
      range: aprilRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: expensesAfterEdit,
    });
    approxEqual(aprilRes.accruedFixedExpenses, 3100, 1e-9);

    // Inativa a partir de 2026-04-16 -> Abril apropria 15 dias (15/30 * 3100 = 1550) e Maio apropria 0
    Database.inactivateFixedExpense(exp.id, '2026-04-16', admin);
    const expensesAfterInactivate = Database.getFixedExpenses(undefined, admin);

    const aprilAfterInactivate = calculateManagerialOperatingResult({
      range: aprilRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: expensesAfterInactivate,
    });
    approxEqual(aprilAfterInactivate.accruedFixedExpenses, 1550, 1e-9);

    const mayAfterInactivate = calculateManagerialOperatingResult({
      range: mayRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: expensesAfterInactivate,
    });
    approxEqual(mayAfterInactivate.accruedFixedExpenses, 0, 1e-9);
  });

  // 10. Cascata completa do Resultado Operacional Estimado e ausência de dupla dedução
  await runTest('10. Resultado Operacional Estimado completo (Receita, Descontos, Devoluções, CMV, Taxas, Comissões, Fixas) sem dupla dedução', () => {
    const seller = makeUser('usr-vend-1', 'vendedor_externo', { commissionPercent: 5 });
    const products: Product[] = [
      { id: 'prod-1', code: 'P1', description: 'Produto 1', unit: 'UN', costPrice: 50, salePrice: 100, status: 'ativo' } as any,
    ];
    const paymentMethods: PaymentMethodRecord[] = [
      { id: 'pm-cc', code: 'CARTAO_CREDITO', name: 'Cartão de Crédito', type: 'cartao_credito', feePercent: 3, daysToReceive: 30, allowInstallments: true, maxInstallments: 12, status: 'ativo', createdAt: '2026-01-01' },
    ];
    const orders: Order[] = [
      {
        id: 'ord-10',
        number: 'PED-010',
        companyId: 'comp-matriz',
        type: 'venda',
        status: 'faturado',
        origin: 'pdv',
        userId: seller.id,
        userName: seller.name,
        customerName: 'Cliente Teste',
        items: [{ productId: 'prod-1', productCode: 'P1', description: 'Produto 1', unit: 'UN', quantity: 10, unitPrice: 100, discount: 0, totalPrice: 1000, unitCost: 50 }],
        subtotal: 1000,
        discountTotal: 100,
        total: 900,
        paymentMethod: 'Cartão de Crédito',
        createdAt: '2026-04-10T10:00:00.000Z',
      } as any,
    ];
    const returns: SalesReturn[] = [
      {
        id: 'ret-10',
        number: 'DEV-010',
        companyId: 'comp-matriz',
        orderId: 'ord-10',
        orderNumber: 'PED-010',
        customerName: 'Cliente Teste',
        date: '2026-04-10T14:00:00.000Z',
        reason: 'desistencia_cliente',
        items: [],
        totalReturned: 180,
        totalCmvReversed: 100,
        reversedCommissionAmount: 9,
        status: 'concluida',
        userId: seller.id,
        userName: seller.name,
        createdAt: '2026-04-10T14:00:00.000Z',
      } as unknown as SalesReturn,
    ];
    const fixedExpenses: ManagerialFixedExpense[] = [
      {
        id: 'fx-day',
        companyId: 'comp-matriz',
        description: 'Aluguel',
        category: 'aluguel',
        amount: 4500, // 4500 / 30 = 150 por dia em Abril
        periodicity: 'mensal',
        startDate: '2026-01-01',
        status: 'ativo',
        valueHistory: [{ id: 'h', effectiveFrom: '2026-01-01', amount: 4500, periodicity: 'mensal', changedAt: '2026-01-01T00:00:00Z' }],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];

    const dayRange = resolveManagerialPeriodRange({
      mode: 'dia',
      dateIso: '2026-04-10',
      month: 4,
      year: 2026,
      todayIso: '2026-04-10',
    });

    const comp = calculateManagerialOperatingResultWithComparison({
      range: dayRange,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders,
      products,
      salesReturns: returns,
      paymentMethods,
      users: [seller],
      fixedExpenses,
    });

    const r = comp.current;
    approxEqual(r.grossRevenue, 1000);
    approxEqual(r.commercialDiscounts, 100);
    approxEqual(r.salesReturnsDeduction, 180);
    approxEqual(r.netRevenue, 720);
    approxEqual(r.cmv, 400);
    approxEqual(r.grossProfit, 320);
    approxEqual(r.paymentMethodFees, 27); // 3% de 900
    approxEqual(r.salesCommissions, 36); // 5% de 900 (45) - estorno (9)
    approxEqual(r.variableExpenses, 63);
    approxEqual(r.accruedFixedExpenses, 150); // 4500 / 30
    approxEqual(r.estimatedOperatingResult, 107); // 320 - 63 - 150
    approxEqual(r.estimatedNetProfit, 107);
    assert.ok(r.estimatedOperatingMarginPercent !== null);
    approxEqual(r.estimatedOperatingMarginPercent, (107 / 720) * 100);
    assert.ok(r.estimatedNetMarginPercent !== null);
    approxEqual(r.estimatedNetMarginPercent, (107 / 720) * 100);
    assert.equal(comp.comparison.netRevenue.diffPercent, null, 'Quando período anterior é zero, percentual comparativo deve ser null');
  });

  // 11. Isolamento Matriz vs Filial e Consolidação exata
  await runTest('11. Isolamento rigoroso Matriz vs Filial e Consolidado igual à soma exata das unidades', () => {
    const products: Product[] = [
      { id: 'p1', code: 'P1', description: 'Prod', unit: 'UN', costPrice: 20, salePrice: 50, status: 'ativo' } as any,
    ];
    const orders: Order[] = [
      {
        id: 'o-m',
        number: 'M1',
        companyId: 'comp-matriz',
        type: 'venda',
        status: 'faturado',
        origin: 'pdv',
        userId: 'u1',
        userName: 'U1',
        customerName: 'C1',
        items: [{ productId: 'p1', productCode: 'P1', description: 'Prod', unit: 'UN', quantity: 10, unitPrice: 50, discount: 0, totalPrice: 500, unitCost: 20 }],
        subtotal: 500,
        discountTotal: 0,
        total: 500,
        paymentMethod: 'PIX',
        createdAt: '2026-04-05T10:00:00.000Z',
      } as any,
      {
        id: 'o-f',
        number: 'F1',
        companyId: 'comp-filial-1',
        type: 'venda',
        status: 'faturado',
        origin: 'pdv',
        userId: 'u1',
        userName: 'U1',
        customerName: 'C2',
        items: [{ productId: 'p1', productCode: 'P1', description: 'Prod', unit: 'UN', quantity: 6, unitPrice: 50, discount: 0, totalPrice: 300, unitCost: 20 }],
        subtotal: 300,
        discountTotal: 0,
        total: 300,
        paymentMethod: 'PIX',
        createdAt: '2026-04-05T11:00:00.000Z',
      } as any,
    ];
    const fixedExpenses: ManagerialFixedExpense[] = [
      {
        id: 'fx-mat',
        companyId: 'comp-matriz',
        description: 'Aluguel Matriz',
        category: 'aluguel',
        amount: 3000,
        periodicity: 'mensal',
        startDate: '2026-01-01',
        status: 'ativo',
        valueHistory: [{ id: 'hm', effectiveFrom: '2026-01-01', amount: 3000, periodicity: 'mensal', changedAt: '2026-01-01T00:00:00Z' }],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'fx-fil',
        companyId: 'comp-filial-1',
        description: 'Aluguel Filial',
        category: 'aluguel',
        amount: 1500,
        periodicity: 'mensal',
        startDate: '2026-01-01',
        status: 'ativo',
        valueHistory: [{ id: 'hf', effectiveFrom: '2026-01-01', amount: 1500, periodicity: 'mensal', changedAt: '2026-01-01T00:00:00Z' }],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];

    const range = resolveManagerialPeriodRange({
      mode: 'dia',
      dateIso: '2026-04-05',
      month: 4,
      year: 2026,
      todayIso: '2026-04-05',
    });

    const common = {
      range,
      companies: Database.getState().companies,
      orders,
      products,
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses,
    };

    const matriz = calculateManagerialOperatingResult({ ...common, companyFilter: 'comp-matriz' });
    const filial = calculateManagerialOperatingResult({ ...common, companyFilter: 'comp-filial-1' });
    const consolidated = calculateManagerialOperatingResult({ ...common, companyFilter: 'todas' });

    approxEqual(matriz.netRevenue, 500);
    approxEqual(matriz.accruedFixedExpenses, 100);
    approxEqual(filial.netRevenue, 300);
    approxEqual(filial.accruedFixedExpenses, 50);

    approxEqual(consolidated.netRevenue, matriz.netRevenue + filial.netRevenue);
    approxEqual(consolidated.grossProfit, matriz.grossProfit + filial.grossProfit);
    approxEqual(consolidated.accruedFixedExpenses, matriz.accruedFixedExpenses + filial.accruedFixedExpenses);
    approxEqual(consolidated.estimatedOperatingResult, matriz.estimatedOperatingResult + filial.estimatedOperatingResult);
  });

  // 12 & 13. Bloqueio exclusivo para Administrador Geral (Serviço, Sync, Backup ZIP, UI e Regras Firestore)
  await runTest('12 & 13. Bloqueio total para não-administradores em Serviços, Sync, Backup ZIP, UI e firestore.rules', async () => {
    const { admin, gerente, financeiro, balconista, vendedor, inactiveAdmin } = setupCleanDatabaseWithUsers();

    // Admin cria despesa normalmente
    const exp = Database.createFixedExpense(
      {
        description: 'Contabilidade Mensal',
        category: 'contabilidade',
        amount: 1200,
        periodicity: 'mensal',
        startDate: '2026-01-01',
        companyId: 'comp-matriz',
      },
      admin
    );
    assert.equal(Database.getFixedExpenses(undefined, admin).length, 1);

    // Todos os demais perfis e admin inativo devem ser bloqueados em leitura e gravação
    for (const deniedUser of [gerente, financeiro, balconista, vendedor, inactiveAdmin]) {
      assert.equal(Database.isGeneralAdminAuthorized(deniedUser), false);
      assert.deepEqual(Database.getFixedExpenses(undefined, deniedUser), []);
      assert.throws(
        () =>
          Database.createFixedExpense(
            {
              description: 'Tentativa Indevida',
              category: 'aluguel',
              amount: 500,
              periodicity: 'mensal',
              startDate: '2026-04-01',
              companyId: 'comp-matriz',
            },
            deniedUser
          ),
        /Acesso negado/
      );
      assert.throws(
        () => Database.updateFixedExpense(exp.id, { amount: 999 }, deniedUser),
        /Acesso negado/
      );
      assert.throws(() => Database.inactivateFixedExpense(exp.id, '2026-04-05', deniedUser), /Acesso negado/);
    }

    // fixedExpenses NUNCA entra no payload /erp_sync/{companyId} (nem para Admin, nem para operadores)
    const currentState = Database.getState();
    const adminSyncPayload = prepareErpSyncPayload({
      rawState: currentState,
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin',
      isCurrentAdmin: true,
      overwriteAll: true,
      lastRemoteUsersSnapshot: null,
      lastRemoteRegisteredCompanyIds: null,
    });
    assert.ok(!('fixedExpenses' in adminSyncPayload.payload.state), 'fixedExpenses jamais deve vazar em /erp_sync');

    // Sync metadata detecta pendência de fixedExpenses para Admin autenticado e ignora para não-admin
    FirebaseSyncService.primeRemoteSnapshotCache(currentState, { 'comp-matriz': true, 'comp-filial-1': true }, { version: 100 });
    FirebaseSyncService.primeRemoteFixedExpensesSnapshot([]);
    const originalCurrentUserDesc = Object.getOwnPropertyDescriptor(auth, 'currentUser');
    try {
      Object.defineProperty(auth, 'currentUser', {
        configurable: true,
        get: () => ({ uid: 'uid-admin', email: 'romeujr.suporte@gmail.com' }),
      });
      const metaUnsynced = FirebaseSyncService.getLocalBackupSyncMetadata(currentState);
      assert.ok(metaUnsynced.unsyncedModules.includes('fixedExpenses'), 'Admin deve detectar pendência de fixedExpenses');

      FirebaseSyncService.primeRemoteFixedExpensesSnapshot(currentState.fixedExpenses || []);
      const metaSynced = FirebaseSyncService.getLocalBackupSyncMetadata(currentState);
      assert.ok(!metaSynced.unsyncedModules.includes('fixedExpenses'), 'Após sincronizar, fixedExpenses não deve constar como pendente');

      // Simula operador não-admin autenticado com diff local residual -> não deve expor/sincronizar fixedExpenses
      FirebaseSyncService.primeRemoteFixedExpensesSnapshot([]);
      Object.defineProperty(auth, 'currentUser', {
        configurable: true,
        get: () => ({ uid: 'uid-gerente', email: 'gerente@empresa.com' }),
      });
      const metaNonAdmin = FirebaseSyncService.getLocalBackupSyncMetadata(currentState);
      assert.ok(!metaNonAdmin.unsyncedModules.includes('fixedExpenses'), 'Não-admin não deve rastrear/sincronizar fixedExpenses');
    } finally {
      if (originalCurrentUserDesc) {
        Object.defineProperty(auth, 'currentUser', originalCurrentUserDesc);
      } else {
        delete (auth as any).currentUser;
      }
    }

    // Backup ZIP: Admin recebe despesas_fixas_gerenciais.json; não-admins NÃO recebem (nem em colecoes_adicionais.json)
    Database.setShowEstimatedNetRevenueOnDashboard(false, gerente);
    const stateWithPrefs = Database.getState();

    const adminZip = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: stateWithPrefs,
      userOverride: admin,
    });
    const adminFiles = await readZipFiles(adminZip.zipBlob);
    assert.ok('Backup_GestaoFacil/despesas_fixas_gerenciais.json' in adminFiles);
    assert.equal(adminFiles['Backup_GestaoFacil/despesas_fixas_gerenciais.json'].length, 1);

    for (const nonAdmin of [gerente, financeiro, balconista, vendedor]) {
      const zipRes = await createLocalDatabaseBackupZip(undefined, {
        skipDownload: true,
        stateOverride: stateWithPrefs,
        userOverride: nonAdmin,
      });
      const files = await readZipFiles(zipRes.zipBlob);
      assert.ok(!('Backup_GestaoFacil/despesas_fixas_gerenciais.json' in files), `${nonAdmin.role} não pode receber despesas_fixas_gerenciais.json`);
      const extraFile = files['Backup_GestaoFacil/colecoes_adicionais.json'];
      assert.ok(!extraFile || !JSON.stringify(extraFile).includes('Contabilidade Mensal'), `${nonAdmin.role} não pode receber fixedExpenses via colecoes_adicionais.json`);
    }

    // Gerente exporta somente a própria preferência de Dashboard em configuracoes.json
    const gerZip = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: stateWithPrefs,
      userOverride: gerente,
    });
    const gerFiles = await readZipFiles(gerZip.zipBlob);
    const gerPrefs = gerFiles['Backup_GestaoFacil/configuracoes.json'][0].configuracoes.userDashboardPreferences;
    assert.equal(gerPrefs?.[gerente.id]?.showEstimatedNetRevenueOnDashboard, false);
    assert.equal(gerPrefs?.[admin.id], undefined, 'Não-admin não deve exportar preferências de outros usuários');

    // Auditoria estática de firestore.rules e camadas de UI/navegação
    const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf-8');
    assert.ok(rulesText.includes('match /managerial_fixed_expenses/{companyId}'));
    assert.ok(rulesText.includes("'userDashboardPreferences'"));
    const fixedRulesBlock = rulesText.slice(rulesText.indexOf('match /managerial_fixed_expenses/{companyId}'));
    assert.ok(fixedRulesBlock.includes('allow get: if isSignedIn() && isValidCompanyId(companyId) && isAdmin();'));
    assert.ok(!fixedRulesBlock.includes('isOperatorInCompany'), 'Coleção managerial_fixed_expenses jamais pode liberar isOperatorInCompany');

    const sidebarText = fs.readFileSync(path.resolve(process.cwd(), 'src/components/layout/Sidebar.tsx'), 'utf-8');
    assert.ok(sidebarText.includes("sub.id === 'managerial_result_analysis'"));
    const appText = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
    assert.ok(appText.includes("targetModule === 'managerial_result_analysis' && !Database.isGeneralAdminAuthorized()"));
  });

  // 14. Cálculo completo do Lucro Líquido Estimado (9 linhas) + Margem Líquida N/A quando Fat. Líq. = 0
  await runTest('14. Lucro Líquido Estimado (cascata completa) e Margem Líquida = null (N/A) quando Faturamento Líquido = 0', async () => {
    const { admin } = setupCleanDatabaseWithUsers();
    const exp = Database.createFixedExpense(
      {
        description: 'Aluguel Comercial',
        category: 'aluguel',
        amount: 3000,
        periodicity: 'mensal',
        startDate: '2026-04-01',
        companyId: 'comp-matriz',
      },
      admin
    );

    const state = Database.getState();
    // Cenário A: Faturamento Líquido == 0 (nenhuma venda no dia, apenas despesa fixa apropriada de R$ 100/dia)
    const zeroRevRange = resolveManagerialPeriodRange({
      mode: 'dia',
      dateIso: '2026-04-05',
      month: 4,
      year: 2026,
      todayIso: '2026-04-05',
    });
    const zeroRevRes = calculateManagerialOperatingResult({
      orders: [],
      salesReturns: [],
      products: state.products,
      paymentMethods: state.paymentMethods || [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: [exp],
      companyFilter: 'comp-matriz',
      range: zeroRevRange,
    });
    approxEqual(zeroRevRes.netRevenue, 0);
    approxEqual(zeroRevRes.accruedFixedExpenses, 100);
    approxEqual(zeroRevRes.estimatedNetProfit, -100);
    assert.equal(zeroRevRes.estimatedNetMarginPercent, null, 'Margem Líquida deve ser null (N/A) quando Fat. Líq. = 0');
    assert.equal(Number.isNaN(zeroRevRes.estimatedNetProfit), false);

    // Cenário B: Lucro Líquido Estimado positivo com todas as deduções sem duplicidade
    const orderWithFees: Order = {
      id: 'ord-net-1',
      number: 'NF-9001',
      companyId: 'comp-matriz',
      type: 'venda',
      origin: 'pdv',
      customerName: 'Cliente Teste',
      userId: 'usr-vendedor',
      userName: 'Vendedor',
      items: [
        {
          id: 'item-net-1',
          productId: 'prod-1',
          productCode: 'P001',
          description: 'Produto A',
          unit: 'UN',
          quantity: 10,
          unitPrice: 100,
          unitCost: 40,
          discountPercent: 10,
          discountValue: 100,
          totalPrice: 900,
          locationId: 'loc-1',
        },
      ],
      subtotal: 1000,
      discountTotal: 100,
      total: 900,
      paymentMethod: 'cartao_credito', // taxa 3.5% = 31.50
      status: 'faturado',
      createdAt: '2026-04-05T10:00:00.000Z',
    } as unknown as Order;
    const resPos = calculateManagerialOperatingResult({
      orders: [orderWithFees],
      salesReturns: [],
      products: state.products,
      paymentMethods: [
        {
          id: 'pm-cc',
          code: 'CC',
          name: 'Cartão Crédito',
          type: 'cartao_credito',
          feePercent: 3.5,
          daysToReceive: 30,
          allowInstallments: true,
          maxInstallments: 12,
          status: 'ativo',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      users: [
        ...state.users.map((u) => (u.id === 'usr-vendedor' ? { ...u, commissionPercent: 5 } : u)), // 5% de 900 = 45
      ],
      companies: state.companies,
      fixedExpenses: [exp], // 3000 / 30 = 100
      companyFilter: 'comp-matriz',
      range: zeroRevRange,
    });
    approxEqual(resPos.grossRevenue, 1000);
    approxEqual(resPos.commercialDiscounts, 100);
    approxEqual(resPos.netRevenue, 900);
    approxEqual(resPos.cmv, 400);
    approxEqual(resPos.grossProfit, 500);
    approxEqual(resPos.paymentMethodFees, 31.5);
    approxEqual(resPos.salesCommissions, 45);
    approxEqual(resPos.variableExpenses, 76.5);
    approxEqual(resPos.accruedFixedExpenses, 100);
    approxEqual(resPos.estimatedNetProfit, 323.5); // 500 - 76.5 - 100
    assert.ok(resPos.estimatedNetMarginPercent !== null);
    approxEqual(resPos.estimatedNetMarginPercent!, (323.5 / 900) * 100);
  });

  // 15. Complemento Obrigatório (6 cenários): Independência absoluta entre Despesas Fixas Gerenciais e Contas a Pagar
  await runTest('15. Complemento Obrigatório: Independência total entre Despesas Fixas Gerenciais e Contas a Pagar (zero duplicidade)', async () => {
    const { admin } = setupCleanDatabaseWithUsers();
    const state = Database.getState();
    const initialPayablesLen = state.accountsPayable.length;
    const initialReceivablesLen = state.accountsReceivable.length;
    const initialCashLen = state.cashRegisters.length;
    const initialMovementsLen = state.stockMovements.length;

    // 1) Cadastrar Aluguel R$ 2.000,00 no módulo gerencial de Despesas Fixas
    const aluguelGerencial = Database.createFixedExpense(
      {
        description: 'Aluguel Loja Matriz',
        category: 'aluguel',
        amount: 2000,
        periodicity: 'mensal',
        startDate: '2026-04-01',
        companyId: 'comp-matriz',
      },
      admin
    );
    assert.equal(Database.getState().accountsPayable.length, initialPayablesLen, 'Despesa fixa não pode criar Contas a Pagar');
    assert.equal(Database.getState().accountsReceivable.length, initialReceivablesLen, 'Despesa fixa não pode criar Contas a Receber');
    assert.equal(Database.getState().cashRegisters.length, initialCashLen, 'Despesa fixa não pode alterar Caixa');
    assert.equal(Database.getState().stockMovements.length, initialMovementsLen, 'Despesa fixa não pode alterar Estoque');

    const aprilRange = resolveManagerialPeriodRange({
      mode: 'mes',
      dateIso: '2026-04-30',
      month: 4,
      year: 2026,
      todayIso: '2026-05-05',
    });
    const aprilOrder: Order = {
      id: 'ord-indep-1',
      number: 'NF-8801',
      companyId: 'comp-matriz',
      type: 'venda',
      origin: 'pdv',
      customerName: 'Cliente Matriz',
      userId: 'usr-admin',
      userName: 'Admin',
      items: [
        {
          id: 'item-indep-1',
          productId: 'prod-1',
          productCode: 'P001',
          description: 'Produto A',
          unit: 'UN',
          quantity: 100,
          unitPrice: 100,
          unitCost: 50,
          discountPercent: 0,
          discountValue: 0,
          totalPrice: 10000,
          locationId: 'loc-1',
        },
      ],
      subtotal: 10000,
      discountTotal: 0,
      total: 10000,
      paymentMethod: 'dinheiro',
      status: 'faturado',
      createdAt: '2026-04-10T10:00:00.000Z',
    } as unknown as Order;

    const resultBeforePayable = calculateManagerialOperatingResult({
      orders: [aprilOrder],
      salesReturns: [],
      products: state.products,
      paymentMethods: state.paymentMethods || [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: Database.getFixedExpenses(undefined, admin),
      companyFilter: 'comp-matriz',
      range: aprilRange,
    });
    // Fat. Líq. 10.000 - CMV 5.000 - Comissão 5% (500) - Aluguel 2.000 = 2.500
    approxEqual(resultBeforePayable.salesCommissions, 500);
    approxEqual(resultBeforePayable.accruedFixedExpenses, 2000);
    approxEqual(resultBeforePayable.estimatedNetProfit, 2500);

    // 2) Lançar a MESMA despesa (Aluguel R$ 2.000,00) em Contas a Pagar
    const payableId = 'ap-aluguel-abr-2026';
    Database.getState().accountsPayable.push({
      id: payableId,
      companyId: 'comp-matriz',
      supplierName: 'Imobiliária Central',
      description: 'Aluguel Loja Matriz — Abr/2026',
      docNumber: 'ALU-0426',
      category: 'aluguel',
      installmentNumber: 1,
      totalInstallments: 1,
      issueDate: '2026-04-01',
      dueDate: '2026-04-10',
      originalValue: 2000,
      discount: 0,
      addition: 0,
      paidValue: 0,
      balance: 2000,
      status: 'aberto',
      payments: [],
    });

    const resultAfterPayableCreated = calculateManagerialOperatingResult({
      orders: [aprilOrder],
      salesReturns: [],
      products: state.products,
      paymentMethods: state.paymentMethods || [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: Database.getFixedExpenses(undefined, admin),
      companyFilter: 'comp-matriz',
      range: aprilRange,
    });
    approxEqual(
      resultAfterPayableCreated.estimatedNetProfit,
      resultBeforePayable.estimatedNetProfit,
      1e-6,
      'Lançar o mesmo Aluguel em Contas a Pagar JAMAIS pode descontar em duplicidade'
    );

    // 3) Efetuar baixa/pagamento do título de Aluguel em Contas a Pagar
    const apRecord = Database.getState().accountsPayable.find((ap) => ap.id === payableId)!;
    apRecord.paidValue = 2000;
    apRecord.balance = 0;
    apRecord.status = 'pago';
    apRecord.payments.push({ date: '2026-04-10', amount: 2000, method: 'PIX', userId: 'usr-admin' });

    const resultAfterPayablePaid = calculateManagerialOperatingResult({
      orders: [aprilOrder],
      salesReturns: [],
      products: state.products,
      paymentMethods: state.paymentMethods || [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: Database.getFixedExpenses(undefined, admin),
      companyFilter: 'comp-matriz',
      range: aprilRange,
    });
    approxEqual(
      resultAfterPayablePaid.estimatedNetProfit,
      2500,
      1e-6,
      'Pagar/baixar Contas a Pagar JAMAIS pode gerar segunda dedução no Lucro Líquido Estimado'
    );

    // 4) Editar valor no cadastro de Despesas Fixas Gerenciais -> Contas a Pagar permanece intacto
    Database.updateFixedExpense(
      aluguelGerencial.id,
      {
        amount: 2600,
        valueChangeEffectiveFrom: '2026-04-16',
        valueChangeNote: 'Reajuste contratual',
      },
      admin
    );
    const apAfterFixedEdit = Database.getState().accountsPayable.find((ap) => ap.id === payableId)!;
    assert.equal(apAfterFixedEdit.originalValue, 2000, 'Editar despesa fixa gerencial não pode alterar valor em Contas a Pagar');
    assert.equal(apAfterFixedEdit.paidValue, 2000);
    assert.equal(apAfterFixedEdit.status, 'pago');

    // 5) Cancelar/alterar título em Contas a Pagar -> Despesa Fixa Gerencial permanece intacta
    apAfterFixedEdit.status = 'cancelado';
    apAfterFixedEdit.originalValue = 9999;
    const fixedAfterApEdit = Database.getFixedExpenses(undefined, admin).find((e) => e.id === aluguelGerencial.id)!;
    assert.equal(fixedAfterApEdit.amount, 2600, 'Alterar Contas a Pagar não pode alterar Despesa Fixa Gerencial');
    assert.equal(fixedAfterApEdit.status, 'ativo');

    // 6) Conferência exata da competência (15 dias a 2000/30 + 15 dias a 2600/30 = 1000 + 1300 = 2300)
    const resultAfterReajuste = calculateManagerialOperatingResult({
      orders: [aprilOrder],
      salesReturns: [],
      products: state.products,
      paymentMethods: state.paymentMethods || [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: Database.getFixedExpenses(undefined, admin),
      companyFilter: 'comp-matriz',
      range: aprilRange,
    });
    approxEqual(resultAfterReajuste.accruedFixedExpenses, 2300);
    approxEqual(resultAfterReajuste.estimatedNetProfit, 2200); // 10000 - 5000 - 500 - 2300
  });

  // 16. Resumo agregado anônimo de despesas fixas (paridade matemática 100% sem vazamento de itens)
  await runTest('16. Resumo agregado anônimo mantém precisão integral (28/29/30/31 dias, histórico e inativação) sem expor itens', async () => {
    const { admin, gerente } = setupCleanDatabaseWithUsers();
    const exp1 = Database.createFixedExpense(
      {
        description: 'Salário Diretoria Confidencial',
        category: 'salarios_encargos',
        amount: 6000,
        periodicity: 'mensal',
        startDate: '2024-02-01', // ano bissexto (29 dias)
        companyId: 'comp-matriz',
      },
      admin
    );
    Database.updateFixedExpense(
      exp1.id,
      { amount: 7500, valueChangeEffectiveFrom: '2024-02-15' },
      admin
    );
    Database.createFixedExpense(
      {
        description: 'Seguro Anual Loja',
        category: 'seguros',
        amount: 2400, // 200/mês
        periodicity: 'anual',
        startDate: '2024-02-01',
        companyId: 'comp-matriz',
      },
      admin
    );

    const allExpenses = Database.getFixedExpenses(undefined, admin);
    const segments = buildAnonymousFixedExpenseAccrualSummary(allExpenses);

    // Zero vazamento de descrições, categorias ou valores individuais
    const serialized = JSON.stringify(segments);
    assert.ok(!serialized.includes('Salário'), 'Resumo anônimo não pode conter descrições');
    assert.ok(!serialized.includes('salarios_encargos'), 'Resumo anônimo não pode conter categorias');
    assert.ok(!serialized.includes('Seguro'), 'Resumo anônimo não pode conter nomes de despesas');

    // Igualdade matemática exata em Fevereiro bissexto (29 dias)
    const febRange = resolveManagerialPeriodRange({
      mode: 'mes',
      dateIso: '2024-02-29',
      month: 2,
      year: 2024,
      todayIso: '2024-03-05',
    });
    const state = Database.getState();
    const adminResult = calculateManagerialOperatingResult({
      orders: [],
      salesReturns: [],
      products: state.products,
      paymentMethods: [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: allExpenses,
      companyFilter: 'comp-matriz',
      range: febRange,
    });
    const authorizedNonAdminResult = calculateManagerialOperatingResult({
      orders: [],
      salesReturns: [],
      products: state.products,
      paymentMethods: [],
      users: state.users,
      companies: state.companies,
      fixedExpenses: [], // Não-admin nunca recebe fixedExpenses
      fixedExpenseSummarySegments: segments,
      companyFilter: 'comp-matriz',
      range: febRange,
    });
    approxEqual(authorizedNonAdminResult.accruedFixedExpenses, adminResult.accruedFixedExpenses);
    approxEqual(authorizedNonAdminResult.estimatedNetProfit, adminResult.estimatedNetProfit);

    // Gerente sem autorização NÃO recebe o resumo agregado; com autorização recebe resumo mas continua sem fixedExpenses
    assert.deepEqual(Database.getFixedExpenseAccrualSummary(gerente), []);
    Database.updateUserInterfaceVisibility(gerente.id, { canViewEstimatedNetProfit: true }, admin);
    const updatedGerente = Database.getState().users.find((u) => u.id === gerente.id)!;
    assert.ok(Database.getFixedExpenseAccrualSummary(updatedGerente).length > 0);
    assert.deepEqual(Database.getFixedExpenses(undefined, updatedGerente), [], 'Não-admin autorizado no Dashboard continua 100% bloqueado nos Relatórios Gerenciais');
  });

  // 17. Controle Administrativo de Visibilidade: VISUALIZAR BOTÃO DASHBOARD
  await runTest('17. Controle Administrativo: VISUALIZAR BOTÃO DASHBOARD (ocultação, bloqueio de acesso direto e restauração)', async () => {
    const { admin, gerente, financeiro } = setupCleanDatabaseWithUsers();

    // Por padrão, Gerente e Financeiro têm Dashboard habilitado
    assert.equal(Database.isDashboardButtonEnabledForUser(gerente), true);
    assert.equal(Database.getDefaultModuleForCurrentUser(gerente), 'dashboard');

    // Não-admin não pode alterar visibilidade de interface
    const deniedRes = Database.updateUserInterfaceVisibility(
      financeiro.id,
      { showDashboardButton: false },
      gerente
    );
    assert.equal(deniedRes.success, false);

    // Admin desabilita VISUALIZAR BOTÃO DASHBOARD para o Gerente
    const disableRes = Database.updateUserInterfaceVisibility(
      gerente.id,
      { showDashboardButton: false },
      admin
    );
    assert.equal(disableRes.success, true);

    const gerenteDisabled = Database.getState().users.find((u) => u.id === gerente.id)!;
    Database.getState().currentUserId = gerenteDisabled.id;

    assert.equal(Database.isDashboardButtonEnabledForUser(gerenteDisabled), false);
    assert.equal(Database.isMenuSectionAllowedForCurrentUser('inicio'), false);
    assert.equal(Database.isSubItemAllowedForCurrentUser('dashboard'), false);
    const fallbackMod = Database.getDefaultModuleForCurrentUser(gerenteDisabled);
    assert.notEqual(fallbackMod, 'dashboard', 'Tela inicial não pode ser dashboard quando desabilitado');
    // Outras permissões operacionais permanecem intactas!
    assert.equal(Database.isSubItemAllowedForCurrentUser('products'), true);
    assert.equal(Database.isSubItemAllowedForCurrentUser('customers'), true);

    // Admin reabilita VISUALIZAR BOTÃO DASHBOARD -> comportamento anterior restaurado
    const enableRes = Database.updateUserInterfaceVisibility(
      gerente.id,
      { showDashboardButton: true },
      admin
    );
    assert.equal(enableRes.success, true);
    const gerenteReenabled = Database.getState().users.find((u) => u.id === gerente.id)!;
    assert.equal(Database.isDashboardButtonEnabledForUser(gerenteReenabled), true);
    assert.equal(Database.getDefaultModuleForCurrentUser(gerenteReenabled), 'dashboard');

    // Master Admin protegido nunca fica bloqueado do Dashboard
    Database.updateUserInterfaceVisibility(admin.id, { showDashboardButton: false }, admin);
    const masterAdminAfter = Database.getState().users.find((u) => u.id === admin.id)!;
    assert.equal(Database.isDashboardButtonEnabledForUser(masterAdminAfter), true);

    // Auditoria estática dos pontos de navegação e guarda de URL/rota
    const sidebarText = fs.readFileSync(path.resolve(process.cwd(), 'src/components/layout/Sidebar.tsx'), 'utf-8');
    const cmdText = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/CommandPaletteModal.tsx'), 'utf-8');
    const shortcutsText = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/GlobalShortcutsModal.tsx'), 'utf-8');
    const appText = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
    const dashText = fs.readFileSync(path.resolve(process.cwd(), 'src/components/dashboard/DashboardView.tsx'), 'utf-8');

    assert.ok(sidebarText.includes('isDashboardButtonEnabledForUser'));
    assert.ok(cmdText.includes('isDashboardButtonEnabledForUser'));
    assert.ok(shortcutsText.includes('isDashboardButtonEnabledForUser'));
    assert.ok(appText.includes('enforceDashboardUrlGuard'));
    assert.ok(appText.includes("targetModule === 'dashboard' && !Database.isDashboardButtonEnabledForUser()"));
    assert.ok(dashText.includes('!Database.isDashboardButtonEnabledForUser(currentUser)'));
  });

  // 18. Controle Administrativo: VISUALIZAR LUCRO LÍQUIDO ESTIMADO + Precedência sobre Preferência Pessoal
  await runTest('18. Controle Administrativo: VISUALIZAR LUCRO LÍQUIDO ESTIMADO prevalece sobre preferência pessoal do usuário', async () => {
    const { admin, gerente } = setupCleanDatabaseWithUsers();

    // Por padrão, Gerente NÃO tem autorização administrativa para Lucro Líquido Estimado
    assert.equal(Database.isEstimatedNetProfitAuthorizedForUser(gerente), false);
    // Mesmo que a preferência pessoal do Gerente seja EXIBIR, autorização administrativa prevalece!
    Database.setShowEstimatedNetProfitOnDashboard(true, gerente);
    assert.equal(Database.getShowEstimatedNetProfitOnDashboard(gerente), true);
    assert.equal(
      Database.shouldShowEstimatedNetProfitOnDashboard(gerente),
      false,
      'Autorização administrativa desabilitada SEMPRE deve prevalecer sobre preferência pessoal Exibir'
    );

    // Admin habilita VISUALIZAR LUCRO LÍQUIDO ESTIMADO para o Gerente
    Database.updateUserInterfaceVisibility(gerente.id, { canViewEstimatedNetProfit: true }, admin);
    const gerenteAuth = Database.getState().users.find((u) => u.id === gerente.id)!;
    assert.equal(Database.isEstimatedNetProfitAuthorizedForUser(gerenteAuth), true);
    assert.equal(Database.shouldShowEstimatedNetProfitOnDashboard(gerenteAuth), true, 'Autorizado + preferência Exibir => visível');

    // Gerente oculta em sua preferência pessoal => oculta somente o Lucro Líquido Estimado (Faturamento Bruto preservado)
    Database.setShowEstimatedNetProfitOnDashboard(false, gerenteAuth);
    assert.equal(Database.shouldShowEstimatedNetProfitOnDashboard(gerenteAuth), false);
    assert.equal(Database.shouldShowEstimatedNetProfitOnDashboard(admin), true, 'Preferência do gerente não afeta Admin');

    // Gerente reativa preferência pessoal => volta a exibir
    Database.setShowEstimatedNetProfitOnDashboard(true, gerenteAuth);
    assert.equal(Database.shouldShowEstimatedNetProfitOnDashboard(gerenteAuth), true);

    // Admin revoga autorização => imediatamente bloqueado novamente, mesmo com preferência Exibir salva
    Database.updateUserInterfaceVisibility(gerente.id, { canViewEstimatedNetProfit: false }, admin);
    const gerenteRevoked = Database.getState().users.find((u) => u.id === gerente.id)!;
    assert.equal(Database.shouldShowEstimatedNetProfitOnDashboard(gerenteRevoked), false);
  });

  // 19. Persistência pós-logout/login, sincronização, Backup ZIP (37 coleções) e regras Firestore
  await runTest('19. Persistência de visibilidade/preferências em reload, sync, perfil /users, Backup ZIP e firestore.rules', async () => {
    const { admin, gerente } = setupCleanDatabaseWithUsers();

    // Configura visibilidade extensível + preferência pessoal
    Database.updateUserInterfaceVisibility(
      gerente.id,
      {
        showDashboardButton: false,
        canViewEstimatedNetProfit: true,
        resources: { futureWidgetAlpha: false },
      },
      admin
    );
    const updatedGerente = Database.getState().users.find((u) => u.id === gerente.id)!;
    Database.setShowEstimatedNetProfitOnDashboard(false, updatedGerente);

    // Simula recarga completa do localStorage (logout/login + refresh)
    Database.logout({ skipAuditLog: true });
    (Database as any).state = null;
    Database.load();
    const reloadedGerente = Database.getState().users.find((u) => u.id === gerente.id)!;
    assert.equal(reloadedGerente.interfaceVisibility?.showDashboardButton, false);
    assert.equal(reloadedGerente.interfaceVisibility?.canViewEstimatedNetProfit, true);
    assert.equal(reloadedGerente.interfaceVisibility?.resources?.futureWidgetAlpha, false);
    assert.equal(Database.getShowEstimatedNetProfitOnDashboard(reloadedGerente), false);

    // Payload de perfil /users/{uid} contém interfaceVisibility válido
    const profilePayload = buildUserProfilePayload(
      'uid-gerente-001',
      reloadedGerente,
      'gerente@gmail.com'
    );
    assert.equal(profilePayload.interfaceVisibility?.showDashboardButton, false);
    assert.equal(profilePayload.interfaceVisibility?.canViewEstimatedNetProfit, true);

    // Payload /erp_sync inclui interfaceVisibility em state.users mas NUNCA vaza fixedExpenseAccrualSummary
    const syncPayload = prepareErpSyncPayload({
      rawState: Database.getState(),
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin',
      isCurrentAdmin: true,
      overwriteAll: true,
      lastRemoteUsersSnapshot: null,
      lastRemoteRegisteredCompanyIds: null,
    });
    assert.ok(!('fixedExpenseAccrualSummary' in syncPayload.payload.state));
    const syncedGerente = syncPayload.payload.state.users.find((u: any) => u.id === gerente.id);
    assert.equal(syncedGerente?.interfaceVisibility?.showDashboardButton, false);
    assert.equal(syncedGerente?.interfaceVisibility?.canViewEstimatedNetProfit, true);

    // Backup ZIP preserva exatamente 37 coleções oficiais e não vaza fixedExpenseAccrualSummary
    assert.equal(COLLECTION_EXPORT_MAP.length, 37);
    const zipRes = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: Database.getState(),
      userOverride: admin,
    });
    const zipFiles = await readZipFiles(zipRes.zipBlob);
    const backedUpGerente = zipFiles['Backup_GestaoFacil/usuarios.json'].find((u: any) => u.id === gerente.id);
    assert.equal(backedUpGerente?.interfaceVisibility?.showDashboardButton, false);
    assert.equal(backedUpGerente?.interfaceVisibility?.canViewEstimatedNetProfit, true);
    const extraFile = zipFiles['Backup_GestaoFacil/colecoes_adicionais.json'];
    assert.ok(!extraFile || !JSON.stringify(extraFile).includes('fixedExpenseAccrualSummary'));

    // Auditoria estática das regras Firestore e Blueprint
    const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf-8');
    assert.ok(rulesText.includes('function isValidInterfaceVisibility'));
    assert.ok(rulesText.includes('match /managerial_fixed_expense_summaries/{companyId}'));
    assert.ok(rulesText.includes('isAuthorizedForEstimatedNetProfitSummary()'));
    const bpText = fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf-8');
    assert.ok(bpText.includes('/managerial_fixed_expense_summaries/{companyId}'));
    assert.ok(bpText.includes('"interfaceVisibility"'));
  });

  // 20. Regressão pontual: Dezembro/2026 (31 dias, 10 dias decorridos) acumula 10 dias (R$ 525,81) e padrão de início é 1º dia do mês
  await runTest('20. Dezembro/2026 acumula 10 dias decorridos (~R$ 525,81), ajuste de início sincroniza histórico/resumo e UI usa 1º dia do mês', () => {
    const { admin } = setupCleanDatabaseWithUsers();

    // Cenário real: total mensal R$ 1.630,00 em Dez/2026 (31 dias -> diária R$ 52,580645...)
    // 1) Despesa cadastrada inicialmente em 10/12/2026 (comportamento antigo) apropria apenas 1 dia (R$ 52,58)
    const exp = Database.createFixedExpense(
      {
        description: 'Despesas Fixas Mensais',
        category: 'aluguel',
        amount: 1630,
        periodicity: 'mensal',
        startDate: '2026-12-10',
        companyId: 'comp-matriz',
      },
      admin
    );

    const dec10Range = resolveManagerialPeriodRange({
      mode: 'mes',
      dateIso: '2026-12-10',
      month: 12,
      year: 2026,
      todayIso: '2026-12-10',
    });
    assert.equal(dec10Range.startDate, '2026-12-01');
    assert.equal(dec10Range.endDate, '2026-12-10');
    assert.equal(dec10Range.daysCount, 10);
    assert.equal(dec10Range.isPartialCurrentMonth, true);

    const beforeAlign = calculateManagerialOperatingResult({
      range: dec10Range,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: Database.getFixedExpenses(undefined, admin),
    });
    approxEqual(beforeAlign.accruedFixedExpenses, 1630 / 31, 1e-6, 'Com início em 10/12, apropria apenas 1 dia');
    assert.equal(beforeAlign.byExpense[0].activeDaysInPeriod, 1);

    // 2) Simula reajuste futuro (cria 2ª entrada de histórico) e depois recua startDate para 01/12/2026
    Database.updateFixedExpense(
      exp.id,
      { amount: 1700, valueChangeEffectiveFrom: '2026-12-15', valueChangeNote: 'Reajuste futuro' },
      admin
    );
    Database.updateFixedExpense(exp.id, { startDate: '2026-12-01' }, admin);

    const alignedExpenses = Database.getFixedExpenses(undefined, admin);
    assert.equal(alignedExpenses[0].startDate, '2026-12-01');
    assert.equal(alignedExpenses[0].valueHistory[0].effectiveFrom, '2026-12-01');
    assert.equal(alignedExpenses[0].valueHistory[1].effectiveFrom, '2026-12-15');

    const afterAlign = calculateManagerialOperatingResult({
      range: dec10Range,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: alignedExpenses,
    });
    approxEqual(
      afterAlign.accruedFixedExpenses,
      (1630 / 31) * 10,
      1e-6,
      'Com início em 01/12/2026, deve acumular exatamente os 10 dias decorridos (~R$ 525,81)'
    );
    assert.equal(Number(afterAlign.accruedFixedExpenses.toFixed(2)), 525.81);
    assert.equal(afterAlign.byExpense[0].activeDaysInPeriod, 10);
    approxEqual(afterAlign.fixedExpensesDailyAverage, 1630 / 31, 1e-6);

    // 3) Resumo anônimo usado no Dashboard deve acompanhar exatamente o mesmo valor acumulado (R$ 525,81)
    const summarySegments = Database.getState().fixedExpenseAccrualSummary || [];
    const fromSummary = calculateManagerialOperatingResult({
      range: dec10Range,
      companyFilter: 'comp-matriz',
      companies: Database.getState().companies,
      orders: [],
      products: [],
      salesReturns: [],
      paymentMethods: [],
      users: [],
      fixedExpenses: [],
      fixedExpenseSummarySegments: summarySegments,
    });
    approxEqual(fromSummary.accruedFixedExpenses, afterAlign.accruedFixedExpenses, 1e-6);

    // 4) UI de Análise de Resultado deve padronizar startDate no 1º dia do mês e oferecer ajuste de despesas com início parcial
    const viewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/reports/ManagerialResultAnalysisView.tsx'),
      'utf-8'
    );
    assert.ok(viewSrc.includes('function getFirstDayOfMonthIso'), 'Helper getFirstDayOfMonthIso deve existir');
    assert.ok(
      viewSrc.includes('startDate: getFirstDayOfMonthIso(referenceMonth || todayIso)'),
      'Modal de criação deve padronizar Data de Início para o 1º dia do mês'
    );
    assert.ok(
      viewSrc.includes('handleAlignMidPeriodStartDates'),
      'Painel deve oferecer ajuste rápido para despesas existentes com Data de Início no meio do período'
    );
  });

  console.log('\n🎉 Todos os 20 blocos de teste (Lucro Líquido Estimado, Independência de Contas a Pagar, Visibilidade Administrativa, Apropriação Acumulada, Sync, Backup e Regras) passaram com sucesso!');
}

main().catch((err) => {
  console.error('❌ Falha nos testes:', err);
  process.exit(1);
});
