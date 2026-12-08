/**
 * Serviço de Domínio: Código de Barras DUN-14 (GTIN-14) para Embalagem Master
 *
 * Responsabilidades:
 * - Armazenamento estritamente como STRING, preservando zeros à esquerda.
 * - Validação estrutural (14 dígitos) e dígito verificador padrão GS1 (Módulo 10).
 * - Prevenção de duplicidade de DUN-14 entre Embalagens Master distintas.
 * - Resolução hierárquica de códigos de barras:
 *   1) Primeiro busca os códigos existentes dos produtos unitários (EAN / barcode).
 *   2) Em seguida busca os códigos DUN-14 cadastrados nas Embalagens Master.
 *   3) Ao encontrar um DUN-14, retorna a Embalagem Master + produto unitário associado,
 *      tipo de embalagem e quantidade de unidades por embalagem, sem gerar movimentações.
 */

import { Product } from '../types';

export interface Dun14ValidationResult {
  valid: boolean;
  isEmpty: boolean;
  normalized: string;
  expectedCheckDigit?: number;
  error?: string;
}

export interface Dun14ResolutionResult {
  product: Product;
  matchKind: 'EAN' | 'DUN-14';
  matchedCode: string;
  isMasterPack: boolean;
  packagingTypeLabel?: string;
  unitsPerPack?: number;
  associatedUnitProduct?: Product | null;
  associatedUnitCode?: string;
  associatedUnitDescription?: string;
}

const PACKAGING_TYPE_LABELS: Record<NonNullable<Product['masterPackPackagingType']>, string> = {
  caixa: 'Caixa',
  pacote: 'Pacote',
  fardo: 'Fardo',
  display: 'Display',
  kit: 'Kit / Conjunto',
  outro: 'Outro',
};

export function getMasterPackPackagingLabel(
  type?: Product['masterPackPackagingType']
): string {
  if (!type) return 'Caixa';
  return PACKAGING_TYPE_LABELS[type] || 'Caixa';
}

/**
 * Normaliza entrada de código DUN-14 como STRING, preservando estritamente zeros à esquerda.
 * Remove caracteres invisíveis de controle (CR/LF/TAB/BOM) e espaços em sequências puramente numéricas.
 * NUNCA converte para Number.
 */
export function normalizeDun14Input(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw)
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
    .trim();
  if (!str) return '';

  // Se houver apenas dígitos e espaços (ex: "1 789123456789 2"), compacta preservando zeros à esquerda
  if (/^[\d\s]+$/.test(str)) {
    return str.replace(/\s+/g, '');
  }

  return str;
}

/**
 * Calcula o dígito verificador oficial GS1 (Módulo 10) para GTIN-8 / GTIN-12 / GTIN-13 / GTIN-14 (DUN-14).
 * Pesos alternam 3 e 1 da direita para a esquerda a partir do dígito imediatamente anterior ao verificador.
 */
export function computeGs1CheckDigit(digitsWithoutCheck: string): number {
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
 * Valida um código DUN-14 / GTIN-14.
 * - Campo vazio é considerado válido (isEmpty: true) para não tornar obrigatório em cadastros antigos.
 * - Quando preenchido, exige exatamente 14 dígitos numéricos e dígito verificador válido GS1.
 */
export function validateDun14(raw: unknown): Dun14ValidationResult {
  const normalized = normalizeDun14Input(raw);

  if (!normalized) {
    return {
      valid: true,
      isEmpty: true,
      normalized: '',
    };
  }

  if (!/^\d+$/.test(normalized)) {
    return {
      valid: false,
      isEmpty: false,
      normalized,
      error: 'O código DUN-14 deve conter apenas dígitos numéricos (0 a 9), sem letras ou símbolos.',
    };
  }

  if (normalized.length !== 14) {
    return {
      valid: false,
      isEmpty: false,
      normalized,
      error: `O código DUN-14 (GTIN-14) deve possuir exatamente 14 dígitos (informado: ${normalized.length} dígito${normalized.length === 1 ? '' : 's'}).`,
    };
  }

  if (/^0{14}$/.test(normalized)) {
    return {
      valid: false,
      isEmpty: false,
      normalized,
      error: 'O código DUN-14 não pode ser composto apenas por zeros.',
    };
  }

  const expectedCheckDigit = computeGs1CheckDigit(normalized.slice(0, 13));
  const actualCheckDigit = Number(normalized[13]);

  if (actualCheckDigit !== expectedCheckDigit) {
    return {
      valid: false,
      isEmpty: false,
      normalized,
      expectedCheckDigit,
      error: `Dígito verificador inválido para o padrão GS1 DUN-14 (recebido "${actualCheckDigit}", esperado "${expectedCheckDigit}").`,
    };
  }

  return {
    valid: true,
    isEmpty: false,
    normalized,
    expectedCheckDigit,
  };
}

/**
 * Verifica se o código DUN-14 já está vinculado a outra Embalagem Master no catálogo da empresa ativa.
 * Comparação estrita em STRING preservando zeros à esquerda.
 */
export function findDun14Conflict(
  rawDun14: unknown,
  products: Product[],
  excludeProductId?: string | null
): Product | null {
  const normalized = normalizeDun14Input(rawDun14);
  if (!normalized) return null;

  for (const prod of products) {
    if (!prod || !prod.isMasterPack) continue;
    if (excludeProductId && prod.id === excludeProductId) continue;
    const existingDun = normalizeDun14Input(prod.masterPackDun14);
    if (existingDun && existingDun === normalized) {
      return prod;
    }
  }

  return null;
}

/**
 * Verifica correspondência exata do DUN-14 de uma Embalagem Master preservando zeros à esquerda.
 */
export function isExactDun14Match(product: Product, rawQuery: unknown): boolean {
  if (!product?.isMasterPack) return false;
  const stored = normalizeDun14Input(product.masterPackDun14);
  const query = normalizeDun14Input(rawQuery);
  if (!stored || !query) return false;
  return stored === query;
}

/**
 * Verifica correspondência parcial ou exata do DUN-14 de uma Embalagem Master preservando zeros à esquerda.
 */
export function matchesDun14Query(product: Product, rawQuery: unknown): boolean {
  if (!product?.isMasterPack) return false;
  const stored = normalizeDun14Input(product.masterPackDun14);
  const query = normalizeDun14Input(rawQuery);
  if (!stored || !query) return false;
  return stored.includes(query);
}

function normalizeBarcodeString(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw)
    .replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
    .trim();
  if (/^[\d\s]+$/.test(str)) {
    return str.replace(/\s+/g, '');
  }
  return str;
}

/**
 * Resolve um código digitado ou lido por leitor de código de barras na ordem obrigatória:
 * 1) Pesquisa inicialmente os códigos existentes dos produtos unitários (campo `barcode`).
 * 2) Caso não encontre correspondência unitária, pesquisa os códigos `barcode` de demais produtos.
 * 3) Caso ainda não encontre, pesquisa os códigos `masterPackDun14` das Embalagens Master.
 *
 * Preserva estritamente zeros à esquerda para que um EAN-13 (13 dígitos) nunca colida com
 * um DUN-14 iniciado por zero (14 dígitos).
 * Não cria movimentações nem altera saldos de estoque.
 */
export function resolveProductByBarcodeOrDun(
  rawQuery: unknown,
  products: Product[],
  options?: { includeInactive?: boolean }
): Dun14ResolutionResult | null {
  const query = normalizeBarcodeString(rawQuery);
  if (!query) return null;

  const includeInactive = Boolean(options?.includeInactive);
  const pool = includeInactive
    ? products
    : products.filter((p) => p.status === 'ativo');

  const queryLower = query.toLowerCase();

  // 1. Prioridade absoluta: códigos de barras (EAN) dos produtos unitários
  const unitExact = pool.find((p) => {
    if (p.isMasterPack) return false;
    const bar = normalizeBarcodeString(p.barcode);
    return bar.length > 0 && bar.toLowerCase() === queryLower;
  });

  if (unitExact) {
    return {
      product: unitExact,
      matchKind: 'EAN',
      matchedCode: normalizeBarcodeString(unitExact.barcode),
      isMasterPack: false,
    };
  }

  // 1b. Códigos no campo `barcode` já existentes em registros legados de Embalagem Master
  const legacyMasterBarcodeExact = pool.find((p) => {
    if (!p.isMasterPack) return false;
    const bar = normalizeBarcodeString(p.barcode);
    return bar.length > 0 && bar.toLowerCase() === queryLower;
  });

  if (legacyMasterBarcodeExact) {
    const assocUnit = legacyMasterBarcodeExact.masterPackAssociatedProductId
      ? products.find((u) => u.id === legacyMasterBarcodeExact.masterPackAssociatedProductId) || null
      : null;
    return {
      product: legacyMasterBarcodeExact,
      matchKind: 'EAN',
      matchedCode: normalizeBarcodeString(legacyMasterBarcodeExact.barcode),
      isMasterPack: true,
      packagingTypeLabel: getMasterPackPackagingLabel(legacyMasterBarcodeExact.masterPackPackagingType),
      unitsPerPack: legacyMasterBarcodeExact.masterPackUnits || 1,
      associatedUnitProduct: assocUnit,
      associatedUnitCode: assocUnit?.code || legacyMasterBarcodeExact.masterPackAssociatedProductCode || '',
      associatedUnitDescription:
        assocUnit?.description ||
        legacyMasterBarcodeExact.masterPackAssociatedProductDescription ||
        legacyMasterBarcodeExact.description,
    };
  }

  // 2. Busca pelo código DUN-14 cadastrado nas Embalagens Master (preservando zeros à esquerda)
  const masterByDun = pool.find((p) => isExactDun14Match(p, query));

  if (masterByDun) {
    const assocUnit = masterByDun.masterPackAssociatedProductId
      ? products.find((u) => u.id === masterByDun.masterPackAssociatedProductId) || null
      : null;

    return {
      product: masterByDun,
      matchKind: 'DUN-14',
      matchedCode: normalizeDun14Input(masterByDun.masterPackDun14),
      isMasterPack: true,
      packagingTypeLabel: getMasterPackPackagingLabel(masterByDun.masterPackPackagingType),
      unitsPerPack: masterByDun.masterPackUnits || 1,
      associatedUnitProduct: assocUnit,
      associatedUnitCode: assocUnit?.code || masterByDun.masterPackAssociatedProductCode || '',
      associatedUnitDescription:
        assocUnit?.description ||
        masterByDun.masterPackAssociatedProductDescription ||
        masterByDun.description,
    };
  }

  return null;
}

/**
 * Monta descrição amigável da identificação de uma Embalagem Master lida por DUN-14.
 */
export function formatDun14RecognitionSummary(res: Dun14ResolutionResult): string {
  const prodName = res.associatedUnitDescription || res.product.description;
  const packLabel = res.packagingTypeLabel || getMasterPackPackagingLabel(res.product.masterPackPackagingType);
  const units = res.unitsPerPack || res.product.masterPackUnits || 1;
  return `DUN-14 identificado: ${prodName} • ${packLabel} c/ ${units} un`;
}
