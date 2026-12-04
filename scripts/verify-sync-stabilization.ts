/**
 * Suite automatizada de verificação da estabilização de sincronização multi-computador
 * do Gestão Fácil ERP (Prioridades 1, 2, 3 e 4).
 *
 * Execução: npx tsx scripts/verify-sync-stabilization.ts
 */

import assert from 'node:assert/strict';

// Polyfill de localStorage isolável por computador (PC A vs PC B)
class MemoryStorage {
  private store = new Map<string, string>();
  get length() {
    return this.store.size;
  }
  key(index: number) {
    return Array.from(this.store.keys())[index] ?? null;
  }
  getItem(key: string) {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string) {
    this.store.set(key, String(value));
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
  clear() {
    this.store.clear();
  }
  dump(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.store.entries()) out[k] = v;
    return out;
  }
  restore(snapshot: Record<string, string>) {
    this.store.clear();
    for (const [k, v] of Object.entries(snapshot)) this.store.set(k, v);
  }
}

const pcAStorage = new MemoryStorage();
const pcBStorage = new MemoryStorage();
let activeStorage: MemoryStorage = pcAStorage;

const localStorageProxy = {
  get length() {
    return activeStorage.length;
  },
  key(i: number) {
    return activeStorage.key(i);
  },
  getItem(k: string) {
    return activeStorage.getItem(k);
  },
  setItem(k: string, v: string) {
    activeStorage.setItem(k, v);
  },
  removeItem(k: string) {
    activeStorage.removeItem(k);
  },
  clear() {
    activeStorage.clear();
  },
};

(globalThis as any).window = globalThis;
(globalThis as any).localStorage = localStorageProxy;
(globalThis as any).sessionStorage = new MemoryStorage();

function clone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

async function runTests() {
  const { Database } = await import('../src/services/db');
  const {
    prepareErpSyncPayload,
    classifyFirestoreError,
    isQuotaExceededError,
  } = await import('../src/services/firebaseSync');

  type DatabaseState = ReturnType<typeof Database.getState>;

  const resetDbMemoryForSwitch = (target: MemoryStorage) => {
    activeStorage = target;
    (Database as any).state = null;
    (Database as any).remoteKnownIdsCache = null;
    (Database as any).pendingDeletionsCache = null;
    (Database as any).localDirtyIdsCache = null;
    (Database as any).lastPersistedFingerprints = new Map();
    (Database as any).lastPersistTimestampMs = 0;
    return Database.load();
  };

  // Helper para montar um estado base realista compartilhado no "servidor Firestore"
  const buildInitialServerState = (): DatabaseState => {
    pcAStorage.clear();
    pcBStorage.clear();
    const base = resetDbMemoryForSwitch(pcAStorage);
    const now = '2026-12-04T10:00:00.000Z';

    base.companies = [
      {
        id: 'comp-matriz',
        name: 'PC Material de Construção Ltda',
        tradeName: 'PC Material de Construção',
        cnpjCpf: '34.614.847/0001-88',
        type: 'matriz',
        status: 'ativo',
        city: 'Ribeira do Pombal',
        state: 'BA',
        createdAt: now,
      } as any,
      {
        id: 'comp-filial-1',
        name: 'PC Filial 01',
        tradeName: 'PC Filial 01',
        cnpjCpf: '34.614.847/0002-69',
        type: 'filial',
        status: 'ativo',
        city: 'Ribeira do Pombal',
        state: 'BA',
        createdAt: now,
      } as any,
    ];
    base.currentCompanyId = 'comp-matriz';
    base.products = [
      {
        id: 'prod-1',
        companyId: 'comp-matriz',
        code: 'P001',
        barcode: '7890000000011',
        description: 'Cimento CP-II 50kg',
        unit: 'SC',
        type: 'revenda',
        category: 'Basicos',
        costPrice: 28,
        salePrice: 38,
        status: 'ativo',
        createdAt: now,
        updatedAt: now,
      } as any,
      {
        id: 'prod-2',
        companyId: 'comp-matriz',
        code: 'P002',
        barcode: '7890000000028',
        description: 'Argamassa AC-III 20kg',
        unit: 'SC',
        type: 'revenda',
        category: 'Basicos',
        costPrice: 18,
        salePrice: 29,
        status: 'ativo',
        createdAt: now,
        updatedAt: now,
      } as any,
    ];
    base.customers = [
      {
        id: 'cust-1',
        companyId: 'comp-matriz',
        code: 'C001',
        name: 'João Construções',
        type: 'PF',
        document: '111.111.111-11',
        status: 'ativo',
        createdAt: now,
        updatedAt: now,
      } as any,
      {
        id: 'cust-2',
        companyId: 'comp-matriz',
        code: 'C002',
        name: 'Maria Reformas',
        type: 'PF',
        document: '222.222.222-22',
        status: 'ativo',
        createdAt: now,
        updatedAt: now,
      } as any,
    ];
    base.orders = [
      {
        id: 'ord-1',
        companyId: 'comp-matriz',
        number: 'PED-0001',
        type: 'venda',
        date: now,
        customerId: 'cust-1',
        customerName: 'João Construções',
        items: [],
        subtotal: 38,
        discount: 0,
        total: 38,
        paymentMethod: 'dinheiro',
        status: 'concluido',
        createdAt: now,
        updatedAt: now,
      } as any,
      {
        id: 'ord-2',
        companyId: 'comp-matriz',
        number: 'PED-0002',
        type: 'venda',
        date: now,
        customerId: 'cust-2',
        customerName: 'Maria Reformas',
        items: [],
        subtotal: 29,
        discount: 0,
        total: 29,
        paymentMethod: 'pix',
        status: 'concluido',
        createdAt: now,
        updatedAt: now,
      } as any,
    ];
    base.auditLogs = [];
    base.stockMovements = [];
    base.stockBalances = [];
    base.accountsReceivable = [];
    base.accountsPayable = [];

    return clone(base);
  };

  // Inicializa ambos PC A e PC B sincronizados com o mesmo estado remoto inicial
  const seedBothComputers = (serverState: DatabaseState, syncTime: string) => {
    pcAStorage.clear();
    pcBStorage.clear();

    resetDbMemoryForSwitch(pcAStorage);
    Database.reconcileWithRemote(clone(serverState), syncTime);
    Database.markRemoteSynced(syncTime, clone(serverState), syncTime);

    resetDbMemoryForSwitch(pcBStorage);
    Database.reconcileWithRemote(clone(serverState), syncTime);
    Database.markRemoteSynced(syncTime, clone(serverState), syncTime);
  };

  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  const runCase = async (name: string, fn: () => Promise<string> | string) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail });
      console.log(`✅ [PASS] ${name} — ${detail}`);
    } catch (err: any) {
      results.push({ name, ok: false, detail: err?.message || String(err) });
      console.error(`❌ [FAIL] ${name} — ${err?.stack || err}`);
    }
  };

  // =========================================================================
  // TESTE 1: Dois computadores alterando produtos diferentes simultaneamente
  // =========================================================================
  await runCase('1. Dois computadores editando produtos diferentes simultaneamente', () => {
    let serverState = buildInitialServerState();
    const t0 = '2026-12-04T10:00:00.000Z';
    seedBothComputers(serverState, t0);

    // PC A altera prod-1 (preço 38 -> 45) e confirma no servidor
    const stateA = resetDbMemoryForSwitch(pcAStorage);
    stateA.products = stateA.products.map((p) =>
      p.id === 'prod-1' ? { ...p, salePrice: 45, description: 'Cimento CP-II 50kg (PC A)' } : p
    );
    Database.persist();
    const prepA = prepareErpSyncPayload({
      rawState: Database.getState(),
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin',
      isCurrentAdmin: true,
      lastRemoteStateSnapshot: serverState,
      lastRemoteUsersSnapshot: serverState.users,
      lastRemoteRegisteredCompanyIds: { 'comp-matriz': true, 'comp-filial-1': true },
    });
    assert.equal(prepA.hasWritableChanges, true, 'PC A deve detectar alteração em products');
    assert.deepEqual(
      Object.keys(prepA.payload.state),
      ['products'],
      'PC A deve enviar APENAS state.products no payload diferencial'
    );
    serverState = { ...serverState, ...clone(prepA.payload.state) };
    const tA = new Date().toISOString();
    Database.markRemoteSynced(tA, clone(serverState), tA);

    // PC B (sem ter recebido o snapshot de PC A, e ainda com relógio defasado no campo) altera prod-2 (29 -> 34)
    const stateB = resetDbMemoryForSwitch(pcBStorage);
    stateB.products = stateB.products.map((p) =>
      p.id === 'prod-2'
        ? { ...p, salePrice: 34, description: 'Argamassa AC-III 20kg (PC B)', updatedAt: '2026-12-04T09:55:00.000Z' }
        : p
    );
    Database.persist();

    // Simula a transação atômica do PC B lendo o serverState atualizado por PC A
    const computed = Database.computeReconciledState(Database.getState(), clone(serverState), tA, {
      baseRemoteState: null,
      hasPendingLocalChanges: true,
    });
    assert.equal(computed.merged, true);

    const mergedP1 = computed.mergedState.products.find((p) => p.id === 'prod-1');
    const mergedP2 = computed.mergedState.products.find((p) => p.id === 'prod-2');
    assert.equal(mergedP1?.salePrice, 45, 'Edição do PC A em prod-1 deve ser preservada');
    assert.equal(mergedP1?.description, 'Cimento CP-II 50kg (PC A)');
    assert.equal(mergedP2?.salePrice, 34, 'Edição do PC B em prod-2 deve ser preservada');
    assert.equal(mergedP2?.description, 'Argamassa AC-III 20kg (PC B)');

    return 'prod-1=R$45 (PC A) e prod-2=R$34 (PC B) ambos preservados; payload diferencial enviou apenas [products]';
  });

  // =========================================================================
  // TESTE 2: Dois computadores consultando e recebendo alterações sem loop
  // =========================================================================
  await runCase('2. Dois computadores consultando e recebendo alterações sem gravação de retorno', () => {
    let serverState = buildInitialServerState();
    const t0 = '2026-12-04T10:00:00.000Z';
    seedBothComputers(serverState, t0);

    // PC A altera prod-1 e grava no servidor
    const stateA = resetDbMemoryForSwitch(pcAStorage);
    stateA.products = stateA.products.map((p) =>
      p.id === 'prod-1' ? { ...p, salePrice: 41.5 } : p
    );
    Database.persist();
    serverState = clone(Database.getState());
    const tA = new Date().toISOString();
    Database.markRemoteSynced(tA, clone(serverState), tA);

    // PC B recebe o snapshot remoto de PC A
    resetDbMemoryForSwitch(pcBStorage);
    const recB = Database.reconcileWithRemote(clone(serverState), tA, {
      hasPendingLocalChanges: false,
    });

    assert.equal(recB.merged, true);
    assert.equal(recB.localUnsyncedChanges, false, 'PC B não pode sinalizar alterações locais pendentes ao receber snapshot');
    assert.equal(
      Database.getState().products.find((p) => p.id === 'prod-1')?.salePrice,
      41.5,
      'PC B deve exibir novo preço R$ 41,50'
    );

    const prepB = prepareErpSyncPayload({
      rawState: Database.getState(),
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin',
      isCurrentAdmin: true,
      lastRemoteStateSnapshot: serverState,
      lastRemoteUsersSnapshot: serverState.users,
      lastRemoteRegisteredCompanyIds: { 'comp-matriz': true, 'comp-filial-1': true },
    });
    assert.equal(prepB.hasWritableChanges, false, 'PC B não deve gerar nenhuma gravação de retorno');

    return 'PC B recebeu prod-1=R$41,50 com localUnsyncedChanges=false e 0 gravações de retorno';
  });

  // =========================================================================
  // TESTE 3: Exclusão de produto, cliente e pedido com computador desligado
  // =========================================================================
  await runCase('3. Exclusão de produto, cliente e pedido com PC B desligado (sem ressurreição)', () => {
    let serverState = buildInitialServerState();
    const t0 = '2026-12-04T10:00:00.000Z';
    seedBothComputers(serverState, t0);

    // PC A exclui prod-2, cust-2 e ord-2 enquanto PC B está desligado
    const stateA = resetDbMemoryForSwitch(pcAStorage);
    stateA.products = stateA.products.filter((p) => p.id !== 'prod-2');
    stateA.customers = stateA.customers.filter((c) => c.id !== 'cust-2');
    stateA.orders = stateA.orders.filter((o) => o.id !== 'ord-2');
    Database.persist();
    serverState = clone(Database.getState());
    const tDel = new Date().toISOString();
    Database.markRemoteSynced(tDel, clone(serverState), tDel);

    // PC B é religado do zero (F5 / boot frio -> baseRemoteState === null)
    resetDbMemoryForSwitch(pcBStorage);
    assert.equal(Database.getState().products.length, 2, 'Antes da reconciliação, PC B ainda tinha cache antigo com 2 produtos');

    const recB = Database.reconcileWithRemote(clone(serverState), tDel, {
      baseRemoteState: null,
      hasPendingLocalChanges: false,
    });

    const finalB = Database.getState();
    assert.equal(finalB.products.some((p) => p.id === 'prod-2'), false, 'prod-2 NÃO pode ressuscitar no PC B');
    assert.equal(finalB.customers.some((c) => c.id === 'cust-2'), false, 'cust-2 NÃO pode ressuscitar no PC B');
    assert.equal(finalB.orders.some((o) => o.id === 'ord-2'), false, 'ord-2 NÃO pode ressuscitar no PC B');
    assert.equal(finalB.products.some((p) => p.id === 'prod-1'), true, 'prod-1 deve permanecer');
    assert.equal(finalB.customers.some((c) => c.id === 'cust-1'), true, 'cust-1 deve permanecer');
    assert.equal(finalB.orders.some((o) => o.id === 'ord-1'), true, 'ord-1 deve permanecer');
    assert.equal(recB.localUnsyncedChanges, false, 'PC B não pode disparar gravação de retorno após receber exclusões');

    return 'prod-2, cust-2 e ord-2 removidos definitivamente no PC B após boot frio (0 ressurreições, 0 gravações de retorno)';
  });

  // =========================================================================
  // TESTE 4: Recuperação após perda de internet (criação + edição + exclusão offline)
  // =========================================================================
  await runCase('4. Recuperação após perda de internet preservando criações, edições e exclusões locais', () => {
    let serverState = buildInitialServerState();
    const t0 = '2026-12-04T10:00:00.000Z';
    seedBothComputers(serverState, t0);

    // Enquanto PC B está offline, PC A edita cust-1 e grava no servidor
    const stateA = resetDbMemoryForSwitch(pcAStorage);
    stateA.customers = stateA.customers.map((c) =>
      c.id === 'cust-1' ? { ...c, name: 'João Construções LTDA (Editado PC A)' } : c
    );
    Database.persist();
    serverState = clone(Database.getState());
    const tA = new Date().toISOString();
    Database.markRemoteSynced(tA, clone(serverState), tA);

    // PC B trabalha offline: cria prod-3, edita prod-1 e exclui prod-2
    const stateB = resetDbMemoryForSwitch(pcBStorage);
    stateB.products = stateB.products
      .filter((p) => p.id !== 'prod-2')
      .map((p) => (p.id === 'prod-1' ? { ...p, salePrice: 99 } : p));
    stateB.products.push({
      id: 'prod-3',
      companyId: 'comp-matriz',
      code: 'P003',
      description: 'Tijolo Cerâmico 8 Furos (Criado Offline)',
      unit: 'MIL',
      type: 'revenda',
      category: 'Basicos',
      costPrice: 550,
      salePrice: 780,
      status: 'ativo',
      createdAt: new Date().toISOString(),
    } as any);
    Database.persist();

    // Internet volta no PC B -> reconcilia com o servidor mais recente (que contém edição do PC A em cust-1)
    const recB = Database.reconcileWithRemote(clone(serverState), tA, {
      baseRemoteState: null,
      hasPendingLocalChanges: true,
    });

    const mergedB = Database.getState();
    assert.equal(recB.localUnsyncedChanges, true, 'PC B deve sinalizar alterações locais pendentes para envio');
    assert.equal(mergedB.products.find((p) => p.id === 'prod-1')?.salePrice, 99, 'Edição offline de prod-1 preservada');
    assert.equal(mergedB.products.some((p) => p.id === 'prod-2'), false, 'Exclusão offline de prod-2 preservada');
    assert.equal(mergedB.products.some((p) => p.id === 'prod-3'), true, 'Criação offline de prod-3 preservada');
    assert.equal(
      mergedB.customers.find((c) => c.id === 'cust-1')?.name,
      'João Construções LTDA (Editado PC A)',
      'Edição remota do PC A em cust-1 foi incorporada sem perda'
    );

    const prepB = prepareErpSyncPayload({
      rawState: mergedB,
      companyId: 'comp-matriz',
      updatedByUid: 'uid-admin',
      isCurrentAdmin: true,
      lastRemoteStateSnapshot: serverState,
      lastRemoteUsersSnapshot: serverState.users,
      lastRemoteRegisteredCompanyIds: { 'comp-matriz': true, 'comp-filial-1': true },
    });
    assert.equal(prepB.hasWritableChanges, true);
    assert.deepEqual(Object.keys(prepB.payload.state), ['products'], 'Reenvio pós-offline envia apenas [products]');

    return 'prod-1 editado, prod-2 excluído, prod-3 criado offline e cust-1 remoto todos preservados na reconexão';
  });

  // =========================================================================
  // TESTE 5: Login e troca de empresa sem gravações desnecessárias
  // =========================================================================
  await runCase('5. Troca de empresa e auditoria de sessão geram 0 gravações no Firebase', () => {
    const serverState = buildInitialServerState();
    const t0 = '2026-12-04T10:00:00.000Z';
    seedBothComputers(serverState, t0);

    resetDbMemoryForSwitch(pcAStorage);
    let persistTriggerCount = 0;
    const unsub = Database.onPersist(() => {
      persistTriggerCount += 1;
    });

    try {
      const switched1 = Database.setCurrentCompany('comp-filial-1');
      assert.equal(switched1, true);
      Database.addAuditLog('TROCA_EMPRESA', 'SISTEMA', 'comp-filial-1', 'Troca para filial', true);

      const switched2 = Database.setCurrentCompany('comp-matriz');
      assert.equal(switched2, true);
      Database.addAuditLog('LOGIN_SISTEMA', 'AUTENTICACAO', 'usr-admin', 'Login confirmado', true);

      assert.equal(persistTriggerCount, 0, 'Troca de empresa/login não pode disparar persistListeners');

      // Mesmo se syncToFirebase for invocado manualmente, diff diferencial ignora currentCompanyId e auditLogs locais?
      // Verifica que currentCompanyId nunca gera write quando auditLogs não mudou
      const stateWithoutLocalAudit = { ...Database.getState(), currentCompanyId: 'comp-filial-1', auditLogs: serverState.auditLogs };
      const prep = prepareErpSyncPayload({
        rawState: stateWithoutLocalAudit,
        companyId: 'comp-matriz',
        updatedByUid: 'uid-admin',
        isCurrentAdmin: true,
        lastRemoteStateSnapshot: serverState,
        lastRemoteUsersSnapshot: serverState.users,
        lastRemoteRegisteredCompanyIds: { 'comp-matriz': true, 'comp-filial-1': true },
      });
      assert.equal(prep.hasWritableChanges, false, 'Alteração apenas de currentCompanyId deve resultar em 0 gravações');
    } finally {
      unsub();
    }

    return '0 disparos de onPersist e hasWritableChanges=false na troca de empresa/login';
  });

  // =========================================================================
  // TESTE 6: Classificação de RESOURCE_EXHAUSTED, UNAVAILABLE e PERMISSION_DENIED
  // =========================================================================
  await runCase('6. Tratamento de RESOURCE_EXHAUSTED (não classificado como internet), UNAVAILABLE e PERMISSION_DENIED', () => {
    const quotaErr = Object.assign(
      new Error(
        "FirebaseError: [code=resource-exhausted]: Quota limit exceeded. Cause - Quota exceeded for quota metric 'Free daily write units per project (free tier database)'"
      ),
      { code: 'resource-exhausted' }
    );
    assert.equal(isQuotaExceededError(quotaErr), true);
    const classifiedQuota = classifyFirestoreError(quotaErr);
    assert.equal(classifiedQuota.code, 'QUOTA_EXCEEDED', 'RESOURCE_EXHAUSTED deve ser QUOTA_EXCEEDED');
    assert.equal(classifiedQuota.isTransient, false, 'QUOTA_EXHAUSTED não pode gerar retentativa automática');
    assert.notEqual(classifiedQuota.code, 'OFFLINE', 'QUOTA_EXHAUSTED nunca pode ser classificado como erro de internet');

    const permErr = Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' });
    const classifiedPerm = classifyFirestoreError(permErr);
    assert.equal(classifiedPerm.code, 'PERMISSION_DENIED');
    assert.equal(classifiedPerm.isTransient, false);

    const unavailErr = Object.assign(new Error('Could not reach Cloud Firestore backend.'), { code: 'unavailable' });
    const classifiedUnavail = classifyFirestoreError(unavailErr);
    assert.equal(classifiedUnavail.code, 'OFFLINE');
    assert.equal(classifiedUnavail.isTransient, true);

    const timeoutErr = new Error('deadline-exceeded: Tempo esgotado ao sincronizar transação no Firestore.');
    const classifiedTimeout = classifyFirestoreError(timeoutErr);
    assert.equal(classifiedTimeout.code, 'NETWORK_ERROR');
    assert.equal(classifiedTimeout.isTransient, true);

    return 'RESOURCE_EXHAUSTED->QUOTA_EXCEEDED(isTransient=false), PERMISSION_DENIED(isTransient=false), UNAVAILABLE/TIMEOUT classificados corretamente';
  });

  // =========================================================================
  // TESTE 7: updatedAt automático e eliminação de gravações duplicadas persist()+addAuditLog()
  // =========================================================================
  await runCase('7. Carimbo automático de updatedAt e eliminação de gravação duplicada em persist() + addAuditLog()', () => {
    const serverState = buildInitialServerState();
    const t0 = '2026-12-04T10:00:00.000Z';
    seedBothComputers(serverState, t0);

    const stateA = resetDbMemoryForSwitch(pcAStorage);
    const oldUpdatedAt = stateA.products.find((p) => p.id === 'prod-1')?.updatedAt;

    let persistCalls = 0;
    const unsub = Database.onPersist(() => {
      persistCalls += 1;
    });

    try {
      // Mutação SEM atualizar updatedAt manualmente (simula código legado)
      stateA.products = stateA.products.map((p) =>
        p.id === 'prod-1' ? { ...p, status: 'inativo' as const } : p
      );
      Database.persist();
      // Chamada imediata de addAuditLog SEM skipPersist=true (padrão antigo que causava 2 gravações)
      Database.addAuditLog('INATIVAR_PRODUTO', 'CADASTROS', 'prod-1', 'Produto inativado no teste');

      const updatedProd = Database.getState().products.find((p) => p.id === 'prod-1');
      assert.ok(updatedProd?.updatedAt, 'updatedAt deve estar preenchido');
      assert.notEqual(updatedProd?.updatedAt, oldUpdatedAt, 'updatedAt deve ser atualizado automaticamente em persist()');
      assert.equal(persistCalls, 1, 'persist() + addAuditLog() consecutivo deve disparar apenas 1 evento de sincronização');
      assert.equal(
        Database.getState().auditLogs.some((l) => l.action === 'INATIVAR_PRODUTO' && l.recordId === 'prod-1'),
        true,
        'Log de auditoria deve continuar gravado corretamente'
      );
    } finally {
      unsub();
    }

    return 'updatedAt carimbado automaticamente e apenas 1 disparo de sincronização para persist()+addAuditLog()';
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\nResumo: ${results.length - failed.length}/${results.length} testes aprovados.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Erro fatal na execução dos testes:', err);
  process.exit(1);
});
