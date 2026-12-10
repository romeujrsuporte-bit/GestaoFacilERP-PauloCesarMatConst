import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Barcode,
  Camera,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Edit2,
  Eye,
  History,
  Info,
  Loader2,
  Lock,
  Minus,
  Package,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanBarcode,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Warehouse,
  X,
  XCircle,
} from 'lucide-react';
import {
  InventoryCount,
  InventoryCountItem,
  InventoryScanAdjustmentMode,
  InventoryScanConflictResolution,
  InventoryScanDuplicateAction,
  InventoryScanStatus,
  Product,
  ProductStockBalance,
  StockMovement,
} from '../../types';
import { Database } from '../../services/db';
import { FirebaseSyncService } from '../../services/firebaseSync';
import { StockEngine } from '../../services/stockEngine';
import { toast } from '../../services/toast';
import { normalizeBarcodeInput } from '../../services/barcodeScanService';
import { getMasterPackPackagingLabel } from '../../services/masterPackDunService';
import {
  InventoryScanConcurrentConflict,
  InventoryScanProductLookupResult,
  InventoryScanSearchProductItem,
  InventoryScanService,
  buildInventoryReviewSummary,
  canUserAccessInventoryScan,
  computeExpectedStock,
  findProductByBarcodeForInventory,
  getAdjustmentModeLabel,
  getEffectiveScanStatus,
  getScanStatusLabel,
  resolveDuplicateQuantity,
  roundInventoryQty,
  searchProductsForInventory,
} from '../../services/inventoryScanService';
import { CameraBarcodeScanner, CameraScanResult } from './CameraBarcodeScanner';

type ActiveScreen = 'sessions' | 'counting' | 'review' | 'history';
type ProductListFilter = 'all' | 'pending' | 'counted';

function formatDateTime(iso?: string): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function formatQty(value: number | undefined): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return '0';
  return Number.isInteger(num)
    ? String(num)
    : num.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
}

function formatSignedDelta(delta: number): string {
  if (Math.abs(delta) < 0.0001) return '0';
  const prefix = delta > 0 ? '+' : '';
  return `${prefix}${formatQty(delta)}`;
}

function getMovementTypeLabel(type: StockMovement['type']): string {
  switch (type) {
    case 'saida_venda':
      return 'Venda';
    case 'entrada_compra':
      return 'Compra';
    case 'devolucao':
      return 'Devolução';
    case 'transferencia_entrada':
    case 'transferencia_empresa_entrada':
      return 'Transferência (Entrada)';
    case 'transferencia_saida':
    case 'transferencia_empresa_saida':
      return 'Transferência (Saída)';
    case 'ajuste_inventario':
      return 'Ajuste de Inventário';
    case 'entrada_producao':
      return 'Produção (Entrada)';
    case 'consumo_producao':
      return 'Produção (Consumo)';
    case 'perda_avaria':
      return 'Perda / Avaria';
    default:
      return type;
  }
}

function getStatusBadgeClass(status: InventoryScanStatus): string {
  switch (status) {
    case 'em_andamento':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'aguardando_confirmacao':
      return 'bg-amber-50 text-amber-800 border-amber-300';
    case 'aplicado':
      return 'bg-slate-900 text-emerald-300 border-slate-800';
    case 'cancelado':
      return 'bg-slate-100 text-slate-600 border-slate-200';
  }
}

function getModeBadgeClass(mode?: InventoryScanAdjustmentMode): string {
  switch (mode) {
    case 'adicionar':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200';
    case 'diminuir':
      return 'bg-rose-50 text-rose-800 border-rose-200';
    case 'substituir':
    default:
      return 'bg-slate-100 text-slate-800 border-slate-300';
  }
}

export const InventoryScanView: React.FC = () => {
  const [dbState, setDbState] = useState(() => Database.getState());
  const currentCompany = Database.getCurrentCompany();
  const currentUser = Database.getCurrentUser();
  const hasAccess = canUserAccessInventoryScan(currentUser);

  // Navegação interna
  const [screen, setScreen] = useState<ActiveScreen>('sessions');
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);

  // Filtros da tela inicial
  const [statusFilter, setStatusFilter] = useState<'todos' | InventoryScanStatus>('todos');
  const [sessionSearch, setSessionSearch] = useState('');

  // Modal Novo Inventário
  const [isNewModalOpen, setIsNewModalOpen] = useState(false);
  const [newLocationId, setNewLocationId] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newNotes, setNewNotes] = useState('');

  // Modal Cancelar Sessão
  const [cancelTargetId, setCancelTargetId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  // Contagem ativa: busca unificada (descrição / código interno / código de barras) + câmera + leitor externo
  const searchSectionRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const countPanelRef = useRef<HTMLElement | null>(null);
  const qtyInputRef = useRef<HTMLInputElement | null>(null);
  const wedgeBufferRef = useRef<string>('');
  const wedgeLastKeyAtRef = useRef<number>(0);

  const [searchQuery, setSearchQuery] = useState('');
  const [productFilter, setProductFilter] = useState<ProductListFilter>('all');
  const [cameraActive, setCameraActive] = useState(false);
  const [notFoundBarcode, setNotFoundBarcode] = useState<string | null>(null);
  const [lastCountFeedback, setLastCountFeedback] = useState<{
    productName: string;
    countedQty: number;
    unit: string;
    mode: InventoryScanAdjustmentMode;
    expectedAfter: number;
  } | null>(null);

  // Produto identificado/selecionado para registrar quantidade física
  const [identifiedLookup, setIdentifiedLookup] = useState<InventoryScanProductLookupResult | null>(
    null
  );
  const [qtyInputStr, setQtyInputStr] = useState('');
  const [selectedMode, setSelectedMode] = useState<InventoryScanAdjustmentMode>('substituir');
  const [itemReason, setItemReason] = useState('');

  // Modal de duplicidade (produto já bipado na sessão)
  const [duplicateTarget, setDuplicateTarget] = useState<{
    item: InventoryCountItem;
    product: Product;
    currentStock: number;
  } | null>(null);
  const [duplicateNewQtyStr, setDuplicateNewQtyStr] = useState('1');

  // Lista de contados: busca, edição e detalhes
  const [itemsSearch, setItemsSearch] = useState('');
  const [editingItem, setEditingItem] = useState<InventoryCountItem | null>(null);
  const [editQtyStr, setEditQtyStr] = useState('');
  const [editMode, setEditMode] = useState<InventoryScanAdjustmentMode>('substituir');
  const [editReason, setEditReason] = useState('');
  const [detailItem, setDetailItem] = useState<InventoryCountItem | null>(null);

  // Revisão, conflitos do servidor e confirmação final
  const [serverBalancesOverride, setServerBalancesOverride] = useState<ProductStockBalance[] | null>(
    null
  );
  const [serverMovementsOverride, setServerMovementsOverride] = useState<StockMovement[] | null>(
    null
  );
  const [applyErrorBanner, setApplyErrorBanner] = useState<string | null>(null);
  const [isConfirmApplyModalOpen, setIsConfirmApplyModalOpen] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const applyLockRef = useRef(false);

  // Assina atualizações do Database
  useEffect(() => {
    const unsub = Database.subscribe(() => {
      setDbState({ ...Database.getState() });
    });
    return unsub;
  }, []);

  // Quando muda a empresa ativa, volta para lista se a sessão ativa pertencer a outra empresa
  useEffect(() => {
    if (!activeSessionId) return;
    const sess = InventoryScanService.getSessionById(activeSessionId);
    if (!sess || sess.companyId !== currentCompany.id) {
      setActiveSessionId(null);
      setScreen('sessions');
      setCameraActive(false);
      setIdentifiedLookup(null);
      setDuplicateTarget(null);
    }
  }, [currentCompany.id, activeSessionId]);

  const companyLocations = useMemo(() => {
    return (dbState.stockLocations || []).filter(
      (l) => l.companyId === currentCompany.id && l.status !== 'inativo'
    );
  }, [dbState.stockLocations, currentCompany.id]);

  const sessions = useMemo(() => {
    return InventoryScanService.listSessions(currentCompany.id);
  }, [dbState.inventoryCounts, currentCompany.id]);

  const activeSession = useMemo(() => {
    if (!activeSessionId) return null;
    return sessions.find((s) => s.id === activeSessionId) || null;
  }, [sessions, activeSessionId]);

  const sessionStats = useMemo(() => {
    let emAndamento = 0;
    let aguardando = 0;
    let aplicados = 0;
    for (const s of sessions) {
      const st = getEffectiveScanStatus(s);
      if (st === 'em_andamento') emAndamento += 1;
      else if (st === 'aguardando_confirmacao') aguardando += 1;
      else if (st === 'aplicado') aplicados += 1;
    }
    return { total: sessions.length, emAndamento, aguardando, aplicados };
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    return sessions.filter((s) => {
      const st = getEffectiveScanStatus(s);
      if (statusFilter !== 'todos' && st !== statusFilter) return false;
      if (!q) return true;
      return (
        String(s.code || s.id).toLowerCase().includes(q) ||
        String(s.title || '').toLowerCase().includes(q) ||
        String(s.locationName || '').toLowerCase().includes(q) ||
        String(s.userName || '').toLowerCase().includes(q)
      );
    });
  }, [sessions, statusFilter, sessionSearch]);

  // Busca unificada de produtos (descrição, código interno, referência, EAN, DUN-14)
  const catalogCounts = useMemo(() => {
    const totalActive = (dbState.products || []).filter((p) => p.status !== 'inativo').length;
    const countedCount = activeSession?.items.length || 0;
    const pendingCount = Math.max(0, totalActive - countedCount);
    return { totalActive, countedCount, pendingCount };
  }, [dbState.products, activeSession]);

  const searchResults = useMemo(() => {
    if (!activeSession) return [];
    return searchProductsForInventory({
      query: searchQuery,
      products: dbState.products || [],
      balances: dbState.stockBalances || [],
      locationId: activeSession.locationId,
      sessionItems: activeSession.items,
      filterMode: productFilter,
      limit: 80,
    });
  }, [
    activeSession,
    searchQuery,
    dbState.products,
    dbState.stockBalances,
    productFilter,
  ]);

  const reviewSummary = useMemo(() => {
    if (!activeSession) return null;
    const effectiveBalances = serverBalancesOverride || dbState.stockBalances || [];
    const effectiveMovements = serverMovementsOverride || dbState.stockMovements || [];
    return buildInventoryReviewSummary(
      activeSession,
      effectiveBalances,
      effectiveMovements,
      dbState.products || []
    );
  }, [
    activeSession,
    serverBalancesOverride,
    serverMovementsOverride,
    dbState.stockBalances,
    dbState.stockMovements,
    dbState.products,
  ]);

  const syncDraftInBackground = (session: InventoryCount) => {
    FirebaseSyncService.commitInventoryScanSessionDraft({ session }).catch(() => {
      // rascunho permanece salvo localmente
    });
  };

  const focusSearchField = useCallback((shouldScroll = false) => {
    window.setTimeout(() => {
      if (shouldScroll && searchSectionRef.current) {
        searchSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      searchInputRef.current?.focus();
    }, 70);
  }, []);

  const scrollToCountPanelMobile = useCallback(() => {
    window.setTimeout(() => {
      if (window.innerWidth < 1024 && countPanelRef.current) {
        countPanelRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      qtyInputRef.current?.focus();
      qtyInputRef.current?.select();
    }, 70);
  }, []);

  // Seleciona um produto (vindo de leitura de código de barras ou toque na lista de busca)
  const openProductForCounting = useCallback(
    (lookup: InventoryScanProductLookupResult) => {
      if (!activeSession) return;
      setCameraActive(false);
      setNotFoundBarcode(null);
      setLastCountFeedback(null);

      // Verifica se já foi contado nesta sessão (Regra 2.5 — modal obrigatório de duplicidade)
      const existingItem = activeSession.items.find((i) => i.productId === lookup.product.id);
      if (existingItem) {
        setIdentifiedLookup(null);
        setDuplicateTarget({
          item: existingItem,
          product: lookup.product,
          currentStock: lookup.currentStock,
        });
        setDuplicateNewQtyStr('1');
        return;
      }

      setIdentifiedLookup(lookup);
      setQtyInputStr('');
      setItemReason('');
      scrollToCountPanelMobile();
    },
    [activeSession, scrollToCountPanelMobile]
  );

  // Processa código lido pela câmera ou leitor USB/Bluetooth (keyboard wedge)
  const processBarcodeRead = useCallback(
    (rawCode: string, fromCameraOrScanner: boolean) => {
      if (!activeSession) return;
      const cleaned = normalizeBarcodeInput(rawCode);
      if (!cleaned) return;

      setNotFoundBarcode(null);
      const lookup = findProductByBarcodeForInventory(
        cleaned,
        dbState.products || [],
        dbState.stockBalances || [],
        activeSession.locationId
      );

      if (lookup) {
        setSearchQuery('');
        openProductForCounting(lookup);
        return;
      }

      // Se não encontrou por código de barras, verifica se o usuário digitou um código interno exato ou termo de busca
      if (!fromCameraOrScanner) {
        const matches = searchProductsForInventory({
          query: cleaned,
          products: dbState.products || [],
          balances: dbState.stockBalances || [],
          locationId: activeSession.locationId,
          sessionItems: activeSession.items,
          filterMode: 'all',
          limit: 5,
        });

        const upper = cleaned.toUpperCase();
        const exactInternal = matches.find(
          (m) =>
            String(m.product.code || '').trim().toUpperCase() === upper ||
            String(m.product.referenceCode || '').trim().toUpperCase() === upper
        );

        if (exactInternal) {
          setSearchQuery('');
          openProductForCounting({
            product: exactInternal.product,
            matchedCode: exactInternal.product.barcode || exactInternal.product.code,
            matchedField: 'code',
            currentStock: exactInternal.currentStock,
            balanceUpdatedAt: exactInternal.balanceUpdatedAt,
          });
          return;
        }

        // Se digitou apenas 1 resultado único na busca textual, abre direto ao pressionar Enter
        if (matches.length === 1 && !/^\d{7,}$/.test(cleaned)) {
          setSearchQuery('');
          openProductForCounting({
            product: matches[0].product,
            matchedCode: matches[0].product.barcode || matches[0].product.code,
            matchedField: 'manual_select',
            currentStock: matches[0].currentStock,
            balanceUpdatedAt: matches[0].balanceUpdatedAt,
          });
          return;
        }

        // Se há vários resultados de busca textual, mantém a lista visível para toque
        if (matches.length > 1) {
          return;
        }
      }

      // Código de barras / código não encontrado no catálogo oficial
      setIdentifiedLookup(null);
      setNotFoundBarcode(cleaned);
      if (fromCameraOrScanner) {
        setSearchQuery('');
      }
      toast.error(
        `Código "${cleaned}" não encontrado no cadastro de produtos.`,
        'Produto Não Cadastrado'
      );
      focusSearchField(false);
    },
    [
      activeSession,
      dbState.products,
      dbState.stockBalances,
      openProductForCounting,
      focusSearchField,
    ]
  );

  // Captura global de leitor Bluetooth/USB (keyboard wedge) na tela de contagem
  useEffect(() => {
    if (screen !== 'counting' || !activeSession || duplicateTarget || editingItem) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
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
          processBarcodeRead(buffered, true);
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
  }, [screen, activeSession, duplicateTarget, editingItem, processBarcodeRead]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim()) return;
    processBarcodeRead(searchQuery, false);
  };

  const handleCameraDetected = useCallback(
    (result: CameraScanResult) => {
      setCameraActive(false);
      processBarcodeRead(result.rawValue, true);
    },
    [processBarcodeRead]
  );

  const handleSelectProductFromList = (item: InventoryScanSearchProductItem) => {
    openProductForCounting({
      product: item.product,
      matchedCode: item.product.barcode || item.product.masterPackDun14 || item.product.code,
      matchedField: 'manual_select',
      currentStock: item.currentStock,
      balanceUpdatedAt: item.balanceUpdatedAt,
    });
  };

  // Abrir modal Novo Inventário
  const handleOpenNewModal = () => {
    const defaultLoc = companyLocations[0] || null;
    setNewLocationId(defaultLoc?.id || '');
    setNewTitle('');
    setNewNotes('');
    setIsNewModalOpen(true);
  };

  const handleCreateSession = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLocationId) {
      toast.warning('Selecione um depósito/local de estoque para iniciar o inventário.');
      return;
    }
    const res = InventoryScanService.createSession({
      companyId: currentCompany.id,
      locationId: newLocationId,
      title: newTitle,
      notes: newNotes,
    });
    if (!res.ok || !res.data) {
      toast.error(res.message, 'Erro ao Abrir Inventário');
      return;
    }
    syncDraftInBackground(res.data);
    setIsNewModalOpen(false);
    setActiveSessionId(res.data.id);
    setIdentifiedLookup(null);
    setDuplicateTarget(null);
    setNotFoundBarcode(null);
    setLastCountFeedback(null);
    setSearchQuery('');
    setProductFilter('all');
    setServerBalancesOverride(null);
    setServerMovementsOverride(null);
    setApplyErrorBanner(null);
    setScreen('counting');
    toast.success(`Sessão ${res.data.code} aberta! Pronto para contar.`, 'Inventário Aberto');
    focusSearchField(false);
  };

  const handleResumeSession = (session: InventoryCount) => {
    const st = getEffectiveScanStatus(session);
    setActiveSessionId(session.id);
    setIdentifiedLookup(null);
    setDuplicateTarget(null);
    setNotFoundBarcode(null);
    setLastCountFeedback(null);
    setSearchQuery('');
    setServerBalancesOverride(null);
    setServerMovementsOverride(null);
    setApplyErrorBanner(null);
    if (st === 'aplicado' || st === 'cancelado') {
      setScreen('history');
    } else {
      setScreen('counting');
      focusSearchField(false);
    }
  };

  const handleOpenReview = (session: InventoryCount) => {
    if (!session.items || session.items.length === 0) {
      toast.warning('Registre ao menos um produto antes de avançar para a revisão final.');
      return;
    }
    setCameraActive(false);
    setIdentifiedLookup(null);
    setDuplicateTarget(null);
    setApplyErrorBanner(null);
    setServerBalancesOverride(null);
    setServerMovementsOverride(null);
    const updated = InventoryScanService.setSessionStatus(session.id, 'aguardando_confirmacao');
    if (updated.ok && updated.data) {
      syncDraftInBackground(updated.data);
    }
    setActiveSessionId(session.id);
    setScreen('review');
  };

  const handleReturnToCounting = () => {
    if (activeSession) {
      const updated = InventoryScanService.setSessionStatus(activeSession.id, 'em_andamento');
      if (updated.ok && updated.data) {
        syncDraftInBackground(updated.data);
      }
    }
    setApplyErrorBanner(null);
    setServerBalancesOverride(null);
    setServerMovementsOverride(null);
    setScreen('counting');
    focusSearchField(false);
  };

  // Registrar contagem física do produto identificado
  const handleConfirmNewItemCount = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!activeSession || !identifiedLookup) return;

    const trimmed = qtyInputStr.trim();
    if (!trimmed) {
      toast.warning('Informe a quantidade encontrada na contagem física.');
      qtyInputRef.current?.focus();
      return;
    }

    const parsedQty = Number(trimmed.replace(',', '.'));
    if (!Number.isFinite(parsedQty) || parsedQty < 0) {
      toast.warning('Informe uma quantidade numérica válida.');
      return;
    }

    const res = InventoryScanService.registerNewScannedItem({
      sessionId: activeSession.id,
      productId: identifiedLookup.product.id,
      matchedBarcode: identifiedLookup.matchedCode,
      countedQuantity: parsedQty,
      adjustmentMode: selectedMode,
      reason: itemReason,
    });

    if (!res.ok || !res.data) {
      toast.error(res.message, 'Não foi possível registrar');
      return;
    }

    const calc = computeExpectedStock(identifiedLookup.currentStock, parsedQty, selectedMode);
    syncDraftInBackground(res.data);
    setLastCountFeedback({
      productName: identifiedLookup.product.description,
      countedQty: parsedQty,
      unit: identifiedLookup.product.unit || 'UN',
      mode: selectedMode,
      expectedAfter: calc.expectedStockAfter,
    });
    toast.success(
      `${identifiedLookup.product.description}: ${formatQty(parsedQty)} (${getAdjustmentModeLabel(
        selectedMode
      )})`,
      'Contagem Registrada'
    );
    setIdentifiedLookup(null);
    setQtyInputStr('');
    setItemReason('');
    focusSearchField(true);
  };

  // Resolver duplicidade no modal obrigatório
  const handleDuplicateDecision = (action: InventoryScanDuplicateAction) => {
    if (!activeSession || !duplicateTarget) return;
    const incomingQty = Number(duplicateNewQtyStr.replace(',', '.'));
    const res = InventoryScanService.resolveDuplicateScannedItem({
      sessionId: activeSession.id,
      productId: duplicateTarget.item.productId,
      newQuantity: incomingQty,
      action,
    });

    if (!res.ok || !res.data) {
      toast.error(res.message, 'Operação Bloqueada');
      return;
    }

    syncDraftInBackground(res.data);
    toast.success(res.message, 'Contagem Atualizada');
    setDuplicateTarget(null);
    setDuplicateNewQtyStr('1');
    focusSearchField(false);
  };

  // Editar item já contado
  const openEditItemModal = (item: InventoryCountItem) => {
    setEditingItem(item);
    setEditQtyStr(String(item.countedQuantity));
    setEditMode(item.adjustmentMode || 'substituir');
    setEditReason(item.reason || '');
  };

  const handleSaveEditedItem = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeSession || !editingItem) return;
    const parsedQty = Number(editQtyStr.replace(',', '.'));
    const res = InventoryScanService.updateItem({
      sessionId: activeSession.id,
      productId: editingItem.productId,
      countedQuantity: parsedQty,
      adjustmentMode: editMode,
      reason: editReason,
    });
    if (!res.ok || !res.data) {
      toast.error(res.message, 'Erro ao Atualizar');
      return;
    }
    syncDraftInBackground(res.data);
    toast.success('Item atualizado na contagem.');
    setEditingItem(null);
  };

  const handleRemoveItem = (item: InventoryCountItem) => {
    if (!activeSession) return;
    const res = InventoryScanService.removeItem(activeSession.id, item.productId);
    if (!res.ok || !res.data) {
      toast.error(res.message);
      return;
    }
    syncDraftInBackground(res.data);
    toast.info(`"${item.description}" removido da lista de contagem.`);
  };

  const handleResolveSingleConflict = (
    productId: string,
    resolution: InventoryScanConflictResolution
  ) => {
    if (!activeSession) return;
    const res = InventoryScanService.resolveConcurrentConflicts({
      sessionId: activeSession.id,
      resolutions: { [productId]: resolution },
      liveBalancesOverride: serverBalancesOverride || undefined,
      liveMovementsOverride: serverMovementsOverride || undefined,
    });
    if (!res.ok || !res.data) {
      toast.error(res.message);
      return;
    }
    syncDraftInBackground(res.data);
    setApplyErrorBanner(null);
    toast.success('Conciliação registrada para o item.');
  };

  const handleResolveAllConflictsRecommended = () => {
    if (!activeSession || !reviewSummary) return;
    const resolutions: Record<string, InventoryScanConflictResolution> = {};
    for (const c of reviewSummary.conflicts) {
      resolutions[c.productId] = c.recommendedResolution;
    }
    const res = InventoryScanService.resolveConcurrentConflicts({
      sessionId: activeSession.id,
      resolutions,
      liveBalancesOverride: serverBalancesOverride || undefined,
      liveMovementsOverride: serverMovementsOverride || undefined,
    });
    if (!res.ok || !res.data) {
      toast.error(res.message);
      return;
    }
    syncDraftInBackground(res.data);
    setApplyErrorBanner(null);
    toast.success('Conciliação recomendada aplicada a todos os itens.');
  };

  const handleConfirmCancelSession = () => {
    if (!cancelTargetId) return;
    const res = InventoryScanService.cancelSession(cancelTargetId, cancelReason);
    if (!res.ok || !res.data) {
      toast.error(res.message);
      return;
    }
    syncDraftInBackground(res.data);
    toast.info(res.message, 'Inventário Cancelado');
    if (activeSessionId === cancelTargetId) {
      setScreen('history');
    }
    setCancelTargetId(null);
    setCancelReason('');
  };

  const handleConfirmApplyInventory = async () => {
    if (!activeSession || applyLockRef.current) return;
    applyLockRef.current = true;
    setIsApplying(true);
    setApplyErrorBanner(null);

    try {
      const latestSession = InventoryScanService.getSessionById(activeSession.id) || activeSession;
      const result = await FirebaseSyncService.commitInventoryScanApplication({
        session: latestSession,
      });

      if (!result.ok) {
        setIsConfirmApplyModalOpen(false);
        setApplyErrorBanner(result.message);

        if (result.code === 'CONCURRENT_CONFLICT') {
          if (result.serverBalances) setServerBalancesOverride(result.serverBalances);
          if (result.serverMovements) setServerMovementsOverride(result.serverMovements);
          toast.warning(
            'Movimentação concorrente detectada no servidor. Revise e concilie os itens destacados antes de aplicar.',
            'Conciliação Necessária'
          );
        } else {
          toast.error(result.message, 'Aplicação Não Efetivada');
        }
        return;
      }

      setIsConfirmApplyModalOpen(false);
      setServerBalancesOverride(null);
      setServerMovementsOverride(null);
      setApplyErrorBanner(null);
      toast.success(
        `Inventário ${result.appliedSession?.code || latestSession.code} aplicado com sucesso! Estoque oficial e Kardex atualizados.`,
        'Inventário Aplicado'
      );
      setScreen('history');
    } finally {
      setIsApplying(false);
      applyLockRef.current = false;
    }
  };

  // Bloqueio de permissão (espelho exato do Gestão Fácil Scan)
  if (!hasAccess) {
    return (
      <div className="mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-50 text-amber-600 border border-amber-200">
          <Lock size={28} />
        </div>
        <h1 className="text-lg font-bold text-slate-900">
          Acesso restrito ao Inventário Scan
        </h1>
        <p className="mt-2 text-sm text-slate-600 leading-relaxed">
          Este módulo utiliza exatamente a mesma permissão do Gestão Fácil Scan. Solicite liberação ao administrador do sistema caso precise utilizar este recurso.
        </p>
      </div>
    );
  }

  // Prévia em tempo real do produto selecionado
  const identifiedPreview = (() => {
    if (!identifiedLookup) return null;
    const trimmed = qtyInputStr.trim();
    if (!trimmed) {
      return {
        valid: false,
        empty: true,
        expectedStockAfter: identifiedLookup.currentStock,
        delta: 0,
        error: 'Digite a quantidade física encontrada.',
      };
    }
    const qty = Number(trimmed.replace(',', '.'));
    if (!Number.isFinite(qty) || qty < 0) {
      return {
        valid: false,
        empty: false,
        expectedStockAfter: identifiedLookup.currentStock,
        delta: 0,
        error: 'Informe uma quantidade numérica válida.',
      };
    }
    if ((selectedMode === 'adicionar' || selectedMode === 'diminuir') && qty <= 0) {
      return {
        valid: false,
        empty: false,
        expectedStockAfter: identifiedLookup.currentStock,
        delta: 0,
        error: 'Informe uma quantidade maior que zero.',
      };
    }
    const calc = computeExpectedStock(identifiedLookup.currentStock, qty, selectedMode);
    if (calc.expectedStockAfter < -0.0001) {
      return {
        valid: false,
        empty: false,
        expectedStockAfter: calc.expectedStockAfter,
        delta: calc.delta,
        error: 'O estoque resultante não pode ficar negativo.',
      };
    }
    return {
      valid: true,
      empty: false,
      expectedStockAfter: calc.expectedStockAfter,
      delta: calc.delta,
    };
  })();

  const duplicatePreviews = (() => {
    if (!duplicateTarget) return null;
    const incoming = Number(duplicateNewQtyStr.replace(',', '.'));
    const prev = duplicateTarget.item.countedQuantity;
    return {
      somar: resolveDuplicateQuantity(prev, incoming, 'somar'),
      substituir: resolveDuplicateQuantity(prev, incoming, 'substituir'),
      diminuir: resolveDuplicateQuantity(prev, incoming, 'diminuir'),
    };
  })();

  const filteredCountedItems = useMemo(() => {
    if (!activeSession) return [];
    const q = itemsSearch.trim().toLowerCase();
    return activeSession.items.filter((item) => {
      if (!q) return true;
      return (
        item.description.toLowerCase().includes(q) ||
        item.productCode.toLowerCase().includes(q) ||
        String(item.barcode || '').toLowerCase().includes(q)
      );
    });
  }, [activeSession, itemsSearch]);

  const conflictMap = useMemo(() => {
    const map = new Map<string, InventoryScanConcurrentConflict>();
    if (reviewSummary) {
      for (const c of reviewSummary.conflicts) {
        map.set(c.productId, c);
      }
    }
    return map;
  }, [reviewSummary]);

  return (
    <div className="space-y-4 pb-10">
      {/* ================================================================= */}
      {/* TELA 1: INÍCIO / SESSÕES DE INVENTÁRIO (PADRÃO GESTÃO FÁCIL SCAN) */}
      {/* ================================================================= */}
      {screen === 'sessions' && (
        <>
          {/* Cabeçalho no padrão exato do Gestão Fácil Scan */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-xs">
                  <ClipboardCheck size={24} />
                </div>
                <div className="min-w-0">
                  <h1 className="text-xl sm:text-2xl font-extrabold tracking-tight text-slate-900 truncate">
                    Inventário Scan
                  </h1>
                  <p className="text-sm text-slate-600">
                    Empresa ativa:{' '}
                    <span className="font-bold text-slate-900">
                      {currentCompany.tradeName || currentCompany.name}
                    </span>
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleOpenNewModal}
                className="inline-flex min-h-[54px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 py-3 text-base font-extrabold text-white shadow-xs transition-colors hover:bg-emerald-700 active:bg-emerald-800 cursor-pointer shrink-0"
              >
                <Plus size={20} />
                <span>Novo Inventário</span>
              </button>
            </div>

            {/* Métricas limpas com alta legibilidade */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-100 pt-3 text-sm font-mono tabular-nums text-slate-600">
              <span>
                <strong className="text-emerald-700">{sessionStats.emAndamento}</strong> em andamento
              </span>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <span>
                <strong className="text-amber-700">{sessionStats.aguardando}</strong> aguardando confirmação
              </span>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <span>
                <strong className="text-slate-900">{sessionStats.aplicados}</strong> aplicados
              </span>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <span>
                <strong className="text-slate-900">{sessionStats.total}</strong> total
              </span>
            </div>
          </section>

          {/* Busca e Filtros de Sessões */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4">
            <div className="relative">
              <Search
                size={22}
                className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-slate-500"
              />
              <input
                type="text"
                value={sessionSearch}
                onChange={(e) => setSessionSearch(e.target.value)}
                placeholder="Buscar inventário por código, corredor, depósito ou operador..."
                className="min-h-[54px] w-full rounded-xl border-2 border-slate-300 bg-slate-50 pl-12 pr-12 text-base sm:text-lg font-semibold text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-hidden"
              />
              {sessionSearch && (
                <button
                  type="button"
                  onClick={() => setSessionSearch('')}
                  aria-label="Limpar busca"
                  className="absolute right-2 top-1/2 -translate-y-1/2 flex h-11 w-11 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/80 cursor-pointer"
                >
                  <X size={20} />
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 rounded-xl bg-slate-100 p-1.5">
              {(
                [
                  { id: 'todos', label: 'Todos' },
                  { id: 'em_andamento', label: 'Em andamento' },
                  { id: 'aguardando_confirmacao', label: 'Aguardando' },
                  { id: 'aplicado', label: 'Aplicados' },
                  { id: 'cancelado', label: 'Cancelados' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`min-h-[44px] rounded-lg px-3 text-sm font-bold transition-colors cursor-pointer ${
                    statusFilter === tab.id
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {filteredSessions.length === 0 ? (
              <div className="py-12 px-4 text-center rounded-2xl border border-dashed border-slate-300 bg-slate-50/70">
                <ScanBarcode size={40} className="mx-auto text-slate-300 mb-3" />
                <p className="text-base font-bold text-slate-800">
                  Nenhuma sessão de inventário encontrada
                </p>
                <p className="text-sm text-slate-500 mt-1 max-w-md mx-auto">
                  Toque em <strong>Novo Inventário</strong> acima para iniciar a contagem na loja sem alterar o estoque até a confirmação final.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {filteredSessions.map((sess) => {
                  const st = getEffectiveScanStatus(sess);
                  const isOpen = st === 'em_andamento' || st === 'aguardando_confirmacao';
                  return (
                    <div
                      key={sess.id}
                      className="rounded-2xl border-2 border-slate-200 bg-white p-4 sm:p-5 space-y-3.5 transition-colors hover:border-slate-300"
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                        <div className="space-y-1.5 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono text-sm font-extrabold px-2.5 py-1 rounded-lg bg-slate-100 text-slate-900 border border-slate-200">
                              {sess.code || sess.id}
                            </span>
                            <span
                              className={`inline-flex items-center px-3 py-1 rounded-lg text-xs font-extrabold uppercase tracking-wide border ${getStatusBadgeClass(
                                st
                              )}`}
                            >
                              {getScanStatusLabel(st)}
                            </span>
                          </div>
                          {sess.title && (
                            <h3 className="text-base sm:text-lg font-extrabold text-slate-900 leading-snug">
                              {sess.title}
                            </h3>
                          )}
                        </div>

                        <div className="rounded-xl bg-slate-50 border border-slate-200 px-3.5 py-2 text-left sm:text-right shrink-0">
                          <span className="block text-xs font-semibold text-slate-500">
                            Produtos contados
                          </span>
                          <span className="text-xl font-extrabold font-mono tabular-nums text-slate-900">
                            {sess.items.length}
                          </span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm text-slate-600">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-slate-800">
                          <Warehouse size={16} className="text-emerald-600 shrink-0" />
                          {sess.locationName}
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <Clock size={15} className="text-slate-400 shrink-0" />
                          {formatDateTime(sess.openedAt || sess.date)}
                        </span>
                        <span>
                          Operador: <strong className="text-slate-800">{sess.userName}</strong>
                        </span>
                        {sess.appliedAt && (
                          <span className="text-emerald-700 font-bold">
                            Aplicado em {formatDateTime(sess.appliedAt)}
                          </span>
                        )}
                      </div>

                      {/* Botões largos, confortáveis para o polegar no smartphone */}
                      <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-center gap-2.5 pt-1">
                        {isOpen ? (
                          <>
                            <button
                              type="button"
                              onClick={() => handleResumeSession(sess)}
                              className="inline-flex min-h-[50px] sm:flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 text-sm sm:text-base font-extrabold text-white shadow-xs transition-colors hover:bg-emerald-700 cursor-pointer"
                            >
                              <ScanBarcode size={18} />
                              <span>Retomar Contagem</span>
                            </button>
                            {sess.items.length > 0 && (
                              <button
                                type="button"
                                onClick={() => handleOpenReview(sess)}
                                className="inline-flex min-h-[50px] sm:flex-1 items-center justify-center gap-2 rounded-xl bg-slate-900 px-5 text-sm sm:text-base font-extrabold text-white shadow-xs transition-colors hover:bg-slate-800 cursor-pointer"
                              >
                                <CheckCircle2 size={18} />
                                <span>Revisar e Aplicar</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setCancelTargetId(sess.id);
                                setCancelReason('');
                              }}
                              className="inline-flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 text-sm font-bold text-slate-700 transition-colors hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
                            >
                              Cancelar
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleResumeSession(sess)}
                            className="inline-flex min-h-[50px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-slate-900 px-5 text-sm sm:text-base font-extrabold text-white transition-colors hover:bg-slate-800 cursor-pointer"
                          >
                            <History size={18} />
                            <span>Consultar Histórico</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}

      {/* ================================================================= */}
      {/* TELA 2: CONTAGEM ATIVA (ESPELHO MOBILE DO GESTÃO FÁCIL SCAN)      */}
      {/* ================================================================= */}
      {screen === 'counting' && activeSession && (
        <>
          {/* Cabeçalho da Sessão Ativa */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => {
                    setCameraActive(false);
                    setScreen('sessions');
                  }}
                  aria-label="Voltar às sessões"
                  className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-slate-300 bg-slate-50 text-slate-800 hover:bg-slate-100 cursor-pointer"
                >
                  <ArrowLeft size={20} />
                </button>
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs sm:text-sm font-extrabold px-2.5 py-0.5 rounded-lg bg-emerald-50 text-emerald-800 border border-emerald-200">
                      {activeSession.code || activeSession.id}
                    </span>
                    <span className="text-sm font-bold text-slate-600 truncate">
                      {activeSession.locationName}
                    </span>
                  </div>
                  <h1 className="text-lg sm:text-xl font-extrabold text-slate-900 leading-snug mt-0.5 truncate">
                    {activeSession.title || `Inventário em ${activeSession.locationName}`}
                  </h1>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setCameraActive(false);
                    setScreen('sessions');
                    toast.info('Contagem pausada e salva automaticamente.');
                  }}
                  className="inline-flex min-h-[48px] items-center justify-center rounded-xl border border-slate-300 bg-white px-4 text-sm font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Pausar
                </button>
                <button
                  type="button"
                  disabled={activeSession.items.length === 0}
                  onClick={() => handleOpenReview(activeSession)}
                  className="inline-flex min-h-[48px] items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 sm:px-5 text-sm font-extrabold text-white shadow-xs transition-colors hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer disabled:cursor-not-allowed"
                >
                  <span>Revisar ({activeSession.items.length})</span>
                  <ArrowRight size={17} />
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-slate-100 pt-2.5 text-xs sm:text-sm text-slate-600">
              <span className="inline-flex items-center gap-1.5 font-bold text-emerald-700">
                <ShieldCheck size={16} />
                Estoque oficial protegido até a confirmação final
              </span>
              <span className="text-slate-300" aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                <strong className="text-slate-900">{activeSession.items.length}</strong> produto(s) contado(s)
              </span>
            </div>
          </section>

          {/* Banner de sucesso pós-registro (padrão Gestão Fácil Scan) */}
          {!identifiedLookup && lastCountFeedback && (
            <section
              role="status"
              className="rounded-2xl border-2 border-emerald-300 bg-emerald-50 p-4 text-emerald-950 shadow-xs flex items-center justify-between gap-3"
            >
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white">
                  <CheckCircle2 size={22} />
                </div>
                <div className="min-w-0">
                  <p className="text-sm sm:text-base font-extrabold leading-snug">
                    Contagem registrada: {lastCountFeedback.productName}
                  </p>
                  <p className="mt-0.5 text-xs sm:text-sm text-emerald-900">
                    {getAdjustmentModeLabel(lastCountFeedback.mode)} • Contado:{' '}
                    <strong>
                      {formatQty(lastCountFeedback.countedQty)} {lastCountFeedback.unit}
                    </strong>{' '}
                    → Previsto: <strong>{formatQty(lastCountFeedback.expectedAfter)}</strong>
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLastCountFeedback(null)}
                aria-label="Fechar aviso"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-emerald-700 hover:bg-emerald-100 cursor-pointer"
              >
                <X size={18} />
              </button>
            </section>
          )}

          {/* Grade Principal Responsiva: 1 coluna empilhada no celular, 2 colunas balanceadas no desktop (idêntica ao Gestão Fácil Scan) */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-start">
            {/* COLUNA 1: LOCALIZAR / BIPAR PRODUTO */}
            <section
              ref={searchSectionRef}
              className="lg:col-span-5 rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-3.5 scroll-mt-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-base font-extrabold text-slate-900">
                    1. Localizar ou Bipar Produto
                  </h2>
                  <p className="text-xs sm:text-sm text-slate-500">
                    Pesquise por descrição, código interno ou leia o código de barras
                  </p>
                </div>
                <span className="text-xs sm:text-sm font-mono tabular-nums font-bold text-slate-500 shrink-0">
                  {searchResults.length} itens
                </span>
              </div>

              {/* Campo de busca grande + botão de câmera 60x60 (padrão Gestão Fácil Scan) */}
              <form onSubmit={handleSearchSubmit} className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <Search
                    size={22}
                    className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-slate-500"
                  />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      if (notFoundBarcode) setNotFoundBarcode(null);
                    }}
                    placeholder="Descrição, código ou EAN..."
                    autoComplete="off"
                    className="min-h-[58px] sm:min-h-[60px] w-full rounded-xl border-2 border-slate-300 bg-slate-50 pl-12 pr-12 text-lg sm:text-xl font-bold text-slate-900 placeholder:text-base placeholder:font-medium placeholder:text-slate-400 focus:border-emerald-600 focus:bg-white focus:outline-hidden shadow-2xs"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearchQuery('');
                        setNotFoundBarcode(null);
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
                  onClick={() => setCameraActive((prev) => !prev)}
                  aria-label="Ler código de barras pela câmera"
                  title="Ler código de barras pela câmera"
                  className={`inline-flex h-[58px] w-[58px] sm:h-[60px] sm:w-[60px] shrink-0 items-center justify-center rounded-xl border-2 transition-colors cursor-pointer ${
                    cameraActive
                      ? 'border-emerald-600 bg-emerald-600 text-white'
                      : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-50'
                  }`}
                >
                  <Camera size={24} />
                </button>
              </form>

              {/* Câmera integrada com desligamento automático na leitura */}
              {cameraActive && (
                <div className="pt-1">
                  <CameraBarcodeScanner
                    active={cameraActive}
                    paused={Boolean(duplicateTarget || editingItem)}
                    stopOnDetect={true}
                    onActiveChange={setCameraActive}
                    onDetected={handleCameraDetected}
                    idleTitle="Ler código de barras para inventário"
                    idleSubtitle="Aponte para o código de barras do produto na prateleira."
                    openButtonLabel="Iniciar Leitura pela Câmera"
                  />
                </div>
              )}

              {/* Alerta claro de código não cadastrado */}
              {notFoundBarcode && (
                <div className="rounded-xl border-2 border-rose-300 bg-rose-50 p-4 flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle size={22} className="text-rose-600 shrink-0 mt-0.5" />
                    <div>
                      <p className="text-sm sm:text-base font-extrabold text-rose-950">
                        Produto não encontrado no cadastro
                      </p>
                      <p className="text-xs sm:text-sm text-rose-800 mt-0.5">
                        O código <strong className="font-mono">{notFoundBarcode}</strong> não existe no catálogo oficial. Nenhuma contagem inválida foi registrada.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setNotFoundBarcode(null);
                      focusSearchField(false);
                    }}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-rose-600 hover:bg-rose-100 cursor-pointer"
                  >
                    <X size={18} />
                  </button>
                </div>
              )}

              {/* Filtros segmentados grandes */}
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
                <button
                  type="button"
                  onClick={() => setProductFilter('all')}
                  className={`min-h-[44px] rounded-lg px-2 text-xs sm:text-sm font-bold transition-colors cursor-pointer ${
                    productFilter === 'all'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Todos ({catalogCounts.totalActive})
                </button>
                <button
                  type="button"
                  onClick={() => setProductFilter('pending')}
                  className={`min-h-[44px] rounded-lg px-2 text-xs sm:text-sm font-bold transition-colors cursor-pointer ${
                    productFilter === 'pending'
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Faltam ({catalogCounts.pendingCount})
                </button>
                <button
                  type="button"
                  onClick={() => setProductFilter('counted')}
                  className={`min-h-[44px] rounded-lg px-2 text-xs sm:text-sm font-bold transition-colors cursor-pointer ${
                    productFilter === 'counted'
                      ? 'bg-white text-emerald-700 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Contados ({catalogCounts.countedCount})
                </button>
              </div>

              {/* Lista de resultados com alto contraste e áreas de toque largas */}
              <div className="max-h-[440px] lg:max-h-[620px] divide-y divide-slate-200 overflow-y-auto rounded-xl border border-slate-200">
                {searchResults.length === 0 ? (
                  <div className="p-8 text-center">
                    <Package size={32} className="mx-auto text-slate-300" />
                    <p className="mt-2 text-base font-bold text-slate-700">
                      Nenhum produto encontrado
                    </p>
                    <p className="mt-1 text-sm text-slate-500">
                      Tente outro termo de busca ou mude o filtro para "Todos".
                    </p>
                  </div>
                ) : (
                  searchResults.map((row) => {
                    const isSelected = identifiedLookup?.product.id === row.product.id;
                    const isCounted = Boolean(row.countedItem);
                    return (
                      <button
                        key={row.product.id}
                        type="button"
                        onClick={() => handleSelectProductFromList(row)}
                        className={`w-full px-4 py-4 text-left transition-colors cursor-pointer min-h-[82px] ${
                          isSelected
                            ? 'bg-slate-900 text-white border-l-4 border-emerald-400 shadow-xs'
                            : 'bg-white hover:bg-slate-50 active:bg-slate-100'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p
                            className={`text-base font-extrabold leading-snug ${
                              isSelected ? 'text-white' : 'text-slate-900'
                            }`}
                          >
                            {row.product.description}
                          </p>
                          {isCounted && (
                            <span
                              className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-extrabold ${
                                isSelected
                                  ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-400/40'
                                  : 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                              }`}
                            >
                              Contado: {formatQty(row.countedItem?.countedQuantity)}
                            </span>
                          )}
                        </div>

                        <div
                          className={`mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs sm:text-sm font-mono tabular-nums ${
                            isSelected ? 'text-slate-300' : 'text-slate-600'
                          }`}
                        >
                          <span
                            className={`font-extrabold ${
                              isSelected ? 'text-emerald-300' : 'text-slate-900'
                            }`}
                          >
                            Cód: {row.product.code}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-bold">{row.product.unit || 'UN'}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={`font-extrabold ${
                              isSelected ? 'text-white' : 'text-slate-900'
                            }`}
                          >
                            Estoque: {formatQty(row.currentStock)}
                          </span>
                        </div>

                        <div className="mt-1 text-xs font-mono tabular-nums flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                          {row.product.isMasterPack && (
                            <span
                              className={`font-sans font-bold ${
                                isSelected ? 'text-amber-300' : 'text-amber-800'
                              }`}
                            >
                              {getMasterPackPackagingLabel(row.product.masterPackPackagingType)} (
                              {row.product.masterPackUnits || 1} un)
                            </span>
                          )}
                          {row.product.barcode ? (
                            <span
                              className={`font-semibold ${
                                isSelected ? 'text-emerald-300' : 'text-emerald-700'
                              }`}
                            >
                              EAN: {row.product.barcode}
                            </span>
                          ) : row.product.masterPackDun14 ? (
                            <span
                              className={`font-semibold ${
                                isSelected ? 'text-emerald-300' : 'text-emerald-700'
                              }`}
                            >
                              DUN-14: {row.product.masterPackDun14}
                            </span>
                          ) : (
                            <span
                              className={`font-sans ${
                                isSelected ? 'text-slate-400' : 'text-slate-400'
                              }`}
                            >
                              Sem código de barras
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            {/* COLUNA 2: REGISTRO DA QUANTIDADE FÍSICA + LISTA DE PRODUTOS CONTADOS */}
            <section ref={countPanelRef} className="lg:col-span-7 space-y-4 scroll-mt-4">
              {!identifiedLookup ? (
                <div className="rounded-2xl border border-slate-200 bg-white p-6 sm:p-8 text-center shadow-xs">
                  <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-600 border border-emerald-200">
                    <Barcode size={28} />
                  </div>
                  <h2 className="text-lg font-extrabold text-slate-900">
                    Selecione ou bipe um produto
                  </h2>
                  <p className="mx-auto mt-1.5 max-w-md text-sm text-slate-600 leading-relaxed">
                    Use a busca por descrição, código interno ou toque no botão da câmera ao lado do campo de busca para identificar o produto e informar a quantidade física.
                  </p>
                </div>
              ) : (
                <form
                  onSubmit={handleConfirmNewItemCount}
                  className="rounded-2xl border-2 border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-5"
                >
                  {/* Cartão Escuro de Alto Contraste do Produto Identificado (Assinatura Gestão Fácil Scan) */}
                  <div className="rounded-2xl bg-slate-900 text-white p-4 sm:p-5 border border-slate-800 shadow-md space-y-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400 shrink-0" />
                          <p className="text-xs font-extrabold uppercase tracking-wider text-emerald-400">
                            Produto identificado
                          </p>
                        </div>
                        <h2 className="mt-1.5 text-xl sm:text-2xl font-extrabold text-white leading-snug">
                          {identifiedLookup.product.description}
                        </h2>
                        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-sm text-slate-200 font-mono tabular-nums">
                          <span className="rounded-lg bg-emerald-500/20 border border-emerald-400/35 px-2.5 py-1 font-extrabold text-emerald-300">
                            Cód: {identifiedLookup.product.code}
                          </span>
                          <span className="rounded-lg bg-slate-800 border border-slate-700 px-2.5 py-1 font-bold text-white">
                            Un: {identifiedLookup.product.unit || 'UN'}
                          </span>
                          {identifiedLookup.product.barcode && (
                            <span className="text-xs sm:text-sm text-slate-300">
                              EAN: {identifiedLookup.product.barcode}
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          setIdentifiedLookup(null);
                          focusSearchField(true);
                        }}
                        className="inline-flex min-h-[46px] shrink-0 items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-4 text-sm font-bold text-white transition-colors hover:bg-slate-700 cursor-pointer"
                      >
                        <ArrowLeft size={16} />
                        Trocar produto
                      </button>
                    </div>

                    {/* Estoque Atual em Destaque Legível */}
                    <div className="grid grid-cols-2 gap-3 pt-3 border-t border-slate-800">
                      <div className="rounded-xl bg-slate-800/90 border border-slate-700 px-3.5 py-3">
                        <span className="block text-xs font-bold uppercase tracking-wide text-slate-400">
                          Estoque Atual
                        </span>
                        <span className="mt-0.5 block text-2xl sm:text-3xl font-extrabold font-mono tabular-nums text-white">
                          {formatQty(identifiedLookup.currentStock)}{' '}
                          <span className="text-sm font-bold text-slate-300">
                            {identifiedLookup.product.unit || 'UN'}
                          </span>
                        </span>
                      </div>
                      <div className="rounded-xl bg-slate-800/90 border border-slate-700 px-3.5 py-3">
                        <span className="block text-xs font-bold uppercase tracking-wide text-slate-400">
                          Previsto Após Aplicar
                        </span>
                        <span
                          className={`mt-0.5 block text-2xl sm:text-3xl font-extrabold font-mono tabular-nums ${
                            identifiedPreview && !identifiedPreview.valid && !identifiedPreview.empty
                              ? 'text-rose-400'
                              : 'text-emerald-400'
                          }`}
                        >
                          {formatQty(
                            identifiedPreview?.expectedStockAfter ?? identifiedLookup.currentStock
                          )}{' '}
                          <span className="text-sm font-bold text-slate-300">
                            ({formatSignedDelta(identifiedPreview?.delta ?? 0)})
                          </span>
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Passo 2: Operação de Ajuste com Destaque Visual Claro */}
                  <div className="space-y-2">
                    <label className="block text-sm font-extrabold text-slate-900">
                      2. Operação de Estoque
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {(
                        [
                          {
                            id: 'substituir',
                            label: 'Substituir',
                            sub: 'Define saldo final exato',
                            activeCls:
                              'bg-slate-900 border-slate-900 text-white shadow-sm ring-2 ring-slate-900/20',
                          },
                          {
                            id: 'adicionar',
                            label: 'Adicionar',
                            sub: 'Soma ao estoque atual',
                            activeCls:
                              'bg-emerald-600 border-emerald-600 text-white shadow-sm ring-2 ring-emerald-600/25',
                          },
                          {
                            id: 'diminuir',
                            label: 'Diminuir',
                            sub: 'Subtrai do estoque atual',
                            activeCls:
                              'bg-rose-600 border-rose-600 text-white shadow-sm ring-2 ring-rose-600/25',
                          },
                        ] as const
                      ).map((opt) => {
                        const isActive = selectedMode === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setSelectedMode(opt.id)}
                            className={`min-h-[64px] rounded-xl border-2 px-4 py-3 text-left transition-all cursor-pointer flex items-center justify-between gap-2 ${
                              isActive
                                ? opt.activeCls
                                : 'bg-white border-slate-300 text-slate-800 hover:border-slate-400'
                            }`}
                          >
                            <div>
                              <div className="text-base font-extrabold leading-tight">
                                {opt.label}
                              </div>
                              <div
                                className={`text-xs mt-0.5 ${
                                  isActive ? 'text-white/90' : 'text-slate-500'
                                }`}
                              >
                                {opt.sub}
                              </div>
                            </div>
                            {isActive && <CheckCircle2 size={22} className="shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Passo 3: Campo Grande para Quantidade Física + Teclado Numérico + Correção Rápida */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="inv-scan-qty-input"
                        className="text-sm font-extrabold text-slate-900"
                      >
                        3. Quantidade Encontrada ({identifiedLookup.product.unit || 'UN'})
                      </label>
                      {qtyInputStr && (
                        <button
                          type="button"
                          onClick={() => {
                            setQtyInputStr('');
                            qtyInputRef.current?.focus();
                          }}
                          className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-slate-100 px-3 text-xs font-bold text-slate-700 hover:bg-slate-200 cursor-pointer"
                        >
                          <RotateCcw size={14} />
                          Limpar campo
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-2.5">
                      <button
                        type="button"
                        aria-label="Diminuir 1"
                        onClick={() => {
                          const cur = Number(qtyInputStr.replace(',', '.')) || 0;
                          setQtyInputStr(String(Math.max(0, roundInventoryQty(cur - 1))));
                        }}
                        className="flex h-[64px] w-[60px] sm:w-[64px] shrink-0 items-center justify-center rounded-xl border-2 border-slate-300 bg-slate-50 text-slate-900 hover:bg-slate-100 active:bg-slate-200 cursor-pointer"
                      >
                        <Minus size={24} />
                      </button>

                      <input
                        id="inv-scan-qty-input"
                        ref={qtyInputRef}
                        type="text"
                        inputMode="decimal"
                        pattern="[0-9]*[.,]?[0-9]*"
                        value={qtyInputStr}
                        onChange={(e) => setQtyInputStr(e.target.value)}
                        placeholder="0"
                        autoComplete="off"
                        className="h-[64px] flex-1 min-w-0 rounded-xl border-2 border-emerald-500 bg-white px-4 text-center font-mono text-3xl font-extrabold tabular-nums text-slate-950 placeholder:text-slate-300 focus:border-emerald-600 focus:ring-4 focus:ring-emerald-500/15 focus:outline-hidden"
                      />

                      <button
                        type="button"
                        aria-label="Somar 1"
                        onClick={() => {
                          const cur = Number(qtyInputStr.replace(',', '.')) || 0;
                          setQtyInputStr(String(roundInventoryQty(cur + 1)));
                        }}
                        className="flex h-[64px] w-[60px] sm:w-[64px] shrink-0 items-center justify-center rounded-xl border-2 border-slate-300 bg-slate-50 text-slate-900 hover:bg-slate-100 active:bg-slate-200 cursor-pointer"
                      >
                        <Plus size={24} />
                      </button>
                    </div>

                    {/* Atalhos rápidos de correção/incremento no celular */}
                    <div className="grid grid-cols-4 gap-2">
                      {[1, 5, 10].map((inc) => (
                        <button
                          key={inc}
                          type="button"
                          onClick={() => {
                            const cur = Number(qtyInputStr.replace(',', '.')) || 0;
                            setQtyInputStr(String(roundInventoryQty(cur + inc)));
                          }}
                          className="min-h-[44px] rounded-xl border border-slate-300 bg-slate-50 text-sm font-extrabold text-slate-800 hover:bg-slate-100 active:bg-slate-200 cursor-pointer"
                        >
                          +{inc}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() =>
                          setQtyInputStr(String(Math.max(0, identifiedLookup.currentStock)))
                        }
                        className="min-h-[44px] rounded-xl border border-emerald-300 bg-emerald-50 text-xs sm:text-sm font-extrabold text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                      >
                        = Estoque
                      </button>
                    </div>
                  </div>

                  {/* Observação opcional */}
                  <div className="space-y-1.5">
                    <label className="block text-xs sm:text-sm font-bold text-slate-700">
                      Observação do item (opcional)
                    </label>
                    <input
                      type="text"
                      value={itemReason}
                      onChange={(e) => setItemReason(e.target.value)}
                      placeholder="Ex.: Prateleira A3, embalagem avariada..."
                      className="min-h-[48px] w-full rounded-xl border border-slate-300 bg-slate-50 px-4 text-base text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-hidden"
                    />
                  </div>

                  {identifiedPreview && !identifiedPreview.valid && !identifiedPreview.empty && (
                    <div className="rounded-xl border border-rose-300 bg-rose-50 p-3.5 text-sm font-bold text-rose-800 flex items-center gap-2.5">
                      <AlertTriangle size={20} className="shrink-0 text-rose-600" />
                      <span>{identifiedPreview.error}</span>
                    </div>
                  )}

                  {/* Botões de Ação Largos */}
                  <div className="flex flex-col-reverse sm:flex-row gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setIdentifiedLookup(null);
                        focusSearchField(true);
                      }}
                      className="inline-flex min-h-[52px] sm:w-auto items-center justify-center rounded-xl border-2 border-slate-300 bg-white px-5 text-base font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={!identifiedPreview?.valid}
                      className="inline-flex min-h-[56px] flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 text-base sm:text-lg font-extrabold text-white shadow-xs transition-colors hover:bg-emerald-700 active:bg-emerald-800 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Check size={22} />
                      <span>Registrar Contagem</span>
                    </button>
                  </div>
                </form>
              )}

              {/* Lista de Produtos Já Contados nesta Sessão */}
              <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-3.5">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div>
                    <h2 className="text-base font-extrabold text-slate-900">
                      Produtos Contados ({activeSession.items.length})
                    </h2>
                    <p className="text-xs sm:text-sm text-slate-500">
                      Toque em Editar para corrigir quantidade ou operação antes de finalizar.
                    </p>
                  </div>

                  {activeSession.items.length > 0 && (
                    <div className="relative w-full sm:w-64">
                      <Search
                        size={17}
                        className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400"
                      />
                      <input
                        type="text"
                        value={itemsSearch}
                        onChange={(e) => setItemsSearch(e.target.value)}
                        placeholder="Filtrar contados..."
                        className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-slate-50 pl-10 pr-3 text-sm text-slate-900 focus:border-emerald-600 focus:bg-white focus:outline-hidden"
                      />
                    </div>
                  )}
                </div>

                {activeSession.items.length === 0 ? (
                  <div className="py-8 px-4 text-center rounded-xl border border-dashed border-slate-300 bg-slate-50/50">
                    <p className="text-sm font-bold text-slate-600">
                      Nenhum item contado ainda nesta sessão
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {filteredCountedItems.map((item) => {
                      const liveStock = roundInventoryQty(
                        StockEngine.getBalance(
                          dbState.stockBalances || [],
                          item.productId,
                          activeSession.locationId,
                          dbState.products || []
                        ).quantity
                      );
                      const mode = item.adjustmentMode || 'substituir';
                      const conflict = conflictMap.get(item.productId);
                      const calc = conflict
                        ? {
                            expectedStockAfter: conflict.effectiveExpectedStock,
                            delta: conflict.effectiveDelta,
                          }
                        : computeExpectedStock(liveStock, item.countedQuantity, mode);

                      return (
                        <div
                          key={item.productId}
                          className={`rounded-xl border-2 p-4 space-y-3 ${
                            conflict
                              ? 'border-amber-300 bg-amber-50/50'
                              : 'border-slate-200 bg-white'
                          }`}
                        >
                          <div className="space-y-1.5">
                            <div className="flex items-start justify-between gap-2">
                              <h3 className="text-base font-extrabold text-slate-900 leading-snug">
                                {item.description}
                              </h3>
                              <span
                                className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-extrabold border ${getModeBadgeClass(
                                  mode
                                )}`}
                              >
                                {getAdjustmentModeLabel(mode)}
                              </span>
                            </div>

                            {conflict && (
                              <div className="inline-flex items-center gap-1.5 rounded-lg bg-amber-100 border border-amber-300 px-2.5 py-1 text-xs font-extrabold text-amber-900">
                                <AlertTriangle size={14} />
                                Estoque movimentado após leitura (conciliar na revisão)
                              </div>
                            )}

                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 font-mono tabular-nums text-xs sm:text-sm">
                              <div className="rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5">
                                <span className="block font-sans text-[11px] text-slate-500">
                                  Atual
                                </span>
                                <strong className="text-slate-900">{formatQty(liveStock)}</strong>
                              </div>
                              <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-2.5 py-1.5">
                                <span className="block font-sans text-[11px] text-emerald-700">
                                  Contado
                                </span>
                                <strong className="text-emerald-900">
                                  {formatQty(item.countedQuantity)}
                                </strong>
                              </div>
                              <div className="rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5">
                                <span className="block font-sans text-[11px] text-slate-500">
                                  Previsto
                                </span>
                                <strong
                                  className={
                                    calc.expectedStockAfter < 0
                                      ? 'text-rose-700'
                                      : 'text-slate-900'
                                  }
                                >
                                  {formatQty(calc.expectedStockAfter)}
                                </strong>
                              </div>
                              <div className="rounded-lg bg-slate-50 border border-slate-200 px-2.5 py-1.5">
                                <span className="block font-sans text-[11px] text-slate-500">
                                  Diferença
                                </span>
                                <strong
                                  className={
                                    calc.delta > 0
                                      ? 'text-emerald-700'
                                      : calc.delta < 0
                                      ? 'text-rose-700'
                                      : 'text-slate-500'
                                  }
                                >
                                  {formatSignedDelta(calc.delta)}
                                </strong>
                              </div>
                            </div>
                          </div>

                          <div className="grid grid-cols-3 gap-2">
                            <button
                              type="button"
                              onClick={() => setDetailItem(item)}
                              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-slate-100 px-3 text-xs sm:text-sm font-bold text-slate-800 hover:bg-slate-200 cursor-pointer"
                            >
                              <Eye size={16} />
                              <span>Detalhes</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditItemModal(item)}
                              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-slate-900 px-3 text-xs sm:text-sm font-bold text-white hover:bg-slate-800 cursor-pointer"
                            >
                              <Edit2 size={16} />
                              <span>Editar</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveItem(item)}
                              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl bg-rose-50 border border-rose-200 px-3 text-xs sm:text-sm font-bold text-rose-700 hover:bg-rose-100 cursor-pointer"
                            >
                              <Trash2 size={16} />
                              <span>Remover</span>
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {activeSession.items.length > 0 && (
                  <button
                    type="button"
                    onClick={() => handleOpenReview(activeSession)}
                    className="inline-flex min-h-[54px] w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 text-base font-extrabold text-white shadow-xs transition-colors hover:bg-emerald-700 cursor-pointer"
                  >
                    <CheckCircle2 size={20} />
                    <span>Revisar e Finalizar Inventário ({activeSession.items.length})</span>
                  </button>
                )}
              </div>
            </section>
          </div>
        </>
      )}

      {/* ================================================================= */}
      {/* TELA 3: REVISÃO E CONFIRMAÇÃO FINAL (ADAPTADA PARA CELULAR)       */}
      {/* ================================================================= */}
      {screen === 'review' && activeSession && reviewSummary && (
        <>
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <button
                  type="button"
                  onClick={handleReturnToCounting}
                  className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-slate-300 bg-slate-50 text-slate-800 hover:bg-slate-100 cursor-pointer"
                >
                  <ArrowLeft size={20} />
                </button>
                <div>
                  <span className="inline-block font-mono text-xs font-extrabold px-2.5 py-0.5 rounded-lg bg-amber-50 text-amber-800 border border-amber-300">
                    {activeSession.code || activeSession.id} • Aguardando confirmação
                  </span>
                  <h1 className="text-xl font-extrabold text-slate-900 mt-1">
                    Revisão Final do Inventário
                  </h1>
                  <p className="text-sm text-slate-600">
                    Depósito: <strong>{activeSession.locationName}</strong> • Estoque oficial ainda não foi alterado.
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={
                  reviewSummary.totalProducts === 0 ||
                  reviewSummary.unresolvedConflictCount > 0 ||
                  reviewSummary.negativeBlockedCount > 0 ||
                  isApplying
                }
                onClick={() => setIsConfirmApplyModalOpen(true)}
                className="inline-flex min-h-[54px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 text-base font-extrabold text-white shadow-xs hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer disabled:cursor-not-allowed"
              >
                <CheckCircle2 size={20} />
                <span>Finalizar e Aplicar Inventário</span>
              </button>
            </div>
          </section>

          {applyErrorBanner && (
            <div className="rounded-2xl border-2 border-rose-300 bg-rose-50 p-4 flex items-start gap-3">
              <XCircle size={22} className="text-rose-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-base font-extrabold text-rose-950">
                  Aplicação interrompida com segurança
                </p>
                <p className="text-sm text-rose-900 mt-0.5 leading-relaxed">{applyErrorBanner}</p>
              </div>
            </div>
          )}

          {/* Resumo Gerencial Grande */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <span className="text-xs font-bold uppercase text-slate-500">Contados</span>
              <div className="text-2xl font-extrabold font-mono text-slate-900 mt-1">
                {reviewSummary.totalProducts}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <span className="text-xs font-bold uppercase text-slate-600">Substituídos</span>
              <div className="text-2xl font-extrabold font-mono text-slate-900 mt-1">
                {reviewSummary.replacedCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <span className="text-xs font-bold uppercase text-emerald-700">Somados</span>
              <div className="text-2xl font-extrabold font-mono text-emerald-700 mt-1">
                {reviewSummary.addedCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <span className="text-xs font-bold uppercase text-rose-700">Diminuídos</span>
              <div className="text-2xl font-extrabold font-mono text-rose-700 mt-1">
                {reviewSummary.subtractedCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <span className="text-xs font-bold uppercase text-slate-500">Sem Alteração</span>
              <div className="text-2xl font-extrabold font-mono text-slate-600 mt-1">
                {reviewSummary.unchangedCount}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4">
              <span className="text-xs font-bold uppercase text-slate-500">Saldo Diferenças</span>
              <div
                className={`text-2xl font-extrabold font-mono mt-1 ${
                  reviewSummary.netDelta > 0
                    ? 'text-emerald-700'
                    : reviewSummary.netDelta < 0
                    ? 'text-rose-700'
                    : 'text-slate-700'
                }`}
              >
                {formatSignedDelta(reviewSummary.netDelta)}
              </div>
            </div>
          </div>

          {/* Painel Obrigatório de Conciliação Concorrente */}
          {reviewSummary.conflicts.length > 0 && (
            <section className="rounded-2xl border-2 border-amber-400 bg-amber-50 p-4 sm:p-5 space-y-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-3">
                  <ShieldAlert size={24} className="text-amber-700 shrink-0 mt-0.5" />
                  <div>
                    <h2 className="text-base sm:text-lg font-extrabold text-amber-950">
                      Movimentações Após a Contagem ({reviewSummary.conflicts.length})
                    </h2>
                    <p className="text-sm text-amber-900 mt-0.5">
                      Escolha como conciliar os itens abaixo para não sobrescrever vendas, compras ou transferências recentes.
                    </p>
                  </div>
                </div>
                {reviewSummary.unresolvedConflictCount > 0 && (
                  <button
                    type="button"
                    onClick={handleResolveAllConflictsRecommended}
                    className="inline-flex min-h-[48px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-amber-700 px-4 text-sm font-extrabold text-white hover:bg-amber-800 cursor-pointer shrink-0"
                  >
                    <RefreshCw size={16} />
                    <span>Conciliar Todos (Recomendado)</span>
                  </button>
                )}
              </div>

              <div className="space-y-3">
                {reviewSummary.conflicts.map((conflict) => (
                  <div
                    key={conflict.productId}
                    className="rounded-xl border border-amber-300 bg-white p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-base font-extrabold text-slate-900">
                        {conflict.description}
                      </h3>
                      {conflict.isResolved ? (
                        <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-50 border border-emerald-300 px-2.5 py-1 text-xs font-extrabold text-emerald-800">
                          <Check size={14} />
                          Conciliado
                        </span>
                      ) : (
                        <span className="inline-flex items-center rounded-lg bg-rose-50 border border-rose-300 px-2.5 py-1 text-xs font-extrabold text-rose-800">
                          Ação obrigatória
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-700 font-mono tabular-nums">
                      <span>
                        Na leitura: <strong>{formatQty(conflict.baselineStock)}</strong>
                      </span>
                      <span>
                        Atual vivo:{' '}
                        <strong className="text-amber-800">{formatQty(conflict.liveStock)}</strong>{' '}
                        ({formatSignedDelta(conflict.stockDeltaSinceBaseline)})
                      </span>
                      <span>
                        Contado: <strong>{formatQty(conflict.countedQuantity)}</strong>
                      </span>
                    </div>

                    {conflict.movementsAfterBaseline.length > 0 && (
                      <div className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-xs sm:text-sm space-y-1">
                        <div className="font-bold text-slate-800">Movimentações posteriores:</div>
                        {conflict.movementsAfterBaseline.slice(0, 5).map((m) => (
                          <div key={m.id} className="flex items-center justify-between text-slate-600">
                            <span>
                              {getMovementTypeLabel(m.type)} • {formatDateTime(m.date)}
                            </span>
                            <strong className="font-mono">{formatQty(m.quantity)}</strong>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {conflict.adjustmentMode === 'substituir' ? (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              handleResolveSingleConflict(conflict.productId, 'preservar_movimentacoes')
                            }
                            className={`min-h-[60px] rounded-xl border-2 p-3.5 text-left transition-all cursor-pointer ${
                              conflict.selectedResolution === 'preservar_movimentacoes'
                                ? 'bg-emerald-50 border-emerald-600 text-emerald-950'
                                : 'bg-white border-slate-300 hover:border-emerald-400 text-slate-800'
                            }`}
                          >
                            <div className="text-sm font-extrabold">
                              Preservar movimentações (Recomendado)
                            </div>
                            <div className="text-xs text-slate-600 mt-0.5">
                              Saldo final: <strong>{formatQty(conflict.preservedExpectedStock)}</strong>
                            </div>
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              handleResolveSingleConflict(conflict.productId, 'forcar_contagem')
                            }
                            className={`min-h-[60px] rounded-xl border-2 p-3.5 text-left transition-all cursor-pointer ${
                              conflict.selectedResolution === 'forcar_contagem'
                                ? 'bg-slate-900 border-slate-900 text-white'
                                : 'bg-white border-slate-300 hover:border-slate-500 text-slate-800'
                            }`}
                          >
                            <div className="text-sm font-extrabold">
                              Forçar contagem física exata
                            </div>
                            <div
                              className={`text-xs mt-0.5 ${
                                conflict.selectedResolution === 'forcar_contagem'
                                  ? 'text-slate-300'
                                  : 'text-slate-600'
                              }`}
                            >
                              Saldo final exato: <strong>{formatQty(conflict.forcedExpectedStock)}</strong>
                            </div>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            handleResolveSingleConflict(
                              conflict.productId,
                              'aplicar_delta_sobre_atual'
                            )
                          }
                          className={`sm:col-span-2 min-h-[60px] rounded-xl border-2 p-3.5 text-left transition-all cursor-pointer ${
                            conflict.selectedResolution === 'aplicar_delta_sobre_atual'
                              ? 'bg-emerald-50 border-emerald-600 text-emerald-950'
                              : 'bg-white border-slate-300 hover:border-emerald-400 text-slate-800'
                          }`}
                        >
                          <div className="text-sm font-extrabold">
                            Confirmar ajuste sobre o saldo atual ({formatQty(conflict.liveStock)})
                          </div>
                          <div className="text-xs text-slate-600 mt-0.5">
                            Saldo final resultante:{' '}
                            <strong>{formatQty(conflict.deltaOverLiveExpectedStock)}</strong>
                          </div>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {reviewSummary.negativeBlockedCount > 0 && (
            <div className="rounded-2xl border-2 border-rose-300 bg-rose-50 p-4 text-sm font-bold text-rose-900 flex items-center gap-3">
              <AlertTriangle size={22} className="text-rose-600 shrink-0" />
              <span>
                {reviewSummary.negativeBlockedCount} item(ns) ficariam com estoque negativo. Volte à contagem e corrija a quantidade antes de aplicar.
              </span>
            </div>
          )}

          {/* Lista de Revisão: Cartões legíveis no celular + tabela ampla no desktop */}
          <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-4">
            <h2 className="text-base sm:text-lg font-extrabold text-slate-900">
              Produtos a Aplicar ({reviewSummary.items.length})
            </h2>

            {/* Mobile cards */}
            <div className="space-y-3 md:hidden">
              {reviewSummary.items.map((row) => (
                <div
                  key={row.item.productId}
                  className={`rounded-xl border-2 p-4 space-y-2.5 ${
                    row.isNegativeBlocked
                      ? 'border-rose-300 bg-rose-50'
                      : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-base font-extrabold text-slate-900">
                        {row.item.description}
                      </div>
                      <div className="text-xs font-mono text-slate-500 mt-0.5">
                        {row.item.productCode} • {row.item.barcode || 'sem barras'}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded-lg px-2.5 py-1 text-xs font-extrabold border ${getModeBadgeClass(
                        row.mode
                      )}`}
                    >
                      {getAdjustmentModeLabel(row.mode)}
                    </span>
                  </div>

                  <div className="grid grid-cols-4 gap-2 font-mono tabular-nums text-xs">
                    <div className="rounded-lg bg-slate-50 p-2 border border-slate-200">
                      <span className="block font-sans text-[11px] text-slate-500">Atual</span>
                      <strong className="text-sm text-slate-900">{formatQty(row.liveStock)}</strong>
                    </div>
                    <div className="rounded-lg bg-emerald-50 p-2 border border-emerald-200">
                      <span className="block font-sans text-[11px] text-emerald-700">Contado</span>
                      <strong className="text-sm text-emerald-900">
                        {formatQty(row.item.countedQuantity)}
                      </strong>
                    </div>
                    <div className="rounded-lg bg-slate-50 p-2 border border-slate-200">
                      <span className="block font-sans text-[11px] text-slate-500">Final</span>
                      <strong
                        className={`text-sm ${
                          row.isNegativeBlocked ? 'text-rose-700' : 'text-slate-900'
                        }`}
                      >
                        {formatQty(row.expectedStockAfter)}
                      </strong>
                    </div>
                    <div className="rounded-lg bg-slate-50 p-2 border border-slate-200">
                      <span className="block font-sans text-[11px] text-slate-500">Dif.</span>
                      <strong
                        className={`text-sm ${
                          row.delta > 0
                            ? 'text-emerald-700'
                            : row.delta < 0
                            ? 'text-rose-700'
                            : 'text-slate-400'
                        }`}
                      >
                        {formatSignedDelta(row.delta)}
                      </strong>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 uppercase text-xs">
                    <th className="py-3 pr-3 font-bold">Produto</th>
                    <th className="py-3 px-2 font-bold">Operação</th>
                    <th className="py-3 px-2 font-bold text-right">Saldo Atual</th>
                    <th className="py-3 px-2 font-bold text-right">Contado</th>
                    <th className="py-3 px-2 font-bold text-right">Saldo Final</th>
                    <th className="py-3 pl-2 font-bold text-right">Diferença</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {reviewSummary.items.map((row) => (
                    <tr
                      key={row.item.productId}
                      className={row.isNegativeBlocked ? 'bg-rose-50/70' : ''}
                    >
                      <td className="py-3.5 pr-3">
                        <div className="font-bold text-slate-900">{row.item.description}</div>
                        <div className="text-xs font-mono text-slate-500">
                          {row.item.productCode} • {row.item.barcode || 'sem barras'}
                        </div>
                      </td>
                      <td className="py-3.5 px-2">
                        <span
                          className={`inline-block text-xs font-bold px-2.5 py-1 rounded-lg border ${getModeBadgeClass(
                            row.mode
                          )}`}
                        >
                          {getAdjustmentModeLabel(row.mode)}
                        </span>
                      </td>
                      <td className="py-3.5 px-2 text-right font-mono font-semibold text-slate-700">
                        {formatQty(row.liveStock)}
                      </td>
                      <td className="py-3.5 px-2 text-right font-mono font-bold text-emerald-700">
                        {formatQty(row.item.countedQuantity)}
                      </td>
                      <td
                        className={`py-3.5 px-2 text-right font-mono font-extrabold ${
                          row.isNegativeBlocked ? 'text-rose-700' : 'text-slate-900'
                        }`}
                      >
                        {formatQty(row.expectedStockAfter)}
                      </td>
                      <td
                        className={`py-3.5 pl-2 text-right font-mono font-extrabold ${
                          row.delta > 0
                            ? 'text-emerald-700'
                            : row.delta < 0
                            ? 'text-rose-700'
                            : 'text-slate-400'
                        }`}
                      >
                        {formatSignedDelta(row.delta)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Rodapé de Ações */}
            <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
              <div className="grid grid-cols-2 sm:flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleReturnToCounting}
                  className="min-h-[50px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 font-bold text-sm cursor-pointer"
                >
                  Continuar Contagem
                </button>
                <button
                  type="button"
                  onClick={handleReturnToCounting}
                  className="min-h-[50px] px-4 rounded-xl border-2 border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-bold text-sm cursor-pointer"
                >
                  Revisar Produtos
                </button>
              </div>
              <button
                type="button"
                disabled={
                  reviewSummary.totalProducts === 0 ||
                  reviewSummary.unresolvedConflictCount > 0 ||
                  reviewSummary.negativeBlockedCount > 0 ||
                  isApplying
                }
                onClick={() => setIsConfirmApplyModalOpen(true)}
                className="inline-flex min-h-[56px] items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 text-base font-extrabold text-white shadow-xs hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 cursor-pointer disabled:cursor-not-allowed"
              >
                <CheckCircle2 size={20} />
                <span>Finalizar e Aplicar Inventário</span>
              </button>
            </div>
          </section>
        </>
      )}

      {/* ================================================================= */}
      {/* TELA 4: HISTÓRICO SOMENTE LEITURA                                 */}
      {/* ================================================================= */}
      {screen === 'history' && activeSession && (
        <section className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 shadow-xs space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <button
                type="button"
                onClick={() => setScreen('sessions')}
                className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-slate-300 bg-slate-50 text-slate-800 hover:bg-slate-100 cursor-pointer"
              >
                <ArrowLeft size={20} />
              </button>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-sm font-extrabold px-2.5 py-0.5 rounded-lg bg-slate-100 text-slate-900 border border-slate-200">
                    {activeSession.code || activeSession.id}
                  </span>
                  <span
                    className={`inline-flex items-center px-3 py-0.5 rounded-lg text-xs font-extrabold uppercase border ${getStatusBadgeClass(
                      getEffectiveScanStatus(activeSession)
                    )}`}
                  >
                    {getScanStatusLabel(getEffectiveScanStatus(activeSession))}
                  </span>
                  <span className="inline-flex items-center gap-1 text-xs font-bold text-slate-500">
                    <Lock size={13} />
                    Somente Leitura
                  </span>
                </div>
                <h1 className="text-xl font-extrabold text-slate-900 mt-1">
                  {activeSession.title || `Histórico do Inventário ${activeSession.code || ''}`}
                </h1>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setScreen('sessions')}
              className="min-h-[48px] px-5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-extrabold cursor-pointer"
            >
              Voltar à Lista
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-xs text-slate-500 font-bold uppercase">Depósito</div>
              <div className="font-extrabold text-slate-900 mt-0.5">{activeSession.locationName}</div>
            </div>
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-xs text-slate-500 font-bold uppercase">Abertura</div>
              <div className="font-extrabold text-slate-900 mt-0.5">
                {formatDateTime(activeSession.openedAt || activeSession.date)}
              </div>
              <div className="text-xs text-slate-600">{activeSession.userName}</div>
            </div>
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-xs text-slate-500 font-bold uppercase">
                {getEffectiveScanStatus(activeSession) === 'aplicado'
                  ? 'Aplicação Oficial'
                  : 'Cancelamento'}
              </div>
              <div className="font-extrabold text-slate-900 mt-0.5">
                {formatDateTime(activeSession.appliedAt || activeSession.cancelledAt)}
              </div>
              <div className="text-xs text-slate-600">
                {activeSession.appliedByUserName || activeSession.cancelledByUserName || '—'}
              </div>
            </div>
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="text-xs text-slate-500 font-bold uppercase">Itens Conferidos</div>
              <div className="font-extrabold text-slate-900 mt-0.5 text-lg font-mono">
                {activeSession.items.length} produto(s)
              </div>
            </div>
          </div>

          {activeSession.cancelReason && (
            <div className="p-4 rounded-xl bg-slate-100 border border-slate-200 text-sm text-slate-800">
              <strong>Motivo do cancelamento:</strong> {activeSession.cancelReason}
            </div>
          )}

          {/* Mobile cards + Desktop table */}
          <div className="space-y-3 md:hidden">
            {activeSession.items.map((item) => {
              const prev =
                item.appliedPreviousStock !== undefined
                  ? item.appliedPreviousStock
                  : item.systemQuantity;
              const resulting =
                item.appliedResultingStock !== undefined
                  ? item.appliedResultingStock
                  : item.expectedStockAfter ?? item.systemQuantity;
              const diff = item.appliedDelta !== undefined ? item.appliedDelta : item.difference;

              return (
                <div
                  key={item.productId}
                  className="rounded-xl border border-slate-200 p-4 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-base font-extrabold text-slate-900">
                        {item.description}
                      </div>
                      <div className="text-xs font-mono text-slate-500">
                        {item.productCode} • {item.barcode || '—'}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 text-xs font-bold px-2.5 py-1 rounded-lg border ${getModeBadgeClass(
                        item.adjustmentMode
                      )}`}
                    >
                      {getAdjustmentModeLabel(item.adjustmentMode)}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-2 font-mono tabular-nums text-xs">
                    <div className="rounded-lg bg-slate-50 p-2 border border-slate-200">
                      <span className="block font-sans text-[11px] text-slate-500">Anterior</span>
                      <strong className="text-sm text-slate-800">{formatQty(prev)}</strong>
                    </div>
                    <div className="rounded-lg bg-slate-50 p-2 border border-slate-200">
                      <span className="block font-sans text-[11px] text-slate-500">Contado</span>
                      <strong className="text-sm text-slate-900">
                        {formatQty(item.countedQuantity)}
                      </strong>
                    </div>
                    <div className="rounded-lg bg-slate-50 p-2 border border-slate-200">
                      <span className="block font-sans text-[11px] text-slate-500">Final</span>
                      <strong className="text-sm text-slate-900">{formatQty(resulting)}</strong>
                    </div>
                    <div className="rounded-lg bg-slate-50 p-2 border border-slate-200">
                      <span className="block font-sans text-[11px] text-slate-500">Dif.</span>
                      <strong
                        className={`text-sm ${
                          diff > 0
                            ? 'text-emerald-700'
                            : diff < 0
                            ? 'text-rose-700'
                            : 'text-slate-400'
                        }`}
                      >
                        {formatSignedDelta(diff)}
                      </strong>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500 uppercase text-xs">
                  <th className="py-3 pr-3 font-bold">Produto</th>
                  <th className="py-3 px-2 font-bold">Operação</th>
                  <th className="py-3 px-2 font-bold text-right">Estoque Anterior</th>
                  <th className="py-3 px-2 font-bold text-right">Contado</th>
                  <th className="py-3 px-2 font-bold text-right">Estoque Resultante</th>
                  <th className="py-3 pl-2 font-bold text-right">Diferença</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {activeSession.items.map((item) => {
                  const prev =
                    item.appliedPreviousStock !== undefined
                      ? item.appliedPreviousStock
                      : item.systemQuantity;
                  const resulting =
                    item.appliedResultingStock !== undefined
                      ? item.appliedResultingStock
                      : item.expectedStockAfter ?? item.systemQuantity;
                  const diff =
                    item.appliedDelta !== undefined ? item.appliedDelta : item.difference;

                  return (
                    <tr key={item.productId}>
                      <td className="py-3.5 pr-3">
                        <div className="font-bold text-slate-900">{item.description}</div>
                        <div className="text-xs font-mono text-slate-500">
                          {item.productCode} • {item.barcode || '—'}
                          {item.appliedMovementId ? ` • Kardex: ${item.appliedMovementId}` : ''}
                        </div>
                      </td>
                      <td className="py-3.5 px-2">
                        <span
                          className={`inline-block text-xs font-bold px-2.5 py-1 rounded-lg border ${getModeBadgeClass(
                            item.adjustmentMode
                          )}`}
                        >
                          {getAdjustmentModeLabel(item.adjustmentMode)}
                        </span>
                      </td>
                      <td className="py-3.5 px-2 text-right font-mono font-semibold text-slate-700">
                        {formatQty(prev)}
                      </td>
                      <td className="py-3.5 px-2 text-right font-mono font-bold text-slate-900">
                        {formatQty(item.countedQuantity)}
                      </td>
                      <td className="py-3.5 px-2 text-right font-mono font-extrabold text-slate-900">
                        {formatQty(resulting)}
                      </td>
                      <td
                        className={`py-3.5 pl-2 text-right font-mono font-extrabold ${
                          diff > 0
                            ? 'text-emerald-700'
                            : diff < 0
                            ? 'text-rose-700'
                            : 'text-slate-400'
                        }`}
                      >
                        {formatSignedDelta(diff)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* ================================================================= */}
      {/* MODAL: NOVO INVENTÁRIO                                            */}
      {/* ================================================================= */}
      {isNewModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-md w-full shadow-2xl overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-lg font-extrabold text-slate-900 flex items-center gap-2">
                <ClipboardCheck size={20} className="text-emerald-600" />
                <span>Novo Inventário Scan</span>
              </h3>
              <button
                type="button"
                onClick={() => setIsNewModalOpen(false)}
                className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleCreateSession} className="p-4 sm:p-5 space-y-4">
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-600">
                Unidade ativa:{' '}
                <strong className="text-slate-900">
                  {currentCompany.tradeName || currentCompany.name}
                </strong>
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-bold text-slate-800 block">
                  Depósito / Local de Estoque *
                </label>
                <select
                  value={newLocationId}
                  onChange={(e) => setNewLocationId(e.target.value)}
                  required
                  className="w-full min-h-[52px] px-4 py-2 bg-white border-2 border-slate-300 rounded-xl text-base font-bold text-slate-900 focus:outline-hidden focus:border-emerald-600"
                >
                  {companyLocations.length === 0 ? (
                    <option value="">Nenhum depósito ativo nesta empresa</option>
                  ) : (
                    companyLocations.map((loc) => (
                      <option key={loc.id} value={loc.id}>
                        {loc.name}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-bold text-slate-800 block">
                  Identificação / Corredor (opcional)
                </label>
                <input
                  type="text"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  placeholder="Ex.: Corredor Hidráulica / Balanço Loja"
                  className="w-full min-h-[50px] px-4 py-2 bg-white border-2 border-slate-300 rounded-xl text-base text-slate-900 focus:outline-hidden focus:border-emerald-600"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-bold text-slate-800 block">
                  Observações (opcional)
                </label>
                <textarea
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  rows={2}
                  placeholder="Anotações gerais da contagem..."
                  className="w-full px-4 py-2.5 bg-white border-2 border-slate-300 rounded-xl text-base text-slate-900 focus:outline-hidden focus:border-emerald-600"
                />
              </div>

              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setIsNewModalOpen(false)}
                  className="min-h-[48px] px-5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm rounded-xl cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={!newLocationId}
                  className="min-h-[52px] px-6 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white font-extrabold text-base rounded-xl cursor-pointer"
                >
                  Iniciar Contagem
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL OBRIGATÓRIO: PRODUTO JÁ BIPADO (DUPLICIDADE - REGRA 2.5)    */}
      {/* ================================================================= */}
      {duplicateTarget && duplicatePreviews && (
        <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl border-2 border-amber-400 max-w-lg w-full shadow-2xl overflow-hidden my-auto">
            <div className="p-4 sm:p-5 bg-amber-50 border-b border-amber-200 flex items-start gap-3">
              <AlertTriangle size={26} className="text-amber-600 shrink-0 mt-0.5" />
              <div className="flex-1">
                <h3 className="text-base sm:text-lg font-extrabold text-amber-950 leading-snug">
                  ATENÇÃO! ESTE PRODUTO JÁ FOI BIPADO ANTERIORMENTE.
                </h3>
                <p className="text-xs sm:text-sm text-amber-900 mt-1">
                  Escolha o que fazer com a nova leitura. Nenhuma linha duplicada será criada e o estoque oficial continua protegido até a confirmação final.
                </p>
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-4">
              <div className="rounded-xl bg-slate-900 text-white p-4 space-y-1.5">
                <div className="text-base sm:text-lg font-extrabold leading-snug">
                  {duplicateTarget.product.description}
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-300 font-mono tabular-nums">
                  <span>
                    Já registrado:{' '}
                    <strong className="text-emerald-300 text-base">
                      {formatQty(duplicateTarget.item.countedQuantity)}{' '}
                      {duplicateTarget.product.unit || 'UN'}
                    </strong>
                  </span>
                  <span>
                    Estoque ERP: <strong className="text-white">{formatQty(duplicateTarget.currentStock)}</strong>
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-extrabold text-slate-800 block">
                  Nova Quantidade Lida ({duplicateTarget.product.unit || 'UN'})
                </label>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const cur = Number(duplicateNewQtyStr.replace(',', '.')) || 0;
                      setDuplicateNewQtyStr(String(Math.max(0, roundInventoryQty(cur - 1))));
                    }}
                    className="flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-xl border-2 border-slate-300 bg-slate-50 text-slate-900 hover:bg-slate-100 cursor-pointer"
                  >
                    <Minus size={22} />
                  </button>
                  <input
                    type="text"
                    inputMode="decimal"
                    pattern="[0-9]*[.,]?[0-9]*"
                    autoFocus
                    value={duplicateNewQtyStr}
                    onChange={(e) => setDuplicateNewQtyStr(e.target.value)}
                    className="h-[58px] flex-1 min-w-0 px-4 bg-white border-2 border-amber-400 rounded-xl text-center font-mono text-2xl font-extrabold text-slate-950 focus:outline-hidden"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const cur = Number(duplicateNewQtyStr.replace(',', '.')) || 0;
                      setDuplicateNewQtyStr(String(roundInventoryQty(cur + 1)));
                    }}
                    className="flex h-[58px] w-[58px] shrink-0 items-center justify-center rounded-xl border-2 border-slate-300 bg-slate-50 text-slate-900 hover:bg-slate-100 cursor-pointer"
                  >
                    <Plus size={22} />
                  </button>
                </div>
              </div>

              <div className="space-y-2.5">
                <button
                  type="button"
                  disabled={!duplicatePreviews.somar.valid}
                  onClick={() => handleDuplicateDecision('somar')}
                  className="w-full min-h-[58px] px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-400 text-white text-left flex items-center justify-between gap-2 cursor-pointer disabled:cursor-not-allowed"
                >
                  <div>
                    <div className="text-sm sm:text-base font-extrabold">SOMAR QUANTIDADE</div>
                    <div className="text-xs opacity-90">Soma à quantidade já registrada</div>
                  </div>
                  <div className="text-base font-mono font-extrabold shrink-0">
                    = {formatQty(duplicatePreviews.somar.resultingQuantity)}
                  </div>
                </button>

                <button
                  type="button"
                  disabled={!duplicatePreviews.substituir.valid}
                  onClick={() => handleDuplicateDecision('substituir')}
                  className="w-full min-h-[58px] px-4 py-3 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:bg-slate-200 disabled:text-slate-400 text-white text-left flex items-center justify-between gap-2 cursor-pointer disabled:cursor-not-allowed"
                >
                  <div>
                    <div className="text-sm sm:text-base font-extrabold">SUBSTITUIR QUANTIDADE</div>
                    <div className="text-xs opacity-90">Substitui pela nova quantidade</div>
                  </div>
                  <div className="text-base font-mono font-extrabold shrink-0">
                    = {formatQty(duplicatePreviews.substituir.resultingQuantity)}
                  </div>
                </button>

                <button
                  type="button"
                  disabled={!duplicatePreviews.diminuir.valid}
                  onClick={() => handleDuplicateDecision('diminuir')}
                  className="w-full min-h-[58px] px-4 py-3 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:bg-slate-200 disabled:text-slate-400 text-white text-left flex items-center justify-between gap-2 cursor-pointer disabled:cursor-not-allowed"
                >
                  <div>
                    <div className="text-sm sm:text-base font-extrabold">DIMINUIR QUANTIDADE</div>
                    <div className="text-xs opacity-90">
                      {duplicatePreviews.diminuir.valid
                        ? 'Subtrai da quantidade já registrada'
                        : duplicatePreviews.diminuir.error}
                    </div>
                  </div>
                  <div className="text-base font-mono font-extrabold shrink-0">
                    = {formatQty(duplicatePreviews.diminuir.resultingQuantity)}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setDuplicateTarget(null);
                    focusSearchField(false);
                  }}
                  className="w-full min-h-[52px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-900 font-extrabold text-sm sm:text-base cursor-pointer"
                >
                  CANCELAR (Descartar nova leitura)
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL: EDITAR ITEM CONTADO                                        */}
      {/* ================================================================= */}
      {editingItem && (
        <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-md w-full shadow-2xl overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-base font-extrabold text-slate-900">Editar Item Contado</h3>
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>
            <form onSubmit={handleSaveEditedItem} className="p-4 sm:p-5 space-y-4">
              <div className="text-base font-extrabold text-slate-900 leading-snug">
                {editingItem.description}
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-bold text-slate-700 block">
                  Modalidade de Ajuste
                </label>
                <select
                  value={editMode}
                  onChange={(e) => setEditMode(e.target.value as InventoryScanAdjustmentMode)}
                  className="w-full min-h-[50px] px-4 bg-white border-2 border-slate-300 rounded-xl text-base font-bold text-slate-900"
                >
                  <option value="substituir">Substituir Estoque</option>
                  <option value="adicionar">Adicionar ao Estoque</option>
                  <option value="diminuir">Diminuir do Estoque</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-bold text-slate-700 block">
                  Quantidade Contada ({editingItem.unit || 'UN'})
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  pattern="[0-9]*[.,]?[0-9]*"
                  value={editQtyStr}
                  onChange={(e) => setEditQtyStr(e.target.value)}
                  className="w-full min-h-[58px] px-4 bg-white border-2 border-emerald-500 rounded-xl font-mono text-2xl font-extrabold text-slate-950 text-center"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-bold text-slate-700 block">Observação</label>
                <input
                  type="text"
                  value={editReason}
                  onChange={(e) => setEditReason(e.target.value)}
                  className="w-full min-h-[48px] px-4 bg-white border-2 border-slate-300 rounded-xl text-base text-slate-900"
                />
              </div>

              <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingItem(null)}
                  className="min-h-[48px] px-5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm rounded-xl cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="min-h-[50px] px-6 bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-base rounded-xl cursor-pointer"
                >
                  Salvar Alterações
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL: DETALHES DO ITEM                                           */}
      {/* ================================================================= */}
      {detailItem && (
        <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-md w-full shadow-2xl overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-base font-extrabold text-slate-900 flex items-center gap-2">
                <Info size={18} className="text-emerald-600" />
                <span>Detalhes do Produto</span>
              </h3>
              <button
                type="button"
                onClick={() => setDetailItem(null)}
                className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>
            <div className="p-4 sm:p-5 space-y-3 text-sm text-slate-700">
              <div className="text-base font-extrabold text-slate-900">{detailItem.description}</div>
              <div className="grid grid-cols-2 gap-3 pt-1">
                <div>
                  <span className="text-xs text-slate-500 block">Código Interno</span>
                  <strong className="font-mono">{detailItem.productCode}</strong>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">Código de Barras</span>
                  <strong className="font-mono">{detailItem.barcode || '—'}</strong>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">Operação</span>
                  <strong>{getAdjustmentModeLabel(detailItem.adjustmentMode)}</strong>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">Leituras</span>
                  <strong>{detailItem.scanCount || 1}x</strong>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">Saldo na 1ª leitura</span>
                  <strong className="font-mono">
                    {formatQty(detailItem.baselineStock ?? detailItem.systemQuantity)}
                  </strong>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">Quantidade Contada</span>
                  <strong className="font-mono text-emerald-700">
                    {formatQty(detailItem.countedQuantity)}
                  </strong>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">1ª Leitura</span>
                  <strong>{formatDateTime(detailItem.firstScannedAt)}</strong>
                </div>
                <div>
                  <span className="text-xs text-slate-500 block">Última Atualização</span>
                  <strong>{formatDateTime(detailItem.lastScannedAt)}</strong>
                </div>
              </div>
              {detailItem.reason && (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                  <span className="text-xs text-slate-500 block">Observação:</span>
                  <span>{detailItem.reason}</span>
                </div>
              )}
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => setDetailItem(null)}
                  className="min-h-[48px] w-full bg-slate-900 text-white font-extrabold text-sm rounded-xl cursor-pointer"
                >
                  Fechar
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL: CANCELAR SESSÃO                                            */}
      {/* ================================================================= */}
      {cancelTargetId && (
        <div className="fixed inset-0 z-50 bg-slate-950/65 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 max-w-md w-full shadow-2xl overflow-hidden">
            <div className="p-4 sm:p-5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-base font-extrabold text-slate-900">Cancelar Sessão</h3>
              <button
                type="button"
                onClick={() => setCancelTargetId(null)}
                className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>
            <div className="p-4 sm:p-5 space-y-4">
              <p className="text-sm text-slate-600 leading-relaxed">
                A sessão será marcada como <strong>Cancelada</strong> no histórico e{' '}
                <strong>nenhuma alteração será feita no estoque oficial</strong>.
              </p>
              <input
                type="text"
                value={cancelReason}
                onChange={(e) => setCancelReason(e.target.value)}
                placeholder="Motivo do cancelamento (opcional)..."
                className="w-full min-h-[48px] px-4 bg-white border-2 border-slate-300 rounded-xl text-base text-slate-900"
              />
              <div className="flex flex-col-reverse sm:flex-row justify-end gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => setCancelTargetId(null)}
                  className="min-h-[48px] px-5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm rounded-xl cursor-pointer"
                >
                  Voltar
                </button>
                <button
                  type="button"
                  onClick={handleConfirmCancelSession}
                  className="min-h-[50px] px-5 bg-rose-600 hover:bg-rose-700 text-white font-extrabold text-sm rounded-xl cursor-pointer"
                >
                  Confirmar Cancelamento
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ================================================================= */}
      {/* MODAL OBRIGATÓRIO: CONFIRMAR APLICAÇÃO DO INVENTÁRIO (REGRA 2.7)  */}
      {/* ================================================================= */}
      {isConfirmApplyModalOpen && activeSession && reviewSummary && (
        <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border-2 border-emerald-400 max-w-md w-full shadow-2xl overflow-hidden">
            <div className="p-5 bg-emerald-50 border-b border-emerald-200 flex items-start gap-3">
              <ShieldCheck size={28} className="text-emerald-700 shrink-0 mt-0.5" />
              <div>
                <h3 className="text-lg font-extrabold text-emerald-950">
                  CONFIRMAR APLICAÇÃO DO INVENTÁRIO?
                </h3>
                <p className="text-sm text-emerald-900 mt-1 leading-relaxed">
                  Esta ação irá atualizar oficialmente o estoque dos produtos contados neste inventário. Deseja continuar?
                </p>
              </div>
            </div>

            <div className="p-5 space-y-4">
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm space-y-2 text-slate-700">
                <div className="flex justify-between gap-2">
                  <span>Sessão:</span>
                  <strong className="font-mono text-slate-900">
                    {activeSession.code || activeSession.id}
                  </strong>
                </div>
                <div className="flex justify-between gap-2">
                  <span>Depósito:</span>
                  <strong className="text-slate-900">{activeSession.locationName}</strong>
                </div>
                <div className="flex justify-between gap-2">
                  <span>Produtos conferidos:</span>
                  <strong className="font-mono text-slate-900">{reviewSummary.totalProducts}</strong>
                </div>
                <div className="flex justify-between gap-2">
                  <span>Ajustes no Kardex:</span>
                  <strong className="font-mono text-emerald-700">
                    {reviewSummary.totalProducts - reviewSummary.unchangedCount} movimentação(ões)
                  </strong>
                </div>
              </div>

              <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={isApplying}
                  onClick={() => setIsConfirmApplyModalOpen(false)}
                  className="min-h-[50px] px-5 bg-slate-100 hover:bg-slate-200 text-slate-900 font-bold text-base rounded-xl cursor-pointer disabled:opacity-50"
                >
                  Voltar
                </button>
                <button
                  type="button"
                  disabled={isApplying}
                  onClick={handleConfirmApplyInventory}
                  className="min-h-[54px] flex-1 px-5 bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-base rounded-xl shadow-xs flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
                >
                  {isApplying ? (
                    <>
                      <Loader2 size={18} className="animate-spin" />
                      <span>Aplicando...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 size={18} />
                      <span>Confirmar e Aplicar</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
