/**
 * Serviço de Domínio e Repositório do Módulo Gestão Fácil Scan
 *
 * Responsável pela busca segura de produtos, validação de códigos de barras
 * (EAN-13, EAN-8, UPC-A, UPC-E e Code 128), prevenção de duplicidades e
 * gravação exclusiva no campo `barcode` do cadastro de produtos.
 *
 * Arquitetura desacoplada via interface `ProductBarcodeRepository`, pronta
 * para futura integração com o Gestão Fácil Local (banco operacional local
 * com sincronização híbrida na nuvem) sem alterações na interface do Scan.
 */

import { Product } from '../types';
import { Database } from './db';
import { FirebaseSyncService, SyncErrorCode } from './firebaseSync';
import { StockEngine } from './stockEngine';
import {
  findDun14Conflict,
  getMasterPackPackagingLabel,
  normalizeDun14Input,
  validateDun14,
} from './masterPackDunService';

export type SupportedBarcodeFormat =
  | 'EAN-13'
  | 'EAN-8'
  | 'UPC-A'
  | 'UPC-E'
  | 'CODE-128'
  | 'CODE-39'
  | 'ITF'
  | 'INVALIDO';

export type BarcodeCaptureSource = 'camera' | 'leitor_externo' | 'manual';

export interface BarcodeValidationResult {
  valid: boolean;
  normalized: string;
  format: SupportedBarcodeFormat;
  checkDigitValid?: boolean;
  expectedCheckDigit?: number;
  canAcceptAsCustomCode128?: boolean;
  error?: string;
  warning?: string;
}

export interface ScanProductSummary {
  id: string;
  code: string;
  referenceCode?: string;
  description: string;
  unit: string;
  family: string;
  group: string;
  barcode: string;
  masterPackDun14?: string;
  masterPackUnits?: number;
  masterPackPackagingType?: Product['masterPackPackagingType'];
  masterPackAssociatedProductCode?: string;
  masterPackAssociatedProductDescription?: string;
  status: 'ativo' | 'inativo';
  productType: Product['productType'];
  isMasterPack: boolean;
  companySalePrice: number;
  companyAvailableStock: number;
  updatedAt?: string;
}

export type BarcodeConflictStatus =
  | 'invalid'
  | 'already_assigned_same_product'
  | 'conflict_other_product'
  | 'will_replace_existing'
  | 'ready_to_save';

export interface BarcodeAssignmentCheck {
  status: BarcodeConflictStatus;
  validation: BarcodeValidationResult;
  targetProduct: ScanProductSummary | null;
  existingProductBarcode: string;
  conflictProduct: ScanProductSummary | null;
  message: string;
}

export interface SaveProductBarcodeParams {
  productId: string;
  barcode: string;
  companyId: string;
  source: BarcodeCaptureSource;
  confirmOverwrite?: boolean;
  allowCustomCode128?: boolean;
  detectedFormatHint?: string;
  targetField?: 'barcode' | 'masterPackDun14';
}

export interface SaveProductBarcodeResult {
  ok: boolean;
  syncState: 'confirmed' | 'pending_offline' | 'failed' | 'blocked';
  errorCode?: SyncErrorCode | 'VALIDATION_ERROR' | 'DUPLICATE_BARCODE' | 'OVERWRITE_CONFIRM_REQUIRED' | 'PERMISSION_DENIED' | 'NOT_FOUND' | 'ALREADY_ASSIGNED';
  message: string;
  product?: ScanProductSummary;
  previousBarcode?: string;
  savedBarcode?: string;
  savedField?: 'barcode' | 'masterPackDun14';
  conflictProduct?: ScanProductSummary | null;
}

export interface BarcodeCatalogStats {
  totalActive: number;
  withBarcode: number;
  withoutBarcode: number;
  coveragePercent: number;
}

export interface ProductBarcodeRepository {
  searchProducts(
    query: string,
    companyId: string,
    options?: {
      filterMode?: 'all' | 'without_barcode' | 'with_barcode';
      includeInactive?: boolean;
      limit?: number;
    }
  ): ScanProductSummary[];
  getProductById(productId: string, companyId: string): ScanProductSummary | null;
  getCatalogStats(companyId: string): BarcodeCatalogStats;
  checkAssignment(
    productId: string,
    rawBarcode: string,
    companyId: string,
    options?: {
      allowCustomCode128?: boolean;
      detectedFormatHint?: string;
      targetField?: 'barcode' | 'masterPackDun14';
    }
  ): BarcodeAssignmentCheck;
  saveBarcode(params: SaveProductBarcodeParams): Promise<SaveProductBarcodeResult>;
  canCurrentUserEditBarcodes(): boolean;
  subscribe(listener: () => void): () => void;
}

const INVALID_BARCODE_PLACEHOLDERS = new Set([
  '-',
  '--',
  'n/a',
  'na',
  'null',
  'undefined',
  'sem codigo',
  'sem código',
  'sem codigo de barras',
  'sem código de barras',
  'sem gtin',
  's/n',
  'sn',
]);

/**
 * Normaliza entrada de código de barras PRESERVANDO estritamente zeros à esquerda.
 * Nunca converte para Number. Remove caracteres invisíveis/de controle (CR/LF/TAB/BOM),
 * espaços nas pontas e espaços internos acidentais em códigos puramente numéricos.
 */
export function normalizeBarcodeInput(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = String(raw)
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
    .trim();

  // Se contiver apenas dígitos e espaços (ex.: "789 1000 100103"), compacta sem alterar zeros à esquerda
  if (/^[\d\s]+$/.test(trimmed)) {
    return trimmed.replace(/\s+/g, '');
  }

  return trimmed;
}

export function normalizeSearchText(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function computeGtinCheckDigit(digitsWithoutCheck: string): number {
  // Padrão GS1 (GTIN-8, GTIN-12/UPC-A, GTIN-13/EAN-13):
  // Da direita para a esquerda (posição mais próxima do dígito verificador), pesos alternam 3, 1, 3, 1...
  let sum = 0;
  const len = digitsWithoutCheck.length;
  for (let i = 0; i < len; i++) {
    const digit = Number(digitsWithoutCheck[len - 1 - i]);
    const weight = i % 2 === 0 ? 3 : 1;
    sum += digit * weight;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Expande um UPC-E de 8 dígitos (sistema 0 ou 1 + 6 dígitos + verificador)
 * para UPC-A (12 dígitos) conforme especificação oficial GS1.
 */
export function expandUpcEToUpcA(upcE: string): string | null {
  if (!/^[01]\d{7}$/.test(upcE)) return null;
  const numberSystem = upcE[0];
  const d1 = upcE[1];
  const d2 = upcE[2];
  const d3 = upcE[3];
  const d4 = upcE[4];
  const d5 = upcE[5];
  const d6 = upcE[6];
  const checkDigit = upcE[7];

  let body11 = '';
  if (d6 === '0' || d6 === '1' || d6 === '2') {
    body11 = `${numberSystem}${d1}${d2}${d6}0000${d3}${d4}${d5}`;
  } else if (d6 === '3') {
    body11 = `${numberSystem}${d1}${d2}${d3}00000${d4}${d5}`;
  } else if (d6 === '4') {
    body11 = `${numberSystem}${d1}${d2}${d3}${d4}00000${d5}`;
  } else {
    body11 = `${numberSystem}${d1}${d2}${d3}${d4}${d5}0000${d6}`;
  }

  return `${body11}${checkDigit}`;
}

export function isValidEan13(code: string): { valid: boolean; expected?: number } {
  if (!/^\d{13}$/.test(code)) return { valid: false };
  const expected = computeGtinCheckDigit(code.slice(0, 12));
  return { valid: expected === Number(code[12]), expected };
}

export function isValidEan8(code: string): { valid: boolean; expected?: number } {
  if (!/^\d{8}$/.test(code)) return { valid: false };
  const expected = computeGtinCheckDigit(code.slice(0, 7));
  return { valid: expected === Number(code[7]), expected };
}

export function isValidUpcA(code: string): { valid: boolean; expected?: number } {
  if (!/^\d{12}$/.test(code)) return { valid: false };
  const expected = computeGtinCheckDigit(code.slice(0, 11));
  return { valid: expected === Number(code[11]), expected };
}

export function isValidUpcE(code: string): { valid: boolean; expected?: number } {
  const expanded = expandUpcEToUpcA(code);
  if (!expanded) return { valid: false };
  const expected = computeGtinCheckDigit(expanded.slice(0, 11));
  return { valid: expected === Number(expanded[11]), expected };
}

export function isValidItf14(code: string): { valid: boolean; expected?: number } {
  if (!/^\d{14}$/.test(code)) return { valid: false };
  const expected = computeGtinCheckDigit(code.slice(0, 13));
  return { valid: expected === Number(code[13]), expected };
}

/**
 * Valida o conteúdo do código de barras preservando zeros à esquerda e
 * identificando EAN-13, EAN-8, UPC-A, UPC-E, Code 128, Code 39 ou ITF.
 */
export function validateBarcode(
  raw: string | null | undefined,
  options?: { allowCustomCode128?: boolean; detectedFormatHint?: string }
): BarcodeValidationResult {
  const formatHint = (options?.detectedFormatHint || '').toLowerCase().replace(/[\s-]/g, '_');
  let normalized = normalizeBarcodeInput(raw);

  // Code 39 pode incluir delimitadores '*' vindos de coletores externos
  if (
    (formatHint.includes('code_39') || formatHint.includes('code39')) &&
    normalized.startsWith('*') &&
    normalized.endsWith('*') &&
    normalized.length >= 5
  ) {
    normalized = normalized.slice(1, -1).trim();
  }

  if (!normalized) {
    return {
      valid: false,
      normalized: '',
      format: 'INVALIDO',
      error: 'Informe ou realize a leitura de um código de barras.',
    };
  }

  if (normalized.length < 3) {
    return {
      valid: false,
      normalized,
      format: 'INVALIDO',
      error: 'O código de barras deve ter no mínimo 3 caracteres.',
    };
  }

  if (normalized.length > 32) {
    return {
      valid: false,
      normalized,
      format: 'INVALIDO',
      error: 'O código de barras excede o limite de 32 caracteres.',
    };
  }

  if (INVALID_BARCODE_PLACEHOLDERS.has(normalized.toLowerCase())) {
    return {
      valid: false,
      normalized,
      format: 'INVALIDO',
      error: 'Informe um código de barras real (placeholders como "SEM GTIN" ou "N/A" não são aceitos).',
    };
  }

  if (/^0+$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      format: 'INVALIDO',
      error: 'Código composto apenas por zeros não é um código de barras válido.',
    };
  }

  // Aceita apenas ASCII imprimível (32..126) sem espaços internos em códigos de barras comerciais
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    if (ch < 33 || ch > 126) {
      return {
        valid: false,
        normalized,
        format: 'INVALIDO',
        error: 'O código de barras não pode conter espaços ou caracteres especiais inválidos.',
      };
    }
  }

  const isAllDigits = /^\d+$/.test(normalized);
  const cameFromCode128Scanner = formatHint.includes('128');
  const cameFromCode39Scanner = formatHint.includes('code_39') || formatHint.includes('code39');
  const cameFromItfScanner = formatHint.includes('itf');

  if (cameFromCode39Scanner) {
    return {
      valid: true,
      normalized,
      format: 'CODE-39',
      checkDigitValid: true,
    };
  }

  if (cameFromItfScanner && isAllDigits && normalized.length >= 6 && normalized.length % 2 === 0) {
    if (normalized.length === 14) {
      const check = isValidItf14(normalized);
      if (check.valid) {
        return { valid: true, normalized, format: 'ITF', checkDigitValid: true };
      }
      if (options?.allowCustomCode128) {
        return {
          valid: true,
          normalized,
          format: 'CODE-128',
          checkDigitValid: false,
          expectedCheckDigit: check.expected,
          warning: `Aceito como código personalizado (dígito verificador ITF-14 esperado seria ${check.expected}).`,
        };
      }
      return {
        valid: false,
        normalized,
        format: 'ITF',
        checkDigitValid: false,
        expectedCheckDigit: check.expected,
        canAcceptAsCustomCode128: true,
        error: `Dígito verificador inválido para ITF-14 (esperado: ${check.expected}). Confira os números lidos.`,
      };
    }
    return {
      valid: true,
      normalized,
      format: 'ITF',
      checkDigitValid: true,
    };
  }

  if (isAllDigits && !cameFromCode128Scanner) {
    if (normalized.length === 14) {
      const check = isValidItf14(normalized);
      if (check.valid) {
        return { valid: true, normalized, format: 'ITF', checkDigitValid: true };
      }
    }

    if (normalized.length === 13) {
      const check = isValidEan13(normalized);
      if (check.valid) {
        return { valid: true, normalized, format: 'EAN-13', checkDigitValid: true };
      }
      if (options?.allowCustomCode128) {
        return {
          valid: true,
          normalized,
          format: 'CODE-128',
          checkDigitValid: false,
          expectedCheckDigit: check.expected,
          warning: `Aceito como Code 128 personalizado (dígito verificador EAN-13 esperado seria ${check.expected}).`,
        };
      }
      return {
        valid: false,
        normalized,
        format: 'EAN-13',
        checkDigitValid: false,
        expectedCheckDigit: check.expected,
        canAcceptAsCustomCode128: true,
        error: `Dígito verificador inválido para EAN-13 (esperado: ${check.expected}). Confira os números digitados.`,
      };
    }

    if (normalized.length === 12) {
      const check = isValidUpcA(normalized);
      if (check.valid) {
        return { valid: true, normalized, format: 'UPC-A', checkDigitValid: true };
      }
      if (options?.allowCustomCode128) {
        return {
          valid: true,
          normalized,
          format: 'CODE-128',
          checkDigitValid: false,
          expectedCheckDigit: check.expected,
          warning: `Aceito como Code 128 personalizado (dígito verificador UPC-A esperado seria ${check.expected}).`,
        };
      }
      return {
        valid: false,
        normalized,
        format: 'UPC-A',
        checkDigitValid: false,
        expectedCheckDigit: check.expected,
        canAcceptAsCustomCode128: true,
        error: `Dígito verificador inválido para UPC-A (esperado: ${check.expected}). Confira os números digitados.`,
      };
    }

    if (normalized.length === 8) {
      const ean8Check = isValidEan8(normalized);
      const upcECheck = isValidUpcE(normalized);

      if (formatHint.includes('upc_e') && upcECheck.valid) {
        return { valid: true, normalized, format: 'UPC-E', checkDigitValid: true };
      }
      if (ean8Check.valid) {
        return { valid: true, normalized, format: 'EAN-8', checkDigitValid: true };
      }
      if (upcECheck.valid) {
        return { valid: true, normalized, format: 'UPC-E', checkDigitValid: true };
      }
      if (options?.allowCustomCode128) {
        return {
          valid: true,
          normalized,
          format: 'CODE-128',
          checkDigitValid: false,
          expectedCheckDigit: ean8Check.expected,
          warning: `Aceito como Code 128 personalizado (dígito verificador EAN-8 esperado seria ${ean8Check.expected}).`,
        };
      }
      return {
        valid: false,
        normalized,
        format: 'EAN-8',
        checkDigitValid: false,
        expectedCheckDigit: ean8Check.expected,
        canAcceptAsCustomCode128: true,
        error: `Dígito verificador inválido para EAN-8/UPC-E (esperado EAN-8: ${ean8Check.expected}). Confira os números digitados.`,
      };
    }
  }

  // Code 128 (alfanumérico ou numérico de comprimento interno/personalizado)
  return {
    valid: true,
    normalized,
    format: 'CODE-128',
    checkDigitValid: true,
  };
}

/**
 * Compara dois códigos de barras para prevenção de duplicidade e reconhecimento exato.
 * Mantém correspondência exata (case-insensitive) e evita colisão ambígua de formatos
 * numéricos no PDV (ex: espaços/hífens), preservando a string exata gravada com zeros à esquerda.
 */
export function areBarcodesEquivalent(aRaw: string | null | undefined, bRaw: string | null | undefined): boolean {
  const a = normalizeBarcodeInput(aRaw);
  const b = normalizeBarcodeInput(bRaw);
  if (!a || !b) return false;
  if (a.toLowerCase() === b.toLowerCase()) return true;

  // Se ambos forem puramente numéricos e exatamente iguais nos dígitos, trata como equivalentes
  const aDigits = a.replace(/\D/g, '');
  const bDigits = b.replace(/\D/g, '');
  if (a === aDigits && b === bDigits) {
    return aDigits === bDigits;
  }

  // Caso um tenha separadores não-alfanuméricos (ex: "789-12345") e ambos tenham dígitos equivalentes
  const aAlnum = a.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const bAlnum = b.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  if (aAlnum.length >= 4 && aAlnum === bAlnum) {
    return true;
  }

  return false;
}

function toScanProductSummary(product: Product, companyId: string, allProducts: Product[]): ScanProductSummary {
  const state = Database.getState();
  const companySalePrice = StockEngine.getProductPriceForCompany(product, companyId);
  const stockInfo = StockEngine.getTotalProductStock(
    state.stockBalances,
    product.id,
    allProducts,
    companyId
  );

  return {
    id: product.id,
    code: product.code || '',
    referenceCode: product.referenceCode || undefined,
    description: product.description || '',
    unit: product.unit || 'UN',
    family: product.family || 'Geral',
    group: product.group || 'Geral',
    barcode: normalizeBarcodeInput(product.barcode),
    masterPackDun14: product.isMasterPack ? normalizeDun14Input(product.masterPackDun14) || undefined : undefined,
    masterPackUnits: product.isMasterPack ? product.masterPackUnits : undefined,
    masterPackPackagingType: product.isMasterPack ? product.masterPackPackagingType : undefined,
    masterPackAssociatedProductCode: product.isMasterPack ? product.masterPackAssociatedProductCode : undefined,
    masterPackAssociatedProductDescription: product.isMasterPack ? product.masterPackAssociatedProductDescription : undefined,
    status: product.status || 'ativo',
    productType: product.productType || 'revenda',
    isMasterPack: Boolean(product.isMasterPack),
    companySalePrice,
    companyAvailableStock: stockInfo.available,
    updatedAt: product.updatedAt,
  };
}

/**
 * Implementação padrão sobre a camada de serviços existente do Gestão Fácil ERP
 * (Database + StockEngine + FirebaseSyncService.commitCriticalOperation).
 */
export class ErpProductBarcodeRepository implements ProductBarcodeRepository {
  public canCurrentUserEditBarcodes(): boolean {
    const user = Database.getCurrentUser();
    if (!user) return false;
    if (Database.isAdmin(user)) return true;
    return (
      Boolean(user.permissions?.canEditProducts) &&
      Database.isSubItemAllowedForCurrentUser('gestao_facil_scan')
    );
  }

  public getProductById(productId: string, companyId: string): ScanProductSummary | null {
    const state = Database.getState();
    const found = (state.products || []).find((p) => p.id === productId);
    if (!found) return null;
    return toScanProductSummary(found, companyId, state.products);
  }

  public getCatalogStats(companyId: string): BarcodeCatalogStats {
    const state = Database.getState();
    const activeProducts = (state.products || []).filter((p) => p.status === 'ativo');
    const withBarcode = activeProducts.filter((p) => {
      const clean = normalizeBarcodeInput(p.barcode);
      const cleanDun = p.isMasterPack ? normalizeDun14Input(p.masterPackDun14) : '';
      const hasEan = clean.length >= 3 && !INVALID_BARCODE_PLACEHOLDERS.has(clean.toLowerCase()) && !/^0+$/.test(clean);
      const hasDun = cleanDun.length === 14;
      return hasEan || hasDun;
    }).length;
    const totalActive = activeProducts.length;
    const withoutBarcode = Math.max(0, totalActive - withBarcode);
    const coveragePercent = totalActive > 0 ? Math.round((withBarcode / totalActive) * 1000) / 10 : 0;

    // companyId preservado na assinatura para compatibilidade futura com catálogos isolados no Gestão Fácil Local
    void companyId;
    return {
      totalActive,
      withBarcode,
      withoutBarcode,
      coveragePercent,
    };
  }

  public searchProducts(
    query: string,
    companyId: string,
    options?: {
      filterMode?: 'all' | 'without_barcode' | 'with_barcode';
      includeInactive?: boolean;
      limit?: number;
    }
  ): ScanProductSummary[] {
    const state = Database.getState();
    const allProducts = state.products || [];
    const filterMode = options?.filterMode || 'all';
    const includeInactive = Boolean(options?.includeInactive);
    const limit = options?.limit ?? 60;

    const cleanRaw = normalizeBarcodeInput(query);
    const cleanNorm = normalizeSearchText(cleanRaw);
    const tokens = cleanNorm.split(/\s+/).filter(Boolean);
    const cleanDigits = cleanRaw.replace(/\D/g, '');
    const cleanAlnum = cleanNorm.replace(/[^a-z0-9]/g, '');

    const candidates = allProducts.filter((p) => {
      if (!includeInactive && p.status !== 'ativo') return false;
      const hasBarcode =
        normalizeBarcodeInput(p.barcode).length >= 3 ||
        (Boolean(p.isMasterPack) && normalizeDun14Input(p.masterPackDun14).length === 14);
      if (filterMode === 'without_barcode' && hasBarcode) return false;
      if (filterMode === 'with_barcode' && !hasBarcode) return false;
      return true;
    });

    if (!cleanNorm) {
      // Sem termo digitado: prioriza produtos sem código de barras ordenados alfabeticamente
      const sorted = [...candidates].sort((a, b) => {
        const aHas =
          normalizeBarcodeInput(a.barcode).length >= 3 ||
          (Boolean(a.isMasterPack) && normalizeDun14Input(a.masterPackDun14).length === 14)
            ? 1
            : 0;
        const bHas =
          normalizeBarcodeInput(b.barcode).length >= 3 ||
          (Boolean(b.isMasterPack) && normalizeDun14Input(b.masterPackDun14).length === 14)
            ? 1
            : 0;
        if (aHas !== bHas) return aHas - bHas;
        return (a.description || '').localeCompare(b.description || '', 'pt-BR');
      });
      return sorted.slice(0, limit).map((p) => toScanProductSummary(p, companyId, allProducts));
    }

    const scored: Array<{ product: Product; score: number }> = [];

    for (const p of candidates) {
      const codeRaw = (p.code || '').trim();
      const codeNorm = normalizeSearchText(codeRaw);
      const codeAlnum = codeNorm.replace(/[^a-z0-9]/g, '');
      const codeDigits = codeRaw.replace(/\D/g, '');
      const refNorm = normalizeSearchText(p.referenceCode || '');
      const descNorm = normalizeSearchText(p.description || '');
      const barcodeRaw = normalizeBarcodeInput(p.barcode);
      const barcodeNorm = normalizeSearchText(barcodeRaw);
      const dunRaw = p.isMasterPack ? normalizeDun14Input(p.masterPackDun14) : '';
      const dunNorm = normalizeSearchText(dunRaw);

      let score = 0;

      // 1. Correspondência exata por código interno
      if (codeNorm === cleanNorm) {
        score = 1000;
      } else if (barcodeNorm && barcodeNorm === cleanNorm) {
        // 2. Prioridade para EAN unitário / código de barras principal antes de DUN-14
        score = p.isMasterPack ? 978 : 985;
      } else if (dunRaw && dunRaw === cleanRaw) {
        // 3. Correspondência exata de DUN-14 na Embalagem Master (preservando zeros à esquerda)
        score = 975;
      } else if (cleanAlnum.length >= 2 && codeAlnum === cleanAlnum) {
        score = 950;
      } else if (refNorm && refNorm === cleanNorm) {
        score = 920;
      } else if (cleanDigits.length >= 2 && (codeDigits === cleanDigits || codeNorm.endsWith(`-${cleanDigits}`))) {
        score = 880;
      } else if (descNorm === cleanNorm) {
        score = 860;
      } else if (codeNorm.startsWith(cleanNorm)) {
        score = 780;
      } else if (descNorm.startsWith(cleanNorm)) {
        score = 720;
      } else if (barcodeNorm && barcodeNorm.includes(cleanNorm)) {
        score = 680;
      } else if (dunNorm && dunNorm.includes(cleanNorm)) {
        score = 675;
      } else if (codeNorm.includes(cleanNorm) || (refNorm && refNorm.includes(cleanNorm))) {
        score = 620;
      } else if (descNorm.includes(cleanNorm)) {
        score = 560;
      } else if (tokens.length > 1) {
        // Busca por múltiplos fragmentos da descrição ou código (ex: "mangueira 15mt", "cola 75g")
        const haystack = `${codeNorm} ${refNorm} ${descNorm} ${barcodeNorm} ${dunNorm}`;
        const allMatch = tokens.every((tok) => haystack.includes(tok));
        if (allMatch) {
          score = 500;
        }
      }

      if (score > 0) {
        scored.push({ product: p, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (a.product.description || '').localeCompare(b.product.description || '', 'pt-BR');
    });

    return scored.slice(0, limit).map(({ product }) => toScanProductSummary(product, companyId, allProducts));
  }

  public checkAssignment(
    productId: string,
    rawBarcode: string,
    companyId: string,
    options?: {
      allowCustomCode128?: boolean;
      detectedFormatHint?: string;
      targetField?: 'barcode' | 'masterPackDun14';
    }
  ): BarcodeAssignmentCheck {
    const state = Database.getState();
    const allProducts = state.products || [];
    const targetRaw = allProducts.find((p) => p.id === productId);
    const targetProduct = targetRaw ? toScanProductSummary(targetRaw, companyId, allProducts) : null;
    const isDun14Target = Boolean(options?.targetField === 'masterPackDun14' && targetProduct?.isMasterPack);

    if (!targetProduct) {
      const validation = validateBarcode(rawBarcode, options);
      return {
        status: 'invalid',
        validation,
        targetProduct: null,
        existingProductBarcode: '',
        conflictProduct: null,
        message: 'Selecione um produto válido antes de vincular o código de barras.',
      };
    }

    // Fluxo exclusivo de DUN-14 para Embalagem Master (independente do EAN unitário)
    if (isDun14Target) {
      const dunVal = validateDun14(rawBarcode);
      const normalizedCandidate = dunVal.normalized;
      const existingDun = normalizeDun14Input(targetRaw?.masterPackDun14);
      const validation: BarcodeValidationResult = {
        valid: !dunVal.isEmpty && dunVal.valid,
        normalized: normalizedCandidate,
        format: !dunVal.isEmpty && dunVal.valid ? 'ITF' : 'INVALIDO',
        checkDigitValid: !dunVal.isEmpty && dunVal.valid,
        expectedCheckDigit: dunVal.expectedCheckDigit,
        error: dunVal.isEmpty ? 'Informe ou realize a leitura de um código DUN-14 (14 dígitos GS1).' : dunVal.error,
      };

      if (!validation.valid) {
        return {
          status: 'invalid',
          validation,
          targetProduct,
          existingProductBarcode: existingDun,
          conflictProduct: null,
          message: validation.error || 'Código DUN-14 inválido.',
        };
      }

      if (existingDun && existingDun === normalizedCandidate) {
        return {
          status: 'already_assigned_same_product',
          validation,
          targetProduct,
          existingProductBarcode: existingDun,
          conflictProduct: null,
          message: `O código DUN-14 "${normalizedCandidate}" já está cadastrado nesta Embalagem Master.`,
        };
      }

      const dunConflictRaw = findDun14Conflict(normalizedCandidate, allProducts, productId);
      if (dunConflictRaw) {
        const conflictProduct = toScanProductSummary(dunConflictRaw, companyId, allProducts);
        return {
          status: 'conflict_other_product',
          validation,
          targetProduct,
          existingProductBarcode: existingDun,
          conflictProduct,
          message: `Este código DUN-14 já pertence à Embalagem Master [${conflictProduct.code}] ${conflictProduct.description}. Cada Embalagem Master deve possuir um DUN-14 exclusivo.`,
        };
      }

      if (existingDun) {
        return {
          status: 'will_replace_existing',
          validation,
          targetProduct,
          existingProductBarcode: existingDun,
          conflictProduct: null,
          message: `Esta Embalagem Master já possui o DUN-14 "${existingDun}". Confirme explicitamente se deseja substituir por "${normalizedCandidate}".`,
        };
      }

      return {
        status: 'ready_to_save',
        validation,
        targetProduct,
        existingProductBarcode: '',
        conflictProduct: null,
        message: `Código DUN-14 válido no padrão GS1 (${getMasterPackPackagingLabel(targetProduct.masterPackPackagingType)} c/ ${targetProduct.masterPackUnits || 1} un) e livre para gravação.`,
      };
    }

    const validation = validateBarcode(rawBarcode, options);
    const existingProductBarcode = targetProduct.barcode;
    const normalizedCandidate = validation.normalized;

    // 1. Se o formato estrutural for inválido sem opção de Code 128 personalizado (vazio, <3 chars, zeros, placeholder, caracteres inválidos), bloqueia imediatamente
    if (!validation.valid && !validation.canAcceptAsCustomCode128) {
      return {
        status: 'invalid',
        validation,
        targetProduct,
        existingProductBarcode,
        conflictProduct: null,
        message: validation.error || 'Código de barras inválido.',
      };
    }

    // 2. Verificar se o código já está cadastrado neste mesmo produto
    if (existingProductBarcode && existingProductBarcode === normalizedCandidate) {
      return {
        status: 'already_assigned_same_product',
        validation,
        targetProduct,
        existingProductBarcode,
        conflictProduct: null,
        message: `O código de barras "${normalizedCandidate}" já está cadastrado neste produto.`,
      };
    }

    // 3. Verificar duplicidade em outros produtos da mesma empresa / catálogo compartilhado
    // No ERP atual, state.products é o catálogo central da organização (Matriz + Filiais).
    // Qualquer colisão em outro produto impediria identificação inequívoca no PDV e Venda Mobile.
    const conflictRaw = allProducts.find((other) => {
      if (other.id === productId) return false;
      const otherBarcode = normalizeBarcodeInput(other.barcode);
      if (!otherBarcode) return false;
      return areBarcodesEquivalent(otherBarcode, normalizedCandidate);
    });

    if (conflictRaw) {
      const conflictProduct = toScanProductSummary(conflictRaw, companyId, allProducts);
      return {
        status: 'conflict_other_product',
        validation,
        targetProduct,
        existingProductBarcode,
        conflictProduct,
        message: `Este código de barras já pertence ao produto [${conflictProduct.code}] ${conflictProduct.description}. A associação automática foi bloqueada para evitar duplicidade.`,
      };
    }

    // 4. Se houve divergência de dígito verificador EAN/UPC (e não autorizado como Code 128 personalizado), bloqueia antes de gravar
    if (!validation.valid) {
      return {
        status: 'invalid',
        validation,
        targetProduct,
        existingProductBarcode,
        conflictProduct: null,
        message: validation.error || 'Código de barras inválido.',
      };
    }

    // 5. Verificar se o produto selecionado já possui um código de barras diferente (nunca sobrescrever silenciosamente)
    if (existingProductBarcode) {
      return {
        status: 'will_replace_existing',
        validation,
        targetProduct,
        existingProductBarcode,
        conflictProduct: null,
        message: `Este produto já possui o código "${existingProductBarcode}". Confirme explicitamente se deseja substituir por "${normalizedCandidate}".`,
      };
    }

    return {
      status: 'ready_to_save',
      validation,
      targetProduct,
      existingProductBarcode: '',
      conflictProduct: null,
      message: `Código ${validation.format} válido e livre para gravação.`,
    };
  }

  public async saveBarcode(params: SaveProductBarcodeParams): Promise<SaveProductBarcodeResult> {
    if (!this.canCurrentUserEditBarcodes()) {
      return {
        ok: false,
        syncState: 'blocked',
        errorCode: 'PERMISSION_DENIED',
        message: 'Seu perfil não possui permissão para cadastrar ou alterar códigos de barras de produtos.',
      };
    }

    const check = this.checkAssignment(params.productId, params.barcode, params.companyId, {
      allowCustomCode128: params.allowCustomCode128,
      detectedFormatHint: params.detectedFormatHint,
      targetField: params.targetField,
    });

    if (!check.targetProduct) {
      return {
        ok: false,
        syncState: 'blocked',
        errorCode: 'NOT_FOUND',
        message: 'Produto não encontrado no cadastro.',
      };
    }

    const effectiveField: 'barcode' | 'masterPackDun14' =
      params.targetField === 'masterPackDun14' && check.targetProduct.isMasterPack
        ? 'masterPackDun14'
        : 'barcode';

    if (check.status === 'invalid') {
      return {
        ok: false,
        syncState: 'blocked',
        errorCode: 'VALIDATION_ERROR',
        message: check.message,
      };
    }

    if (check.status === 'already_assigned_same_product') {
      return {
        ok: false,
        syncState: 'blocked',
        errorCode: 'ALREADY_ASSIGNED',
        message: check.message,
        product: check.targetProduct,
        previousBarcode: check.existingProductBarcode,
        savedBarcode: check.validation.normalized,
        savedField: effectiveField,
      };
    }

    if (check.status === 'conflict_other_product') {
      return {
        ok: false,
        syncState: 'blocked',
        errorCode: 'DUPLICATE_BARCODE',
        message: check.message,
        product: check.targetProduct,
        conflictProduct: check.conflictProduct,
      };
    }

    if (check.status === 'will_replace_existing' && !params.confirmOverwrite) {
      return {
        ok: false,
        syncState: 'blocked',
        errorCode: 'OVERWRITE_CONFIRM_REQUIRED',
        message: check.message,
        product: check.targetProduct,
        previousBarcode: check.existingProductBarcode,
      };
    }

    // Atualização cirúrgica: altera APENAS o campo alvo (`barcode` OU `masterPackDun14`) e `updatedAt`
    const state = Database.getState();
    const targetIndex = state.products.findIndex((p) => p.id === params.productId);
    if (targetIndex < 0) {
      return {
        ok: false,
        syncState: 'blocked',
        errorCode: 'NOT_FOUND',
        message: 'Produto não encontrado no catálogo atual.',
      };
    }

    const existingProduct = state.products[targetIndex];
    const previousBarcode =
      effectiveField === 'masterPackDun14'
        ? normalizeDun14Input(existingProduct.masterPackDun14)
        : normalizeBarcodeInput(existingProduct.barcode);
    const nextBarcode = check.validation.normalized;
    const nowIso = new Date().toISOString();

    const updatedProduct: Product =
      effectiveField === 'masterPackDun14'
        ? {
            ...existingProduct,
            masterPackDun14: nextBarcode,
            updatedAt: nowIso,
          }
        : {
            ...existingProduct,
            barcode: nextBarcode,
            updatedAt: nowIso,
          };

    state.products = state.products.map((p, idx) => (idx === targetIndex ? updatedProduct : p));

    const sourceLabel =
      params.source === 'camera'
        ? 'Câmera'
        : params.source === 'leitor_externo'
        ? 'Leitor Externo'
        : 'Digitação Manual';

    const company = state.companies.find((c) => c.id === params.companyId);
    const companyLabel = company ? company.tradeName || company.name : params.companyId;
    const fieldLabel = effectiveField === 'masterPackDun14' ? 'DUN-14 da Embalagem Master' : 'código de barras';

    Database.addAuditLog(
      'ATUALIZAR_CODIGO_BARRAS',
      'CADASTROS',
      updatedProduct.id,
      previousBarcode
        ? `[Gestão Fácil Scan • ${sourceLabel} • ${companyLabel}] ${fieldLabel} do produto [${updatedProduct.code}] ${updatedProduct.description} alterado de "${previousBarcode}" para "${nextBarcode}" (${effectiveField === 'masterPackDun14' ? 'DUN-14' : check.validation.format}).`
        : `[Gestão Fácil Scan • ${sourceLabel} • ${companyLabel}] ${fieldLabel} "${nextBarcode}" (${effectiveField === 'masterPackDun14' ? 'DUN-14' : check.validation.format}) cadastrado no produto [${updatedProduct.code}] ${updatedProduct.description}.`,
      true
    );

    Database.persist();

    const syncResult = await FirebaseSyncService.commitCriticalOperation({
      operationKey: `barcode-scan-${updatedProduct.id}-${Date.now()}`,
      entityType: 'product',
      entityId: updatedProduct.id,
      label: `${effectiveField === 'masterPackDun14' ? 'DUN-14' : 'Código de barras'} de ${updatedProduct.code}`,
      forcedState: Database.getState(),
      overwriteAll: false,
    });

    const refreshedProduct = toScanProductSummary(updatedProduct, params.companyId, Database.getState().products);

    if (syncResult.syncState === 'confirmed') {
      return {
        ok: true,
        syncState: 'confirmed',
        message: `${effectiveField === 'masterPackDun14' ? 'DUN-14' : 'Código'} "${nextBarcode}" salvo e confirmado na nuvem para [${updatedProduct.code}] ${updatedProduct.description}.`,
        product: refreshedProduct,
        previousBarcode,
        savedBarcode: nextBarcode,
        savedField: effectiveField,
      };
    }

    if (syncResult.syncState === 'pending_offline') {
      return {
        ok: true,
        syncState: 'pending_offline',
        errorCode: syncResult.errorCode,
        message: `${effectiveField === 'masterPackDun14' ? 'DUN-14' : 'Código'} "${nextBarcode}" salvo localmente neste dispositivo e aguardando conexão para confirmar na nuvem.`,
        product: refreshedProduct,
        previousBarcode,
        savedBarcode: nextBarcode,
        savedField: effectiveField,
      };
    }

    return {
      ok: false,
      syncState: 'failed',
      errorCode: syncResult.errorCode,
      message: `${effectiveField === 'masterPackDun14' ? 'DUN-14' : 'Código'} salvo localmente, porém a confirmação na nuvem falhou: ${syncResult.message}`,
      product: refreshedProduct,
      previousBarcode,
      savedBarcode: nextBarcode,
      savedField: effectiveField,
    };
  }

  public subscribe(listener: () => void): () => void {
    return Database.subscribe(listener);
  }
}

export const defaultBarcodeRepository: ProductBarcodeRepository = new ErpProductBarcodeRepository();
