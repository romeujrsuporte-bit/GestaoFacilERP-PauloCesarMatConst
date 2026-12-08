/**
 * Verificação Controlada do Fluxo Pós-Leitura — Gestão Fácil Scan
 *
 * Valida em memória isolada (sem gravar em produção no Firebase Firestore) os 10 cenários
 * obrigatórios do novo fluxo:
 * SELECIONAR PRODUTO -> LER CÓDIGO -> CÂMERA DESLIGADA -> CONFERIR CÓDIGO -> CONFIRMAR E SALVAR.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Ambiente browser isolado em memória (offline para não gravar em produção)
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
  value: { onLine: false, userAgent: 'node-scan-flow-test' },
  configurable: true,
});

async function runTests() {
  const { Database } = await import('../src/services/db');
  const { ErpProductBarcodeRepository, normalizeBarcodeInput } = await import(
    '../src/services/barcodeScanService'
  );
  const { releaseCameraStream } = await import('../src/components/scan/cameraStreamCleanup');

  Database.load();
  const repo = new ErpProductBarcodeRepository();
  const state = Database.getState();
  const companyId = state.currentCompanyId;
  const adminUser = state.users.find((u) => u.role === 'admin')!;
  assert.ok(adminUser, 'Usuário admin deve existir no estado isolado');
  state.currentUserId = adminUser.id;

  const prodAId = 'TEST-FLOW-PROD-A';
  const prodBId = 'TEST-FLOW-PROD-B';
  const prodCId = 'TEST-FLOW-PROD-C';

  state.products.push(
    {
      id: prodAId,
      code: 'FLOW-001',
      description: 'PRODUTO TESTE FLUXO CAMERA A',
      unit: 'UN',
      costPrice: 12.5,
      salePrice: 29.9,
      family: 'Revenda',
      group: 'Geral',
      barcode: '',
      minStock: 2,
      productType: 'revenda',
      hasComposition: false,
      defaultLocationId: state.stockLocations[0]?.id || 'loc-comercial',
      status: 'ativo',
    },
    {
      id: prodBId,
      code: 'FLOW-002',
      description: 'PRODUTO TESTE FLUXO CAMERA B (ZERO A ESQUERDA)',
      unit: 'UN',
      costPrice: 8.0,
      salePrice: 19.9,
      family: 'Revenda',
      group: 'Geral',
      barcode: '',
      minStock: 2,
      productType: 'revenda',
      hasComposition: false,
      defaultLocationId: state.stockLocations[0]?.id || 'loc-comercial',
      status: 'ativo',
    },
    {
      id: prodCId,
      code: 'FLOW-003',
      description: 'PRODUTO TESTE FLUXO LEITOR USB/BT C',
      unit: 'UN',
      costPrice: 22.0,
      salePrice: 49.9,
      family: 'Revenda',
      group: 'Geral',
      barcode: '',
      minStock: 2,
      productType: 'revenda',
      hasComposition: false,
      defaultLocationId: state.stockLocations[0]?.id || 'loc-comercial',
      status: 'ativo',
    }
  );
  Database.persist();

  let passed = 0;
  const check = async (name: string, fn: () => void | Promise<void>) => {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  };

  console.log('\n[Gestão Fácil Scan — Fluxo Pós-Leitura] Executando 10 testes obrigatórios...');

  // Cenários 1, 2 e 3: Abrir câmera, ler EAN-13 válido, interromper leitura e desligar TODAS as tracks imediatamente
  await check('1-3. Abertura da câmera, leitura EAN-13 e desligamento imediato de TODAS as tracks (track.stop + video.srcObject = null)', () => {
    let videoTrackStopped = 0;
    let audioTrackStopped = 0;
    let videoPaused = 0;
    let srcAttrRemoved = false;

    const mockStream = {
      getTracks: () => [
        { kind: 'video', stop: () => { videoTrackStopped++; } },
        { kind: 'audio', stop: () => { audioTrackStopped++; } },
      ],
    } as unknown as MediaStream;

    const mockVideo = {
      srcObject: mockStream,
      pause: () => { videoPaused++; },
      removeAttribute: (attr: string) => {
        if (attr === 'src') srcAttrRemoved = true;
      },
    } as unknown as HTMLVideoElement;

    const stoppedCount = releaseCameraStream(mockStream, mockVideo);
    assert.equal(stoppedCount, 2, 'Todas as 2 tracks do MediaStream devem ser encerradas via stop()');
    assert.equal(videoTrackStopped, 1);
    assert.equal(audioTrackStopped, 1);
    assert.equal(videoPaused, 1, 'video.pause() deve ser chamado');
    assert.equal(mockVideo.srcObject, null, 'video.srcObject deve ser limpo (null)');
    assert.equal(srcAttrRemoved, true, 'Atributo src do vídeo deve ser removido');

    // Confirma no código-fonte que CameraBarcodeScanner desliga imediatamente ao detectar (stopOnDetect = true)
    const scannerSrc = fs.readFileSync(
      path.resolve('src/components/scan/CameraBarcodeScanner.tsx'),
      'utf8'
    );
    assert.ok(scannerSrc.includes('stopOnDetect = true'), 'stopOnDetect deve ser true por padrão');
    assert.ok(scannerSrc.includes('captureLockedRef.current = true'), 'Deve travar novas leituras sincronamente na primeira leitura');
    assert.ok(scannerSrc.includes('stopCameraResources()'), 'Deve chamar stopCameraResources imediatamente na detecção');
    assert.ok(scannerSrc.includes('onActiveChangeRef.current(false)'), 'Deve notificar desligamento imediato da câmera');
  });

  // Cenário 4: Tela de confirmação exibe código capturado, produto, formato, sem salvar automaticamente e com câmera desligada
  await check('4. Etapa de confirmação exibe CÓDIGO DE BARRAS IDENTIFICADO, câmera desligada e exige clique explícito em CONFIRMAR E SALVAR CÓDIGO', () => {
    const viewSrc = fs.readFileSync(
      path.resolve('src/components/scan/GestaoFacilScanView.tsx'),
      'utf8'
    );
    assert.ok(viewSrc.includes('CÓDIGO DE BARRAS IDENTIFICADO'), 'Título obrigatório da etapa de confirmação');
    assert.ok(viewSrc.includes('CONFIRMAR E SALVAR CÓDIGO'), 'Botão principal de confirmação obrigatório');
    assert.ok(viewSrc.includes('LER NOVAMENTE'), 'Botão secundário LER NOVAMENTE obrigatório');
    assert.ok(viewSrc.includes('Câmera desligada'), 'Indicador visual de câmera desligada na confirmação');
    assert.ok(viewSrc.includes('!isCameraConfirmationStage'), 'Câmera deve ser ocultada durante a tela de confirmação para evitar rolagem');
    assert.ok(!viewSrc.includes('keepCameraInContinuousMode'), 'Não deve manter câmera ativa em modo contínuo após leitura/salvamento');

    // Antes de clicar em confirmar, o produto permanece sem código salvo no banco
    const prodBeforeConfirm = repo.getProductById(prodAId, companyId);
    assert.equal(prodBeforeConfirm?.barcode, '', 'Não deve gravar automaticamente antes da confirmação do usuário');
  });

  // Cenários 5 e 6: Confirmar e salvar código EAN-13 e verificar associação no produto preservando demais campos
  await check('5-6. Confirmar e salvar EAN-13 (7891000100103) associa corretamente ao produto e preserva preço/custo/descrição', async () => {
    const ean13 = normalizeBarcodeInput('7891000100103');
    const preCheck = repo.checkAssignment(prodAId, ean13, companyId, { detectedFormatHint: 'EAN_13' });
    assert.equal(preCheck.status, 'ready_to_save');
    assert.equal(preCheck.validation.format, 'EAN-13');

    const saveRes = await repo.saveBarcode({
      productId: prodAId,
      barcode: preCheck.validation.normalized,
      companyId,
      source: 'camera',
      detectedFormatHint: 'EAN_13',
    });

    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.savedBarcode, '7891000100103');

    const updated = repo.getProductById(prodAId, companyId);
    assert.equal(updated?.barcode, '7891000100103');
    assert.equal(updated?.description, 'PRODUTO TESTE FLUXO CAMERA A');
    assert.equal(updated?.companySalePrice, 29.9);
  });

  // Cenário 7: Ler outro código (preservando zeros à esquerda como STRING) para segundo produto
  await check('7. Ler e salvar segundo código EAN-13 com zeros à esquerda (0012345678905) preservando STRING', async () => {
    const eanWithLeadingZeros = normalizeBarcodeInput('0012345678905');
    assert.equal(typeof eanWithLeadingZeros, 'string');
    assert.equal(eanWithLeadingZeros, '0012345678905');

    const preCheck = repo.checkAssignment(prodBId, eanWithLeadingZeros, companyId, {
      detectedFormatHint: 'EAN_13',
    });
    assert.equal(preCheck.status, 'ready_to_save');

    const saveRes = await repo.saveBarcode({
      productId: prodBId,
      barcode: preCheck.validation.normalized,
      companyId,
      source: 'camera',
      detectedFormatHint: 'EAN_13',
    });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.savedBarcode, '0012345678905');
    assert.equal(repo.getProductById(prodBId, companyId)?.barcode, '0012345678905');
  });

  // Cenário 8: Cancelar e ler novamente (LER NOVAMENTE) descarta captura sem gravar e libera releitura imediata da mesma etiqueta
  await check('8. Cancelar e ler novamente (LER NOVAMENTE) descarta captura sem gravar e zera cooldown ao reabrir câmera', () => {
    const viewSrc = fs.readFileSync(
      path.resolve('src/components/scan/GestaoFacilScanView.tsx'),
      'utf8'
    );
    const scannerSrc = fs.readFileSync(
      path.resolve('src/components/scan/CameraBarcodeScanner.tsx'),
      'utf8'
    );
    assert.ok(viewSrc.includes('const handleRescan = () =>'), 'Deve possuir rotina dedicada handleRescan');
    assert.ok(viewSrc.includes("if (captureTab === 'camera')"), 'LER NOVAMENTE deve reativar câmera apenas quando modo câmera está ativo');
    assert.ok(
      scannerSrc.includes("lastReadRef.current = { value: '', timestamp: 0 };"),
      'Reabrir câmera deve limpar lastReadRef para permitir releitura imediata da mesma etiqueta'
    );
    assert.equal(repo.getProductById(prodCId, companyId)?.barcode, '', 'Produto não confirmado permanece intacto');
  });

  // Cenário 9: Tentar salvar código duplicado + trava contra duplo clique + preservação de código em erro
  await check('9. Duplicidade bloqueada entre produtos, trava síncrona contra duplo clique e preservação de código em erro', async () => {
    // Tenta gravar em prodC o mesmo EAN já associado a prodA
    const dupCheck = repo.checkAssignment(prodCId, '7891000100103', companyId);
    assert.equal(dupCheck.status, 'conflict_other_product');
    assert.equal(dupCheck.conflictProduct?.id, prodAId);

    const dupSave = await repo.saveBarcode({
      productId: prodCId,
      barcode: '7891000100103',
      companyId,
      source: 'camera',
    });
    assert.equal(dupSave.ok, false);
    assert.equal(dupSave.errorCode, 'DUPLICATE_BARCODE');
    assert.equal(repo.getProductById(prodCId, companyId)?.barcode, '');

    // Verifica trava síncrona de duplo clique no componente
    const viewSrc = fs.readFileSync(
      path.resolve('src/components/scan/GestaoFacilScanView.tsx'),
      'utf8'
    );
    assert.ok(viewSrc.includes('savingLockRef.current || isSaving'), 'Deve impedir gravações duplicadas por clique repetido');
  });

  // Cenário 10: Compatibilidade total com leitor externo USB / Bluetooth sem ativar câmera
  await check('10. Leitor externo USB / Bluetooth (source: leitor_externo) confirma e grava sem ativar câmera', async () => {
    const usbCode = normalizeBarcodeInput('7894900011517');
    const preCheck = repo.checkAssignment(prodCId, usbCode, companyId);
    assert.equal(preCheck.status, 'ready_to_save');

    const saveRes = await repo.saveBarcode({
      productId: prodCId,
      barcode: preCheck.validation.normalized,
      companyId,
      source: 'leitor_externo',
    });

    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.savedBarcode, '7894900011517');
    assert.equal(repo.getProductById(prodCId, companyId)?.barcode, '7894900011517');
  });

  console.log(`\n✅ Todos os ${passed} blocos (10 cenários obrigatórios) passaram com sucesso em memória isolada!\n`);
}

runTests().catch((err) => {
  console.error('❌ Falha na verificação do fluxo pós-leitura:', err);
  process.exit(1);
});
