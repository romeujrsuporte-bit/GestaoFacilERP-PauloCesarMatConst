/**
 * Suíte automatizada da Etapa 3 — Sincronização Firebase, Backup e Segurança das Despesas Variáveis Gerenciais
 *
 * ATENÇÃO: Executa 100% em memória/isolado, SEM nenhuma leitura, gravação ou deploy real no Firebase/Firestore.
 */
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

// Mock isolado de localStorage em memória antes de importar os serviços do ERP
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
  buildManagerialVariableExpensesDocPayload,
  filterValidVariableExpensesForCompany,
  FirebaseSyncService,
  isValidManagerialVariableExpenseRecord,
  isValidVariableExpenseCompanyId,
  MANAGERIAL_VARIABLE_EXPENSES_COLLECTION,
  prepareErpSyncPayload,
  reconcileCompanyVariableExpenses,
} from '../src/services/firebaseSync';
import {
  createLocalDatabaseBackupZip,
  restoreVariableExpensesFromBackupZip,
} from '../src/services/firebaseBackup';
import type { ManagerialVariableExpense, User, UserPermissions, UserRole } from '../src/types';

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: string): void {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${label}${detail ? ` -> ${detail}` : ''}`);
  }
}

function assertThrowsSync(fn: () => void, expectedSubstring: string, label: string): void {
  try {
    fn();
    failed += 1;
    console.error(`  [FAIL] ${label} -> não lançou exceção esperada (${expectedSubstring})`);
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    if (msg.toLowerCase().includes(expectedSubstring.toLowerCase())) {
      passed += 1;
      console.log(`  [PASS] ${label}`);
    } else {
      failed += 1;
      console.error(`  [FAIL] ${label} -> erro inesperado: "${msg}"`);
    }
  }
}

async function assertThrowsAsync(
  fn: () => Promise<any>,
  expectedSubstring: string,
  label: string
): Promise<void> {
  try {
    await fn();
    failed += 1;
    console.error(`  [FAIL] ${label} -> não lançou exceção esperada (${expectedSubstring})`);
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    if (msg.toLowerCase().includes(expectedSubstring.toLowerCase())) {
      passed += 1;
      console.log(`  [PASS] ${label}`);
    } else {
      failed += 1;
      console.error(`  [FAIL] ${label} -> erro inesperado: "${msg}"`);
    }
  }
}

const DEFAULT_PERMISSIONS: UserPermissions = {
  canViewCosts: false,
  canEditProducts: false,
  canDeleteRecords: false,
  canCancelSales: false,
  canAuthorizeDiscount: false,
  maxDiscountPercent: 0,
  canAccessFinancial: false,
  canAccessProduction: false,
  canAccessPurchases: false,
  canManageUsers: false,
  canAdjustStock: false,
  canCloseCashRegister: false,
};

function makeUser(role: UserRole, overrides?: Partial<User>): User {
  const status = overrides?.status ?? 'ativo';
  return {
    id: `usr-${role}-${status}`,
    companyId: 'comp-matriz',
    name: `Usuario ${role}`,
    login: `${role}_${status}`,
    email: `${role}@teste.local`,
    role,
    status,
    permissions: {
      ...DEFAULT_PERMISSIONS,
      ...(role === 'admin'
        ? {
            canViewCosts: true,
            canEditProducts: true,
            canDeleteRecords: true,
            canCancelSales: true,
            canAuthorizeDiscount: true,
            maxDiscountPercent: 100,
            canAccessFinancial: true,
            canAccessProduction: true,
            canAccessPurchases: true,
            canManageUsers: true,
            canAdjustStock: true,
            canCloseCashRegister: true,
          }
        : {}),
    },
    ...overrides,
  };
}

function makeExpense(overrides?: Partial<ManagerialVariableExpense>): ManagerialVariableExpense {
  const companyId = overrides?.companyId ?? 'comp-matriz';
  const scope = overrides?.scope ?? 'geral';
  const calculationType = overrides?.calculationType ?? 'percentual';
  const rate = overrides?.rate ?? 6.5;
  const startDate = overrides?.startDate ?? '2026-01-01';
  const createdAt = overrides?.createdAt ?? '2026-01-01T10:00:00.000Z';
  const updatedAt = overrides?.updatedAt ?? '2026-01-01T10:00:00.000Z';

  return {
    id: overrides?.id ?? `ve-${Math.random().toString(36).slice(2, 10)}`,
    companyId,
    description: overrides?.description ?? 'Imposto Simples Nacional',
    category: overrides?.category ?? 'impostos_sobre_vendas',
    scope,
    ...(scope === 'produto' ? { productId: overrides?.productId ?? 'prod-cimento-50kg' } : {}),
    applicationRule: overrides?.applicationRule ?? 'adicional',
    calculationType,
    ...(calculationType === 'percentual' ? { base: overrides?.base ?? 'faturamento_liquido' } : {}),
    rate,
    startDate,
    ...(overrides?.endDate ? { endDate: overrides.endDate } : {}),
    status: overrides?.status ?? 'ativo',
    valueHistory: overrides?.valueHistory ?? [
      {
        id: `vh-${overrides?.id ?? 'base'}-1`,
        rate,
        calculationType,
        ...(calculationType === 'percentual' ? { base: overrides?.base ?? 'faturamento_liquido' } : {}),
        effectiveFrom: startDate,
        ...(overrides?.endDate ? { effectiveTo: overrides.endDate } : {}),
        createdAt,
      },
    ],
    createdAt,
    updatedAt,
    ...overrides,
  };
}

function resetCleanTestState(): { admin: User } {
  memoryStorage.clear();
  memoryStorage.set('omnicomercio_v1_firebase_project', 'gestaofacilerp-paulocesarmc');
  memoryStorage.set('omnicomercio_v1_clean_start', 'true');
  FirebaseSyncService.clearRemoteVariableExpensesSnapshots();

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
  state.products = [
    {
      id: 'prod-cimento-50kg',
      code: 'CIM-50',
      description: 'Cimento CP-II 50kg',
      unit: 'PCT',
      costPrice: 28,
      salePrice: 38,
      status: 'ativo',
    } as any,
    {
      id: 'prod-areia-m3',
      code: 'ARE-M3',
      description: 'Areia Lavada m3',
      unit: 'M³',
      costPrice: 90,
      salePrice: 135,
      status: 'ativo',
    } as any,
  ];

  const admin = makeUser('admin', { id: 'usr-admin-master', name: 'Administrador Geral' });
  state.users = [
    admin,
    makeUser('gerente'),
    makeUser('financeiro'),
    makeUser('balconista'),
    makeUser('vendedor_externo'),
  ];
  state.currentUserId = admin.id;
  state.variableExpenses = [];
  state.fixedExpenses = [];
  return { admin };
}

async function runSuite() {
  console.log('\n=== ETAPA 3: SINCRONIZAÇÃO FIREBASE, BACKUP E SEGURANÇA DAS DESPESAS VARIÁVEIS ===\n');

  // ---------------------------------------------------------------------------
  // 1. Sincronização de despesas variáveis e isolamento absoluto de /erp_sync
  // ---------------------------------------------------------------------------
  console.log('1. Sincronização dedicada e isolamento de /erp_sync/{companyId}');
  {
    const { admin } = resetCleanTestState();
    assert(
      MANAGERIAL_VARIABLE_EXPENSES_COLLECTION === 'managerial_variable_expenses',
      'Constante da coleção exclusiva aponta para managerial_variable_expenses'
    );

    const expMatriz = Database.createVariableExpense(
      {
        companyId: 'comp-matriz',
        description: 'Simples Nacional Matriz',
        category: 'impostos_sobre_vendas',
        scope: 'geral',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 7.2,
        startDate: '2026-01-01',
      },
      admin
    );
    const expFilial = Database.createVariableExpense(
      {
        companyId: 'comp-filial',
        description: 'Frete Terceirizado Filial',
        category: 'frete_entrega',
        scope: 'geral',
        calculationType: 'valor_fixo_pedido',
        rate: 25,
        startDate: '2026-01-01',
      },
      admin
    );

    const state = Database.getState();
    const localVarExpenses = state.variableExpenses || [];

    // Verifica que /erp_sync/{companyId} NUNCA inclui variableExpenses
    const erpPayload = prepareErpSyncPayload({
      rawState: state,
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin-1',
      isCurrentAdmin: true,
      overwriteAll: true,
      actorRole: 'admin',
      actorCompanyId: 'comp-matriz',
      lastRemoteUsersSnapshot: null,
      lastRemoteRegisteredCompanyIds: null,
    });
    assert(
      !('variableExpenses' in erpPayload.payload.state),
      'prepareErpSyncPayload NÃO inclui variableExpenses no documento /erp_sync/{companyId}'
    );
    assert(
      !('fixedExpenses' in erpPayload.payload.state),
      'prepareErpSyncPayload continua isolando fixedExpenses fora de /erp_sync/{companyId}'
    );

    // Verifica detecção de pendências antes e depois de primar snapshots por empresa
    assert(
      FirebaseSyncService.hasUnsyncedVariableExpenses(localVarExpenses, state) === true,
      'hasUnsyncedVariableExpenses detecta pendência quando ainda não há snapshot remoto'
    );
    // Sem sessão Firebase autenticada (auth.currentUser === null), getLocalBackupSyncMetadata atua fail-closed
    const unauthSyncMeta = FirebaseSyncService.getLocalBackupSyncMetadata(state);
    assert(
      !unauthSyncMeta.unsyncedModules.includes('variableExpenses'),
      'getLocalBackupSyncMetadata atua fail-closed e NÃO expõe variableExpenses sem sessão Firebase Admin autenticada'
    );

    // Monta payload separado para cada empresa
    const payloadMatriz = buildManagerialVariableExpensesDocPayload({
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin-1',
      items: localVarExpenses,
      previousVersion: 100,
    });
    const payloadFilial = buildManagerialVariableExpensesDocPayload({
      companyId: 'comp-filial',
      updatedByUid: 'uid-admin-1',
      items: localVarExpenses,
      previousVersion: 50,
    });

    assert(payloadMatriz.companyId === 'comp-matriz', 'Payload Matriz possui companyId=comp-matriz');
    assert(payloadMatriz.updatedBy === 'uid-admin-1', 'Payload Matriz registra updatedBy=uid');
    assert(payloadMatriz.version > 100, 'Payload Matriz gera version estritamente crescente');
    assert(
      payloadMatriz.items.length === 1 && payloadMatriz.items[0].id === expMatriz.id,
      'Payload Matriz contém somente itens da Matriz'
    );

    assert(payloadFilial.companyId === 'comp-filial', 'Payload Filial possui companyId=comp-filial');
    assert(payloadFilial.version > 50, 'Payload Filial gera version estritamente crescente');
    assert(
      payloadFilial.items.length === 1 && payloadFilial.items[0].id === expFilial.id,
      'Payload Filial contém somente itens da Filial'
    );

    // Após confirmar snapshots remotos por empresa, pendência desaparece
    FirebaseSyncService.primeRemoteVariableExpensesSnapshot('comp-matriz', payloadMatriz.items);
    FirebaseSyncService.primeRemoteVariableExpensesSnapshot('comp-filial', payloadFilial.items);
    assert(
      FirebaseSyncService.hasUnsyncedVariableExpenses(localVarExpenses, state) === false,
      'hasUnsyncedVariableExpenses retorna false após confirmar snapshots de Matriz e Filial'
    );
    const adminSyncMetaAfter = FirebaseSyncService.getLocalBackupSyncMetadata(state);
    assert(
      !adminSyncMetaAfter.unsyncedModules.includes('variableExpenses'),
      'getLocalBackupSyncMetadata limpa pendência de variableExpenses quando sincronizado'
    );
  }

  // ---------------------------------------------------------------------------
  // 2. Isolamento rigoroso Matriz e Filial + validação de companyId
  // ---------------------------------------------------------------------------
  console.log('\n2. Isolamento rigoroso Matriz e Filial');
  {
    assert(isValidVariableExpenseCompanyId('comp-matriz') === true, 'comp-matriz é companyId válido');
    assert(isValidVariableExpenseCompanyId('comp-filial') === true, 'comp-filial é companyId válido');
    assert(isValidVariableExpenseCompanyId('todas') === false, '"todas" é rejeitado como companyId');
    assert(isValidVariableExpenseCompanyId('') === false, 'string vazia é rejeitada como companyId');
    assert(
      isValidVariableExpenseCompanyId('empresa-sem-prefixo') === false,
      'ID sem prefixo comp- é rejeitado'
    );

    const itemMatriz = makeExpense({
      id: 've-m1',
      companyId: 'comp-matriz',
      description: 'Imposto Matriz',
    });
    const itemFilial = makeExpense({
      id: 've-f1',
      companyId: 'comp-filial',
      description: 'Imposto Filial',
    });
    const itemSemEmpresa = {
      ...makeExpense({ id: 've-sem', companyId: 'comp-matriz' }),
      companyId: '',
    } as any;
    const itemTodas = {
      ...makeExpense({ id: 've-tod', companyId: 'comp-matriz' }),
      companyId: 'todas',
    } as any;
    const itemProdFixoPedido = makeExpense({
      id: 've-prod-invalido',
      companyId: 'comp-matriz',
      scope: 'produto',
      productId: 'prod-cimento-50kg',
      calculationType: 'valor_fixo_pedido',
    });

    assert(
      isValidManagerialVariableExpenseRecord(itemProdFixoPedido) === false,
      'Validador bloqueia valor_fixo_pedido para escopo produto (alinhado às rules)'
    );

    const filteredMatriz = filterValidVariableExpensesForCompany(
      [itemMatriz, itemFilial, itemSemEmpresa, itemTodas, itemProdFixoPedido],
      'comp-matriz'
    );
    assert(
      filteredMatriz.length === 1 && filteredMatriz[0].id === 've-m1',
      'filterValidVariableExpensesForCompany(comp-matriz) mantém somente item válido da Matriz'
    );

    const filteredFilial = filterValidVariableExpensesForCompany(
      [itemMatriz, itemFilial, itemSemEmpresa, itemTodas],
      'comp-filial'
    );
    assert(
      filteredFilial.length === 1 && filteredFilial[0].id === 've-f1',
      'filterValidVariableExpensesForCompany(comp-filial) mantém somente item válido da Filial'
    );

    const recCross = reconcileCompanyVariableExpenses(
      [itemMatriz, itemFilial, itemSemEmpresa],
      [itemFilial],
      'comp-matriz'
    );
    assert(
      recCross.mergedItems.length === 1 && recCross.mergedItems[0].id === 've-m1',
      'reconcileCompanyVariableExpenses(comp-matriz) impede contaminação por itens da Filial'
    );
    assert(
      recCross.rejectedCrossCompanyCount === 2,
      'reconcileCompanyVariableExpenses contabiliza itens de outra empresa rejeitados (local + remoto)'
    );
    assert(
      recCross.rejectedInvalidCount === 1,
      'reconcileCompanyVariableExpenses contabiliza item sem companyId como inválido'
    );

    assertThrowsSync(
      () =>
        buildManagerialVariableExpensesDocPayload({
          companyId: 'todas',
          updatedByUid: 'uid-admin',
          items: [itemMatriz],
        }),
      'companyId inválido',
      'buildManagerialVariableExpensesDocPayload bloqueia companyId="todas"'
    );
  }

  // ---------------------------------------------------------------------------
  // 3 & 4. Controle de acesso do Admin Geral vs Bloqueio de não autorizados
  // ---------------------------------------------------------------------------
  console.log(
    '\n3 & 4. Controle de acesso do Administrador Geral e bloqueio de perfis não autorizados'
  );
  {
    const { admin } = resetCleanTestState();
    Database.createVariableExpense(
      {
        companyId: 'comp-matriz',
        description: 'Taxa Embalagem Matriz',
        category: 'embalagens',
        scope: 'geral',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 1.8,
        startDate: '2026-02-01',
      },
      admin
    );
    Database.createVariableExpense(
      {
        companyId: 'comp-filial',
        description: 'Entrega Expressa Filial',
        category: 'frete_entrega',
        scope: 'produto',
        productId: 'prod-areia-m3',
        calculationType: 'valor_fixo_unidade',
        rate: 12.5,
        startDate: '2026-02-01',
      },
      admin
    );

    const state = Database.getState();

    // Admin Geral gera backup completo incluindo despesas_variaveis_gerenciais.json
    const adminBackup = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      userOverride: admin,
      stateOverride: state,
    });
    const adminZip = await JSZip.loadAsync(await adminBackup.zipBlob.arrayBuffer());
    const adminVarFile = adminZip.file('Backup_GestaoFacil/despesas_variaveis_gerenciais.json');
    assert(
      Boolean(adminVarFile),
      'Backup do Administrador Geral inclui despesas_variaveis_gerenciais.json'
    );
    assert(
      !adminBackup.info.colecoesRestritasPorPerfil.includes('despesas_variaveis_gerenciais'),
      'despesas_variaveis_gerenciais NÃO está em colecoesRestritasPorPerfil para Administrador Geral'
    );
    const parsedAdminVar = JSON.parse(
      await adminVarFile!.async('string')
    ) as ManagerialVariableExpense[];
    assert(
      parsedAdminVar.length === 2 &&
        parsedAdminVar.some((i) => i.companyId === 'comp-matriz') &&
        parsedAdminVar.some((i) => i.companyId === 'comp-filial'),
      'Arquivo despesas_variaveis_gerenciais.json preserva registros da Matriz e da Filial com companyId'
    );

    // Nenhum perfil não autorizado pode receber despesas variáveis no backup, metadados ou restauração
    const unauthorizedUsers: User[] = [
      makeUser('gerente'),
      makeUser('financeiro'),
      makeUser('balconista'),
      makeUser('vendedor_externo'),
      makeUser('admin', { status: 'inativo' }),
    ];

    const adminZipBytes = await adminBackup.zipBlob.arrayBuffer();

    for (const badUser of unauthorizedUsers) {
      const labelPrefix = `${badUser.role}${badUser.status === 'inativo' ? ' (inativo)' : ''}`;

      // Metadados de sync não podem expor variableExpenses para não-admin
      const prevUserId = state.currentUserId;
      state.users.push(badUser);
      state.currentUserId = badUser.id;
      const badMeta = FirebaseSyncService.getLocalBackupSyncMetadata(state);
      assert(
        !badMeta.unsyncedModules.includes('variableExpenses'),
        `[${labelPrefix}] getLocalBackupSyncMetadata NÃO expõe variableExpenses`
      );
      state.currentUserId = prevUserId;

      if (badUser.status !== 'inativo') {
        const badBackup = await createLocalDatabaseBackupZip(undefined, {
          skipDownload: true,
          userOverride: badUser,
          stateOverride: state,
        });
        const badZip = await JSZip.loadAsync(await badBackup.zipBlob.arrayBuffer());
        assert(
          !badZip.file('Backup_GestaoFacil/despesas_variaveis_gerenciais.json'),
          `[${labelPrefix}] Backup NÃO inclui despesas_variaveis_gerenciais.json`
        );
        assert(
          badBackup.info.colecoesRestritasPorPerfil.includes('despesas_variaveis_gerenciais'),
          `[${labelPrefix}] despesas_variaveis_gerenciais marcada em colecoesRestritasPorPerfil`
        );
        const extraFile = badZip.file('Backup_GestaoFacil/colecoes_adicionais.json');
        const extraText = extraFile ? await extraFile.async('string') : '';
        assert(
          !extraText.includes('variableExpenses') && !extraText.includes('Taxa Embalagem Matriz'),
          `[${labelPrefix}] ZERO vazamento de variableExpenses em colecoes_adicionais.json`
        );
        const cfgFile = badZip.file('Backup_GestaoFacil/configuracoes.json');
        const cfgText = cfgFile ? await cfgFile.async('string') : '';
        assert(
          !cfgText.includes('variableExpenses') && !cfgText.includes('Taxa Embalagem Matriz'),
          `[${labelPrefix}] ZERO vazamento de variableExpenses em configuracoes.json`
        );
      }

      await assertThrowsAsync(
        () =>
          restoreVariableExpensesFromBackupZip(adminZipBytes, {
            actor: badUser,
            applyToLocalDb: false,
          }),
        'Acesso negado',
        `[${labelPrefix}] restoreVariableExpensesFromBackupZip bloqueado com Acesso negado`
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Reconciliação de versões por id e updatedAt
  // ---------------------------------------------------------------------------
  console.log('\n5. Reconciliação de versões (id e updatedAt sem sobrescrever mais recente)');
  {
    const v1 = makeExpense({
      id: 've-ver-1',
      companyId: 'comp-matriz',
      description: 'Versão Antiga',
      rate: 4.0,
      updatedAt: '2026-03-01T10:00:00.000Z',
    });
    const v2 = makeExpense({
      id: 've-ver-1',
      companyId: 'comp-matriz',
      description: 'Versão Mais Recente',
      rate: 5.5,
      updatedAt: '2026-03-02T15:30:00.000Z',
    });

    // Local mais recente vs remoto mais antigo -> mantém local
    const rLocalWins = reconcileCompanyVariableExpenses([v2], [v1], 'comp-matriz');
    assert(
      rLocalWins.mergedItems.length === 1 &&
        rLocalWins.mergedItems[0].rate === 5.5 &&
        rLocalWins.mergedItems[0].description === 'Versão Mais Recente' &&
        rLocalWins.localUnsyncedChanges === true &&
        rLocalWins.remoteChanged === false,
      'Versão local mais recente prevalece sobre remoto antigo sem duplicar'
    );

    // Remoto mais recente vs local mais antigo -> mantém remoto
    const rRemoteWins = reconcileCompanyVariableExpenses([v1], [v2], 'comp-matriz');
    assert(
      rRemoteWins.mergedItems.length === 1 &&
        rRemoteWins.mergedItems[0].rate === 5.5 &&
        rRemoteWins.remoteChanged === true &&
        rRemoteWins.localUnsyncedChanges === false,
      'Versão remota mais recente prevalece sobre local antigo sem duplicar'
    );

    // Duplicatas no mesmo array -> deduplicação preserva mais recente
    const dedup = filterValidVariableExpensesForCompany([v1, v2, v1], 'comp-matriz');
    assert(
      dedup.length === 1 && dedup[0].rate === 5.5,
      'Deduplicação por id elimina duplicatas e mantém maior updatedAt'
    );
  }

  // ---------------------------------------------------------------------------
  // 6. Concorrência, reconexão offline, exclusão intencional e versionamento
  // ---------------------------------------------------------------------------
  console.log('\n6. Concorrência multi-dispositivo, reconexão offline e monotonicidade de versão');
  {
    const baseItem = makeExpense({
      id: 've-base',
      companyId: 'comp-matriz',
      description: 'Despesa Base',
      rate: 3.0,
      createdAt: '2026-01-01T08:00:00.000Z',
      updatedAt: '2026-01-01T08:00:00.000Z',
    });
    const device1New = makeExpense({
      id: 've-dev1',
      companyId: 'comp-matriz',
      description: 'Criada no Dispositivo 1',
      rate: 2.0,
      createdAt: '2026-03-10T09:00:00.000Z',
      updatedAt: '2026-03-10T09:00:00.000Z',
    });
    const device2New = makeExpense({
      id: 've-dev2',
      companyId: 'comp-matriz',
      description: 'Criada no Dispositivo 2',
      rate: 4.5,
      createdAt: '2026-03-10T09:05:00.000Z',
      updatedAt: '2026-03-10T09:05:00.000Z',
    });

    // Criação concorrente em 2 dispositivos (com base comum)
    const concurrentCreate = reconcileCompanyVariableExpenses(
      [baseItem, device1New],
      [baseItem, device2New],
      'comp-matriz',
      { baseRemoteItems: [baseItem] }
    );
    assert(
      concurrentCreate.mergedItems.length === 3 &&
        concurrentCreate.mergedItems.some((i) => i.id === 've-base') &&
        concurrentCreate.mergedItems.some((i) => i.id === 've-dev1') &&
        concurrentCreate.mergedItems.some((i) => i.id === 've-dev2') &&
        concurrentCreate.localUnsyncedChanges === true &&
        concurrentCreate.remoteChanged === true,
      'Criação concorrente em 2 dispositivos preserva todos os 3 registros sem perda'
    );

    // Reconexão offline (sem baseRemoteItems) preserva item criado offline e traz remoto
    const offlineReconnect = reconcileCompanyVariableExpenses(
      [device1New],
      [baseItem, device2New],
      'comp-matriz',
      { baseRemoteItems: null }
    );
    assert(
      offlineReconnect.mergedItems.length === 3 &&
        offlineReconnect.localUnsyncedChanges === true &&
        offlineReconnect.remoteChanged === true,
      'Reconexão offline sem base preserva alterações locais offline e incorpora dados remotos'
    );

    // Exclusão local intencional (estava na base, sumiu localmente, remoto não mudou)
    const intentionalLocalDelete = reconcileCompanyVariableExpenses(
      [],
      [baseItem],
      'comp-matriz',
      { baseRemoteItems: [baseItem] }
    );
    assert(
      intentionalLocalDelete.mergedItems.length === 0 &&
        intentionalLocalDelete.localUnsyncedChanges === true,
      'Exclusão local intencional com base remota inalterada propaga remoção corretamente'
    );

    // Conflito exclusão local vs edição remota mais recente -> edição remota mais nova sobrevive
    const remoteEditedLater = makeExpense({
      ...baseItem,
      description: 'Editada no Dispositivo 2 após base',
      rate: 3.75,
      updatedAt: '2026-03-15T12:00:00.000Z',
    });
    const deleteVsRemoteEdit = reconcileCompanyVariableExpenses(
      [],
      [remoteEditedLater],
      'comp-matriz',
      { baseRemoteItems: [baseItem] }
    );
    assert(
      deleteVsRemoteEdit.mergedItems.length === 1 &&
        deleteVsRemoteEdit.mergedItems[0].rate === 3.75 &&
        deleteVsRemoteEdit.remoteChanged === true,
      'Edição remota mais recente que a base sobrevive contra remoção local desatualizada'
    );

    // Monotonicidade de versão mesmo quando previousVersion está à frente do relógio local
    const futurePrevVersion = Date.now() * 1000 + 5_000_000;
    const monoPayload = buildManagerialVariableExpensesDocPayload({
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin',
      items: [baseItem],
      previousVersion: futurePrevVersion,
    });
    assert(
      monoPayload.version === futurePrevVersion + 1,
      'Monotonicidade de version garantida mesmo com relógio local atrasado (version >= previousVersion + 1)'
    );
  }

  // ---------------------------------------------------------------------------
  // 7. Preservação do histórico (correção original vs reajuste)
  // ---------------------------------------------------------------------------
  console.log('\n7. Preservação do histórico (correção do lançamento original e reajustes)');
  {
    const { admin } = resetCleanTestState();

    // Caso A: correção do lançamento original (não cria faixa extra)
    const createdOrig = Database.createVariableExpense(
      {
        companyId: 'comp-matriz',
        description: 'Imposto Estadual',
        category: 'impostos_sobre_vendas',
        scope: 'geral',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 5.0,
        startDate: '2026-01-01',
      },
      admin
    );
    const remoteBeforeFix = JSON.parse(JSON.stringify(createdOrig)) as ManagerialVariableExpense;
    remoteBeforeFix.updatedAt = '2026-01-02T00:00:00.000Z';

    const correctedOrig = Database.updateVariableExpense(
      createdOrig.id,
      {
        rate: 5.25,
        valueChangeMode: 'correct_original',
      },
      admin
    );
    const recAfterCorrection = reconcileCompanyVariableExpenses(
      [correctedOrig],
      [remoteBeforeFix],
      'comp-matriz'
    );
    assert(
      recAfterCorrection.mergedItems.length === 1 &&
        recAfterCorrection.mergedItems[0].rate === 5.25 &&
        recAfterCorrection.mergedItems[0].valueHistory.length === 1 &&
        recAfterCorrection.mergedItems[0].valueHistory[0].rate === 5.25,
      'Correção do lançamento original (correct_original) prevalece na sincronização sem gerar faixa artificial'
    );

    // Caso B: reajuste com preservação integral de faixas históricas
    const createdAdj = Database.createVariableExpense(
      {
        companyId: 'comp-filial',
        description: 'Taxa Logística Filial',
        category: 'frete_entrega',
        scope: 'geral',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 2.0,
        startDate: '2026-01-01',
      },
      admin
    );
    const adjusted1 = Database.updateVariableExpense(
      createdAdj.id,
      {
        rate: 2.8,
        valueChangeMode: 'register_adjustment',
        valueChangeEffectiveFrom: '2026-04-01',
      },
      admin
    );
    const adjusted2 = Database.updateVariableExpense(
      adjusted1.id,
      {
        rate: 3.1,
        valueChangeMode: 'register_adjustment',
        valueChangeEffectiveFrom: '2026-07-01',
      },
      admin
    );

    const payloadFilial = buildManagerialVariableExpensesDocPayload({
      companyId: 'comp-filial',
      updatedByUid: 'uid-admin',
      items: [adjusted2],
    });
    assert(
      payloadFilial.items.length === 1 &&
        payloadFilial.items[0].valueHistory.length === 3 &&
        payloadFilial.items[0].valueHistory[0].rate === 2.0 &&
        payloadFilial.items[0].valueHistory[0].effectiveTo === '2026-03-31' &&
        payloadFilial.items[0].valueHistory[1].rate === 2.8 &&
        payloadFilial.items[0].valueHistory[1].effectiveTo === '2026-06-30' &&
        payloadFilial.items[0].valueHistory[2].rate === 3.1 &&
        !payloadFilial.items[0].valueHistory[2].effectiveTo,
      'Reajustes consecutivos (3 faixas em valueHistory) são preservados integralmente no payload de sincronização'
    );
  }

  // ---------------------------------------------------------------------------
  // 8. Backup completo e restauração validada (com rejeição de corrompidos)
  // ---------------------------------------------------------------------------
  console.log('\n8. Backup e restauração com validação de companyId e integridade do histórico');
  {
    const { admin } = resetCleanTestState();
    const expM = Database.createVariableExpense(
      {
        companyId: 'comp-matriz',
        description: 'Comissão Parceiro Matriz',
        category: 'comissoes_extras',
        scope: 'geral',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 3.0,
        startDate: '2026-01-01',
      },
      admin
    );
    Database.updateVariableExpense(
      expM.id,
      {
        rate: 3.5,
        valueChangeMode: 'register_adjustment',
        valueChangeEffectiveFrom: '2026-05-01',
      },
      admin
    );
    const expF = Database.createVariableExpense(
      {
        companyId: 'comp-filial',
        description: 'Frete Areia Filial',
        category: 'frete_entrega',
        scope: 'produto',
        productId: 'prod-areia-m3',
        calculationType: 'valor_fixo_unidade',
        rate: 8.5,
        startDate: '2026-01-01',
      },
      admin
    );

    const backupRes = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      userOverride: admin,
      stateOverride: Database.getState(),
    });

    // Limpa estado local e restaura do ZIP
    Database.getState().variableExpenses = [];
    const restoreRes = await restoreVariableExpensesFromBackupZip(
      await backupRes.zipBlob.arrayBuffer(),
      { actor: admin, applyToLocalDb: true }
    );

    assert(restoreRes.fileFound === true, 'Restauração localizou despesas_variaveis_gerenciais.json');
    assert(
      restoreRes.legacyBackupWithoutVariableExpenses === false,
      'Backup atual não é marcado como legado'
    );
    assert(
      restoreRes.restoredItems.length === 2,
      'Restauração recuperou os 2 registros (Matriz e Filial)'
    );
    assert(
      restoreRes.restoredByCompany['comp-matriz'] === 1 &&
        restoreRes.restoredByCompany['comp-filial'] === 1,
      'Contagem por empresa preservada na restauração (Matriz=1, Filial=1)'
    );
    assert(restoreRes.appliedToLocalDb === true, 'Restauração aplicou registros ao estado local');
    const restoredMatriz = Database.getVariableExpenses('comp-matriz', admin);
    const restoredFilial = Database.getVariableExpenses('comp-filial', admin);
    assert(
      restoredMatriz.length === 1 &&
        restoredMatriz[0].valueHistory.length === 2 &&
        restoredMatriz[0].rate === 3.5,
      'Histórico de 2 faixas da Matriz restaurado intacto no Database local'
    );
    assert(
      restoredFilial.length === 1 &&
        restoredFilial[0].id === expF.id &&
        restoredFilial[0].productId === 'prod-areia-m3',
      'Despesa específica de produto da Filial restaurada intacta no Database local'
    );

    // ZIP contendo mistura de registros válidos, sem companyId, companyId='todas', duplicado antigo e produto inválido
    const mixedZip = new JSZip();
    const validOld = makeExpense({
      id: 've-dup',
      companyId: 'comp-matriz',
      rate: 2.0,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const validNew = makeExpense({
      id: 've-dup',
      companyId: 'comp-matriz',
      rate: 4.0,
      updatedAt: '2026-06-01T00:00:00.000Z',
    });
    const missingComp = {
      ...makeExpense({ id: 've-no-comp', companyId: 'comp-matriz' }),
      companyId: '',
    };
    const todasComp = {
      ...makeExpense({ id: 've-todas', companyId: 'comp-matriz' }),
      companyId: 'todas',
    };
    const invalidProd = makeExpense({
      id: 've-bad-prod',
      companyId: 'comp-filial',
      scope: 'produto',
      productId: 'prod-1',
      calculationType: 'valor_fixo_pedido',
    });
    const otherCompany = makeExpense({ id: 've-other', companyId: 'comp-terceira' });

    mixedZip.file(
      'Backup_GestaoFacil/despesas_variaveis_gerenciais.json',
      JSON.stringify([validOld, validNew, missingComp, todasComp, invalidProd, otherCompany])
    );
    const mixedBuf = await mixedZip.generateAsync({ type: 'uint8array' });
    const mixedRestore = await restoreVariableExpensesFromBackupZip(mixedBuf, {
      actor: admin,
      allowedCompanyIds: ['comp-matriz', 'comp-filial'],
      applyToLocalDb: false,
    });
    assert(
      mixedRestore.restoredItems.length === 1 &&
        mixedRestore.restoredItems[0].id === 've-dup' &&
        mixedRestore.restoredItems[0].rate === 4.0,
      'Restauração deduplica mantendo versão mais recente (rate=4.0) e descarta inválidos'
    );
    assert(
      mixedRestore.skippedMissingCompanyIdCount === 2,
      'Restauração rejeita e contabiliza registros sem companyId ou com companyId="todas"'
    );
    assert(
      mixedRestore.skippedInvalidCount === 2,
      'Restauração rejeita produto com valor_fixo_pedido e empresa fora de allowedCompanyIds'
    );
  }

  // ---------------------------------------------------------------------------
  // 9. Compatibilidade com backups antigos (sem despesas_variaveis_gerenciais.json)
  // ---------------------------------------------------------------------------
  console.log('\n9. Compatibilidade com backups antigos');
  {
    const { admin } = resetCleanTestState();
    const existing = Database.createVariableExpense(
      {
        companyId: 'comp-matriz',
        description: 'Existente Antes do Restore Legado',
        category: 'outras_despesas_variaveis',
        scope: 'geral',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 1.5,
        startDate: '2026-01-01',
      },
      admin
    );

    const legacyZip = new JSZip();
    legacyZip.file(
      'Backup_GestaoFacil/backup_info.json',
      JSON.stringify({ versaoSistema: '1.0-legado' })
    );
    legacyZip.file('Backup_GestaoFacil/empresas.json', JSON.stringify([]));
    legacyZip.file('Backup_GestaoFacil/pedidos.json', JSON.stringify([]));
    const legacyBytes = await legacyZip.generateAsync({ type: 'uint8array' });

    const legacyRes = await restoreVariableExpensesFromBackupZip(legacyBytes, {
      actor: admin,
      applyToLocalDb: true,
    });

    assert(
      legacyRes.fileFound === false,
      'Backup legado detectado sem despesas_variaveis_gerenciais.json'
    );
    assert(
      legacyRes.legacyBackupWithoutVariableExpenses === true,
      'Flag legacyBackupWithoutVariableExpenses === true sem lançar exceção'
    );
    assert(
      legacyRes.restoredItems.length === 0 && legacyRes.appliedToLocalDb === false,
      'Nenhuma sobrescrita indevida em backup legado'
    );
    assert(
      Database.getVariableExpenses('comp-matriz', admin).some((i) => i.id === existing.id),
      'Estado local existente permanece íntegro após leitura de backup legado'
    );
  }

  // ---------------------------------------------------------------------------
  // 10. Auditoria estática de firestore.rules e firebase-blueprint.json
  // ---------------------------------------------------------------------------
  console.log('\n10. Auditoria estática de firestore.rules e firebase-blueprint.json');
  {
    const rootDir = process.cwd();
    const rulesContent = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf-8');
    const blueprintRaw = fs.readFileSync(path.join(rootDir, 'firebase-blueprint.json'), 'utf-8');
    const blueprint = JSON.parse(blueprintRaw) as Record<string, any>;

    // Validação das Firestore Rules da nova coleção
    assert(
      rulesContent.includes('match /managerial_variable_expenses/{companyId}'),
      'firestore.rules declara match /managerial_variable_expenses/{companyId}'
    );
    const varSectionIdx = rulesContent.indexOf('match /managerial_variable_expenses/{companyId}');
    const varSection = rulesContent.slice(varSectionIdx, varSectionIdx + 1200);
    assert(
      varSection.includes('allow get: if isSignedIn() && isValidCompanyId(companyId) && isAdmin();'),
      'firestore.rules restringe get de managerial_variable_expenses exclusivamente a isSignedIn() && isAdmin()'
    );
    assert(
      varSection.includes('allow list: if isSignedIn() && isAdmin();'),
      'firestore.rules restringe list de managerial_variable_expenses exclusivamente a isSignedIn() && isAdmin()'
    );
    assert(
      varSection.includes('allow create: if isSignedIn()') &&
        varSection.includes('isValidManagerialVariableExpensesDoc(incoming(), companyId)'),
      'firestore.rules valida schema completo e isAdmin() em create'
    );
    assert(
      varSection.includes('allow update: if isSignedIn()') &&
        varSection.includes(
          "incoming().diff(existing()).affectedKeys().hasOnly(['updatedAt', 'updatedBy', 'version', 'items'])"
        ) &&
        varSection.includes('incoming().companyId == existing().companyId') &&
        varSection.includes('incoming().version >= existing().version'),
      'firestore.rules protege imutabilidade de companyId, affectedKeys e monotonicidade de version em update'
    );
    assert(
      varSection.includes(
        'allow delete: if isSignedIn() && isValidCompanyId(companyId) && isAdmin();'
      ),
      'firestore.rules restringe delete exclusivamente ao Administrador Geral'
    );
    assert(
      rulesContent.includes(
        "(item.scope != 'produto' || item.calculationType != 'valor_fixo_pedido')"
      ),
      'firestore.rules bloqueia valor_fixo_pedido para escopo produto'
    );
    assert(
      rulesContent.includes('item.companyId == companyId'),
      'firestore.rules exige que item.companyId corresponda ao {companyId} do documento'
    );

    // Preservação integral das regras e coleções existentes + ausência de resumo anônimo de despesas variáveis
    assert(
      rulesContent.includes('match /erp_sync/{companyId}') &&
        rulesContent.includes('match /managerial_fixed_expenses/{companyId}') &&
        rulesContent.includes('match /managerial_fixed_expense_summaries/{companyId}'),
      'firestore.rules preserva integralmente /erp_sync, /managerial_fixed_expenses e /managerial_fixed_expense_summaries'
    );
    assert(
      !rulesContent.includes('managerial_variable_expense_summaries'),
      'firestore.rules NÃO cria nenhum resumo anônimo de despesas variáveis'
    );

    // Validação do firebase-blueprint.json
    assert(
      Boolean(blueprint.entities?.ManagerialVariableExpensesDoc),
      'firebase-blueprint.json declara entidade ManagerialVariableExpensesDoc'
    );
    assert(
      blueprint.firestore?.['/managerial_variable_expenses/{companyId}']?.schema ===
        'ManagerialVariableExpensesDoc',
      'firebase-blueprint.json registra caminho /managerial_variable_expenses/{companyId}'
    );
    assert(
      Boolean(blueprint.entities?.ErpSync) &&
        Boolean(blueprint.entities?.ManagerialFixedExpensesDoc) &&
        Boolean(blueprint.firestore?.['/erp_sync/{companyId}']),
      'firebase-blueprint.json preserva intactas as entidades e coleções anteriores'
    );
  }

  console.log(`\nResumo Etapa 3: ${passed} PASS, ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  console.error('Erro fatal na suíte da Etapa 3:', err);
  process.exit(1);
});
