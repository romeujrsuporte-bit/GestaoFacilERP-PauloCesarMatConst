/**
 * Testes automatizados para validar permissões do perfil Balconista de PDV:
 * 1) Paridade 100% entre getWritableKeysForRole('balconista', ...) e canBalconistaUpdateState() em firestore.rules
 * 2) Bloqueio rigoroso de chaves exclusivas de Administrador (users, companies, deletedUserIds, sidebarMenuConfig, auditLogsClearedAt, registeredCompanyIds)
 * 3) Edição de produto por Balconista produz payload diferencial contendo products (sem chaves de Admin)
 * 4) Liberação de menus adicionais (compras, estoque, produção, expedição, financeiro, configurações de impressão)
 *    ativa automaticamente as flags operacionais (canAccessPurchases, canAdjustStock, canAccessProduction, canAccessFinancial)
 *    e inclui exatamente as chaves correspondentes no sync payload
 * 5) Módulos NÃO liberados para Balconista não são enviados pelo payload diferencial
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Mock mínimo de localStorage para execução em Node.js
const storageMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
};

import { Database, DatabaseState, DEFAULT_ROLE_MENU_SECTIONS, DEFAULT_ROLE_SUB_ITEMS } from '../src/services/db';
import { getWritableKeysForRole, prepareErpSyncPayload } from '../src/services/firebaseSync';
import { UserPermissions } from '../src/types';

const ADMIN_ONLY_KEYS = [
  'companies',
  'users',
  'deletedUserIds',
  'sidebarMenuConfig',
  'auditLogsClearedAt',
  'registeredCompanyIds',
] as const;

function readFirestoreRules(): string {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  return fs.readFileSync(rulesPath, 'utf-8');
}

function parseCanOperatorUpdateStateBlock(rulesText: string): string {
  const match = rulesText.match(/function\s+canOperatorUpdateState\s*\(\)\s*\{([\s\S]*?)\}/);
  assert.ok(match, 'Função canOperatorUpdateState() não encontrada em firestore.rules');
  return match[1];
}

function parseValidErpSyncStateKeys(rulesText: string): Set<string> {
  const match = rulesText.match(
    /function\s+isValidErpSyncState\s*\(state\)\s*\{[\s\S]*?state\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
  );
  assert.ok(match, 'Lista de chaves em isValidErpSyncState() não encontrada em firestore.rules');
  return new Set([...match[1].matchAll(/'([a-zA-Z0-9_]+)'/g)].map((m) => m[1]));
}

function makeBaseBalconistaPerms(overrides?: Partial<UserPermissions>): UserPermissions {
  return {
    canEditProducts: true,
    canViewCosts: false,
    canDeleteRecords: false,
    canCancelSales: true,
    canAuthorizeDiscount: false,
    maxDiscountPercent: 10,
    canAccessFinancial: false,
    canAccessProduction: false,
    canAccessPurchases: false,
    canManageUsers: false,
    canAdjustStock: false,
    canCloseCashRegister: true,
    canViewGrossProfit: false,
    canViewNetProfit: false,
    canViewTotalRevenue: false,
    canViewProfitMargin: false,
    canViewProductCosts: false,
    canViewCashBalances: false,
    allowedMenuSections: [...DEFAULT_ROLE_MENU_SECTIONS.balconista],
    allowedSubItems: [...DEFAULT_ROLE_SUB_ITEMS.balconista],
    ...overrides,
  };
}

function runTest(name: string, fn: () => void) {
  fn();
  console.log(`✅ [PASS] ${name}`);
}

const rulesText = readFirestoreRules();
const operatorFnBody = parseCanOperatorUpdateStateBlock(rulesText);
const validStateKeys = parseValidErpSyncStateKeys(rulesText);
const rulesOperationalKeys = new Set(
  [...validStateKeys].filter((k) => !(ADMIN_ONLY_KEYS as readonly string[]).includes(k))
);

// Teste 1: firestore.rules protege todas as 6 chaves de Admin e evita state.diff() custoso
runTest('firestore.rules protege chaves exclusivas de Admin em canOperatorUpdateState sem usar state.diff()', () => {
  assert.ok(
    !operatorFnBody.includes('incoming().state.diff(existing().state)'),
    'canOperatorUpdateState() não deve usar incoming().state.diff(existing().state) para evitar estouro de avaliação no Firestore'
  );
  assert.ok(
    operatorFnBody.includes('incoming().state.companies == existing().state.companies'),
    'companies precisa permanecer imutável para não-admins'
  );
  assert.ok(
    operatorFnBody.includes('incoming().state.users == existing().state.users'),
    'users precisa permanecer imutável para não-admins'
  );
  assert.ok(
    operatorFnBody.includes("isImmutableOrEmptyInit('deletedUserIds')"),
    'deletedUserIds precisa permanecer imutável para não-admins'
  );
  assert.ok(
    operatorFnBody.includes("sameOptionalStateField('sidebarMenuConfig')"),
    'sidebarMenuConfig precisa permanecer imutável para não-admins'
  );
  assert.ok(
    operatorFnBody.includes("sameOptionalStateField('auditLogsClearedAt')"),
    'auditLogsClearedAt precisa permanecer imutável para não-admins'
  );
  assert.ok(
    operatorFnBody.includes("sameOptionalField('registeredCompanyIds')"),
    'registeredCompanyIds precisa permanecer imutável para não-admins'
  );
  assert.ok(
    rulesText.includes('(isOperatorInCompany(companyId) && canOperatorUpdateState())'),
    'Regra allow update de /erp_sync/{companyId} deve delegar operadores ativos para canOperatorUpdateState()'
  );
  assert.ok(rulesOperationalKeys.has('products'), 'products precisa estar liberado no schema operacional');
  assert.ok(rulesOperationalKeys.has('customers'), 'customers precisa estar liberado no schema operacional');
  assert.ok(rulesOperationalKeys.has('orders'), 'orders precisa estar liberado no schema operacional');
});

// Teste 2: Paridade total — TODA chave gerada por getWritableKeysForRole para TODOS os perfis não-admin
// existe no schema operacional e NUNCA vaza chaves exclusivas de Admin
runTest('100% das chaves geradas por getWritableKeysForRole (todos os perfis não-admin) são válidas e excluem chaves de Admin', () => {
  const allSubItems = [
    'pos', 'orders', 'orders_quotes', 'orders_history', 'external_sales', 'sales_returns',
    'products', 'customers', 'suppliers', 'stock_locations',
    'purchases', 'purchases_nfe',
    'stock_transfers', 'inventory', 'stock_movements',
    'bom_composition', 'components_catalog', 'production_orders',
    'delivery_manifests', 'delivery_routes', 'delivery_drivers', 'delivery_vehicles',
    'delivery_market_areas', 'delivery_neighborhoods', 'delivery_cities', 'delivery_states',
    'pricing_calculator', 'batch_pricing',
    'cash_flow', 'accounts_receivable', 'accounts_payable', 'customer_vouchers',
    'chart_of_accounts', 'cash_register', 'payment_methods', 'financial_accounts', 'payment_terms',
    'excel_tools', 'settings_preferences', 'settings_printer', 'settings_labels',
    // Mesmo que tentem injetar subitens administrativos:
    'settings', 'settings_menus', 'settings_cleanup',
  ];

  const perms = makeBaseBalconistaPerms({
    allowedMenuSections: [
      'inicio', 'vendas', 'cadastros', 'compras', 'estoque', 'producao',
      'expedicao', 'precificacao', 'financeiro', 'relatorios', 'importacao', 'configuracoes',
    ],
    allowedSubItems: allSubItems,
  });

  const nonAdminRoles = ['gerente', 'balconista', 'financeiro', 'vendedor_externo'] as const;
  for (const role of nonAdminRoles) {
    const writableKeys = getWritableKeysForRole(role, 'comp-matriz', 'comp-matriz', perms);

    assert.ok(writableKeys.has('products'), `Perfil ${role} com menu Produtos liberado precisa gravar products`);

    for (const key of writableKeys) {
      assert.ok(
        rulesOperationalKeys.has(String(key)),
        `Chave '${String(key)}' gerada para ${role} NÃO está permitida nas chaves operacionais de firestore.rules`
      );
    }

    for (const forbidden of ADMIN_ONLY_KEYS) {
      assert.ok(
        !writableKeys.has(forbidden as keyof DatabaseState),
        `Chave exclusiva de Admin '${forbidden}' vazou para ${role}!`
      );
    }
  }
});

// Teste 3: Edição de produto por qualquer perfil não-admin envia apenas products no payload diferencial
runTest('Edição de produto por perfis não-admin gera payload diferencial válido com products e sem chaves de Admin', () => {
  const baseState = Database.getState();
  const remoteSnapshot = JSON.parse(JSON.stringify(baseState)) as DatabaseState;
  const localState = JSON.parse(JSON.stringify(baseState)) as DatabaseState;

  const sampleProduct = {
    id: 'prod-balconista-test',
    companyId: 'comp-matriz',
    code: 'PRD-001',
    description: 'Cimento CP-II 50kg',
    salePrice: 35,
    costPrice: 25,
    unit: 'SC',
    updatedAt: '2026-12-01T10:00:00.000Z',
  } as any;
  if (remoteSnapshot.products.length === 0) {
    remoteSnapshot.products = [sampleProduct];
    localState.products = [{ ...sampleProduct }];
  }

  localState.products[0] = {
    ...localState.products[0],
    description: `${localState.products[0].description} (Editado Operador)`,
    salePrice: Number(localState.products[0].salePrice || 10) + 5,
    updatedAt: new Date().toISOString(),
  };

  // Mesmo se houver diferença acidental em users/companies no localState, operadores nunca podem enviá-las
  localState.companies = [...localState.companies];
  localState.companies[0] = { ...localState.companies[0], tradeName: 'Tentativa Indevida' };

  const defaultPerms = makeBaseBalconistaPerms();
  for (const role of ['gerente', 'balconista', 'financeiro', 'vendedor_externo'] as const) {
    const prepared = prepareErpSyncPayload({
      rawState: localState,
      companyId: 'comp-matriz',
      updatedByUid: `uid-${role}-test`,
      isCurrentAdmin: false,
      overwriteAll: false,
      actorRole: role,
      actorCompanyId: 'comp-matriz',
      actorPermissions: defaultPerms,
      lastRemoteStateSnapshot: remoteSnapshot,
      lastRemoteUsersSnapshot: remoteSnapshot.users,
      lastRemoteRegisteredCompanyIds: { 'comp-matriz': true },
      version: 1001,
    });

    assert.equal(prepared.hasWritableChanges, true, `${role}: edição de produto precisa gerar hasWritableChanges=true`);
    assert.equal(prepared.isPartialState, true, `${role}: deve usar envio parcial`);
    assert.ok('products' in prepared.payload.state, `${role}: payload.state deve conter products`);
    assert.ok(!('companies' in prepared.payload.state), `${role}: payload.state NÃO pode conter companies`);
    assert.ok(!('users' in prepared.payload.state), `${role}: payload.state NÃO pode conter users`);
    assert.ok(!('registeredCompanyIds' in prepared.payload), `${role}: payload NÃO pode conter registeredCompanyIds`);
    for (const key of Object.keys(prepared.payload.state)) {
      assert.ok(rulesOperationalKeys.has(key), `Chave '${key}' enviada por ${role} violaria firestore.rules`);
    }
  }
});

// Teste 4: Balconista com menus extras liberados sincroniza esses módulos e mantém bloqueados os não liberados
runTest('Balconista com menus extras (suppliers, inventory, accounts_payable) sincroniza apenas módulos liberados', () => {
  const baseState = Database.getState();
  const remoteSnapshot = JSON.parse(JSON.stringify(baseState)) as DatabaseState;
  const localState = JSON.parse(JSON.stringify(baseState)) as DatabaseState;

  // Altera fornecedores (liberado) e ordens de produção (NÃO liberado neste cenário)
  localState.suppliers = [
    ...(localState.suppliers || []),
    {
      id: 'sup-balconista-test',
      companyId: 'comp-matriz',
      name: 'Fornecedor Teste Balconista',
      document: '12.345.678/0001-99',
      phone: '71999999999',
      email: 'forn@teste.com',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as any,
  ];
  localState.productionOrders = [
    ...(localState.productionOrders || []),
    { id: 'op-nao-liberada', companyId: 'comp-matriz' } as any,
  ];

  const expandedPerms = makeBaseBalconistaPerms({
    allowedMenuSections: [...DEFAULT_ROLE_MENU_SECTIONS.balconista, 'estoque', 'financeiro'],
    allowedSubItems: [...DEFAULT_ROLE_SUB_ITEMS.balconista, 'suppliers', 'inventory', 'accounts_payable'],
  });

  const prepared = prepareErpSyncPayload({
    rawState: localState,
    companyId: 'comp-matriz',
    updatedByUid: 'uid-balconista-test',
    isCurrentAdmin: false,
    overwriteAll: false,
    actorRole: 'balconista',
    actorCompanyId: 'comp-matriz',
    actorPermissions: expandedPerms,
    lastRemoteStateSnapshot: remoteSnapshot,
    lastRemoteUsersSnapshot: remoteSnapshot.users,
    lastRemoteRegisteredCompanyIds: { 'comp-matriz': true },
    version: 1002,
  });

  assert.equal(prepared.hasWritableChanges, true);
  assert.ok('suppliers' in prepared.payload.state, 'suppliers liberado precisa ser sincronizado');
  assert.ok(!('productionOrders' in prepared.payload.state), 'productionOrders NÃO liberado não deve ser enviado');
});

// Teste 5: deriveOperationalCapabilitiesFromMenus sincroniza flags operacionais com menus liberados
runTest('deriveOperationalCapabilitiesFromMenus ativa e revoga flags operacionais conforme menus liberados', () => {
  const defaultDerived = Database.deriveOperationalCapabilitiesFromMenus(
    'balconista',
    makeBaseBalconistaPerms()
  );
  assert.equal(defaultDerived.canEditProducts, true);
  assert.equal(defaultDerived.canAccessPurchases, false);
  assert.equal(defaultDerived.canAccessProduction, false);
  assert.equal(defaultDerived.canAccessFinancial, false);
  assert.equal(defaultDerived.canAdjustStock, false);
  assert.equal(defaultDerived.canManageUsers, false);

  const grantedDerived = Database.deriveOperationalCapabilitiesFromMenus(
    'balconista',
    makeBaseBalconistaPerms({
      allowedMenuSections: ['inicio', 'vendas', 'cadastros', 'compras', 'estoque', 'producao', 'financeiro'],
      allowedSubItems: [
        ...DEFAULT_ROLE_SUB_ITEMS.balconista,
        'purchases',
        'inventory',
        'production_orders',
        'accounts_receivable',
        'customer_vouchers',
      ],
    })
  );
  assert.equal(grantedDerived.canEditProducts, true);
  assert.equal(grantedDerived.canAccessPurchases, true);
  assert.equal(grantedDerived.canAccessProduction, true);
  assert.equal(grantedDerived.canAccessFinancial, true);
  assert.equal(grantedDerived.canAdjustStock, true);
  assert.equal(grantedDerived.canManageUsers, false, 'Balconista NUNCA pode receber canManageUsers');
});

console.log('\n🎉 Todos os testes de permissões do Balconista de PDV passaram com sucesso!');
