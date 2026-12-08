import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Barcode,
  Camera,
  CameraOff,
  CheckCircle2,
  CloudCheck,
  CloudOff,
  Keyboard,
  Loader2,
  Package,
  RefreshCw,
  ScanBarcode,
  Search,
  ShieldAlert,
  Usb,
  X,
} from 'lucide-react';
import { Database } from '../../services/db';
import { formatCurrency, formatQuantity } from '../../services/pricingEngine';
import { toast } from '../../services/toast';
import {
  BarcodeCaptureSource,
  defaultBarcodeRepository,
  normalizeBarcodeInput,
  ProductBarcodeRepository,
  ScanProductSummary,
} from '../../services/barcodeScanService';
import {
  getMasterPackPackagingLabel,
  normalizeDun14Input,
} from '../../services/masterPackDunService';
import { CameraBarcodeScanner, CameraScanResult } from './CameraBarcodeScanner';

interface GestaoFacilScanViewProps {
  repository?: ProductBarcodeRepository;
}

interface SessionSavedRecord {
  id: string;
  productId: string;
  productCode: string;
  productDescription: string;
  barcode: string;
  previousBarcode: string;
  format: string;
  source: BarcodeCaptureSource;
  syncState: 'confirmed' | 'pending_offline' | 'failed';
  savedAt: string;
}

type CaptureTab = 'camera' | 'leitor_externo' | 'manual';
type ProductFilterMode = 'all' | 'without_barcode' | 'with_barcode';

export const GestaoFacilScanView: React.FC<GestaoFacilScanViewProps> = ({
  repository = defaultBarcodeRepository,
}) => {
  const [repoVersion, setRepoVersion] = useState<number>(0);
  const currentCompany = Database.getCurrentCompany();
  const canEditBarcodes = repository.canCurrentUserEditBarcodes();

  // Busca e seleção de produto
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [filterMode, setFilterMode] = useState<ProductFilterMode>('without_barcode');
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [searchScannerActive, setSearchScannerActive] = useState<boolean>(false);

  // Modo de captura de código de barras
  const [captureTab, setCaptureTab] = useState<CaptureTab>('camera');
  const [cameraActive, setCameraActive] = useState<boolean>(false);
  const [manualInputMode, setManualInputMode] = useState<'numeric' | 'text'>('numeric');

  // Código capturado / digitado para conferência
  const [capturedBarcode, setCapturedBarcode] = useState<string>('');
  const [captureSource, setCaptureSource] = useState<BarcodeCaptureSource>('camera');
  const [detectedFormatHint, setDetectedFormatHint] = useState<string>('');
  const [externalBufferInput, setExternalBufferInput] = useState<string>('');
  const [confirmOverwrite, setConfirmOverwrite] = useState<boolean>(false);
  const [allowCustomCode128, setAllowCustomCode128] = useState<boolean>(false);

  // Estado de gravação e feedback pós-salvamento
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [lastSaveFeedback, setLastSaveFeedback] = useState<{
    type: 'success_cloud' | 'success_offline' | 'error';
    title: string;
    detail: string;
    barcode?: string;
    productLabel?: string;
  } | null>(null);
  const [sessionHistory, setSessionHistory] = useState<SessionSavedRecord[]>([]);

  // Refs para foco ergonômico, bloqueio síncrono de duplo clique e captura Bluetooth / USB (keyboard wedge)
  const searchSectionRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const externalInputRef = useRef<HTMLInputElement | null>(null);
  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const capturePanelRef = useRef<HTMLDivElement | null>(null);
  const confirmationSectionRef = useRef<HTMLDivElement | null>(null);
  const savingLockRef = useRef<boolean>(false);
  const wedgeBufferRef = useRef<string>('');
  const wedgeLastKeyAtRef = useRef<number>(0);

  useEffect(() => {
    const unsub = repository.subscribe(() => {
      setRepoVersion((v) => v + 1);
    });
    return unsub;
  }, [repository]);

  const stats = useMemo(
    () => repository.getCatalogStats(currentCompany.id),
    [repository, currentCompany.id, repoVersion]
  );

  const searchResults = useMemo(
    () =>
      repository.searchProducts(searchQuery, currentCompany.id, {
        filterMode,
        limit: 80,
      }),
    [repository, searchQuery, currentCompany.id, filterMode, repoVersion]
  );

  const selectedProduct: ScanProductSummary | null = useMemo(() => {
    if (!selectedProductId) return null;
    return repository.getProductById(selectedProductId, currentCompany.id);
  }, [repository, selectedProductId, currentCompany.id, repoVersion]);

  const effectiveTargetField: 'barcode' | 'masterPackDun14' = selectedProduct?.isMasterPack
    ? 'masterPackDun14'
    : 'barcode';

  const assignmentCheck = useMemo(() => {
    if (!selectedProduct || !capturedBarcode.trim()) return null;
    return repository.checkAssignment(selectedProduct.id, capturedBarcode, currentCompany.id, {
      allowCustomCode128,
      detectedFormatHint,
      targetField: effectiveTargetField,
    });
  }, [
    repository,
    selectedProduct,
    capturedBarcode,
    currentCompany.id,
    allowCustomCode128,
    detectedFormatHint,
    effectiveTargetField,
    repoVersion,
  ]);

  // Foco automático no campo apropriado ao alternar abas de captura
  useEffect(() => {
    if (!selectedProduct) return;
    if (captureTab === 'leitor_externo') {
      const t = window.setTimeout(() => externalInputRef.current?.focus(), 60);
      return () => window.clearTimeout(t);
    }
    if (captureTab === 'manual') {
      const t = window.setTimeout(() => manualInputRef.current?.focus(), 60);
      return () => window.clearTimeout(t);
    }
  }, [captureTab, selectedProduct]);

  const applyCapturedCode = useCallback(
    (rawCode: string, source: BarcodeCaptureSource, formatHint: string = '') => {
      const normalized = normalizeBarcodeInput(rawCode);
      if (!normalized) return;

      setCapturedBarcode(normalized);
      setCaptureSource(source);
      setDetectedFormatHint(formatHint);
      setConfirmOverwrite(false);
      setAllowCustomCode128(false);
      setLastSaveFeedback(null);
    },
    []
  );

  // Captura global de leitor Bluetooth/USB (keyboard wedge) quando a aba "Leitor Externo" está ativa
  useEffect(() => {
    if (!selectedProduct || captureTab !== 'leitor_externo') return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      // Se o foco já está no campo dedicado do leitor externo, deixa o input controlar
      if (activeEl && activeEl === externalInputRef.current) return;
      // Nunca intercepta digitação no campo de busca de produtos
      if (activeEl && activeEl === searchInputRef.current) return;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT')
      ) {
        return;
      }

      const now = Date.now();
      if (now - wedgeLastKeyAtRef.current > 120) {
        wedgeBufferRef.current = '';
      }

      if (e.key === 'Enter' || e.key === 'Tab') {
        const buffered = normalizeBarcodeInput(wedgeBufferRef.current);
        wedgeBufferRef.current = '';
        if (buffered.length >= 3) {
          e.preventDefault();
          applyCapturedCode(buffered, 'leitor_externo');
          toast.info(`Código capturado pelo leitor externo: ${buffered}`, 'Leitor Externo');
        }
        return;
      }

      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        wedgeBufferRef.current += e.key;
        wedgeLastKeyAtRef.current = now;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedProduct, captureTab, applyCapturedCode]);

  const handleSelectProduct = (prod: ScanProductSummary) => {
    setSearchScannerActive(false);
    setCameraActive(false);
    setSelectedProductId(prod.id);
    setCapturedBarcode('');
    setDetectedFormatHint('');
    setExternalBufferInput('');
    setConfirmOverwrite(false);
    setAllowCustomCode128(false);
    setLastSaveFeedback(null);

    // No celular, rola suavemente para a área de leitura/conferência
    window.setTimeout(() => {
      if (window.innerWidth < 1024 && capturePanelRef.current) {
        capturePanelRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 60);
  };

  const handleCameraDetected = useCallback(
    (res: CameraScanResult) => {
      const normalized = normalizeBarcodeInput(res.rawValue);
      if (normalized.length < 3) return;
      // Garante desligamento imediato da câmera e transição automática para a etapa de confirmação
      setCameraActive(false);
      setSearchScannerActive(false);
      applyCapturedCode(normalized, 'camera', res.format);
      toast.info(`Código identificado: ${normalized}`, 'Código de Barras Identificado');

      window.setTimeout(() => {
        if (confirmationSectionRef.current) {
          confirmationSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }, 60);
    },
    [applyCapturedCode]
  );

  const handleSearchCameraDetected = useCallback(
    (res: CameraScanResult) => {
      const normalized = normalizeBarcodeInput(res.rawValue);
      if (normalized.length < 3) return;

      // Encaminha o código completo (preservando zeros à esquerda) para a rotina de pesquisa de produtos
      setFilterMode('all');
      setSearchQuery(normalized);
      setSearchScannerActive(false);
      setCameraActive(false);

      const matches = repository.searchProducts(normalized, currentCompany.id, {
        filterMode: 'all',
        limit: 10,
      });

      // 1. Prioridade: correspondência exata no código EAN dos produtos unitários (ou barcode existente)
      const exactUnitBarcodeMatch = matches.find(
        (m) => !m.isMasterPack && normalizeBarcodeInput(m.barcode).toLowerCase() === normalized.toLowerCase()
      );
      const exactLegacyBarcodeMatch =
        exactUnitBarcodeMatch ||
        matches.find((m) => normalizeBarcodeInput(m.barcode).toLowerCase() === normalized.toLowerCase());
      // 2. Caso não encontre no EAN, busca nos códigos DUN-14 das Embalagens Master (preservando zeros à esquerda)
      const exactDun14Match =
        !exactLegacyBarcodeMatch
          ? matches.find((m) => m.isMasterPack && normalizeDun14Input(m.masterPackDun14) === normalized)
          : undefined;

      const resolvedMatch = exactLegacyBarcodeMatch || exactDun14Match;

      if (resolvedMatch) {
        setSelectedProductId(resolvedMatch.id);
        setCapturedBarcode('');
        setDetectedFormatHint('');
        if (exactDun14Match) {
          const packLabel = getMasterPackPackagingLabel(resolvedMatch.masterPackPackagingType);
          const assocName =
            resolvedMatch.masterPackAssociatedProductDescription || resolvedMatch.description;
          toast.success(
            `DUN-14 identificado: ${assocName} • ${packLabel} c/ ${resolvedMatch.masterPackUnits || 1} unidades`,
            'Embalagem Master (DUN-14)'
          );
        } else {
          toast.success(
            `Produto localizado: [${resolvedMatch.code}] ${resolvedMatch.description}`,
            'Código Reconhecido'
          );
        }
      } else {
        toast.info(
          `Código ${normalized} capturado e pesquisado. Se ainda não estiver vinculado, selecione o produto na lista para cadastrá-lo.`,
          'Busca por Código de Barras'
        );
      }
    },
    [repository, currentCompany.id]
  );

  const handleExternalSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleaned = normalizeBarcodeInput(externalBufferInput);
    if (!cleaned) return;
    applyCapturedCode(cleaned, 'leitor_externo');
    setExternalBufferInput('');
  };

  const handleRescan = () => {
    setCapturedBarcode('');
    setDetectedFormatHint('');
    setExternalBufferInput('');
    setConfirmOverwrite(false);
    setAllowCustomCode128(false);
    setLastSaveFeedback(null);

    if (captureTab === 'camera') {
      // Descarta leitura não confirmada e reativa a câmera imediatamente para nova leitura
      setSearchScannerActive(false);
      setCameraActive(true);
    } else if (captureTab === 'leitor_externo') {
      setCameraActive(false);
      window.setTimeout(() => externalInputRef.current?.focus(), 40);
    } else if (captureTab === 'manual') {
      setCameraActive(false);
      window.setTimeout(() => manualInputRef.current?.focus(), 40);
    }
  };

  const focusProductSearchField = useCallback(() => {
    window.setTimeout(() => {
      if (searchSectionRef.current) {
        searchSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      if (searchInputRef.current) {
        searchInputRef.current.focus();
        searchInputRef.current.select();
      }
    }, 80);
  }, []);

  const handleSearchAnotherProduct = () => {
    setSelectedProductId(null);
    setCapturedBarcode('');
    setDetectedFormatHint('');
    setExternalBufferInput('');
    setConfirmOverwrite(false);
    setAllowCustomCode128(false);
    setLastSaveFeedback(null);
    setCameraActive(false);
    setSearchScannerActive(false);
    setSearchQuery('');
    focusProductSearchField();
  };

  const handleSaveBarcode = async () => {
    if (!selectedProduct || !assignmentCheck) return;
    if (savingLockRef.current || isSaving) return;

    savingLockRef.current = true;
    setIsSaving(true);
    setCameraActive(false);
    setSearchScannerActive(false);
    setLastSaveFeedback(null);

    try {
      const result = await repository.saveBarcode({
        productId: selectedProduct.id,
        barcode: assignmentCheck.validation.normalized,
        companyId: currentCompany.id,
        source: captureSource,
        confirmOverwrite,
        allowCustomCode128,
        detectedFormatHint,
        targetField: effectiveTargetField,
      });

      if (result.ok && result.savedBarcode) {
        const entry: SessionSavedRecord = {
          id: `${selectedProduct.id}-${Date.now()}`,
          productId: selectedProduct.id,
          productCode: selectedProduct.code,
          productDescription: selectedProduct.description,
          barcode: result.savedBarcode,
          previousBarcode: result.previousBarcode || '',
          format: effectiveTargetField === 'masterPackDun14' ? 'DUN-14' : assignmentCheck.validation.format,
          source: captureSource,
          syncState: result.syncState === 'confirmed' ? 'confirmed' : 'pending_offline',
          savedAt: new Date().toLocaleTimeString('pt-BR', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          }),
        };

        setSessionHistory((prev) => [entry, ...prev].slice(0, 20));
        setLastSaveFeedback({
          type: result.syncState === 'confirmed' ? 'success_cloud' : 'success_offline',
          title:
            result.syncState === 'confirmed'
              ? 'Código cadastrado com sucesso'
              : 'Código cadastrado localmente (pendente de sincronização)',
          detail: result.message,
          barcode: result.savedBarcode,
          productLabel: `[${selectedProduct.code}] ${selectedProduct.description}`,
        });

        if (result.syncState === 'confirmed') {
          toast.success('Código cadastrado com sucesso.', 'Gestão Fácil Scan');
        } else {
          toast.warning(result.message, 'Salvo Offline');
        }

        // Limpa o código pendente sem reativar a câmera automaticamente e mantém o produto atualizado visível na tela
        setCapturedBarcode('');
        setDetectedFormatHint('');
        setExternalBufferInput('');
        setConfirmOverwrite(false);
        setAllowCustomCode128(false);
        setCameraActive(false);
        setSearchScannerActive(false);
      } else {
        // Mantém o código capturado preservado na tela para nova tentativa ou releitura
        setLastSaveFeedback({
          type: 'error',
          title: 'Não foi possível salvar o código de barras',
          detail: result.message,
        });
        toast.error(result.message, 'Falha ao Salvar');
      }
    } catch (err: any) {
      const fallbackMsg =
        err?.message || 'Erro inesperado ao salvar o código de barras. Tente novamente.';
      setLastSaveFeedback({
        type: 'error',
        title: 'Erro ao salvar o código de barras',
        detail: fallbackMsg,
      });
      toast.error(fallbackMsg, 'Falha ao Salvar');
    } finally {
      savingLockRef.current = false;
      setIsSaving(false);
    }
  };

  const canConfirmSave =
    Boolean(selectedProduct) &&
    Boolean(assignmentCheck) &&
    !isSaving &&
    canEditBarcodes &&
    (assignmentCheck?.status === 'ready_to_save' ||
      (assignmentCheck?.status === 'will_replace_existing' && confirmOverwrite));

  const hasPendingCapture = Boolean(capturedBarcode.trim() && assignmentCheck);
  const hasPostSaveSuccess = Boolean(
    selectedProduct && !hasPendingCapture && lastSaveFeedback && lastSaveFeedback.type !== 'error'
  );
  const isCameraConfirmationStage = Boolean(
    selectedProduct && captureTab === 'camera' && hasPendingCapture
  );
  const isCameraPausedForReview = hasPendingCapture || isSaving || !selectedProduct;

  if (!canEditBarcodes) {
    return (
      <div className="mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-50 text-amber-600 border border-amber-200">
          <ShieldAlert size={28} />
        </div>
        <h1 className="text-lg font-bold text-slate-900">
          Permissão necessária para editar códigos de barras
        </h1>
        <p className="mt-2 text-sm text-slate-600">
          O módulo Gestão Fácil Scan está disponível apenas para perfis autorizados a manter o cadastro de produtos.
          Solicite liberação ao administrador do sistema caso precise utilizar este recurso.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4 pb-8">
      {/* Cabeçalho compacto com resumo real do catálogo */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white">
                <ScanBarcode size={20} />
              </div>
              <div className="min-w-0">
                <h1 className="text-lg sm:text-xl font-bold tracking-tight text-slate-900 truncate">
                  Gestão Fácil Scan
                </h1>
                <p className="text-xs text-slate-500">
                  Empresa ativa: <span className="font-semibold text-slate-700">{currentCompany.tradeName || currentCompany.name}</span>
                  <span className="mx-1.5" aria-hidden="true">·</span>
                  <span>Cadastro rápido de códigos de barras</span>
                </p>
              </div>
            </div>
          </div>

          {/* Métricas enxutas com numerais tabulares */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 font-mono tabular-nums border-t border-slate-100 pt-2.5 sm:border-t-0 sm:pt-0">
            <span>
              <strong className="text-slate-900">{stats.totalActive}</strong> ativos
            </span>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <span>
              <strong className="text-emerald-700">{stats.withBarcode}</strong> com código ({stats.coveragePercent}%)
            </span>
            <span className="text-slate-300" aria-hidden="true">·</span>
            <span>
              <strong className="text-amber-700">{stats.withoutBarcode}</strong> sem código
            </span>
          </div>
        </div>
      </section>

      {/* Banner de confirmação exibido no topo apenas quando nenhum produto está selecionado */}
      {!selectedProduct && lastSaveFeedback && (
        <section
          role="status"
          className={`rounded-2xl border p-4 shadow-xs ${
            lastSaveFeedback.type === 'success_cloud'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-950'
              : lastSaveFeedback.type === 'success_offline'
              ? 'border-amber-200 bg-amber-50 text-amber-950'
              : 'border-rose-200 bg-rose-50 text-rose-950'
          }`}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              {lastSaveFeedback.type === 'success_cloud' ? (
                <CloudCheck size={22} className="mt-0.5 shrink-0 text-emerald-600" />
              ) : lastSaveFeedback.type === 'success_offline' ? (
                <CloudOff size={22} className="mt-0.5 shrink-0 text-amber-600" />
              ) : (
                <AlertTriangle size={22} className="mt-0.5 shrink-0 text-rose-600" />
              )}
              <div className="min-w-0">
                <p className="text-sm font-bold">{lastSaveFeedback.title}</p>
                <p className="mt-0.5 text-xs opacity-90">{lastSaveFeedback.detail}</p>
                {lastSaveFeedback.barcode && (
                  <p className="mt-1 font-mono text-xs font-bold tabular-nums">
                    Código gravado: {lastSaveFeedback.barcode}
                  </p>
                )}
              </div>
            </div>

            {lastSaveFeedback.type !== 'error' && (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleSearchAnotherProduct}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-emerald-700 cursor-pointer"
                >
                  <Search size={15} />
                  Pesquisar Outro Produto
                </button>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Grade principal responsiva: 1 coluna empilhada no celular Android, 2 colunas balanceadas no desktop */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
        {/* COLUNA 1: LOCALIZAÇÃO DO PRODUTO */}
        <section
          ref={searchSectionRef}
          className="lg:col-span-5 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-3 scroll-mt-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900">1. Localizar Produto</h2>
              <p className="text-xs text-slate-500">
                Busque por código interno, descrição completa ou parte dela
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {searchResults.length} exibidos
            </span>
          </div>

          {/* Campo de busca ampliado para visualização confortável no celular + leitor rápido */}
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search
                size={22}
                className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-slate-500"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Digite código, nome ou EAN..."
                autoComplete="off"
                className="min-h-[56px] sm:min-h-[60px] w-full rounded-xl border-2 border-slate-300 bg-slate-50 pl-12 pr-12 text-lg sm:text-xl font-bold text-slate-900 placeholder:text-base placeholder:font-medium placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-hidden shadow-2xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Limpar busca"
                  className="absolute right-2 top-1/2 -translate-y-1/2 flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/80 hover:text-slate-800 cursor-pointer"
                >
                  <X size={20} />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                const next = !searchScannerActive;
                if (next) setCameraActive(false);
                setSearchScannerActive(next);
              }}
              aria-label="Ler código de barras para buscar produto"
              title="Ler código de barras pela câmera para localizar produto"
              className={`inline-flex h-[56px] w-[56px] sm:h-[60px] sm:w-[60px] shrink-0 items-center justify-center rounded-xl border-2 transition-colors cursor-pointer ${
                searchScannerActive
                  ? 'border-emerald-600 bg-emerald-600 text-white'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Camera size={22} />
            </button>
          </div>

          {searchScannerActive && (
            <div className="pt-1">
              <CameraBarcodeScanner
                active={searchScannerActive}
                stopOnDetect={true}
                onActiveChange={(next) => {
                  if (next) setCameraActive(false);
                  setSearchScannerActive(next);
                }}
                onDetected={handleSearchCameraDetected}
                idleTitle="Consultar produto pelo código de barras"
                openButtonLabel="Iniciar Leitura para Busca"
              />
            </div>
          )}

          {/* Filtros funcionais segmentados */}
          <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => setFilterMode('without_barcode')}
              className={`min-h-[40px] rounded-lg px-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                filterMode === 'without_barcode'
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sem código ({stats.withoutBarcode})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('all')}
              className={`min-h-[40px] rounded-lg px-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                filterMode === 'all'
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Todos ({stats.totalActive})
            </button>
            <button
              type="button"
              onClick={() => setFilterMode('with_barcode')}
              className={`min-h-[40px] rounded-lg px-2 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                filterMode === 'with_barcode'
                  ? 'bg-white text-slate-900 shadow-2xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Com código ({stats.withBarcode})
            </button>
          </div>

          {/* Lista de resultados com informações completas para evitar seleção equivocada */}
          <div className="max-h-[460px] lg:max-h-[600px] divide-y divide-slate-100 overflow-y-auto rounded-xl border border-slate-200">
            {searchResults.length === 0 ? (
              <div className="p-6 text-center">
                <Package size={28} className="mx-auto text-slate-300" />
                <p className="mt-2 text-sm font-semibold text-slate-700">
                  Nenhum produto encontrado
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  Tente outro termo ou mude o filtro para "Todos".
                </p>
              </div>
            ) : (
              searchResults.map((prod, idx) => {
                const isSelected = prod.id === selectedProductId;
                return (
                  <button
                    key={`${prod.id || 'prod'}::${prod.code || ''}::${idx}`}
                    type="button"
                    onClick={() => handleSelectProduct(prod)}
                    className={`w-full px-3.5 py-3.5 text-left transition-colors cursor-pointer min-h-[72px] ${
                      isSelected
                        ? 'bg-slate-900 text-white border-l-4 border-emerald-400 shadow-xs'
                        : 'bg-white hover:bg-slate-50 active:bg-slate-100'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p
                        className={`text-sm font-bold leading-snug ${
                          isSelected ? 'text-white' : 'text-slate-900'
                        }`}
                      >
                        {prod.description}
                      </p>
                      {isSelected && (
                        <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-emerald-400" />
                      )}
                    </div>

                    <div
                      className={`mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-mono tabular-nums ${
                        isSelected ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      <span className={`font-bold ${isSelected ? 'text-emerald-300' : 'text-slate-700'}`}>
                        {prod.code}
                      </span>
                      {prod.referenceCode && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Ref: {prod.referenceCode}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>{prod.unit}</span>
                      <span aria-hidden="true">·</span>
                      <span className={`font-sans ${isSelected ? 'text-slate-200' : 'text-slate-600'}`}>
                        {prod.family}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className={`font-semibold ${isSelected ? 'text-white' : 'text-slate-700'}`}>
                        {formatCurrency(prod.companySalePrice)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Est: {formatQuantity(prod.companyAvailableStock)}</span>
                    </div>

                    <div className="mt-1 text-xs font-mono tabular-nums flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                      {prod.isMasterPack && (
                        <span className={`font-sans font-bold ${isSelected ? 'text-amber-300' : 'text-amber-800'}`}>
                          {getMasterPackPackagingLabel(prod.masterPackPackagingType)} ({prod.masterPackUnits || 1} un)
                        </span>
                      )}
                      {prod.isMasterPack && prod.masterPackDun14 ? (
                        <span className={`font-semibold ${isSelected ? 'text-emerald-300' : 'text-emerald-700'}`}>
                          DUN-14: {prod.masterPackDun14}
                        </span>
                      ) : prod.barcode ? (
                        <span className={`font-semibold ${isSelected ? 'text-emerald-300' : 'text-emerald-700'}`}>
                          EAN atual: {prod.barcode}
                        </span>
                      ) : (
                        <span className={`font-medium font-sans ${isSelected ? 'text-amber-300' : 'text-amber-700'}`}>
                          {prod.isMasterPack ? 'Sem DUN-14 cadastrado' : 'Sem código de barras cadastrado'}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* COLUNA 2: LEITURA DO CÓDIGO E CONFERÊNCIA / GRAVAÇÃO */}
        <section
          ref={capturePanelRef}
          className="lg:col-span-7 space-y-4"
        >
          {!selectedProduct ? (
            <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs">
              <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100 text-slate-500">
                <Barcode size={28} />
              </div>
              <h2 className="text-base font-bold text-slate-900">
                Selecione um produto na lista
              </h2>
              <p className="mx-auto mt-1 max-w-md text-xs text-slate-500 leading-relaxed">
                Localize o produto por código interno ou descrição e toque sobre ele para ler o código de barras pela câmera, coletor Bluetooth/USB ou digitação manual.
              </p>
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-5">
              {/* Produto selecionado em destaque escuro de alto contraste */}
              <div className="rounded-2xl bg-slate-900 text-white p-4 sm:p-5 border border-slate-800 shadow-md flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400 shrink-0" />
                    <p className="text-xs font-extrabold uppercase tracking-wider text-emerald-400">
                      Produto selecionado
                    </p>
                  </div>
                  <h2 className="mt-1.5 text-lg sm:text-xl font-extrabold text-white leading-snug">
                    {selectedProduct.description}
                  </h2>
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs sm:text-sm text-slate-300 font-mono tabular-nums">
                    <span className="rounded-md bg-emerald-500/20 border border-emerald-400/30 px-2 py-0.5 font-bold text-emerald-300">
                      Cód: {selectedProduct.code}
                    </span>
                    {selectedProduct.referenceCode && (
                      <>
                        <span aria-hidden="true" className="text-slate-600">·</span>
                        <span>Ref: {selectedProduct.referenceCode}</span>
                      </>
                    )}
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span>{selectedProduct.unit}</span>
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span className="font-sans text-slate-200">{selectedProduct.family} / {selectedProduct.group}</span>
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span className="font-bold text-white">
                      {formatCurrency(selectedProduct.companySalePrice)}
                    </span>
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span>Estoque: {formatQuantity(selectedProduct.companyAvailableStock)}</span>
                  </div>
                  {selectedProduct.isMasterPack && (
                    <div className="mt-2.5 rounded-xl bg-amber-500/15 border border-amber-400/35 px-3 py-2 text-xs text-amber-200 space-y-0.5">
                      <div className="font-bold text-amber-300">
                        Embalagem Master • {getMasterPackPackagingLabel(selectedProduct.masterPackPackagingType)} ({selectedProduct.masterPackUnits || 1} unidades por embalagem)
                      </div>
                      {(selectedProduct.masterPackAssociatedProductDescription || selectedProduct.masterPackAssociatedProductCode) && (
                        <div className="text-slate-200">
                          Produto unitário:{' '}
                          <strong className="text-white">
                            {selectedProduct.masterPackAssociatedProductCode ? `[${selectedProduct.masterPackAssociatedProductCode}] ` : ''}
                            {selectedProduct.masterPackAssociatedProductDescription || selectedProduct.description}
                          </strong>
                        </div>
                      )}
                      <div className="text-[11px] text-amber-200/90">
                        A leitura abaixo será gravada exclusivamente no campo <strong>DUN-14 (Embalagem Fechada)</strong>, preservando o EAN do produto unitário.
                      </div>
                    </div>
                  )}
                  <div className="mt-2.5 pt-2.5 border-t border-slate-800 text-xs sm:text-sm flex flex-wrap items-center gap-x-4 gap-y-1">
                    {selectedProduct.isMasterPack ? (
                      <>
                        {selectedProduct.masterPackDun14 ? (
                          <span
                            className={`font-mono font-bold ${
                              hasPostSaveSuccess ? 'text-emerald-300' : 'text-amber-300'
                            }`}
                          >
                            DUN-14 atual: {selectedProduct.masterPackDun14}
                          </span>
                        ) : (
                          <span className="text-slate-300">
                            Esta Embalagem Master ainda não possui código DUN-14 cadastrado.
                          </span>
                        )}
                        {selectedProduct.barcode && (
                          <span className="font-mono text-xs text-slate-400">
                            Barras (EAN): {selectedProduct.barcode}
                          </span>
                        )}
                      </>
                    ) : selectedProduct.barcode ? (
                      <span
                        className={`font-mono font-bold ${
                          hasPostSaveSuccess ? 'text-emerald-300' : 'text-amber-300'
                        }`}
                      >
                        Código atual cadastrado: {selectedProduct.barcode}
                      </span>
                    ) : (
                      <span className="text-slate-300">
                        Este produto ainda não possui código de barras cadastrado.
                      </span>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleSearchAnotherProduct}
                  className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-bold text-white transition-colors hover:bg-slate-700 cursor-pointer"
                >
                  <ArrowLeft size={15} />
                  Trocar produto
                </button>
              </div>

              {/* Etapa pós-gravação: exibe sucesso claro com produto atualizado e opção para cadastrar outro produto sem reativar a câmera */}
              {hasPostSaveSuccess && lastSaveFeedback && (
                <div
                  role="status"
                  className={`rounded-2xl border-2 p-4 sm:p-5 space-y-4 ${
                    lastSaveFeedback.type === 'success_cloud'
                      ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
                      : 'border-amber-300 bg-amber-50 text-amber-950'
                  }`}
                >
                  <div className="flex items-start gap-3">
                    <div
                      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
                        lastSaveFeedback.type === 'success_cloud'
                          ? 'bg-emerald-600 text-white'
                          : 'bg-amber-600 text-white'
                      }`}
                    >
                      {lastSaveFeedback.type === 'success_cloud' ? (
                        <CheckCircle2 size={24} />
                      ) : (
                        <CloudOff size={22} />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <h3 className="text-base sm:text-lg font-extrabold tracking-tight">
                        {lastSaveFeedback.title}
                      </h3>
                      <p className="mt-0.5 text-xs sm:text-sm opacity-90">
                        {lastSaveFeedback.detail}
                      </p>
                      {lastSaveFeedback.barcode && (
                        <div className="mt-2.5 rounded-xl border border-emerald-200/80 bg-white px-3.5 py-2.5">
                          <span className="block text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                            {selectedProduct.isMasterPack ? 'DUN-14 associado' : 'Código de barras associado'}
                          </span>
                          <span className="mt-0.5 block font-mono text-xl sm:text-2xl font-extrabold tracking-wider text-slate-950 break-all tabular-nums">
                            {lastSaveFeedback.barcode}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
                    <button
                      type="button"
                      onClick={handleSearchAnotherProduct}
                      className="inline-flex min-h-[52px] w-full sm:flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 text-sm sm:text-base font-extrabold text-white shadow-xs transition-colors hover:bg-emerald-700 cursor-pointer"
                    >
                      <Search size={18} />
                      Pesquisar / Cadastrar Outro Produto
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setLastSaveFeedback(null);
                        setCameraActive(false);
                      }}
                      className="inline-flex min-h-[48px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 text-xs sm:text-sm font-bold text-slate-700 transition-colors hover:bg-slate-50 cursor-pointer"
                    >
                      <RefreshCw size={15} />
                      Alterar código deste produto
                    </button>
                  </div>
                </div>
              )}

              {/* Passo 2: Escolher modo de leitura (ocultado na confirmação via câmera para eliminar rolagem e manter câmera desligada) */}
              {!hasPostSaveSuccess && !isCameraConfirmationStage && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold text-slate-900">
                      2. Capturar Código de Barras
                    </h3>
                    <span className="text-xs text-slate-500">
                      {captureTab === 'camera'
                        ? 'A câmera desliga automaticamente após ler o código'
                        : captureTab === 'leitor_externo'
                        ? 'Compatível com coletor Bluetooth HID e leitor USB'
                        : 'Zeros à esquerda são preservados'}
                    </span>
                  </div>

                  {/* Abas grandes de captura */}
                  <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-slate-100 p-1">
                    <button
                      type="button"
                      onClick={() => setCaptureTab('camera')}
                      className={`flex min-h-[46px] items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-bold transition-colors whitespace-nowrap cursor-pointer ${
                        captureTab === 'camera'
                          ? 'bg-white text-emerald-700 shadow-2xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <Camera size={16} />
                      <span>Câmera</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCaptureTab('leitor_externo');
                        setCameraActive(false);
                      }}
                      className={`flex min-h-[46px] items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-bold transition-colors whitespace-nowrap cursor-pointer ${
                        captureTab === 'leitor_externo'
                          ? 'bg-white text-emerald-700 shadow-2xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <Usb size={16} />
                      <span>Leitor BT/USB</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCaptureTab('manual');
                        setCameraActive(false);
                      }}
                      className={`flex min-h-[46px] items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-bold transition-colors whitespace-nowrap cursor-pointer ${
                        captureTab === 'manual'
                          ? 'bg-white text-emerald-700 shadow-2xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <Keyboard size={16} />
                      <span>Manual</span>
                    </button>
                  </div>

                  {/* A) Câmera do celular */}
                  {captureTab === 'camera' && (
                    <CameraBarcodeScanner
                      active={cameraActive}
                      stopOnDetect={true}
                      paused={isCameraPausedForReview}
                      onActiveChange={(next) => {
                        if (next) setSearchScannerActive(false);
                        setCameraActive(next);
                      }}
                      onDetected={handleCameraDetected}
                    />
                  )}

                  {/* B) Leitor externo (Bluetooth HID / USB) */}
                  {captureTab === 'leitor_externo' && (
                    <form
                      onSubmit={handleExternalSubmit}
                      className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3"
                    >
                      <div className="flex items-start gap-2.5">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700">
                          <Usb size={18} />
                        </div>
                        <div className="text-xs text-slate-600">
                          <p className="font-bold text-slate-900">
                            Pronto para coletor Bluetooth ou leitor USB
                          </p>
                          <p className="mt-0.5">
                            Aponte o leitor para a etiqueta e pressione o gatilho. O código será capturado automaticamente ao receber Enter/Tab, preservando zeros à esquerda.
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          ref={externalInputRef}
                          type="text"
                          inputMode="text"
                          autoComplete="off"
                          spellCheck={false}
                          value={externalBufferInput}
                          onChange={(e) => setExternalBufferInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Tab' && externalBufferInput.trim().length >= 3) {
                              e.preventDefault();
                              handleExternalSubmit();
                            }
                          }}
                          placeholder="Aguardando leitura do coletor Bluetooth / USB..."
                          className="min-h-[52px] flex-1 rounded-xl border border-slate-300 bg-white px-4 font-mono text-base font-bold tracking-wide text-slate-900 placeholder:font-sans placeholder:text-sm placeholder:font-normal placeholder:text-slate-400 focus:border-emerald-500 focus:outline-hidden tabular-nums"
                        />
                        <button
                          type="submit"
                          disabled={!externalBufferInput.trim()}
                          className="min-h-[52px] rounded-xl bg-slate-900 px-5 text-xs font-bold text-white transition-colors hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                        >
                          Capturar
                        </button>
                      </div>
                    </form>
                  )}

                  {/* C) Digitação manual (preservando zeros à esquerda) */}
                  {captureTab === 'manual' && (
                    <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-slate-700">
                          Digite o código exatamente como impresso (zeros à esquerda são preservados)
                        </p>
                        <div className="flex items-center gap-1 rounded-lg bg-slate-200/80 p-0.5">
                          <button
                            type="button"
                            onClick={() => setManualInputMode('numeric')}
                            className={`min-h-[34px] rounded-md px-2.5 text-xs font-bold transition-colors cursor-pointer ${
                              manualInputMode === 'numeric'
                                ? 'bg-white text-slate-900 shadow-2xs'
                                : 'text-slate-600'
                            }`}
                          >
                            123 Numérico
                          </button>
                          <button
                            type="button"
                            onClick={() => setManualInputMode('text')}
                            className={`min-h-[34px] rounded-md px-2.5 text-xs font-bold transition-colors cursor-pointer ${
                              manualInputMode === 'text'
                                ? 'bg-white text-slate-900 shadow-2xs'
                                : 'text-slate-600'
                            }`}
                          >
                            ABC Code 128
                          </button>
                        </div>
                      </div>

                      <div className="relative">
                        <input
                          ref={manualInputRef}
                          type="text"
                          inputMode={manualInputMode}
                          autoComplete="off"
                          spellCheck={false}
                          value={capturedBarcode}
                          onChange={(e) => {
                            setCapturedBarcode(e.target.value);
                            setCaptureSource('manual');
                            setDetectedFormatHint('');
                            setConfirmOverwrite(false);
                            setAllowCustomCode128(false);
                            setLastSaveFeedback(null);
                          }}
                          placeholder="Ex.: 0789123456789 ou 7891000100103"
                          className="min-h-[54px] w-full rounded-xl border border-slate-300 bg-white px-4 pr-20 font-mono text-lg font-bold tracking-wider text-slate-900 placeholder:font-sans placeholder:text-sm placeholder:font-normal placeholder:tracking-normal placeholder:text-slate-400 focus:border-emerald-500 focus:outline-hidden tabular-nums"
                        />
                        <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 font-mono text-xs font-semibold text-slate-400 tabular-nums">
                          {normalizeBarcodeInput(capturedBarcode).length} car.
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Passo 3: Tela de Confirmação — CÓDIGO DE BARRAS IDENTIFICADO (câmera desligada) */}
              {hasPendingCapture && assignmentCheck && (
                <div
                  ref={confirmationSectionRef}
                  className={`scroll-mt-4 space-y-4 ${
                    isCameraConfirmationStage ? '' : 'border-t border-slate-200 pt-4'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 size={20} className="shrink-0 text-emerald-600" />
                      <h3 className="text-sm sm:text-base font-extrabold tracking-tight text-slate-900">
                        CÓDIGO DE BARRAS IDENTIFICADO
                      </h3>
                    </div>

                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-700">
                      {captureSource === 'camera' ? (
                        <>
                          <CameraOff size={14} className="text-slate-600" />
                          Câmera desligada
                        </>
                      ) : captureSource === 'leitor_externo' ? (
                        <>
                          <Usb size={14} className="text-emerald-700" />
                          Leitor BT/USB
                        </>
                      ) : (
                        <>
                          <Keyboard size={14} className="text-slate-600" />
                          Digitação manual
                        </>
                      )}
                    </span>
                  </div>

                  {/* Card destacado com produto e código completo em fonte grande para conferência rápida no celular */}
                  <div className="rounded-2xl border-2 border-emerald-200 bg-emerald-50/50 p-4 sm:p-5 space-y-3">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                        Produto selecionado
                      </span>
                      <span className="text-sm sm:text-base font-bold text-slate-900">
                        [{selectedProduct.code}] {selectedProduct.description}
                      </span>
                    </div>

                    <div className="rounded-xl border border-emerald-200 bg-white p-3.5 sm:p-4 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                        <span className="font-semibold uppercase tracking-wide">
                          {selectedProduct.isMasterPack
                            ? 'Código DUN-14 capturado'
                            : 'Código capturado'}
                        </span>
                        <span className="font-mono font-bold text-emerald-700 tabular-nums">
                          {effectiveTargetField === 'masterPackDun14'
                            ? 'DUN-14'
                            : assignmentCheck.validation.format !== 'INVALIDO'
                            ? assignmentCheck.validation.format
                            : detectedFormatHint
                            ? detectedFormatHint.replace(/_/g, '-')
                            : assignmentCheck.validation.format}
                          {' · '}
                          {(assignmentCheck.validation.normalized || capturedBarcode).length} dígitos/car.
                        </span>
                      </div>
                      <p className="font-mono text-2xl sm:text-3xl font-extrabold tracking-wider text-slate-950 break-all tabular-nums select-all">
                        {assignmentCheck.validation.normalized || capturedBarcode}
                      </p>
                    </div>
                  </div>

                  {/* Erro de salvamento (preserva o código capturado para nova tentativa) */}
                  {lastSaveFeedback?.type === 'error' && (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-xl border border-rose-300 bg-rose-50 p-4 text-rose-950"
                    >
                      <AlertTriangle size={20} className="mt-0.5 shrink-0 text-rose-600" />
                      <div className="text-xs leading-relaxed">
                        <p className="font-bold text-sm text-rose-800">{lastSaveFeedback.title}</p>
                        <p className="mt-0.5">{lastSaveFeedback.detail}</p>
                        <p className="mt-1 font-semibold text-rose-700">
                          O código capturado foi mantido acima para você tentar salvar novamente.
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Avisos e bloqueios de validação / duplicidade */}
                  {assignmentCheck.status === 'invalid' && (
                    <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-rose-900 space-y-2.5">
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle size={18} className="mt-0.5 shrink-0 text-rose-600" />
                        <div className="text-xs leading-relaxed">
                          <p className="font-bold">Código inválido para gravação</p>
                          <p className="mt-0.5">{assignmentCheck.message}</p>
                        </div>
                      </div>

                      {assignmentCheck.validation.canAcceptAsCustomCode128 && (
                        <label className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-white/80 p-3 text-xs text-slate-800 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allowCustomCode128}
                            onChange={(e) => setAllowCustomCode128(e.target.checked)}
                            className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-emerald-600 cursor-pointer"
                          />
                          <span>
                            Este rótulo usa um código interno personalizado (Code 128) sem dígito verificador EAN/UPC. Aceitar mesmo assim.
                          </span>
                        </label>
                      )}
                    </div>
                  )}

                  {assignmentCheck.status === 'already_assigned_same_product' && (
                    <div className="flex items-start gap-2.5 rounded-xl border border-sky-200 bg-sky-50 p-4 text-sky-900">
                      <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-sky-600" />
                      <div className="text-xs leading-relaxed">
                        <p className="font-bold">Código já cadastrado neste produto</p>
                        <p className="mt-0.5">{assignmentCheck.message}</p>
                      </div>
                    </div>
                  )}

                  {assignmentCheck.status === 'conflict_other_product' && (
                    <div className="rounded-xl border border-rose-300 bg-rose-50 p-4 text-rose-950 space-y-2">
                      <div className="flex items-start gap-2.5">
                        <ShieldAlert size={20} className="mt-0.5 shrink-0 text-rose-600" />
                        <div className="text-xs leading-relaxed">
                          <p className="font-bold text-sm text-rose-800">
                            Duplicidade detectada — gravação bloqueada
                          </p>
                          <p className="mt-1">{assignmentCheck.message}</p>
                          {assignmentCheck.conflictProduct && (
                            <div className="mt-2 space-y-2">
                              <p className="font-mono text-xs text-rose-800">
                                Conflito com: <strong>{assignmentCheck.conflictProduct.code}</strong> ·{' '}
                                {assignmentCheck.conflictProduct.description} (
                                {assignmentCheck.conflictProduct.status})
                              </p>
                              <button
                                type="button"
                                onClick={() => {
                                  const conflict = assignmentCheck.conflictProduct;
                                  if (!conflict) return;
                                  setFilterMode('all');
                                  setSearchQuery(conflict.barcode || conflict.code);
                                  handleSelectProduct(conflict);
                                }}
                                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-bold text-rose-800 hover:bg-rose-100/60 cursor-pointer"
                              >
                                <Search size={14} />
                                Abrir produto com este código
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {assignmentCheck.status === 'will_replace_existing' && (
                    <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-950 space-y-3">
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle size={18} className="mt-0.5 shrink-0 text-amber-600" />
                        <div className="text-xs leading-relaxed">
                          <p className="font-bold text-sm">
                            Este produto já possui código de barras cadastrado
                          </p>
                          <p className="mt-1">
                            Código atual:{' '}
                            <strong className="font-mono">{assignmentCheck.existingProductBarcode}</strong>
                            {' → '}
                            Novo código:{' '}
                            <strong className="font-mono">{assignmentCheck.validation.normalized}</strong>
                          </p>
                        </div>
                      </div>

                      <label className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-white p-3 text-xs font-semibold text-slate-800 cursor-pointer min-h-[44px]">
                        <input
                          type="checkbox"
                          checked={confirmOverwrite}
                          onChange={(e) => setConfirmOverwrite(e.target.checked)}
                          className="mt-0.5 h-5 w-5 rounded border-slate-300 accent-amber-600 cursor-pointer"
                        />
                        <span>
                          Confirmo que conferi o produto e desejo substituir o código de barras atual.
                        </span>
                      </label>
                    </div>
                  )}

                  {assignmentCheck.status === 'ready_to_save' && (
                    <div className="flex items-start gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-emerald-900">
                      <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald-600" />
                      <div className="text-xs leading-relaxed">
                        <p className="font-bold">Confira o código acima e confirme para salvar</p>
                        <p className="mt-0.5">
                          {assignmentCheck.validation.warning || assignmentCheck.message}
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Botões de confirmação imediatos (botão principal primeiro no celular, acessível sem rolagem) */}
                  <div className="flex flex-col gap-2.5 sm:flex-row-reverse sm:items-center sm:justify-between">
                    <button
                      type="button"
                      onClick={handleSaveBarcode}
                      disabled={!canConfirmSave}
                      className="inline-flex min-h-[54px] w-full sm:flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 text-sm sm:text-base font-extrabold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:bg-slate-300 disabled:text-slate-500 disabled:cursor-not-allowed cursor-pointer"
                    >
                      {isSaving ? (
                        <>
                          <Loader2 size={18} className="animate-spin" />
                          Salvando e confirmando...
                        </>
                      ) : (
                        <>
                          <CheckCircle2 size={18} />
                          {assignmentCheck.status === 'will_replace_existing'
                            ? 'CONFIRMAR SUBSTITUIÇÃO'
                            : 'CONFIRMAR E SALVAR CÓDIGO'}
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={handleRescan}
                      disabled={isSaving}
                      className="inline-flex min-h-[50px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-5 text-sm font-bold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw size={16} />
                      LER NOVAMENTE
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Histórico recente desta sessão de cadastro contínuo */}
          {sessionHistory.length > 0 && (
            <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-slate-800">
                  Cadastros realizados nesta sessão ({sessionHistory.length})
                </h3>
                <span className="text-xs text-slate-400">
                  Disponíveis imediatamente no PDV, Pedidos e Venda Mobile
                </span>
              </div>

              <div className="divide-y divide-slate-100">
                {sessionHistory.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-col gap-1 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-bold text-slate-900 truncate">
                        [{item.productCode}] {item.productDescription}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500 font-mono tabular-nums">
                        {item.barcode} · {item.format} · {item.savedAt}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-semibold shrink-0 ${
                        item.syncState === 'confirmed'
                          ? 'text-emerald-700'
                          : 'text-amber-700'
                      }`}
                    >
                      {item.syncState === 'confirmed'
                        ? 'Confirmado na nuvem'
                        : 'Salvo localmente'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
