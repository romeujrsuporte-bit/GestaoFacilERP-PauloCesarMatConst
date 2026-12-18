/**
 * Suíte automatizada de validação — Etapa 10 (Isolamento do Ambiente de Homologação)
 *
 * Executa 100% em memória / arquivos temporários, SEM qualquer conexão real ao Firebase,
 * SEM leitura/escrita no Firestore e SEM alterar dados ou configurações de produção.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import JSZip from 'jszip';

// Mock de localStorage/sessionStorage/navigator em Node.js antes de importar serviços do frontend
const storageMap = new Map<string, string>();
const sessionMap = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (storageMap.has(k) ? storageMap.get(k)! : null),
  setItem: (k: string, v: string) => storageMap.set(k, String(v)),
  removeItem: (k: string) => storageMap.delete(k),
  clear: () => storageMap.clear(),
  get length() {
    return storageMap.size;
  },
  key: (i: number) => Array.from(storageMap.keys())[i] ?? null,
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

import firebaseConfigJson from '../firebase-applet-config.json';
import {
  APP_ENV,
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
  IS_STAGING_ENV,
  PRODUCTION_FIREBASE_DATABASE_ID,
  PRODUCTION_FIREBASE_MESSAGING_SENDER_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  STAGING_ENVIRONMENT_BANNER_TEXT,
  getEnvironmentDocumentTitle,
  resolveFrontendFirebaseRuntimeConfig,
} from '../src/services/firebase';
import {
  Database,
  DEFAULT_ROLE_MENU_SECTIONS,
  DEFAULT_ROLE_SUB_ITEMS,
  STORAGE_ISOLATION_CONFIG,
  resolveLocalStorageIsolationConfig,
  validateDatabaseJsonImportOrigin,
} from '../src/services/db';
import { FirebaseSyncService, resolveSyncStorageKeys } from '../src/services/firebaseSync';
import {
  createLocalDatabaseBackupZip,
  restoreVariableExpensesFromBackupZip,
  validateBackupOriginForRestore,
} from '../src/services/firebaseBackup';
import { StagingEnvironmentBanner } from '../src/components/common/StagingEnvironmentBanner';
import {
  FIREBASE_RUNTIME_CONFIG,
  PLATFORM_OWNER_EMAIL,
  resolveServerFirebaseRuntimeConfig,
  setTokenVerifierForTesting,
} from '../server/monitoringAuth';
import {
  MonitoringStore,
  resolveMonitoringStorePath,
} from '../server/monitoringStore';
import {
  STAGING_EMAIL_DISABLED_MESSAGE,
  dispatchAdminAlertEmail,
  getEmailProviderConfigStatus,
  setEmailExecutorForTesting,
} from '../server/monitoringEmail';
import { createMonitoringRouter } from '../server/monitoringRoutes';
import { buildPwaManifestForEnvironment } from '../vite.config';
import type { ManagerialVariableExpense, User } from '../src/types';

let passedCount = 0;
let failedCount = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passedCount += 1;
    console.log(`  PASS: ${name}`);
  } catch (err) {
    failedCount += 1;
    console.error(`  FAIL: ${name}`);
    console.error(`        ${err instanceof Error ? err.message : String(err)}`);
  }
}

const VALID_STAGING_FRONTEND_ENV = {
  VITE_APP_ENV: 'homologacao',
  VITE_FIREBASE_API_KEY: 'AIzaSyFakeStagingKeyForUnitTestsOnly00000',
  VITE_FIREBASE_AUTH_DOMAIN: 'gestaofacilerp-homologacao.firebaseapp.com',
  VITE_FIREBASE_PROJECT_ID: 'gestaofacilerp-homologacao',
  VITE_FIREBASE_STORAGE_BUCKET: 'gestaofacilerp-homologacao.firebasestorage.app',
  VITE_FIREBASE_MESSAGING_SENDER_ID: '999999999999',
  VITE_FIREBASE_APP_ID: '1:999999999999:web:stagingtestappid000000',
  VITE_FIREBASE_DATABASE_ID: '(default)',
};

const VALID_STAGING_SERVER_ENV: NodeJS.ProcessEnv = {
  APP_ENV: 'homologacao',
  FIREBASE_PROJECT_ID: 'gestaofacilerp-homologacao',
  FIREBASE_DATABASE_ID: '(default)',
};

function makeAdminUser(): User {
  return {
    id: 'usr-admin-hml',
    name: 'Administrador Teste',
    login: 'admin',
    email: 'romeujr.suporte@gmail.com',
    role: 'admin',
    companyId: 'comp-matriz',
    defaultCompanyId: 'comp-matriz',
    status: 'ativo',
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
}

function makeSampleVariableExpense(): ManagerialVariableExpense {
  const nowIso = '2026-06-01T10:00:00.000Z';
  return {
    id: 'mve-test-001',
    companyId: 'comp-matriz',
    description: 'Imposto Simples Nacional (Simulado)',
    category: 'impostos_sobre_vendas',
    scope: 'geral',
    applicationRule: 'adicional',
    calculationType: 'percentual',
    base: 'faturamento_liquido',
    rate: 6,
    startDate: '2026-01-01',
    status: 'ativo',
    valueHistory: [
      {
        id: 'mveh-test-001',
        effectiveFrom: '2026-01-01',
        calculationType: 'percentual',
        base: 'faturamento_liquido',
        rate: 6,
        createdAt: nowIso,
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

async function runAll() {
  console.log('\n=== ETAPA 10: VERIFICAÇÃO DE ISOLAMENTO DO AMBIENTE DE HOMOLOGAÇÃO ===\n');

  // ---------------------------------------------------------------------------
  // 1. Homologação sem variáveis obrigatórias: inicialização bloqueada
  // ---------------------------------------------------------------------------
  await test('1.1 Frontend homologação sem nenhuma variável VITE_FIREBASE_* bloqueia inicialização (sem fallback ao JSON)', () => {
    assert.throws(
      () => resolveFrontendFirebaseRuntimeConfig({ VITE_APP_ENV: 'homologacao' }),
      /Inicialização bloqueada.*variáveis obrigatórias ausentes/i
    );
  });

  await test('1.2 Frontend homologação faltando apenas VITE_FIREBASE_DATABASE_ID bloqueia inicialização (impede configuração híbrida)', () => {
    const partial = { ...VALID_STAGING_FRONTEND_ENV, VITE_FIREBASE_DATABASE_ID: '' };
    assert.throws(
      () => resolveFrontendFirebaseRuntimeConfig(partial),
      /VITE_FIREBASE_DATABASE_ID/i
    );
  });

  await test('1.3 Backend homologação sem variáveis server-side bloqueia mesmo se VITE_* estiverem definidas', () => {
    assert.throws(
      () =>
        resolveServerFirebaseRuntimeConfig({
          APP_ENV: 'homologacao',
          VITE_FIREBASE_PROJECT_ID: 'gestaofacilerp-homologacao',
          VITE_FIREBASE_DATABASE_ID: '(default)',
        }),
      /variáveis server-side obrigatórias ausentes.*FIREBASE_PROJECT_ID.*FIREBASE_DATABASE_ID/i
    );
  });

  // ---------------------------------------------------------------------------
  // 2. Homologação apontando para Firebase de produção: inicialização bloqueada
  // ---------------------------------------------------------------------------
  await test('2.1 Frontend homologação apontando para projectId de produção bloqueia inicialização', () => {
    const badEnv = {
      ...VALID_STAGING_FRONTEND_ENV,
      VITE_FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
    };
    assert.throws(
      () => resolveFrontendFirebaseRuntimeConfig(badEnv),
      /Inicialização bloqueada por segurança.*PRODUÇÃO/i
    );
  });

  await test('2.2 Frontend homologação apontando para firestoreDatabaseId de produção bloqueia inicialização', () => {
    const badEnv = {
      ...VALID_STAGING_FRONTEND_ENV,
      VITE_FIREBASE_DATABASE_ID: PRODUCTION_FIREBASE_DATABASE_ID,
    };
    assert.throws(
      () => resolveFrontendFirebaseRuntimeConfig(badEnv),
      /Inicialização bloqueada por segurança.*PRODUÇÃO/i
    );
  });

  await test('2.3 Frontend homologação com authDomain ou apiKey de produção bloqueia inicialização', () => {
    assert.throws(
      () =>
        resolveFrontendFirebaseRuntimeConfig({
          ...VALID_STAGING_FRONTEND_ENV,
          VITE_FIREBASE_AUTH_DOMAIN: firebaseConfigJson.authDomain,
        }),
      /PRODUÇÃO/i
    );
    assert.throws(
      () =>
        resolveFrontendFirebaseRuntimeConfig({
          ...VALID_STAGING_FRONTEND_ENV,
          VITE_FIREBASE_API_KEY: firebaseConfigJson.apiKey,
        }),
      /PRODUÇÃO/i
    );
  });

  await test('2.4 Backend homologação apontando para projectId ou databaseId de produção bloqueia inicialização', () => {
    assert.throws(
      () =>
        resolveServerFirebaseRuntimeConfig({
          APP_ENV: 'homologacao',
          FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
          FIREBASE_DATABASE_ID: '(default)',
        }),
      /PRODUÇÃO/i
    );
    assert.throws(
      () =>
        resolveServerFirebaseRuntimeConfig({
          APP_ENV: 'homologacao',
          FIREBASE_PROJECT_ID: 'gestaofacilerp-homologacao',
          FIREBASE_DATABASE_ID: PRODUCTION_FIREBASE_DATABASE_ID,
        }),
      /PRODUÇÃO/i
    );
  });

  // ---------------------------------------------------------------------------
  // 3. Homologação com configuração completa: validação sem conexão real
  // ---------------------------------------------------------------------------
  await test('3.1 Frontend homologação com todas as 7 variáveis independentes valida corretamente sem conexão real', () => {
    const resolved = resolveFrontendFirebaseRuntimeConfig(VALID_STAGING_FRONTEND_ENV);
    assert.equal(resolved.appEnv, 'homologacao');
    assert.equal(resolved.isStaging, true);
    assert.equal(resolved.projectId, 'gestaofacilerp-homologacao');
    assert.equal(resolved.databaseId, '(default)');
    assert.notEqual(resolved.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
    assert.notEqual(resolved.databaseId, PRODUCTION_FIREBASE_DATABASE_ID);
  });

  await test('3.2 Backend homologação com variáveis server-side completas valida corretamente sem conexão real', () => {
    const resolved = resolveServerFirebaseRuntimeConfig(VALID_STAGING_SERVER_ENV);
    assert.equal(resolved.appEnv, 'homologacao');
    assert.equal(resolved.isStaging, true);
    assert.equal(resolved.projectId, 'gestaofacilerp-homologacao');
    assert.equal(resolved.databaseId, '(default)');
    assert.equal(resolved.autoEmailsEnabled, false);
  });

  // ---------------------------------------------------------------------------
  // 4. Produção: preservação do comportamento atual
  // ---------------------------------------------------------------------------
  await test('4.1 Produção padrão (sem VITE_APP_ENV/APP_ENV) preserva integralmente o projeto e banco atuais', () => {
    assert.equal(APP_ENV, 'producao');
    assert.equal(IS_STAGING_ENV, false);
    assert.equal(FIREBASE_PROJECT_ID, 'gestaofacilerp-paulocesarmc');
    assert.equal(
      FIREBASE_DATABASE_ID,
      'ai-studio-gestofcilerpbase-e1e7ac21-f8dc-4aab-91e2-8356a116d8b3'
    );

    const frontendProd = resolveFrontendFirebaseRuntimeConfig({});
    assert.equal(frontendProd.appEnv, 'producao');
    assert.equal(frontendProd.isStaging, false);
    assert.equal(frontendProd.projectId, firebaseConfigJson.projectId);
    assert.equal(frontendProd.databaseId, firebaseConfigJson.firestoreDatabaseId);

    const serverProd = resolveServerFirebaseRuntimeConfig({});
    assert.equal(serverProd.appEnv, 'producao');
    assert.equal(serverProd.isStaging, false);
    assert.equal(serverProd.projectId, firebaseConfigJson.projectId);
    assert.equal(serverProd.databaseId, firebaseConfigJson.firestoreDatabaseId);
    assert.equal(serverProd.autoEmailsEnabled, true);
    assert.equal(FIREBASE_RUNTIME_CONFIG.projectId, firebaseConfigJson.projectId);
  });

  await test('4.2 firebase-applet-config.json permanece rigorosamente inalterado com os identificadores de produção', () => {
    assert.equal(firebaseConfigJson.projectId, 'gestaofacilerp-paulocesarmc');
    assert.equal(
      firebaseConfigJson.firestoreDatabaseId,
      'ai-studio-gestofcilerpbase-e1e7ac21-f8dc-4aab-91e2-8356a116d8b3'
    );
  });

  // ---------------------------------------------------------------------------
  // 5. Isolamento das chaves de armazenamento local
  // ---------------------------------------------------------------------------
  await test('5.1 Chaves de localStorage em produção permanecem idênticas às atuais (sem migração ou perda)', () => {
    const prodKeys = resolveLocalStorageIsolationConfig({});
    assert.equal(prodKeys.appEnv, 'producao');
    assert.equal(prodKeys.dbKeyPrefix, 'omnicomercio_v1_');
    assert.equal(prodKeys.authSessionKey, 'omni_erp_auth_active');
    assert.equal(prodKeys.authRememberLoginKey, 'omni_erp_remembered_login');
    assert.equal(prodKeys.rememberedLoginKey, 'gestaofacil_remembered_login');
    assert.equal(prodKeys.needsMatrizSetupKey, 'gestaofacil_needs_matriz_setup');
    assert.equal(prodKeys.sidebarMinimizedKey, 'omni_sidebar_minimized');
    assert.equal(prodKeys.hideDashboardKpisKey, 'omni_hide_dashboard_kpis');
    assert.equal(STORAGE_ISOLATION_CONFIG.dbKeyPrefix, 'omnicomercio_v1_');
  });

  await test('5.2 Chaves de localStorage em homologação são totalmente isoladas por ambiente e projeto', () => {
    const prodKeys = resolveLocalStorageIsolationConfig({});
    const stagingKeys = resolveLocalStorageIsolationConfig(VALID_STAGING_FRONTEND_ENV);
    assert.equal(stagingKeys.appEnv, 'homologacao');
    assert.equal(stagingKeys.activeProjectId, 'gestaofacilerp-homologacao');
    assert.equal(stagingKeys.dbKeyPrefix, 'omnicomercio_v1_hml_gestaofacilerp-homologacao_');
    assert.notEqual(stagingKeys.dbKeyPrefix, prodKeys.dbKeyPrefix);
    assert.notEqual(stagingKeys.authSessionKey, prodKeys.authSessionKey);
    assert.notEqual(stagingKeys.rememberedLoginKey, prodKeys.rememberedLoginKey);
    assert.notEqual(stagingKeys.needsMatrizSetupKey, prodKeys.needsMatrizSetupKey);
    assert.notEqual(stagingKeys.sidebarMinimizedKey, prodKeys.sidebarMinimizedKey);
    assert.notEqual(stagingKeys.hideDashboardKpisKey, prodKeys.hideDashboardKpisKey);

    assert.throws(
      () =>
        resolveLocalStorageIsolationConfig({
          VITE_APP_ENV: 'homologacao',
          VITE_FIREBASE_PROJECT_ID: PRODUCTION_FIREBASE_PROJECT_ID,
        }),
      /projeto de produção/i
    );
  });

  // ---------------------------------------------------------------------------
  // 6 & 7. Isolamento da fila offline e do controle de quota
  // ---------------------------------------------------------------------------
  await test('6.1 Fila offline em homologação utiliza chave exclusiva e preserva chave de produção', () => {
    const prodSync = resolveSyncStorageKeys({
      appEnv: 'producao',
      projectId: PRODUCTION_FIREBASE_PROJECT_ID,
    });
    const stagingSync = resolveSyncStorageKeys({
      appEnv: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
    });

    assert.equal(prodSync.syncQueueKey, 'omni_erp_sync_queue_v1');
    assert.equal(stagingSync.syncQueueKey, 'omni_erp_sync_queue_v1_hml_gestaofacilerp-homologacao');
    assert.notEqual(stagingSync.syncQueueKey, prodSync.syncQueueKey);
  });

  await test('7.1 Controle de pausa por quota em homologação utiliza chave exclusiva e bloqueia projectId de produção', () => {
    const prodSync = resolveSyncStorageKeys({
      appEnv: 'producao',
      projectId: PRODUCTION_FIREBASE_PROJECT_ID,
    });
    const stagingSync = resolveSyncStorageKeys({
      appEnv: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
    });

    assert.equal(prodSync.quotaPauseKey, 'omni_erp_firestore_quota_pause_until_v1');
    assert.equal(
      stagingSync.quotaPauseKey,
      'omni_erp_firestore_quota_pause_until_v1_hml_gestaofacilerp-homologacao'
    );
    assert.notEqual(stagingSync.quotaPauseKey, prodSync.quotaPauseKey);

    assert.throws(
      () =>
        resolveSyncStorageKeys({
          appEnv: 'homologacao',
          projectId: PRODUCTION_FIREBASE_PROJECT_ID,
        }),
      /projeto de produção/i
    );
  });

  // ---------------------------------------------------------------------------
  // 8. Identificação correta da origem do backup
  // ---------------------------------------------------------------------------
  const adminUser = makeAdminUser();
  const baseState = JSON.parse(JSON.stringify(Database.getState()));
  baseState.users = [adminUser];
  baseState.currentUserId = adminUser.id;
  baseState.companies = [
    {
      id: 'comp-matriz',
      name: 'Empresa Modelo Homologação Ltda',
      tradeName: 'Modelo Matriz HML',
      cnpjCpf: '00.000.000/0001-91',
      type: 'matriz',
      status: 'ativo',
      phone: '',
      email: '',
      address: {
        street: 'Rua Teste',
        number: '1',
        neighborhood: 'Centro',
        city: 'Salvador',
        state: 'BA',
        zipCode: '40000-000',
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];
  baseState.currentCompanyId = 'comp-matriz';
  baseState.variableExpenses = [makeSampleVariableExpense()];

  let stagingBackupZipBuffer: Uint8Array = new Uint8Array();
  let prodBackupZipBuffer: Uint8Array = new Uint8Array();

  await test('8.1 Backup gerado em homologação grava ambienteOrigem, projectId e firestoreDatabaseId reais de homologação', async () => {
    const stagingResult = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: baseState,
      userOverride: adminUser,
      environmentOverride: {
        appEnv: 'homologacao',
        projectId: 'gestaofacilerp-homologacao',
        databaseId: '(default)',
      },
    });
    assert.equal(stagingResult.info.ambienteOrigem, 'homologacao');
    assert.equal(stagingResult.info.projetoFirebase.ambiente, 'homologacao');
    assert.equal(stagingResult.info.projetoFirebase.projectId, 'gestaofacilerp-homologacao');
    assert.equal(stagingResult.info.projetoFirebase.firestoreDatabaseId, '(default)');
    assert.equal(stagingResult.info.consultasFirestoreRealizadas.leituras, 0);

    stagingBackupZipBuffer = new Uint8Array(await stagingResult.zipBlob.arrayBuffer());
    const parsedZip = await JSZip.loadAsync(stagingBackupZipBuffer);
    const infoEntry = parsedZip.file('Backup_GestaoFacil/backup_info.json');
    assert.ok(infoEntry, 'backup_info.json deve existir no ZIP');
    const parsedInfo = JSON.parse(await infoEntry!.async('string'));
    assert.equal(parsedInfo.ambienteOrigem, 'homologacao');
    assert.equal(parsedInfo.projetoFirebase.projectId, 'gestaofacilerp-homologacao');
    assert.equal(parsedInfo.projetoFirebase.firestoreDatabaseId, '(default)');
  });

  await test('8.2 Backup gerado em produção grava ambienteOrigem=producao e identificadores de produção', async () => {
    const prodResult = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: baseState,
      userOverride: adminUser,
      environmentOverride: {
        appEnv: 'producao',
        projectId: PRODUCTION_FIREBASE_PROJECT_ID,
        databaseId: PRODUCTION_FIREBASE_DATABASE_ID,
      },
    });
    assert.equal(prodResult.info.ambienteOrigem, 'producao');
    assert.equal(prodResult.info.projetoFirebase.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
    assert.equal(
      prodResult.info.projetoFirebase.firestoreDatabaseId,
      PRODUCTION_FIREBASE_DATABASE_ID
    );
    prodBackupZipBuffer = new Uint8Array(await prodResult.zipBlob.arrayBuffer());
  });

  // ---------------------------------------------------------------------------
  // 9. Bloqueio de restauração entre ambientes diferentes
  // ---------------------------------------------------------------------------
  await test('9.1 Restauração de backup de PRODUÇÃO dentro da HOMOLOGAÇÃO é bloqueada', async () => {
    await assert.rejects(
      () =>
        restoreVariableExpensesFromBackupZip(prodBackupZipBuffer, {
          actor: adminUser,
          applyToLocalDb: false,
          targetEnvironment: {
            appEnv: 'homologacao',
            projectId: 'gestaofacilerp-homologacao',
            databaseId: '(default)',
          },
        }),
      /Restauração bloqueada por segurança/i
    );
  });

  await test('9.2 Restauração de backup de HOMOLOGAÇÃO dentro da PRODUÇÃO é bloqueada', async () => {
    await assert.rejects(
      () =>
        restoreVariableExpensesFromBackupZip(stagingBackupZipBuffer, {
          actor: adminUser,
          applyToLocalDb: false,
          targetEnvironment: {
            appEnv: 'producao',
            projectId: PRODUCTION_FIREBASE_PROJECT_ID,
            databaseId: PRODUCTION_FIREBASE_DATABASE_ID,
          },
        }),
      /Restauração bloqueada por segurança/i
    );
  });

  await test('9.3 Restauração no mesmo ambiente/projeto é permitida e ZIP sem backup_info.json é bloqueado em homologação', async () => {
    const okRestore = await restoreVariableExpensesFromBackupZip(stagingBackupZipBuffer, {
      actor: adminUser,
      applyToLocalDb: false,
      targetEnvironment: {
        appEnv: 'homologacao',
        projectId: 'gestaofacilerp-homologacao',
        databaseId: '(default)',
      },
    });
    assert.equal(okRestore.fileFound, true);
    assert.equal(okRestore.restoredItems.length, 1);

    const noInfoCheck = validateBackupOriginForRestore(null, {
      appEnv: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
      databaseId: '(default)',
    });
    assert.equal(noInfoCheck.allowed, false);
    assert.match(noInfoCheck.reason || '', /backup_info\.json/i);
  });

  // ---------------------------------------------------------------------------
  // 10. Separação do armazenamento de monitoramento
  // ---------------------------------------------------------------------------
  await test('10.1 Armazenamento de monitoramento em homologação usa arquivo separado, aceita MONITORING_STORE_PATH e bloqueia arquivo de produção', () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-staging-mon-'));
    try {
      const prodPath = resolveMonitoringStorePath({ env: {}, cwd: tmpBase });
      const stagingDefaultPath = resolveMonitoringStorePath({
        env: { APP_ENV: 'homologacao' },
        cwd: tmpBase,
      });
      const stagingCustomPath = resolveMonitoringStorePath({
        env: {
          APP_ENV: 'homologacao',
          MONITORING_STORE_PATH: 'custom-hml/store.json',
        },
        cwd: tmpBase,
      });

      assert.ok(prodPath.endsWith(path.join('.monitoring_data', 'monitoring-store.json')));
      assert.ok(
        stagingDefaultPath.endsWith(
          path.join('.monitoring_data', 'monitoring-store.homologacao.json')
        )
      );
      assert.notEqual(stagingDefaultPath, prodPath);
      assert.equal(stagingCustomPath, path.resolve(tmpBase, 'custom-hml/store.json'));

      assert.throws(
        () =>
          resolveMonitoringStorePath({
            env: {
              APP_ENV: 'homologacao',
              MONITORING_STORE_PATH: '.monitoring_data/monitoring-store.json',
            },
            cwd: tmpBase,
          }),
        /arquivo de produção/i
      );
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 11. Desativação de e-mails em homologação
  // ---------------------------------------------------------------------------
  await test('11.1 Envio de e-mails automáticos é rigorosamente desabilitado em homologação e preservado em produção', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-staging-mail-'));
    const sentEmails: Array<{ subject: string }> = [];
    setEmailExecutorForTesting(async (args) => {
      sentEmails.push({ subject: args.subject });
      return { provider: 'smtp', messageId: `mock-${sentEmails.length}` };
    });

    try {
      const stagingStore = new MonitoringStore(path.join(tmpDir, 'hml-store.json'), {
        env: { APP_ENV: 'homologacao' },
      });
      assert.equal(stagingStore.getAppEnv(), 'homologacao');
      assert.equal(stagingStore.isAutoEmailAllowed(), false);

      const dedupStaging = stagingStore.shouldSendDedupedAlert({
        dedupKey: 'test:staging:alert',
        severity: 'critico',
        cooldownMs: 60000,
      });
      assert.equal(dedupStaging.allowed, false);
      assert.match(dedupStaging.reason || '', /desabilitado no ambiente de homologação/i);

      const stagingLog = await dispatchAdminAlertEmail(stagingStore, {
        installationId: 'gf-cloud:gestaofacilerp-homologacao:comp-matriz',
        companyId: 'comp-matriz',
        companyName: 'Modelo Matriz HML',
        eventType: 'sync_failure',
        occurrenceTitle: 'Teste automático em homologação',
        description: 'Simulação em homologação não deve disparar e-mail.',
        severity: 'critico',
        interventionGuidance: 'Nenhuma ação — teste.',
        dedupKey: 'test:staging:alert',
        cooldownMs: 60000,
      });
      assert.equal(sentEmails.length, 0, 'Nenhum e-mail pode ser disparado em homologação');
      assert.match(stagingLog.errorDetail || '', /homologação/i);

      const prodStore = new MonitoringStore(path.join(tmpDir, 'prod-store.json'), {
        env: { APP_ENV: 'producao' },
      });
      assert.equal(prodStore.isAutoEmailAllowed(), true);
      const prodLog = await dispatchAdminAlertEmail(prodStore, {
        installationId: 'gf-cloud:gestaofacilerp-paulocesarmc:comp-matriz',
        companyId: 'comp-matriz',
        companyName: 'Empresa Produção Teste',
        eventType: 'sync_failure',
        occurrenceTitle: 'Teste controlado produção',
        description: 'Simulação em memória para confirmar preservação em produção.',
        severity: 'atencao',
        interventionGuidance: 'Verificar.',
        dedupKey: 'test:prod:alert',
        cooldownMs: 60000,
      });
      assert.equal(sentEmails.length, 1, 'Produção deve preservar envio automático normalmente');
      assert.equal(prodLog.status, 'sent');
    } finally {
      setEmailExecutorForTesting(null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 12. Identificação visual do ambiente (inclui R6: renderização SSR real)
  // ---------------------------------------------------------------------------
  await test('12.1 Identificação visual renderiza via SSR (renderToStaticMarkup) vazio em produção e banner completo em homologação, com título e manifesto PWA distintos (R6)', () => {
    assert.equal(STAGING_ENVIRONMENT_BANNER_TEXT, 'AMBIENTE DE HOMOLOGAÇÃO — DADOS DE TESTE');

    // Renderização React SSR real em PRODUÇÃO: deve retornar vazio
    const prodMarkup = renderToStaticMarkup(
      React.createElement(StagingEnvironmentBanner, {
        isStaging: false,
        projectId: PRODUCTION_FIREBASE_PROJECT_ID,
      })
    );
    assert.equal(prodMarkup, '', 'StagingEnvironmentBanner deve renderizar vazio em produção');

    // Renderização React SSR real em HOMOLOGAÇÃO: deve conter o texto exato e o projectId
    const stagingMarkup = renderToStaticMarkup(
      React.createElement(StagingEnvironmentBanner, {
        isStaging: true,
        projectId: 'gestaofacilerp-homologacao',
      })
    );
    assert.ok(
      stagingMarkup.includes('data-testid="staging-environment-banner"'),
      'Banner renderizado em homologação deve incluir data-testid'
    );
    assert.ok(
      stagingMarkup.includes('AMBIENTE DE HOMOLOGAÇÃO — DADOS DE TESTE'),
      'Banner renderizado em homologação deve exibir exatamente "AMBIENTE DE HOMOLOGAÇÃO — DADOS DE TESTE"'
    );
    assert.ok(
      stagingMarkup.includes('Projeto: gestaofacilerp-homologacao'),
      'Banner renderizado em homologação deve exibir o projectId de homologação'
    );

    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const bannerOccurrences = (appSource.match(/<StagingEnvironmentBanner\s*\/>/g) || []).length;
    assert.ok(
      bannerOccurrences >= 2,
      'StagingEnvironmentBanner deve estar presente na tela de login e na tela autenticada'
    );
    assert.ok(
      appSource.includes('document.title = getEnvironmentDocumentTitle(true)'),
      'App.tsx deve ajustar document.title apenas em homologação'
    );

    assert.equal(getEnvironmentDocumentTitle(false), 'Gestão Fácil ERP');
    assert.equal(
      getEnvironmentDocumentTitle(true),
      '[HOMOLOGAÇÃO] Gestão Fácil ERP — Dados de Teste'
    );

    const prodManifest = buildPwaManifestForEnvironment('');
    const stagingManifest = buildPwaManifestForEnvironment('homologacao');
    assert.equal(prodManifest.name, 'Gestão Fácil ERP');
    assert.equal(prodManifest.short_name, 'Gestão Fácil');
    assert.equal(stagingManifest.name, 'Gestão Fácil ERP — Homologação');
    assert.equal(stagingManifest.short_name, 'Gestão Fácil HML');
    assert.notEqual(stagingManifest.theme_color, prodManifest.theme_color);
  });

  // ===========================================================================
  // ETAPA 10.2 — COBERTURA COMPLETA DOS RISCOS R1, R2, R3, R4, R5 E R6
  // ===========================================================================

  // ---------------------------------------------------------------------------
  // 13. R1 — Proteção da importação/exportação JSON geral (Database + SettingsView)
  // ---------------------------------------------------------------------------
  await test('13.1 Exportação JSON inclui _backupOrigin inequívoco (ambiente, projectId, firestoreDatabaseId) e bloqueia produção -> homologação (R1)', () => {
    const prodJson = Database.exportDatabaseJSON({
      ambiente: 'producao',
      projectId: PRODUCTION_FIREBASE_PROJECT_ID,
      firestoreDatabaseId: PRODUCTION_FIREBASE_DATABASE_ID,
    });
    const parsedProd = JSON.parse(prodJson);
    assert.equal(parsedProd._backupOrigin.ambiente, 'producao');
    assert.equal(parsedProd._backupOrigin.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
    assert.equal(parsedProd._backupOrigin.firestoreDatabaseId, PRODUCTION_FIREBASE_DATABASE_ID);

    const beforeStateSnapshot = JSON.stringify(Database.getState());
    const result = Database.importDatabaseJSONWithResult(prodJson, {
      appEnv: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
      databaseId: '(default)',
    });
    assert.equal(result.ok, false, 'JSON de produção deve ser bloqueado na homologação');
    assert.match(result.error || '', /Restauração bloqueada por segurança/i);
    assert.equal(
      JSON.stringify(Database.getState()),
      beforeStateSnapshot,
      'Estado local não pode sofrer qualquer alteração quando importação falha'
    );
  });

  await test('13.2 Importação de JSON de homologação dentro da produção é bloqueada sem alterar estado local (R1)', () => {
    const stagingJsonRaw = Database.exportDatabaseJSON({
      ambiente: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
      firestoreDatabaseId: '(default)',
    });
    const mutatedStagingPayload = JSON.parse(stagingJsonRaw);
    mutatedStagingPayload.companies = [
      {
        ...(mutatedStagingPayload.companies?.[0] || baseState.companies[0]),
        name: 'MUTACAO_INDEVIDA_HML_NA_PROD',
      },
    ];
    const stagingJson = JSON.stringify(mutatedStagingPayload);

    const beforeStateSnapshot = JSON.stringify(Database.getState());
    const result = Database.importDatabaseJSONWithResult(stagingJson, {
      appEnv: 'producao',
      projectId: PRODUCTION_FIREBASE_PROJECT_ID,
      databaseId: PRODUCTION_FIREBASE_DATABASE_ID,
    });
    assert.equal(result.ok, false, 'JSON de homologação deve ser bloqueado na produção');
    assert.match(result.error || '', /Restauração bloqueada por segurança/i);
    assert.equal(
      JSON.stringify(Database.getState()),
      beforeStateSnapshot,
      'Estado local de produção deve permanecer intacto após bloqueio'
    );
  });

  await test('13.3 Importação de JSON sem _backupOrigin é bloqueada em homologação, metadado parcial/ambíguo é bloqueado em ambos, e legado compatível em produção é preservado (R1)', () => {
    const rawObj = JSON.parse(
      Database.exportDatabaseJSON({
        ambiente: 'producao',
        projectId: PRODUCTION_FIREBASE_PROJECT_ID,
        firestoreDatabaseId: PRODUCTION_FIREBASE_DATABASE_ID,
      })
    );
    delete rawObj._backupOrigin;
    const legacyJsonWithoutOrigin = JSON.stringify(rawObj);

    const beforeStateSnapshot = JSON.stringify(Database.getState());
    // Em homologação: bloqueado!
    const hmlResult = Database.importDatabaseJSONWithResult(legacyJsonWithoutOrigin, {
      appEnv: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
      databaseId: '(default)',
    });
    assert.equal(hmlResult.ok, false, 'JSON sem _backupOrigin deve ser bloqueado em homologação');
    assert.match(hmlResult.error || '', /metadados de origem/i);
    assert.equal(JSON.stringify(Database.getState()), beforeStateSnapshot);

    // Metadado parcial/ambíguo: bloqueado tanto em homologação quanto em produção
    const ambiguousCheckProd = validateDatabaseJsonImportOrigin(
      { _backupOrigin: { ambiente: 'producao', projectId: '' } },
      {
        appEnv: 'producao',
        projectId: PRODUCTION_FIREBASE_PROJECT_ID,
        databaseId: PRODUCTION_FIREBASE_DATABASE_ID,
      }
    );
    assert.equal(ambiguousCheckProd.allowed, false);

    // Projeto ou databaseId diferente mesmo com mesmo ambiente: bloqueado!
    const diffProjectCheck = validateDatabaseJsonImportOrigin(
      {
        _backupOrigin: {
          ambiente: 'homologacao',
          projectId: 'outro-projeto-hml',
          firestoreDatabaseId: '(default)',
        },
      },
      {
        appEnv: 'homologacao',
        projectId: 'gestaofacilerp-homologacao',
        databaseId: '(default)',
      }
    );
    assert.equal(diffProjectCheck.allowed, false);

    const diffDbCheck = validateDatabaseJsonImportOrigin(
      {
        _backupOrigin: {
          ambiente: 'homologacao',
          projectId: 'gestaofacilerp-homologacao',
          firestoreDatabaseId: 'outro-banco',
        },
      },
      {
        appEnv: 'homologacao',
        projectId: 'gestaofacilerp-homologacao',
        databaseId: '(default)',
      }
    );
    assert.equal(diffDbCheck.allowed, false);

    // Compatibilidade controlada em produção para JSON legado sem _backupOrigin
    const prodLegacyCheck = validateDatabaseJsonImportOrigin(rawObj, {
      appEnv: 'producao',
      projectId: PRODUCTION_FIREBASE_PROJECT_ID,
      databaseId: PRODUCTION_FIREBASE_DATABASE_ID,
    });
    assert.equal(prodLegacyCheck.allowed, true);
    assert.equal(prodLegacyCheck.hasOriginMetadata, false);

    // Mesmo ambiente/projeto/banco em homologação: permitido e remove _backupOrigin do estado salvo
    const validHmlJson = Database.exportDatabaseJSON({
      ambiente: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
      firestoreDatabaseId: '(default)',
    });
    const okHml = Database.importDatabaseJSONWithResult(validHmlJson, {
      appEnv: 'homologacao',
      projectId: 'gestaofacilerp-homologacao',
      databaseId: '(default)',
    });
    assert.equal(okHml.ok, true);
    assert.equal((Database.getState() as unknown as Record<string, unknown>)._backupOrigin, undefined);
  });

  await test('13.4 Falha na importação JSON nunca dispara sincronização com o Firebase (R1)', async () => {
    const settingsSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/settings/SettingsView.tsx'),
      'utf8'
    );
    const importCallIdx = settingsSource.indexOf('Database.importDatabaseJSONWithResult(');
    const guardIdx = settingsSource.indexOf('if (result.ok)', importCallIdx);
    const syncCallIdx = settingsSource.indexOf('FirebaseSyncService.syncToFirebase(', importCallIdx);

    assert.ok(importCallIdx > 0, 'SettingsView.tsx deve usar Database.importDatabaseJSONWithResult');
    assert.ok(guardIdx > importCallIdx, 'SettingsView.tsx deve verificar if (result.ok)');
    assert.ok(
      syncCallIdx > guardIdx,
      'FirebaseSyncService.syncToFirebase só pode ser chamado dentro de if (result.ok)'
    );

    // Simulação direta do fluxo de restauração com espião em FirebaseSyncService.syncToFirebase
    let syncAttempts = 0;
    const originalSync = FirebaseSyncService.syncToFirebase;
    (FirebaseSyncService as any).syncToFirebase = async () => {
      syncAttempts += 1;
      return { synced: true, message: 'mock' };
    };
    try {
      const prodJson = Database.exportDatabaseJSON({
        ambiente: 'producao',
        projectId: PRODUCTION_FIREBASE_PROJECT_ID,
        firestoreDatabaseId: PRODUCTION_FIREBASE_DATABASE_ID,
      });
      const res = Database.importDatabaseJSONWithResult(prodJson, {
        appEnv: 'homologacao',
        projectId: 'gestaofacilerp-homologacao',
        databaseId: '(default)',
      });
      if (res.ok) {
        await FirebaseSyncService.syncToFirebase(Database.getState());
      }
      assert.equal(res.ok, false);
      assert.equal(syncAttempts, 0, 'Nenhuma tentativa de sync com Firebase pode ocorrer após falha');
    } finally {
      (FirebaseSyncService as any).syncToFirebase = originalSync;
    }
  });

  // ---------------------------------------------------------------------------
  // 14. R2 — Isolamento de todas as 7 chaves adicionais de localStorage
  // ---------------------------------------------------------------------------
  await test('14.1 Todas as 7 chaves adicionais de localStorage são preservadas em produção e isoladas em homologação (R2)', () => {
    const prodKeys = resolveLocalStorageIsolationConfig({});
    const stagingKeys = resolveLocalStorageIsolationConfig(VALID_STAGING_FRONTEND_ENV);

    const expectedLegacyMap: Array<[keyof typeof prodKeys, string]> = [
      ['rememberedLoginKey', 'gestaofacil_remembered_login'],
      ['hideOverdueAlertKey', 'gestaofacil_hide_overdue_alert'],
      ['sidebarMenuConfigKey', 'gestaofacil_sidebar_menu_config'],
      ['userDashboardPrefsKey', 'gestaofacil_user_dashboard_prefs_v1'],
      ['discountTypeKey', 'omni_discount_type'],
      ['erpCitiesClearedKey', 'gestaofacil_erp_cities_cleared'],
      ['erpNeighborhoodsClearedKey', 'gestaofacil_erp_neighborhoods_cleared'],
    ];

    for (const [prop, legacyKey] of expectedLegacyMap) {
      assert.equal(
        prodKeys[prop],
        legacyKey,
        `Produção deve preservar exatamente a chave ${legacyKey}`
      );
      assert.equal(
        stagingKeys[prop],
        `${legacyKey}_hml_gestaofacilerp-homologacao`,
        `Homologação deve isolar a chave ${legacyKey} por ambiente e projeto`
      );
      assert.notEqual(stagingKeys[prop], prodKeys[prop]);
    }

    // Conferência estática de que os componentes não leem/gravam diretamente as literais fixas
    const filesToCheck: Array<{ relPath: string; forbiddenLiterals: string[] }> = [
      {
        relPath: 'src/components/auth/LoginView.tsx',
        forbiddenLiterals: ["'gestaofacil_remembered_login'", '"gestaofacil_remembered_login"'],
      },
      {
        relPath: 'src/components/orders/OrdersView.tsx',
        forbiddenLiterals: ["'omni_discount_type'", '"omni_discount_type"'],
      },
      {
        relPath: 'src/components/orders/QuickOrderDesk.tsx',
        forbiddenLiterals: ["'omni_discount_type'", '"omni_discount_type"'],
      },
      {
        relPath: 'src/components/orders/EditOrderModal.tsx',
        forbiddenLiterals: ["'omni_discount_type'", '"omni_discount_type"'],
      },
      {
        relPath: 'src/components/pos/PosView.tsx',
        forbiddenLiterals: ["'omni_discount_type'", '"omni_discount_type"'],
      },
      {
        relPath: 'src/components/excel/ExcelToolsView.tsx',
        forbiddenLiterals: [
          "'gestaofacil_erp_cities_cleared'",
          "'gestaofacil_erp_neighborhoods_cleared'",
        ],
      },
    ];

    for (const item of filesToCheck) {
      const content = fs.readFileSync(path.resolve(process.cwd(), item.relPath), 'utf8');
      for (const literal of item.forbiddenLiterals) {
        assert.equal(
          content.includes(literal),
          false,
          `${item.relPath} não deve conter chave fixa ${literal}; deve usar STORAGE_ISOLATION_CONFIG`
        );
      }
      assert.ok(
        content.includes('STORAGE_ISOLATION_CONFIG'),
        `${item.relPath} deve utilizar STORAGE_ISOLATION_CONFIG`
      );
    }
  });

  // ---------------------------------------------------------------------------
  // 15. R3 — Bloqueio total de e-mails em homologação (bypassDedup, test-email, provider status)
  // ---------------------------------------------------------------------------
  await test('15.1 Estado do provedor de e-mail é reportado como desabilitado em homologação mesmo com credenciais SMTP/Resend presentes (R3)', () => {
    const hmlStatusWithCreds = getEmailProviderConfigStatus({
      APP_ENV: 'homologacao',
      MONITORING_RESEND_API_KEY: 're_fake_key_should_be_ignored_in_staging',
      MONITORING_SMTP_HOST: 'smtp.fake.local',
      MONITORING_SMTP_USER: 'user@fake.local',
      MONITORING_SMTP_PASS: 'secret',
    });
    assert.equal(hmlStatusWithCreds.configured, false);
    assert.equal(hmlStatusWithCreds.provider, 'none');
    assert.equal(hmlStatusWithCreds.setupHint, STAGING_EMAIL_DISABLED_MESSAGE);

    const prodStatusWithCreds = getEmailProviderConfigStatus({
      APP_ENV: 'producao',
      MONITORING_RESEND_API_KEY: 're_fake_key_for_prod_status_check',
    });
    assert.equal(prodStatusWithCreds.configured, true);
    assert.equal(prodStatusWithCreds.provider, 'resend');
  });

  await test('15.2 Bloqueio total de envio em homologação inclui bypassDedup: true e endpoint POST /api/monitoring/test-email (R3)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-staging-mail-r3-'));
    const sentEmails: Array<{ subject: string }> = [];
    const ownerToken = 'mock-firebase-owner-token-r3-0001';
    setEmailExecutorForTesting(async (args) => {
      sentEmails.push({ subject: args.subject });
      return { provider: 'smtp', messageId: `mock-${sentEmails.length}` };
    });
    setTokenVerifierForTesting(async (token) => {
      if (token === ownerToken) {
        return {
          uid: 'uid-owner-r3',
          email: PLATFORM_OWNER_EMAIL,
          email_verified: true,
          firebase: { sign_in_provider: 'password' },
        };
      }
      throw new Error('Token inválido');
    });

    const stagingStore = new MonitoringStore(path.join(tmpDir, 'hml-store.json'), {
      env: { APP_ENV: 'homologacao' },
    });

    const app = express();
    app.use(express.json());
    app.use('/api/monitoring', createMonitoringRouter(stagingStore));
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      // 1) dispatchAdminAlertEmail com bypassDedup: true deve ser bloqueado
      const bypassLog = await dispatchAdminAlertEmail(stagingStore, {
        installationId: 'gf-cloud:gestaofacilerp-homologacao:comp-matriz',
        companyId: 'comp-matriz',
        companyName: 'Modelo Matriz HML',
        eventType: 'TEST_NOTIFICATION',
        occurrenceTitle: 'Tentativa direta com bypassDedup=true',
        description: 'Não pode disparar e-mail em homologação.',
        severity: 'critico',
        interventionGuidance: 'Bloqueado.',
        dedupKey: 'test:staging:bypass',
        cooldownMs: 0,
        bypassDedup: true,
      });
      assert.equal(sentEmails.length, 0, 'bypassDedup: true não pode disparar e-mail em homologação');
      assert.equal(bypassLog.provider, 'none');
      assert.equal(bypassLog.errorDetail, STAGING_EMAIL_DISABLED_MESSAGE);

      // 2) Endpoint HTTP POST /api/monitoring/test-email deve responder 403 e não enviar e-mail
      const port = (server.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/monitoring/test-email`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ownerToken}`,
        },
        body: JSON.stringify({ companyId: 'comp-matriz', companyName: 'Modelo Matriz HML' }),
      });
      assert.equal(response.status, 403, 'POST /api/monitoring/test-email deve retornar 403 em homologação');
      const body = (await response.json()) as {
        ok: boolean;
        blocked?: boolean;
        disabledInStaging?: boolean;
        error?: string;
        config?: { configured: boolean; provider: string };
      };
      assert.equal(body.ok, false);
      assert.equal(body.blocked, true);
      assert.equal(body.disabledInStaging, true);
      assert.equal(body.error, STAGING_EMAIL_DISABLED_MESSAGE);
      assert.equal(body.config?.configured, false);
      assert.equal(body.config?.provider, 'none');
      assert.equal(sentEmails.length, 0, 'Zero e-mails podem ser disparados via POST /test-email em homologação');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      setTokenVerifierForTesting(null);
      setEmailExecutorForTesting(null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 16. R4 — Bloqueio de configuração parcial/híbrida em produção (frontend e backend)
  // ---------------------------------------------------------------------------
  await test('16.1 Frontend em produção bloqueia configuração parcial/híbrida e aceita 0 variáveis (JSON) ou todas as 7 variáveis coerentes (R4)', () => {
    // 1 variável definida -> bloqueado
    assert.throws(
      () =>
        resolveFrontendFirebaseRuntimeConfig({
          VITE_FIREBASE_PROJECT_ID: 'outro-projeto-parcial',
        }),
      /parcial\/híbrida detectada/i
    );

    // 6 de 7 variáveis definidas (faltando DATABASE_ID) -> bloqueado
    assert.throws(
      () =>
        resolveFrontendFirebaseRuntimeConfig({
          VITE_FIREBASE_API_KEY: 'AIzaSyProdCompleteOverrideTest0000000',
          VITE_FIREBASE_AUTH_DOMAIN: 'prod-custom.firebaseapp.com',
          VITE_FIREBASE_PROJECT_ID: 'prod-custom',
          VITE_FIREBASE_STORAGE_BUCKET: 'prod-custom.firebasestorage.app',
          VITE_FIREBASE_MESSAGING_SENDER_ID: '123456789012',
          VITE_FIREBASE_APP_ID: '1:123456789012:web:prodcustom000000',
        }),
      /VITE_FIREBASE_DATABASE_ID/i
    );

    // 0 variáveis -> usa firebase-applet-config.json integralmente
    const pureJson = resolveFrontendFirebaseRuntimeConfig({});
    assert.equal(pureJson.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
    assert.equal(pureJson.databaseId, PRODUCTION_FIREBASE_DATABASE_ID);

    // Todas as 7 variáveis coerentes -> aceito sem misturar com JSON
    const fullEnv = resolveFrontendFirebaseRuntimeConfig({
      VITE_FIREBASE_API_KEY: 'AIzaSyProdCompleteOverrideTest0000000',
      VITE_FIREBASE_AUTH_DOMAIN: 'prod-custom.firebaseapp.com',
      VITE_FIREBASE_PROJECT_ID: 'prod-custom',
      VITE_FIREBASE_STORAGE_BUCKET: 'prod-custom.firebasestorage.app',
      VITE_FIREBASE_MESSAGING_SENDER_ID: '123456789012',
      VITE_FIREBASE_APP_ID: '1:123456789012:web:prodcustom000000',
      VITE_FIREBASE_DATABASE_ID: 'prod-custom-db',
    });
    assert.equal(fullEnv.appEnv, 'producao');
    assert.equal(fullEnv.projectId, 'prod-custom');
    assert.equal(fullEnv.databaseId, 'prod-custom-db');
  });

  await test('16.2 Backend em produção bloqueia configuração parcial/híbrida e aceita 0 ou 2 variáveis coerentes (R4)', () => {
    // Apenas FIREBASE_PROJECT_ID -> bloqueado
    assert.throws(
      () =>
        resolveServerFirebaseRuntimeConfig({
          FIREBASE_PROJECT_ID: 'outro-projeto-parcial',
        }),
      /parcial\/híbrida detectada.*FIREBASE_DATABASE_ID/i
    );

    // Apenas FIREBASE_DATABASE_ID -> bloqueado
    assert.throws(
      () =>
        resolveServerFirebaseRuntimeConfig({
          FIREBASE_DATABASE_ID: 'outro-banco-parcial',
        }),
      /parcial\/híbrida detectada.*FIREBASE_PROJECT_ID/i
    );

    // Nenhuma variável -> usa JSON de produção
    const pureJson = resolveServerFirebaseRuntimeConfig({});
    assert.equal(pureJson.projectId, PRODUCTION_FIREBASE_PROJECT_ID);
    assert.equal(pureJson.databaseId, PRODUCTION_FIREBASE_DATABASE_ID);

    // Ambas coerentes -> aceito
    const fullEnv = resolveServerFirebaseRuntimeConfig({
      FIREBASE_PROJECT_ID: 'prod-custom',
      FIREBASE_DATABASE_ID: 'prod-custom-db',
    });
    assert.equal(fullEnv.appEnv, 'producao');
    assert.equal(fullEnv.projectId, 'prod-custom');
    assert.equal(fullEnv.databaseId, 'prod-custom-db');
  });

  // ---------------------------------------------------------------------------
  // 17. R5 — Bloqueio de VITE_FIREBASE_MESSAGING_SENDER_ID igual ao de produção
  // ---------------------------------------------------------------------------
  await test('17.1 Frontend homologação bloqueia VITE_FIREBASE_MESSAGING_SENDER_ID, storageBucket e appId iguais aos de produção (R5)', () => {
    assert.equal(PRODUCTION_FIREBASE_MESSAGING_SENDER_ID, firebaseConfigJson.messagingSenderId);

    assert.throws(
      () =>
        resolveFrontendFirebaseRuntimeConfig({
          ...VALID_STAGING_FRONTEND_ENV,
          VITE_FIREBASE_MESSAGING_SENDER_ID: PRODUCTION_FIREBASE_MESSAGING_SENDER_ID,
        }),
      /PRODUÇÃO/i
    );

    assert.throws(
      () =>
        resolveFrontendFirebaseRuntimeConfig({
          ...VALID_STAGING_FRONTEND_ENV,
          VITE_FIREBASE_STORAGE_BUCKET: firebaseConfigJson.storageBucket,
        }),
      /PRODUÇÃO/i
    );

    assert.throws(
      () =>
        resolveFrontendFirebaseRuntimeConfig({
          ...VALID_STAGING_FRONTEND_ENV,
          VITE_FIREBASE_APP_ID: firebaseConfigJson.appId,
        }),
      /PRODUÇÃO/i
    );
  });

  console.log(`\nResumo Etapa 10 + 10.2: ${passedCount} aprovados, ${failedCount} falhas.\n`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

runAll().catch((err) => {
  console.error('Erro inesperado na suíte verify-staging-isolation:', err);
  process.exit(1);
});
