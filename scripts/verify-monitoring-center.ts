import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createMonitoringRouter } from '../server/monitoringRoutes.ts';
import { MonitoringStore } from '../server/monitoringStore.ts';
import {
  PLATFORM_OWNER_EMAIL,
  setTokenVerifierForTesting,
} from '../server/monitoringAuth.ts';
import { setEmailExecutorForTesting } from '../server/monitoringEmail.ts';

interface SentEmailCapture {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
}

const TOKEN_DIRECTORY: Record<
  string,
  { uid: string; email: string; email_verified: boolean; firebase: { sign_in_provider: string } }
> = {
  'mock-firebase-token-platform-owner-0001': {
    uid: 'uid-owner',
    email: 'romeujr.suporte@gmail.com',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'mock-firebase-token-client-admin-0002': {
    uid: 'uid-client-admin',
    email: 'admin.cliente@empresaxyz.com.br',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'mock-firebase-token-gerente-geral-0003': {
    uid: 'uid-gerente',
    email: 'gerente@empresaxyz.com.br',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'mock-firebase-token-financeiro-0004': {
    uid: 'uid-financeiro',
    email: 'financeiro@empresaxyz.com.br',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'mock-firebase-token-balconista-0005': {
    uid: 'uid-balconista',
    email: 'balconista@empresaxyz.com.br',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'mock-firebase-token-vendedor-externo-0006': {
    uid: 'uid-vendedor',
    email: 'vendedor@empresaxyz.com.br',
    email_verified: true,
    firebase: { sign_in_provider: 'password' },
  },
  'mock-firebase-token-anonymous-0007': {
    uid: 'uid-anon',
    email: 'romeujr.suporte@gmail.com',
    email_verified: false,
    firebase: { sign_in_provider: 'anonymous' },
  },
};

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-monitoring-test-'));
  const storePath = path.join(tmpDir, 'monitoring-store.json');
  const store = new MonitoringStore(storePath);

  const sentEmails: SentEmailCapture[] = [];

  setTokenVerifierForTesting(async (idToken: string) => {
    const entry = TOKEN_DIRECTORY[idToken];
    if (!entry) {
      throw new Error('Invalid token');
    }
    return entry;
  });

  setEmailExecutorForTesting(async (args) => {
    sentEmails.push(args);
    return { provider: 'smtp', messageId: `mock-msg-${sentEmails.length}` };
  });

  const app = express();
  app.use('/api', express.json({ limit: '256kb' }));
  app.use('/api/monitoring', createMonitoringRouter(store));

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const address = server.address();
  assert(address && typeof address === 'object', 'Failed to bind test HTTP server');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // =========================================================================
    // TESTE 1 & 2: Autorização exclusiva do Administrador Geral e bloqueio de
    // todos os demais perfis + chamadas diretas sem token / anônimas / falsificadas
    // =========================================================================
    const unauthDashboard = await fetch(`${baseUrl}/api/monitoring/dashboard`);
    assert.equal(unauthDashboard.status, 401, 'Dashboard sem token deve retornar 401');

    const unauthAuthCheck = await fetch(`${baseUrl}/api/monitoring/auth-check`);
    assert.equal(unauthAuthCheck.status, 401, 'auth-check sem token deve retornar 401');

    const anonCheck = await fetch(`${baseUrl}/api/monitoring/auth-check`, {
      headers: { Authorization: 'Bearer mock-firebase-token-anonymous-0007' },
    });
    assert.equal(anonCheck.status, 401, 'Sessão anônima deve ser rejeitada mesmo com e-mail igual');

    const nonOwnerTokens = [
      'mock-firebase-token-client-admin-0002',
      'mock-firebase-token-gerente-geral-0003',
      'mock-firebase-token-financeiro-0004',
      'mock-firebase-token-balconista-0005',
      'mock-firebase-token-vendedor-externo-0006',
    ];

    for (const token of nonOwnerTokens) {
      // Testa auth-check, dashboard, test-email e ack (inclusive tentando falsificar headers)
      const r1 = await fetch(`${baseUrl}/api/monitoring/auth-check`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'X-User-Email': PLATFORM_OWNER_EMAIL,
          'X-Role': 'master_admin',
        },
      });
      assert.equal(r1.status, 403, `Perfil não autorizado (${token}) deve receber 403 no auth-check`);

      const r2 = await fetch(`${baseUrl}/api/monitoring/dashboard`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(r2.status, 403, `Perfil não autorizado (${token}) deve receber 403 no dashboard`);
      const body2 = (await r2.json()) as Record<string, unknown>;
      assert.equal(body2.authorized, false);
      assert.equal(body2.documentMonitoring, undefined, 'Nenhum dado técnico pode vazar para não autorizados');

      const r3 = await fetch(`${baseUrl}/api/monitoring/test-email`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ recipient: 'attacker@evil.test' }),
      });
      assert.equal(r3.status, 403, `Perfil não autorizado (${token}) deve receber 403 no test-email`);
    }

    // Administrador Geral (romeujr.suporte@gmail.com) autorizado
    const ownerCheck = await fetch(`${baseUrl}/api/monitoring/auth-check`, {
      headers: { Authorization: 'Bearer mock-firebase-token-platform-owner-0001' },
    });
    assert.equal(ownerCheck.status, 200, 'Administrador Geral deve receber 200 no auth-check');
    const ownerCheckJson = (await ownerCheck.json()) as { authorized: boolean; email: string };
    assert.equal(ownerCheckJson.authorized, true);
    assert.equal(ownerCheckJson.email, PLATFORM_OWNER_EMAIL);

    // =========================================================================
    // TESTE 3: Ingestão write-only autenticada (sem vazamento de leitura) e
    // gatilhos de tamanho de documento (70%, 85%, 95%) com deduplicação
    // =========================================================================
    const ingestBase = {
      installationMode: 'cloud',
      projectId: 'gestaofacilerp-paulocesarmc',
      databaseId: 'ai-studio-gestofcilerpbase-e1e7ac21-f8dc-4aab-91e2-8356a116d8b3',
      companyId: 'comp-matriz',
      companyName: 'PC Material de Construção Ltda',
      companyTradeName: 'PC Material de Construção',
      companyType: 'matriz',
    };

    const postIngest = async (payload: Record<string, unknown>, token = 'mock-firebase-token-balconista-0005') => {
      const res = await fetch(`${baseUrl}/api/monitoring/ingest`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ...ingestBase, ...payload }),
      });
      assert.equal(res.status, 202, 'Ingestão autenticada deve retornar 202');
      const json = (await res.json()) as Record<string, unknown>;
      assert.deepEqual(json, { accepted: true }, 'Ingestão deve ser write-only e retornar apenas { accepted: true }');
    };

    // 65% (normal) -> NÃO dispara e-mail
    await postIngest({
      kind: 'document_size',
      documentPath: 'erp_sync/comp-matriz',
      bytes: Math.round(1048576 * 0.65),
      maxBytes: 1048576,
      collectionBreakdown: [
        { key: 'products', bytes: 400000, count: 616, percentOfDoc: 58.7 },
        { key: 'stockBalances', bytes: 120000, count: 650, percentOfDoc: 17.6 },
      ],
    });
    assert.equal(sentEmails.length, 0, '65% não deve disparar alerta por e-mail');

    // 72% (informativo >= 70%) -> Dispara 1 e-mail para romeujr.suporte@gmail.com
    await postIngest({
      kind: 'document_size',
      documentPath: 'erp_sync/comp-matriz',
      bytes: Math.round(1048576 * 0.72),
      maxBytes: 1048576,
    });
    assert.equal(sentEmails.length, 1, '72% deve disparar 1 e-mail informativo');
    assert.equal(sentEmails[0].to, PLATFORM_OWNER_EMAIL);
    assert(sentEmails[0].text.includes('PC Material de Construção'), 'E-mail deve conter nome da empresa');
    assert(sentEmails[0].text.includes('INFORMATIVO'), 'E-mail de 72% deve conter nível INFORMATIVO');
    assert(sentEmails[0].text.includes('Data e horário:'), 'E-mail deve conter data e horário');
    assert(sentEmails[0].text.includes('Descrição objetiva do problema:'), 'E-mail deve conter descrição objetiva');
    assert(sentEmails[0].text.includes('Orientação sobre intervenção administrativa:'), 'E-mail deve conter orientação');

    // 73% (ainda na mesma faixa 70%) -> Deve ser DEDUPLICADO (não envia novo e-mail)
    await postIngest({
      kind: 'document_size',
      documentPath: 'erp_sync/comp-matriz',
      bytes: Math.round(1048576 * 0.73),
      maxBytes: 1048576,
    });
    assert.equal(sentEmails.length, 1, 'Medição repetida na faixa de 70% deve ser deduplicada pelo cooldown');

    // 86% (atenção >= 85%) -> Escalonamento ignora cooldown e dispara imediatamente
    await postIngest({
      kind: 'document_size',
      documentPath: 'erp_sync/comp-matriz',
      bytes: Math.round(1048576 * 0.86),
      maxBytes: 1048576,
    });
    assert.equal(sentEmails.length, 2, 'Escalonamento para 86% deve disparar alerta de ATENÇÃO imediatamente');
    assert(sentEmails[1].text.includes('ATENÇÃO'), 'E-mail de 86% deve conter nível ATENÇÃO');

    // 96% (crítico >= 95%) -> Escalonamento ignora cooldown e dispara imediatamente
    await postIngest({
      kind: 'document_size',
      documentPath: 'erp_sync/comp-matriz',
      bytes: Math.round(1048576 * 0.96),
      maxBytes: 1048576,
    });
    assert.equal(sentEmails.length, 3, 'Escalonamento para 96% deve disparar alerta CRÍTICO imediatamente');
    assert(sentEmails[2].text.includes('CRÍTICO'), 'E-mail de 96% deve conter nível CRÍTICO');

    // 97% (ainda na faixa crítica 95%) -> Deduplicado
    await postIngest({
      kind: 'document_size',
      documentPath: 'erp_sync/comp-matriz',
      bytes: Math.round(1048576 * 0.97),
      maxBytes: 1048576,
    });
    assert.equal(sentEmails.length, 3, 'Medição repetida na faixa crítica 95% deve ser deduplicada');

    // =========================================================================
    // TESTE 4: Consumo observado Firebase, Sincronização, Backups e Saúde
    // =========================================================================
    await postIngest({
      kind: 'firebase_ops',
      reads: 42,
      writes: 15,
      deletes: 2,
      realtimeUpdates: 19,
    });

    await postIngest({
      kind: 'sync_status',
      status: 'error',
      isOnline: true,
      pendingCount: 2,
      failedCount: 1,
      retryAttemptsDelta: 1,
      lastSyncAt: new Date().toISOString(),
      lastErrorCode: 'UNAVAILABLE',
      lastErrorMessage: 'Falha temporária de comunicação com o Firestore.',
      eventType: 'communication_error',
    });
    assert.equal(sentEmails.length, 4, 'Erro de comunicação de sincronização deve disparar e-mail ao Administrador Geral');

    await postIngest({
      kind: 'backup_event',
      backupType: 'remote_firestore',
      status: 'sucesso',
      fileName: 'backup-gestao-facil-2026.zip',
      totalRecords: 1450,
      collectionsCount: 18,
      confirmedInCloud: true,
      hasPendingSync: false,
      operatorName: 'Administrador Geral',
      operatorRole: 'admin',
    });

    await postIngest({
      kind: 'backup_event',
      backupType: 'local',
      status: 'falha',
      errorMessage: 'Espaço insuficiente para gerar arquivo ZIP.',
      operatorName: 'Gerente',
      operatorRole: 'gerente',
    });
    assert.equal(sentEmails.length, 5, 'Falha de backup deve disparar e-mail crítico ao Administrador Geral');

    // =========================================================================
    // TESTE 5: Dashboard consolidado para o Administrador Geral + Transparência
    // =========================================================================
    const dashRes = await fetch(`${baseUrl}/api/monitoring/dashboard`, {
      headers: { Authorization: 'Bearer mock-firebase-token-platform-owner-0001' },
    });
    assert.equal(dashRes.status, 200);
    const dash = (await dashRes.json()) as any;

    assert.equal(dash.authorized, true);
    assert.equal(dash.ownerEmail, PLATFORM_OWNER_EMAIL);
    assert.equal(dash.firebaseUsage.today.reads, 42);
    assert.equal(dash.firebaseUsage.today.writes, 15);
    assert.equal(dash.firebaseUsage.today.deletes, 2);
    assert.equal(dash.firebaseUsage.today.realtimeUpdates, 19);
    assert.equal(
      dash.firebaseProject.dataSourceTransparency.cloudMonitoringApiAvailable,
      false,
      'Deve informar explicitamente que Cloud Monitoring API oficial não está integrada'
    );
    assert.equal(dash.documentMonitoring.documents.length, 1);
    assert.equal(dash.documentMonitoring.documents[0].documentPath, 'erp_sync/comp-matriz');
    assert.equal(dash.documentMonitoring.documents[0].currentLevel, 'critico');
    assert.equal(dash.documentMonitoring.documents[0].history.length, 6);
    assert.equal(dash.syncMonitoring.totals.pendingOperations, 2);
    assert.equal(dash.syncMonitoring.totals.failedOperations, 1);
    assert.equal(dash.backupMonitoring.totalExecuted, 2);
    assert.equal(dash.backupMonitoring.failureCount, 1);
    assert(
      dash.systemHealth.events.some((e: any) => e.eventType === 'UNAUTHORIZED_ACCESS_ATTEMPT'),
      'Tentativas não autorizadas devem aparecer registradas nos eventos de segurança'
    );
    assert(
      dash.emailNotifications.logs.some((l: any) => l.status === 'skipped_duplicate'),
      'Logs de e-mail devem registrar eventos deduplicados'
    );

    // Confirma leitura de um evento de saúde
    const firstOpen = dash.systemHealth.events.find((e: any) => !e.acknowledged);
    assert(firstOpen, 'Deve haver ao menos um evento aberto para confirmar leitura');
    const ackRes = await fetch(`${baseUrl}/api/monitoring/health/${firstOpen.id}/ack`, {
      method: 'POST',
      headers: { Authorization: 'Bearer mock-firebase-token-platform-owner-0001' },
    });
    assert.equal(ackRes.status, 200);

    // E-mail de teste exclusivo para romeujr.suporte@gmail.com
    const testEmailRes = await fetch(`${baseUrl}/api/monitoring/test-email`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer mock-firebase-token-platform-owner-0001`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ companyId: 'comp-matriz', companyName: 'PC Material de Construção' }),
    });
    assert.equal(testEmailRes.status, 200);
    assert.equal(sentEmails.length, 6);
    assert.equal(sentEmails[5].to, PLATFORM_OWNER_EMAIL);

    // =========================================================================
    // TESTE 6: Verificação estática das telas de clientes (remoção dos alertas
    // técnicos e preservação dos alertas operacionais essenciais)
    // =========================================================================
    const bannerCode = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/common/OfflineNoticeBanner.tsx'),
      'utf8'
    );
    assert(
      !bannerCode.includes('Uso elevado do documento Firestore'),
      'Banner de tamanho de documento Firestore não deve mais aparecer nas telas dos clientes'
    );
    assert(
      !bannerCode.includes('Cota firestore!'),
      'Mensagem técnica "Cota firestore!" não deve mais aparecer nas telas dos clientes'
    );
    assert(
      bannerCode.includes('Sem conexão com a internet'),
      'Alerta operacional de dispositivo sem internet deve permanecer preservado'
    );
    assert(
      bannerCode.includes('Sincronização bloqueada por permissão de acesso') &&
        bannerCode.includes('Sessão de autenticação expirada'),
      'Alerta operacional de erro de permissão/autenticação deve permanecer preservado'
    );
    assert(
      bannerCode.includes('Sincronização temporariamente pendente'),
      'Alerta operacional limpo de sincronização pendente deve permanecer preservado'
    );

    const headerCode = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/layout/Header.tsx'),
      'utf8'
    );
    assert(
      !headerCode.includes('Cota firestore!'),
      'Header não deve exibir texto técnico "Cota firestore!" para clientes'
    );

    const sidebarCode = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/layout/Sidebar.tsx'),
      'utf8'
    );
    assert(
      sidebarCode.includes('Central de Monitoramento') && sidebarCode.includes('isPlatformOwner'),
      'Sidebar deve condicionar Central de Monitoramento à verificação de Administrador Geral'
    );

    const settingsCode = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/settings/SettingsView.tsx'),
      'utf8'
    );
    assert(
      !settingsCode.includes("id: 'settings_monitoring'"),
      'settings_monitoring não deve constar no catálogo editável de Menus do Sistema para admins de clientes'
    );

    // Verifica que todos os e-mails disparados tiveram exclusivamente o destinatário autorizado
    for (const email of sentEmails) {
      assert.equal(
        email.to,
        PLATFORM_OWNER_EMAIL,
        `Todos os e-mails devem ir exclusivamente para ${PLATFORM_OWNER_EMAIL}`
      );
    }

    console.log('✅ TODOS OS TESTES DA CENTRAL DE MONITORAMENTO PASSARAM COM SUCESSO!');
    console.log(`   • Perfis não autorizados bloqueados com HTTP 403/401: ${nonOwnerTokens.length + 3} cenários`);
    console.log(`   • Alertas 70% / 85% / 95% + deduplicação + escalonamento: VALIDADO`);
    console.log(`   • E-mails disparados exclusivamente para ${PLATFORM_OWNER_EMAIL}: ${sentEmails.length}`);
    console.log(`   • Limpeza de alertas técnicos + preservação de alertas operacionais: VALIDADO`);
  } finally {
    setTokenVerifierForTesting(null);
    setEmailExecutorForTesting(null);
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('❌ FALHA NOS TESTES DA CENTRAL DE MONITORAMENTO:', err);
  process.exit(1);
});
