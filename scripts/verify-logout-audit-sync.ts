/**
 * Testes automatizados isolados — Auditoria e Correção de Sincronização de auditLogs no Logout/Backup
 *
 * ATENÇÃO: Executa 100% em memória com mocks de localStorage/navigator — ZERO gravações no Firestore real.
 *
 * Cenários validados:
 * 1) Database.addAuditLog sem supressão silenciosa de 2500ms (e respeito a skipPersist = true explícito)
 * 2) Reconciliação canônica de auditLogs (timestamp DESC, id DESC) com janela capped (15/30) sem ping-pong
 * 3) Detecção diferencial em prepareErpSyncPayload e getLocalBackupSyncMetadata (sem falso positivo por ordem)
 * 4) Fluxo flushPendingSyncBeforeLogout: already_synced, offline (preserva fila), auth_required (preserva fila), e confirmação real
 * 5) Registro único de LOGOUT_EFETUADO antes do signOut sem duplicação pós-logout
 * 6) Auditoria estática dos pontos de entrada (LOGIN_SISTEMA, TROCA_EMPRESA, TROCA_PERFIL_USUARIO, LogoutBackupModal, logoutFirebase)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditLog } from '../src/types';

// Setup de ambiente browser em memória ANTES de importar módulos do app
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

let simulatedOnline = true;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  get: () => ({ onLine: simulatedOnline }),
});

function makeAuditLog(index: number, isoTimestamp: string, overrides?: Partial<AuditLog>): AuditLog {
  return {
    id: `AUD-TEST-${String(index).padStart(4, '0')}`,
    companyId: 'comp-matriz',
    userId: 'usr-admin',
    userName: 'Administrador Teste',
    action: 'TESTE_AUDITORIA',
    module: 'SEGURANCA',
    recordId: `REC-${index}`,
    details: `Evento de teste #${index}`,
    timestamp: isoTimestamp,
    ...overrides,
  };
}

async function runTests() {
  const { Database, DEFAULT_ROLE_MENU_SECTIONS, DEFAULT_ROLE_SUB_ITEMS } = await import(
    '../src/services/db'
  );
  const { FirebaseSyncService, prepareErpSyncPayload } = await import(
    '../src/services/firebaseSync'
  );

  let passed = 0;
  const check = (name: string, fn: () => void | Promise<void>) => ({ name, fn });

  const baseAdminUser = {
    id: 'usr-admin',
    name: 'Admin Teste',
    login: 'admin',
    email: 'romeujr.suporte@gmail.com',
    role: 'admin' as const,
    companyId: 'comp-matriz',
    defaultCompanyId: 'comp-matriz',
    status: 'ativo' as const,
    firebaseUid: 'uid-admin',
    permissions: {
      canEditProducts: true,
      canViewCosts: true,
      canDeleteRecords: true,
      canCancelSales: true,
      canAuthorizeDiscount: true,
      maxDiscountPercent: 30,
      canAccessFinancial: true,
      canAccessProduction: true,
      canAccessPurchases: true,
      canManageUsers: true,
      canAdjustStock: true,
      canCloseCashRegister: true,
      canViewGrossProfit: true,
      canViewNetProfit: true,
      canViewTotalRevenue: true,
      canViewProfitMargin: true,
      canViewProductCosts: true,
      canViewCashBalances: true,
      allowedMenuSections: [...DEFAULT_ROLE_MENU_SECTIONS.admin],
      allowedSubItems: [...DEFAULT_ROLE_SUB_ITEMS.admin],
    },
  };

  const resetCleanState = () => {
    storageMap.clear();
    sessionMap.clear();
    simulatedOnline = true;
    const state = Database.getState();
    state.users = [baseAdminUser];
    state.currentUserId = baseAdminUser.id;
    state.currentCompanyId = 'comp-matriz';
    state.auditLogs = [];
    Database.persist();
    Database.markRemoteSynced(new Date().toISOString(), JSON.parse(JSON.stringify(state)));
  };

  const tests = [
    check('1. Database.addAuditLog coalesce no mesmo tick síncrono mas NUNCA silencia logs em ciclos subsequentes (< 2500ms)', async () => {
      resetCleanState();
      let persistCount = 0;
      const unsub = Database.onPersist(() => {
        persistCount += 1;
      });
      try {
        // Persistência + addAuditLog síncrono no mesmo tick -> apenas 1 disparo de onPersist (sem gravação duplicada)
        Database.persist();
        assert.equal(persistCount, 1);
        Database.addAuditLog('EDICAO_SINCRONA', 'CADASTROS', 'prod-1', 'Log no mesmo tick síncrono');
        assert.equal(
          persistCount,
          1,
          'persist() + addAuditLog() no mesmo tick síncrono deve coalescer em 1 evento de sincronização'
        );
        assert.equal(Database.getState().auditLogs[0].action, 'EDICAO_SINCRONA');

        // Após virar a microtask (~1ms depois, muito abaixo do antigo bloqueio bugado de 2500ms),
        // um novo addAuditLog DEVE disparar onPersist para entrar na fila de sincronização!
        await Promise.resolve();
        Database.addAuditLog('LOGIN_SISTEMA', 'SEGURANCA', 'usr-admin', 'Login de teste logo após operação assíncrona');
        assert.equal(
          persistCount,
          2,
          'addAuditLog após operação assíncrona (< 2500ms) NÃO pode ser silenciado'
        );
        assert.equal(Database.getState().auditLogs[0].action, 'LOGIN_SISTEMA');

        // Log explícito com skipPersist = true continua gravando localmente sem disparar onPersist
        await Promise.resolve();
        Database.addAuditLog('BATCH_INTERNO', 'SISTEMA', 'batch-1', 'Log em lote', true);
        assert.equal(persistCount, 2, 'addAuditLog com skipPersist=true não deve disparar onPersist');
        assert.equal(Database.getState().auditLogs[0].action, 'BATCH_INTERNO');
      } finally {
        unsub();
      }
    }),

    check('2. Reconciliação canônica de auditLogs detecta log local novo na janela e evita ping-pong em histórico capped', () => {
      resetCleanState();
      const base = JSON.parse(JSON.stringify(Database.getState()));
      const syncIso = '2026-06-01T10:10:00.000Z';

      // Cria 35 logs ordenados cronologicamente (do mais antigo #1 ao mais recente #35)
      const allLogs = Array.from({ length: 35 }, (_, i) =>
        makeAuditLog(i + 1, new Date(Date.UTC(2026, 5, 1, 10, 0, i)).toISOString())
      ).reverse(); // índice 0 = #35 (mais recente)

      const cleanOpts = {
        hasPendingLocalChanges: false,
        localDirtyIds: {},
        pendingDeletions: {},
        hasPriorRemoteSync: true,
        isCleanStart: true,
        lastRemoteSyncTime: syncIso,
      };

      // Caso A: Remoto truncado em 15 itens; local tem todos os 35 (os 15 mais recentes são idênticos)
      const localStateA = { ...JSON.parse(JSON.stringify(base)), auditLogs: [...allLogs] };
      const remoteStateA = { ...JSON.parse(JSON.stringify(base)), auditLogs: allLogs.slice(0, 15) };
      const resA = Database.computeReconciledState(localStateA, remoteStateA, syncIso, cleanOpts);
      assert.equal(
        resA.localUnsyncedChanges,
        false,
        'Logs locais mais antigos fora da janela capped (15) NÃO devem marcar localUnsyncedChanges=true'
      );
      assert.equal(resA.mergedState.auditLogs[0].id, allLogs[0].id);

      // Caso B: Remoto truncado em 30 itens; local tem todos os 35 (30 mais recentes idênticos)
      const remoteStateB = { ...JSON.parse(JSON.stringify(base)), auditLogs: allLogs.slice(0, 30) };
      const resB = Database.computeReconciledState(localStateA, remoteStateB, syncIso, cleanOpts);
      assert.equal(
        resB.localUnsyncedChanges,
        false,
        'Logs locais mais antigos fora da janela capped (30) NÃO devem marcar localUnsyncedChanges=true'
      );

      // Caso C: Local tem 1 log NOVO (#36, mais recente que todos do remoto)
      const newLocalLog = makeAuditLog(36, new Date(Date.UTC(2026, 5, 1, 10, 5, 0)).toISOString(), {
        action: 'LOGIN_SISTEMA',
      });
      const localStateC = {
        ...JSON.parse(JSON.stringify(base)),
        auditLogs: [newLocalLog, ...allLogs],
      };
      const resC = Database.computeReconciledState(localStateC, remoteStateB, syncIso, cleanOpts);
      assert.equal(
        resC.localUnsyncedChanges,
        true,
        'Log local novo dentro da janela sincronizada DEVE marcar localUnsyncedChanges=true para subir ao Firestore'
      );
      assert.equal(resC.mergedState.auditLogs[0].id, newLocalLog.id);

      // Caso D: Mesmos logs em ordem invertida no remoto -> reconciliação canônica sem falso diff
      const remoteShuffled = {
        ...JSON.parse(JSON.stringify(base)),
        auditLogs: [...allLogs.slice(0, 10)].reverse(),
      };
      const localExact10 = {
        ...JSON.parse(JSON.stringify(base)),
        auditLogs: [...allLogs.slice(0, 10)],
      };
      const resD = Database.computeReconciledState(localExact10, remoteShuffled, syncIso, cleanOpts);
      assert.equal(
        resD.localUnsyncedChanges,
        false,
        'Mesmo conjunto de auditLogs em ordem diferente não deve gerar localUnsyncedChanges'
      );
      assert.equal(resD.mergedState.auditLogs[0].id, allLogs[0].id);
    }),

    check('3. prepareErpSyncPayload e getLocalBackupSyncMetadata comparam auditLogs canonicamente (sem falso positivo por ordem)', () => {
      resetCleanState();
      const logs = [
        makeAuditLog(1, '2026-06-01T10:00:01.000Z'),
        makeAuditLog(2, '2026-06-01T10:00:02.000Z'),
        makeAuditLog(3, '2026-06-01T10:00:03.000Z'),
      ];
      const state = Database.getState();
      state.auditLogs = [logs[2], logs[1], logs[0]]; // DESC
      Database.persist();

      // Snapshot remoto possui exatamente os mesmos 3 logs, mas em ordem invertida (ASC)
      const remoteSnapshot: Record<string, any> = JSON.parse(JSON.stringify(state));
      remoteSnapshot.auditLogs = [logs[0], logs[1], logs[2]];

      const preparedNoDiff = prepareErpSyncPayload({
        rawState: state,
        companyId: 'comp-matriz',
        updatedByUid: 'uid-admin',
        isCurrentAdmin: true,
        lastRemoteStateSnapshot: remoteSnapshot,
        lastRemoteUsersSnapshot: state.users,
        lastRemoteRegisteredCompanyIds: { 'comp-matriz': true },
      });
      assert.equal(
        preparedNoDiff.hasWritableChanges,
        false,
        'Mesmo conjunto de auditLogs em ordem diferente NÃO deve gerar gravação duplicada'
      );

      // Alimenta cache remoto no FirebaseSyncService e valida getLocalBackupSyncMetadata
      const syncAny = FirebaseSyncService as any;
      syncAny.lastRemoteStateSnapshot = JSON.parse(JSON.stringify(remoteSnapshot));
      syncAny.lastRemoteUsersSnapshot = JSON.parse(JSON.stringify(state.users));
      syncAny.lastRemoteRegisteredCompanyIds = { 'comp-matriz': true };
      syncAny.queue = [];
      syncAny.queueLoaded = true;
      syncAny.status.status = 'connected';
      syncAny.isSyncingInProgress = false;
      syncAny.pendingSyncRequested = false;
      if (syncAny.syncDebounceTimer) {
        clearTimeout(syncAny.syncDebounceTimer);
        syncAny.syncDebounceTimer = null;
      }

      const metaNoDiff = FirebaseSyncService.getLocalBackupSyncMetadata(state);
      assert.equal(metaNoDiff.hasUnsyncedLocalDiff, false);
      assert.equal(metaNoDiff.unsyncedModules.includes('auditLogs'), false);
      assert.equal(metaNoDiff.hasPendingSync, false);
      assert.equal(metaNoDiff.confirmedInCloud, true);

      // Agora adiciona 1 novo auditLog local não presente no remoto
      const log4 = makeAuditLog(4, '2026-06-01T10:00:04.000Z', { action: 'NOVA_ACAO' });
      state.auditLogs = [log4, ...state.auditLogs];

      const preparedWithDiff = prepareErpSyncPayload({
        rawState: state,
        companyId: 'comp-matriz',
        updatedByUid: 'uid-admin',
        isCurrentAdmin: true,
        lastRemoteStateSnapshot: remoteSnapshot,
        lastRemoteUsersSnapshot: state.users,
        lastRemoteRegisteredCompanyIds: { 'comp-matriz': true },
      });
      assert.equal(preparedWithDiff.hasWritableChanges, true);
      assert.ok(Array.isArray(preparedWithDiff.payload.state.auditLogs));
      assert.equal(preparedWithDiff.payload.state.auditLogs[0].id, log4.id);

      // Valida também que perfil não-admin (balconista) tem auditLogs como gravável
      const preparedBalconista = prepareErpSyncPayload({
        rawState: state,
        companyId: 'comp-matriz',
        updatedByUid: 'uid-balconista',
        isCurrentAdmin: false,
        actorRole: 'balconista',
        actorCompanyId: 'comp-matriz',
        lastRemoteStateSnapshot: remoteSnapshot,
        lastRemoteUsersSnapshot: state.users,
        lastRemoteRegisteredCompanyIds: { 'comp-matriz': true },
      });
      assert.equal(preparedBalconista.hasWritableChanges, true);
      assert.equal(preparedBalconista.payload.state.auditLogs[0].id, log4.id);

      const metaWithDiff = FirebaseSyncService.getLocalBackupSyncMetadata(state);
      assert.equal(metaWithDiff.hasUnsyncedLocalDiff, true);
      assert.equal(metaWithDiff.unsyncedModules.includes('auditLogs'), true);
      assert.equal(metaWithDiff.hasPendingSync, true);
      assert.equal(metaWithDiff.confirmedInCloud, false);
    }),

    check('4. flushPendingSyncBeforeLogout: already_synced, offline (fila preservada), auth_required (fila preservada) e confirmação real', async () => {
      resetCleanState();
      const syncAny = FirebaseSyncService as any;
      const state = Database.getState();
      const log1 = makeAuditLog(1, '2026-06-01T12:00:00.000Z', { action: 'LOGIN_SISTEMA' });
      state.auditLogs = [log1];
      Database.persist();

      // Estado sincronizado
      syncAny.lastRemoteStateSnapshot = JSON.parse(JSON.stringify(state));
      syncAny.lastRemoteUsersSnapshot = JSON.parse(JSON.stringify(state.users));
      syncAny.lastRemoteRegisteredCompanyIds = { 'comp-matriz': true };
      syncAny.queue = [];
      syncAny.queueLoaded = true;
      syncAny.status.status = 'connected';
      syncAny.isSyncingInProgress = false;
      syncAny.inFlightSyncPromise = null;
      syncAny.pendingSyncRequested = false;

      let syncToFirebaseCalls = 0;
      const originalSyncToFirebase = FirebaseSyncService.syncToFirebase;

      try {
        (FirebaseSyncService as any).syncToFirebase = async () => {
          syncToFirebaseCalls += 1;
          return true;
        };

        // Cenário A: Já sincronizado -> zero chamadas ao Firestore
        const resSynced = await FirebaseSyncService.flushPendingSyncBeforeLogout({ timeoutMs: 3000 });
        assert.equal(resSynced.reason, 'already_synced');
        assert.equal(resSynced.attempted, false);
        assert.equal(resSynced.synced, true);
        assert.equal(resSynced.confirmedInCloud, true);
        assert.equal(syncToFirebaseCalls, 0);

        // Adiciona novo auditLog pendente + item na fila
        const log2 = makeAuditLog(2, '2026-06-01T12:05:00.000Z', { action: 'EDICAO_TESTE' });
        state.auditLogs = [log2, ...state.auditLogs];
        syncAny.queue = [
          {
            id: 'syncop-test-1',
            operationKey: 'general:test-1',
            entityType: 'general',
            label: 'Alteração de teste',
            status: 'pending',
            attempts: 0,
            createdAt: '2026-06-01T12:05:00.000Z',
            updatedAt: '2026-06-01T12:05:00.000Z',
          },
        ];

        // Cenário B: Offline -> não descarta fila nem registros pendentes
        simulatedOnline = false;
        const resOffline = await FirebaseSyncService.flushPendingSyncBeforeLogout({ timeoutMs: 3000 });
        assert.equal(resOffline.reason, 'offline');
        assert.equal(resOffline.attempted, false);
        assert.equal(resOffline.synced, false);
        assert.equal(resOffline.metadata.hasPendingSync, true);
        assert.equal(resOffline.metadata.unsyncedModules.includes('auditLogs'), true);
        assert.equal(syncAny.queue.length, 1, 'Fila de sincronização NÃO pode ser apagada offline');
        assert.equal(syncAny.queue[0].status, 'pending');
        assert.equal(state.auditLogs[0].id, log2.id, 'Registro pendente em auditLogs preservado');

        // Cenário C: Online, porém sem auth.currentUser -> preserva fila intacta
        simulatedOnline = true;
        const resAuth = await FirebaseSyncService.flushPendingSyncBeforeLogout({ timeoutMs: 3000 });
        assert.equal(resAuth.reason, 'auth_required');
        assert.equal(resAuth.attempted, false);
        assert.equal(resAuth.synced, false);
        assert.equal(syncAny.queue.length, 1, 'Fila de sincronização NÃO pode ser apagada sem auth');
        assert.equal(syncAny.queue[0].status, 'pending');
        assert.equal(syncToFirebaseCalls, 0);

        // Cenário D: Simula confirmação real (com auth ativo simulado via stub de syncToFirebase + lastRemoteStateSnapshot)
        const { auth } = await import('../src/services/firebase');
        const origCurrentUserDesc = Object.getOwnPropertyDescriptor(auth, 'currentUser');
        Object.defineProperty(auth, 'currentUser', {
          configurable: true,
          get: () => ({ uid: 'uid-admin', email: 'romeujr.suporte@gmail.com' }),
        });

        try {
          (FirebaseSyncService as any).syncToFirebase = async () => {
            syncToFirebaseCalls += 1;
            // Simula commit confirmado pelo servidor Firestore
            syncAny.lastRemoteStateSnapshot = JSON.parse(JSON.stringify(Database.getState()));
            syncAny.queue[0].status = 'confirmed';
            syncAny.status.status = 'connected';
            return true;
          };

          const resConfirmed = await FirebaseSyncService.flushPendingSyncBeforeLogout({
            timeoutMs: 3000,
          });
          assert.equal(syncToFirebaseCalls, 1);
          assert.equal(resConfirmed.reason, 'synced');
          assert.equal(resConfirmed.attempted, true);
          assert.equal(resConfirmed.synced, true);
          assert.equal(resConfirmed.confirmedInCloud, true);
          assert.equal(resConfirmed.metadata.hasPendingSync, false);
          assert.equal(resConfirmed.metadata.unsyncedModules.length, 0);
        } finally {
          if (origCurrentUserDesc) {
            Object.defineProperty(auth, 'currentUser', origCurrentUserDesc);
          } else {
            delete (auth as any).currentUser;
          }
        }
      } finally {
        (FirebaseSyncService as any).syncToFirebase = originalSyncToFirebase;
      }
    }),

    check('5. Database.recordLogoutAuditLog grava LOGOUT_EFETUADO (detectado como diff para preLogoutSync) e logout({ skipAuditLog: true }) não duplica', () => {
      resetCleanState();
      const syncAny = FirebaseSyncService as any;
      syncAny.lastRemoteStateSnapshot = JSON.parse(JSON.stringify(Database.getState()));
      syncAny.lastRemoteUsersSnapshot = JSON.parse(JSON.stringify(Database.getState().users));
      syncAny.lastRemoteRegisteredCompanyIds = { 'comp-matriz': true };
      syncAny.queue = [];
      syncAny.queueLoaded = true;
      syncAny.status.status = 'connected';

      // recordLogoutAuditLog grava LOGOUT_EFETUADO no estado/localStorage sem agendar timer órfão pós-signOut
      let persistEvents = 0;
      const unsub = Database.onPersist(() => {
        persistEvents += 1;
      });
      try {
        Database.recordLogoutAuditLog();
        assert.equal(
          persistEvents,
          0,
          'recordLogoutAuditLog não agenda debounce órfão (o envio imediato é controlado pelo preLogoutSyncHandler antes de signOut)'
        );
        const logoutLogsBefore = Database.getState().auditLogs.filter(
          (l) => l.action === 'LOGOUT_EFETUADO'
        );
        assert.equal(logoutLogsBefore.length, 1);

        // E getLocalBackupSyncMetadata detecta imediatamente o LOGOUT_EFETUADO para que preLogoutSyncHandler envie antes do signOut
        const metaAfterRecord = FirebaseSyncService.getLocalBackupSyncMetadata(Database.getState());
        assert.equal(metaAfterRecord.hasUnsyncedLocalDiff, true);
        assert.equal(metaAfterRecord.unsyncedModules.includes('auditLogs'), true);

        Database.logout({ skipAuditLog: true });
        const logoutLogsAfter = Database.getState().auditLogs.filter(
          (l) => l.action === 'LOGOUT_EFETUADO'
        );
        assert.equal(
          logoutLogsAfter.length,
          1,
          'Database.logout({ skipAuditLog: true }) não deve duplicar LOGOUT_EFETUADO após signOut'
        );
      } finally {
        unsub();
      }
    }),

    check('6. Auditoria estática: LOGIN/TROCA/LOGOUT entram no fluxo de sync, backup executa após sync e firestore.rules intacto', () => {
      const root = process.cwd();
      const firebaseTs = fs.readFileSync(path.join(root, 'src/services/firebase.ts'), 'utf8');
      const headerTsx = fs.readFileSync(path.join(root, 'src/components/layout/Header.tsx'), 'utf8');
      const sidebarTsx = fs.readFileSync(path.join(root, 'src/components/layout/Sidebar.tsx'), 'utf8');
      const modalTsx = fs.readFileSync(
        path.join(root, 'src/components/common/LogoutBackupModal.tsx'),
        'utf8'
      );
      const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');

      // Nenhum destes eventos deve passar skipPersist = true
      assert.ok(
        !/addAuditLog\(\s*'LOGIN_SISTEMA'[^)]*,\s*true\s*\)/.test(firebaseTs),
        'LOGIN_SISTEMA não deve usar skipPersist=true'
      );
      assert.ok(
        !/addAuditLog\(\s*'TROCA_EMPRESA'[^)]*,\s*true\s*\)/.test(headerTsx),
        'TROCA_EMPRESA (Header) não deve usar skipPersist=true'
      );
      assert.ok(
        !/addAuditLog\(\s*'TROCA_EMPRESA'[^)]*,\s*true\s*\)/.test(sidebarTsx),
        'TROCA_EMPRESA (Sidebar) não deve usar skipPersist=true'
      );
      assert.ok(
        !/addAuditLog\(\s*'TROCA_PERFIL_USUARIO'[^)]*,\s*true\s*\)/.test(sidebarTsx),
        'TROCA_PERFIL_USUARIO (Sidebar) não deve usar skipPersist=true'
      );

      // logoutFirebase deve registrar LOGOUT_EFETUADO e chamar preLogoutSyncHandler ANTES de signOut(auth)
      const logoutFnIdx = firebaseTs.indexOf('export async function logoutFirebase');
      assert.ok(logoutFnIdx > 0);
      const logoutBody = firebaseTs.slice(logoutFnIdx, logoutFnIdx + 1200);
      const recordIdx = logoutBody.indexOf('Database.recordLogoutAuditLog()');
      const preSyncIdx = logoutBody.indexOf('preLogoutSyncHandler');
      const signOutIdx = logoutBody.indexOf('await signOut(auth)');
      const dbLogoutIdx = logoutBody.indexOf('Database.logout({ skipAuditLog: true })');
      assert.ok(
        recordIdx > 0 && preSyncIdx > recordIdx && signOutIdx > preSyncIdx && dbLogoutIdx > signOutIdx,
        'logoutFirebase deve executar na ordem: recordLogoutAuditLog -> preLogoutSyncHandler -> signOut(auth) -> Database.logout({ skipAuditLog: true })'
      );

      // LogoutBackupModal deve chamar flushPendingSyncBeforeLogout ANTES de createLocalDatabaseBackupZip dentro de startBackupProcess
      const startFnIdx = modalTsx.indexOf('const startBackupProcess = async ()');
      assert.ok(startFnIdx > 0);
      const startBody = modalTsx.slice(startFnIdx, startFnIdx + 2500);
      const flushIdx = startBody.indexOf('FirebaseSyncService.flushPendingSyncBeforeLogout');
      const zipIdx = startBody.indexOf('createLocalDatabaseBackupZip');
      assert.ok(
        flushIdx > 0 && zipIdx > flushIdx,
        'LogoutBackupModal deve sincronizar pendências ANTES de gerar o backup local ZIP'
      );
      assert.ok(
        !modalTsx.includes('clearSyncQueue') && !modalTsx.includes('removeItem(SYNC_QUEUE'),
        'LogoutBackupModal nunca pode limpar a fila de sincronização'
      );

      // firestore.rules deve continuar permitindo auditLogs
      assert.ok(rules.includes("'auditLogs'"), 'firestore.rules deve conter permissão para auditLogs');
    }),
  ];

  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ PASS: ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`❌ FAIL: ${t.name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  console.log(`\nResumo: ${passed}/${tests.length} testes passaram.`);
  if (passed !== tests.length) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Erro fatal ao executar testes:', err);
  process.exit(1);
});
