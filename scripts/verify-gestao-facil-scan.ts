/**
 * Suite de Testes Controlados (Não-Destrutivos) — Módulo Gestão Fácil Scan
 *
 * Executa em memória isolada com mock seguro de localStorage e navegador offline,
 * sem alterar nenhum dado real em produção no Firebase Firestore.
 */

import assert from 'node:assert/strict';

// 1. Mock de ambiente browser isolado em memória (localStorage + navigator offline para não gravar em produção)
const memStorage = new Map<string, string>();
const mockLocalStorage = {
  getItem: (key: string) => (memStorage.has(key) ? memStorage.get(key)! : null),
  setItem: (key: string, val: string) => {
    memStorage.set(key, String(val));
  },
  removeItem: (key: string) => {
    memStorage.delete(key);
  },
  clear: () => {
    memStorage.clear();
  },
  key: (index: number) => Array.from(memStorage.keys())[index] ?? null,
  get length() {
    return memStorage.size;
  },
};

const memSessionStorage = new Map<string, string>();
const mockSessionStorage = {
  getItem: (key: string) => (memSessionStorage.has(key) ? memSessionStorage.get(key)! : null),
  setItem: (key: string, val: string) => {
    memSessionStorage.set(key, String(val));
  },
  removeItem: (key: string) => {
    memSessionStorage.delete(key);
  },
  clear: () => {
    memSessionStorage.clear();
  },
  key: (index: number) => Array.from(memSessionStorage.keys())[index] ?? null,
  get length() {
    return memSessionStorage.size;
  },
};

Object.defineProperty(globalThis, 'localStorage', { value: mockLocalStorage, configurable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: mockSessionStorage, configurable: true });
Object.defineProperty(globalThis, 'window', {
  value: {
    localStorage: mockLocalStorage,
    sessionStorage: mockSessionStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  },
  configurable: true,
});
Object.defineProperty(globalThis, 'navigator', {
  value: { onLine: false, userAgent: 'node-test-controlled' },
  configurable: true,
});

async function runTests() {
  const { Database } = await import('../src/services/db');
  const {
    ErpProductBarcodeRepository,
    normalizeBarcodeInput,
    validateBarcode,
    expandUpcEToUpcA,
  } = await import('../src/services/barcodeScanService');

  Database.load();
  const repo = new ErpProductBarcodeRepository();
  const state = Database.getState();
  const companyId = state.currentCompanyId;

  // Garantir sessão de teste com perfil admin sem afetar Firestore
  const adminUser = state.users.find((u) => u.role === 'admin')!;
  assert.ok(adminUser, 'Usuário admin deve existir no estado inicial de teste');
  state.currentUserId = adminUser.id;

  // Inserir um produto controlado SEM código de barras para testes não-destrutivos
  const testProductId = 'TEST-SCAN-PROD-001';
  const originalPrice = 59.9;
  const originalCost = 32.4;
  state.products.push({
    id: testProductId,
    code: 'PROD-9981',
    referenceCode: 'REF-MANG-15',
    description: 'MANGUEIRA TRANÇADA REFORÇADA 15 METROS TESTE',
    unit: 'UN',
    costPrice: originalCost,
    salePrice: originalPrice,
    family: 'Revenda',
    group: 'Jardim',
    barcode: '',
    minStock: 5,
    productType: 'revenda',
    hasComposition: false,
    defaultLocationId: state.stockLocations[0]?.id || 'loc-comercial',
    status: 'ativo',
  });
  Database.persist();

  let passed = 0;
  const check = (name: string, fn: () => void) => {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  };

  console.log('\n[Gestão Fácil Scan] Executando bateria de testes controlados...');

  // 1. Localizar produtos existentes por código interno e descrição
  check('Localizar produto existente por código interno exato (PROD-9981)', () => {
    const res = repo.searchProducts('PROD-9981', companyId);
    assert.equal(res[0]?.id, testProductId);
  });

  check('Localizar produto por parte do código interno (9981)', () => {
    const res = repo.searchProducts('9981', companyId);
    assert.ok(res.some((p) => p.id === testProductId));
  });

  check('Localizar produto por descrição completa e parcial sem acento (mangueira 15 metros)', () => {
    const resFull = repo.searchProducts('MANGUEIRA TRANÇADA REFORÇADA 15 METROS TESTE', companyId);
    assert.equal(resFull[0]?.id, testProductId);
    const resPart = repo.searchProducts('mangueira 15 metros', companyId);
    assert.ok(resPart.some((p) => p.id === testProductId));
  });

  // 2. Validação de formatos + zeros à esquerda
  check('Preservar zeros à esquerda em EAN-13 (0078912345675)', () => {
    // 007891234567 -> check digit:
    // weights from right (index 11..0): 7*3 + 6*1 + 5*3 + 4*1 + 3*3 + 2*1 + 1*3 + 9*1 + 8*3 + 7*1 + 0*3 + 0*1
    // = 21 + 6 + 15 + 4 + 9 + 2 + 3 + 9 + 24 + 7 + 0 + 0 = 100 -> (10 - 0) % 10 = 0 => 0078912345670
    const v = validateBarcode('  0078912345670\r\n');
    assert.equal(v.valid, true);
    assert.equal(v.format, 'EAN-13');
    assert.equal(v.normalized, '0078912345670');
    assert.equal(v.normalized.startsWith('00'), true);
  });

  check('Validar EAN-8 com zero à esquerda (01234565)', () => {
    // 0123456 -> from right: 6*3 + 5*1 + 4*3 + 3*1 + 2*3 + 1*1 + 0*3 = 18+5+12+3+6+1+0 = 45 -> check = 5
    const v = validateBarcode('01234565');
    assert.equal(v.valid, true);
    assert.equal(v.format, 'EAN-8');
    assert.equal(v.normalized, '01234565');
  });

  check('Validar UPC-A (036000291452) e UPC-E (04252614)', () => {
    const upcA = validateBarcode('036000291452');
    assert.equal(upcA.valid, true);
    assert.equal(upcA.format, 'UPC-A');
    assert.equal(upcA.normalized, '036000291452');

    assert.equal(expandUpcEToUpcA('04252614'), '042100005264');
    const upcE = validateBarcode('04252614', { detectedFormatHint: 'upc_e' });
    assert.equal(upcE.valid, true);
    assert.equal(upcE.format, 'UPC-E');
    assert.equal(upcE.normalized, '04252614');
  });

  check('Validar Code 128 alfanumérico preservando zeros (00AB-128X)', () => {
    const c128 = validateBarcode('00AB-128X');
    assert.equal(c128.valid, true);
    assert.equal(c128.format, 'CODE-128');
    assert.equal(c128.normalized, '00AB-128X');
  });

  check('Rejeitar dígito verificador EAN-13 inválido, placeholders e somente zeros', () => {
    const badCheck = validateBarcode('0078912345679');
    assert.equal(badCheck.valid, false);
    assert.equal(badCheck.expectedCheckDigit, 0);

    assert.equal(validateBarcode('0000000000000').valid, false);
    assert.equal(validateBarcode('SEM GTIN').valid, false);
    assert.equal(validateBarcode('12').valid, false);
    assert.equal(normalizeBarcodeInput(' 00123\t\n'), '00123');
  });

  // 3. Prevenção de duplicidade com outro produto existente (produto controlado em memória)
  let existingProductWithBarcode = state.products.find((p) => p.barcode && p.barcode.trim().length >= 8);
  if (!existingProductWithBarcode) {
    existingProductWithBarcode = {
      id: 'TEST-SCAN-PROD-002',
      code: 'PROD-9982',
      description: 'COLA PVC 75G CONTROLE TESTE',
      unit: 'UN',
      costPrice: 3.1,
      salePrice: 5.5,
      family: 'Revenda',
      group: 'Hidraulica',
      barcode: '7890001001013',
      minStock: 10,
      productType: 'revenda',
      hasComposition: false,
      defaultLocationId: state.stockLocations[0]?.id || 'loc-comercial',
      status: 'ativo',
    };
    state.products.push(existingProductWithBarcode);
    Database.persist();
  }
  assert.ok(existingProductWithBarcode, 'Catálogo de teste deve possuir ao menos 1 produto com código de barras');

  check('Bloquear código de barras já pertencente a outro produto', () => {
    const checkDup = repo.checkAssignment(testProductId, existingProductWithBarcode.barcode, companyId);
    assert.equal(checkDup.status, 'conflict_other_product');
    assert.equal(checkDup.conflictProduct?.id, existingProductWithBarcode.id);
  });

  const dupSaveResult = await repo.saveBarcode({
    productId: testProductId,
    barcode: existingProductWithBarcode.barcode,
    companyId,
    source: 'leitor_externo',
  });
  check('Impedir gravação automática quando há duplicidade', () => {
    assert.equal(dupSaveResult.ok, false);
    assert.equal(dupSaveResult.errorCode, 'DUPLICATE_BARCODE');
    assert.equal(repo.getProductById(testProductId, companyId)?.barcode, '');
  });

  // 4. Salvar código com zeros à esquerda em produto sem código (simulando leitura via Câmera / Leitor / Manual)
  const leadingZeroEan13 = '0078912345670';
  const saveOk = await repo.saveBarcode({
    productId: testProductId,
    barcode: leadingZeroEan13,
    companyId,
    source: 'camera',
  });

  check('Salvar código com zeros à esquerda em produto sem código sem alterar preço/custo/descrição', () => {
    assert.equal(saveOk.ok, true);
    assert.equal(saveOk.savedBarcode, leadingZeroEan13);
    const savedProd = Database.getState().products.find((p) => p.id === testProductId)!;
    assert.equal(savedProd.barcode, leadingZeroEan13);
    assert.equal(savedProd.salePrice, originalPrice);
    assert.equal(savedProd.costPrice, originalCost);
    assert.equal(savedProd.description, 'MANGUEIRA TRANÇADA REFORÇADA 15 METROS TESTE');
  });

  // 5. Informar quando o mesmo código já está associado ao mesmo produto
  check('Informar quando código capturado já está associado ao produto selecionado', () => {
    const sameCheck = repo.checkAssignment(testProductId, leadingZeroEan13, companyId);
    assert.equal(sameCheck.status, 'already_assigned_same_product');
  });

  // 6. Não sobrescrever silenciosamente código existente sem confirmação explícita
  const secondBarcode = '01234565';
  const blockedOverwrite = await repo.saveBarcode({
    productId: testProductId,
    barcode: secondBarcode,
    companyId,
    source: 'manual',
    confirmOverwrite: false,
  });
  check('Exigir confirmação explícita antes de substituir código existente', () => {
    assert.equal(blockedOverwrite.ok, false);
    assert.equal(blockedOverwrite.errorCode, 'OVERWRITE_CONFIRM_REQUIRED');
    assert.equal(repo.getProductById(testProductId, companyId)?.barcode, leadingZeroEan13);
  });

  // 7. Simular recarregamento da página (re-leitura limpa do localStorage via Database.load)
  check('Confirmar persistência após recarregar estado persistido (simulação de F5)', () => {
    Database.load();
    const reloaded = Database.getState().products.find((p) => p.id === testProductId);
    assert.ok(reloaded);
    assert.equal(reloaded.barcode, leadingZeroEan13);
  });

  // 8. Validar consulta pelo código cadastrado nas regras do PDV, Venda Mobile e Busca de Preços
  check('Localizar produto pelo código salvo nas regras de consulta do PDV e Venda Mobile', () => {
    const products = Database.getState().products.filter((p) => p.status === 'ativo');
    // Regra PDV (exata case-insensitive)
    const pdvMatch = products.find(
      (p) => p.barcode && p.barcode.trim().toLowerCase() === leadingZeroEan13.toLowerCase()
    );
    assert.equal(pdvMatch?.id, testProductId);

    // Regra Venda Mobile (revenda + includes case-insensitive)
    const mobileMatch = products.find(
      (p) =>
        p.productType === 'revenda' &&
        p.barcode &&
        p.barcode.toLowerCase().includes(leadingZeroEan13.toLowerCase())
    );
    assert.equal(mobileMatch?.id, testProductId);
  });

  // 9. Validar controle de permissões por perfil (sem conceder privilégios indevidos)
  check('Respeitar permissões de acesso por perfil (admin/gerente/balconista sim; financeiro/vendedor_externo sem canEditProducts não)', () => {
    const curState = Database.getState();
    const prevUserId = curState.currentUserId;

    const basePermTemplate = {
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

    const syntheticUsers = [
      {
        id: 'test-role-gerente',
        name: 'Teste Gerente',
        login: 'teste.gerente',
        role: 'gerente' as const,
        companyId,
        status: 'ativo' as const,
        permissions: {
          ...basePermTemplate,
          canEditProducts: true,
          allowedMenuSections: ['inicio', 'vendas', 'cadastros'],
          allowedSubItems: ['dashboard', 'products'], // conta existente sem 'gestao_facil_scan' explícito ainda
        },
      },
      {
        id: 'test-role-balconista',
        name: 'Teste Balconista',
        login: 'teste.balconista',
        role: 'balconista' as const,
        companyId,
        status: 'ativo' as const,
        permissions: {
          ...basePermTemplate,
          canEditProducts: true,
          allowedMenuSections: ['inicio', 'vendas', 'cadastros'],
          allowedSubItems: ['pos', 'products'],
        },
      },
      {
        id: 'test-role-financeiro',
        name: 'Teste Financeiro',
        login: 'teste.financeiro',
        role: 'financeiro' as const,
        companyId,
        status: 'ativo' as const,
        permissions: {
          ...basePermTemplate,
          canEditProducts: false,
          canAccessFinancial: true,
          allowedMenuSections: ['inicio', 'financeiro'],
          allowedSubItems: ['dashboard', 'cash_flow'],
        },
      },
      {
        id: 'test-role-externo',
        name: 'Teste Vendedor Externo',
        login: 'teste.externo',
        role: 'vendedor_externo' as const,
        companyId,
        status: 'ativo' as const,
        permissions: {
          ...basePermTemplate,
          canEditProducts: false,
          allowedMenuSections: ['inicio', 'vendas', 'cadastros'],
          allowedSubItems: ['external_sales', 'products', 'customers'],
        },
      },
    ];

    curState.users.push(...syntheticUsers);

    // Financeiro -> bloqueado
    curState.currentUserId = 'test-role-financeiro';
    assert.equal(Database.isSubItemAllowedForCurrentUser('gestao_facil_scan'), false);
    assert.equal(repo.canCurrentUserEditBarcodes(), false);

    // Vendedor Externo sem canEditProducts -> bloqueado mesmo tendo 'products' para leitura
    curState.currentUserId = 'test-role-externo';
    assert.equal(Database.isSubItemAllowedForCurrentUser('gestao_facil_scan'), false);
    assert.equal(repo.canCurrentUserEditBarcodes(), false);

    // Gerente com canEditProducts -> permitido
    curState.currentUserId = 'test-role-gerente';
    assert.equal(Database.isSubItemAllowedForCurrentUser('gestao_facil_scan'), true);
    assert.equal(repo.canCurrentUserEditBarcodes(), true);

    // Balconista com canEditProducts -> permitido
    curState.currentUserId = 'test-role-balconista';
    assert.equal(Database.isSubItemAllowedForCurrentUser('gestao_facil_scan'), true);
    assert.equal(repo.canCurrentUserEditBarcodes(), true);

    curState.currentUserId = prevUserId;
  });

  console.log(`\n[Gestão Fácil Scan] TODOS OS ${passed} TESTES CONTROLADOS PASSARAM COM SUCESSO!\n`);
}

runTests().catch((err) => {
  console.error('\n[Gestão Fácil Scan] FALHA NOS TESTES:', err);
  process.exit(1);
});
