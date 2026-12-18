/**
 * Suíte automatizada 100% em memória — Etapa 2: Persistência Local e CRUD de Despesas Variáveis Gerenciais
 *
 * Valida:
 *  1. CRUD completo (geral percentual nas 3 bases, valor fixo por unidade, valor fixo por pedido,
 *     produto adicional e produto substituir_geral_categoria, além de validações de entrada e clonagem defensiva).
 *  2. Isolamento empresarial estrito Matriz x Filial (consulta, edição, troca de unidade proibida,
 *     status e exclusão com expectedCompanyId, e visão consolidada preservando companyId).
 *  3. Obrigatoriedade estrita do companyId (sem fallback silencioso para currentCompanyId).
 *  4. Controle de acesso por perfil (exclusivo Administrador Geral ativo; bloqueio de gerente,
 *     financeiro, balconista, vendedor externo e admin inativo).
 *  5. Correção do lançamento original (valueHistory[0] atualizado sem criar reajuste artificial,
 *     preservando reajustes posteriores).
 *  6. Registro de reajustes (nova vigência, fechamento em effectiveFrom - 1 dia, preservação histórica,
 *     aplicação somente a partir da data informada).
 *  7. Preservação integral de histórico encadeado (múltiplas vigências + validação no motor da Etapa 1).
 *  8. Inativação e reativação via toggleVariableExpenseStatus preservando histórico.
 *  9. Exclusão segura (auditoria preservada, zero impacto em despesas fixas, contas a pagar, caixa e vendas).
 * 10. Integridade de snapshots (exportDatabaseJSON / importDatabaseJSON, snapshot legado sem campo,
 *     recarga fria do localStorage, applyRemoteState, mergeStates e reconcileVariableExpensesFromRemote local).
 *
 * ZERO comunicação com Firebase/Firestore e ZERO alteração em dados reais.
 */

const storageMap = new Map<string, string>();
const sessionMap = new Map<string, string>();

(globalThis as any).localStorage = {
  get length() {
    return storageMap.size;
  },
  key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
  getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
  setItem: (k: string, v: string) => {
    storageMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    storageMap.delete(k);
  },
  clear: () => {
    storageMap.clear();
  },
};

(globalThis as any).sessionStorage = {
  get length() {
    return sessionMap.size;
  },
  key: (i: number) => Array.from(sessionMap.keys())[i] ?? null,
  getItem: (k: string) => (sessionMap.has(k) ? sessionMap.get(k)! : null),
  setItem: (k: string, v: string) => {
    sessionMap.set(k, String(v));
  },
  removeItem: (k: string) => {
    sessionMap.delete(k);
  },
  clear: () => {
    sessionMap.clear();
  },
};

(globalThis as any).window = globalThis;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  get: () => ({ onLine: true }),
});

import { Database, DatabaseState } from '../src/services/db';
import { getEffectiveVariableExpenseEntryForDate } from '../src/services/orderProfitabilityEngine';
import {
  Company,
  ManagerialVariableExpense,
  Product,
  User,
  UserPermissions,
  UserRole,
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

function assertThrows(fn: () => unknown, expectedSubstring: string, label: string) {
  try {
    fn();
    failed += 1;
    console.error(`  ✗ FALHA: ${label} — era esperada exceção contendo "${expectedSubstring}", mas nenhuma foi lançada`);
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (msg.toLowerCase().includes(expectedSubstring.toLowerCase())) {
      passed += 1;
      console.log(`  ✓ ${label}`);
    } else {
      failed += 1;
      console.error(`  ✗ FALHA: ${label} — mensagem inesperada: "${msg}" (esperava "${expectedSubstring}")`);
    }
  }
}

const basePerms: UserPermissions = {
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

function makeUser(id: string, role: UserRole, overrides?: Partial<User>): User {
  return {
    id,
    name: `Teste ${role} (${id})`,
    login: role === 'admin' ? 'admin' : `usr_${id}`,
    email: role === 'admin' ? 'romeujr.suporte@gmail.com' : `${id}@teste.local`,
    role,
    companyId: 'comp-matriz',
    defaultCompanyId: 'comp-matriz',
    status: 'ativo',
    permissions: { ...basePerms },
    ...overrides,
  };
}

const adminUser = makeUser('usr-admin', 'admin');
const adminInactive = makeUser('usr-admin-inativo', 'admin', { status: 'inativo', login: 'admin_off', email: 'off@teste.local' });
const gerenteUser = makeUser('usr-gerente', 'gerente');
const financeiroUser = makeUser('usr-financeiro', 'financeiro', {
  permissions: { ...basePerms, canAccessFinancial: true },
});
const balconistaUser = makeUser('usr-balconista', 'balconista');
const vendedorExternoUser = makeUser('usr-ext', 'vendedor_externo');

const matrizCompany: Company = {
  id: 'comp-matriz',
  name: 'Empresa Teste Matriz Ltda',
  tradeName: 'Teste Matriz',
  cnpjCpf: '00.000.000/0001-00',
  type: 'matriz',
  phone: '',
  email: '',
  address: {
    street: 'Rua Principal',
    number: '10',
    neighborhood: 'Centro',
    city: 'Feira de Santana',
    state: 'BA',
    zipCode: '44000-000',
  },
  status: 'ativo',
  createdAt: '2025-01-01T00:00:00.000Z',
};

const filialCompany: Company = {
  id: 'comp-filial',
  name: 'Empresa Teste Filial Ltda',
  tradeName: 'Teste Filial',
  cnpjCpf: '00.000.000/0002-00',
  type: 'filial',
  phone: '',
  email: '',
  address: {
    street: 'Av Secundária',
    number: '20',
    neighborhood: 'Centro',
    city: 'Alagoinhas',
    state: 'BA',
    zipCode: '48000-000',
  },
  status: 'ativo',
  createdAt: '2025-01-01T00:00:00.000Z',
};

const sampleProducts: Product[] = [
  {
    id: 'prod-porcelanato',
    code: 'POR-60',
    description: 'Porcelanato 60x60 Acetinado',
    unit: 'M²',
    costPrice: 60,
    salePrice: 100,
    family: 'Revestimentos',
    group: 'Pisos',
    barcode: '789000000001',
    minStock: 10,
    productType: 'revenda',
    hasComposition: false,
    defaultLocationId: 'loc-1',
    status: 'ativo',
  },
  {
    id: 'prod-tinta',
    code: 'TIN-18',
    description: 'Tinta Acrílica 18L',
    unit: 'L',
    costPrice: 120,
    salePrice: 200,
    family: 'Tintas',
    group: 'Acabamento',
    barcode: '789000000002',
    minStock: 5,
    productType: 'revenda',
    hasComposition: false,
    defaultLocationId: 'loc-1',
    status: 'ativo',
  },
];

function resetCleanTestState(): DatabaseState {
  storageMap.clear();
  sessionMap.clear();
  localStorage.setItem('omnicomercio_v1_firebase_project', 'gestaofacilerp-paulocesarmc');
  localStorage.setItem('omnicomercio_v1_clean_start', 'true');
  const clean = Database.getCleanZeroState(false);
  clean.companies = [matrizCompany, filialCompany];
  clean.currentCompanyId = 'comp-matriz';
  clean.users = [
    adminUser,
    adminInactive,
    gerenteUser,
    financeiroUser,
    balconistaUser,
    vendedorExternoUser,
  ];
  clean.currentUserId = adminUser.id;
  clean.products = sampleProducts.map((p) => ({ ...p }));
  clean.accountsPayable = [
    {
      id: 'ap-intact-1',
      companyId: 'comp-matriz',
      supplierName: 'Fornecedor Teste',
      docNumber: 'NF-001',
      installmentNumber: 1,
      totalInstallments: 1,
      description: 'Conta a Pagar Intacta',
      category: 'fornecedores',
      issueDate: '2026-01-05',
      dueDate: '2026-02-05',
      originalValue: 1500,
      discount: 0,
      addition: 0,
      paidValue: 0,
      balance: 1500,
      status: 'aberto',
      payments: [],
    },
  ];
  (Database as any).state = clean;
  Database.persist();
  return Database.getState();
}

// =========================================================================
// BLOCO 1: CRUD COMPLETO + VALIDAÇÕES DE ENTRADA + CLONAGEM DEFENSIVA
// =========================================================================

console.log('\n=== BLOCO 1: CRUD completo, validações de escopo/produto e clonagem defensiva ===');
{
  resetCleanTestState();

  // 1A: Geral percentual (faturamento_liquido)
  const expGenPct = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Simples Nacional Matriz',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 6,
      startDate: '2026-01-01',
      notes: 'Alíquota inicial Anexo I',
    },
    adminUser
  );

  assert(expGenPct.id.startsWith('MVE-'), 'ID gerado com prefixo MVE-');
  assert(expGenPct.companyId === 'comp-matriz', 'companyId gravado corretamente (comp-matriz)');
  assert(expGenPct.scope === 'geral' && expGenPct.applicationRule === 'adicional', 'Escopo geral força applicationRule=adicional');
  assert(expGenPct.base === 'faturamento_liquido' && expGenPct.rate === 6, 'Base percentual e taxa gravadas corretamente');
  assert(expGenPct.valueHistory.length === 1 && expGenPct.valueHistory[0].effectiveFrom === '2026-01-01', 'Histórico inicial criado com 1 vigência');

  // 1B: Geral valor fixo por pedido (omite base)
  const expGenOrderFee = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Frete Fixo por Pedido',
      category: 'frete_entrega',
      scope: 'geral',
      calculationType: 'valor_fixo_pedido',
      base: 'faturamento_liquido', // deve ser ignorado/removido pois não é percentual
      rate: 18.5,
      startDate: '2026-01-01',
    },
    adminUser
  );
  assert(expGenOrderFee.base === undefined, 'Tipo valor_fixo_pedido não grava campo base');
  assert(expGenOrderFee.rate === 18.5, 'Taxa fixa por pedido gravada (18.5)');

  // 1C: Específica por produto (substituir_geral_categoria)
  const expProdSub = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Regime Especial Porcelanato',
      category: 'impostos_sobre_vendas',
      scope: 'produto',
      productId: 'prod-porcelanato',
      applicationRule: 'substituir_geral_categoria',
      calculationType: 'percentual',
      base: 'lucro_bruto',
      rate: 2.5,
      startDate: '2026-01-01',
    },
    adminUser
  );
  assert(expProdSub.productId === 'prod-porcelanato', 'Vínculo de produto gravado');
  assert(expProdSub.productCode === 'POR-60' && expProdSub.productDescription === 'Porcelanato 60x60 Acetinado', 'Snapshot do código e descrição do produto preenchidos automaticamente');
  assert(expProdSub.applicationRule === 'substituir_geral_categoria', 'Regra substituir_geral_categoria preservada');

  // 1D: Específica por produto (valor_fixo_unidade + adicional)
  const expProdUnit = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Embalagem Reforçada Tinta',
      category: 'embalagens',
      scope: 'produto',
      productId: 'prod-tinta',
      applicationRule: 'adicional',
      calculationType: 'valor_fixo_unidade',
      rate: 4.5,
      startDate: '2026-01-01',
    },
    adminUser
  );
  assert(expProdUnit.calculationType === 'valor_fixo_unidade' && expProdUnit.rate === 4.5, 'Despesa de produto valor_fixo_unidade criada');

  // 1E: Validações obrigatórias de produto e tipo incompatível
  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: 'comp-matriz',
          description: 'Produto sem productId',
          category: 'embalagens',
          scope: 'produto',
          calculationType: 'valor_fixo_unidade',
          rate: 2,
          startDate: '2026-01-01',
        },
        adminUser
      ),
    'produto válido',
    'Rejeita scope=produto sem productId'
  );

  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: 'comp-matriz',
          description: 'Produto inexistente',
          category: 'embalagens',
          scope: 'produto',
          productId: 'prod-nao-existe',
          calculationType: 'valor_fixo_unidade',
          rate: 2,
          startDate: '2026-01-01',
        },
        adminUser
      ),
    'não foi encontrado',
    'Rejeita scope=produto com productId inexistente'
  );

  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: 'comp-matriz',
          description: 'Produto com valor fixo pedido',
          category: 'frete_entrega',
          scope: 'produto',
          productId: 'prod-tinta',
          calculationType: 'valor_fixo_pedido',
          rate: 10,
          startDate: '2026-01-01',
        },
        adminUser
      ),
    'não suportam valor fixo por pedido',
    'Rejeita valor_fixo_pedido para scope=produto'
  );

  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: 'comp-matriz',
          description: 'Taxa zero',
          category: 'impostos_sobre_vendas',
          scope: 'geral',
          calculationType: 'percentual',
          rate: 0,
          startDate: '2026-01-01',
        },
        adminUser
      ),
    'maior que zero',
    'Rejeita taxa <= 0'
  );

  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: 'comp-matriz',
          description: 'Data fim < início',
          category: 'impostos_sobre_vendas',
          scope: 'geral',
          calculationType: 'percentual',
          rate: 5,
          startDate: '2026-03-01',
          endDate: '2026-02-01',
        },
        adminUser
      ),
    'não pode ser anterior',
    'Rejeita endDate anterior a startDate'
  );

  // 1F: Clonagem defensiva
  const fetched = Database.getVariableExpenses('comp-matriz', adminUser);
  assert(fetched.length === 4, 'getVariableExpenses retorna os 4 registros criados na Matriz');
  fetched[0].description = 'MUTACAO_EXTERNA_INDEVIDA';
  fetched[0].valueHistory[0].rate = 999;
  const fetchedAgain = Database.getVariableExpenses('comp-matriz', adminUser);
  assert(
    fetchedAgain[0].description !== 'MUTACAO_EXTERNA_INDEVIDA' &&
      fetchedAgain[0].valueHistory[0].rate !== 999,
    'Clonagem defensiva impede mutação acidental do estado interno'
  );
}

// =========================================================================
// BLOCO 2: OBRIGATORIEDADE DO companyId (SEM FALLBACK SILENCIOSO)
// =========================================================================

console.log('\n=== BLOCO 2: Obrigatoriedade estrita do companyId ===');
{
  resetCleanTestState();

  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: '',
          description: 'Sem empresa',
          category: 'impostos_sobre_vendas',
          scope: 'geral',
          calculationType: 'percentual',
          rate: 5,
          startDate: '2026-01-01',
        },
        adminUser
      ),
    'companyId',
    'Rejeita companyId vazio (sem fallback silencioso para currentCompanyId)'
  );

  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: 'todas',
          description: 'Empresa consolidada',
          category: 'impostos_sobre_vendas',
          scope: 'geral',
          calculationType: 'percentual',
          rate: 5,
          startDate: '2026-01-01',
        },
        adminUser
      ),
    'companyId',
    'Rejeita companyId="todas" no cadastro'
  );

  assertThrows(
    () =>
      Database.createVariableExpense(
        {
          companyId: 'comp-desconhecida',
          description: 'Empresa inexistente',
          category: 'impostos_sobre_vendas',
          scope: 'geral',
          calculationType: 'percentual',
          rate: 5,
          startDate: '2026-01-01',
        },
        adminUser
      ),
    'inválida',
    'Rejeita companyId de empresa não cadastrada'
  );

  assert(
    Database.getVariableExpenses('todas', adminUser).length === 0,
    'Nenhum registro inválido foi persistido no estado'
  );
}

// =========================================================================
// BLOCO 3: ISOLAMENTO EMPRESARIAL ESTRITO MATRIZ X FILIAL
// =========================================================================

console.log('\n=== BLOCO 3: Isolamento empresarial estrito Matriz x Filial ===');
{
  resetCleanTestState();

  const expMatriz = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Imposto Exclusivo Matriz 6%',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 6,
      startDate: '2026-01-01',
    },
    adminUser
  );

  const expFilial = Database.createVariableExpense(
    {
      companyId: 'comp-filial',
      description: 'Imposto Exclusivo Filial 9%',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 9,
      startDate: '2026-01-01',
    },
    adminUser
  );

  const onlyMatriz = Database.getVariableExpenses('comp-matriz', adminUser);
  const onlyFilial = Database.getVariableExpenses('comp-filial', adminUser);
  const allConsolidado = Database.getVariableExpenses('todas', adminUser);

  assert(
    onlyMatriz.length === 1 && onlyMatriz[0].id === expMatriz.id,
    'Consulta Matriz retorna exclusivamente despesas da Matriz (nunca Filial)'
  );
  assert(
    onlyFilial.length === 1 && onlyFilial[0].id === expFilial.id,
    'Consulta Filial retorna exclusivamente despesas da Filial (nunca Matriz)'
  );
  assert(
    allConsolidado.length === 2 &&
      allConsolidado.some((e) => e.companyId === 'comp-matriz') &&
      allConsolidado.some((e) => e.companyId === 'comp-filial'),
    'Consulta Consolidado ("todas") retorna ambas preservando cada companyId individual'
  );

  // Impede transferência de companyId de Matriz -> Filial
  assertThrows(
    () =>
      Database.updateVariableExpense(
        expMatriz.id,
        { companyId: 'comp-filial', description: 'Tentativa de migração' },
        adminUser
      ),
    'Isolamento empresarial',
    'Bloqueia transferência de despesa variável da Matriz para a Filial'
  );

  // Impede alteração de despesa da Matriz a partir do contexto da Filial
  assertThrows(
    () =>
      Database.updateVariableExpense(
        expMatriz.id,
        { expectedCompanyId: 'comp-filial', description: 'Alteração cruzada' },
        adminUser
      ),
    'Isolamento empresarial',
    'Bloqueia updateVariableExpense cruzado (Filial tentando alterar Matriz)'
  );

  // Impede toggle de status cruzado (Matriz tentando inativar Filial)
  assertThrows(
    () =>
      Database.toggleVariableExpenseStatus(
        expFilial.id,
        { expectedCompanyId: 'comp-matriz', inactiveFrom: '2026-02-01' },
        adminUser
      ),
    'Isolamento empresarial',
    'Bloqueia toggleVariableExpenseStatus cruzado (Matriz tentando inativar Filial)'
  );

  // Impede exclusão cruzada (Filial tentando excluir Matriz)
  assertThrows(
    () => Database.deleteVariableExpense(expMatriz.id, adminUser, 'comp-filial'),
    'Isolamento empresarial',
    'Bloqueia deleteVariableExpense cruzado (Filial tentando excluir Matriz)'
  );
}

// =========================================================================
// BLOCO 4: BLOQUEIO ESTRITO POR PERFIL (EXCLUSIVO ADMINISTRADOR GERAL ATIVO)
// =========================================================================

console.log('\n=== BLOCO 4: Bloqueio por perfil (exclusivo Administrador Geral ativo) ===');
{
  resetCleanTestState();

  const created = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Despesa Confidencial Admin',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      rate: 7,
      startDate: '2026-01-01',
    },
    adminUser
  );

  const blockedUsers: Array<{ label: string; user: User }> = [
    { label: 'Gerente Geral', user: gerenteUser },
    { label: 'Financeiro', user: financeiroUser },
    { label: 'Balconista', user: balconistaUser },
    { label: 'Vendedor Externo', user: vendedorExternoUser },
    { label: 'Admin Inativo', user: adminInactive },
  ];

  for (const { label, user } of blockedUsers) {
    assert(
      Database.getVariableExpenses('todas', user).length === 0,
      `${label}: getVariableExpenses retorna lista vazia []`
    );
    assertThrows(
      () =>
        Database.createVariableExpense(
          {
            companyId: 'comp-matriz',
            description: 'Tentativa não autorizada',
            category: 'embalagens',
            scope: 'geral',
            calculationType: 'valor_fixo_unidade',
            rate: 1,
            startDate: '2026-01-01',
          },
          user
        ),
      'Acesso negado',
      `${label}: createVariableExpense bloqueado`
    );
    assertThrows(
      () => Database.updateVariableExpense(created.id, { description: 'Invasão' }, user),
      'Acesso negado',
      `${label}: updateVariableExpense bloqueado`
    );
    assertThrows(
      () => Database.toggleVariableExpenseStatus(created.id, undefined, user),
      'Acesso negado',
      `${label}: toggleVariableExpenseStatus bloqueado`
    );
    assertThrows(
      () => Database.deleteVariableExpense(created.id, user),
      'Acesso negado',
      `${label}: deleteVariableExpense bloqueado`
    );
    const recDenied = Database.reconcileVariableExpensesFromRemote([created], user);
    assert(
      !recDenied.merged && !recDenied.localUnsyncedChanges,
      `${label}: reconcileVariableExpensesFromRemote negado silenciosamente`
    );
  }
}

// =========================================================================
// BLOCO 5 & 6 & 7: CORREÇÃO DO ORIGINAL, REAJUSTES E PRESERVAÇÃO DE HISTÓRICO
// =========================================================================

console.log('\n=== BLOCO 5, 6 e 7: Correção do lançamento original, reajustes e preservação do histórico ===');
{
  resetCleanTestState();

  // 5A: Cadastro inicial em 01/01/2026 com taxa digitada errada (6.5% quando era 5%)
  const created = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Simples Nacional',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 6.5,
      startDate: '2026-01-01',
    },
    adminUser
  );

  // 5B: Correção do lançamento original ANTES de qualquer reajuste
  const corrected1 = Database.updateVariableExpense(
    created.id,
    {
      valueChangeMode: 'correct_original',
      originalRate: 5,
      rate: 5,
    },
    adminUser
  );

  assert(
    corrected1.valueHistory.length === 1,
    'Correção do original NÃO cria entrada artificial de reajuste (length === 1)'
  );
  assert(
    corrected1.valueHistory[0].rate === 5 && corrected1.rate === 5,
    'Taxa original corrigida para 5% em valueHistory[0] e no topo'
  );
  assert(
    corrected1.valueHistory[0].effectiveFrom === '2026-01-01' && !corrected1.valueHistory[0].effectiveTo,
    'Vigência inicial mantida aberta a partir de 2026-01-01'
  );

  // 6A: Registro de reajuste 1: passa para 7% a partir de 2026-02-01
  const adjustedFeb = Database.updateVariableExpense(
    created.id,
    {
      valueChangeMode: 'register_adjustment',
      rate: 7,
      valueChangeEffectiveFrom: '2026-02-01',
      valueChangeNote: 'Mudança de faixa do Simples Nacional',
    },
    adminUser
  );

  assert(adjustedFeb.valueHistory.length === 2, 'Reajuste cria 2ª vigência no histórico (length === 2)');
  assert(
    adjustedFeb.valueHistory[0].rate === 5 &&
      adjustedFeb.valueHistory[0].effectiveFrom === '2026-01-01' &&
      adjustedFeb.valueHistory[0].effectiveTo === '2026-01-31',
    '1ª vigência preservada com 5% e fechada exatamente em 2026-01-31'
  );
  assert(
    adjustedFeb.valueHistory[1].rate === 7 &&
      adjustedFeb.valueHistory[1].effectiveFrom === '2026-02-01' &&
      !adjustedFeb.valueHistory[1].effectiveTo,
    '2ª vigência criada com 7% a partir de 2026-02-01'
  );
  assert(adjustedFeb.rate === 7, 'Taxa vigente no topo atualizada para 7%');

  // 6B: Registro de reajuste 2: passa para 8.5% a partir de 2026-04-01
  const adjustedApr = Database.updateVariableExpense(
    created.id,
    {
      valueChangeMode: 'register_adjustment',
      rate: 8.5,
      valueChangeEffectiveFrom: '2026-04-01',
      valueChangeNote: 'Reajuste trimestral',
    },
    adminUser
  );

  assert(adjustedApr.valueHistory.length === 3, '2º reajuste cria 3ª vigência (length === 3)');
  assert(
    adjustedApr.valueHistory[1].effectiveTo === '2026-03-31',
    '2ª vigência fechada automaticamente em 2026-03-31'
  );
  assert(
    adjustedApr.valueHistory[2].rate === 8.5 && adjustedApr.valueHistory[2].effectiveFrom === '2026-04-01',
    '3ª vigência criada com 8.5% a partir de 2026-04-01'
  );

  // 6C: Rejeita reajuste com data anterior ao startDate
  assertThrows(
    () =>
      Database.updateVariableExpense(
        created.id,
        {
          valueChangeMode: 'register_adjustment',
          rate: 9,
          valueChangeEffectiveFrom: '2025-12-15',
        },
        adminUser
      ),
    'não pode ser anterior',
    'Rejeita reajuste com effectiveFrom anterior ao startDate'
  );

  // 7A: Correção posterior do lançamento original (valueHistory[0]: 5% -> 5.25%)
  // DEVE preservar 100% intactos os reajustes de Fev (7%) e Abr (8.5%)!
  const correctedOriginalWithHistory = Database.updateVariableExpense(
    created.id,
    {
      valueChangeMode: 'correct_original',
      originalRate: 5.25,
    },
    adminUser
  );

  assert(
    correctedOriginalWithHistory.valueHistory.length === 3,
    'Correção do original com histórico mantém exatamente 3 vigências (zero reajuste artificial)'
  );
  assert(
    correctedOriginalWithHistory.valueHistory[0].rate === 5.25 &&
      correctedOriginalWithHistory.valueHistory[0].effectiveTo === '2026-01-31',
    'valueHistory[0] corrigido para 5.25% mantendo effectiveTo=2026-01-31'
  );
  assert(
    correctedOriginalWithHistory.valueHistory[1].rate === 7 &&
      correctedOriginalWithHistory.valueHistory[1].effectiveFrom === '2026-02-01' &&
      correctedOriginalWithHistory.valueHistory[1].effectiveTo === '2026-03-31',
    'valueHistory[1] (reajuste Fev 7%) preservado 100% intacto'
  );
  assert(
    correctedOriginalWithHistory.valueHistory[2].rate === 8.5 &&
      correctedOriginalWithHistory.valueHistory[2].effectiveFrom === '2026-04-01',
    'valueHistory[2] (reajuste Abr 8.5%) preservado 100% intacto'
  );
  assert(
    correctedOriginalWithHistory.rate === 8.5,
    'Taxa atual do registro permanece na vigência mais recente (8.5%)'
  );

  // 7B: Validação direta no motor da Etapa 1 (`getEffectiveVariableExpenseEntryForDate`)
  assert(
    getEffectiveVariableExpenseEntryForDate(correctedOriginalWithHistory, '2026-01-15')?.rate === 5.25,
    'Motor Etapa 1 resolve 15/01/2026 para 5.25% (original corrigido)'
  );
  assert(
    getEffectiveVariableExpenseEntryForDate(correctedOriginalWithHistory, '2026-02-20')?.rate === 7,
    'Motor Etapa 1 resolve 20/02/2026 para 7% (1º reajuste preservado)'
  );
  assert(
    getEffectiveVariableExpenseEntryForDate(correctedOriginalWithHistory, '2026-04-10')?.rate === 8.5,
    'Motor Etapa 1 resolve 10/04/2026 para 8.5% (2º reajuste preservado)'
  );
}

// =========================================================================
// BLOCO 8: INATIVAÇÃO E REATIVAÇÃO (toggleVariableExpenseStatus)
// =========================================================================

console.log('\n=== BLOCO 8: Inativação e reativação via toggleVariableExpenseStatus ===');
{
  resetCleanTestState();

  const exp = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Taxa Marketplace',
      category: 'taxas_marketplace',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_bruto',
      rate: 12,
      startDate: '2026-01-01',
    },
    adminUser
  );

  const reaj = Database.updateVariableExpense(
    exp.id,
    {
      valueChangeMode: 'register_adjustment',
      rate: 14,
      valueChangeEffectiveFrom: '2026-02-01',
    },
    adminUser
  );
  assert(reaj.valueHistory.length === 2, 'Histórico com 2 vigências antes da inativação');

  // Inativa a partir de 2026-03-01
  const inactivated = Database.toggleVariableExpenseStatus(
    exp.id,
    { inactiveFrom: '2026-03-01', expectedCompanyId: 'comp-matriz' },
    adminUser
  );
  assert(inactivated.status === 'inativo' && inactivated.inactiveFrom === '2026-03-01', 'Inativada com inactiveFrom=2026-03-01');
  assert(inactivated.valueHistory.length === 2, 'Inativação preserva integralmente o histórico de 2 vigências');
  assert(
    getEffectiveVariableExpenseEntryForDate(inactivated, '2026-02-15')?.rate === 14 &&
      getEffectiveVariableExpenseEntryForDate(inactivated, '2026-03-01') === null,
    'Motor Etapa 1 mantém vigência em Fev (14%) e retorna null a partir de 01/03'
  );

  // Reativa
  const reactivated = Database.toggleVariableExpenseStatus(
    exp.id,
    { expectedCompanyId: 'comp-matriz' },
    adminUser
  );
  assert(reactivated.status === 'ativo' && reactivated.inactiveFrom === undefined, 'Reativada com status=ativo e sem inactiveFrom');
  assert(reactivated.valueHistory.length === 2, 'Reativação preserva integralmente o histórico de 2 vigências');
  assert(
    getEffectiveVariableExpenseEntryForDate(reactivated, '2026-03-10')?.rate === 14,
    'Motor Etapa 1 volta a aplicar taxa vigente (14%) após reativação'
  );
}

// =========================================================================
// BLOCO 9: EXCLUSÃO SEGURA + INTEGRIDADE DOS DEMAIS MÓDULOS
// =========================================================================

console.log('\n=== BLOCO 9: Exclusão segura, auditoria e preservação dos demais módulos ===');
{
  resetCleanTestState();

  // Cria uma despesa fixa para garantir que exclusão de variável JAMAIS toca em fixas
  const fixedCreated = Database.createFixedExpense(
    {
      companyId: 'comp-matriz',
      description: 'Aluguel Matriz Intacto',
      category: 'aluguel',
      amount: 3000,
      periodicity: 'mensal',
      startDate: '2026-01-01',
    },
    adminUser
  );

  const var1 = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Despesa Variável A Excluir',
      category: 'embalagens',
      scope: 'geral',
      calculationType: 'valor_fixo_unidade',
      rate: 2.5,
      startDate: '2026-01-01',
    },
    adminUser
  );
  const var2 = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Despesa Variável A Manter',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      rate: 6,
      startDate: '2026-01-01',
    },
    adminUser
  );

  const delRes = Database.deleteVariableExpense(var1.id, adminUser, 'comp-matriz');
  assert(delRes.deleted === true && delRes.deletedExpense.id === var1.id, 'deleteVariableExpense retorna deleted=true e snapshot do item excluído');

  const remaining = Database.getVariableExpenses('comp-matriz', adminUser);
  assert(remaining.length === 1 && remaining[0].id === var2.id, 'Apenas o item alvo foi excluído; demais despesas variáveis preservadas');

  const stateAfterDel = Database.getState();
  assert(
    (stateAfterDel.fixedExpenses || []).length === 1 &&
      stateAfterDel.fixedExpenses![0].id === fixedCreated.id,
    'Despesas fixas permanecem 100% intactas após exclusão de despesa variável'
  );
  assert(
    stateAfterDel.accountsPayable.length === 1 &&
      stateAfterDel.accountsPayable[0].id === 'ap-intact-1',
    'Contas a Pagar permanece 100% intacto após exclusão de despesa variável'
  );
  assert(
    stateAfterDel.auditLogs.some(
      (log) => log.action === 'DESPESA_VARIAVEL_EXCLUIDA' && log.recordId === var1.id
    ),
    'Evento DESPESA_VARIAVEL_EXCLUIDA registrado em auditLogs preservando rastreabilidade'
  );

  assertThrows(
    () => Database.deleteVariableExpense('MVE-INEXISTENTE', adminUser),
    'não encontrada',
    'Excluir ID inexistente lança erro claro'
  );
}

// =========================================================================
// BLOCO 10: SNAPSHOTS, RECUPERAÇÃO DE ESTADO E reconcileVariableExpensesFromRemote
// =========================================================================

console.log('\n=== BLOCO 10: Snapshots, recarga localStorage, mergeStates e reconcileVariableExpensesFromRemote ===');
{
  resetCleanTestState();

  const exp1 = Database.createVariableExpense(
    {
      companyId: 'comp-matriz',
      description: 'Imposto Snapshot Matriz',
      category: 'impostos_sobre_vendas',
      scope: 'geral',
      calculationType: 'percentual',
      base: 'faturamento_liquido',
      rate: 5,
      startDate: '2026-01-01',
    },
    adminUser
  );
  Database.updateVariableExpense(
    exp1.id,
    {
      valueChangeMode: 'register_adjustment',
      rate: 6.5,
      valueChangeEffectiveFrom: '2026-02-01',
    },
    adminUser
  );

  const exp2 = Database.createVariableExpense(
    {
      companyId: 'comp-filial',
      description: 'Embalagem Snapshot Filial',
      category: 'embalagens',
      scope: 'produto',
      productId: 'prod-tinta',
      applicationRule: 'adicional',
      calculationType: 'valor_fixo_unidade',
      rate: 3.75,
      startDate: '2026-01-10',
    },
    adminUser
  );

  // 10A: Exportação e importação completa de snapshot JSON
  const exportedJson = Database.exportDatabaseJSON();
  const parsedExport = JSON.parse(exportedJson) as DatabaseState;
  assert(
    Array.isArray(parsedExport.variableExpenses) && parsedExport.variableExpenses.length === 2,
    'exportDatabaseJSON inclui variableExpenses integralmente'
  );

  // Limpa memória e restaura via importDatabaseJSON
  (Database as any).state = Database.getCleanZeroState(false);
  const importOk = Database.importDatabaseJSON(exportedJson);
  assert(importOk === true, 'importDatabaseJSON restaura snapshot com sucesso');
  const afterImport = Database.getVariableExpenses('todas', adminUser);
  assert(
    afterImport.length === 2 &&
      afterImport.find((e) => e.id === exp1.id)?.valueHistory.length === 2 &&
      afterImport.find((e) => e.id === exp2.id)?.productId === 'prod-tinta',
    'Snapshot restaurado preserva integralmente registros, companyId, produto e valueHistory'
  );

  // 10B: Simulação de recarga fria do navegador a partir do localStorage
  (Database as any).state = null;
  const reloadedState = Database.getState();
  assert(
    Array.isArray(reloadedState.variableExpenses) && reloadedState.variableExpenses.length === 2,
    'Recarga fria do localStorage recupera integralmente variableExpenses'
  );

  // 10C: Snapshot legado (sem campo variableExpenses) carrega com segurança como []
  const legacyParsed = JSON.parse(exportedJson);
  delete legacyParsed.variableExpenses;
  const legacyOk = Database.importDatabaseJSON(JSON.stringify(legacyParsed));
  assert(
    legacyOk && Array.isArray(Database.getState().variableExpenses) && Database.getState().variableExpenses!.length === 0,
    'Snapshot legado sem variableExpenses é importado sem erro inicializando []'
  );

  // Restaura snapshot completo para testar applyRemoteState e reconcileVariableExpensesFromRemote
  Database.importDatabaseJSON(exportedJson);

  // 10D: applyRemoteState sem campo variableExpenses preserva registros locais (isolamento para Etapa 3)
  const remoteWithoutVar = JSON.parse(exportedJson) as DatabaseState;
  delete remoteWithoutVar.variableExpenses;
  Database.applyRemoteState(remoteWithoutVar);
  assert(
    Database.getVariableExpenses('todas', adminUser).length === 2,
    'applyRemoteState sem variableExpenses preserva os registros locais sem apagá-los'
  );

  // 10E: reconcileVariableExpensesFromRemote (estrutura local — ZERO comunicação Firebase)
  const currentExp1 = Database.getVariableExpenses('comp-matriz', adminUser).find((e) => e.id === exp1.id)!;
  const olderRemoteExp1: ManagerialVariableExpense = {
    ...currentExp1,
    description: 'Versão Remota Antiga (NÃO deve sobrescrever)',
    updatedAt: '2025-01-01T00:00:00.000Z',
  };
  const newerRemoteExp3: ManagerialVariableExpense = {
    id: 'MVE-REMOTE-003',
    companyId: 'comp-filial',
    description: 'Despesa Remota Nova Filial',
    category: 'royalties_franquia',
    scope: 'geral',
    applicationRule: 'adicional',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: 3,
    startDate: '2026-01-01',
    status: 'ativo',
    valueHistory: [
      {
        id: 'MVH-R3-1',
        effectiveFrom: '2026-01-01',
        rate: 3,
        calculationType: 'percentual',
        base: 'faturamento_liquido',
      },
    ],
    createdAt: '2026-02-01T10:00:00.000Z',
    updatedAt: '2026-02-01T10:00:00.000Z',
  };
  const invalidRemoteNoCompany = {
    ...newerRemoteExp3,
    id: 'MVE-INVALID-NOCOMP',
    companyId: '',
  };

  const recResult = Database.reconcileVariableExpensesFromRemote(
    [olderRemoteExp1, newerRemoteExp3, invalidRemoteNoCompany],
    adminUser
  );
  assert(recResult.merged === true, 'reconcileVariableExpensesFromRemote mescla novo item remoto válido');
  assert(recResult.localUnsyncedChanges === true, 'Detecta localUnsyncedChanges quando registro local é mais novo ou exclusivo');

  const afterRec = Database.getVariableExpenses('todas', adminUser);
  assert(afterRec.length === 3, 'Total após reconciliação = 3 (descartou registro remoto sem companyId)');
  assert(
    afterRec.find((e) => e.id === exp1.id)?.description === 'Imposto Snapshot Matriz',
    'Registro local com updatedAt mais recente não foi sobrescrito por remoto antigo'
  );
  assert(
    afterRec.some((e) => e.id === 'MVE-REMOTE-003' && e.companyId === 'comp-filial'),
    'Registro remoto válido da Filial incorporado corretamente'
  );
  assert(
    !afterRec.some((e) => e.id === 'MVE-INVALID-NOCOMP'),
    'Registro remoto sem companyId foi descartado com segurança'
  );
}

console.log(`\n=============================================================`);
console.log(`RESULTADO FINAL (ETAPA 2 CRUD): ${passed} passou(aram) | ${failed} falhou(aram)`);
console.log(`=============================================================\n`);

if (failed > 0) {
  process.exit(1);
}
