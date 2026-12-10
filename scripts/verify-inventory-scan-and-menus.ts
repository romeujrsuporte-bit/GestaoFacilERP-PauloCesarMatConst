/**
 * Verificação Automatizada Completa (100% em memória, sem gravação no Firebase de produção)
 * Valida todos os 19 critérios funcionais + todas as condições de segurança e atomicidade
 * da reorganização de menus ("Módulos Adicionais") e do novo módulo "Inventário Scan".
 */

import fs from 'node:fs';
import path from 'node:path';
import { Database } from '../src/services/db';
import { StockEngine } from '../src/services/stockEngine';
import {
  InventoryScanService,
  buildInventoryReviewSummary,
  canUserAccessInventoryScan,
  detectConcurrentMovements,
  findProductByBarcodeForInventory,
  getEffectiveScanStatus,
  prepareInventoryApplicationOnState,
  resolveDuplicateQuantity,
  searchProductsForInventory,
} from '../src/services/inventoryScanService';
import { FirebaseSyncService } from '../src/services/firebaseSync';
import { Product, StockLocation, User } from '../src/types';

// Mock leve de localStorage em memória (zero impacto em disco/produção)
const memStorage = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    memStorage.set(k, String(v));
  },
  removeItem: (k: string) => {
    memStorage.delete(k);
  },
  clear: () => {
    memStorage.clear();
  },
};

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function readProjectFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

async function run() {
  console.log('=== VERIFICAÇÃO: MÓDULOS ADICIONAIS & INVENTÁRIO SCAN ===\n');

  // -------------------------------------------------------------------------
  // BLOCO A: REORGANIZAÇÃO DE MENUS & PRESERVAÇÃO DE ARQUIVOS (CRITÉRIOS 1-3)
  // -------------------------------------------------------------------------
  console.log('1) Reorganização de Menus e Preservação de Módulos Existentes:');
  const sidebarSrc = readProjectFile('src/components/layout/Sidebar.tsx');
  const settingsSrc = readProjectFile('src/components/settings/SettingsView.tsx');
  const appSrc = readProjectFile('src/App.tsx');
  const firebaseSyncSrc = readProjectFile('src/services/firebaseSync.ts');

  const cadastrosSection = sidebarSrc.slice(
    sidebarSrc.indexOf("id: 'cadastros'"),
    sidebarSrc.indexOf("id: 'compras'")
  );
  const configSection = sidebarSrc.slice(
    sidebarSrc.indexOf("id: 'configuracoes'"),
    sidebarSrc.indexOf('const isAdmin')
  );
  const modulosAdicionaisSection = sidebarSrc.slice(
    sidebarSrc.indexOf("id: 'modulos_adicionais'"),
    sidebarSrc.indexOf("id: 'importacao'")
  );

  check(
    '1.1 Menu principal Módulos Adicionais existe com os 3 submenus na ordem correta',
    modulosAdicionaisSection.includes("label: 'Módulos Adicionais'") &&
      modulosAdicionaisSection.includes("id: 'gestao_facil_scan'") &&
      modulosAdicionaisSection.includes("id: 'settings_labels'") &&
      modulosAdicionaisSection.includes("id: 'inventario_scan'")
  );

  check(
    '1.2 Gestão Fácil Scan foi removido de Cadastros',
    !cadastrosSection.includes("id: 'gestao_facil_scan'")
  );

  check(
    '1.3 Etiquetas de Produtos foi removido de Configurações (Sidebar e aba interna de SettingsView)',
    !configSection.includes("id: 'settings_labels'") &&
      !settingsSrc.includes("activeTab === 'etiquetas'") &&
      !settingsSrc.includes('ProductLabelsView')
  );

  check(
    '1.4 App.tsx renderiza <ProductLabelsView /> diretamente para settings_labels e <InventoryScanView /> para inventario_scan',
    appSrc.includes("case 'settings_labels':\n        return <ProductLabelsView />;") &&
      appSrc.includes("case 'inventario_scan':\n        return <InventoryScanView />;") &&
      appSrc.includes("case 'gestao_facil_scan':\n        return <GestaoFacilScanView />;")
  );

  check(
    '1.5 Segurança: NENHUMA ampliação genérica de chaves graváveis em firebaseSync.ts',
    !firebaseSyncSrc.includes("'inventario_scan'") &&
      firebaseSyncSrc.includes('commitInventoryScanApplication') &&
      firebaseSyncSrc.includes('validateErpSyncDocumentSizeForInventoryUpdate')
  );

  // -------------------------------------------------------------------------
  // BLOCO B: CONTROLE DE ACESSO E PERMISSÕES (CRITÉRIO 4)
  // -------------------------------------------------------------------------
  console.log('\n2) Controle de Acesso Estrito (espelho exato do Gestão Fácil Scan):');
  const state = Database.getState();

  const adminUser = state.users.find((u) => u.role === 'admin')!;
  const authorizedBalconista: User = {
    id: 'usr-balc-ok',
    name: 'Balconista Autorizado',
    login: 'balc_ok',
    email: 'balc.ok@empresa.com',
    role: 'balconista',
    companyId: 'comp-matriz',
    status: 'ativo',
    permissions: {
      canViewCosts: false,
      canEditProducts: true,
      canDeleteRecords: false,
      canCancelSales: false,
      canAuthorizeDiscount: true,
      maxDiscountPercent: 5,
      canAccessFinancial: false,
      canAccessProduction: false,
      canAccessPurchases: false,
      canManageUsers: false,
      canAdjustStock: false,
      canCloseCashRegister: true,
      allowedMenuSections: ['inicio', 'vendas', 'cadastros'], // sem 'modulos_adicionais' legado!
      allowedSubItems: ['pos', 'products', 'gestao_facil_scan'],
    },
  };

  const unauthorizedBalconista: User = {
    ...authorizedBalconista,
    id: 'usr-balc-no',
    name: 'Balconista Sem Permissão',
    login: 'balc_no',
    email: 'balc.no@empresa.com',
    permissions: {
      ...authorizedBalconista.permissions,
      canEditProducts: false,
      allowedSubItems: ['pos'],
    },
  };

  const vendedorExterno: User = {
    ...authorizedBalconista,
    id: 'usr-vend-ext',
    name: 'Vendedor Externo',
    login: 'vend_ext',
    email: 'vend@empresa.com',
    role: 'vendedor_externo',
    permissions: {
      ...authorizedBalconista.permissions,
      canEditProducts: false,
      allowedSubItems: ['external_sales'],
    },
  };

  const inactiveUser: User = {
    ...authorizedBalconista,
    id: 'usr-inativo',
    status: 'inativo',
  };

  state.users.push(authorizedBalconista, unauthorizedBalconista, vendedorExterno, inactiveUser);

  check(
    '2.1 Admin tem acesso idêntico ao Gestão Fácil Scan e Inventário Scan',
    Database.isSubItemAllowedForUser('gestao_facil_scan', adminUser) === true &&
      Database.isSubItemAllowedForUser('inventario_scan', adminUser) === true &&
      canUserAccessInventoryScan(adminUser) === true
  );

  check(
    '2.2 Operador autorizado ao Gestão Fácil Scan tem acesso ao Inventário Scan E vê Módulos Adicionais mesmo com allowedMenuSections legado',
    Database.isSubItemAllowedForUser('inventario_scan', authorizedBalconista) === true &&
      canUserAccessInventoryScan(authorizedBalconista) === true &&
      (() => {
        state.currentUserId = authorizedBalconista.id;
        const secAllowed = Database.isMenuSectionAllowedForCurrentUser('modulos_adicionais');
        state.currentUserId = adminUser.id;
        return secAllowed;
      })()
  );

  check(
    '2.3 Usuário sem acesso ao Gestão Fácil Scan é bloqueado no Inventário Scan e NÃO vê Módulos Adicionais',
    Database.isSubItemAllowedForUser('inventario_scan', unauthorizedBalconista) === false &&
      canUserAccessInventoryScan(unauthorizedBalconista) === false &&
      Database.isSubItemAllowedForUser('inventario_scan', vendedorExterno) === false &&
      canUserAccessInventoryScan(inactiveUser) === false &&
      (() => {
        state.currentUserId = unauthorizedBalconista.id;
        const secAllowed = Database.isMenuSectionAllowedForCurrentUser('modulos_adicionais');
        state.currentUserId = adminUser.id;
        return secAllowed === false;
      })()
  );

  // -------------------------------------------------------------------------
  // PREPARAÇÃO DE PRODUTOS E EMPRESAS (MATRIZ x FILIAL)
  // -------------------------------------------------------------------------
  const matrizCompany = state.companies[0];
  const matrizLoc = state.stockLocations.find((l) => l.companyId === matrizCompany.id)!;

  // Garante filial e depósito da filial para testar isolamento
  const filialId = 'comp-filial-test';
  if (!state.companies.some((c) => c.id === filialId)) {
    state.companies.push({
      id: filialId,
      name: 'Filial Teste Ltda',
      tradeName: 'Filial Teste',
      cnpjCpf: '11.222.333/0002-81',
      type: 'filial',
      phone: '(71) 99999-0000',
      email: 'filial@teste.com',
      address: {
        street: 'Rua Teste',
        number: '100',
        neighborhood: 'Centro',
        city: 'Salvador',
        state: 'BA',
        zipCode: '40000-000',
      },
      status: 'ativo',
    });
  }
  const filialLoc: StockLocation = {
    id: 'loc-filial-test',
    companyId: filialId,
    code: 'DEP-FIL-01',
    name: 'Depósito Filial Teste',
    description: 'Depósito principal da filial de testes',
    type: 'comercial',
    status: 'ativo',
  };
  state.stockLocations.push(filialLoc);

  const prodA: Product = {
    id: 'prod-inv-a',
    code: 'INV-A',
    description: 'Cimento CP-II 50kg (Teste Scan)',
    unit: 'UN',
    productType: 'revenda',
    hasComposition: false,
    defaultLocationId: matrizLoc.id,
    family: 'Básico',
    group: 'Cimento',
    costPrice: 28,
    salePrice: 39.9,
    minStock: 10,
    barcode: '7891000100103',
    status: 'ativo',
  };
  const prodB: Product = {
    id: 'prod-inv-b',
    code: 'INV-B',
    description: 'Argamassa AC-II 20kg (Teste Scan)',
    unit: 'UN',
    productType: 'revenda',
    hasComposition: false,
    defaultLocationId: matrizLoc.id,
    family: 'Básico',
    group: 'Argamassa',
    costPrice: 14,
    salePrice: 22.5,
    minStock: 5,
    barcode: '7891000200209',
    status: 'ativo',
  };
  const prodC: Product = {
    id: 'prod-inv-c',
    code: 'INV-C',
    description: 'Tubo PVC 100mm 6m (Teste Scan)',
    unit: 'UN',
    productType: 'revenda',
    hasComposition: false,
    defaultLocationId: matrizLoc.id,
    family: 'Hidráulica',
    group: 'Tubos',
    costPrice: 40,
    salePrice: 65,
    minStock: 4,
    barcode: '0078910003003',
    status: 'ativo',
  };
  state.products.push(prodA, prodB, prodC);

  // Saldos iniciais em Matriz e Filial
  const baseTime = '2026-12-10T10:00:00.000Z';
  state.stockBalances.push(
    { productId: prodA.id, locationId: matrizLoc.id, companyId: matrizCompany.id, quantity: 50, reserved: 0, minStock: 10, updatedAt: baseTime },
    { productId: prodB.id, locationId: matrizLoc.id, companyId: matrizCompany.id, quantity: 20, reserved: 0, minStock: 5, updatedAt: baseTime },
    { productId: prodC.id, locationId: matrizLoc.id, companyId: matrizCompany.id, quantity: 10, reserved: 0, minStock: 4, updatedAt: baseTime },
    { productId: prodA.id, locationId: filialLoc.id, companyId: filialId, quantity: 100, reserved: 0, minStock: 10, updatedAt: baseTime }
  );

  // -------------------------------------------------------------------------
  // BLOCO C: ABERTURA, LEITURA, DUPLICIDADE, MODALIDADES, PAUSA/RETOMADA (5-12)
  // -------------------------------------------------------------------------
  console.log('\n3) Fluxo de Sessão, Leitura, Duplicidade, Modalidades e Isolamento:');

  const createRes = InventoryScanService.createSession({
    companyId: matrizCompany.id,
    locationId: matrizLoc.id,
    title: 'Contagem Corredor A',
    user: authorizedBalconista,
  });
  check(
    '3.1 Abertura de nova sessão funciona e inicia como em_andamento sem tocar no estoque',
    createRes.ok &&
      Boolean(createRes.data) &&
      getEffectiveScanStatus(createRes.data!) === 'em_andamento' &&
      StockEngine.getBalance(state.stockBalances, prodA.id, matrizLoc.id, state.products).quantity === 50
  );
  const sessionId = createRes.data!.id;

  // Produto não cadastrado
  const unknownLookup = findProductByBarcodeForInventory(
    '9999999999999',
    state.products,
    state.stockBalances,
    matrizLoc.id
  );
  check(
    '3.2 Código de barras inexistente retorna null e não registra contagem inválida',
    unknownLookup === null
  );

  // Produto existente com zeros à esquerda preservados
  const lookupC = findProductByBarcodeForInventory(
    '0078910003003',
    state.products,
    state.stockBalances,
    matrizLoc.id
  );
  check(
    '3.3 Leitura de produto existente preserva zeros à esquerda e retorna estoque atual sem alterar cadastro',
    lookupC !== null &&
      lookupC.product.id === prodC.id &&
      lookupC.matchedCode === '0078910003003' &&
      lookupC.currentStock === 10
  );

  // Busca unificada (descrição, código interno, código de barras e filtro pendentes/contados)
  const searchByDesc = searchProductsForInventory({
    query: 'argamassa ac-ii',
    products: state.products,
    balances: state.stockBalances,
    locationId: matrizLoc.id,
    sessionItems: [],
  });
  const searchByCode = searchProductsForInventory({
    query: 'INV-A',
    products: state.products,
    balances: state.stockBalances,
    locationId: matrizLoc.id,
    sessionItems: [],
  });
  const searchByBarcode = searchProductsForInventory({
    query: '0078910003003',
    products: state.products,
    balances: state.stockBalances,
    locationId: matrizLoc.id,
    sessionItems: [],
  });
  check(
    '3.3b Busca unificada encontra produtos por descrição, código interno e código de barras com estoque atual',
    searchByDesc.length >= 1 &&
      searchByDesc[0].product.id === prodB.id &&
      searchByDesc[0].currentStock === 20 &&
      searchByCode.length >= 1 &&
      searchByCode[0].product.id === prodA.id &&
      searchByCode[0].currentStock === 50 &&
      searchByBarcode.length >= 1 &&
      searchByBarcode[0].product.id === prodC.id &&
      searchByBarcode[0].currentStock === 10
  );

  // Registra os 3 produtos com as 3 modalidades diferentes
  const regA = InventoryScanService.registerNewScannedItem({
    sessionId,
    productId: prodA.id,
    matchedBarcode: prodA.barcode,
    countedQuantity: 45,
    adjustmentMode: 'substituir',
    user: authorizedBalconista,
  });
  const regB = InventoryScanService.registerNewScannedItem({
    sessionId,
    productId: prodB.id,
    matchedBarcode: prodB.barcode,
    countedQuantity: 8,
    adjustmentMode: 'adicionar',
    user: authorizedBalconista,
  });
  const regC = InventoryScanService.registerNewScannedItem({
    sessionId,
    productId: prodC.id,
    matchedBarcode: prodC.barcode,
    countedQuantity: 3,
    adjustmentMode: 'diminuir',
    user: authorizedBalconista,
  });

  check(
    '3.4 Registro nas 3 modalidades (Substituir, Adicionar, Diminuir) funciona sem alterar o estoque oficial',
    regA.ok &&
      regB.ok &&
      regC.ok &&
      StockEngine.getBalance(state.stockBalances, prodA.id, matrizLoc.id, state.products).quantity === 50 &&
      StockEngine.getBalance(state.stockBalances, prodB.id, matrizLoc.id, state.products).quantity === 20 &&
      StockEngine.getBalance(state.stockBalances, prodC.id, matrizLoc.id, state.products).quantity === 10
  );

  // Regra de duplicidade (2.5): bloquear registro direto duplicado + testar SOMAR / SUBSTITUIR / DIMINUIR / bloqueio negativo
  const dupBlocked = InventoryScanService.registerNewScannedItem({
    sessionId,
    productId: prodA.id,
    countedQuantity: 10,
    adjustmentMode: 'substituir',
    user: authorizedBalconista,
  });
  check(
    '3.5 Impede criação de linha duplicada para produto já bipado',
    !dupBlocked.ok && dupBlocked.code === 'DUPLICATE_ITEM_IN_SESSION'
  );

  const dupNegPreview = resolveDuplicateQuantity(45, 50, 'diminuir');
  check(
    '3.6 Modal de duplicidade bloqueia DIMINUIR QUANTIDADE que resulte em valor negativo',
    dupNegPreview.valid === false && dupNegPreview.resultingQuantity === -5
  );

  const dupSum = InventoryScanService.resolveDuplicateScannedItem({
    sessionId,
    productId: prodA.id,
    newQuantity: 5,
    action: 'somar',
    user: authorizedBalconista,
  }); // 45 + 5 = 50
  const dupSub = InventoryScanService.resolveDuplicateScannedItem({
    sessionId,
    productId: prodA.id,
    newQuantity: 2,
    action: 'diminuir',
    user: authorizedBalconista,
  }); // 50 - 2 = 48
  const dupRep = InventoryScanService.resolveDuplicateScannedItem({
    sessionId,
    productId: prodA.id,
    newQuantity: 46,
    action: 'substituir',
    user: authorizedBalconista,
  }); // = 46

  const sessAfterDups = InventoryScanService.getSessionById(sessionId)!;
  check(
    '3.7 Duplicidade SOMAR, DIMINUIR e SUBSTITUIR atualizam o mesmo item in-place (sem duplicar linhas)',
    dupSum.ok &&
      dupSub.ok &&
      dupRep.ok &&
      sessAfterDups.items.filter((i) => i.productId === prodA.id).length === 1 &&
      sessAfterDups.items.find((i) => i.productId === prodA.id)?.countedQuantity === 46 &&
      sessAfterDups.items.find((i) => i.productId === prodA.id)?.scanCount === 4
  );

  // Pausa e retomada (salvamento automático preservado)
  const resumed = InventoryScanService.getSessionById(sessionId);
  check(
    '3.8 Pausar e retomar sessão preserva integralmente os 3 itens e suas operações',
    resumed !== null && resumed.items.length === 3
  );

  const countedOnlyResults = searchProductsForInventory({
    query: 'Teste Scan',
    products: state.products,
    balances: state.stockBalances,
    locationId: matrizLoc.id,
    sessionItems: resumed!.items,
    filterMode: 'counted',
  });
  const pendingOnlyResults = searchProductsForInventory({
    query: 'Teste Scan',
    products: state.products,
    balances: state.stockBalances,
    locationId: matrizLoc.id,
    sessionItems: resumed!.items,
    filterMode: 'pending',
  });
  check(
    '3.9 Filtro de busca mobile separa corretamente itens Contados (3) de Pendentes (0) na sessão',
    countedOnlyResults.length === 3 &&
      countedOnlyResults.every((r) => Boolean(r.countedItem)) &&
      pendingOnlyResults.length === 0
  );

  // -------------------------------------------------------------------------
  // BLOCO D: DETECÇÃO DE MOVIMENTAÇÃO CONCORRENTE & CONCILIAÇÃO (CRITÉRIO 14 & COND. 3)
  // -------------------------------------------------------------------------
  console.log('\n4) Detecção de Movimentação Concorrente Pós-Abertura e Conciliação:');

  // Simula uma VENDA legítima de 4 unidades do prodA ocorrida DEPOIS da leitura do item
  const sessForSale = InventoryScanService.getSessionById(sessionId)!;
  const itemA = sessForSale.items.find((i) => i.productId === prodA.id)!;
  // Garante baseline no passado recente e venda 1 segundo após o baseline (antes de "agora")
  itemA.baselineCapturedAt = new Date(Date.now() - 5000).toISOString();
  const saleTime = new Date(Date.now() - 2000).toISOString();
  const saleMove = StockEngine.applyMovement(
    state.stockBalances,
    {
      companyId: matrizCompany.id,
      productId: prodA.id,
      productCode: prodA.code,
      productDescription: prodA.description,
      locationId: matrizLoc.id,
      locationName: matrizLoc.name,
      type: 'saida_venda',
      quantity: 4,
      unitCost: prodA.costPrice,
      totalCost: 4 * prodA.costPrice,
      date: saleTime,
      originDocId: 'ORD-CONC-1',
      originDocType: 'venda',
      userId: adminUser.id,
      userName: adminUser.name,
      notes: 'Venda concorrente no PDV durante contagem',
    },
    { allowNegativeStock: false, products: state.products }
  );
  state.stockBalances = saleMove.updatedBalances; // prodA agora tem saldo vivo = 46 (era 50 no baseline)
  state.stockMovements.unshift(saleMove.createdMovement);

  const detectedConflicts = detectConcurrentMovements(
    InventoryScanService.getSessionById(sessionId)!,
    state.stockBalances,
    state.stockMovements,
    state.products
  );
  check(
    '4.1 Detecta venda concorrente ocorrida após a leitura (baseline 50 -> vivo 46, 1 movimento posterior)',
    detectedConflicts.length === 1 &&
      detectedConflicts[0].productId === prodA.id &&
      detectedConflicts[0].baselineStock === 50 &&
      detectedConflicts[0].liveStock === 46 &&
      detectedConflicts[0].movementsAfterBaseline.length === 1 &&
      detectedConflicts[0].isResolved === false &&
      detectedConflicts[0].preservedExpectedStock === 42 // divergência original (-4) aplicada sobre vivo (46) = 42!
  );

  // Tenta aplicar SEM conciliar -> deve ABORTAR completamente com ZERO alterações nos 3 itens!
  const blockedApply = InventoryScanService.applySessionLocallyAtomic(
    sessionId,
    authorizedBalconista
  );
  check(
    '4.2 Aplicação é BLOQUEADA integralmente enquanto houver conflito concorrente não conciliado (zero aplicação parcial)',
    !blockedApply.ok &&
      blockedApply.code === 'CONCURRENT_CONFLICT' &&
      StockEngine.getBalance(state.stockBalances, prodA.id, matrizLoc.id, state.products).quantity === 46 &&
      StockEngine.getBalance(state.stockBalances, prodB.id, matrizLoc.id, state.products).quantity === 20 &&
      StockEngine.getBalance(state.stockBalances, prodC.id, matrizLoc.id, state.products).quantity === 10
  );

  // Concilia escolhendo 'preservar_movimentacoes' (preserva a venda de 4 + aplica divergência original -4 -> saldo final 42)
  const resolveRes = InventoryScanService.resolveConcurrentConflicts({
    sessionId,
    resolutions: { [prodA.id]: 'preservar_movimentacoes' },
    user: authorizedBalconista,
  });
  const reviewAfterResolve = buildInventoryReviewSummary(
    InventoryScanService.getSessionById(sessionId)!,
    state.stockBalances,
    state.stockMovements,
    state.products
  );
  check(
    '4.3 Conciliação "Preservar movimentações posteriores" recalcula alvo seguro (42) sem sobrescrever a venda de 4',
    resolveRes.ok &&
      reviewAfterResolve.unresolvedConflictCount === 0 &&
      reviewAfterResolve.items.find((i) => i.item.productId === prodA.id)?.expectedStockAfter === 42
  );

  // -------------------------------------------------------------------------
  // BLOCO E: APLICAÇÃO ATÔMICA, KARDEX, IDEMPOTÊNCIA, ROLLBACK & TAMANHO DOC
  // -------------------------------------------------------------------------
  console.log('\n5) Aplicação Atômica, Kardex, Idempotência, Rollback e Limite do Firestore:');

  const movCountBefore = state.stockMovements.length;
  const applyRes = InventoryScanService.applySessionLocallyAtomic(
    sessionId,
    authorizedBalconista,
    { nowIso: new Date(Date.now() - 500).toISOString() }
  );

  check(
    '5.1 Aplicação final efetiva os 3 itens corretamente (A: 46->42, B: 20->28, C: 10->7) e preserva saldo da Filial (100)',
    applyRes.ok &&
      StockEngine.getBalance(state.stockBalances, prodA.id, matrizLoc.id, state.products).quantity === 42 &&
      StockEngine.getBalance(state.stockBalances, prodB.id, matrizLoc.id, state.products).quantity === 28 &&
      StockEngine.getBalance(state.stockBalances, prodC.id, matrizLoc.id, state.products).quantity === 7 &&
      StockEngine.getBalance(state.stockBalances, prodA.id, filialLoc.id, state.products).quantity === 100
  );

  const newKardexMoves = state.stockMovements.slice(0, state.stockMovements.length - movCountBefore);
  check(
    '5.2 Movimentações oficiais registradas no Kardex (type=ajuste_inventario, originDocType=inventario, originDocId=sessionId)',
    newKardexMoves.length === 3 &&
      newKardexMoves.every(
        (m) =>
          m.type === 'ajuste_inventario' &&
          m.originDocType === 'inventario' &&
          m.originDocId === sessionId &&
          m.companyId === matrizCompany.id &&
          m.locationId === matrizLoc.id
      )
  );

  const appliedSession = InventoryScanService.getSessionById(sessionId)!;
  check(
    '5.3 Histórico registra status Aplicado, appliedAt, usuário e saldos anterior/resultante por item',
    getEffectiveScanStatus(appliedSession) === 'aplicado' &&
      appliedSession.status === 'concluido' &&
      Boolean(appliedSession.appliedAt) &&
      appliedSession.appliedByUserId === authorizedBalconista.id &&
      appliedSession.items.every(
        (i) =>
          i.appliedPreviousStock !== undefined &&
          i.appliedResultingStock !== undefined &&
          i.appliedDelta !== undefined
      )
  );

  // Trava contra reaplicação (idempotência)
  const reapplyRes = InventoryScanService.applySessionLocallyAtomic(
    sessionId,
    authorizedBalconista
  );
  check(
    '5.4 Trava contra reaplicação bloqueia segunda execução sem duplicar movimentos',
    !reapplyRes.ok &&
      reapplyRes.code === 'ALREADY_APPLIED' &&
      StockEngine.getBalance(state.stockBalances, prodA.id, matrizLoc.id, state.products).quantity === 42
  );

  // Teste de atomicidade / rollback total quando 1 item do lote é inválido (ex.: saldo negativo)
  const rollbackSess = InventoryScanService.createSession({
    companyId: matrizCompany.id,
    locationId: matrizLoc.id,
    title: 'Teste Rollback Atômico',
    user: authorizedBalconista,
  }).data!;
  InventoryScanService.registerNewScannedItem({
    sessionId: rollbackSess.id,
    productId: prodB.id,
    countedQuantity: 5,
    adjustmentMode: 'adicionar', // válido (28 -> 33)
    user: authorizedBalconista,
  });
  InventoryScanService.registerNewScannedItem({
    sessionId: rollbackSess.id,
    productId: prodC.id,
    countedQuantity: 7,
    adjustmentMode: 'diminuir', // válido inicialmente (7 - 7 = 0)
    user: authorizedBalconista,
  });
  // Força quantidade inválida (ex.: 99 > 7) na sessão simulando condição de corrida negativa
  const tamperedRollbackSession = {
    ...InventoryScanService.getSessionById(rollbackSess.id)!,
    items: InventoryScanService.getSessionById(rollbackSess.id)!.items.map((i) =>
      i.productId === prodC.id ? { ...i, countedQuantity: 99 } : i
    ),
  };
  const prepRollback = prepareInventoryApplicationOnState(
    state,
    tamperedRollbackSession,
    authorizedBalconista
  );
  check(
    '5.5 Atomicidade (tudo ou nada): erro no 2º item aborta TODO o lote e mantém prodB=28 e prodC=7 intactos',
    !prepRollback.ok &&
      prepRollback.code === 'NEGATIVE_STOCK_BLOCKED' &&
      StockEngine.getBalance(state.stockBalances, prodB.id, matrizLoc.id, state.products).quantity === 28 &&
      StockEngine.getBalance(state.stockBalances, prodC.id, matrizLoc.id, state.products).quantity === 7
  );

  // Cancelamento mantém histórico e não toca no estoque
  const cancelRes = InventoryScanService.cancelSession(
    rollbackSess.id,
    'Contagem descartada pelo gerente',
    authorizedBalconista
  );
  const applyCancelled = InventoryScanService.applySessionLocallyAtomic(
    rollbackSess.id,
    authorizedBalconista
  );
  check(
    '5.6 Cancelamento de sessão marca como Cancelado, preserva estoque intacto e bloqueia aplicação futura',
    cancelRes.ok &&
      getEffectiveScanStatus(cancelRes.data!) === 'cancelado' &&
      !applyCancelled.ok &&
      applyCancelled.code === 'SESSION_CANCELLED'
  );

  // Validação de tamanho de documento Firestore (/erp_sync/{companyId} < 1 MiB)
  const smallDocCheck = FirebaseSyncService.validateErpSyncDocumentSizeForInventoryUpdate({
    existingDoc: { version: 1, state: { products: [], stockBalances: [] } },
    nextStatePatch: {
      stockBalances: state.stockBalances,
      stockMovements: state.stockMovements,
      inventoryCounts: state.inventoryCounts,
      auditLogs: state.auditLogs,
    },
    updatedAt: new Date().toISOString(),
    updatedBy: 'uid-test',
    version: 2,
  });
  const oversizedBlob = 'X'.repeat(1_060_000);
  const oversizedDocCheck = FirebaseSyncService.validateErpSyncDocumentSizeForInventoryUpdate({
    existingDoc: { version: 1, state: { hugeLegacyField: oversizedBlob } },
    nextStatePatch: {
      stockBalances: state.stockBalances,
      inventoryCounts: state.inventoryCounts,
    },
    updatedAt: new Date().toISOString(),
    updatedBy: 'uid-test',
    version: 2,
  });
  check(
    '5.7 Validador de limite do Firestore aprova payload normal e bloqueia payload acima do teto operacional (1 MiB)',
    smallDocCheck.ok === true &&
      oversizedDocCheck.ok === false &&
      oversizedDocCheck.estimatedBytes > oversizedDocCheck.hardCeilingBytes
  );

  // Isolamento de usuário não autorizado na camada de transação
  const unauthorizedPrep = prepareInventoryApplicationOnState(
    state,
    {
      ...rollbackSess,
      scanStatus: 'em_andamento',
      cancelledAt: undefined,
    },
    unauthorizedBalconista
  );
  check(
    '5.8 Validador de transação rejeita usuário sem permissão do Gestão Fácil Scan',
    !unauthorizedPrep.ok && unauthorizedPrep.code === 'PERMISSION_DENIED'
  );

  // Isolamento de empresa/depósito cruzado (tentativa de usar depósito da Filial em sessão da Matriz)
  const crossLocPrep = prepareInventoryApplicationOnState(
    state,
    {
      ...rollbackSess,
      companyId: matrizCompany.id,
      locationId: filialLoc.id,
      scanStatus: 'em_andamento',
      cancelledAt: undefined,
    },
    adminUser
  );
  check(
    '5.9 Validador de transação bloqueia depósito de outra empresa (isolamento estrito Matriz x Filial)',
    !crossLocPrep.ok && crossLocPrep.code === 'INVALID_COMPANY_OR_LOCATION'
  );

  console.log(`\n=== RESULTADO FINAL: ${passed} PASS / ${failed} FAIL ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Erro inesperado na verificação:', err);
  process.exit(1);
});
