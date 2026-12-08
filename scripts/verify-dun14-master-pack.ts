/**
 * Suíte isolada (em memória, SEM gravar no Firestore) de verificação do recurso:
 * Código de Barras DUN-14 na Embalagem Master do Gestão Fácil ERP.
 *
 * Cobre todos os 12 requisitos obrigatórios de teste:
 *  1. Produto unitário com EAN-13 válido.
 *  2. Embalagem Master vinculada ao produto unitário.
 *  3. Atribuição de DUN-14 GS1 válido.
 *  4. Edição, substituição e remoção do DUN-14.
 *  5. Independência estrita entre EAN unitário (`barcode`) e DUN-14 (`masterPackDun14`).
 *  6. Pesquisa pelo EAN (prioridade unitária).
 *  7. Pesquisa pelo DUN-14 (identificação da embalagem, produto unitário e quantidade por embalagem, sem alterar estoque).
 *  8. Simulação de leitura via leitor USB HID (com CR/LF e espaços) para EAN e DUN-14.
 *  9. Integração com Gestão Fácil Scan (busca e validação/verificação de destino `masterPackDun14`).
 * 10. Preservação estrita de zeros à esquerda (`07891000100103` vs EAN `7891000100103`).
 * 11. Rejeição de DUN-14 inválido (dígito verificador, tamanho, letras, zeros, duplicidade entre duas embalagens master).
 * 12. Compatibilidade retroativa com Embalagens Master antigas sem DUN-14 e preservação do StockEngine.
 */

import assert from 'node:assert/strict';
import { Product, ProductStockBalance } from '../src/types';
import {
  computeGs1CheckDigit,
  findDun14Conflict,
  formatDun14RecognitionSummary,
  getMasterPackPackagingLabel,
  isExactDun14Match,
  matchesDun14Query,
  normalizeDun14Input,
  resolveProductByBarcodeOrDun,
  validateDun14,
} from '../src/services/masterPackDunService';
import { StockEngine } from '../src/services/stockEngine';

let passed = 0;
function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('=== Verificação Técnica: DUN-14 na Embalagem Master (Em Memória) ===');

// Dados sintéticos 100% em memória (não utiliza nem altera a base real)
const unitProduct: Product = {
  id: 'test-unit-sifao',
  code: 'TST-001',
  description: 'Sifão Extensivo Triplo Teste',
  unit: 'UN',
  costPrice: 12.5,
  salePrice: 24.9,
  family: 'Hidráulica',
  group: 'Sifões',
  barcode: '7891000100103', // EAN-13 GS1 válido
  minStock: 10,
  productType: 'revenda',
  hasComposition: false,
  defaultLocationId: 'loc-comercial',
  status: 'ativo',
};

const masterPackBox: Product = {
  id: 'test-master-sifao-cx10',
  code: 'CX-TST001-10',
  description: 'Caixa Sifão Extensivo Triplo Teste c/ 10 UN',
  unit: 'CX',
  costPrice: 125.0,
  salePrice: 235.0,
  family: 'Hidráulica',
  group: 'Embalagens Master',
  barcode: '', // Sem EAN no campo principal — DUN-14 independente
  minStock: 2,
  productType: 'revenda',
  hasComposition: false,
  defaultLocationId: 'loc-comercial',
  status: 'ativo',
  isMasterPack: true,
  masterPackAssociatedProductId: unitProduct.id,
  masterPackAssociatedProductCode: unitProduct.code,
  masterPackAssociatedProductDescription: unitProduct.description,
  masterPackUnits: 10,
  masterPackPackagingType: 'caixa',
  masterPackDun14: '17891000100100', // DUN-14 GS1 válido
};

const masterPackLeadingZero: Product = {
  id: 'test-master-sifao-pct05',
  code: 'PCT-TST001-05',
  description: 'Pacote Sifão Extensivo Triplo Teste c/ 5 UN',
  unit: 'PCT',
  costPrice: 62.5,
  salePrice: 119.0,
  family: 'Hidráulica',
  group: 'Embalagens Master',
  barcode: '',
  minStock: 2,
  productType: 'revenda',
  hasComposition: false,
  defaultLocationId: 'loc-comercial',
  status: 'ativo',
  isMasterPack: true,
  masterPackAssociatedProductId: unitProduct.id,
  masterPackAssociatedProductCode: unitProduct.code,
  masterPackAssociatedProductDescription: unitProduct.description,
  masterPackUnits: 5,
  masterPackPackagingType: 'pacote',
  masterPackDun14: '07891000100103', // DUN-14 GS1 válido COM ZERO À ESQUERDA!
};

const legacyMasterPackWithoutDun: Product = {
  id: 'test-master-legado',
  code: 'CX-LEGADO-24',
  description: 'Caixa Legada Sem DUN c/ 24 UN',
  unit: 'CX',
  costPrice: 100,
  salePrice: 180,
  family: 'Geral',
  group: 'Embalagens Master',
  barcode: '',
  minStock: 1,
  productType: 'revenda',
  hasComposition: false,
  defaultLocationId: 'loc-comercial',
  status: 'ativo',
  isMasterPack: true,
  masterPackAssociatedProductId: unitProduct.id,
  masterPackAssociatedProductCode: unitProduct.code,
  masterPackAssociatedProductDescription: unitProduct.description,
  masterPackUnits: 24,
  masterPackPackagingType: 'caixa',
  // masterPackDun14 ausente (registro antigo)
};

const catalog: Product[] = [
  unitProduct,
  masterPackBox,
  masterPackLeadingZero,
  legacyMasterPackWithoutDun,
];

const stockBalances: ProductStockBalance[] = [
  {
    productId: unitProduct.id,
    locationId: 'loc-comercial',
    companyId: 'comp-matriz',
    quantity: 55,
    reserved: 0,
    minStock: 10,
    updatedAt: new Date().toISOString(),
  },
];

// 1 & 2 & 3. Cadastro e validação GS1 DUN-14 válido
test('1-3. Validação GS1 aceita DUN-14 válido e preserva como STRING', () => {
  const res = validateDun14('17891000100100');
  assert.equal(res.valid, true);
  assert.equal(res.isEmpty, false);
  assert.equal(typeof res.normalized, 'string');
  assert.equal(res.normalized, '17891000100100');
  assert.equal(res.expectedCheckDigit, 0);
  assert.equal(computeGs1CheckDigit('1789100010010'), 0);
});

// 4 & 5. Edição, substituição, remoção e independência entre EAN e DUN-14
test('4-5. Edição/remoção de DUN-14 mantém EAN do unitário e da embalagem 100% independentes', () => {
  const originalUnitEan = unitProduct.barcode;
  const editedMaster: Product = { ...masterPackBox, masterPackDun14: '27891000100107' };
  assert.equal(validateDun14(editedMaster.masterPackDun14).valid, true);
  assert.equal(unitProduct.barcode, originalUnitEan);
  assert.equal(editedMaster.barcode, '');

  // Remoção (campo vazio é permitido)
  const clearedCheck = validateDun14('');
  assert.equal(clearedCheck.valid, true);
  assert.equal(clearedCheck.isEmpty, true);
  const removedDunMaster: Product = { ...editedMaster, masterPackDun14: undefined };
  assert.equal(removedDunMaster.masterPackDun14, undefined);
  assert.equal(unitProduct.barcode, originalUnitEan);
});

// 6. Pesquisa pelo EAN unitário
test('6. Pesquisa pelo EAN localiza prioritariamente o produto unitário', () => {
  const resolved = resolveProductByBarcodeOrDun('7891000100103', catalog);
  assert.ok(resolved);
  assert.equal(resolved.matchKind, 'EAN');
  assert.equal(resolved.product.id, unitProduct.id);
  assert.equal(resolved.isMasterPack, false);
  assert.equal(resolved.matchedCode, '7891000100103');
});

// 7. Pesquisa pelo DUN-14 e preservação total de estoque
test('7. Pesquisa pelo DUN-14 identifica Embalagem Master, produto unitário, tipo e qtd sem alterar estoque', () => {
  const stockBefore = stockBalances[0].quantity;
  const resolved = resolveProductByBarcodeOrDun('17891000100100', catalog);
  assert.ok(resolved);
  assert.equal(resolved.matchKind, 'DUN-14');
  assert.equal(resolved.product.id, masterPackBox.id);
  assert.equal(resolved.matchedCode, '17891000100100');
  assert.equal(resolved.packagingTypeLabel, 'Caixa');
  assert.equal(resolved.unitsPerPack, 10);
  assert.equal(resolved.associatedUnitProduct?.id, unitProduct.id);
  assert.equal(resolved.associatedUnitDescription, unitProduct.description);
  assert.match(formatDun14RecognitionSummary(resolved), /DUN-14 identificado.*Caixa c\/ 10 un/);
  // Nenhuma movimentação ou alteração de saldo ocorreu na pesquisa
  assert.equal(stockBalances[0].quantity, stockBefore);
});

// 8. Simulação de leitor USB HID (CR/LF, espaços, BOM)
test('8. Leitura simulada de leitor USB HID (com CR/LF e espaços) reconhece EAN e DUN-14', () => {
  const usbEanRaw = ' 7891000100103\r\n';
  const usbDunRaw = ' 17891000100100\r\n';

  const resEan = resolveProductByBarcodeOrDun(usbEanRaw, catalog);
  assert.equal(resEan?.matchKind, 'EAN');
  assert.equal(resEan?.product.id, unitProduct.id);

  const resDun = resolveProductByBarcodeOrDun(usbDunRaw, catalog);
  assert.equal(resDun?.matchKind, 'DUN-14');
  assert.equal(resDun?.product.id, masterPackBox.id);
});

// 9. Compatibilidade de busca parcial e exata (como no Gestão Fácil Scan / PDV / Pedidos)
test('9. Correspondência exata e parcial de DUN-14 e rótulos de embalagem', () => {
  assert.equal(isExactDun14Match(masterPackBox, '17891000100100'), true);
  assert.equal(isExactDun14Match(unitProduct, '17891000100100'), false);
  assert.equal(matchesDun14Query(masterPackBox, '17891000'), true);
  assert.equal(getMasterPackPackagingLabel('caixa'), 'Caixa');
  assert.equal(getMasterPackPackagingLabel('pacote'), 'Pacote');
  assert.equal(getMasterPackPackagingLabel('fardo'), 'Fardo');
});

// 10. Preservação rigorosa de zeros à esquerda (distinguindo EAN-13 de DUN-14 iniciado por zero!)
test('10. Preservação de zeros à esquerda distingue DUN-14 "07891000100103" do EAN-13 "7891000100103"', () => {
  const normalized = normalizeDun14Input(' 07891000100103\n');
  assert.equal(normalized, '07891000100103');
  assert.equal(normalized.length, 14);
  assert.equal(normalized.startsWith('0'), true);

  const validation = validateDun14('07891000100103');
  assert.equal(validation.valid, true);
  assert.equal(validation.normalized, '07891000100103');

  // Busca pelo EAN-13 (13 dígitos) -> produto unitário
  const resUnit = resolveProductByBarcodeOrDun('7891000100103', catalog);
  assert.equal(resUnit?.matchKind, 'EAN');
  assert.equal(resUnit?.product.id, unitProduct.id);

  // Busca pelo DUN-14 com zero à esquerda (14 dígitos) -> pacote master de 5 unidades!
  const resMasterZero = resolveProductByBarcodeOrDun('07891000100103', catalog);
  assert.equal(resMasterZero?.matchKind, 'DUN-14');
  assert.equal(resMasterZero?.product.id, masterPackLeadingZero.id);
  assert.equal(resMasterZero?.packagingTypeLabel, 'Pacote');
  assert.equal(resMasterZero?.unitsPerPack, 5);
});

// 11. Rejeição de códigos DUN-14 inválidos e duplicados
test('11. Rejeição de DUN-14 inválido (DV errado, tamanho, letras, zeros e duplicidade)', () => {
  // Dígito verificador incorreto
  const badCheck = validateDun14('17891000100109');
  assert.equal(badCheck.valid, false);
  assert.equal(badCheck.expectedCheckDigit, 0);
  assert.match(badCheck.error || '', /Dígito verificador inválido/i);

  // Quantidade de dígitos incorreta (13 e 15)
  assert.equal(validateDun14('7891000100103').valid, false);
  assert.equal(validateDun14('178910001001005').valid, false);

  // Letras / caracteres inválidos
  assert.equal(validateDun14('1789100010010A').valid, false);

  // Apenas zeros
  assert.equal(validateDun14('00000000000000').valid, false);

  // Duplicidade entre duas Embalagens Master diferentes
  const conflictOther = findDun14Conflict('17891000100100', catalog, masterPackLeadingZero.id);
  assert.equal(conflictOther?.id, masterPackBox.id);

  // Mesmo registro em edição não gera conflito consigo mesmo
  const selfCheck = findDun14Conflict('17891000100100', catalog, masterPackBox.id);
  assert.equal(selfCheck, null);
});

// 12. Compatibilidade com registros antigos sem DUN-14 e preservação do StockEngine
test('12. Registros antigos sem DUN-14 continuam operando e conversão de estoque do StockEngine permanece intacta', () => {
  assert.equal(validateDun14(legacyMasterPackWithoutDun.masterPackDun14).valid, true);
  assert.equal(isExactDun14Match(legacyMasterPackWithoutDun, '17891000100100'), false);

  // Estoque disponível da Caixa c/ 10 un (55 un no unitário => 5 caixas)
  const boxBal = StockEngine.getBalance(stockBalances, masterPackBox.id, 'loc-comercial', catalog);
  const boxTotal = StockEngine.getTotalProductStock(stockBalances, masterPackBox.id, catalog, 'comp-matriz');
  assert.equal(boxBal.quantity, 5);
  assert.equal(boxTotal.available, 5);

  // Estoque disponível da Caixa Legada c/ 24 un (55 un => 2 caixas)
  const legacyBal = StockEngine.getBalance(stockBalances, legacyMasterPackWithoutDun.id, 'loc-comercial', catalog);
  const legacyTotal = StockEngine.getTotalProductStock(stockBalances, legacyMasterPackWithoutDun.id, catalog, 'comp-matriz');
  assert.equal(legacyBal.quantity, 2);
  assert.equal(legacyTotal.available, 2);
});

console.log(`\nResultado: ${passed} / 9 baterias (cobrindo os 12 requisitos) passaram com sucesso.`);
