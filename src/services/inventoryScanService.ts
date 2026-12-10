/**
 * Serviço de Domínio, Concorrência e Aplicação Atômica do Módulo Inventário Scan
 *
 * Regras arquiteturais estritas:
 * - Reutiliza integralmente a mesma regra de permissão do Gestão Fácil Scan
 *   (`Database.isSubItemAllowedForUser('gestao_facil_scan', user)`).
 * - Nunca cria estoque paralelo nem catálogo paralelo: lê produtos/saldos oficiais
 *   e efetiva ajustes exclusivamente via `StockEngine.applyMovement`
 *   (`type: 'ajuste_inventario'`, `originDocType: 'inventario'`).
 * - Separação absoluta por empresa (`companyId`) e depósito (`locationId`).
 * - Detecção em dupla camada de movimentações concorrentes ocorridas após a abertura/leitura
 *   do item (`stockBalances.quantity` + `updatedAt` E `stockMovements.date > baselineCapturedAt`).
 * - Preparação pura e atômica (`prepareInventoryApplicationOnState`): simula 100% dos itens
 *   em cópia isolada antes de qualquer persistência; se um item falhar, NENHUM item é aplicado.
 */

import {
  AuditLog,
  InventoryCount,
  InventoryCountItem,
  InventoryScanAdjustmentMode,
  InventoryScanConflictResolution,
  InventoryScanDuplicateAction,
  InventoryScanStatus,
  Product,
  ProductStockBalance,
  StockLocation,
  StockMovement,
  User,
} from '../types';
import { Database, DatabaseState } from './db';
import { StockEngine } from './stockEngine';
import { normalizeBarcodeInput, normalizeSearchText } from './barcodeScanService';
import { normalizeDun14Input } from './masterPackDunService';

export interface InventoryScanProductLookupResult {
  product: Product;
  matchedCode: string;
  matchedField: 'barcode' | 'masterPackDun14' | 'code' | 'manual_select';
  currentStock: number;
  balanceUpdatedAt?: string;
}

export interface InventoryScanSearchProductItem {
  product: Product;
  currentStock: number;
  balanceUpdatedAt?: string;
  countedItem: InventoryCountItem | null;
}

export interface InventoryScanDuplicatePreview {
  valid: boolean;
  resultingQuantity: number;
  error?: string;
}

export interface InventoryScanConcurrentConflict {
  productId: string;
  productCode: string;
  description: string;
  unit: string;
  adjustmentMode: InventoryScanAdjustmentMode;
  countedQuantity: number;
  baselineStock: number;
  liveStock: number;
  stockDeltaSinceBaseline: number;
  baselineCapturedAt: string;
  liveBalanceUpdatedAt?: string;
  movementsAfterBaseline: StockMovement[];
  recommendedResolution: InventoryScanConflictResolution;
  preservedExpectedStock: number;
  forcedExpectedStock: number;
  deltaOverLiveExpectedStock: number;
  isResolved: boolean;
  selectedResolution?: InventoryScanConflictResolution;
  effectiveExpectedStock: number;
  effectiveDelta: number;
  wouldResultNegative: boolean;
}

export interface InventoryScanReviewItemSummary {
  item: InventoryCountItem;
  product: Product | null;
  liveStock: number;
  mode: InventoryScanAdjustmentMode;
  expectedStockAfter: number;
  delta: number;
  hasConflict: boolean;
  conflict: InventoryScanConcurrentConflict | null;
  isNegativeBlocked: boolean;
}

export interface InventoryScanReviewSummary {
  totalProducts: number;
  replacedCount: number;
  addedCount: number;
  subtractedCount: number;
  unchangedCount: number;
  totalPositiveDelta: number;
  totalNegativeDelta: number;
  netDelta: number;
  unresolvedConflictCount: number;
  negativeBlockedCount: number;
  items: InventoryScanReviewItemSummary[];
  conflicts: InventoryScanConcurrentConflict[];
}

export type InventoryScanApplyErrorCode =
  | 'PERMISSION_DENIED'
  | 'INVALID_SESSION'
  | 'INVALID_COMPANY_OR_LOCATION'
  | 'ALREADY_APPLIED'
  | 'SESSION_CANCELLED'
  | 'EMPTY_SESSION'
  | 'INVALID_PRODUCT_OR_QUANTITY'
  | 'DUPLICATE_ITEM_IN_SESSION'
  | 'CONCURRENT_CONFLICT'
  | 'NEGATIVE_STOCK_BLOCKED'
  | 'DOCUMENT_SIZE_LIMIT_EXCEEDED'
  | 'OFFLINE_OR_UNAUTHENTICATED'
  | 'TRANSACTION_FAILED';

export interface PreparedInventoryApplicationSuccess {
  ok: true;
  appliedSession: InventoryCount;
  updatedInventoryCounts: InventoryCount[];
  updatedBalances: ProductStockBalance[];
  createdMovements: StockMovement[];
  updatedMovements: StockMovement[];
  auditLog: AuditLog;
}

export interface PreparedInventoryApplicationFailure {
  ok: false;
  code: InventoryScanApplyErrorCode;
  message: string;
  conflicts?: InventoryScanConcurrentConflict[];
}

export type PreparedInventoryApplicationResult =
  | PreparedInventoryApplicationSuccess
  | PreparedInventoryApplicationFailure;

export interface InventoryScanOperationResult<T = InventoryCount> {
  ok: boolean;
  code?: InventoryScanApplyErrorCode | 'NOT_FOUND' | 'VALIDATION_ERROR';
  message: string;
  data?: T;
  conflicts?: InventoryScanConcurrentConflict[];
}

const MAX_MOVEMENTS_IN_STATE = 250;
const EPSILON = 0.0001;

export function roundInventoryQty(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

export function getAdjustmentModeLabel(mode?: InventoryScanAdjustmentMode): string {
  switch (mode) {
    case 'adicionar':
      return 'Adicionar ao Estoque';
    case 'diminuir':
      return 'Diminuir do Estoque';
    case 'substituir':
    default:
      return 'Substituir Estoque';
  }
}

export function getScanStatusLabel(status?: InventoryScanStatus): string {
  switch (status) {
    case 'em_andamento':
      return 'Em andamento';
    case 'aguardando_confirmacao':
      return 'Aguardando confirmação';
    case 'aplicado':
      return 'Aplicado';
    case 'cancelado':
      return 'Cancelado';
    default:
      return 'Em andamento';
  }
}

export function isInventoryScanSession(record: InventoryCount): boolean {
  return record?.origin === 'inventario_scan';
}

export function getEffectiveScanStatus(record: InventoryCount): InventoryScanStatus {
  if (record.scanStatus) return record.scanStatus;
  return record.status === 'concluido' ? 'aplicado' : 'em_andamento';
}

/**
 * Permissão do Inventário Scan: reutiliza EXATAMENTE a mesma regra do Gestão Fácil Scan.
 * Não cria permissão paralela nem amplia privilégios.
 */
export function canUserAccessInventoryScan(user?: User): boolean {
  const target = user || Database.getCurrentUser();
  if (!target || target.status === 'inativo') return false;
  return Database.isSubItemAllowedForUser('gestao_facil_scan', target);
}

/**
 * Calcula saldo esperado e diferença para uma operação de ajuste sobre um saldo de referência.
 */
export function computeExpectedStock(
  referenceStock: number,
  countedQuantity: number,
  mode: InventoryScanAdjustmentMode
): { expectedStockAfter: number; delta: number } {
  const ref = roundInventoryQty(referenceStock);
  const qty = roundInventoryQty(countedQuantity);

  if (mode === 'adicionar') {
    const expected = roundInventoryQty(ref + qty);
    return { expectedStockAfter: expected, delta: qty };
  }
  if (mode === 'diminuir') {
    const expected = roundInventoryQty(ref - qty);
    return { expectedStockAfter: expected, delta: roundInventoryQty(-qty) };
  }
  // substituir
  return {
    expectedStockAfter: qty,
    delta: roundInventoryQty(qty - ref),
  };
}

/**
 * Valida e calcula a quantidade resultante no fluxo de duplicidade (produto já bipado).
 * Bloqueia qualquer resultado negativo.
 */
export function resolveDuplicateQuantity(
  previousQuantity: number,
  newQuantity: number,
  action: InventoryScanDuplicateAction
): InventoryScanDuplicatePreview {
  const prev = roundInventoryQty(previousQuantity);
  const incoming = roundInventoryQty(newQuantity);

  if (!Number.isFinite(incoming) || incoming < 0) {
    return {
      valid: false,
      resultingQuantity: prev,
      error: 'Informe uma quantidade válida (maior ou igual a zero).',
    };
  }

  if (action === 'somar') {
    if (incoming <= 0) {
      return {
        valid: false,
        resultingQuantity: prev,
        error: 'Para somar, informe uma quantidade maior que zero.',
      };
    }
    return { valid: true, resultingQuantity: roundInventoryQty(prev + incoming) };
  }

  if (action === 'substituir') {
    return { valid: true, resultingQuantity: incoming };
  }

  // diminuir
  if (incoming <= 0) {
    return {
      valid: false,
      resultingQuantity: prev,
      error: 'Para diminuir, informe uma quantidade maior que zero.',
    };
  }
  const result = roundInventoryQty(prev - incoming);
  if (result < 0) {
    return {
      valid: false,
      resultingQuantity: result,
      error: `Não é permitido deixar a quantidade contada negativa (${prev} - ${incoming} = ${result}).`,
    };
  }
  return { valid: true, resultingQuantity: result };
}

/**
 * Resolve o balance real monitorado para um produto (para Embalagem Master, acompanha o produto unitário associado).
 */
function resolveTrackedBalanceRecord(
  balances: ProductStockBalance[],
  productId: string,
  locationId: string,
  products: Product[]
): { trackedProductId: string; balance?: ProductStockBalance } {
  const prod = products.find((p) => p.id === productId);
  const isMaster = !!(
    prod?.isMasterPack &&
    prod.masterPackAssociatedProductId &&
    (prod.masterPackUnits || 1) > 0
  );
  const trackedProductId = isMaster ? prod!.masterPackAssociatedProductId! : productId;
  const balance = balances.find(
    (b) => b.productId === trackedProductId && b.locationId === locationId
  );
  return { trackedProductId, balance };
}

/**
 * Identifica um produto no catálogo oficial do ERP via código de barras (EAN/UPC/Code 128) ou DUN-14.
 * NÃO altera o cadastro do produto. Retorna null caso o código não exista no catálogo.
 */
export function findProductByBarcodeForInventory(
  rawCode: string,
  products: Product[],
  balances: ProductStockBalance[],
  locationId: string
): InventoryScanProductLookupResult | null {
  const normalized = normalizeBarcodeInput(rawCode);
  if (!normalized) return null;

  const normalizedUpper = normalized.toUpperCase();
  const normalizedDun = normalizeDun14Input(normalized);

  // Equivalência padrão UPC-A (12 dígitos) <-> EAN-13 com zero à esquerda (13 dígitos)
  const upcEanAlternate =
    /^\d{12}$/.test(normalized)
      ? `0${normalized}`
      : /^0\d{12}$/.test(normalized)
      ? normalized.slice(1)
      : null;

  const activeFirst = [...products].sort((a, b) => {
    const aActive = a.status === 'inativo' ? 1 : 0;
    const bActive = b.status === 'inativo' ? 1 : 0;
    return aActive - bActive;
  });

  // 1. Correspondência exata em barcode principal
  for (const prod of activeFirst) {
    const prodBarcode = normalizeBarcodeInput(prod.barcode);
    if (!prodBarcode) continue;
    if (
      prodBarcode === normalized ||
      prodBarcode.toUpperCase() === normalizedUpper ||
      (upcEanAlternate && prodBarcode === upcEanAlternate)
    ) {
      const currentStock = roundInventoryQty(
        StockEngine.getBalance(balances, prod.id, locationId, products).quantity
      );
      const { balance } = resolveTrackedBalanceRecord(balances, prod.id, locationId, products);
      return {
        product: prod,
        matchedCode: prodBarcode,
        matchedField: 'barcode',
        currentStock,
        balanceUpdatedAt: balance?.updatedAt,
      };
    }
  }

  // 2. Correspondência exata em DUN-14 de Embalagem Master
  if (normalizedDun) {
    for (const prod of activeFirst) {
      const prodDun = normalizeDun14Input(prod.masterPackDun14);
      if (prodDun && prodDun === normalizedDun) {
        const currentStock = roundInventoryQty(
          StockEngine.getBalance(balances, prod.id, locationId, products).quantity
        );
        const { balance } = resolveTrackedBalanceRecord(balances, prod.id, locationId, products);
        return {
          product: prod,
          matchedCode: prodDun,
          matchedField: 'masterPackDun14',
          currentStock,
          balanceUpdatedAt: balance?.updatedAt,
        };
      }
    }
  }

  return null;
}

/**
 * Pesquisa produtos do catálogo oficial do ERP por descrição, código interno, referência
 * ou código de barras (EAN/UPC/Code 128/DUN-14), retornando o estoque oficial no depósito
 * da sessão e se o produto já foi contado — sem jamais alterar o cadastro de produtos.
 */
export function searchProductsForInventory(params: {
  query: string;
  products: Product[];
  balances: ProductStockBalance[];
  locationId: string;
  sessionItems?: InventoryCountItem[];
  filterMode?: 'all' | 'pending' | 'counted';
  limit?: number;
}): InventoryScanSearchProductItem[] {
  const {
    query,
    products,
    balances,
    locationId,
    sessionItems = [],
    filterMode = 'all',
    limit = 80,
  } = params;

  const countedMap = new Map<string, InventoryCountItem>();
  for (const item of sessionItems) {
    countedMap.set(item.productId, item);
  }

  const normalizedQuery = normalizeSearchText(query);
  const normalizedCode = normalizeBarcodeInput(query);
  const normalizedCodeUpper = normalizedCode.toUpperCase();
  const normalizedDun = normalizeDun14Input(normalizedCode);
  const tokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];

  const scored: Array<{ rank: number; item: InventoryScanSearchProductItem }> = [];

  for (const prod of products || []) {
    if (prod.status === 'inativo') continue;
    const countedItem = countedMap.get(prod.id) || null;
    if (filterMode === 'pending' && countedItem) continue;
    if (filterMode === 'counted' && !countedItem) continue;

    let rank = 50;
    if (tokens.length > 0) {
      const prodBarcode = normalizeBarcodeInput(prod.barcode);
      const prodDun = normalizeDun14Input(prod.masterPackDun14);
      const prodCodeUpper = String(prod.code || '').trim().toUpperCase();
      const prodRefUpper = String(prod.referenceCode || '').trim().toUpperCase();

      if (
        normalizedCode &&
        (prodBarcode === normalizedCode ||
          (prodDun && normalizedDun && prodDun === normalizedDun))
      ) {
        rank = 0;
      } else if (
        normalizedCodeUpper &&
        (prodCodeUpper === normalizedCodeUpper || prodRefUpper === normalizedCodeUpper)
      ) {
        rank = 1;
      } else {
        const haystack = normalizeSearchText(
          [
            prod.description,
            prod.code,
            prod.referenceCode,
            prod.barcode,
            prod.masterPackDun14,
            prod.family,
            prod.group,
          ]
            .filter(Boolean)
            .join(' ')
        );
        const matchesAllTokens = tokens.every((t) => haystack.includes(t));
        if (!matchesAllTokens) continue;
        rank = normalizeSearchText(prod.description).startsWith(normalizedQuery) ? 10 : 20;
      }
    }

    const currentStock = roundInventoryQty(
      StockEngine.getBalance(balances, prod.id, locationId, products).quantity
    );
    const { balance } = resolveTrackedBalanceRecord(balances, prod.id, locationId, products);

    scored.push({
      rank,
      item: {
        product: prod,
        currentStock,
        balanceUpdatedAt: balance?.updatedAt,
        countedItem,
      },
    });
  }

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return String(a.item.product.description || '').localeCompare(
      String(b.item.product.description || ''),
      'pt-BR'
    );
  });

  return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Calcula o alvo efetivo e delta de um item considerando eventual resolução explícita de conflito concorrente.
 */
function computeEffectiveOutcomeForItem(
  item: InventoryCountItem,
  liveStock: number,
  hasConcurrentChange: boolean
): {
  expectedStockAfter: number;
  delta: number;
  recommendedResolution: InventoryScanConflictResolution;
  preservedExpectedStock: number;
  forcedExpectedStock: number;
  deltaOverLiveExpectedStock: number;
} {
  const mode: InventoryScanAdjustmentMode = item.adjustmentMode || 'substituir';
  const baselineStock = roundInventoryQty(
    item.baselineStock !== undefined ? item.baselineStock : item.systemQuantity
  );
  const counted = roundInventoryQty(item.countedQuantity);
  const live = roundInventoryQty(liveStock);

  const originalDivergence = roundInventoryQty(counted - baselineStock);
  const preservedExpectedStock = roundInventoryQty(live + originalDivergence);
  const forcedExpectedStock = counted;
  const deltaOverLiveExpectedStock =
    mode === 'adicionar'
      ? roundInventoryQty(live + counted)
      : mode === 'diminuir'
      ? roundInventoryQty(live - counted)
      : preservedExpectedStock;

  const recommendedResolution: InventoryScanConflictResolution =
    mode === 'substituir' ? 'preservar_movimentacoes' : 'aplicar_delta_sobre_atual';

  if (!hasConcurrentChange) {
    const calc = computeExpectedStock(live, counted, mode);
    return {
      expectedStockAfter: calc.expectedStockAfter,
      delta: calc.delta,
      recommendedResolution,
      preservedExpectedStock,
      forcedExpectedStock,
      deltaOverLiveExpectedStock,
    };
  }

  const chosen = item.conflictResolution || recommendedResolution;
  if (mode === 'substituir') {
    if (chosen === 'forcar_contagem') {
      return {
        expectedStockAfter: forcedExpectedStock,
        delta: roundInventoryQty(forcedExpectedStock - live),
        recommendedResolution,
        preservedExpectedStock,
        forcedExpectedStock,
        deltaOverLiveExpectedStock,
      };
    }
    // preservar_movimentacoes (padrão seguro): mantém movimentações legítimas ocorridas após a contagem
    return {
      expectedStockAfter: preservedExpectedStock,
      delta: originalDivergence,
      recommendedResolution,
      preservedExpectedStock,
      forcedExpectedStock,
      deltaOverLiveExpectedStock,
    };
  }

  // adicionar / diminuir -> aplica delta sobre o saldo vivo atual
  const delta = mode === 'adicionar' ? counted : roundInventoryQty(-counted);
  return {
    expectedStockAfter: roundInventoryQty(live + delta),
    delta,
    recommendedResolution,
    preservedExpectedStock,
    forcedExpectedStock,
    deltaOverLiveExpectedStock,
  };
}

/**
 * Detector em dupla camada de movimentações concorrentes ocorridas após a leitura do item:
 * 1) Comparação direta do saldo vivo (`stockBalances.quantity` e `updatedAt`) com o baseline do item.
 * 2) Inspeção de `stockMovements` posteriores a `baselineCapturedAt` para o mesmo produto/depósito/empresa.
 */
export function detectConcurrentMovements(
  session: InventoryCount,
  liveBalances: ProductStockBalance[],
  liveMovements: StockMovement[],
  products: Product[]
): InventoryScanConcurrentConflict[] {
  const conflicts: InventoryScanConcurrentConflict[] = [];

  for (const item of session.items || []) {
    const baselineStock = roundInventoryQty(
      item.baselineStock !== undefined ? item.baselineStock : item.systemQuantity
    );
    const baselineCapturedAt = item.baselineCapturedAt || session.openedAt || session.date;
    const liveStock = roundInventoryQty(
      StockEngine.getBalance(liveBalances, item.productId, session.locationId, products).quantity
    );
    const { trackedProductId, balance: liveBalanceRecord } = resolveTrackedBalanceRecord(
      liveBalances,
      item.productId,
      session.locationId,
      products
    );
    const liveBalanceUpdatedAt = liveBalanceRecord?.updatedAt;

    const movementsAfterBaseline = (liveMovements || []).filter((m) => {
      if (m.companyId !== session.companyId) return false;
      if (m.locationId !== session.locationId) return false;
      if (m.originDocId === session.id) return false;
      const matchesProduct =
        m.productId === item.productId ||
        m.productId === trackedProductId ||
        m.masterPackProductId === item.productId;
      if (!matchesProduct) return false;
      return String(m.date || '') > String(baselineCapturedAt || '');
    });

    const balanceQtyChanged = Math.abs(liveStock - baselineStock) > EPSILON;
    const balanceTimestampChanged = !!(
      liveBalanceUpdatedAt &&
      item.baselineBalanceUpdatedAt &&
      liveBalanceUpdatedAt > item.baselineBalanceUpdatedAt
    );
    const balanceNewlyUpdatedAfterBaseline = !!(
      liveBalanceUpdatedAt &&
      !item.baselineBalanceUpdatedAt &&
      liveBalanceUpdatedAt > baselineCapturedAt
    );
    const hasConcurrentChange =
      balanceQtyChanged ||
      movementsAfterBaseline.length > 0 ||
      balanceTimestampChanged ||
      balanceNewlyUpdatedAfterBaseline;

    if (!hasConcurrentChange) continue;

    // Verifica se a resolução explícita do usuário ainda corresponde exatamente ao estado vivo atual
    // (imune a pequenas diferenças de relógio entre dispositivos, mas invalida imediatamente se ocorrer nova movimentação)
    const latestMovementDate = movementsAfterBaseline.reduce(
      (max, m) => (String(m.date || '') > max ? String(m.date || '') : max),
      ''
    );
    const resolutionMatchesLiveState = !!(
      item.conflictResolution &&
      item.conflictResolvedAt &&
      item.conflictResolvedForLiveStock !== undefined &&
      Math.abs(roundInventoryQty(item.conflictResolvedForLiveStock) - liveStock) <= EPSILON &&
      (item.conflictResolvedForBalanceUpdatedAt || '') === (liveBalanceUpdatedAt || '') &&
      (item.conflictResolvedMovementCount ?? -1) === movementsAfterBaseline.length &&
      (item.conflictResolvedLatestMovementDate || '') === latestMovementDate
    );

    const outcome = computeEffectiveOutcomeForItem(item, liveStock, true);
    const mode: InventoryScanAdjustmentMode = item.adjustmentMode || 'substituir';

    conflicts.push({
      productId: item.productId,
      productCode: item.productCode,
      description: item.description,
      unit: item.unit || 'UN',
      adjustmentMode: mode,
      countedQuantity: roundInventoryQty(item.countedQuantity),
      baselineStock,
      liveStock,
      stockDeltaSinceBaseline: roundInventoryQty(liveStock - baselineStock),
      baselineCapturedAt,
      liveBalanceUpdatedAt,
      movementsAfterBaseline,
      recommendedResolution: outcome.recommendedResolution,
      preservedExpectedStock: outcome.preservedExpectedStock,
      forcedExpectedStock: outcome.forcedExpectedStock,
      deltaOverLiveExpectedStock: outcome.deltaOverLiveExpectedStock,
      isResolved: resolutionMatchesLiveState,
      selectedResolution: resolutionMatchesLiveState ? item.conflictResolution : undefined,
      effectiveExpectedStock: outcome.expectedStockAfter,
      effectiveDelta: outcome.delta,
      wouldResultNegative: outcome.expectedStockAfter < -EPSILON,
    });
  }

  return conflicts;
}

/**
 * Monta o resumo completo de revisão da sessão para a tela de Revisão e Confirmação.
 */
export function buildInventoryReviewSummary(
  session: InventoryCount,
  liveBalances: ProductStockBalance[],
  liveMovements: StockMovement[],
  products: Product[]
): InventoryScanReviewSummary {
  const conflicts = detectConcurrentMovements(session, liveBalances, liveMovements, products);
  const conflictMap = new Map(conflicts.map((c) => [c.productId, c]));

  let replacedCount = 0;
  let addedCount = 0;
  let subtractedCount = 0;
  let unchangedCount = 0;
  let totalPositiveDelta = 0;
  let totalNegativeDelta = 0;
  let negativeBlockedCount = 0;

  const items: InventoryScanReviewItemSummary[] = (session.items || []).map((item) => {
    const product = products.find((p) => p.id === item.productId) || null;
    const liveStock = roundInventoryQty(
      StockEngine.getBalance(liveBalances, item.productId, session.locationId, products).quantity
    );
    const mode: InventoryScanAdjustmentMode = item.adjustmentMode || 'substituir';
    const conflict = conflictMap.get(item.productId) || null;
    const outcome = computeEffectiveOutcomeForItem(item, liveStock, Boolean(conflict));

    if (mode === 'substituir') replacedCount += 1;
    else if (mode === 'adicionar') addedCount += 1;
    else if (mode === 'diminuir') subtractedCount += 1;

    if (Math.abs(outcome.delta) <= EPSILON) {
      unchangedCount += 1;
    } else if (outcome.delta > 0) {
      totalPositiveDelta = roundInventoryQty(totalPositiveDelta + outcome.delta);
    } else {
      totalNegativeDelta = roundInventoryQty(totalNegativeDelta + outcome.delta);
    }

    const isNegativeBlocked = outcome.expectedStockAfter < -EPSILON;
    if (isNegativeBlocked) {
      negativeBlockedCount += 1;
    }

    return {
      item,
      product,
      liveStock,
      mode,
      expectedStockAfter: outcome.expectedStockAfter,
      delta: outcome.delta,
      hasConflict: Boolean(conflict),
      conflict,
      isNegativeBlocked,
    };
  });

  const unresolvedConflictCount = conflicts.filter((c) => !c.isResolved).length;

  return {
    totalProducts: items.length,
    replacedCount,
    addedCount,
    subtractedCount,
    unchangedCount,
    totalPositiveDelta,
    totalNegativeDelta,
    netDelta: roundInventoryQty(totalPositiveDelta + totalNegativeDelta),
    unresolvedConflictCount,
    negativeBlockedCount,
    items,
    conflicts,
  };
}

/**
 * Núcleo puro de preparação e validação atômica de aplicação do Inventário Scan.
 * Executado sobre o snapshot oficial do servidor (dentro de `runTransaction`) OU
 * em memória em ambientes de teste isolado.
 *
 * GARANTIAS:
 * - Nunca muta `targetState` diretamente.
 * - Valida usuário, permissão do Gestão Fácil Scan, empresa, depósito ativo,
 *   bloqueio de reaplicação (idempotência), integridade de todos os itens,
 *   ausência de conflitos concorrentes não reconciliados e saldo não negativo.
 * - Simula 100% das movimentações via `StockEngine.applyMovement` antes de retornar sucesso.
 */
export function prepareInventoryApplicationOnState(
  targetState: DatabaseState,
  sessionInput: InventoryCount,
  actor: User,
  options?: { nowIso?: string }
): PreparedInventoryApplicationResult {
  const nowIso = options?.nowIso || new Date().toISOString();

  // 1. Validação rigorosa de usuário e permissão idêntica ao Gestão Fácil Scan
  if (!actor || actor.status === 'inativo' || !canUserAccessInventoryScan(actor)) {
    return {
      ok: false,
      code: 'PERMISSION_DENIED',
      message:
        'Acesso negado: o usuário não possui permissão ativa para o Gestão Fácil Scan / Inventário Scan.',
    };
  }

  // 2. Validação estrutural da sessão
  if (!sessionInput || !sessionInput.id || sessionInput.origin !== 'inventario_scan') {
    return {
      ok: false,
      code: 'INVALID_SESSION',
      message: 'Sessão de Inventário Scan inválida.',
    };
  }

  // 3. Validação de empresa e depósito (separação absoluta Matriz x Filial)
  const company = (targetState.companies || []).find((c) => c.id === sessionInput.companyId);
  if (!company) {
    return {
      ok: false,
      code: 'INVALID_COMPANY_OR_LOCATION',
      message: 'Empresa da sessão de inventário não encontrada no cadastro oficial.',
    };
  }

  const location: StockLocation | undefined = (targetState.stockLocations || []).find(
    (l) => l.id === sessionInput.locationId
  );
  if (!location || location.companyId !== sessionInput.companyId || location.status === 'inativo') {
    return {
      ok: false,
      code: 'INVALID_COMPANY_OR_LOCATION',
      message:
        'Depósito/local de estoque inválido, inativo ou não pertencente à empresa da sessão.',
    };
  }

  // 4. Proteção contra reaplicação (idempotência estrita no estado autoritativo)
  const existingOnState = (targetState.inventoryCounts || []).find(
    (inv) => inv.id === sessionInput.id
  );
  if (existingOnState) {
    const existingStatus = getEffectiveScanStatus(existingOnState);
    if (
      existingStatus === 'aplicado' ||
      existingOnState.status === 'concluido' ||
      Boolean(existingOnState.appliedAt)
    ) {
      return {
        ok: false,
        code: 'ALREADY_APPLIED',
        message: 'Este inventário já foi aplicado anteriormente e está bloqueado contra reaplicação.',
      };
    }
    if (existingStatus === 'cancelado') {
      return {
        ok: false,
        code: 'SESSION_CANCELLED',
        message: 'Este inventário foi cancelado e não pode mais ser aplicado.',
      };
    }
  }

  const inputStatus = getEffectiveScanStatus(sessionInput);
  if (inputStatus === 'aplicado' || sessionInput.status === 'concluido' || sessionInput.appliedAt) {
    return {
      ok: false,
      code: 'ALREADY_APPLIED',
      message: 'Este inventário já consta como aplicado e não pode ser reaplicado.',
    };
  }
  if (inputStatus === 'cancelado') {
    return {
      ok: false,
      code: 'SESSION_CANCELLED',
      message: 'Este inventário está cancelado e não pode ser aplicado.',
    };
  }

  // 5. Validação de integridade de itens, produtos e quantidades
  const items = Array.isArray(sessionInput.items) ? sessionInput.items : [];
  if (items.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_SESSION',
      message: 'O inventário não possui produtos contados para aplicar.',
    };
  }

  const seenProductIds = new Set<string>();
  const products = targetState.products || [];

  for (const item of items) {
    if (!item.productId) {
      return {
        ok: false,
        code: 'INVALID_PRODUCT_OR_QUANTITY',
        message: 'Existe um item sem produto válido na sessão de inventário.',
      };
    }
    if (seenProductIds.has(item.productId)) {
      return {
        ok: false,
        code: 'DUPLICATE_ITEM_IN_SESSION',
        message: `Produto duplicado detectado na sessão (${item.description || item.productId}).`,
      };
    }
    seenProductIds.add(item.productId);

    const prod = products.find((p) => p.id === item.productId);
    if (!prod) {
      return {
        ok: false,
        code: 'INVALID_PRODUCT_OR_QUANTITY',
        message: `Produto "${item.description || item.productId}" não foi encontrado no catálogo oficial do ERP.`,
      };
    }

    const mode: InventoryScanAdjustmentMode = item.adjustmentMode || 'substituir';
    if (!['substituir', 'adicionar', 'diminuir'].includes(mode)) {
      return {
        ok: false,
        code: 'INVALID_PRODUCT_OR_QUANTITY',
        message: `Modalidade de ajuste inválida para o produto "${prod.description}".`,
      };
    }

    const qty = Number(item.countedQuantity);
    if (!Number.isFinite(qty) || qty < 0) {
      return {
        ok: false,
        code: 'INVALID_PRODUCT_OR_QUANTITY',
        message: `Quantidade inválida (${item.countedQuantity}) para o produto "${prod.description}".`,
      };
    }
    if ((mode === 'adicionar' || mode === 'diminuir') && qty <= 0) {
      return {
        ok: false,
        code: 'INVALID_PRODUCT_OR_QUANTITY',
        message: `Para "${getAdjustmentModeLabel(mode)}", a quantidade de "${prod.description}" deve ser maior que zero.`,
      };
    }
  }

  // 6. Detecção de movimentações concorrentes no estado autoritativo (servidor)
  const conflicts = detectConcurrentMovements(
    sessionInput,
    targetState.stockBalances || [],
    targetState.stockMovements || [],
    products
  );
  const unresolvedConflicts = conflicts.filter((c) => !c.isResolved);
  if (unresolvedConflicts.length > 0) {
    return {
      ok: false,
      code: 'CONCURRENT_CONFLICT',
      message:
        unresolvedConflicts.length === 1
          ? `O estoque de "${unresolvedConflicts[0].description}" foi movimentado após a abertura/leitura do inventário. Revise e escolha como conciliar antes de aplicar.`
          : `${unresolvedConflicts.length} produtos sofreram movimentação de estoque após a abertura/leitura do inventário. Revise e concilie todos antes de aplicar.`,
      conflicts,
    };
  }

  const conflictMap = new Map(conflicts.map((c) => [c.productId, c]));

  // 7. Simulação atômica integral via motor oficial StockEngine.applyMovement em cópia isolada
  let workingBalances: ProductStockBalance[] = (targetState.stockBalances || []).map((b) => ({
    ...b,
  }));
  const createdMovements: StockMovement[] = [];
  const appliedItems: InventoryCountItem[] = [];

  try {
    for (const item of items) {
      const prod = products.find((p) => p.id === item.productId)!;
      const mode: InventoryScanAdjustmentMode = item.adjustmentMode || 'substituir';
      const conflict = conflictMap.get(item.productId) || null;
      const liveStockBefore = roundInventoryQty(
        StockEngine.getBalance(workingBalances, item.productId, sessionInput.locationId, products)
          .quantity
      );
      const outcome = computeEffectiveOutcomeForItem(item, liveStockBefore, Boolean(conflict));

      if (outcome.expectedStockAfter < -EPSILON) {
        return {
          ok: false,
          code: 'NEGATIVE_STOCK_BLOCKED',
          message: `A aplicação deixaria o estoque negativo para "${prod.description}" (saldo atual: ${liveStockBefore}, resultante: ${outcome.expectedStockAfter}). Ajuste a contagem antes de confirmar.`,
          conflicts,
        };
      }

      let movementId: string | undefined;
      if (Math.abs(outcome.delta) > EPSILON) {
        const resolutionNote = conflict
          ? ` | Conciliação pós-movimentação: ${
              conflict.selectedResolution === 'forcar_contagem'
                ? 'Contagem física mantida como saldo exato'
                : conflict.selectedResolution === 'aplicar_delta_sobre_atual'
                ? 'Delta aplicado sobre saldo atualizado'
                : 'Movimentações posteriores preservadas'
            }`
          : '';

        const moveRes = StockEngine.applyMovement(
          workingBalances,
          {
            companyId: sessionInput.companyId,
            productId: prod.id,
            productCode: prod.code,
            productDescription: prod.description,
            locationId: sessionInput.locationId,
            locationName: location.name,
            type: 'ajuste_inventario',
            quantity: outcome.delta,
            unitCost: prod.costPrice || 0,
            totalCost: roundInventoryQty(Math.abs(outcome.delta) * (prod.costPrice || 0)),
            date: nowIso,
            originDocId: sessionInput.id,
            originDocType: 'inventario',
            userId: actor.id,
            userName: actor.name,
            notes: `Inventário Scan ${sessionInput.code || sessionInput.id} • ${getAdjustmentModeLabel(
              mode
            )} (Anterior: ${liveStockBefore} | Contado: ${item.countedQuantity} | Resultante: ${
              outcome.expectedStockAfter
            })${resolutionNote}`,
          },
          { allowNegativeStock: false, products }
        );

        workingBalances = moveRes.updatedBalances;
        createdMovements.push(moveRes.createdMovement);
        movementId = moveRes.createdMovement.id;
      }

      const liveStockAfter = roundInventoryQty(
        StockEngine.getBalance(workingBalances, item.productId, sessionInput.locationId, products)
          .quantity
      );

      appliedItems.push({
        ...item,
        productCode: prod.code,
        description: prod.description,
        unit: prod.unit || item.unit || 'UN',
        systemQuantity: liveStockBefore,
        difference: outcome.delta,
        expectedStockAfter: liveStockAfter,
        appliedPreviousStock: liveStockBefore,
        appliedResultingStock: liveStockAfter,
        appliedDelta: outcome.delta,
        appliedMovementId: movementId,
      });
    }
  } catch (err: any) {
    return {
      ok: false,
      code: 'NEGATIVE_STOCK_BLOCKED',
      message: err?.message || 'Erro ao validar a movimentação de estoque de um dos itens.',
      conflicts,
    };
  }

  // 8. Monta sessão aplicada e registros finais
  const applicationLockId = `LOCK-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const appliedSession: InventoryCount = {
    ...sessionInput,
    origin: 'inventario_scan',
    locationName: location.name,
    status: 'concluido',
    scanStatus: 'aplicado',
    items: appliedItems,
    updatedAt: nowIso,
    appliedAt: nowIso,
    appliedByUserId: actor.id,
    appliedByUserName: actor.name,
    applicationLockId,
  };

  const existingList = Array.isArray(targetState.inventoryCounts)
    ? [...targetState.inventoryCounts]
    : [];
  const existingIdx = existingList.findIndex((inv) => inv.id === appliedSession.id);
  if (existingIdx >= 0) {
    existingList[existingIdx] = appliedSession;
  } else {
    existingList.unshift(appliedSession);
  }

  const updatedMovements = [
    ...createdMovements,
    ...(targetState.stockMovements || []),
  ].slice(0, MAX_MOVEMENTS_IN_STATE);

  const auditLog: AuditLog = {
    id: `AUD-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    companyId: sessionInput.companyId,
    userId: actor.id,
    userName: actor.name,
    action: 'APLICACAO_INVENTARIO_SCAN',
    module: 'inventario_scan',
    recordId: appliedSession.id,
    details: `Inventário Scan ${appliedSession.code || appliedSession.id} aplicado em "${
      location.name
    }": ${appliedItems.length} produto(s) conferido(s), ${
      createdMovements.length
    } movimentação(ões) de ajuste gerada(s) no Kardex oficial.`,
    timestamp: nowIso,
  };

  return {
    ok: true,
    appliedSession,
    updatedInventoryCounts: existingList,
    updatedBalances: workingBalances,
    createdMovements,
    updatedMovements,
    auditLog,
  };
}

/**
 * Gera código sequencial legível por empresa (ex.: INV-SCAN-0001).
 */
export function generateNextInventoryScanCode(
  inventoryCounts: InventoryCount[],
  companyId: string
): string {
  const companySessions = (inventoryCounts || []).filter(
    (inv) => inv.companyId === companyId && inv.origin === 'inventario_scan'
  );
  let maxSeq = 0;
  for (const s of companySessions) {
    const match = String(s.code || '').match(/(\d+)$/);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }
  const nextNum = Math.max(maxSeq, companySessions.length) + 1;
  return `INV-SCAN-${String(nextNum).padStart(4, '0')}`;
}

/**
 * Helper interno para persistir apenas o rascunho da sessão no estado local do Database
 * (NUNCA altera stockBalances nem stockMovements!).
 */
function saveSessionRecordLocally(session: InventoryCount): InventoryCount {
  const state = Database.getState();
  const list = Array.isArray(state.inventoryCounts) ? [...state.inventoryCounts] : [];
  const idx = list.findIndex((inv) => inv.id === session.id);
  if (idx >= 0) {
    list[idx] = session;
  } else {
    list.unshift(session);
  }
  state.inventoryCounts = list;
  Database.persist();
  return session;
}

export class InventoryScanService {
  /**
   * Lista todas as sessões do Inventário Scan pertencentes exclusivamente à empresa ativa.
   */
  public static listSessions(companyId?: string): InventoryCount[] {
    const state = Database.getState();
    const targetCompanyId = companyId || Database.getCurrentCompany().id;
    return (state.inventoryCounts || [])
      .filter((inv) => inv.origin === 'inventario_scan' && inv.companyId === targetCompanyId)
      .sort((a, b) => {
        const dateA = a.updatedAt || a.openedAt || a.date || '';
        const dateB = b.updatedAt || b.openedAt || b.date || '';
        return dateB.localeCompare(dateA);
      });
  }

  public static getSessionById(sessionId: string): InventoryCount | null {
    const state = Database.getState();
    const found = (state.inventoryCounts || []).find(
      (inv) => inv.id === sessionId && inv.origin === 'inventario_scan'
    );
    return found || null;
  }

  /**
   * Cria nova sessão de Inventário Scan com salvamento automático (sem tocar no estoque oficial).
   */
  public static createSession(params: {
    companyId: string;
    locationId: string;
    title?: string;
    notes?: string;
    user?: User;
  }): InventoryScanOperationResult<InventoryCount> {
    const actor = params.user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message: 'Você não possui permissão para abrir um Inventário Scan.',
      };
    }

    const state = Database.getState();
    const company = state.companies.find((c) => c.id === params.companyId);
    const location = state.stockLocations.find(
      (l) => l.id === params.locationId && l.companyId === params.companyId && l.status !== 'inativo'
    );
    if (!company || !location) {
      return {
        ok: false,
        code: 'INVALID_COMPANY_OR_LOCATION',
        message: 'Selecione um depósito ativo pertencente à empresa atual.',
      };
    }

    const nowIso = new Date().toISOString();
    const code = generateNextInventoryScanCode(state.inventoryCounts || [], params.companyId);
    const id = `INV-SCAN-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

    const session: InventoryCount = {
      id,
      code,
      title: params.title?.trim() || undefined,
      origin: 'inventario_scan',
      companyId: params.companyId,
      date: nowIso,
      openedAt: nowIso,
      updatedAt: nowIso,
      locationId: location.id,
      locationName: location.name,
      userId: actor.id,
      userName: actor.name,
      status: 'rascunho',
      scanStatus: 'em_andamento',
      items: [],
      notes: params.notes?.trim() || undefined,
    };

    saveSessionRecordLocally(session);

    return {
      ok: true,
      message: `Sessão ${code} aberta com sucesso.`,
      data: session,
    };
  }

  /**
   * Registra um produto novo na sessão (ou atualiza mantendo a regra de sem duplicidade).
   * NUNCA altera o estoque oficial do ERP.
   */
  public static registerNewScannedItem(params: {
    sessionId: string;
    productId: string;
    matchedBarcode?: string;
    countedQuantity: number;
    adjustmentMode: InventoryScanAdjustmentMode;
    reason?: string;
    user?: User;
  }): InventoryScanOperationResult<InventoryCount> {
    const actor = params.user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return { ok: false, code: 'PERMISSION_DENIED', message: 'Permissão negada.' };
    }

    const session = this.getSessionById(params.sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão de inventário não encontrada.' };
    }

    const effectiveStatus = getEffectiveScanStatus(session);
    if (effectiveStatus === 'aplicado' || effectiveStatus === 'cancelado') {
      return {
        ok: false,
        code: effectiveStatus === 'aplicado' ? 'ALREADY_APPLIED' : 'SESSION_CANCELLED',
        message: 'Esta sessão está encerrada e não pode mais ser alterada.',
      };
    }

    if (session.items.some((i) => i.productId === params.productId)) {
      return {
        ok: false,
        code: 'DUPLICATE_ITEM_IN_SESSION',
        message: 'Este produto já foi bipado nesta sessão. Utilize o fluxo de resolução de duplicidade.',
      };
    }

    const state = Database.getState();
    const product = state.products.find((p) => p.id === params.productId);
    if (!product) {
      return {
        ok: false,
        code: 'INVALID_PRODUCT_OR_QUANTITY',
        message: 'Produto não encontrado no cadastro oficial do ERP.',
      };
    }

    const qty = roundInventoryQty(params.countedQuantity);
    if (!Number.isFinite(qty) || qty < 0) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Informe uma quantidade válida (maior ou igual a zero).',
      };
    }
    if ((params.adjustmentMode === 'adicionar' || params.adjustmentMode === 'diminuir') && qty <= 0) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: `Para "${getAdjustmentModeLabel(params.adjustmentMode)}", informe uma quantidade maior que zero.`,
      };
    }

    const currentStock = roundInventoryQty(
      StockEngine.getBalance(state.stockBalances, product.id, session.locationId, state.products)
        .quantity
    );
    const { balance: liveBalanceRecord } = resolveTrackedBalanceRecord(
      state.stockBalances,
      product.id,
      session.locationId,
      state.products
    );
    const calc = computeExpectedStock(currentStock, qty, params.adjustmentMode);
    if (calc.expectedStockAfter < -EPSILON) {
      return {
        ok: false,
        code: 'NEGATIVE_STOCK_BLOCKED',
        message: `Esta operação deixaria o estoque negativo (${currentStock} -> ${calc.expectedStockAfter}).`,
      };
    }

    const nowIso = new Date().toISOString();
    const newItem: InventoryCountItem = {
      productId: product.id,
      productCode: product.code,
      barcode: params.matchedBarcode || product.barcode || product.masterPackDun14 || '',
      description: product.description,
      unit: product.unit || 'UN',
      systemQuantity: currentStock,
      countedQuantity: qty,
      difference: calc.delta,
      reason: params.reason?.trim() || undefined,
      adjustmentMode: params.adjustmentMode,
      baselineStock: currentStock,
      baselineCapturedAt: nowIso,
      baselineBalanceUpdatedAt: liveBalanceRecord?.updatedAt,
      expectedStockAfter: calc.expectedStockAfter,
      scanCount: 1,
      firstScannedAt: nowIso,
      lastScannedAt: nowIso,
      isMasterPack: Boolean(product.isMasterPack),
      masterPackUnits: product.masterPackUnits,
      masterPackAssociatedProductId: product.masterPackAssociatedProductId,
    };

    const updatedSession: InventoryCount = {
      ...session,
      scanStatus: 'em_andamento',
      updatedAt: nowIso,
      items: [newItem, ...session.items],
    };

    saveSessionRecordLocally(updatedSession);
    return {
      ok: true,
      message: `Contagem registrada para "${product.description}".`,
      data: updatedSession,
    };
  }

  /**
   * Atualiza produto já existente na sessão a partir da escolha explícita do modal de duplicidade
   * (SOMAR QUANTIDADE / SUBSTITUIR QUANTIDADE / DIMINUIR QUANTIDADE).
   * Atualiza o item existente in-place, sem duplicar linhas e sem tocar no estoque oficial.
   */
  public static resolveDuplicateScannedItem(params: {
    sessionId: string;
    productId: string;
    newQuantity: number;
    action: InventoryScanDuplicateAction;
    adjustmentMode?: InventoryScanAdjustmentMode;
    user?: User;
  }): InventoryScanOperationResult<InventoryCount> {
    const actor = params.user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return { ok: false, code: 'PERMISSION_DENIED', message: 'Permissão negada.' };
    }

    const session = this.getSessionById(params.sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão de inventário não encontrada.' };
    }

    const effectiveStatus = getEffectiveScanStatus(session);
    if (effectiveStatus === 'aplicado' || effectiveStatus === 'cancelado') {
      return {
        ok: false,
        code: effectiveStatus === 'aplicado' ? 'ALREADY_APPLIED' : 'SESSION_CANCELLED',
        message: 'Esta sessão está encerrada e não pode ser modificada.',
      };
    }

    const itemIdx = session.items.findIndex((i) => i.productId === params.productId);
    if (itemIdx < 0) {
      return { ok: false, code: 'NOT_FOUND', message: 'Item não encontrado na sessão.' };
    }

    const existing = session.items[itemIdx];
    const preview = resolveDuplicateQuantity(existing.countedQuantity, params.newQuantity, params.action);
    if (!preview.valid) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: preview.error || 'Quantidade resultante inválida.',
      };
    }

    const nextMode: InventoryScanAdjustmentMode =
      params.adjustmentMode || existing.adjustmentMode || 'substituir';
    if ((nextMode === 'adicionar' || nextMode === 'diminuir') && preview.resultingQuantity <= 0) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: `Para "${getAdjustmentModeLabel(nextMode)}", a quantidade resultante deve ser maior que zero.`,
      };
    }

    const state = Database.getState();
    const currentStock = roundInventoryQty(
      StockEngine.getBalance(state.stockBalances, existing.productId, session.locationId, state.products)
        .quantity
    );
    const calc = computeExpectedStock(currentStock, preview.resultingQuantity, nextMode);
    if (calc.expectedStockAfter < -EPSILON) {
      return {
        ok: false,
        code: 'NEGATIVE_STOCK_BLOCKED',
        message: `A quantidade resultante deixaria o estoque negativo (${currentStock} -> ${calc.expectedStockAfter}).`,
      };
    }

    const nowIso = new Date().toISOString();
    const updatedItem: InventoryCountItem = {
      ...existing,
      countedQuantity: preview.resultingQuantity,
      adjustmentMode: nextMode,
      difference: calc.delta,
      expectedStockAfter: calc.expectedStockAfter,
      scanCount: (existing.scanCount || 1) + 1,
      lastScannedAt: nowIso,
    };

    const nextItems = [...session.items];
    nextItems[itemIdx] = updatedItem;

    const updatedSession: InventoryCount = {
      ...session,
      scanStatus: 'em_andamento',
      updatedAt: nowIso,
      items: nextItems,
    };

    saveSessionRecordLocally(updatedSession);
    return {
      ok: true,
      message: `Quantidade de "${existing.description}" atualizada para ${preview.resultingQuantity}.`,
      data: updatedSession,
    };
  }

  /**
   * Edita quantidade e/ou modalidade de ajuste de um item já presente na lista contada.
   */
  public static updateItem(params: {
    sessionId: string;
    productId: string;
    countedQuantity: number;
    adjustmentMode: InventoryScanAdjustmentMode;
    reason?: string;
    user?: User;
  }): InventoryScanOperationResult<InventoryCount> {
    const actor = params.user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return { ok: false, code: 'PERMISSION_DENIED', message: 'Permissão negada.' };
    }

    const session = this.getSessionById(params.sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão não encontrada.' };
    }
    const effectiveStatus = getEffectiveScanStatus(session);
    if (effectiveStatus === 'aplicado' || effectiveStatus === 'cancelado') {
      return {
        ok: false,
        code: effectiveStatus === 'aplicado' ? 'ALREADY_APPLIED' : 'SESSION_CANCELLED',
        message: 'Esta sessão está encerrada e não pode ser editada.',
      };
    }

    const itemIdx = session.items.findIndex((i) => i.productId === params.productId);
    if (itemIdx < 0) {
      return { ok: false, code: 'NOT_FOUND', message: 'Item não encontrado na sessão.' };
    }

    const qty = roundInventoryQty(params.countedQuantity);
    if (!Number.isFinite(qty) || qty < 0) {
      return { ok: false, code: 'VALIDATION_ERROR', message: 'Quantidade inválida.' };
    }
    if ((params.adjustmentMode === 'adicionar' || params.adjustmentMode === 'diminuir') && qty <= 0) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: `Para "${getAdjustmentModeLabel(params.adjustmentMode)}", informe uma quantidade maior que zero.`,
      };
    }

    const state = Database.getState();
    const existing = session.items[itemIdx];
    const currentStock = roundInventoryQty(
      StockEngine.getBalance(state.stockBalances, existing.productId, session.locationId, state.products)
        .quantity
    );
    const calc = computeExpectedStock(currentStock, qty, params.adjustmentMode);
    if (calc.expectedStockAfter < -EPSILON) {
      return {
        ok: false,
        code: 'NEGATIVE_STOCK_BLOCKED',
        message: `O ajuste deixaria o estoque negativo (${currentStock} -> ${calc.expectedStockAfter}).`,
      };
    }

    const nowIso = new Date().toISOString();
    const nextItems = [...session.items];
    nextItems[itemIdx] = {
      ...existing,
      countedQuantity: qty,
      adjustmentMode: params.adjustmentMode,
      difference: calc.delta,
      expectedStockAfter: calc.expectedStockAfter,
      reason: params.reason !== undefined ? params.reason.trim() || undefined : existing.reason,
      lastScannedAt: nowIso,
    };

    const updatedSession: InventoryCount = {
      ...session,
      updatedAt: nowIso,
      items: nextItems,
    };

    saveSessionRecordLocally(updatedSession);
    return { ok: true, message: 'Item atualizado com sucesso.', data: updatedSession };
  }

  /**
   * Remove um produto da lista de contagem da sessão.
   */
  public static removeItem(
    sessionId: string,
    productId: string,
    user?: User
  ): InventoryScanOperationResult<InventoryCount> {
    const actor = user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return { ok: false, code: 'PERMISSION_DENIED', message: 'Permissão negada.' };
    }

    const session = this.getSessionById(sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão não encontrada.' };
    }
    const effectiveStatus = getEffectiveScanStatus(session);
    if (effectiveStatus === 'aplicado' || effectiveStatus === 'cancelado') {
      return {
        ok: false,
        code: effectiveStatus === 'aplicado' ? 'ALREADY_APPLIED' : 'SESSION_CANCELLED',
        message: 'Esta sessão está encerrada e não pode ser modificada.',
      };
    }

    const nowIso = new Date().toISOString();
    const updatedSession: InventoryCount = {
      ...session,
      updatedAt: nowIso,
      items: session.items.filter((i) => i.productId !== productId),
    };

    saveSessionRecordLocally(updatedSession);
    return { ok: true, message: 'Item removido da contagem.', data: updatedSession };
  }

  /**
   * Atualiza o status da sessão entre `em_andamento` e `aguardando_confirmacao` (sem tocar no estoque).
   */
  public static setSessionStatus(
    sessionId: string,
    nextStatus: 'em_andamento' | 'aguardando_confirmacao',
    user?: User
  ): InventoryScanOperationResult<InventoryCount> {
    const actor = user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return { ok: false, code: 'PERMISSION_DENIED', message: 'Permissão negada.' };
    }

    const session = this.getSessionById(sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão não encontrada.' };
    }
    const effectiveStatus = getEffectiveScanStatus(session);
    if (effectiveStatus === 'aplicado' || effectiveStatus === 'cancelado') {
      return {
        ok: false,
        code: effectiveStatus === 'aplicado' ? 'ALREADY_APPLIED' : 'SESSION_CANCELLED',
        message: 'Esta sessão já está encerrada.',
      };
    }

    const updatedSession: InventoryCount = {
      ...session,
      scanStatus: nextStatus,
      updatedAt: new Date().toISOString(),
    };
    saveSessionRecordLocally(updatedSession);
    return { ok: true, message: 'Status da sessão atualizado.', data: updatedSession };
  }

  /**
   * Registra a escolha explícita do usuário para conciliar um ou todos os itens com movimentação concorrente.
   */
  public static resolveConcurrentConflicts(params: {
    sessionId: string;
    resolutions: Record<string, InventoryScanConflictResolution>;
    liveBalancesOverride?: ProductStockBalance[];
    liveMovementsOverride?: StockMovement[];
    user?: User;
  }): InventoryScanOperationResult<InventoryCount> {
    const actor = params.user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return { ok: false, code: 'PERMISSION_DENIED', message: 'Permissão negada.' };
    }

    const session = this.getSessionById(params.sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão não encontrada.' };
    }
    const effectiveStatus = getEffectiveScanStatus(session);
    if (effectiveStatus === 'aplicado' || effectiveStatus === 'cancelado') {
      return {
        ok: false,
        code: effectiveStatus === 'aplicado' ? 'ALREADY_APPLIED' : 'SESSION_CANCELLED',
        message: 'Esta sessão já está encerrada.',
      };
    }

    const state = Database.getState();
    const balances = params.liveBalancesOverride || state.stockBalances || [];
    const movements = params.liveMovementsOverride || state.stockMovements || [];
    const conflicts = detectConcurrentMovements(session, balances, movements, state.products);
    const conflictMap = new Map(conflicts.map((c) => [c.productId, c]));
    const nowIso = new Date().toISOString();

    const nextItems = session.items.map((item) => {
      const chosen = params.resolutions[item.productId];
      const conflict = conflictMap.get(item.productId);
      if (!chosen || !conflict) return item;

      const latestMovementDate = conflict.movementsAfterBaseline.reduce(
        (max, m) => (String(m.date || '') > max ? String(m.date || '') : max),
        ''
      );

      return {
        ...item,
        conflictResolution: chosen,
        conflictResolvedAt: nowIso,
        conflictResolvedForLiveStock: conflict.liveStock,
        conflictResolvedForBalanceUpdatedAt: conflict.liveBalanceUpdatedAt || '',
        conflictResolvedMovementCount: conflict.movementsAfterBaseline.length,
        conflictResolvedLatestMovementDate: latestMovementDate,
      };
    });

    const updatedSession: InventoryCount = {
      ...session,
      updatedAt: nowIso,
      items: nextItems,
    };

    saveSessionRecordLocally(updatedSession);
    return {
      ok: true,
      message: 'Conciliação registrada para os itens selecionados.',
      data: updatedSession,
    };
  }

  /**
   * Cancela uma sessão ainda não aplicada (mantém histórico somente leitura; nunca toca no estoque).
   */
  public static cancelSession(
    sessionId: string,
    reason?: string,
    user?: User
  ): InventoryScanOperationResult<InventoryCount> {
    const actor = user || Database.getCurrentUser();
    if (!canUserAccessInventoryScan(actor)) {
      return { ok: false, code: 'PERMISSION_DENIED', message: 'Permissão negada.' };
    }

    const session = this.getSessionById(sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão não encontrada.' };
    }
    const effectiveStatus = getEffectiveScanStatus(session);
    if (effectiveStatus === 'aplicado') {
      return {
        ok: false,
        code: 'ALREADY_APPLIED',
        message: 'Inventários já aplicados não podem ser cancelados.',
      };
    }
    if (effectiveStatus === 'cancelado') {
      return { ok: true, message: 'Inventário já estava cancelado.', data: session };
    }

    const nowIso = new Date().toISOString();
    const cancelledSession: InventoryCount = {
      ...session,
      status: 'rascunho',
      scanStatus: 'cancelado',
      updatedAt: nowIso,
      cancelledAt: nowIso,
      cancelledByUserId: actor.id,
      cancelledByUserName: actor.name,
      cancelReason: reason?.trim() || undefined,
    };

    saveSessionRecordLocally(cancelledSession);
    Database.addAuditLog(
      'CANCELAMENTO_INVENTARIO_SCAN',
      'inventario_scan',
      cancelledSession.id,
      `Inventário Scan ${cancelledSession.code || cancelledSession.id} cancelado sem alterar o estoque.${
        reason?.trim() ? ` Motivo: ${reason.trim()}` : ''
      }`
    );

    return {
      ok: true,
      message: `Inventário ${cancelledSession.code || cancelledSession.id} cancelado.`,
      data: cancelledSession,
    };
  }

  /**
   * Efetivação atômica local (exclusiva para testes unitários/isolados ou modo estritamente offline sem nuvem).
   * Na operação real com nuvem ativa, `applySessionAtomically` delega SEMPRE primeiro para a
   * transação dedicada no servidor (`FirebaseSyncService.commitInventoryScanApplication`).
   */
  public static applySessionLocallyAtomic(
    sessionId: string,
    user?: User,
    options?: { nowIso?: string }
  ): InventoryScanOperationResult<InventoryCount> {
    const actor = user || Database.getCurrentUser();
    const session = this.getSessionById(sessionId);
    if (!session) {
      return { ok: false, code: 'NOT_FOUND', message: 'Sessão de inventário não encontrada.' };
    }

    const state = Database.getState();
    const prepared = prepareInventoryApplicationOnState(state, session, actor, options);
    if (!prepared.ok) {
      return {
        ok: false,
        code: prepared.code,
        message: prepared.message,
        conflicts: prepared.conflicts,
      };
    }

    // Commit atômico em bloco único sobre o estado local (tudo ou nada)
    state.stockBalances = prepared.updatedBalances;
    state.stockMovements = prepared.updatedMovements;
    state.inventoryCounts = prepared.updatedInventoryCounts;
    state.auditLogs = [prepared.auditLog, ...(state.auditLogs || [])].slice(0, 100);
    Database.persist();

    return {
      ok: true,
      message: `Inventário ${prepared.appliedSession.code || prepared.appliedSession.id} aplicado com sucesso.`,
      data: prepared.appliedSession,
    };
  }
}
