/**
 * Motor Resiliente de Decodificação de Códigos de Barras (Gestão Fácil Scan)
 *
 * Arquitetura em 3 camadas para máxima taxa de reconhecimento em celulares Android,
 * iOS e navegadores desktop modernos:
 *  1. Primário: ZXing-C++ via WebAssembly (`zxing-wasm/reader`), carregado localmente
 *     do próprio bundle (sem dependência de CDN externo), com rotação automática (0/90/180/270°),
 *     inversão de contraste e pirâmide multi-escala.
 *  2. Acelerador paralelo opcional: API nativa `window.BarcodeDetector` executada sobre o
 *     canvas recortado (nunca bloqueia nem substitui o motor WASM em caso de retorno vazio).
 *  3. Fallback universal: `@zxing/library` em JavaScript puro com dupla binarização
 *     (`GlobalHistogramBinarizer` + `HybridBinarizer`), garantindo funcionamento mesmo se
 *     WebAssembly não puder ser inicializado.
 *
 * Padrões suportados (com prioridade para EAN-13 e EAN-8 utilizados no varejo brasileiro):
 *  - EAN-13, EAN-8, UPC-A, UPC-E, Code 128, Code 39 e ITF (incluindo ITF-14 / DUN-14).
 */

import {
  prepareZXingModule,
  readBarcodes,
  type ReaderOptions,
  type ReadResult,
} from 'zxing-wasm/reader';
import zxingReaderWasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import {
  BarcodeFormat,
  BinaryBitmap,
  DecodeHintType,
  GlobalHistogramBinarizer,
  HybridBinarizer,
  MultiFormatReader,
  RGBLuminanceSource,
} from '@zxing/library';
import { isValidEan13, isValidEan8, isValidItf14, isValidUpcA, isValidUpcE, normalizeBarcodeInput } from './barcodeScanService';

export type DecoderEngineId = 'zxing-wasm' | 'native-barcode-detector' | 'zxing-js-fallback';

export type NormalizedScannerFormat =
  | 'ean_13'
  | 'ean_8'
  | 'upc_a'
  | 'upc_e'
  | 'code_128'
  | 'code_39'
  | 'itf';

export interface DecodedBarcodeCandidate {
  rawValue: string;
  format: NormalizedScannerFormat;
  engine: DecoderEngineId;
}

export interface NativeBarcodeDetection {
  rawValue?: string;
  format?: string;
}

export interface NativeBarcodeDetectorInstance {
  detect(source: HTMLCanvasElement | HTMLVideoElement | ImageBitmap): Promise<NativeBarcodeDetection[]>;
}

export interface NativeBarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): NativeBarcodeDetectorInstance;
  getSupportedFormats?: () => Promise<string[]>;
}

export const SUPPORTED_NATIVE_FORMATS: NormalizedScannerFormat[] = [
  'ean_13',
  'ean_8',
  'upc_a',
  'upc_e',
  'code_128',
  'code_39',
  'itf',
];

const FORMAT_PRIORITY: Record<NormalizedScannerFormat, number> = {
  ean_13: 100,
  ean_8: 95,
  upc_a: 85,
  upc_e: 80,
  itf: 70,
  code_128: 60,
  code_39: 50,
};

const ZXING_WASM_READER_OPTIONS: ReaderOptions = {
  formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code128', 'Code39', 'ITF'],
  tryHarder: true,
  tryRotate: true,
  tryInvert: true,
  tryDownscale: true,
  downscaleThreshold: 500,
  downscaleFactor: 2,
  binarizer: 'LocalAverage',
  eanAddOnSymbol: 'Ignore',
  textMode: 'Plain',
  minLineCount: 2,
  maxNumberOfSymbols: 4,
};

const ZXING_JS_FORMAT_MAP: Record<number, NormalizedScannerFormat> = {
  [BarcodeFormat.EAN_13]: 'ean_13',
  [BarcodeFormat.EAN_8]: 'ean_8',
  [BarcodeFormat.UPC_A]: 'upc_a',
  [BarcodeFormat.UPC_E]: 'upc_e',
  [BarcodeFormat.CODE_128]: 'code_128',
  [BarcodeFormat.CODE_39]: 'code_39',
  [BarcodeFormat.ITF]: 'itf',
};

let wasmPrepared = false;
let wasmInitPromise: Promise<boolean> | null = null;
let wasmAvailable: boolean | null = null;
let zxingJsReaderInstance: MultiFormatReader | null = null;

/**
 * Converte nomes de formato retornados por ZXing-WASM ou BarcodeDetector nativo
 * para o conjunto canônico interno.
 */
export function mapExternalFormatToCanonical(rawFormat: string | undefined | null): NormalizedScannerFormat | null {
  const f = String(rawFormat || '')
    .toLowerCase()
    .replace(/[\s-]/g, '_');

  if (f === 'ean13' || f === 'ean_13') return 'ean_13';
  if (f === 'ean8' || f === 'ean_8') return 'ean_8';
  if (f === 'upca' || f === 'upc_a') return 'upc_a';
  if (f === 'upce' || f === 'upc_e') return 'upc_e';
  if (f === 'code128' || f === 'code_128') return 'code_128';
  if (f === 'code39' || f === 'code_39' || f === 'code39std' || f === 'code39ext' || f === 'code_39_standard' || f === 'code_39_extended') {
    return 'code_39';
  }
  if (f === 'itf' || f === 'itf14' || f === 'itf_14') return 'itf';
  return null;
}

/**
 * Filtra ruídos / falsos positivos comuns em leitura 1D de vídeo em tempo real,
 * preservando rigorosamente zeros à esquerda e retornando string íntegra.
 */
export function sanitizeAndVerifyDecodedCandidate(
  rawText: string,
  format: NormalizedScannerFormat
): string | null {
  let cleaned = normalizeBarcodeInput(rawText);
  if (!cleaned) return null;

  // Code 39 pode retornar delimitadores '*' nas pontas dependendo do motor
  if (format === 'code_39' && cleaned.startsWith('*') && cleaned.endsWith('*') && cleaned.length >= 5) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  if (!cleaned || /^0+$/.test(cleaned)) return null;

  switch (format) {
    case 'ean_13': {
      const digits = cleaned.replace(/\s+/g, '');
      if (!/^\d{13}$/.test(digits)) return null;
      return isValidEan13(digits).valid ? digits : null;
    }
    case 'ean_8': {
      const digits = cleaned.replace(/\s+/g, '');
      if (!/^\d{8}$/.test(digits)) return null;
      return isValidEan8(digits).valid ? digits : null;
    }
    case 'upc_a': {
      const digits = cleaned.replace(/\s+/g, '');
      if (/^\d{12}$/.test(digits) && isValidUpcA(digits).valid) return digits;
      if (/^\d{13}$/.test(digits) && isValidEan13(digits).valid) return digits;
      return null;
    }
    case 'upc_e': {
      const digits = cleaned.replace(/\s+/g, '');
      if (/^\d{8}$/.test(digits) && isValidUpcE(digits).valid) return digits;
      if (/^\d{12}$/.test(digits) && isValidUpcA(digits).valid) return digits;
      // ZXing-C++ v3 pode expandir UPC-E diretamente para GTIN-13 (EAN-13 com zero inicial)
      if (/^\d{13}$/.test(digits) && isValidEan13(digits).valid) return digits;
      return null;
    }
    case 'itf': {
      const digits = cleaned.replace(/\s+/g, '');
      // ITF comercial/logístico tem comprimento par >= 6 (ex: ITF-14 = 14 dígitos)
      if (!/^\d+$/.test(digits) || digits.length < 6 || digits.length > 32 || digits.length % 2 !== 0) {
        return null;
      }
      if (digits.length === 14 && !isValidItf14(digits).valid) {
        return null;
      }
      return digits;
    }
    case 'code_39': {
      if (cleaned.length < 3 || cleaned.length > 32) return null;
      return cleaned;
    }
    case 'code_128': {
      if (cleaned.length < 3 || cleaned.length > 32) return null;
      return cleaned;
    }
    default:
      return null;
  }
}

export function pickHighestPriorityCandidate(
  candidates: DecodedBarcodeCandidate[]
): DecodedBarcodeCandidate | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const prioDiff = (FORMAT_PRIORITY[b.format] || 0) - (FORMAT_PRIORITY[a.format] || 0);
    if (prioDiff !== 0) return prioDiff;
    return b.rawValue.length - a.rawValue.length;
  });
  return sorted[0];
}

/**
 * Inicializa o módulo WebAssembly do ZXing-C++ usando o ativo local gerado pelo Vite,
 * evitando qualquer dependência de CDN externo.
 */
export async function ensureZXingWasmReady(): Promise<boolean> {
  if (wasmAvailable !== null) return wasmAvailable;
  if (wasmInitPromise) return wasmInitPromise;

  wasmInitPromise = (async () => {
    try {
      if (!wasmPrepared) {
        wasmPrepared = true;
        const isBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
        if (isBrowser && typeof zxingReaderWasmUrl === 'string' && zxingReaderWasmUrl.length > 0) {
          prepareZXingModule({
            fireImmediately: true,
            overrides: {
              locateFile: (path: string, prefix: string) => {
                if (path.endsWith('.wasm')) {
                  return zxingReaderWasmUrl;
                }
                return prefix + path;
              },
            },
          });
        } else {
          prepareZXingModule({ fireImmediately: true });
        }
      }

      // Aguarda carregamento real do módulo WASM
      await prepareZXingModule({ fireImmediately: true });
      wasmAvailable = true;
      return true;
    } catch {
      wasmAvailable = false;
      return false;
    }
  })();

  return wasmInitPromise;
}

function getZxingJsReader(): MultiFormatReader {
  if (!zxingJsReaderInstance) {
    const hints = new Map();
    hints.set(DecodeHintType.POSSIBLE_FORMATS, [
      BarcodeFormat.EAN_13,
      BarcodeFormat.EAN_8,
      BarcodeFormat.UPC_A,
      BarcodeFormat.UPC_E,
      BarcodeFormat.CODE_128,
      BarcodeFormat.CODE_39,
      BarcodeFormat.ITF,
    ]);
    hints.set(DecodeHintType.TRY_HARDER, true);

    const reader = new MultiFormatReader();
    reader.setHints(hints);
    zxingJsReaderInstance = reader;
  }
  return zxingJsReaderInstance;
}

/**
 * Converte RGBA ImageData em array de luminância 8-bit para o fallback `@zxing/library`.
 */
function buildLuminanceFromRgba(imageData: ImageData): Uint8ClampedArray {
  const { data, width, height } = imageData;
  const lum = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    // Fórmula padrão ITU-R BT.601 usada pelo ZXing
    lum[i] = (data[p] * 306 + data[p + 1] * 601 + data[p + 2] * 117 + 512) >> 10;
  }
  return lum;
}

/**
 * Fallback puro em JavaScript (`@zxing/library`) testando primeiro
 * `GlobalHistogramBinarizer` (melhor para 1D linear) e depois `HybridBinarizer`.
 */
export function decodeImageDataWithZxingJsFallback(
  imageData: ImageData
): DecodedBarcodeCandidate | null {
  try {
    const reader = getZxingJsReader();
    const luminances = buildLuminanceFromRgba(imageData);
    const source = new RGBLuminanceSource(luminances, imageData.width, imageData.height);

    const binarizers = [new GlobalHistogramBinarizer(source), new HybridBinarizer(source)];

    for (const binarizer of binarizers) {
      try {
        const bitmap = new BinaryBitmap(binarizer);
        const result = reader.decodeWithState(bitmap);
        if (result) {
          const fmt = ZXING_JS_FORMAT_MAP[result.getBarcodeFormat()];
          if (fmt) {
            const verified = sanitizeAndVerifyDecodedCandidate(result.getText(), fmt);
            if (verified) {
              return {
                rawValue: verified,
                format: fmt,
                engine: 'zxing-js-fallback',
              };
            }
          }
        }
      } catch {
        // NotFoundException / ChecksumException / FormatException esperados em frames sem código
      } finally {
        reader.reset();
      }
    }
  } catch {
    // Erro transitório no fallback
  }
  return null;
}

/**
 * Decodifica um buffer `ImageData` usando ZXing-C++ WebAssembly (`zxing-wasm/reader`),
 * com fallback automático para `@zxing/library` se o WASM não estiver disponível.
 */
export async function decodeImageData(
  imageData: ImageData
): Promise<DecodedBarcodeCandidate | null> {
  if (!imageData || imageData.width < 16 || imageData.height < 16) {
    return null;
  }

  const wasmOk = await ensureZXingWasmReady();

  if (wasmOk) {
    try {
      const results: ReadResult[] = await readBarcodes(imageData, ZXING_WASM_READER_OPTIONS);
      if (results && results.length > 0) {
        const validCandidates: DecodedBarcodeCandidate[] = [];
        for (const res of results) {
          if (!res.isValid || !res.text) continue;
          const fmt = mapExternalFormatToCanonical(res.format);
          if (!fmt) continue;
          const verified = sanitizeAndVerifyDecodedCandidate(res.text, fmt);
          if (verified) {
            validCandidates.push({
              rawValue: verified,
              format: fmt,
              engine: 'zxing-wasm',
            });
          }
        }
        const best = pickHighestPriorityCandidate(validCandidates);
        if (best) return best;
      }
      return null;
    } catch {
      // Se ocorrer erro inesperado na chamada WASM, cai para o fallback JS neste frame
    }
  }

  return decodeImageDataWithZxingJsFallback(imageData);
}

/**
 * Cria instância opcional do `BarcodeDetector` nativo do navegador (se suportado),
 * filtrando apenas formatos compatíveis com o Gestão Fácil Scan.
 */
export async function createOptionalNativeDetector(): Promise<NativeBarcodeDetectorInstance | null> {
  if (typeof window === 'undefined') return null;
  const NativeDetector = (window as unknown as { BarcodeDetector?: NativeBarcodeDetectorConstructor })
    .BarcodeDetector;
  if (!NativeDetector) return null;

  try {
    let formatsToUse: string[] = [...SUPPORTED_NATIVE_FORMATS];
    if (typeof NativeDetector.getSupportedFormats === 'function') {
      const supported = await NativeDetector.getSupportedFormats();
      formatsToUse = SUPPORTED_NATIVE_FORMATS.filter((f) => supported.includes(f));
    }
    if (formatsToUse.length === 0) return null;
    return new NativeDetector({ formats: formatsToUse });
  } catch {
    return null;
  }
}

/**
 * Executa detecção opcional via `BarcodeDetector` nativo sobre um `<canvas>`.
 * Nunca lança exceção nem bloqueia o motor WASM.
 */
export async function decodeCanvasWithNativeDetector(
  detector: NativeBarcodeDetectorInstance | null,
  canvas: HTMLCanvasElement
): Promise<DecodedBarcodeCandidate | null> {
  if (!detector) return null;
  try {
    const detections = await detector.detect(canvas);
    if (!detections || detections.length === 0) return null;

    const validCandidates: DecodedBarcodeCandidate[] = [];
    for (const d of detections) {
      if (!d.rawValue) continue;
      const fmt = mapExternalFormatToCanonical(d.format);
      if (!fmt) continue;
      const verified = sanitizeAndVerifyDecodedCandidate(d.rawValue, fmt);
      if (verified) {
        validCandidates.push({
          rawValue: verified,
          format: fmt,
          engine: 'native-barcode-detector',
        });
      }
    }
    return pickHighestPriorityCandidate(validCandidates);
  } catch {
    return null;
  }
}
