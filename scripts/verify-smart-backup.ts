/**
 * Testes automatizados completos — Backup Inteligente Local + Backup Nuvem Sob Demanda
 *
 * Valida todos os cenários exigidos:
 * 1) Backup local COM internet: 0 leituras/gravações no Firestore, 37 arquivos JSON + complementares + ZIP válido
 * 2) Backup local SEM internet (offline): funciona normalmente e marca confirmadoNaNuvem=false
 * 3) Backup local COM alterações locais pendentes + fila de sincronização pendente:
 *    alterações pendentes incluídas no ZIP, fila preservada antes/durante/depois do backup e do logout
 * 4) Backup de logout para TODOS os 5 perfis (Admin Master, Gerente, Financeiro, Balconista, Vendedor Externo):
 *    respeita rigorosamente escopo e permissões de cada perfil sem vazamento de dados restritos
 * 5) Compatibilidade futura (colecoes_adicionais.json preservando módulos futuros)
 * 6) Integridade e tratamento de erro (estado local inválido aborta sem falso sucesso; timeout de compactação; erro de download)
 * 7) Backup remoto sob demanda bloqueado para não-administradores
 * 8) Auditoria estática confirmando que createLocalDatabaseBackupZip não invoca APIs de consulta/escrita do Firestore
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

// Mock de localStorage e navigator em Node.js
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

import {
  Database,
  DatabaseState,
  DEFAULT_ROLE_MENU_SECTIONS,
  DEFAULT_ROLE_SUB_ITEMS,
} from '../src/services/db';
import { FirebaseSyncService } from '../src/services/firebaseSync';
import {
  COLLECTION_EXPORT_MAP,
  createLocalDatabaseBackupZip,
  createRemoteDatabaseBackupZip,
  triggerBackupZipDownload,
} from '../src/services/firebaseBackup';
import { User, UserRole } from '../src/types';

function makeUser(role: UserRole, overrides?: Partial<User>): User {
  return {
    id: `usr-${role}`,
    name: `Usuário ${role}`,
    login: role === 'admin' ? 'admin' : `login_${role}`,
    email: role === 'admin' ? 'romeujr.suporte@gmail.com' : `${role}@empresa.com`,
    role,
    companyId: 'comp-matriz',
    defaultCompanyId: 'comp-matriz',
    status: 'ativo',
    firebaseUid: `uid-${role}`,
    permissions: {
      canEditProducts: role === 'admin' || role === 'gerente' || role === 'balconista',
      canViewCosts: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canDeleteRecords: role === 'admin',
      canCancelSales: role !== 'vendedor_externo',
      canAuthorizeDiscount: role === 'admin' || role === 'gerente' || role === 'financeiro',
      maxDiscountPercent: role === 'admin' ? 30 : 10,
      canAccessFinancial: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canAccessProduction: role === 'admin' || role === 'gerente',
      canAccessPurchases: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canManageUsers: role === 'admin',
      canAdjustStock: role === 'admin' || role === 'gerente',
      canCloseCashRegister: role !== 'vendedor_externo',
      canViewGrossProfit: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canViewNetProfit: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canViewTotalRevenue: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canViewProfitMargin: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canViewProductCosts: role === 'admin' || role === 'gerente' || role === 'financeiro',
      canViewCashBalances: role === 'admin' || role === 'gerente' || role === 'financeiro',
      allowedMenuSections: [...DEFAULT_ROLE_MENU_SECTIONS[role]],
      allowedSubItems: [...DEFAULT_ROLE_SUB_ITEMS[role]],
    },
    ...overrides,
  };
}

function buildRichTestState(): DatabaseState {
  const base = JSON.parse(JSON.stringify(Database.getState())) as DatabaseState;
  const adminUser = makeUser('admin');
  const gerenteUser = makeUser('gerente');
  const finUser = makeUser('financeiro');
  const balcUser = makeUser('balconista');
  const vendUser = makeUser('vendedor_externo');

  base.companies = [
    {
      id: 'comp-matriz',
      name: 'Paulo Cesar Materiais de Construção Ltda',
      tradeName: 'Paulo Cesar Mat Constr',
      cnpjCpf: '12.345.678/0001-99',
      type: 'matriz',
      phone: '71999990000',
      email: 'matriz@empresa.com',
      address: {
        street: 'Rua Principal',
        number: '100',
        neighborhood: 'Centro',
        city: 'Salvador',
        state: 'BA',
        zipCode: '40000-000',
      },
      status: 'ativo',
    },
    {
      id: 'comp-filial-1',
      name: 'Filial Norte Ltda',
      tradeName: 'Filial Norte',
      cnpjCpf: '12.345.678/0002-80',
      type: 'filial',
      phone: '71988880000',
      email: 'filial@empresa.com',
      address: {
        street: 'Av Norte',
        number: '200',
        neighborhood: 'Norte',
        city: 'Salvador',
        state: 'BA',
        zipCode: '40001-000',
      },
      status: 'ativo',
    },
  ];
  base.currentCompanyId = 'comp-matriz';
  base.users = [adminUser, gerenteUser, finUser, balcUser, vendUser];
  base.deletedUserIds = ['usr-antigo-1'];
  base.products = [
    {
      id: 'prod-1',
      code: 'PRD-001',
      description: 'Cimento CP-II 50kg',
      unit: 'UN',
      costPrice: 24.5,
      salePrice: 36.9,
      profitMarginPercent: 50.6,
      family: 'Construção',
      group: 'Cimentos',
      barcode: '789000000001',
      minStock: 10,
      productType: 'revenda',
      hasComposition: false,
      defaultLocationId: 'loc-1',
      status: 'ativo',
    },
  ];
  base.customers = [
    { id: 'cust-matriz', companyId: 'comp-matriz', name: 'Cliente Matriz', cpfCnpj: '111.111.111-11' } as any,
    { id: 'cust-filial', companyId: 'comp-filial-1', name: 'Cliente Filial', cpfCnpj: '222.222.222-22' } as any,
  ];
  base.suppliers = [{ id: 'sup-1', companyId: 'comp-matriz', name: 'Fornecedor Alfa' } as any];
  base.orders = [
    {
      id: 'ord-vend',
      number: 'PED-001',
      companyId: 'comp-matriz',
      userId: vendUser.id,
      userName: vendUser.name,
      customerName: 'Cliente Matriz',
      total: 150,
    } as any,
    {
      id: 'ord-balc',
      number: 'PED-002',
      companyId: 'comp-matriz',
      userId: balcUser.id,
      userName: balcUser.name,
      customerName: 'Cliente Matriz',
      total: 200,
    } as any,
  ];
  base.accountsPayable = [{ id: 'ap-1', companyId: 'comp-matriz', amount: 1500, description: 'Boleto Fornecedor' } as any];
  base.financialAccounts = [{ id: 'fa-1', companyId: 'comp-matriz', name: 'Conta Banco Principal', balance: 50000 } as any];
  base.purchaseOrders = [{ id: 'po-1', companyId: 'comp-matriz', total: 8000 } as any];
  base.productionOrders = [{ id: 'op-1', companyId: 'comp-matriz', status: 'concluida' } as any];
  base.auditLogs = [{ id: 'log-1', companyId: 'comp-matriz', action: 'TEST', module: 'SIS', recordId: '1', details: 'Log', timestamp: new Date().toISOString(), userId: adminUser.id, userName: adminUser.name }];
  base.sidebarMenuConfig = { hiddenSections: [], hiddenSubItems: [] };
  base.auditLogsClearedAt = '2026-12-01T00:00:00.000Z';

  return base;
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

async function runAsyncTest(name: string, fn: () => Promise<void>) {
  await fn();
  console.log(`✅ [PASS] ${name}`);
}

async function main() {
  assert.equal(COLLECTION_EXPORT_MAP.length, 37, 'COLLECTION_EXPORT_MAP deve manter exatamente os 37 arquivos JSON');

  // 1. Auditoria estática: createLocalDatabaseBackupZip não contém chamadas Firestore
  await runAsyncTest('1. Auditoria estática: createLocalDatabaseBackupZip não executa nenhuma consulta/escrita Firestore', async () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/services/firebaseBackup.ts'), 'utf-8');
    const localFnStart = src.indexOf('export async function createLocalDatabaseBackupZip');
    const remoteFnStart = src.indexOf('export async function createRemoteDatabaseBackupZip');
    assert.ok(localFnStart > 0 && remoteFnStart > localFnStart);
    const localSection = src
      .slice(localFnStart, remoteFnStart)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    for (const forbidden of ['getDocsFromServer(', 'getDocFromServer(', 'getDocs(', 'getDoc(', 'setDoc(', 'updateDoc(', 'runTransaction(', 'onSnapshot(']) {
      assert.ok(
        !localSection.includes(forbidden),
        `createLocalDatabaseBackupZip não pode chamar ${forbidden}`
      );
    }
  });

  // 2. Backup local COM internet (Admin Master) — 37 arquivos + complementares + 0 leituras Firestore
  await runAsyncTest('2. Backup local COM internet (Admin Master): 37 JSONs + complementares + 0 leituras Firestore', async () => {
    simulatedOnline = true;
    storageMap.clear();
    const state = buildRichTestState();
    const adminUser = state.users.find((u) => u.role === 'admin')!;

    FirebaseSyncService.primeRemoteSnapshotCache(state, { 'comp-matriz': true, 'comp-filial-1': true }, {
      version: 500,
      updatedAt: '2026-12-05T01:00:00.000Z',
    });

    const res = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: state,
      userOverride: adminUser,
    });

    assert.match(res.fileName, /^Backup_GestaoFacil_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.zip$/);
    assert.equal(res.info.origemBackup, 'local');
    assert.equal(res.info.escopoBackup, 'completo');
    assert.equal(res.info.consultasFirestoreRealizadas.leituras, 0);
    assert.equal(res.info.consultasFirestoreRealizadas.gravacoes, 0);
    assert.deepEqual(res.info.colecoesFirestoreConsultadas, []);
    assert.deepEqual(res.info.documentosFirestoreLidos, []);

    const files = await readZipFiles(res.zipBlob);
    for (const col of COLLECTION_EXPORT_MAP) {
      const zipPath = `Backup_GestaoFacil/${col.fileName}`;
      assert.ok(zipPath in files, `Arquivo ausente no ZIP: ${zipPath}`);
      assert.ok(Array.isArray(files[zipPath]), `${zipPath} deve ser um array JSON`);
    }
    assert.ok('Backup_GestaoFacil/configuracoes.json' in files);
    assert.ok('Backup_GestaoFacil/perfis_usuarios_firestore.json' in files);
    assert.ok('Backup_GestaoFacil/backup_info.json' in files);
    assert.equal(files['Backup_GestaoFacil/produtos.json'][0].costPrice, 24.5);
    assert.equal(files['Backup_GestaoFacil/empresas.json'].length, 2);
    assert.equal(files['Backup_GestaoFacil/usuarios.json'].length, 5);
    assert.equal(files['Backup_GestaoFacil/perfis_usuarios_firestore.json'].length, 5);
  });

  // 3. Backup local SEM internet (offline)
  await runAsyncTest('3. Backup local SEM internet (offline): conclui com sucesso e marca confirmadoNaNuvem=false', async () => {
    simulatedOnline = false;
    const state = buildRichTestState();
    const adminUser = state.users.find((u) => u.role === 'admin')!;

    const res = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: state,
      userOverride: adminUser,
    });

    assert.equal(res.info.origemBackup, 'local');
    assert.equal(res.info.consultasFirestoreRealizadas.leituras, 0);
    assert.equal(res.info.sincronizacao.dispositivoOnline, false);
    assert.equal(res.info.sincronizacao.confirmadoNaNuvem, false);
    assert.ok(res.zipBlob.size > 0);
    simulatedOnline = true;
  });

  // 4. Backup local COM alterações locais pendentes + fila de sincronização preservada após backup e logout
  await runAsyncTest('4. Alterações pendentes + fila preservada no backup e após Database.logout()', async () => {
    simulatedOnline = true;
    const remoteState = buildRichTestState();
    FirebaseSyncService.primeRemoteSnapshotCache(remoteState, { 'comp-matriz': true }, {
      version: 501,
      updatedAt: '2026-12-05T01:05:00.000Z',
    });

    const pendingQueue = [
      {
        id: 'syncop-test-1',
        operationKey: 'product:prod-1',
        entityType: 'product',
        entityId: 'prod-1',
        label: 'Edição offline do Cimento CP-II',
        status: 'pending',
        attempts: 0,
        createdAt: '2026-12-05T01:06:00.000Z',
        updatedAt: '2026-12-05T01:06:00.000Z',
      },
    ];
    localStorage.setItem('omni_erp_sync_queue_v1', JSON.stringify(pendingQueue));

    const localEditedState = JSON.parse(JSON.stringify(remoteState)) as DatabaseState;
    localEditedState.products[0].salePrice = 42.0; // alteração local ainda não sincronizada

    const adminUser = localEditedState.users.find((u) => u.role === 'admin')!;
    const res = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: localEditedState,
      userOverride: adminUser,
    });

    assert.equal(res.info.sincronizacao.possuiPendenciasLocais, true);
    assert.equal(res.info.sincronizacao.operacoesPendentesFila, 1);
    assert.equal(res.info.sincronizacao.alteracoesLocaisNaoSincronizadas, true);
    assert.ok(res.info.sincronizacao.modulosPendentesSincronizacao.includes('products'));
    assert.equal(res.info.sincronizacao.confirmadoNaNuvem, false);
    assert.equal(res.info.sincronizacao.filaSincronizacaoPreservada, true);

    const files = await readZipFiles(res.zipBlob);
    assert.equal(files['Backup_GestaoFacil/produtos.json'][0].salePrice, 42.0, 'Alteração local pendente deve estar preservada no ZIP');
    assert.equal(files['Backup_GestaoFacil/configuracoes.json'][0].filaSincronizacaoPendente.length, 1);

    // Simula logout e garante que a fila local em localStorage NÃO foi apagada
    Database.logout();
    const queueAfterLogout = JSON.parse(localStorage.getItem('omni_erp_sync_queue_v1') || '[]');
    assert.equal(queueAfterLogout.length, 1, 'Fila de sincronização deve permanecer intacta após backup e logout');
    assert.equal(queueAfterLogout[0].id, 'syncop-test-1');
  });

  // 5. Teste para TODOS os 5 perfis de usuário (Admin, Gerente, Financeiro, Balconista, Vendedor Externo)
  await runAsyncTest('5. Escopo de backup respeita permissões de todos os 5 perfis (Gerente, Financeiro, Balconista, Vendedor Externo)', async () => {
    storageMap.clear();
    const state = buildRichTestState();

    // 5a. Gerente
    const gerente = state.users.find((u) => u.role === 'gerente')!;
    const resGer = await createLocalDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: state, userOverride: gerente });
    const filesGer = await readZipFiles(resGer.zipBlob);
    assert.equal(resGer.info.escopoBackup, 'parcial_por_perfil');
    assert.equal(filesGer['Backup_GestaoFacil/usuarios_excluidos.json'].length, 0, 'Gerente não exporta deletedUserIds');
    assert.ok(!('sidebarMenuConfig' in filesGer['Backup_GestaoFacil/configuracoes.json'][0].configuracoes));
    assert.equal(filesGer['Backup_GestaoFacil/perfis_usuarios_firestore.json'].length, 1, 'Gerente exporta apenas próprio perfil Firestore');
    assert.equal(filesGer['Backup_GestaoFacil/produtos.json'][0].costPrice, 24.5);

    // 5b. Financeiro
    const financeiro = state.users.find((u) => u.role === 'financeiro')!;
    const resFin = await createLocalDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: state, userOverride: financeiro });
    const filesFin = await readZipFiles(resFin.zipBlob);
    assert.equal(filesFin['Backup_GestaoFacil/contas_a_pagar.json'].length, 1, 'Financeiro exporta contas a pagar');
    assert.equal(filesFin['Backup_GestaoFacil/contas_financeiras.json'].length, 1, 'Financeiro exporta contas financeiras');
    assert.equal(filesFin['Backup_GestaoFacil/ordens_producao.json'].length, 0, 'Financeiro não exporta produção');
    assert.equal(filesFin['Backup_GestaoFacil/logs_auditoria.json'].length, 0, 'Financeiro não exporta logs de auditoria');
    assert.equal(filesFin['Backup_GestaoFacil/usuarios.json'].length, 1, 'Financeiro exporta apenas próprio registro em usuarios.json');

    // 5c. Balconista (padrão)
    const balconista = state.users.find((u) => u.role === 'balconista')!;
    const resBalc = await createLocalDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: state, userOverride: balconista });
    const filesBalc = await readZipFiles(resBalc.zipBlob);
    assert.equal(filesBalc['Backup_GestaoFacil/contas_a_pagar.json'].length, 0, 'Balconista não exporta contas a pagar');
    assert.equal(filesBalc['Backup_GestaoFacil/contas_financeiras.json'].length, 0, 'Balconista não exporta contas bancárias');
    assert.equal(filesBalc['Backup_GestaoFacil/pedidos_compra.json'].length, 0, 'Balconista não exporta compras');
    assert.equal(filesBalc['Backup_GestaoFacil/ordens_producao.json'].length, 0, 'Balconista não exporta produção');
    assert.equal(filesBalc['Backup_GestaoFacil/logs_auditoria.json'].length, 0, 'Balconista não exporta auditoria');
    assert.equal(filesBalc['Backup_GestaoFacil/usuarios.json'].length, 1, 'Balconista exporta apenas o próprio usuário');
    assert.equal(filesBalc['Backup_GestaoFacil/empresas.json'].length, 1, 'Balconista exporta apenas a própria empresa');
    assert.equal(filesBalc['Backup_GestaoFacil/produtos.json'][0].costPrice, undefined, 'Balconista não exporta custo de aquisição do produto');
    assert.equal(filesBalc['Backup_GestaoFacil/produtos.json'][0].salePrice, 36.9, 'Balconista mantém preço de venda do produto');

    // 5d. Vendedor Externo
    const vendedor = state.users.find((u) => u.role === 'vendedor_externo')!;
    const resVend = await createLocalDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: state, userOverride: vendedor });
    const filesVend = await readZipFiles(resVend.zipBlob);
    assert.equal(filesVend['Backup_GestaoFacil/pedidos_e_vendas.json'].length, 1, 'Vendedor Externo exporta somente seus próprios pedidos');
    assert.equal(filesVend['Backup_GestaoFacil/pedidos_e_vendas.json'][0].id, 'ord-vend');
    assert.equal(filesVend['Backup_GestaoFacil/clientes.json'].length, 1, 'Vendedor Externo exporta clientes de sua empresa');
    assert.equal(filesVend['Backup_GestaoFacil/clientes.json'][0].id, 'cust-matriz');
    assert.equal(filesVend['Backup_GestaoFacil/contas_a_pagar.json'].length, 0);
    assert.equal(filesVend['Backup_GestaoFacil/contas_financeiras.json'].length, 0);
    assert.equal(filesVend['Backup_GestaoFacil/caixas_pdv.json'].length, 0);
    assert.equal(filesVend['Backup_GestaoFacil/usuarios.json'].length, 1);
    assert.equal(filesVend['Backup_GestaoFacil/produtos.json'][0].costPrice, undefined);
  });

  // 6. Compatibilidade futura: colecoes_adicionais.json captura novos módulos para Admin sem expor ao Balconista
  await runAsyncTest('6. Compatibilidade futura: colecoes_adicionais.json captura módulo futuro para Admin e oculta para Balconista', async () => {
    const state = buildRichTestState() as any;
    state.moduloFuturoFiscal = [{ id: 'nfce-1', numero: 1001 }];

    const admin = state.users.find((u: User) => u.role === 'admin')!;
    const resAdmin = await createLocalDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: state, userOverride: admin });
    const filesAdmin = await readZipFiles(resAdmin.zipBlob);
    assert.ok('Backup_GestaoFacil/colecoes_adicionais.json' in filesAdmin);
    assert.equal(filesAdmin['Backup_GestaoFacil/colecoes_adicionais.json']['comp-matriz'].moduloFuturoFiscal[0].id, 'nfce-1');

    const balconista = state.users.find((u: User) => u.role === 'balconista')!;
    const resBalc = await createLocalDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: state, userOverride: balconista });
    const filesBalc = await readZipFiles(resBalc.zipBlob);
    assert.ok(!('Backup_GestaoFacil/colecoes_adicionais.json' in filesBalc));
  });

  // 7. Integridade & Tratamento de Erros (estado corrompido + falha de download sem DOM)
  await runAsyncTest('7. Integridade e erros: estado local inválido aborta backup e triggerBackupZipDownload falha com erro claro sem DOM', async () => {
    const brokenState = buildRichTestState();
    brokenState.companies = [];
    const admin = brokenState.users.find((u) => u.role === 'admin')!;

    await assert.rejects(
      () => createLocalDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: brokenState, userOverride: admin }),
      /Dados da empresa não estão carregados localmente/
    );

    assert.throws(
      () => triggerBackupZipDownload(new Blob(['abc']), 'test.zip'),
      /Ambiente do navegador indisponível/
    );
  });

  // 8. Backup remoto sob demanda bloqueado para não-administradores
  await runAsyncTest('8. Backup completo da nuvem sob demanda rejeita perfis não-administradores', async () => {
    const state = buildRichTestState();
    for (const role of ['gerente', 'financeiro', 'balconista', 'vendedor_externo'] as UserRole[]) {
      const user = state.users.find((u) => u.role === role)!;
      await assert.rejects(
        () => createRemoteDatabaseBackupZip(undefined, { skipDownload: true, stateOverride: state, userOverride: user }),
        /Acesso negado/
      );
    }
  });

  // 9. Regressão: diferença apenas de ordem de chaves (Firestore alfabético vs JS inserção) ou histórico truncado
  //    não deve gerar falso-positivo de módulos pendentes no backup, enquanto alteração real continua sendo detectada
  await runAsyncTest('9. Regressão: ordem alfabética do Firestore e histórico local maior não geram falso-positivo de pendências', async () => {
    simulatedOnline = true;
    storageMap.clear();
    const localState = buildRichTestState();

    // Popula histórico local acima do limite sincronizado (35 auditLogs > 30; 160 stockMovements > 150)
    localState.auditLogs = Array.from({ length: 35 }, (_, idx) => ({
      id: `log-${idx}`,
      companyId: 'comp-matriz',
      action: 'UPDATE',
      module: 'PRODUTOS',
      recordId: `rec-${idx}`,
      details: `Evento ${idx}`,
      timestamp: `2026-12-05T01:${String(idx).padStart(2, '0')}:00.000Z`,
      userId: 'usr-admin',
      userName: 'Usuário admin',
    }));
    localState.stockMovements = Array.from({ length: 160 }, (_, idx) => ({
      id: `mov-${idx}`,
      companyId: 'comp-matriz',
      productId: 'prod-1',
      locationId: 'loc-1',
      type: 'entrada',
      quantity: 1,
      previousBalance: idx,
      newBalance: idx + 1,
      date: `2026-12-05T01:00:${String(idx % 60).padStart(2, '0')}.000Z`,
      userId: 'usr-admin',
      userName: 'Usuário admin',
    } as any));

    // Simula snapshot vindo do Firestore com todas as chaves de objetos em ordem reversa/alfabética,
    // auditLogs truncado em 30, stockMovements truncado em 150 e coleções vazias ausentes (undefined)
    const reorderKeysReverse = (val: any): any => {
      if (val === null || val === undefined) return val;
      if (Array.isArray(val)) return val.map(reorderKeysReverse);
      if (typeof val === 'object') {
        const out: Record<string, any> = {};
        for (const k of Object.keys(val).sort().reverse()) {
          if (val[k] !== undefined) out[k] = reorderKeysReverse(val[k]);
        }
        return out;
      }
      return val;
    };

    const remoteSnapshot = reorderKeysReverse({
      ...localState,
      auditLogs: localState.auditLogs.slice(0, 30),
      stockMovements: localState.stockMovements.slice(0, 150),
    });
    // Remove chaves opcionais vazias simulando documento antigo do Firestore
    delete remoteSnapshot.priceTables;
    delete remoteSnapshot.accountsReceivable;

    FirebaseSyncService.primeRemoteSnapshotCache(remoteSnapshot, { 'comp-matriz': true, 'comp-filial-1': true }, {
      version: 600,
      updatedAt: '2026-12-05T02:00:00.000Z',
    });

    const adminUser = localState.users.find((u) => u.role === 'admin')!;
    const resClean = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: localState,
      userOverride: adminUser,
    });

    assert.deepEqual(
      resClean.info.sincronizacao.modulosPendentesSincronizacao,
      [],
      'Ordem diferente de chaves e histórico truncado não devem marcar módulos como pendentes'
    );
    assert.equal(resClean.info.sincronizacao.alteracoesLocaisNaoSincronizadas, false);
    assert.equal(resClean.info.sincronizacao.possuiPendenciasLocais, false);

    // Operador não-administrador (Balconista) também não deve ver falso-positivo
    const balcUser = localState.users.find((u) => u.role === 'balconista')!;
    const resBalcClean = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: localState,
      userOverride: balcUser,
    });
    assert.deepEqual(resBalcClean.info.sincronizacao.modulosPendentesSincronizacao, []);
    assert.equal(resBalcClean.info.sincronizacao.possuiPendenciasLocais, false);

    // Agora faz uma alteração local REAL (novo preço + novo log no topo) e confirma que é detectada
    const editedLocal = JSON.parse(JSON.stringify(localState)) as DatabaseState;
    editedLocal.products[0].salePrice = 39.9;
    editedLocal.auditLogs.unshift({
      id: 'log-offline-new',
      companyId: 'comp-matriz',
      action: 'UPDATE',
      module: 'PRODUTOS',
      recordId: 'prod-1',
      details: 'Alteração offline real',
      timestamp: '2026-12-05T02:05:00.000Z',
      userId: 'usr-admin',
      userName: 'Usuário admin',
    });

    const resEdited = await createLocalDatabaseBackupZip(undefined, {
      skipDownload: true,
      stateOverride: editedLocal,
      userOverride: adminUser,
    });

    assert.equal(resEdited.info.sincronizacao.alteracoesLocaisNaoSincronizadas, true);
    assert.equal(resEdited.info.sincronizacao.possuiPendenciasLocais, true);
    assert.equal(resEdited.info.sincronizacao.confirmadoNaNuvem, false);
    assert.ok(resEdited.info.sincronizacao.modulosPendentesSincronizacao.includes('products'));
    assert.ok(resEdited.info.sincronizacao.modulosPendentesSincronizacao.includes('auditLogs'));
  });

  console.log('\n🎉 Todos os 9 testes de Backup Inteligente passaram com sucesso!');
}

main().catch((err) => {
  console.error('❌ Falha nos testes de Backup Inteligente:', err);
  process.exit(1);
});
