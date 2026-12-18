import {
  doc,
  getDoc,
  setDoc,
  runTransaction,
  onSnapshot,
  Unsubscribe,
} from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import {
  db,
  auth,
  APP_ENV,
  FIREBASE_PROJECT_ID,
  PRODUCTION_FIREBASE_PROJECT_ID,
  AppEnvironmentMode,
  MASTER_ADMIN_EMAIL,
  handleFirestoreError,
  OperationType,
  testFirestoreConnection,
  registerRemotePullObserver,
  registerPreLogoutSyncHandler,
  getCachedFirestoreUserProfile,
  fetchFirestoreUserProfile,
} from './firebase';
import { Database, DatabaseState } from './db';
import {
  FixedExpenseAccrualSummarySegment,
  InventoryCount,
  ManagerialFixedExpense,
  ManagerialVariableExpense,
  ProductStockBalance,
  StockMovement,
  User,
  UserPermissions,
  UserRole,
} from '../types';
import { MonitoringClient } from './monitoringClient';
import { buildAnonymousFixedExpenseAccrualSummary } from './managerialResultEngine';
import {
  InventoryScanApplyErrorCode,
  InventoryScanConcurrentConflict,
  canUserAccessInventoryScan,
  getEffectiveScanStatus,
  prepareInventoryApplicationOnState,
} from './inventoryScanService';

export type SyncOperationStatus = 'pending' | 'processing' | 'confirmed' | 'failed';
export type SyncEntityType = 'order' | 'customer' | 'product' | 'stock' | 'financial' | 'general';
export type SyncErrorCode =
  | 'OFFLINE'
  | 'AUTH_REQUIRED'
  | 'PERMISSION_DENIED'
  | 'PROFILE_INACTIVE'
  | 'DOCUMENT_TOO_LARGE'
  | 'QUOTA_EXCEEDED'
  | 'NETWORK_ERROR'
  | 'UNKNOWN';

export interface SyncOperationItem {
  id: string;
  operationKey: string;
  entityType: SyncEntityType;
  entityId?: string;
  label: string;
  status: SyncOperationStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  errorCode?: SyncErrorCode;
}

export interface SyncCommitResult {
  ok: boolean;
  syncState: 'confirmed' | 'pending_offline' | 'failed';
  operationId: string;
  errorCode?: SyncErrorCode;
  message: string;
}

export interface FirebaseSyncStatus {
  status: 'connected' | 'syncing' | 'offline' | 'error' | 'pending';
  lastSyncAt: string | null;
  lastError: string | null;
  lastErrorCode: SyncErrorCode | null;
  activeCompanyId: string;
  pendingCount: number;
  failedCount: number;
  estimatedPayloadBytes: number;
  documentSizePercent: number;
  documentSizeWarning: boolean;
  clientInstanceId: string;
  queue: SyncOperationItem[];
}

export interface LogoutSyncFlushResult {
  attempted: boolean;
  synced: boolean;
  confirmedInCloud: boolean;
  reason: 'already_synced' | 'synced' | 'offline' | 'auth_required' | 'timeout' | 'error' | 'still_pending';
  message: string;
  metadata: ReturnType<typeof FirebaseSyncService.getLocalBackupSyncMetadata>;
}

export interface InventoryScanCloudCommitResult {
  ok: boolean;
  code?: InventoryScanApplyErrorCode;
  message: string;
  appliedSession?: InventoryCount;
  conflicts?: InventoryScanConcurrentConflict[];
  serverBalances?: ProductStockBalance[];
  serverMovements?: StockMovement[];
  estimatedDocBytes?: number;
}

export interface InventoryScanDraftSyncResult {
  ok: boolean;
  synced: boolean;
  message: string;
  session?: InventoryCount;
  estimatedDocBytes?: number;
}

export interface SyncStorageKeysConfig {
  appEnv: AppEnvironmentMode;
  projectId: string;
  syncQueueKey: string;
  quotaPauseKey: string;
}

export function resolveSyncStorageKeys(options?: {
  appEnv?: AppEnvironmentMode;
  projectId?: string;
}): SyncStorageKeysConfig {
  const effectiveEnv: AppEnvironmentMode = options?.appEnv ?? APP_ENV;
  const effectiveProjectId = String(options?.projectId ?? FIREBASE_PROJECT_ID ?? '').trim();

  if (effectiveEnv === 'homologacao') {
    if (!effectiveProjectId) {
      throw new Error(
        '[Sincronização • Homologação] Bloqueado: projectId de homologação é obrigatório para isolar a fila offline e o controle de quota.'
      );
    }
    if (
      PRODUCTION_FIREBASE_PROJECT_ID &&
      effectiveProjectId.toLowerCase() === PRODUCTION_FIREBASE_PROJECT_ID.toLowerCase()
    ) {
      throw new Error(
        `[Sincronização • Homologação] Bloqueado: não é permitido associar fila/quota de homologação ao projeto de produção (${PRODUCTION_FIREBASE_PROJECT_ID}).`
      );
    }
    const slug = effectiveProjectId
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'staging';
    return {
      appEnv: 'homologacao',
      projectId: effectiveProjectId,
      syncQueueKey: `omni_erp_sync_queue_v1_hml_${slug}`,
      quotaPauseKey: `omni_erp_firestore_quota_pause_until_v1_hml_${slug}`,
    };
  }

  return {
    appEnv: 'producao',
    projectId: effectiveProjectId,
    syncQueueKey: 'omni_erp_sync_queue_v1',
    quotaPauseKey: 'omni_erp_firestore_quota_pause_until_v1',
  };
}

const RESOLVED_SYNC_STORAGE_KEYS = resolveSyncStorageKeys();
const SYNC_QUEUE_STORAGE_KEY = RESOLVED_SYNC_STORAGE_KEYS.syncQueueKey;
const QUOTA_PAUSE_STORAGE_KEY = RESOLVED_SYNC_STORAGE_KEYS.quotaPauseKey;
const SYNC_DEBOUNCE_MS = 1500; // Coalesce alterações rápidas (>= 1s) sem perder agilidade multi-computador
const MAX_FIRESTORE_DOC_BYTES = 1048576; // 1 MiB (limite oficial por documento do Cloud Firestore)
const DOC_SIZE_WARNING_THRESHOLD = 0.75; // Alerta preventivo a partir de 75% (~786 KB)
const DOC_SIZE_SAFE_CEILING_BYTES = 1020000; // Margem de segurança abaixo de 1 MiB
const DOC_SIZE_HARD_CEILING_BYTES = 1038000;
const CLIENT_INSTANCE_ID = `inst-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// Chaves de visualização estritamente locais (não devem gerar gravações remotas nem sobrescrever outros computadores)
const EPHEMERAL_LOCAL_STATE_KEYS = new Set<keyof DatabaseState>([
  'currentCompanyId',
  'currentUserId',
]);

const VALID_ERP_SYNC_STATE_KEYS = new Set<keyof DatabaseState>([
  'companies',
  'users',
  'deletedUserIds',
  'currentCompanyId',
  'currentUserId',
  'stockLocations',
  'products',
  'components',
  'stockBalances',
  'stockMovements',
  'customers',
  'suppliers',
  'orders',
  'cashRegisters',
  'accountsReceivable',
  'accountsPayable',
  'purchaseOrders',
  'purchaseReceipts',
  'productionOrders',
  'transferOrders',
  'inventoryCounts',
  'auditLogs',
  'auditLogsClearedAt',
  'printerConfig',
  'hideOverdueAlert',
  'stockControlConfig',
  'paymentMethods',
  'financialAccounts',
  'paymentTermsList',
  'sidebarMenuConfig',
  'deliveryRoutes',
  'deliveryDrivers',
  'deliveryVehicles',
  'deliveryManifests',
  'marketAreas',
  'states',
  'cities',
  'neighborhoods',
  'companyStockTransfers',
  'chartOfAccounts',
  'nfeImportHistory',
  'supplierProductMappings',
  'salesReturns',
  'customerVouchers',
  'userDashboardPreferences',
]);

// Chaves graváveis em state para cada perfil RBAC (espelho estrito de firestore.rules).
// Nota: currentCompanyId e currentUserId são omitidos de diffs parciais de não-admins para
// evitar sobrescrever a empresa/usuário visualizado em outros dispositivos.
const GERENTE_WRITABLE_KEYS = new Set<keyof DatabaseState>([
  'stockLocations',
  'products',
  'components',
  'stockBalances',
  'stockMovements',
  'customers',
  'suppliers',
  'orders',
  'cashRegisters',
  'accountsReceivable',
  'accountsPayable',
  'purchaseOrders',
  'purchaseReceipts',
  'productionOrders',
  'transferOrders',
  'inventoryCounts',
  'auditLogs',
  'printerConfig',
  'hideOverdueAlert',
  'stockControlConfig',
  'paymentMethods',
  'financialAccounts',
  'paymentTermsList',
  'deliveryRoutes',
  'deliveryDrivers',
  'deliveryVehicles',
  'deliveryManifests',
  'marketAreas',
  'states',
  'cities',
  'neighborhoods',
  'companyStockTransfers',
  'chartOfAccounts',
  'nfeImportHistory',
  'supplierProductMappings',
  'salesReturns',
  'customerVouchers',
  'userDashboardPreferences',
]);

const FINANCEIRO_WRITABLE_KEYS = new Set<keyof DatabaseState>([
  'accountsReceivable',
  'accountsPayable',
  'cashRegisters',
  'financialAccounts',
  'chartOfAccounts',
  'paymentMethods',
  'paymentTermsList',
  'customerVouchers',
  'customers',
  'suppliers',
  'purchaseOrders',
  'purchaseReceipts',
  'nfeImportHistory',
  'supplierProductMappings',
  'products',
  'stockBalances',
  'stockMovements',
  'auditLogs',
  'printerConfig',
  'hideOverdueAlert',
  'userDashboardPreferences',
]);

const BALCONISTA_WRITABLE_KEYS = new Set<keyof DatabaseState>([
  'orders',
  'customers',
  'products',
  'stockBalances',
  'stockMovements',
  'cashRegisters',
  'accountsReceivable',
  'salesReturns',
  'customerVouchers',
  'auditLogs',
  'printerConfig',
  'hideOverdueAlert',
  'userDashboardPreferences',
]);

const SUB_ITEM_TO_WRITABLE_STATE_KEYS: Record<string, (keyof DatabaseState)[]> = {
  pos: ['orders', 'customers', 'products', 'stockBalances', 'stockMovements', 'cashRegisters', 'accountsReceivable', 'customerVouchers', 'salesReturns'],
  orders: ['orders', 'customers', 'products', 'stockBalances', 'stockMovements', 'cashRegisters', 'accountsReceivable', 'customerVouchers', 'salesReturns'],
  orders_quotes: ['orders', 'customers', 'products', 'stockBalances', 'stockMovements', 'cashRegisters', 'accountsReceivable', 'customerVouchers', 'salesReturns'],
  orders_history: ['orders', 'customers', 'products', 'stockBalances', 'stockMovements', 'cashRegisters', 'accountsReceivable', 'customerVouchers', 'salesReturns'],
  external_sales: ['orders', 'customers', 'products', 'stockBalances', 'stockMovements', 'accountsReceivable', 'customerVouchers', 'salesReturns'],
  sales_returns: ['salesReturns', 'orders', 'customers', 'products', 'stockBalances', 'stockMovements', 'accountsReceivable', 'customerVouchers', 'cashRegisters'],
  products: ['products', 'components', 'stockBalances', 'stockMovements', 'stockLocations', 'supplierProductMappings'],
  gestao_facil_scan: ['products', 'auditLogs'],
  customers: ['customers', 'accountsReceivable', 'customerVouchers', 'deliveryRoutes', 'marketAreas', 'states', 'cities', 'neighborhoods'],
  suppliers: ['suppliers', 'supplierProductMappings'],
  stock_locations: ['stockLocations', 'stockBalances', 'stockMovements', 'transferOrders', 'companyStockTransfers', 'inventoryCounts'],
  purchases: ['purchaseOrders', 'purchaseReceipts', 'suppliers', 'products', 'components', 'stockBalances', 'stockMovements', 'accountsPayable', 'nfeImportHistory', 'supplierProductMappings'],
  purchases_nfe: ['purchaseOrders', 'purchaseReceipts', 'suppliers', 'products', 'components', 'stockBalances', 'stockMovements', 'accountsPayable', 'nfeImportHistory', 'supplierProductMappings'],
  stock_transfers: ['transferOrders', 'companyStockTransfers', 'stockLocations', 'stockBalances', 'stockMovements', 'products'],
  inventory: ['inventoryCounts', 'stockLocations', 'stockBalances', 'stockMovements', 'products'],
  stock_movements: ['stockMovements', 'stockBalances', 'stockLocations'],
  bom_composition: ['products', 'components'],
  components_catalog: ['components', 'products'],
  production_orders: ['productionOrders', 'products', 'components', 'stockBalances', 'stockMovements'],
  delivery_manifests: ['deliveryManifests', 'orders', 'deliveryRoutes', 'deliveryDrivers', 'deliveryVehicles'],
  delivery_routes: ['deliveryRoutes', 'customers', 'neighborhoods', 'cities'],
  delivery_drivers: ['deliveryDrivers'],
  delivery_vehicles: ['deliveryVehicles'],
  delivery_market_areas: ['marketAreas'],
  delivery_neighborhoods: ['neighborhoods', 'cities', 'states', 'deliveryRoutes'],
  delivery_cities: ['cities', 'states', 'marketAreas', 'deliveryRoutes'],
  delivery_states: ['states'],
  pricing_calculator: ['products', 'components'],
  batch_pricing: ['products', 'components'],
  cash_flow: ['cashRegisters', 'accountsReceivable', 'accountsPayable', 'financialAccounts', 'chartOfAccounts'],
  accounts_receivable: ['accountsReceivable', 'orders', 'customers', 'cashRegisters', 'financialAccounts', 'customerVouchers'],
  accounts_payable: ['accountsPayable', 'suppliers', 'cashRegisters', 'financialAccounts', 'purchaseOrders'],
  customer_vouchers: ['customerVouchers', 'customers', 'accountsReceivable', 'cashRegisters', 'financialAccounts'],
  chart_of_accounts: ['chartOfAccounts'],
  cash_register: ['cashRegisters', 'financialAccounts', 'orders', 'accountsReceivable', 'accountsPayable'],
  payment_methods: ['paymentMethods'],
  financial_accounts: ['financialAccounts'],
  payment_terms: ['paymentTermsList'],
  excel_tools: ['products', 'components', 'customers', 'suppliers', 'stockBalances', 'stockMovements', 'orders'],
  settings_preferences: ['hideOverdueAlert', 'stockControlConfig', 'userDashboardPreferences'],
  settings_printer: ['printerConfig'],
  settings_labels: ['printerConfig'],
};

const MENU_SECTION_TO_WRITABLE_STATE_KEYS: Record<string, (keyof DatabaseState)[]> = {
  vendas: ['orders', 'customers', 'products', 'stockBalances', 'stockMovements', 'cashRegisters', 'accountsReceivable', 'customerVouchers', 'salesReturns'],
  cadastros: ['products', 'components', 'customers', 'suppliers', 'stockLocations', 'stockBalances', 'stockMovements', 'supplierProductMappings'],
  compras: ['purchaseOrders', 'purchaseReceipts', 'suppliers', 'products', 'components', 'stockBalances', 'stockMovements', 'accountsPayable', 'nfeImportHistory', 'supplierProductMappings'],
  estoque: ['stockLocations', 'stockBalances', 'stockMovements', 'transferOrders', 'companyStockTransfers', 'inventoryCounts', 'products'],
  producao: ['productionOrders', 'products', 'components', 'stockBalances', 'stockMovements'],
  expedicao: ['deliveryManifests', 'deliveryRoutes', 'deliveryDrivers', 'deliveryVehicles', 'marketAreas', 'states', 'cities', 'neighborhoods', 'orders'],
  precificacao: ['products', 'components'],
  financeiro: ['cashRegisters', 'accountsReceivable', 'accountsPayable', 'customerVouchers', 'chartOfAccounts', 'paymentMethods', 'financialAccounts', 'paymentTermsList'],
  importacao: ['products', 'components', 'customers', 'suppliers', 'stockBalances', 'stockMovements', 'orders'],
  configuracoes: ['printerConfig', 'hideOverdueAlert', 'stockControlConfig', 'userDashboardPreferences'],
};

const VENDEDOR_EXTERNO_WRITABLE_KEYS = new Set<keyof DatabaseState>([
  'orders',
  'customers',
  'stockBalances',
  'stockMovements',
  'accountsReceivable',
  'salesReturns',
  'auditLogs',
  'printerConfig',
  'hideOverdueAlert',
  'userDashboardPreferences',
]);

export function getWritableKeysForRole(
  role: UserRole | undefined,
  _actorCompanyId: string | undefined,
  _rootCompanyId: string,
  actorPermissions?: Partial<UserPermissions> | null
): Set<keyof DatabaseState> {
  if (role === 'gerente') {
    return new Set(GERENTE_WRITABLE_KEYS);
  }

  // Para todos os perfis operacionais (Balconista, Financeiro e Vendedor Externo),
  // parte do conjunto base do perfil e adiciona automaticamente todas as chaves
  // operacionais correspondentes aos menus/submenus/flags liberados pelo Administrador
  // no cadastro do usuário — sempre restrito ao conjunto operacional (GERENTE_WRITABLE_KEYS),
  // nunca liberando chaves exclusivas de Admin (companies, users, deletedUserIds,
  // sidebarMenuConfig, auditLogsClearedAt).
  const baseKeys =
    role === 'financeiro'
      ? FINANCEIRO_WRITABLE_KEYS
      : role === 'vendedor_externo'
      ? VENDEDOR_EXTERNO_WRITABLE_KEYS
      : BALCONISTA_WRITABLE_KEYS;

  const keys = new Set<keyof DatabaseState>(baseKeys);
  const addOperationalKeys = (list: (keyof DatabaseState)[] | undefined) => {
    if (!list) return;
    for (const key of list) {
      if (GERENTE_WRITABLE_KEYS.has(key)) {
        keys.add(key);
      }
    }
  };

  if (actorPermissions) {
    if (Array.isArray(actorPermissions.allowedSubItems)) {
      for (const subId of actorPermissions.allowedSubItems) {
        addOperationalKeys(SUB_ITEM_TO_WRITABLE_STATE_KEYS[subId]);
      }
    } else if (Array.isArray(actorPermissions.allowedMenuSections)) {
      for (const secId of actorPermissions.allowedMenuSections) {
        addOperationalKeys(MENU_SECTION_TO_WRITABLE_STATE_KEYS[secId]);
      }
    }

    if (actorPermissions.canEditProducts) {
      addOperationalKeys(['products', 'components']);
    }
    if (actorPermissions.canAccessPurchases) {
      addOperationalKeys(MENU_SECTION_TO_WRITABLE_STATE_KEYS.compras);
    }
    if (actorPermissions.canAccessProduction) {
      addOperationalKeys(MENU_SECTION_TO_WRITABLE_STATE_KEYS.producao);
    }
    if (actorPermissions.canAdjustStock) {
      addOperationalKeys(MENU_SECTION_TO_WRITABLE_STATE_KEYS.estoque);
    }
    if (actorPermissions.canAccessFinancial && !Array.isArray(actorPermissions.allowedSubItems)) {
      addOperationalKeys(MENU_SECTION_TO_WRITABLE_STATE_KEYS.financeiro);
    }
  }

  return keys;
}

/**
 * Remove recursivamente campos 'undefined' e ordena as chaves de objetos alfabeticamente
 * para evitar erros na serialização do Firestore e garantir comparações determinísticas
 * entre objetos em memória (ordem de inserção JS) e documentos vindos do Firestore (ordem alfabética).
 */
function sanitizeForFirestore(obj: any): any {
  if (obj === null || obj === undefined) {
    return null;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeForFirestore(item));
  }
  if (typeof obj === 'object') {
    const cleaned: Record<string, any> = {};
    for (const key of Object.keys(obj).sort()) {
      const val = obj[key];
      if (val !== undefined) {
        cleaned[key] = sanitizeForFirestore(val);
      }
    }
    return cleaned;
  }
  return obj;
}

function cloneValue<T>(val: T): T {
  if (val === null || val === undefined || typeof val !== 'object') {
    return val;
  }
  return JSON.parse(JSON.stringify(val));
}

function estimateUtf8ByteSize(obj: unknown): number {
  try {
    const serialized = JSON.stringify(obj);
    if (!serialized) return 0;
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(serialized).length;
    }
    return serialized.length * 2;
  } catch {
    return 0;
  }
}

function sanitizeStateKeysForFirestore(stateObj: Record<string, any>): Record<string, any> {
  const sanitized: Record<string, any> = {};
  for (const key of Object.keys(stateObj)) {
    if (!VALID_ERP_SYNC_STATE_KEYS.has(key as keyof DatabaseState)) continue;
    const val = stateObj[key];
    if (val === undefined || val === null) continue;
    sanitized[key] = sanitizeForFirestore(val);
  }
  return sanitized;
}

/**
 * Retorna sempre o ID raiz da empresa Matriz para centralizar a sincronização
 * mesmo quando o operador alterna a visualização para uma filial.
 */
function getSyncRootCompanyId(): string {
  const state = Database.getState();
  const matriz = state.companies?.find((c) => c.type === 'matriz') || state.companies?.[0];
  return matriz?.id || 'comp-matriz';
}

/**
 * Constrói o mapa de empresas/filiais válidas e únicas (id -> ativo: boolean)
 * para validação direta nas regras de segurança do Firestore.
 */
export function buildRegisteredCompanyIds(
  companies: DatabaseState['companies'] | undefined,
  rootCompanyId: string = 'comp-matriz'
): Record<string, boolean> {
  const registry: Record<string, boolean> = {};
  const validIdPattern = /^comp-[a-zA-Z0-9_-]{1,120}$/;

  if (Array.isArray(companies)) {
    for (const comp of companies) {
      if (comp && typeof comp.id === 'string' && validIdPattern.test(comp.id)) {
        if (!(comp.id in registry)) {
          registry[comp.id] = comp.status !== 'inativo';
        }
      }
    }
  }

  registry[rootCompanyId] = true;
  return registry;
}

/**
 * Garante que a empresa raiz (comp-matriz) permaneça sempre na posição 0 de state.companies,
 * requisito exigido pelas regras de segurança do Firestore para acesso de operadores de filiais.
 */
export function ensureMatrizFirstInCompanies(
  companies: DatabaseState['companies'] | undefined,
  rootCompanyId: string = 'comp-matriz'
): DatabaseState['companies'] {
  if (!Array.isArray(companies) || companies.length <= 1) {
    return Array.isArray(companies) ? [...companies] : [];
  }
  const matrizIndex = companies.findIndex((c) => c?.id === rootCompanyId);
  if (matrizIndex <= 0) {
    return [...companies];
  }
  const next = [...companies];
  const [matriz] = next.splice(matrizIndex, 1);
  next.unshift(matriz);
  return next;
}

/**
 * Verifica se um companyId está devidamente registrado e ativo no mapa registeredCompanyIds
 * gerado para o documento central /erp_sync/comp-matriz.
 */
export function verifyCompanyRegisteredForSync(
  companyId: string | undefined | null,
  companies: DatabaseState['companies'] | undefined,
  rootCompanyId: string = 'comp-matriz'
): boolean {
  if (!companyId || typeof companyId !== 'string') return false;
  const registry = buildRegisteredCompanyIds(companies, rootCompanyId);
  return registry[companyId] === true;
}

export const MANAGERIAL_VARIABLE_EXPENSES_COLLECTION = 'managerial_variable_expenses';
export const VALID_VARIABLE_EXPENSE_COMPANY_ID_REGEX = /^comp-[a-zA-Z0-9_-]{1,120}$/;

export function isValidVariableExpenseCompanyId(companyId: unknown): companyId is string {
  return (
    typeof companyId === 'string' &&
    VALID_VARIABLE_EXPENSE_COMPANY_ID_REGEX.test(companyId.trim())
  );
}

/**
 * Valida estruturalmente um registro de Despesa Variável Gerencial (alinhado às Firestore Rules),
 * garantindo vínculo obrigatório de empresa (companyId), vigências íntegras e bloqueio de
 * valor_fixo_pedido para escopo de produto.
 */
export function isValidManagerialVariableExpenseRecord(
  item: unknown,
  expectedCompanyId?: string
): item is ManagerialVariableExpense {
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, any>;
  if (typeof rec.id !== 'string' || rec.id.trim().length === 0 || rec.id.length > 128) return false;
  if (!isValidVariableExpenseCompanyId(rec.companyId)) return false;
  if (expectedCompanyId && rec.companyId !== expectedCompanyId) return false;
  if (
    typeof rec.description !== 'string' ||
    rec.description.trim().length === 0 ||
    rec.description.length > 200
  ) {
    return false;
  }
  if (rec.scope !== 'geral' && rec.scope !== 'produto') return false;
  if (
    rec.calculationType !== 'percentual' &&
    rec.calculationType !== 'valor_fixo_unidade' &&
    rec.calculationType !== 'valor_fixo_pedido'
  ) {
    return false;
  }
  if (rec.scope === 'produto') {
    if (rec.calculationType === 'valor_fixo_pedido') return false;
    if (typeof rec.productId !== 'string' || rec.productId.trim().length === 0) return false;
  }
  if (typeof rec.rate !== 'number' || !Number.isFinite(rec.rate) || rec.rate <= 0) return false;
  if (typeof rec.startDate !== 'string' || rec.startDate.length !== 10) return false;
  if (rec.endDate !== undefined && rec.endDate !== null && (typeof rec.endDate !== 'string' || rec.endDate.length !== 10)) {
    return false;
  }
  if (rec.status !== 'ativo' && rec.status !== 'inativo') return false;
  if (!Array.isArray(rec.valueHistory) || rec.valueHistory.length < 1 || rec.valueHistory.length > 200) {
    return false;
  }
  for (const h of rec.valueHistory) {
    if (!h || typeof h !== 'object') return false;
    if (typeof h.id !== 'string' || h.id.trim().length === 0) return false;
    if (typeof h.rate !== 'number' || !Number.isFinite(h.rate) || h.rate <= 0) return false;
    if (
      h.calculationType !== 'percentual' &&
      h.calculationType !== 'valor_fixo_unidade' &&
      h.calculationType !== 'valor_fixo_pedido'
    ) {
      return false;
    }
    if (rec.scope === 'produto' && h.calculationType === 'valor_fixo_pedido') return false;
    if (typeof h.effectiveFrom !== 'string' || h.effectiveFrom.length !== 10) return false;
    if (
      h.effectiveTo !== undefined &&
      h.effectiveTo !== null &&
      (typeof h.effectiveTo !== 'string' || h.effectiveTo.length !== 10)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Filtra, valida e deduplica por `id` (mantendo maior `updatedAt`) somente as despesas
 * variáveis pertencentes estritamente à empresa informada.
 */
export function filterValidVariableExpensesForCompany(
  items: unknown,
  companyId: string
): ManagerialVariableExpense[] {
  if (!isValidVariableExpenseCompanyId(companyId) || !Array.isArray(items)) {
    return [];
  }
  const byId = new Map<string, ManagerialVariableExpense>();
  for (const raw of items) {
    if (!isValidManagerialVariableExpenseRecord(raw, companyId)) continue;
    const prev = byId.get(raw.id);
    if (!prev || (raw.updatedAt || '') >= (prev.updatedAt || '')) {
      byId.set(raw.id, cloneValue(raw));
    }
  }
  return Array.from(byId.values()).sort(
    (a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || a.id.localeCompare(b.id)
  );
}

export interface ReconcileCompanyVariableExpensesResult {
  mergedItems: ManagerialVariableExpense[];
  localUnsyncedChanges: boolean;
  remoteChanged: boolean;
  rejectedCrossCompanyCount: number;
  rejectedInvalidCount: number;
}

/**
 * Reconcilia de forma determinística as despesas variáveis de UMA única empresa
 * (/managerial_variable_expenses/{companyId}), garantindo:
 * - Isolamento absoluto entre Matriz e Filial (rejeita itens de outra empresa ou sem companyId).
 * - Preservação da versão mais recente por `id` e `updatedAt` (nunca sobrescreve mais nova por antiga).
 * - Preservação integral do histórico (`valueHistory`) e de correções no lançamento original.
 * - Suporte seguro a criação/edição concorrente, reconexão offline e exclusões intencionais.
 */
export function reconcileCompanyVariableExpenses(
  localItems: ManagerialVariableExpense[] | undefined,
  remoteItems: ManagerialVariableExpense[] | undefined,
  companyId: string,
  options?: { baseRemoteItems?: ManagerialVariableExpense[] | null }
): ReconcileCompanyVariableExpensesResult {
  if (!isValidVariableExpenseCompanyId(companyId)) {
    return {
      mergedItems: [],
      localUnsyncedChanges: false,
      remoteChanged: false,
      rejectedCrossCompanyCount: 0,
      rejectedInvalidCount:
        (Array.isArray(localItems) ? localItems.length : 0) +
        (Array.isArray(remoteItems) ? remoteItems.length : 0),
    };
  }

  let rejectedCrossCompanyCount = 0;
  let rejectedInvalidCount = 0;

  const indexValidForCompany = (list: unknown): Map<string, ManagerialVariableExpense> => {
    const map = new Map<string, ManagerialVariableExpense>();
    if (!Array.isArray(list)) return map;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') {
        rejectedInvalidCount += 1;
        continue;
      }
      const rawCompanyId = (raw as Record<string, any>).companyId;
      if (isValidVariableExpenseCompanyId(rawCompanyId) && rawCompanyId !== companyId) {
        rejectedCrossCompanyCount += 1;
        continue;
      }
      if (!isValidManagerialVariableExpenseRecord(raw, companyId)) {
        rejectedInvalidCount += 1;
        continue;
      }
      const prev = map.get(raw.id);
      if (!prev || (raw.updatedAt || '') >= (prev.updatedAt || '')) {
        map.set(raw.id, cloneValue(raw));
      }
    }
    return map;
  };

  const localById = indexValidForCompany(localItems);
  const remoteById = indexValidForCompany(remoteItems);
  const hasBase = Array.isArray(options?.baseRemoteItems);
  const baseById = new Map<string, ManagerialVariableExpense>();
  if (hasBase && options?.baseRemoteItems) {
    for (const b of options.baseRemoteItems) {
      if (isValidManagerialVariableExpenseRecord(b, companyId)) {
        baseById.set(b.id, cloneValue(b));
      }
    }
  }

  const allIds = new Set<string>([...localById.keys(), ...remoteById.keys()]);
  const mergedList: ManagerialVariableExpense[] = [];
  let localUnsyncedChanges = false;
  let remoteChanged = false;

  for (const id of allIds) {
    const local = localById.get(id);
    const remote = remoteById.get(id);
    const base = baseById.get(id);

    if (local && remote) {
      const localTs = local.updatedAt || '';
      const remoteTs = remote.updatedAt || '';
      if (localTs > remoteTs) {
        mergedList.push(cloneValue(local));
        localUnsyncedChanges = true;
      } else if (remoteTs > localTs) {
        mergedList.push(cloneValue(remote));
        remoteChanged = true;
      } else {
        const localJson = JSON.stringify(sanitizeForFirestore(local));
        const remoteJson = JSON.stringify(sanitizeForFirestore(remote));
        if (localJson === remoteJson) {
          mergedList.push(cloneValue(remote));
        } else if (local.valueHistory.length >= remote.valueHistory.length) {
          mergedList.push(cloneValue(local));
          localUnsyncedChanges = true;
        } else {
          mergedList.push(cloneValue(remote));
          remoteChanged = true;
        }
      }
    } else if (local && !remote) {
      // Se existia na base remota anterior e não foi alterado localmente após a base, respeita exclusão remota
      if (hasBase && base && (local.updatedAt || '') <= (base.updatedAt || '')) {
        remoteChanged = true;
      } else {
        mergedList.push(cloneValue(local));
        localUnsyncedChanges = true;
      }
    } else if (!local && remote) {
      // Se existia na base remota anterior, não foi alterado remotamente após a base e sumiu localmente -> exclusão local intencional
      if (hasBase && base && (remote.updatedAt || '') <= (base.updatedAt || '')) {
        localUnsyncedChanges = true;
      } else {
        mergedList.push(cloneValue(remote));
        remoteChanged = true;
      }
    }
  }

  mergedList.sort(
    (a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || a.id.localeCompare(b.id)
  );

  return {
    mergedItems: mergedList,
    localUnsyncedChanges,
    remoteChanged,
    rejectedCrossCompanyCount,
    rejectedInvalidCount,
  };
}

export interface ManagerialVariableExpensesDocPayload {
  companyId: string;
  updatedAt: string;
  updatedBy: string;
  version: number;
  items: ManagerialVariableExpense[];
}

/**
 * Monta o payload oficial de um documento `/managerial_variable_expenses/{companyId}`
 * com versão monotônica não decrescente e itens estritamente filtrados pela empresa.
 */
export function buildManagerialVariableExpensesDocPayload(params: {
  companyId: string;
  updatedByUid: string;
  items: ManagerialVariableExpense[];
  previousVersion?: number | null;
  nowIso?: string;
}): ManagerialVariableExpensesDocPayload {
  const { companyId, updatedByUid, items, previousVersion, nowIso } = params;
  if (!isValidVariableExpenseCompanyId(companyId)) {
    throw new Error(`companyId inválido para documento de despesas variáveis: '${String(companyId)}'.`);
  }
  if (typeof updatedByUid !== 'string' || updatedByUid.trim().length === 0) {
    throw new Error('updatedByUid obrigatório para montar payload de despesas variáveis.');
  }
  const filtered = filterValidVariableExpensesForCompany(items, companyId);
  const sanitizedItems = sanitizeForFirestore(filtered) as ManagerialVariableExpense[];
  const candidateVersion = Date.now() * 1000 + Math.floor(Math.random() * 1000);
  const minVersion =
    typeof previousVersion === 'number' && Number.isFinite(previousVersion) && previousVersion >= 0
      ? Math.floor(previousVersion) + 1
      : 1;
  return {
    companyId,
    updatedAt: nowIso || new Date().toISOString(),
    updatedBy: updatedByUid,
    version: Math.max(candidateVersion, minVersion),
    items: sanitizedItems,
  };
}

/**
 * Remove qualquer campo de senha em texto claro de uma lista de usuários sem alterar os demais dados
 */
export function stripLegacyPasswordsFromUsers(users: DatabaseState['users'] | undefined): {
  users: DatabaseState['users'];
  hadLegacyPasswords: boolean;
} {
  let hadLegacyPasswords = false;
  const cleaned = (users || []).map((userItem) => {
    if (userItem && 'password' in userItem) {
      hadLegacyPasswords = true;
      const { password: _removedPassword, ...userWithoutPassword } = userItem;
      return userWithoutPassword;
    }
    return userItem;
  });
  return { users: cleaned as DatabaseState['users'], hadLegacyPasswords };
}

export function isQuotaExceededError(err: unknown): boolean {
  const rawCode = String((err as any)?.code || '').toLowerCase();
  const rawMessage = err instanceof Error ? err.message : String(err || '');
  const lowerMsg = rawMessage.toLowerCase();
  return (
    rawCode === 'resource-exhausted' ||
    lowerMsg.includes('resource-exhausted') ||
    lowerMsg.includes('quota exceeded') ||
    lowerMsg.includes('quota limit exceeded') ||
    lowerMsg.includes('free daily write units') ||
    lowerMsg.includes('free daily read units')
  );
}

export function classifyFirestoreError(err: unknown): { code: SyncErrorCode; message: string; isTransient: boolean } {
  const rawCode = String((err as any)?.code || '').toLowerCase();
  const rawMessage = err instanceof Error ? err.message : String(err || '');
  const lowerMsg = rawMessage.toLowerCase();

  // 1) Cota diária excedida (RESOURCE_EXHAUSTED) — NUNCA classificar como erro simples de internet
  if (isQuotaExceededError(err)) {
    return {
      code: 'QUOTA_EXCEEDED',
      message:
        'A sincronização na nuvem está temporariamente indisponível. Suas alterações foram salvas neste dispositivo e serão reenviadas automaticamente.',
      isTransient: false,
    };
  }

  // 2) Permissão negada e autenticação
  if (rawCode === 'unauthenticated' || lowerMsg.includes('unauthenticated')) {
    return {
      code: 'AUTH_REQUIRED',
      message: 'Sessão de autenticação expirada no Firebase. Faça login novamente para sincronizar os dados na nuvem.',
      isTransient: false,
    };
  }

  if (rawCode === 'permission-denied' || lowerMsg.includes('missing or insufficient permissions')) {
    return {
      code: 'PERMISSION_DENIED',
      message:
        'Permissão negada pelo Firebase Firestore. Verifique se o perfil do usuário e o vínculo com a empresa/filial estão ativos.',
      isTransient: false,
    };
  }

  // 3) Tamanho de documento
  if (
    lowerMsg.includes('maximum size') ||
    lowerMsg.includes('exceeds the maximum') ||
    lowerMsg.includes('1,048,576') ||
    lowerMsg.includes('document_too_large')
  ) {
    return {
      code: 'DOCUMENT_TOO_LARGE',
      message:
        'Não foi possível concluir a sincronização desta operação com a nuvem no momento. Os dados permanecem salvos localmente e o suporte técnico foi notificado.',
      isTransient: false,
    };
  }

  // 4) Dispositivo realmente offline ou serviço temporariamente indisponível (UNAVAILABLE)
  if (
    (typeof navigator !== 'undefined' && navigator.onLine === false) ||
    (rawCode === 'failed-precondition' && lowerMsg.includes('offline')) ||
    lowerMsg.includes('client is offline') ||
    lowerMsg.includes('failed to fetch') ||
    lowerMsg.includes('network')
  ) {
    return {
      code: 'OFFLINE',
      message: 'Sem conexão com a internet. As alterações foram preservadas localmente e serão sincronizadas quando a conexão voltar.',
      isTransient: true,
    };
  }

  if (rawCode === 'unavailable' || lowerMsg.includes('could not reach cloud firestore')) {
    return {
      code: 'OFFLINE',
      message: 'Servidor Firebase temporariamente indisponível (UNAVAILABLE). As alterações estão salvas localmente e serão reenviadas.',
      isTransient: true,
    };
  }

  // 5) Timeout ou conflito abortado
  if (rawCode === 'deadline-exceeded' || lowerMsg.includes('deadline-exceeded') || rawCode === 'aborted') {
    return {
      code: 'NETWORK_ERROR',
      message:
        'Tempo limite excedido ao contatar o Firebase. Suas alterações foram mantidas localmente; clique em Sincronizar para tentar novamente.',
      isTransient: true,
    };
  }

  return {
    code: 'UNKNOWN',
    message: rawMessage || 'Erro inesperado ao sincronizar com o Firebase Firestore.',
    isTransient: false,
  };
}

/**
 * Monta o payload oficial de escrita em /erp_sync/{companyId} garantindo:
 * 1) Remoção de 'password' em qualquer posição de state.users
 * 2) Exclusividade de alteração de state.users e registeredCompanyIds para Administrador
 * 3) Envio diferencial (somente módulos alterados) tanto para Admin quanto para operadores,
 *    reduzindo drasticamente latência multi-computador e consumo de cota no Firestore.
 */
function canonicalizeAuditLogs<T extends Record<string, any>>(
  logs: T[] | undefined | null,
  maxItems?: number
): T[] {
  if (!Array.isArray(logs)) return [];
  const sorted = [...logs]
    .filter((item) => item && typeof item === 'object')
    .sort((a, b) => {
      const ta = typeof a.timestamp === 'string' ? a.timestamp : '';
      const tb = typeof b.timestamp === 'string' ? b.timestamp : '';
      if (ta !== tb) return tb.localeCompare(ta);
      return String(b.id || '').localeCompare(String(a.id || ''));
    });
  return typeof maxItems === 'number' ? sorted.slice(0, maxItems) : sorted;
}

export function prepareErpSyncPayload(params: {
  rawState: DatabaseState;
  companyId: string;
  updatedByUid: string;
  isCurrentAdmin: boolean;
  overwriteAll?: boolean;
  actorRole?: UserRole;
  actorCompanyId?: string;
  actorPermissions?: Partial<UserPermissions> | null;
  lastRemoteStateSnapshot?: Record<string, any> | null;
  lastRemoteUsersSnapshot: DatabaseState['users'] | null;
  lastRemoteRegisteredCompanyIds: Record<string, boolean> | null;
  version?: number;
  maxAuditLogs?: number;
  maxStockMovements?: number;
}): {
  payload: Record<string, any>;
  sanitizedUsers: DatabaseState['users'];
  registeredCompanyIds: Record<string, boolean> | null;
  hasWritableChanges: boolean;
  isPartialState: boolean;
} {
  const {
    rawState,
    companyId,
    updatedByUid,
    isCurrentAdmin,
    overwriteAll = false,
    actorRole,
    actorCompanyId,
    actorPermissions,
    lastRemoteStateSnapshot,
    lastRemoteUsersSnapshot,
    lastRemoteRegisteredCompanyIds,
    version,
    maxAuditLogs = 30,
    maxStockMovements = 150,
  } = params;

  const usersSource =
    !isCurrentAdmin && lastRemoteUsersSnapshot
      ? lastRemoteUsersSnapshot
      : rawState.users;
  const { users: sanitizedUsers } = stripLegacyPasswordsFromUsers(usersSource);

  const registeredCompanyIds = isCurrentAdmin
    ? buildRegisteredCompanyIds(rawState.companies, companyId)
    : null;

  const registeredCompanyIdsChanged =
    Boolean(isCurrentAdmin && registeredCompanyIds) &&
    (overwriteAll ||
      !lastRemoteRegisteredCompanyIds ||
      JSON.stringify(sanitizeForFirestore(registeredCompanyIds)) !==
        JSON.stringify(sanitizeForFirestore(lastRemoteRegisteredCompanyIds)));

  let finalState: Record<string, any>;
  let hasWritableChanges = true;
  let isPartialState = false;

  if (isCurrentAdmin && (overwriteAll || !lastRemoteStateSnapshot)) {
    const orderedCompanies = ensureMatrizFirstInCompanies(rawState.companies, companyId);
    const cleanState: Partial<DatabaseState> = {
      ...rawState,
      companies: orderedCompanies,
      users: sanitizedUsers,
      auditLogs: canonicalizeAuditLogs(rawState.auditLogs, maxAuditLogs),
      stockMovements: (rawState.stockMovements || []).slice(0, maxStockMovements),
    };
    finalState = sanitizeStateKeysForFirestore(cleanState);
  } else if (isCurrentAdmin && lastRemoteStateSnapshot) {
    // Envio diferencial para Admin: envia SOMENTE as chaves do state que realmente mudaram
    // (ex: ao editar um produto, envia apenas state.products sem reenviar pedidos/clientes/cidades/logos)
    isPartialState = true;
    const orderedCompanies = ensureMatrizFirstInCompanies(rawState.companies, companyId);
    const partialAdminState: Record<string, any> = {};
    let anyAdminDiff = false;

    for (const key of VALID_ERP_SYNC_STATE_KEYS) {
      if (EPHEMERAL_LOCAL_STATE_KEYS.has(key)) continue;

      let nextRawVal: any = (rawState as Record<string, any>)[key];
      let remoteVal: any = lastRemoteStateSnapshot[key];
      if (key === 'companies') {
        nextRawVal = orderedCompanies;
      } else if (key === 'users') {
        nextRawVal = sanitizedUsers;
      } else if (key === 'auditLogs') {
        nextRawVal = canonicalizeAuditLogs(rawState.auditLogs, maxAuditLogs);
        remoteVal = Array.isArray(remoteVal) ? canonicalizeAuditLogs(remoteVal, maxAuditLogs) : remoteVal;
      } else if (key === 'stockMovements') {
        nextRawVal = (rawState.stockMovements || []).slice(0, maxStockMovements);
      }

      if (nextRawVal !== undefined && nextRawVal !== null) {
        const sanitizedNext = sanitizeForFirestore(nextRawVal);
        const prevSerialized = JSON.stringify(
          remoteVal !== undefined && remoteVal !== null ? sanitizeForFirestore(remoteVal) : null
        );
        const nextSerialized = JSON.stringify(sanitizedNext);
        if (prevSerialized !== nextSerialized) {
          anyAdminDiff = true;
          partialAdminState[key] = sanitizedNext;
        }
      }
    }

    hasWritableChanges = anyAdminDiff || registeredCompanyIdsChanged;
    finalState = partialAdminState;
  } else if (!lastRemoteStateSnapshot) {
    const orderedCompanies = ensureMatrizFirstInCompanies(rawState.companies, companyId);
    const cleanState: Partial<DatabaseState> = {
      ...rawState,
      companies: orderedCompanies,
      users: sanitizedUsers,
      auditLogs: canonicalizeAuditLogs(rawState.auditLogs, maxAuditLogs),
      stockMovements: (rawState.stockMovements || []).slice(0, maxStockMovements),
    };
    finalState = sanitizeStateKeysForFirestore(cleanState);
  } else {
    // Para operadores não-administradores com setDoc(..., { merge: true }),
    // envia SOMENTE as chaves graváveis do perfil RBAC que realmente mudaram,
    // preservando integralmente no servidor users, companies protegidas,
    // deletedUserIds, sidebarMenuConfig, auditLogsClearedAt e registeredCompanyIds.
    isPartialState = true;
    const writableKeys = getWritableKeysForRole(actorRole, actorCompanyId, companyId, actorPermissions);
    const partialWritableState: Record<string, any> = {};
    let anyWritableDiff = false;

    for (const key of writableKeys) {
      let nextRawVal: any = (rawState as Record<string, any>)[key];
      let remoteVal: any = lastRemoteStateSnapshot[key];
      if (key === 'auditLogs') {
        nextRawVal = canonicalizeAuditLogs(rawState.auditLogs, maxAuditLogs);
        remoteVal = Array.isArray(remoteVal) ? canonicalizeAuditLogs(remoteVal, maxAuditLogs) : remoteVal;
      } else if (key === 'stockMovements') {
        nextRawVal = (rawState.stockMovements || []).slice(0, maxStockMovements);
      }

      if (nextRawVal !== undefined && nextRawVal !== null) {
        const sanitizedNext = sanitizeForFirestore(nextRawVal);
        const prevSerialized = JSON.stringify(
          remoteVal !== undefined && remoteVal !== null ? sanitizeForFirestore(remoteVal) : null
        );
        const nextSerialized = JSON.stringify(sanitizedNext);
        if (prevSerialized !== nextSerialized) {
          anyWritableDiff = true;
          partialWritableState[key] = sanitizedNext;
        }
      }
    }

    hasWritableChanges = anyWritableDiff;
    finalState = partialWritableState;
  }

  const effectiveVersion =
    typeof version === 'number' && Number.isFinite(version)
      ? version
      : Date.now() * 1000 + Math.floor(Math.random() * 1000);

  const payload: Record<string, any> = {
    companyId,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedByUid,
    version: effectiveVersion,
    ...(isCurrentAdmin && registeredCompanyIds && (overwriteAll || registeredCompanyIdsChanged)
      ? { registeredCompanyIds }
      : {}),
    state: finalState,
  };

  return { payload, sanitizedUsers, registeredCompanyIds, hasWritableChanges, isPartialState };
}

export class FirebaseSyncService {
  private static status: FirebaseSyncStatus = {
    status: 'offline',
    lastSyncAt: null,
    lastError: null,
    lastErrorCode: null,
    activeCompanyId: 'comp-matriz',
    pendingCount: 0,
    failedCount: 0,
    estimatedPayloadBytes: 0,
    documentSizePercent: 0,
    documentSizeWarning: false,
    clientInstanceId: CLIENT_INSTANCE_ID,
    queue: [],
  };

  private static listeners: Array<(status: FirebaseSyncStatus) => void> = [];
  private static snapshotUnsubscribe: Unsubscribe | null = null;
  private static fixedExpensesUnsubscribe: Unsubscribe | null = null;
  private static fixedExpenseSummaryUnsubscribe: Unsubscribe | null = null;
  private static variableExpensesUnsubscribes: Map<string, Unsubscribe> = new Map();
  private static persistUnsubscribe: (() => void) | null = null;
  private static authUnsubscribe: (() => void) | null = null;
  private static onlineListener: (() => void) | null = null;
  private static offlineListener: (() => void) | null = null;
  private static visibilityListener: (() => void) | null = null;

  private static syncDebounceTimer: any = null;
  private static retryTimer: any = null;
  private static retryAttemptCount = 0;

  private static isSyncingInProgress = false;
  private static inFlightSyncPromise: Promise<boolean> | null = null;
  private static pendingSyncRequested = false;
  private static pendingOverwriteAll = false;
  private static isRemoteApplying = false;

  private static lastRemoteStateSnapshot: Record<string, any> | null = null;
  private static lastRemoteUsersSnapshot: DatabaseState['users'] | null = null;
  private static lastRemoteRegisteredCompanyIds: Record<string, boolean> | null = null;
  private static lastRemoteFixedExpensesSnapshot: ManagerialFixedExpense[] | null = null;
  private static lastRemoteVariableExpensesByCompany: Map<string, ManagerialVariableExpense[]> = new Map();

  // Controle de instância e versão para sincronização confiável entre dispositivos com o mesmo UID
  private static ownWrittenVersions = new Set<number>();
  private static lastKnownRemoteVersion: number | null = null;
  private static lastAppliedSnapshotKey: string | null = null;
  private static lastSyncErrorDetail: { code: SyncErrorCode; message: string } | null = null;
  private static quotaBlockedUntil = 0;

  // Fila persistente de operações aguardando sincronização
  private static queue: SyncOperationItem[] = [];
  private static queueLoaded = false;

  private static loadQuotaPauseFromStorage(): void {
    // Remove qualquer bloqueio legado de pausa de cota salvo em localStorage para nunca impedir novas gravações no Firestore
    this.quotaBlockedUntil = 0;
    if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(QUOTA_PAUSE_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  }

  private static isQuotaPaused(): boolean {
    // Nunca bloqueia novas gravações no Firestore (conta Blaze / tentativa contínua)
    return false;
  }

  private static clearQuotaCircuitBreaker(): void {
    this.quotaBlockedUntil = 0;
    if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(QUOTA_PAUSE_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  }

  private static activateQuotaCircuitBreaker(message?: string): void {
    const quotaMsg = message || 'Cota firestore!';
    this.quotaBlockedUntil = 0;
    if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(QUOTA_PAUSE_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    this.lastSyncErrorDetail = { code: 'QUOTA_EXCEEDED', message: quotaMsg };
    this.markProcessingItemsOutcome('pending', 'QUOTA_EXCEEDED', quotaMsg);
    this.status.status = 'error';
    this.status.lastErrorCode = 'QUOTA_EXCEEDED';
    this.status.lastError = quotaMsg;
    this.notify();
  }

  private static loadQueueFromStorage(): void {
    if (this.queueLoaded) return;
    this.queueLoaded = true;
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(SYNC_QUEUE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          // Qualquer item que ficou 'processing' antes de um reload volta para 'pending'
          this.queue = parsed
            .filter((item) => item && typeof item.id === 'string' && typeof item.operationKey === 'string')
            .map((item) => ({
              ...item,
              status: item.status === 'processing' ? 'pending' : item.status,
            }))
            .slice(-60);
        }
      }
    } catch {
      this.queue = [];
    }
    this.refreshQueueCounters();
  }

  private static saveQueueToStorage(): void {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
    try {
      // Mantém itens pendentes/falhos + últimos 30 confirmados para rastreabilidade visual recente
      const activeItems = this.queue.filter((i) => i.status !== 'confirmed');
      const confirmedItems = this.queue.filter((i) => i.status === 'confirmed').slice(-30);
      this.queue = [...confirmedItems, ...activeItems];
      localStorage.setItem(SYNC_QUEUE_STORAGE_KEY, JSON.stringify(this.queue));
    } catch {
      // ignore quota issues in queue metadata
    }
  }

  private static refreshQueueCounters(): void {
    const pendingCount = this.queue.filter((i) => i.status === 'pending' || i.status === 'processing').length;
    const failedCount = this.queue.filter((i) => i.status === 'failed').length;
    this.status.pendingCount = pendingCount;
    this.status.failedCount = failedCount;
    this.status.queue = this.queue.map((i) => ({ ...i }));
  }

  private static hasPendingQueueItems(): boolean {
    this.loadQueueFromStorage();
    return this.queue.some((i) => i.status === 'pending' || i.status === 'processing' || i.status === 'failed');
  }

  // Somente operações 'pending' elegíveis para reenvio automático (evita loop infinito em itens 'failed')
  private static hasAutoRetryableQueueItems(): boolean {
    this.loadQueueFromStorage();
    return this.queue.some((i) => i.status === 'pending');
  }

  private static enqueueOperation(params: {
    operationKey: string;
    entityType: SyncEntityType;
    entityId?: string;
    label: string;
  }): SyncOperationItem {
    this.loadQueueFromStorage();
    const nowIso = new Date().toISOString();
    const existing = this.queue.find(
      (i) => i.operationKey === params.operationKey && i.status !== 'confirmed'
    );
    if (existing) {
      existing.status = 'pending';
      existing.label = params.label;
      existing.updatedAt = nowIso;
      existing.lastError = undefined;
      existing.errorCode = undefined;
      this.saveQueueToStorage();
      this.refreshQueueCounters();
      this.notify();
      return existing;
    }

    const item: SyncOperationItem = {
      id: `syncop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      operationKey: params.operationKey,
      entityType: params.entityType,
      entityId: params.entityId,
      label: params.label,
      status: 'pending',
      attempts: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.queue.push(item);
    this.saveQueueToStorage();
    this.refreshQueueCounters();
    this.notify();
    return item;
  }

  private static markActiveQueueItemsProcessing(): void {
    this.loadQueueFromStorage();
    const nowIso = new Date().toISOString();
    let changed = false;
    for (const item of this.queue) {
      if (item.status === 'pending' || item.status === 'failed') {
        item.status = 'processing';
        item.attempts += 1;
        item.updatedAt = nowIso;
        changed = true;
      }
    }
    if (changed) {
      this.saveQueueToStorage();
      this.refreshQueueCounters();
    }
  }

  private static markProcessingItemsConfirmed(): void {
    this.loadQueueFromStorage();
    const nowIso = new Date().toISOString();
    let changed = false;
    for (const item of this.queue) {
      if (item.status === 'processing') {
        item.status = 'confirmed';
        item.updatedAt = nowIso;
        item.lastError = undefined;
        item.errorCode = undefined;
        changed = true;
      }
    }
    if (changed) {
      this.saveQueueToStorage();
      this.refreshQueueCounters();
    }
  }

  private static markProcessingItemsOutcome(
    nextStatus: 'pending' | 'failed',
    errorCode: SyncErrorCode,
    errorMessage: string
  ): void {
    this.loadQueueFromStorage();
    const nowIso = new Date().toISOString();
    let changed = false;
    for (const item of this.queue) {
      if (item.status === 'processing' || (nextStatus === 'failed' && item.status === 'pending')) {
        item.status = nextStatus;
        item.updatedAt = nowIso;
        item.errorCode = errorCode;
        item.lastError = errorMessage;
        changed = true;
      }
    }
    if (changed) {
      this.saveQueueToStorage();
      this.refreshQueueCounters();
    }
  }

  public static getEntitySyncState(
    entityType: SyncEntityType,
    entityId: string
  ): 'confirmed' | 'pending' | 'syncing' | 'failed' {
    this.loadQueueFromStorage();
    const matches = this.queue.filter(
      (item) => item.entityType === entityType && item.entityId === entityId
    );
    if (matches.length === 0) {
      return 'confirmed';
    }
    const latest = matches[matches.length - 1];
    if (latest.status === 'processing') return 'syncing';
    if (latest.status === 'pending') return 'pending';
    if (latest.status === 'failed') return 'failed';
    return 'confirmed';
  }

  public static getEntitySyncError(entityType: SyncEntityType, entityId: string): string | null {
    this.loadQueueFromStorage();
    const matches = this.queue.filter(
      (item) => item.entityType === entityType && item.entityId === entityId && item.status === 'failed'
    );
    if (matches.length === 0) return null;
    return matches[matches.length - 1].lastError || null;
  }

  private static generateNextWriteVersion(): number {
    const candidate = Date.now() * 1000 + Math.floor(Math.random() * 1000);
    const next =
      this.lastKnownRemoteVersion !== null
        ? Math.max(candidate, this.lastKnownRemoteVersion + 1)
        : candidate;
    return next;
  }

  private static recordOwnWrittenVersion(version: number): void {
    this.ownWrittenVersions.add(version);
    if (this.ownWrittenVersions.size > 60) {
      const oldest = this.ownWrittenVersions.values().next().value;
      if (oldest !== undefined) {
        this.ownWrittenVersions.delete(oldest);
      }
    }
  }

  private static updateDocumentSizeMetrics(bytes: number, stateForBreakdown?: DatabaseState | Record<string, unknown> | null): void {
    const pct = Math.min(100, Math.round((bytes / MAX_FIRESTORE_DOC_BYTES) * 1000) / 10);
    this.status.estimatedPayloadBytes = bytes;
    this.status.documentSizePercent = pct;
    this.status.documentSizeWarning = bytes >= MAX_FIRESTORE_DOC_BYTES * DOC_SIZE_WARNING_THRESHOLD;

    // Reporta silenciosamente para a Central de Monitoramento exclusiva do Administrador Geral
    const rootCompanyId = getSyncRootCompanyId();
    MonitoringClient.reportDocumentSize({
      documentPath: `erp_sync/${rootCompanyId}`,
      bytes,
      stateForBreakdown: stateForBreakdown ?? Database.getState(),
    });
  }

  private static scheduleAutoRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.isQuotaPaused()) return;
    if (!this.hasAutoRetryableQueueItems()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (!auth.currentUser) return;

    // Limita retentativas automáticas para evitar sobrecarga de cota no Firestore
    const delaysMs = [5000, 15000];
    if (this.retryAttemptCount >= delaysMs.length) return;
    const delay = delaysMs[this.retryAttemptCount];
    this.retryAttemptCount += 1;
    MonitoringClient.reportSyncEvent({
      status: this.status.status,
      isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      pendingCount: this.status.pendingCount,
      failedCount: this.status.failedCount,
      retryAttemptsDelta: 1,
      lastSyncAt: this.status.lastSyncAt,
      lastErrorCode: this.status.lastErrorCode,
      lastErrorMessage: this.status.lastError,
      pendingOperations: this.status.queue.slice(0, 20),
      eventType: 'retry_attempt',
    });

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (
        !this.isQuotaPaused() &&
        this.hasAutoRetryableQueueItems() &&
        auth.currentUser &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        this.syncToFirebase().catch(console.warn);
      }
    }, delay);
  }

  public static primeRemoteSnapshotCache(
    remoteState: DatabaseState | undefined,
    remoteRegisteredCompanyIds?: Record<string, boolean> | null,
    remoteMeta?: { version?: number; updatedAt?: string }
  ) {
    if (remoteState && typeof remoteState === 'object') {
      const clonedState = cloneValue(remoteState as Record<string, any>);
      if (Array.isArray(clonedState.users)) {
        const { users: cleanUsers } = stripLegacyPasswordsFromUsers(clonedState.users);
        clonedState.users = cleanUsers;
        this.lastRemoteUsersSnapshot = cloneValue(cleanUsers);
      }
      this.lastRemoteStateSnapshot = clonedState;
    }
    if (remoteRegisteredCompanyIds && typeof remoteRegisteredCompanyIds === 'object') {
      this.lastRemoteRegisteredCompanyIds = { ...remoteRegisteredCompanyIds };
    }
    if (remoteMeta) {
      if (typeof remoteMeta.version === 'number' && remoteMeta.version > 0) {
        this.lastKnownRemoteVersion = Math.max(this.lastKnownRemoteVersion || 0, remoteMeta.version);
      }
      if (remoteMeta.version !== undefined || remoteMeta.updatedAt !== undefined) {
        const v = typeof remoteMeta.version === 'number' ? remoteMeta.version : 0;
        const u = typeof remoteMeta.updatedAt === 'string' ? remoteMeta.updatedAt : '';
        if (v > 0 || u) {
          this.lastAppliedSnapshotKey = `${v}|${u}`;
        }
      }
    }
  }

  private static async resolveActorContext(rawState: DatabaseState): Promise<{
    isCurrentAdmin: boolean;
    hasFirestoreProfile: boolean;
    role: UserRole;
    companyId: string;
    permissions?: UserPermissions;
  }> {
    const fbUser = auth.currentUser;
    const fbEmail = (fbUser?.email || '').trim().toLowerCase();
    const isMasterEmail = fbEmail === MASTER_ADMIN_EMAIL.toLowerCase();

    if (isMasterEmail) {
      return {
        isCurrentAdmin: true,
        hasFirestoreProfile: true,
        role: 'admin',
        companyId: getSyncRootCompanyId(),
      };
    }

    let cachedProfile = fbUser?.uid ? getCachedFirestoreUserProfile(fbUser.uid) : null;
    if (
      fbUser?.uid &&
      (!cachedProfile || !cachedProfile.role || !cachedProfile.companyId || cachedProfile.status !== 'ativo')
    ) {
      cachedProfile = await fetchFirestoreUserProfile(fbUser.uid, true);
    }

    const matchedLocalUser = (rawState.users || []).find((u) => {
      if (fbUser?.uid && u.firebaseUid === fbUser.uid) return true;
      if (fbEmail && (u.email || '').trim().toLowerCase() === fbEmail) return true;
      return false;
    });

    const hasFirestoreProfile = Boolean(cachedProfile && cachedProfile.status === 'ativo');
    const role: UserRole =
      cachedProfile?.role || matchedLocalUser?.role || 'balconista';
    const companyId =
      cachedProfile?.companyId || matchedLocalUser?.companyId || '';

    return {
      isCurrentAdmin: hasFirestoreProfile && cachedProfile?.role === 'admin',
      hasFirestoreProfile,
      role,
      companyId,
      permissions: matchedLocalUser?.permissions,
    };
  }

  private static isCurrentSessionAdminQuick(_rawState: DatabaseState): boolean {
    const fbUser = auth.currentUser;
    const fbEmail = (fbUser?.email || '').trim().toLowerCase();
    if (fbEmail === MASTER_ADMIN_EMAIL.toLowerCase()) return true;

    const cachedProfile = fbUser?.uid ? getCachedFirestoreUserProfile(fbUser.uid) : null;
    if (cachedProfile?.role && cachedProfile?.status === 'ativo') {
      return cachedProfile.role === 'admin';
    }

    return false;
  }

  public static getStatus(): FirebaseSyncStatus {
    this.loadQueueFromStorage();
    this.refreshQueueCounters();
    return {
      ...this.status,
      queue: this.queue.map((i) => ({ ...i })),
    };
  }

  /**
   * Inspeciona exclusivamente dados em memória e fila local (ZERO leituras/gravações no Firestore)
   * para informar ao backup local o estado real da sincronização e pendências preservadas.
   */
  public static getLocalBackupSyncMetadata(localState?: DatabaseState): {
    status: FirebaseSyncStatus['status'];
    lastSyncAt: string | null;
    lastKnownRemoteVersion: number | null;
    lastErrorCode: SyncErrorCode | null;
    lastError: string | null;
    isOnline: boolean;
    hasRemoteSnapshot: boolean;
    syncInProgress: boolean;
    hasScheduledDebounce: boolean;
    registeredCompanyIds: Record<string, boolean> | null;
    pendingCount: number;
    failedCount: number;
    pendingOperations: SyncOperationItem[];
    hasUnsyncedLocalDiff: boolean;
    unsyncedModules: string[];
    hasPendingSync: boolean;
    confirmedInCloud: boolean;
  } {
    this.loadQueueFromStorage();
    this.refreshQueueCounters();

    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const activeOpsById = new Map<string, SyncOperationItem>();
    for (const item of this.queue) {
      if (item.status === 'pending' || item.status === 'processing' || item.status === 'failed') {
        activeOpsById.set(item.id, { ...item });
      }
    }
    if (typeof localStorage !== 'undefined') {
      try {
        const rawQueue = localStorage.getItem(SYNC_QUEUE_STORAGE_KEY);
        if (rawQueue) {
          const parsed = JSON.parse(rawQueue);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (
                item &&
                typeof item.id === 'string' &&
                (item.status === 'pending' || item.status === 'processing' || item.status === 'failed') &&
                !activeOpsById.has(item.id)
              ) {
                activeOpsById.set(item.id, { ...item });
              }
            }
          }
        }
      } catch {
        // ignore storage parse error
      }
    }
    const activeOps = Array.from(activeOpsById.values());
    const pendingCount = activeOps.filter((i) => i.status === 'pending' || i.status === 'processing').length;
    const failedCount = activeOps.filter((i) => i.status === 'failed').length;

    const unsyncedModules: string[] = [];
    const stateToInspect = localState || Database.getState();
    const rootCompanyIdForCompare = getSyncRootCompanyId();
    const isAdminSession = this.isCurrentSessionAdminQuick(stateToInspect);
    const adminExclusiveStateKeys = new Set<keyof DatabaseState>([
      'companies',
      'users',
      'deletedUserIds',
      'sidebarMenuConfig',
      'auditLogsClearedAt',
    ]);

    if (this.lastRemoteStateSnapshot && stateToInspect && typeof stateToInspect === 'object') {
      for (const key of VALID_ERP_SYNC_STATE_KEYS) {
        if (EPHEMERAL_LOCAL_STATE_KEYS.has(key)) continue;
        // Operadores não-administradores nunca enviam chaves exclusivas de Admin ao Firestore
        if (!isAdminSession && adminExclusiveStateKeys.has(key)) continue;

        const localVal = (stateToInspect as Record<string, any>)[key];
        const remoteVal = this.lastRemoteStateSnapshot[key];

        // Arrays opcionais vazios inicializados localmente vs chave ausente no servidor não representam pendência real
        const isLocalEmptyOrMissing =
          localVal === undefined ||
          localVal === null ||
          (Array.isArray(localVal) && localVal.length === 0);
        const isRemoteEmptyOrMissing =
          remoteVal === undefined ||
          remoteVal === null ||
          (Array.isArray(remoteVal) && remoteVal.length === 0);
        if (isLocalEmptyOrMissing && isRemoteEmptyOrMissing) continue;

        try {
          let cleanLocal = localVal;
          let cleanRemote = remoteVal;

          if (key === 'users') {
            cleanLocal = Array.isArray(localVal) ? stripLegacyPasswordsFromUsers(localVal).users : localVal;
            cleanRemote = Array.isArray(remoteVal) ? stripLegacyPasswordsFromUsers(remoteVal).users : remoteVal;
          } else if (key === 'companies') {
            cleanLocal = Array.isArray(localVal)
              ? ensureMatrizFirstInCompanies(localVal, rootCompanyIdForCompare)
              : localVal;
            cleanRemote = Array.isArray(remoteVal)
              ? ensureMatrizFirstInCompanies(remoteVal, rootCompanyIdForCompare)
              : remoteVal;
          } else if (key === 'auditLogs') {
            // prepareErpSyncPayload trunca auditLogs (máx. 30, ou 15 sob limite de tamanho).
            // Evita falso-positivo tanto quando o remoto é o prefixo truncado (ex.: relógios divergentes entre PCs)
            // quanto quando os mesmos registros estão em ordem diferente, mantendo detecção estrita de qualquer
            // registro novo ou alterado ainda não confirmado na nuvem.
            const isRemoteCapped =
              Array.isArray(remoteVal) &&
              (remoteVal.length === 30 || remoteVal.length === 15) &&
              Array.isArray(localVal) &&
              localVal.length > remoteVal.length;
            const compareLimit = isRemoteCapped ? remoteVal.length : 30;
            const rawLocalSlice = Array.isArray(localVal) ? localVal.slice(0, compareLimit) : localVal;
            const rawRemoteSlice = Array.isArray(remoteVal) ? remoteVal.slice(0, compareLimit) : remoteVal;
            const rawEqual =
              JSON.stringify(sanitizeForFirestore(rawLocalSlice ?? null)) ===
              JSON.stringify(sanitizeForFirestore(rawRemoteSlice ?? null));
            if (rawEqual) {
              continue;
            }
            cleanLocal = Array.isArray(localVal) ? canonicalizeAuditLogs(localVal, compareLimit) : localVal;
            cleanRemote = Array.isArray(remoteVal) ? canonicalizeAuditLogs(remoteVal, compareLimit) : remoteVal;
          } else if (key === 'stockMovements') {
            // prepareErpSyncPayload trunca stockMovements (máx. 150, ou 100 sob limite de tamanho)
            const isRemoteCapped =
              Array.isArray(remoteVal) &&
              (remoteVal.length === 150 || remoteVal.length === 100) &&
              Array.isArray(localVal) &&
              localVal.length > remoteVal.length;
            const compareLimit = isRemoteCapped ? remoteVal.length : 150;
            cleanLocal = Array.isArray(localVal) ? localVal.slice(0, compareLimit) : localVal;
            cleanRemote = Array.isArray(remoteVal) ? remoteVal.slice(0, compareLimit) : remoteVal;
          }

          const localStr = JSON.stringify(sanitizeForFirestore(cleanLocal ?? null));
          const remoteStr = JSON.stringify(sanitizeForFirestore(cleanRemote ?? null));
          if (localStr !== remoteStr) {
            unsyncedModules.push(String(key));
          }
        } catch {
          // ignora erro pontual de serialização na comparação heurística
        }
      }
    }

    // Despesas Fixas Gerenciais (exclusivo Administrador Geral — coleção dedicada /managerial_fixed_expenses)
    if (isAdminSession && stateToInspect && typeof stateToInspect === 'object') {
      const localFixed = Array.isArray(stateToInspect.fixedExpenses) ? stateToInspect.fixedExpenses : [];
      const remoteFixed = this.lastRemoteFixedExpensesSnapshot;
      if (remoteFixed !== null) {
        try {
          const localStr = JSON.stringify(sanitizeForFirestore(localFixed));
          const remoteStr = JSON.stringify(sanitizeForFirestore(remoteFixed));
          if (localStr !== remoteStr) {
            unsyncedModules.push('fixedExpenses');
          }
        } catch {
          // ignore
        }
      } else if (this.lastRemoteStateSnapshot && localFixed.length > 0) {
        unsyncedModules.push('fixedExpenses');
      }

      // Despesas Variáveis Gerenciais (exclusivo Administrador Geral — coleção isolada /managerial_variable_expenses/{companyId})
      if (this.hasUnsyncedVariableExpenses(stateToInspect.variableExpenses, stateToInspect)) {
        unsyncedModules.push('variableExpenses');
      }
    }

    const hasRemoteSnapshot = Boolean(this.lastRemoteStateSnapshot);
    const hasUnsyncedLocalDiff = unsyncedModules.length > 0;
    const hasScheduledDebounce = Boolean(this.syncDebounceTimer || this.pendingSyncRequested);
    const hasPendingSync =
      pendingCount > 0 ||
      failedCount > 0 ||
      hasUnsyncedLocalDiff ||
      this.isSyncingInProgress ||
      hasScheduledDebounce;
    const confirmedInCloud =
      hasRemoteSnapshot &&
      isOnline &&
      !hasPendingSync &&
      this.status.status === 'connected';

    const rootCompanyId = getSyncRootCompanyId();
    const registeredCompanyIds = this.lastRemoteRegisteredCompanyIds
      ? { ...this.lastRemoteRegisteredCompanyIds }
      : buildRegisteredCompanyIds(stateToInspect?.companies, rootCompanyId);

    return {
      status: this.status.status,
      lastSyncAt: this.status.lastSyncAt,
      lastKnownRemoteVersion: this.lastKnownRemoteVersion,
      lastErrorCode: this.status.lastErrorCode,
      lastError: this.status.lastError,
      isOnline,
      hasRemoteSnapshot,
      syncInProgress: this.isSyncingInProgress,
      hasScheduledDebounce,
      registeredCompanyIds,
      pendingCount,
      failedCount,
      pendingOperations: activeOps,
      hasUnsyncedLocalDiff,
      unsyncedModules,
      hasPendingSync,
      confirmedInCloud,
    };
  }

  public static subscribe(listener: (status: FirebaseSyncStatus) => void): () => void {
    this.loadQueueFromStorage();
    this.listeners.push(listener);
    listener(this.getStatus());
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private static notify() {
    this.refreshQueueCounters();
    const s = this.getStatus();
    this.listeners.forEach((fn) => {
      try {
        fn(s);
      } catch (err) {
        console.error('Erro em listener do FirebaseSyncService:', err);
      }
    });
  }

  /**
   * Inicializa o serviço de sincronização em tempo real com o Firestore
   */
  public static init(): () => void {
    this.loadQuotaPauseFromStorage();
    this.loadQueueFromStorage();
    testFirestoreConnection();
    registerRemotePullObserver((remoteState, remoteRegisteredCompanyIds, remoteMeta) => {
      this.primeRemoteSnapshotCache(remoteState, remoteRegisteredCompanyIds, remoteMeta);
    });
    registerPreLogoutSyncHandler((opts) => this.flushPendingSyncBeforeLogout(opts));

    // Escuta estado de autenticação
    this.authUnsubscribe = onAuthStateChanged(auth, (user) => {
      if (user) {
        if (this.isQuotaPaused()) {
          this.stopRealtimeSync();
          this.status.status = 'error';
          this.status.lastErrorCode = 'QUOTA_EXCEEDED';
          this.status.lastError =
            'Cota diária gratuita de gravações do Firebase Firestore atingida. Suas alterações continuam salvas localmente neste dispositivo.';
          this.retryAttemptCount = 0;
          this.notify();
          return;
        }
        this.status.status = this.hasAutoRetryableQueueItems() ? 'pending' : 'connected';
        this.status.lastError = null;
        this.status.lastErrorCode = null;
        this.retryAttemptCount = 0;
        this.notify();
        this.startRealtimeSync();
        // Se existirem operações locais pendentes gravadas offline, reenvia automaticamente
        if (
          !this.isQuotaPaused() &&
          this.hasAutoRetryableQueueItems() &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          setTimeout(() => {
            this.syncToFirebase().catch(console.warn);
          }, 1200);
        }
      } else {
        this.stopRealtimeSync();
        this.lastRemoteStateSnapshot = null;
        this.lastRemoteUsersSnapshot = null;
        this.lastRemoteRegisteredCompanyIds = null;
        this.lastRemoteFixedExpensesSnapshot = null;
        this.lastRemoteVariableExpensesByCompany.clear();
        this.lastKnownRemoteVersion = null;
        this.lastAppliedSnapshotKey = null;
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (!isOffline && Database.isSessionAuthenticated()) {
          this.status.status = 'error';
          this.status.lastErrorCode = 'AUTH_REQUIRED';
          this.status.lastError =
            'Sessão do Firebase desconectada ou expirada. Faça login novamente para sincronizar com a nuvem.';
        } else {
          this.status.status = 'offline';
          this.status.lastError = null;
          this.status.lastErrorCode = null;
        }
        this.notify();
      }
    });

    // Escuta recuperação de conectividade e retorno do app PWA do segundo plano
    if (typeof window !== 'undefined') {
      this.onlineListener = () => {
        this.retryAttemptCount = 0;
        if (auth.currentUser && !this.isQuotaPaused()) {
          if (this.hasAutoRetryableQueueItems()) {
            this.syncToFirebase().catch(console.warn);
          } else if (!this.snapshotUnsubscribe) {
            this.pullFromFirebase().catch(console.warn);
          }
        }
      };
      this.offlineListener = () => {
        this.status.status = 'offline';
        this.status.lastErrorCode = 'OFFLINE';
        this.status.lastError =
          'Sem conexão com a internet. Alterações serão mantidas localmente para envio automático.';
        this.notify();
      };
      this.visibilityListener = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          if (auth.currentUser && !this.isQuotaPaused() && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
            if (this.hasAutoRetryableQueueItems()) {
              this.syncToFirebase().catch(console.warn);
            } else if (!this.snapshotUnsubscribe) {
              this.pullFromFirebase().catch(console.warn);
            }
          }
        }
      };
      window.addEventListener('online', this.onlineListener);
      window.addEventListener('offline', this.offlineListener);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this.visibilityListener);
      }
    }

    // Escuta alterações locais para sincronizar com o Firestore sem descarte
    this.persistUnsubscribe = Database.onPersist(() => {
      if (this.isRemoteApplying) return;
      this.queueSyncToFirebase();
    });

    return () => {
      this.stop();
    };
  }

  /**
   * Encerra todos os listeners ativos
   */
  public static stop() {
    this.stopRealtimeSync();
    if (this.persistUnsubscribe) {
      this.persistUnsubscribe();
      this.persistUnsubscribe = null;
    }
    if (this.authUnsubscribe) {
      this.authUnsubscribe();
      this.authUnsubscribe = null;
    }
    if (typeof window !== 'undefined') {
      if (this.onlineListener) {
        window.removeEventListener('online', this.onlineListener);
        this.onlineListener = null;
      }
      if (this.offlineListener) {
        window.removeEventListener('offline', this.offlineListener);
        this.offlineListener = null;
      }
    }
    if (typeof document !== 'undefined' && this.visibilityListener) {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * Inicia a escuta em tempo real da empresa raiz no Firestore.
   * Identifica gravações da própria instância pelo version gerado localmente (e NÃO pelo UID),
   * permitindo que celular, PWA e computador com a mesma conta sincronizem normalmente.
   */
  private static startRealtimeSync() {
    this.stopRealtimeSync();

    const companyId = getSyncRootCompanyId();
    this.status.activeCompanyId = companyId;

    const docPath = `erp_sync/${companyId}`;
    const docRef = doc(db, 'erp_sync', companyId);

    // Garante cache antecipado do perfil /users/{uid} em recarregamentos de página
    if (auth.currentUser?.uid) {
      fetchFirestoreUserProfile(auth.currentUser.uid).catch(() => {});
    }

    // Conecta o listener em tempo real (onSnapshot)
    this.snapshotUnsubscribe = onSnapshot(
      docRef,
      (snapshot) => {
        // Ignora ecos otimistas locais ainda não confirmados pelo servidor
        if (snapshot.metadata.hasPendingWrites) {
          return;
        }

        if (!snapshot.exists()) {
          // Somente o Administrador pode criar o documento inicial /erp_sync/comp-matriz no Firestore zerado
          if (this.isCurrentSessionAdminQuick(Database.getState())) {
            this.syncToFirebase().catch(console.warn);
          }
          return;
        }

        const remoteData = snapshot.data();
        if (!remoteData || !remoteData.state) return;

        // Se houver reset de fábrica local pendente (apenas admin), garante envio antes de reconciliar
        if (Database.hasPendingFactoryReset() && this.isCurrentSessionAdminQuick(Database.getState())) {
          this.syncToFirebase(Database.getState(), true).catch(console.error);
          return;
        }

        const remoteVersion = typeof remoteData.version === 'number' ? remoteData.version : 0;
        const remoteUpdatedAt = typeof remoteData.updatedAt === 'string' ? remoteData.updatedAt : '';
        const snapshotKey = `${remoteVersion}|${remoteUpdatedAt}`;

        this.updateDocumentSizeMetrics(estimateUtf8ByteSize(remoteData));

        // 1) Se esta versão exata foi gravada por ESTA MESMA ABA/INSTÂNCIA, ignora apenas o eco próprio
        if (remoteVersion > 0 && this.ownWrittenVersions.has(remoteVersion)) {
          this.lastKnownRemoteVersion = Math.max(this.lastKnownRemoteVersion || 0, remoteVersion);
          this.lastAppliedSnapshotKey = snapshotKey;
          this.status.lastSyncAt = remoteUpdatedAt || new Date().toISOString();
          if (!this.isSyncingInProgress && !this.hasPendingQueueItems()) {
            this.status.status = 'connected';
          }
          this.notify();
          return;
        }

        // 2) Evita reprocessamento duplicado do mesmo snapshot já aplicado nesta aba
        if (this.lastAppliedSnapshotKey === snapshotKey && !this.hasPendingQueueItems()) {
          return;
        }

        const prevBaseRemoteSnapshot = this.lastRemoteStateSnapshot
          ? cloneValue(this.lastRemoteStateSnapshot)
          : null;

        const remoteState = remoteData.state as DatabaseState;
        const { users: cleanRemoteUsers, hadLegacyPasswords } = stripLegacyPasswordsFromUsers(remoteState.users);
        const remoteRegistered =
          remoteData.registeredCompanyIds && typeof remoteData.registeredCompanyIds === 'object'
            ? (remoteData.registeredCompanyIds as Record<string, boolean>)
            : null;
        this.primeRemoteSnapshotCache(remoteState, remoteRegistered);
        if (remoteVersion > 0) {
          this.lastKnownRemoteVersion = remoteVersion;
        }
        this.lastAppliedSnapshotKey = snapshotKey;

        const isCurrentAdmin = this.isCurrentSessionAdminQuick(Database.getState());
        const needsCompanyDirectoryBackfill = !this.lastRemoteRegisteredCompanyIds;

        // 3) Reconcilia com segurança preservando operações locais pendentes (inclusive de mesmo UID em outro dispositivo)
        let shouldPushLocalChanges = false;
        let shouldAdminOverwrite = false;
        try {
          this.isRemoteApplying = true;
          const cleanRemoteState: DatabaseState = {
            ...remoteState,
            users: cleanRemoteUsers,
          };
          const recResult = Database.reconcileWithRemote(cleanRemoteState, remoteUpdatedAt, {
            baseRemoteState: prevBaseRemoteSnapshot,
            hasPendingLocalChanges: this.hasAutoRetryableQueueItems(),
          });
          this.status.lastSyncAt = remoteUpdatedAt || new Date().toISOString();
          if (!this.isSyncingInProgress && !this.isQuotaPaused()) {
            this.status.status = this.hasAutoRetryableQueueItems() ? 'pending' : 'connected';
          }
          const remoteEstimatedBytes = estimateUtf8ByteSize(remoteData);
          if (remoteEstimatedBytes > 0) {
            this.updateDocumentSizeMetrics(remoteEstimatedBytes, cleanRemoteState);
          }
          MonitoringClient.recordFirebaseOps({ reads: 1, realtimeUpdates: 1 });
          MonitoringClient.reportSyncEvent({
            status: this.status.status,
            isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
            pendingCount: this.status.pendingCount,
            failedCount: this.status.failedCount,
            lastSyncAt: this.status.lastSyncAt,
            lastErrorCode: this.status.lastErrorCode,
            lastErrorMessage: this.status.lastError,
            pendingOperations: this.status.queue.slice(0, 20),
            eventType: 'sync_success',
          });
          this.notify();

          if (recResult.localUnsyncedChanges || this.hasAutoRetryableQueueItems()) {
            // Reenvio automático habilitado para TODOS os perfis autorizados (respeitando RBAC no payload)
            shouldPushLocalChanges = true;
          }
          if (
            isCurrentAdmin &&
            (recResult.bahiaMigrated || hadLegacyPasswords || needsCompanyDirectoryBackfill)
          ) {
            shouldPushLocalChanges = true;
            shouldAdminOverwrite = true;
          }
        } catch (err) {
          console.error('Erro ao reconciliar estado recebido do Firebase Firestore:', err);
        } finally {
          this.isRemoteApplying = false;
        }

        if (shouldPushLocalChanges && auth.currentUser && !this.isQuotaPaused()) {
          setTimeout(() => {
            if (!this.isQuotaPaused()) {
              this.syncToFirebase(Database.getState(), shouldAdminOverwrite).catch(console.warn);
            }
          }, 1200);
        }
      },
      (error) => {
        const classified = classifyFirestoreError(error);
        if (classified.code === 'QUOTA_EXCEEDED') {
          this.activateQuotaCircuitBreaker(classified.message);
          MonitoringClient.reportSyncEvent({
            status: 'error',
            isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
            pendingCount: this.status.pendingCount,
            failedCount: this.status.failedCount,
            lastSyncAt: this.status.lastSyncAt,
            lastErrorCode: 'QUOTA_EXCEEDED',
            lastErrorMessage: 'Limite de cota do Firestore detectado no listener em tempo real.',
            pendingOperations: this.status.queue.slice(0, 20),
            eventType: 'quota_exceeded',
          });
          return;
        }
        this.status.status = classified.code === 'OFFLINE' ? 'offline' : 'error';
        this.status.lastError = classified.message;
        this.status.lastErrorCode = classified.code;
        MonitoringClient.reportSyncEvent({
          status: this.status.status,
          isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
          pendingCount: this.status.pendingCount,
          failedCount: this.status.failedCount,
          lastSyncAt: this.status.lastSyncAt,
          lastErrorCode: classified.code,
          lastErrorMessage: classified.message,
          pendingOperations: this.status.queue.slice(0, 20),
          eventType:
            classified.code === 'PERMISSION_DENIED'
              ? 'permission_denied'
              : classified.code === 'NETWORK_ERROR' || classified.code === 'OFFLINE'
              ? 'communication_error'
              : 'sync_failure',
        });
        this.notify();
        try {
          handleFirestoreError(error, OperationType.GET, docPath);
        } catch (e) {
          console.warn('Erro reportado pelo listener do Firestore:', e);
        }
      }
    );

    // Listener dedicado e exclusivo para Administrador Geral: /managerial_fixed_expenses/{companyId}
    if (this.isCurrentSessionAdminQuick(Database.getState())) {
      const fixedRef = doc(db, 'managerial_fixed_expenses', companyId);
      this.fixedExpensesUnsubscribe = onSnapshot(
        fixedRef,
        (fixedSnap) => {
          if (fixedSnap.metadata.hasPendingWrites) return;
          if (!this.isCurrentSessionAdminQuick(Database.getState())) return;
          if (!fixedSnap.exists()) {
            this.lastRemoteFixedExpensesSnapshot = [];
            return;
          }
          const data = fixedSnap.data() as Record<string, any>;
          const remoteItems = Array.isArray(data?.items)
            ? (data.items as ManagerialFixedExpense[])
            : [];
          this.lastRemoteFixedExpensesSnapshot = cloneValue(remoteItems);
          try {
            this.isRemoteApplying = true;
            const rec = Database.reconcileFixedExpensesFromRemote(remoteItems);
            if (rec.localUnsyncedChanges && auth.currentUser && !this.isQuotaPaused()) {
              setTimeout(() => {
                if (!this.isQuotaPaused()) {
                  this.syncToFirebase().catch(console.warn);
                }
              }, 1200);
            }
          } catch (err) {
            console.warn('Erro ao reconciliar despesas fixas gerenciais:', err);
          } finally {
            this.isRemoteApplying = false;
          }
        },
        (err) => {
          // Nunca interrompe a sincronização principal caso o documento ainda não exista ou perfil tenha mudado
          console.warn('Listener de despesas fixas gerenciais indisponível:', err?.message || err);
        }
      );

      // Listeners dedicados e independentes por empresa para Despesas Variáveis Gerenciais:
      // /managerial_variable_expenses/{companyId} (estritamente exclusivo do Administrador Geral; sem resumo anônimo)
      this.startVariableExpensesRealtimeListeners(Database.getState());
    } else if (Database.isEstimatedNetProfitAuthorizedForUser()) {
      // Listener somente leitura no resumo agregado anônimo para não-admins autorizados pelo Admin Geral
      const summaryRef = doc(db, 'managerial_fixed_expense_summaries', companyId);
      this.fixedExpenseSummaryUnsubscribe = onSnapshot(
        summaryRef,
        (sumSnap) => {
          if (!Database.isEstimatedNetProfitAuthorizedForUser()) {
            Database.clearFixedExpenseSummaryCache();
            return;
          }
          if (!sumSnap.exists()) return;
          const data = sumSnap.data() as Record<string, any>;
          const remoteSegments = Array.isArray(data?.segments)
            ? (data.segments as FixedExpenseAccrualSummarySegment[])
            : [];
          try {
            this.isRemoteApplying = true;
            Database.reconcileFixedExpenseSummaryFromRemote(remoteSegments);
          } catch (err) {
            console.warn('Erro ao reconciliar resumo agregado de despesas fixas:', err);
          } finally {
            this.isRemoteApplying = false;
          }
        },
        (err) => {
          console.warn('Listener do resumo agregado de despesas fixas indisponível:', err?.message || err);
        }
      );
    } else {
      Database.clearFixedExpenseSummaryCache();
    }
  }

  private static stopRealtimeSync() {
    if (this.snapshotUnsubscribe) {
      this.snapshotUnsubscribe();
      this.snapshotUnsubscribe = null;
    }
    if (this.fixedExpensesUnsubscribe) {
      this.fixedExpensesUnsubscribe();
      this.fixedExpensesUnsubscribe = null;
    }
    if (this.fixedExpenseSummaryUnsubscribe) {
      this.fixedExpenseSummaryUnsubscribe();
      this.fixedExpenseSummaryUnsubscribe = null;
    }
    if (this.variableExpensesUnsubscribes.size > 0) {
      for (const unsub of this.variableExpensesUnsubscribes.values()) {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      this.variableExpensesUnsubscribes.clear();
    }
  }

  public static primeRemoteFixedExpensesSnapshot(items: ManagerialFixedExpense[] | null): void {
    this.lastRemoteFixedExpensesSnapshot = items ? cloneValue(items) : null;
  }

  private static hasUnsyncedFixedExpenses(localItems: ManagerialFixedExpense[] | undefined): boolean {
    const localList = Array.isArray(localItems) ? localItems : [];
    const remoteList = this.lastRemoteFixedExpensesSnapshot;
    if (remoteList === null) {
      return localList.length > 0;
    }
    try {
      return (
        JSON.stringify(sanitizeForFirestore(localList)) !==
        JSON.stringify(sanitizeForFirestore(remoteList))
      );
    } catch {
      return true;
    }
  }

  private static async syncFixedExpensesToFirebase(
    companyId: string,
    updatedByUid: string,
    localItems: ManagerialFixedExpense[] | undefined
  ): Promise<boolean> {
    const localList = Array.isArray(localItems) ? localItems : [];
    const fixedRef = doc(db, 'managerial_fixed_expenses', companyId);

    const mergedCommitted = await runTransaction(db, async (tx) => {
      const snap = await tx.get(fixedRef);
      const remoteItems: ManagerialFixedExpense[] = snap.exists() && Array.isArray(snap.data()?.items)
        ? (snap.data().items as ManagerialFixedExpense[])
        : [];

      const byId = new Map<string, ManagerialFixedExpense>();
      for (const r of remoteItems) {
        if (r && typeof r.id === 'string') byId.set(r.id, r);
      }
      for (const l of localList) {
        if (!l || typeof l.id !== 'string') continue;
        const prev = byId.get(l.id);
        if (!prev || (l.updatedAt || '') >= (prev.updatedAt || '')) {
          byId.set(l.id, l);
        }
      }

      const mergedList = Array.from(byId.values()).sort((a, b) =>
        (b.createdAt || '').localeCompare(a.createdAt || '')
      );
      const sanitizedMerged = sanitizeForFirestore(mergedList) as ManagerialFixedExpense[];
      const sanitizedRemote = sanitizeForFirestore(remoteItems) as ManagerialFixedExpense[];

      if (snap.exists() && JSON.stringify(sanitizedMerged) === JSON.stringify(sanitizedRemote)) {
        return { wrote: false, items: sanitizedMerged };
      }

      const nowIso = new Date().toISOString();
      const version = Date.now() * 1000 + Math.floor(Math.random() * 1000);
      tx.set(fixedRef, {
        companyId,
        updatedAt: nowIso,
        updatedBy: updatedByUid,
        version,
        items: sanitizedMerged,
      });
      return { wrote: true, items: sanitizedMerged };
    });

    this.lastRemoteFixedExpensesSnapshot = cloneValue(mergedCommitted.items);
    if (mergedCommitted.wrote) {
      MonitoringClient.recordFirebaseOps({ reads: 1, writes: 1 });
      // Atualiza também o resumo agregado anônimo para Dashboard de usuários autorizados (zero vazamento de itens)
      try {
        const summaryRef = doc(db, 'managerial_fixed_expense_summaries', companyId);
        const anonymousSegments = sanitizeForFirestore(
          buildAnonymousFixedExpenseAccrualSummary(mergedCommitted.items)
        ) as FixedExpenseAccrualSummarySegment[];
        await setDoc(summaryRef, {
          companyId,
          updatedAt: new Date().toISOString(),
          updatedBy: updatedByUid,
          version: Date.now() * 1000 + Math.floor(Math.random() * 1000),
          segments: anonymousSegments,
        });
        MonitoringClient.recordFirebaseOps({ writes: 1 });
      } catch (summaryErr) {
        console.warn('Aviso ao sincronizar resumo agregado anônimo de despesas fixas:', summaryErr);
      }
    }
    return true;
  }

  private static resolveTargetCompanyIdsForVariableExpenses(
    stateRef?: DatabaseState | null,
    localItems?: ManagerialVariableExpense[]
  ): string[] {
    const ids = new Set<string>();
    const rootComp = getSyncRootCompanyId();
    if (isValidVariableExpenseCompanyId(rootComp)) {
      ids.add(rootComp);
    }
    if (this.lastRemoteRegisteredCompanyIds) {
      for (const [k, v] of Object.entries(this.lastRemoteRegisteredCompanyIds)) {
        if (v === true && isValidVariableExpenseCompanyId(k)) {
          ids.add(k);
        }
      }
    }
    const companies = stateRef?.companies;
    if (Array.isArray(companies)) {
      for (const c of companies) {
        if (c && isValidVariableExpenseCompanyId(c.id)) {
          ids.add(c.id);
        }
      }
    }
    if (Array.isArray(localItems)) {
      for (const item of localItems) {
        if (item && isValidVariableExpenseCompanyId(item.companyId)) {
          ids.add(item.companyId);
        }
      }
    }
    for (const cachedCompId of this.lastRemoteVariableExpensesByCompany.keys()) {
      if (isValidVariableExpenseCompanyId(cachedCompId)) {
        ids.add(cachedCompId);
      }
    }
    return Array.from(ids).sort();
  }

  private static startVariableExpensesRealtimeListeners(stateRef?: DatabaseState | null): void {
    const effectiveState = stateRef || Database.getState();
    if (!this.isCurrentSessionAdminQuick(effectiveState)) return;

    const targetCompanies = this.resolveTargetCompanyIdsForVariableExpenses(
      effectiveState,
      effectiveState.variableExpenses
    );

    for (const compId of targetCompanies) {
      if (this.variableExpensesUnsubscribes.has(compId)) continue;
      const varRef = doc(db, MANAGERIAL_VARIABLE_EXPENSES_COLLECTION, compId);
      const unsub = onSnapshot(
        varRef,
        (varSnap) => {
          if (varSnap.metadata.hasPendingWrites) return;
          const currentState = Database.getState();
          if (!this.isCurrentSessionAdminQuick(currentState)) return;

          const prevBase = this.lastRemoteVariableExpensesByCompany.get(compId) ?? null;
          if (!varSnap.exists()) {
            this.lastRemoteVariableExpensesByCompany.set(compId, []);
            const localForComp = filterValidVariableExpensesForCompany(
              currentState.variableExpenses,
              compId
            );
            if (localForComp.length > 0 && auth.currentUser && !this.isQuotaPaused()) {
              setTimeout(() => {
                if (!this.isQuotaPaused()) {
                  this.syncToFirebase().catch(console.warn);
                }
              }, 1200);
            }
            return;
          }

          const data = varSnap.data() as Record<string, any>;
          const remoteItemsForComp = filterValidVariableExpensesForCompany(data?.items, compId);
          this.lastRemoteVariableExpensesByCompany.set(compId, cloneValue(remoteItemsForComp));

          try {
            const localForComp = filterValidVariableExpensesForCompany(
              currentState.variableExpenses,
              compId
            );
            const compRec = reconcileCompanyVariableExpenses(
              localForComp,
              remoteItemsForComp,
              compId,
              { baseRemoteItems: prevBase }
            );
            this.isRemoteApplying = true;
            Database.reconcileVariableExpensesFromRemote(remoteItemsForComp);
            if (compRec.localUnsyncedChanges && auth.currentUser && !this.isQuotaPaused()) {
              setTimeout(() => {
                if (!this.isQuotaPaused()) {
                  this.syncToFirebase().catch(console.warn);
                }
              }, 1200);
            }
          } catch (err) {
            console.warn(
              `Erro ao reconciliar despesas variáveis gerenciais (${compId}):`,
              err
            );
          } finally {
            this.isRemoteApplying = false;
          }
        },
        (err) => {
          console.warn(
            `Listener de despesas variáveis gerenciais (${compId}) indisponível:`,
            err?.message || err
          );
        }
      );
      this.variableExpensesUnsubscribes.set(compId, unsub);
    }
  }

  public static primeRemoteVariableExpensesSnapshot(
    companyId: string,
    items: ManagerialVariableExpense[] | null
  ): void {
    if (!isValidVariableExpenseCompanyId(companyId)) return;
    if (items === null) {
      this.lastRemoteVariableExpensesByCompany.delete(companyId);
      return;
    }
    this.lastRemoteVariableExpensesByCompany.set(
      companyId,
      filterValidVariableExpensesForCompany(items, companyId)
    );
  }

  public static clearRemoteVariableExpensesSnapshots(): void {
    this.lastRemoteVariableExpensesByCompany.clear();
  }

  public static getRemoteVariableExpensesSnapshot(
    companyId: string
  ): ManagerialVariableExpense[] | null {
    const cached = this.lastRemoteVariableExpensesByCompany.get(companyId);
    return cached ? cloneValue(cached) : null;
  }

  public static hasUnsyncedVariableExpenses(
    localItems: ManagerialVariableExpense[] | undefined,
    stateRef?: DatabaseState | null
  ): boolean {
    const targetCompanies = this.resolveTargetCompanyIdsForVariableExpenses(stateRef, localItems);
    for (const compId of targetCompanies) {
      const localForComp = filterValidVariableExpensesForCompany(localItems, compId);
      const remoteForComp = this.lastRemoteVariableExpensesByCompany.get(compId);
      if (remoteForComp === undefined) {
        if (localForComp.length > 0) return true;
        continue;
      }
      try {
        const localStr = JSON.stringify(sanitizeForFirestore(localForComp));
        const remoteStr = JSON.stringify(sanitizeForFirestore(remoteForComp));
        if (localStr !== remoteStr) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  private static async syncVariableExpensesToFirebase(
    updatedByUid: string,
    localItems: ManagerialVariableExpense[] | undefined,
    stateRef?: DatabaseState | null
  ): Promise<boolean> {
    const targetCompanies = this.resolveTargetCompanyIdsForVariableExpenses(stateRef, localItems);
    for (const compId of targetCompanies) {
      const localForComp = filterValidVariableExpensesForCompany(localItems, compId);
      const cachedRemote = this.lastRemoteVariableExpensesByCompany.get(compId);

      // Evita leituras/gravações desnecessárias para empresas sem diferença pendente
      if (cachedRemote === undefined && localForComp.length === 0) {
        continue;
      }
      if (cachedRemote !== undefined) {
        try {
          if (
            JSON.stringify(sanitizeForFirestore(localForComp)) ===
            JSON.stringify(sanitizeForFirestore(cachedRemote))
          ) {
            continue;
          }
        } catch {
          // prossegue para reconciliação transacional
        }
      }

      const varRef = doc(db, MANAGERIAL_VARIABLE_EXPENSES_COLLECTION, compId);
      const txOutcome = await runTransaction(db, async (tx) => {
        const snap = await tx.get(varRef);
        const snapData = snap.exists() ? (snap.data() as Record<string, any>) : null;
        const remoteForComp = snapData
          ? filterValidVariableExpensesForCompany(snapData.items, compId)
          : [];
        const previousVersion =
          snapData && typeof snapData.version === 'number' ? snapData.version : null;

        const reconciled = reconcileCompanyVariableExpenses(
          localForComp,
          remoteForComp,
          compId,
          { baseRemoteItems: cachedRemote ?? null }
        );

        const sanitizedMerged = sanitizeForFirestore(
          reconciled.mergedItems
        ) as ManagerialVariableExpense[];
        const sanitizedRemote = sanitizeForFirestore(
          remoteForComp
        ) as ManagerialVariableExpense[];

        if (
          snap.exists() &&
          JSON.stringify(sanitizedMerged) === JSON.stringify(sanitizedRemote)
        ) {
          return {
            wrote: false,
            items: sanitizedMerged,
            remoteChanged: reconciled.remoteChanged,
          };
        }

        const payload = buildManagerialVariableExpensesDocPayload({
          companyId: compId,
          updatedByUid,
          items: sanitizedMerged,
          previousVersion,
        });
        tx.set(varRef, payload);
        return {
          wrote: true,
          items: payload.items,
          remoteChanged: reconciled.remoteChanged,
        };
      });

      this.lastRemoteVariableExpensesByCompany.set(compId, cloneValue(txOutcome.items));
      if (txOutcome.wrote) {
        MonitoringClient.recordFirebaseOps({ reads: 1, writes: 1 });
      }
      if (txOutcome.remoteChanged) {
        try {
          this.isRemoteApplying = true;
          Database.reconcileVariableExpensesFromRemote(txOutcome.items);
        } finally {
          this.isRemoteApplying = false;
        }
      }
    }
    return true;
  }

  /**
   * Agenda uma sincronização com debounce inteligente (>= 1s) e fila persistente (nunca descarta alterações)
   */
  private static queueSyncToFirebase() {
    this.enqueueOperation({
      operationKey: 'general:state_change',
      entityType: 'general',
      label: 'Alteração de dados do ERP',
    });

    if (this.isQuotaPaused()) {
      this.status.status = 'error';
      this.status.lastErrorCode = 'QUOTA_EXCEEDED';
      this.status.lastError =
        'Cota diária gratuita de gravações do Firebase Firestore atingida. Alteração salva localmente neste dispositivo.';
      this.notify();
      return;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.status.status = 'offline';
      this.status.lastErrorCode = 'OFFLINE';
      this.status.lastError =
        'Sem conexão com a internet. Alteração salva localmente aguardando sincronização.';
      this.notify();
      return;
    }

    if (!auth.currentUser) {
      this.status.status = 'error';
      this.status.lastErrorCode = 'AUTH_REQUIRED';
      this.status.lastError =
        'Sessão do Firebase não autenticada. Faça login novamente para sincronizar na nuvem.';
      this.notify();
      return;
    }

    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
    }

    this.syncDebounceTimer = setTimeout(() => {
      this.syncDebounceTimer = null;
      if (!this.isQuotaPaused()) {
        this.syncToFirebase().catch(console.warn);
      }
    }, SYNC_DEBOUNCE_MS);
  }

  /**
   * Confirma uma operação crítica diretamente no Firebase Firestore (sem esperar debounce),
   * aguardando confirmação efetiva do servidor e retornando estado claro para a interface.
   */
  public static async commitCriticalOperation(params: {
    operationKey: string;
    entityType: SyncEntityType;
    entityId?: string;
    label: string;
    forcedState?: DatabaseState;
    overwriteAll?: boolean;
  }): Promise<SyncCommitResult> {
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }

    const op = this.enqueueOperation({
      operationKey: params.operationKey,
      entityType: params.entityType,
      entityId: params.entityId,
      label: params.label,
    });

    // 1. Verifica conectividade antes de tentar gravar
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.status.status = 'offline';
      this.status.lastErrorCode = 'OFFLINE';
      this.status.lastError =
        'Sem conexão com a internet. Registro salvo localmente e aguardando sincronização automática.';
      this.notify();
      return {
        ok: false,
        syncState: 'pending_offline',
        operationId: op.id,
        errorCode: 'OFFLINE',
        message:
          'Sem conexão com a internet. O registro foi salvo apenas neste dispositivo e será enviado automaticamente ao Firebase quando a conexão voltar.',
      };
    }

    // 2. Verifica autenticação ativa no Firebase Auth
    if (!auth.currentUser) {
      const msg =
        'Sua sessão no Firebase expirou ou não está autenticada. O registro ficou salvo apenas localmente. Faça login novamente e clique em "Sincronizar agora".';
      this.markProcessingItemsOutcome('failed', 'AUTH_REQUIRED', msg);
      op.status = 'failed';
      op.errorCode = 'AUTH_REQUIRED';
      op.lastError = msg;
      this.saveQueueToStorage();
      this.status.status = 'error';
      this.status.lastErrorCode = 'AUTH_REQUIRED';
      this.status.lastError = msg;
      this.notify();
      return {
        ok: false,
        syncState: 'failed',
        operationId: op.id,
        errorCode: 'AUTH_REQUIRED',
        message: msg,
      };
    }

    // 3. Executa gravação efetiva e aguarda confirmação real do servidor
    const ok = await this.syncToFirebase(params.forcedState || Database.getState(), Boolean(params.overwriteAll));
    if (ok) {
      return {
        ok: true,
        syncState: 'confirmed',
        operationId: op.id,
        message: `${params.label} salvo e confirmado na nuvem (Firebase).`,
      };
    }

    const detail = this.lastSyncErrorDetail;
    if (detail?.code === 'OFFLINE' || detail?.code === 'NETWORK_ERROR') {
      return {
        ok: false,
        syncState: 'pending_offline',
        operationId: op.id,
        errorCode: detail.code,
        message: detail.message,
      };
    }

    return {
      ok: false,
      syncState: 'failed',
      operationId: op.id,
      errorCode: detail?.code || 'UNKNOWN',
      message: detail?.message || 'Não foi possível confirmar a gravação no Firebase.',
    };
  }

  /**
   * Reenvia manualmente todas as operações pendentes/falhas na fila (reseta pausa de cota para nova tentativa manual)
   */
  public static async retryPendingSync(): Promise<boolean> {
    this.retryAttemptCount = 0;
    this.clearQuotaCircuitBreaker();
    const ok = await this.syncToFirebase(Database.getState(), false, { bypassQuotaPause: true });
    if (ok && auth.currentUser && !this.snapshotUnsubscribe && !this.isQuotaPaused()) {
      this.startRealtimeSync();
    }
    return ok;
  }

  /**
   * Garante tentativa confiável de sincronização antes do backup local e encerramento de sessão.
   * - Aguarda qualquer sincronização já em andamento (inFlightSyncPromise).
   * - Se não houver pendências reais (fila, debounce agendado ou diff local), retorna imediatamente sem gravar nada.
   * - Se houver pendências e o dispositivo estiver online e autenticado, cancela o debounce e aguarda confirmação real do Firestore.
   * - Nunca apaga registros pendentes nem limpa a fila de sincronização em caso de offline/falha.
   */
  public static async flushPendingSyncBeforeLogout(options?: {
    timeoutMs?: number;
    reason?: string;
  }): Promise<LogoutSyncFlushResult> {
    const timeoutMs = Math.max(2000, options?.timeoutMs ?? 15000);
    const deadlineAt = Date.now() + timeoutMs;

    const raceWithRemainingTimeout = async <T>(
      promise: Promise<T>
    ): Promise<{ timedOut: boolean; value?: T }> => {
      const remaining = Math.max(250, deadlineAt - Date.now());
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          promise.then((value) => ({ timedOut: false, value })),
          new Promise<{ timedOut: boolean }>((resolve) => {
            timer = setTimeout(() => resolve({ timedOut: true }), remaining);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    // 1. Aguarda eventual sincronização já em voo antes de inspecionar o estado final
    if (this.inFlightSyncPromise) {
      const waited = await raceWithRemainingTimeout(
        this.inFlightSyncPromise.catch(() => false)
      );
      if (waited.timedOut) {
        const meta = this.getLocalBackupSyncMetadata(Database.getState());
        return {
          attempted: true,
          synced: false,
          confirmedInCloud: meta.confirmedInCloud,
          reason: 'timeout',
          message:
            'Tempo limite atingido ao aguardar a sincronização em andamento. As alterações pendentes foram mantidas localmente.',
          metadata: meta,
        };
      }
    }

    const initialMeta = this.getLocalBackupSyncMetadata(Database.getState());

    // 2. Se já está tudo sincronizado e sem debounce/fila/diff pendente, evita gravações desnecessárias
    if (!initialMeta.hasPendingSync) {
      return {
        attempted: false,
        synced: true,
        confirmedInCloud: initialMeta.confirmedInCloud,
        reason: 'already_synced',
        message: 'Todos os dados locais já estão sincronizados na nuvem.',
        metadata: initialMeta,
      };
    }

    // 3. Offline: não limpa fila nem descarta pendências; informa claramente para permitir saída segura
    if (!initialMeta.isOnline) {
      return {
        attempted: false,
        synced: false,
        confirmedInCloud: false,
        reason: 'offline',
        message:
          'Sem conexão com a internet. As alterações pendentes foram preservadas localmente e incluídas no backup.',
        metadata: initialMeta,
      };
    }

    // 4. Sessão Firebase ausente/expirada: preserva pendências intactas
    if (!auth.currentUser) {
      return {
        attempted: false,
        synced: false,
        confirmedInCloud: false,
        reason: 'auth_required',
        message:
          'Sessão do Firebase Authentication não está ativa. As alterações pendentes foram mantidas localmente.',
        metadata: initialMeta,
      };
    }

    // 5. Dispara envio efetivo imediato (cancelando debounce pendente) e aguarda confirmação real do Firestore
    const syncOutcome = await raceWithRemainingTimeout(
      this.syncToFirebase(Database.getState(), false, { bypassQuotaPause: true }).catch(() => false)
    );

    const finalMeta = this.getLocalBackupSyncMetadata(Database.getState());

    if (syncOutcome.timedOut) {
      return {
        attempted: true,
        synced: false,
        confirmedInCloud: finalMeta.confirmedInCloud,
        reason: 'timeout',
        message:
          'Tempo limite atingido ao aguardar confirmação do Firebase. As alterações pendentes foram preservadas localmente e na fila.',
        metadata: finalMeta,
      };
    }

    if (syncOutcome.value === true && !finalMeta.hasPendingSync) {
      return {
        attempted: true,
        synced: true,
        confirmedInCloud: finalMeta.confirmedInCloud,
        reason: 'synced',
        message: 'Alterações pendentes enviadas e confirmadas no Firebase com sucesso.',
        metadata: finalMeta,
      };
    }

    return {
      attempted: true,
      synced: false,
      confirmedInCloud: finalMeta.confirmedInCloud,
      reason: finalMeta.lastErrorCode ? 'error' : 'still_pending',
      message:
        finalMeta.lastError ||
        'Nem todas as alterações locais puderam ser confirmadas na nuvem neste momento. A fila de sincronização foi preservada.',
      metadata: finalMeta,
    };
  }

  /**
   * Sincroniza o estado atual do ERP diretamente para o Firebase Firestore,
   * com envio diferencial rápido entre computadores, proteção contra concorrência,
   * eliminação de gravações sem alteração (no-op) e disjuntor de cota diária.
   */
  public static async syncToFirebase(
    forcedState?: DatabaseState,
    overwriteAll: boolean = false,
    options?: { bypassQuotaPause?: boolean }
  ): Promise<boolean> {
    if (this.syncDebounceTimer) {
      clearTimeout(this.syncDebounceTimer);
      this.syncDebounceTimer = null;
    }

    if (this.isQuotaPaused() && !options?.bypassQuotaPause) {
      const msg =
        'Cota diária gratuita de gravações do Firebase Firestore atingida. Suas alterações continuam salvas localmente neste dispositivo.';
      this.lastSyncErrorDetail = { code: 'QUOTA_EXCEEDED', message: msg };
      this.status.status = 'error';
      this.status.lastErrorCode = 'QUOTA_EXCEEDED';
      this.status.lastError = msg;
      this.notify();
      return false;
    }

    // Se já houver sincronização em andamento, NÃO descarta: marca como pendente,
    // aguarda a execução em curso e processa o restante imediatamente em seguida.
    if (this.isSyncingInProgress) {
      this.pendingSyncRequested = true;
      if (overwriteAll) {
        this.pendingOverwriteAll = true;
      }
      if (this.inFlightSyncPromise) {
        try {
          await this.inFlightSyncPromise;
        } catch {
          // ignore
        }
      }
      if (this.pendingSyncRequested && !this.isSyncingInProgress && !this.isQuotaPaused()) {
        const nextOverwrite = this.pendingOverwriteAll;
        this.pendingSyncRequested = false;
        this.pendingOverwriteAll = false;
        return this.syncToFirebase(forcedState || Database.getState(), nextOverwrite, options);
      }
      return this.status.status === 'connected' && !this.hasPendingQueueItems();
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.lastSyncErrorDetail = {
        code: 'OFFLINE',
        message: 'Sem conexão com a internet. Alterações salvas localmente aguardando sincronização.',
      };
      this.status.status = 'offline';
      this.status.lastErrorCode = 'OFFLINE';
      this.status.lastError = this.lastSyncErrorDetail.message;
      this.notify();
      return false;
    }

    const currentUser = auth.currentUser;
    if (!currentUser) {
      this.lastSyncErrorDetail = {
        code: 'AUTH_REQUIRED',
        message: 'Sessão do Firebase não autenticada ou expirada. Faça login novamente para sincronizar.',
      };
      this.status.status = 'error';
      this.status.lastErrorCode = 'AUTH_REQUIRED';
      this.status.lastError = this.lastSyncErrorDetail.message;
      this.notify();
      return false;
    }

    const runSync = async (): Promise<boolean> => {
      this.isSyncingInProgress = true;
      this.lastSyncErrorDetail = null;
      this.markActiveQueueItemsProcessing();
      this.status.status = 'syncing';
      this.notify();

      const companyId = getSyncRootCompanyId();
      const docPath = `erp_sync/${companyId}`;
      const docRef = doc(db, 'erp_sync', companyId);
      let writtenVersionForThisAttempt: number | null = null;

      try {
        const initialState = forcedState || Database.getState();
        const actorContext = await this.resolveActorContext(initialState);
        const isCurrentAdmin = actorContext.isCurrentAdmin;

        // Operadores sem perfil ativo aprovado em /users/{uid} não podem gravar em /erp_sync
        if (!isCurrentAdmin && !actorContext.hasFirestoreProfile) {
          const msg = `Perfil /users/${currentUser.uid} não encontrado ou inativo no Firestore.`;
          this.lastSyncErrorDetail = { code: 'PROFILE_INACTIVE', message: msg };
          this.markProcessingItemsOutcome('failed', 'PROFILE_INACTIVE', msg);
          this.status.status = 'error';
          this.status.lastErrorCode = 'PROFILE_INACTIVE';
          this.status.lastError = msg;
          this.notify();
          return false;
        }

        const localSnapshotBeforeTx = cloneValue(forcedState || Database.getState());
        const syncStartCutoffIso = new Date().toISOString();
        const prevRemoteSnapshotBeforeTx = this.lastRemoteStateSnapshot
          ? cloneValue(this.lastRemoteStateSnapshot)
          : null;

        // 1) Pré-verificação local rápida (0 leituras e 0 gravações no Firestore quando não há alteração real)
        if (!overwriteAll && this.lastRemoteStateSnapshot) {
          const remoteAuditLen = Array.isArray(this.lastRemoteStateSnapshot.auditLogs)
            ? this.lastRemoteStateSnapshot.auditLogs.length
            : 0;
          const remoteMovLen = Array.isArray(this.lastRemoteStateSnapshot.stockMovements)
            ? this.lastRemoteStateSnapshot.stockMovements.length
            : 0;
          const quickCheck = prepareErpSyncPayload({
            rawState: localSnapshotBeforeTx,
            companyId,
            updatedByUid: currentUser.uid,
            isCurrentAdmin,
            overwriteAll: false,
            actorRole: actorContext.role,
            actorCompanyId: actorContext.companyId,
            actorPermissions: actorContext.permissions,
            lastRemoteStateSnapshot: this.lastRemoteStateSnapshot,
            lastRemoteUsersSnapshot: this.lastRemoteUsersSnapshot,
            lastRemoteRegisteredCompanyIds: this.lastRemoteRegisteredCompanyIds,
            maxAuditLogs: remoteAuditLen === 15 ? 15 : 30,
            maxStockMovements: remoteMovLen === 100 ? 100 : 150,
          });
          if (!quickCheck.hasWritableChanges) {
            if (isCurrentAdmin && this.hasUnsyncedFixedExpenses(localSnapshotBeforeTx.fixedExpenses)) {
              await this.syncFixedExpensesToFirebase(
                companyId,
                currentUser.uid,
                localSnapshotBeforeTx.fixedExpenses
              );
            }
            if (
              isCurrentAdmin &&
              this.hasUnsyncedVariableExpenses(
                localSnapshotBeforeTx.variableExpenses,
                localSnapshotBeforeTx
              )
            ) {
              await this.syncVariableExpensesToFirebase(
                currentUser.uid,
                localSnapshotBeforeTx.variableExpenses,
                localSnapshotBeforeTx
              );
            }
            this.markProcessingItemsConfirmed();
            this.status.status = 'connected';
            this.status.lastError = null;
            this.status.lastErrorCode = null;
            this.notify();
            return true;
          }
        }

        const computeEstimatedDocBytes = (
          candidatePayload: Record<string, any>,
          isPartial: boolean,
          baseSnapshot: Record<string, any> | null
        ): number => {
          if (!isPartial || !baseSnapshot) {
            return estimateUtf8ByteSize(candidatePayload);
          }
          const projectedDoc = {
            ...candidatePayload,
            state: {
              ...baseSnapshot,
              ...candidatePayload.state,
            },
          };
          return estimateUtf8ByteSize(projectedDoc);
        };

        type TxSyncResult = {
          wrote: boolean;
          writeVersion: number;
          updatedAt: string;
          estimatedBytes: number;
          isPartialState: boolean;
          payloadState: Record<string, any>;
          sanitizedUsers: DatabaseState['users'];
          registeredCompanyIds: Record<string, boolean> | null;
          committedFullState: DatabaseState;
          hadRemoteMerge: boolean;
        };

        // 2) Escrita atômica via runTransaction:
        //    - Resolve concorrência entre múltiplos computadores (lê versão mais recente do servidor,
        //      mescla alterações locais sem sobrescrever outros produtos/clientes/pedidos e grava atomicamente).
        //    - Rejeita IMEDIATAMENTE em caso de RESOURCE_EXHAUSTED, PERMISSION_DENIED ou UNAVAILABLE,
        //      evitando o backoff oculto de fila de escrita do SDK que mascarava cota como timeout.
        const txResult = await new Promise<TxSyncResult>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              reject(new Error('deadline-exceeded: Tempo esgotado ao sincronizar transação no Firestore.'));
            }
          }, 18000);

          runTransaction(db, async (tx): Promise<TxSyncResult> => {
            const serverSnap = await tx.get(docRef);
            const txWriteVersion = this.generateNextWriteVersion();

            if (!serverSnap.exists()) {
              if (!isCurrentAdmin) {
                const permErr: any = new Error(
                  'Documento raiz da empresa ainda não inicializado pelo Administrador no Firestore.'
                );
                permErr.code = 'permission-denied';
                throw permErr;
              }

              let prepared = prepareErpSyncPayload({
                rawState: localSnapshotBeforeTx,
                companyId,
                updatedByUid: currentUser.uid,
                isCurrentAdmin: true,
                overwriteAll: true,
                actorRole: actorContext.role,
                actorCompanyId: actorContext.companyId,
                lastRemoteStateSnapshot: null,
                lastRemoteUsersSnapshot: null,
                lastRemoteRegisteredCompanyIds: null,
                version: txWriteVersion,
              });

              let estimatedBytes = computeEstimatedDocBytes(prepared.payload, false, null);
              if (estimatedBytes > DOC_SIZE_SAFE_CEILING_BYTES) {
                prepared = prepareErpSyncPayload({
                  rawState: localSnapshotBeforeTx,
                  companyId,
                  updatedByUid: currentUser.uid,
                  isCurrentAdmin: true,
                  overwriteAll: true,
                  actorRole: actorContext.role,
                  actorCompanyId: actorContext.companyId,
                  lastRemoteStateSnapshot: null,
                  lastRemoteUsersSnapshot: null,
                  lastRemoteRegisteredCompanyIds: null,
                  version: txWriteVersion,
                  maxAuditLogs: 15,
                  maxStockMovements: 100,
                });
                estimatedBytes = computeEstimatedDocBytes(prepared.payload, false, null);
              }
              if (estimatedBytes > DOC_SIZE_HARD_CEILING_BYTES) {
                const kb = Math.round(estimatedBytes / 1024);
                throw new Error(
                  `DOCUMENT_TOO_LARGE: O documento centralizado do Firestore atingiu ${kb} KB (limite máximo: 1024 KB).`
                );
              }

              writtenVersionForThisAttempt = txWriteVersion;
              this.recordOwnWrittenVersion(txWriteVersion);
              tx.set(docRef, prepared.payload);

              return {
                wrote: true,
                writeVersion: txWriteVersion,
                updatedAt: prepared.payload.updatedAt,
                estimatedBytes,
                isPartialState: false,
                payloadState: prepared.payload.state,
                sanitizedUsers: prepared.sanitizedUsers,
                registeredCompanyIds: prepared.registeredCompanyIds,
                committedFullState: localSnapshotBeforeTx,
                hadRemoteMerge: false,
              };
            }

            const serverData = serverSnap.data() as Record<string, any>;
            const serverVersion = typeof serverData?.version === 'number' ? serverData.version : 0;
            const serverUpdatedAt = typeof serverData?.updatedAt === 'string' ? serverData.updatedAt : '';
            const serverState = serverData?.state as DatabaseState | undefined;
            const serverRegistered =
              serverData?.registeredCompanyIds && typeof serverData.registeredCompanyIds === 'object'
                ? (serverData.registeredCompanyIds as Record<string, boolean>)
                : null;

            const effectiveVersion = Math.max(txWriteVersion, serverVersion + 1);

            if (overwriteAll && isCurrentAdmin) {
              let prepared = prepareErpSyncPayload({
                rawState: localSnapshotBeforeTx,
                companyId,
                updatedByUid: currentUser.uid,
                isCurrentAdmin: true,
                overwriteAll: true,
                actorRole: actorContext.role,
                actorCompanyId: actorContext.companyId,
                lastRemoteStateSnapshot: serverState || null,
                lastRemoteUsersSnapshot: serverState?.users || null,
                lastRemoteRegisteredCompanyIds: serverRegistered,
                version: effectiveVersion,
              });

              let estimatedBytes = computeEstimatedDocBytes(prepared.payload, false, null);
              if (estimatedBytes > DOC_SIZE_SAFE_CEILING_BYTES) {
                prepared = prepareErpSyncPayload({
                  rawState: localSnapshotBeforeTx,
                  companyId,
                  updatedByUid: currentUser.uid,
                  isCurrentAdmin: true,
                  overwriteAll: true,
                  actorRole: actorContext.role,
                  actorCompanyId: actorContext.companyId,
                  lastRemoteStateSnapshot: serverState || null,
                  lastRemoteUsersSnapshot: serverState?.users || null,
                  lastRemoteRegisteredCompanyIds: serverRegistered,
                  version: effectiveVersion,
                  maxAuditLogs: 15,
                  maxStockMovements: 100,
                });
                estimatedBytes = computeEstimatedDocBytes(prepared.payload, false, null);
              }
              if (estimatedBytes > DOC_SIZE_HARD_CEILING_BYTES) {
                const kb = Math.round(estimatedBytes / 1024);
                throw new Error(
                  `DOCUMENT_TOO_LARGE: O documento centralizado do Firestore atingiu ${kb} KB (limite máximo: 1024 KB).`
                );
              }

              writtenVersionForThisAttempt = effectiveVersion;
              this.recordOwnWrittenVersion(effectiveVersion);
              tx.set(docRef, prepared.payload);

              return {
                wrote: true,
                writeVersion: effectiveVersion,
                updatedAt: prepared.payload.updatedAt,
                estimatedBytes,
                isPartialState: false,
                payloadState: prepared.payload.state,
                sanitizedUsers: prepared.sanitizedUsers,
                registeredCompanyIds: prepared.registeredCompanyIds,
                committedFullState: localSnapshotBeforeTx,
                hadRemoteMerge: false,
              };
            }

            // Reconciliação atômica pura (não muta o estado global durante possíveis retentativas da transação)
            const cleanServerUsers = serverState
              ? stripLegacyPasswordsFromUsers(serverState.users).users
              : [];
            const cleanServerState: DatabaseState | null = serverState
              ? { ...serverState, users: cleanServerUsers }
              : null;

            let candidateState = localSnapshotBeforeTx;
            let hadRemoteMerge = false;
            if (cleanServerState) {
              const computed = Database.computeReconciledState(
                localSnapshotBeforeTx,
                cleanServerState,
                serverUpdatedAt,
                {
                  baseRemoteState: prevRemoteSnapshotBeforeTx,
                  hasPendingLocalChanges: true,
                }
              );
              if (computed.merged) {
                candidateState = computed.mergedState;
                hadRemoteMerge =
                  serverVersion > (this.lastKnownRemoteVersion || 0) ||
                  !prevRemoteSnapshotBeforeTx;
              }
            }

            const fbEmailLower = (currentUser.email || '').trim().toLowerCase();
            const latestServerActor = (cleanServerUsers || []).find(
              (u) =>
                (currentUser.uid && u.firebaseUid === currentUser.uid) ||
                (fbEmailLower && (u.email || '').trim().toLowerCase() === fbEmailLower)
            );
            const effectiveActorPermissions =
              latestServerActor?.permissions || actorContext.permissions;

            let prepared = prepareErpSyncPayload({
              rawState: candidateState,
              companyId,
              updatedByUid: currentUser.uid,
              isCurrentAdmin,
              overwriteAll: false,
              actorRole: actorContext.role,
              actorCompanyId: actorContext.companyId,
              actorPermissions: effectiveActorPermissions,
              lastRemoteStateSnapshot: cleanServerState,
              lastRemoteUsersSnapshot: cleanServerState ? cleanServerUsers : this.lastRemoteUsersSnapshot,
              lastRemoteRegisteredCompanyIds: serverRegistered,
              version: effectiveVersion,
            });

            if (!prepared.hasWritableChanges) {
              return {
                wrote: false,
                writeVersion: serverVersion,
                updatedAt: serverUpdatedAt || new Date().toISOString(),
                estimatedBytes: estimateUtf8ByteSize(serverData),
                isPartialState: false,
                payloadState: (cleanServerState || localSnapshotBeforeTx) as Record<string, any>,
                sanitizedUsers: cleanServerUsers,
                registeredCompanyIds: serverRegistered,
                committedFullState: candidateState,
                hadRemoteMerge,
              };
            }

            let estimatedBytes = computeEstimatedDocBytes(
              prepared.payload,
              prepared.isPartialState,
              cleanServerState
            );
            if (estimatedBytes > DOC_SIZE_SAFE_CEILING_BYTES) {
              prepared = prepareErpSyncPayload({
                rawState: candidateState,
                companyId,
                updatedByUid: currentUser.uid,
                isCurrentAdmin,
                overwriteAll: false,
                actorRole: actorContext.role,
                actorCompanyId: actorContext.companyId,
                actorPermissions: effectiveActorPermissions,
                lastRemoteStateSnapshot: cleanServerState,
                lastRemoteUsersSnapshot: cleanServerState ? cleanServerUsers : this.lastRemoteUsersSnapshot,
                lastRemoteRegisteredCompanyIds: serverRegistered,
                version: effectiveVersion,
                maxAuditLogs: 15,
                maxStockMovements: 100,
              });
              estimatedBytes = computeEstimatedDocBytes(
                prepared.payload,
                prepared.isPartialState,
                cleanServerState
              );
            }

            if (estimatedBytes > DOC_SIZE_HARD_CEILING_BYTES) {
              const kb = Math.round(estimatedBytes / 1024);
              throw new Error(
                `DOCUMENT_TOO_LARGE: O documento centralizado do Firestore atingiu ${kb} KB (limite máximo: 1024 KB).`
              );
            }

            writtenVersionForThisAttempt = effectiveVersion;
            this.recordOwnWrittenVersion(effectiveVersion);
            if (prepared.isPartialState) {
              const dotUpdate: Record<string, any> = {
                companyId: prepared.payload.companyId,
                updatedAt: prepared.payload.updatedAt,
                updatedBy: prepared.payload.updatedBy,
                version: prepared.payload.version,
              };
              if (prepared.payload.registeredCompanyIds) {
                dotUpdate.registeredCompanyIds = prepared.payload.registeredCompanyIds;
              }
              const partialState = prepared.payload.state || {};
              for (const stateKey of Object.keys(partialState)) {
                dotUpdate[`state.${stateKey}`] = partialState[stateKey];
              }
              tx.update(docRef, dotUpdate);
            } else {
              tx.set(docRef, prepared.payload, { merge: true });
            }

            const mergedRemoteDocState: Record<string, any> = cleanServerState
              ? { ...cleanServerState, ...prepared.payload.state }
              : { ...prepared.payload.state };

            return {
              wrote: true,
              writeVersion: effectiveVersion,
              updatedAt: prepared.payload.updatedAt,
              estimatedBytes,
              isPartialState: prepared.isPartialState,
              payloadState: mergedRemoteDocState,
              sanitizedUsers: prepared.sanitizedUsers,
              registeredCompanyIds: prepared.registeredCompanyIds || serverRegistered,
              committedFullState: candidateState,
              hadRemoteMerge,
            };
          }).then(
            (res) => {
              clearTimeout(timer);
              if (!settled) {
                settled = true;
                resolve(res);
              }
            },
            (err) => {
              clearTimeout(timer);
              if (isQuotaExceededError(err)) {
                this.activateQuotaCircuitBreaker();
              }
              if (!settled) {
                settled = true;
                reject(err);
              }
            }
          );
        });

        this.clearQuotaCircuitBreaker();
        this.updateDocumentSizeMetrics(txResult.estimatedBytes, txResult.committedFullState);
        MonitoringClient.recordFirebaseOps({ reads: 1, writes: txResult.wrote ? 1 : 0 });
        if (txResult.writeVersion > 0) {
          this.lastKnownRemoteVersion = Math.max(this.lastKnownRemoteVersion || 0, txResult.writeVersion);
          this.lastAppliedSnapshotKey = `${txResult.writeVersion}|${txResult.updatedAt}`;
        }

        if (txResult.registeredCompanyIds) {
          this.lastRemoteRegisteredCompanyIds = txResult.registeredCompanyIds;
        }
        if (isCurrentAdmin || !this.lastRemoteUsersSnapshot) {
          this.lastRemoteUsersSnapshot = txResult.sanitizedUsers;
        }
        this.lastRemoteStateSnapshot = cloneValue(txResult.payloadState);

        Database.clearPendingFactoryReset();
        Database.markRemoteSynced(txResult.updatedAt, txResult.committedFullState, syncStartCutoffIso);

        // Se a transação incorporou alterações mais novas de outro computador ou ordenação canônica de auditLogs,
        // reflete localmente sob isRemoteApplying = true (sem disparar nova fila de sincronização)
        const auditLogsAlignedInTx =
          JSON.stringify(
            sanitizeForFirestore((txResult.committedFullState.auditLogs || []).slice(0, 30))
          ) !==
          JSON.stringify(
            sanitizeForFirestore((localSnapshotBeforeTx.auditLogs || []).slice(0, 30))
          );

        if (txResult.hadRemoteMerge || auditLogsAlignedInTx) {
          try {
            this.isRemoteApplying = true;
            Database.reconcileWithRemote(txResult.committedFullState, txResult.updatedAt, {
              baseRemoteState: prevRemoteSnapshotBeforeTx,
              hasPendingLocalChanges: false,
            });
          } finally {
            this.isRemoteApplying = false;
          }
        }

        if (isCurrentAdmin && this.hasUnsyncedFixedExpenses(localSnapshotBeforeTx.fixedExpenses)) {
          await this.syncFixedExpensesToFirebase(
            companyId,
            currentUser.uid,
            localSnapshotBeforeTx.fixedExpenses
          );
        }

        if (
          isCurrentAdmin &&
          this.hasUnsyncedVariableExpenses(
            localSnapshotBeforeTx.variableExpenses,
            localSnapshotBeforeTx
          )
        ) {
          await this.syncVariableExpensesToFirebase(
            currentUser.uid,
            localSnapshotBeforeTx.variableExpenses,
            localSnapshotBeforeTx
          );
        }

        this.markProcessingItemsConfirmed();
        this.retryAttemptCount = 0;
        this.status.status = 'connected';
        this.status.lastSyncAt = txResult.updatedAt;
        this.status.lastError = null;
        this.status.lastErrorCode = null;
        MonitoringClient.reportSyncEvent({
          status: 'connected',
          isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
          pendingCount: this.status.pendingCount,
          failedCount: this.status.failedCount,
          lastSyncAt: this.status.lastSyncAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          pendingOperations: this.status.queue.slice(0, 20),
          eventType: 'sync_success',
        });
        this.notify();
        return true;
      } catch (err: unknown) {
        if (writtenVersionForThisAttempt !== null) {
          this.ownWrittenVersions.delete(writtenVersionForThisAttempt);
        }
        const classified = classifyFirestoreError(err);

        if (classified.code === 'QUOTA_EXCEEDED') {
          this.activateQuotaCircuitBreaker(classified.message);
          MonitoringClient.reportSyncEvent({
            status: 'error',
            isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
            pendingCount: this.status.pendingCount,
            failedCount: this.status.failedCount,
            lastSyncAt: this.status.lastSyncAt,
            lastErrorCode: 'QUOTA_EXCEEDED',
            lastErrorMessage: err instanceof Error ? err.message : 'Cota do Firestore excedida durante gravação.',
            pendingOperations: this.status.queue.slice(0, 20),
            eventType: 'quota_exceeded',
          });
          return false;
        }

        this.lastSyncErrorDetail = { code: classified.code, message: classified.message };
        this.markProcessingItemsOutcome(
          classified.isTransient ? 'pending' : 'failed',
          classified.code,
          classified.message
        );
        this.status.status = classified.code === 'OFFLINE' ? 'offline' : 'error';
        this.status.lastError = classified.message;
        this.status.lastErrorCode = classified.code;
        MonitoringClient.reportSyncEvent({
          status: this.status.status,
          isOnline: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
          pendingCount: this.status.pendingCount,
          failedCount: this.status.failedCount,
          lastSyncAt: this.status.lastSyncAt,
          lastErrorCode: classified.code,
          lastErrorMessage: err instanceof Error ? err.message : classified.message,
          pendingOperations: this.status.queue.slice(0, 20),
          eventType:
            classified.code === 'DOCUMENT_TOO_LARGE'
              ? 'document_too_large'
              : classified.code === 'PERMISSION_DENIED'
              ? 'permission_denied'
              : classified.code === 'NETWORK_ERROR' || classified.code === 'OFFLINE'
              ? 'communication_error'
              : 'sync_failure',
        });
        this.notify();

        if (classified.isTransient) {
          this.scheduleAutoRetry();
        }

        // Erros transitórios de timeout/offline não devem gerar spam de exceção no console
        if (classified.code === 'NETWORK_ERROR' || classified.code === 'OFFLINE') {
          console.warn('Aviso na sincronização com o Firestore:', classified.message);
        } else {
          try {
            handleFirestoreError(err, OperationType.WRITE, docPath);
          } catch (e) {
            console.warn('Erro ao sincronizar com o Firestore:', e);
          }
        }
        return false;
      } finally {
        this.isSyncingInProgress = false;
        this.inFlightSyncPromise = null;
        // Garantia absoluta: o botão de sincronização nunca permanece travado em estado de carregamento
        if (this.status.status === 'syncing') {
          this.status.status = this.status.lastErrorCode ? 'error' : 'connected';
          this.notify();
        }
      }
    };

    const promise = runSync();
    this.inFlightSyncPromise = promise;
    const result = await promise;

    // Se ocorreram novas alterações enquanto esta sincronização estava em andamento e a anterior teve sucesso,
    // processa o restante imediatamente (nunca entra em loop caso a anterior tenha falhado ou batido cota)
    if (result && this.pendingSyncRequested && !this.isSyncingInProgress && !this.isQuotaPaused()) {
      const nextOverwrite = this.pendingOverwriteAll;
      this.pendingSyncRequested = false;
      this.pendingOverwriteAll = false;
      return this.syncToFirebase(Database.getState(), nextOverwrite, options);
    }

    return result;
  }

  /**
   * Recupera o estado remoto do Firebase Firestore (com timeout e tratamento de cota)
   */
  public static async pullFromFirebase(companyId?: string): Promise<boolean> {
    const targetCompId = companyId || getSyncRootCompanyId();

    try {
      const docRef = doc(db, 'erp_sync', targetCompId);
      const snap = await new Promise<Awaited<ReturnType<typeof getDoc>>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('deadline-exceeded: Tempo esgotado ao consultar dados remotos no Firestore.')),
          12000
        );
        getDoc(docRef).then(
          (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          }
        );
      });

      if (snap.exists()) {
        const data = snap.data() as Record<string, any>;
        if (data && data.state) {
          const remoteVersion = typeof data.version === 'number' ? data.version : 0;
          const remoteUpdatedAt = typeof data.updatedAt === 'string' ? data.updatedAt : '';
          const prevBase = this.lastRemoteStateSnapshot ? cloneValue(this.lastRemoteStateSnapshot) : null;

          this.updateDocumentSizeMetrics(estimateUtf8ByteSize(data));

          const remoteState = data.state as DatabaseState;
          const { users: cleanRemoteUsers, hadLegacyPasswords } = stripLegacyPasswordsFromUsers(remoteState.users);
          const remoteRegistered =
            data.registeredCompanyIds && typeof data.registeredCompanyIds === 'object'
              ? (data.registeredCompanyIds as Record<string, boolean>)
              : null;
          this.primeRemoteSnapshotCache(remoteState, remoteRegistered, {
            version: remoteVersion,
            updatedAt: remoteUpdatedAt,
          });

          const isCurrentAdmin = this.isCurrentSessionAdminQuick(Database.getState());
          const needsCompanyDirectoryBackfill = !this.lastRemoteRegisteredCompanyIds;

          this.isRemoteApplying = true;
          const cleanRemoteState: DatabaseState = {
            ...remoteState,
            users: cleanRemoteUsers,
          };
          const recResult = Database.reconcileWithRemote(cleanRemoteState, remoteUpdatedAt, {
            baseRemoteState: prevBase,
            hasPendingLocalChanges: this.hasAutoRetryableQueueItems(),
          });
          this.status.lastSyncAt = remoteUpdatedAt || new Date().toISOString();
          if (!this.isQuotaPaused()) {
            this.status.status = this.hasAutoRetryableQueueItems() ? 'pending' : 'connected';
          }
          this.notify();

          const shouldAdminOverwrite =
            isCurrentAdmin &&
            (recResult.bahiaMigrated || hadLegacyPasswords || needsCompanyDirectoryBackfill);
          const shouldPush =
            shouldAdminOverwrite || recResult.localUnsyncedChanges || this.hasAutoRetryableQueueItems();

          if (shouldPush && auth.currentUser && !this.isQuotaPaused()) {
            setTimeout(() => {
              if (!this.isQuotaPaused()) {
                this.syncToFirebase(Database.getState(), shouldAdminOverwrite).catch(console.warn);
              }
            }, 1200);
          }
          if (isCurrentAdmin) {
            try {
              const fixedSnap = await getDoc(doc(db, 'managerial_fixed_expenses', targetCompId));
              if (fixedSnap.exists()) {
                const fData = fixedSnap.data() as Record<string, any>;
                const remoteFixed = Array.isArray(fData?.items)
                  ? (fData.items as ManagerialFixedExpense[])
                  : [];
                this.lastRemoteFixedExpensesSnapshot = cloneValue(remoteFixed);
                this.isRemoteApplying = true;
                Database.reconcileFixedExpensesFromRemote(remoteFixed);
                this.isRemoteApplying = false;
              } else {
                this.lastRemoteFixedExpensesSnapshot = [];
              }
            } catch (fixedErr) {
              console.warn('Aviso ao consultar despesas fixas gerenciais no Firestore:', fixedErr);
            }

            // Consulta independente por empresa na coleção dedicada /managerial_variable_expenses/{companyId}
            try {
              const latestState = Database.getState();
              const targetCompIds = this.resolveTargetCompanyIdsForVariableExpenses(
                latestState,
                latestState.variableExpenses
              );
              let hasVariableLocalUnsynced = false;
              for (const compId of targetCompIds) {
                try {
                  const varSnap = await getDoc(
                    doc(db, MANAGERIAL_VARIABLE_EXPENSES_COLLECTION, compId)
                  );
                  const prevBase = this.lastRemoteVariableExpensesByCompany.get(compId) ?? null;
                  const remoteForComp = varSnap.exists()
                    ? filterValidVariableExpensesForCompany(
                        (varSnap.data() as Record<string, any>)?.items,
                        compId
                      )
                    : [];
                  this.lastRemoteVariableExpensesByCompany.set(compId, cloneValue(remoteForComp));
                  const localForComp = filterValidVariableExpensesForCompany(
                    Database.getState().variableExpenses,
                    compId
                  );
                  const compRec = reconcileCompanyVariableExpenses(
                    localForComp,
                    remoteForComp,
                    compId,
                    { baseRemoteItems: prevBase }
                  );
                  if (compRec.localUnsyncedChanges) {
                    hasVariableLocalUnsynced = true;
                  }
                  if (remoteForComp.length > 0) {
                    this.isRemoteApplying = true;
                    Database.reconcileVariableExpensesFromRemote(remoteForComp);
                    this.isRemoteApplying = false;
                  }
                } catch (compVarErr) {
                  console.warn(
                    `Aviso ao consultar despesas variáveis gerenciais (${compId}) no Firestore:`,
                    compVarErr
                  );
                }
              }
              if (this.snapshotUnsubscribe) {
                this.startVariableExpensesRealtimeListeners(Database.getState());
              }
              if (hasVariableLocalUnsynced && auth.currentUser && !this.isQuotaPaused()) {
                setTimeout(() => {
                  if (!this.isQuotaPaused()) {
                    this.syncToFirebase().catch(console.warn);
                  }
                }, 1200);
              }
            } catch (varErr) {
              console.warn('Aviso ao consultar despesas variáveis gerenciais no Firestore:', varErr);
            }
          } else if (Database.isEstimatedNetProfitAuthorizedForUser()) {
            try {
              const summarySnap = await getDoc(
                doc(db, 'managerial_fixed_expense_summaries', targetCompId)
              );
              if (summarySnap.exists()) {
                const sData = summarySnap.data() as Record<string, any>;
                const remoteSegments = Array.isArray(sData?.segments)
                  ? (sData.segments as FixedExpenseAccrualSummarySegment[])
                  : [];
                this.isRemoteApplying = true;
                Database.reconcileFixedExpenseSummaryFromRemote(remoteSegments);
                this.isRemoteApplying = false;
              }
            } catch (sumErr) {
              console.warn('Aviso ao consultar resumo agregado de despesas fixas:', sumErr);
            }
          } else {
            Database.clearFixedExpenseSummaryCache();
          }
          return true;
        }
      }
      return false;
    } catch (err) {
      const classified = classifyFirestoreError(err);
      if (classified.code === 'QUOTA_EXCEEDED') {
        this.activateQuotaCircuitBreaker(classified.message);
      } else {
        console.warn('Aviso ao consultar dados no Firestore:', classified.message);
      }
      return false;
    } finally {
      this.isRemoteApplying = false;
    }
  }

  /**
   * Valida o tamanho final estimado do documento /erp_sync/{companyId} antes de gravar
   * alterações atômicas do Inventário Scan, respeitando rigorosamente o limite oficial do
   * Cloud Firestore (1 MiB) e os tetos operacionais do projeto.
   */
  public static validateErpSyncDocumentSizeForInventoryUpdate(params: {
    existingDoc: Record<string, any>;
    nextStatePatch: Partial<DatabaseState>;
    updatedAt: string;
    updatedBy: string;
    version: number;
  }): {
    ok: boolean;
    estimatedBytes: number;
    hardCeilingBytes: number;
    safeCeilingBytes: number;
    sanitizedPatch: Record<string, any>;
  } {
    const baseState =
      params.existingDoc && typeof params.existingDoc.state === 'object' && params.existingDoc.state
        ? { ...(params.existingDoc.state as Record<string, any>) }
        : {};

    const buildCandidate = (maxAuditLogs: number, maxStockMovements: number) => {
      const patchObj: Record<string, any> = {};
      if (params.nextStatePatch.stockBalances !== undefined) {
        patchObj.stockBalances = sanitizeForFirestore(params.nextStatePatch.stockBalances);
      }
      if (params.nextStatePatch.stockMovements !== undefined) {
        patchObj.stockMovements = sanitizeForFirestore(
          params.nextStatePatch.stockMovements.slice(0, maxStockMovements)
        );
      }
      if (params.nextStatePatch.inventoryCounts !== undefined) {
        patchObj.inventoryCounts = sanitizeForFirestore(params.nextStatePatch.inventoryCounts);
      }
      if (params.nextStatePatch.auditLogs !== undefined) {
        patchObj.auditLogs = sanitizeForFirestore(
          canonicalizeAuditLogs(params.nextStatePatch.auditLogs, maxAuditLogs)
        );
      }

      const candidateDoc = {
        ...params.existingDoc,
        updatedAt: params.updatedAt,
        updatedBy: params.updatedBy,
        version: params.version,
        clientInstanceId: CLIENT_INSTANCE_ID,
        state: {
          ...baseState,
          ...patchObj,
        },
      };

      return {
        patchObj,
        estimatedBytes: estimateUtf8ByteSize(candidateDoc),
      };
    };

    // Tentativa 1: limites padrão operacionais (auditLogs <= 30, stockMovements <= 150)
    let attempt = buildCandidate(30, 150);

    // Tentativa 2: compactação segura caso ultrapasse a margem operacional de segurança
    if (attempt.estimatedBytes > DOC_SIZE_SAFE_CEILING_BYTES) {
      attempt = buildCandidate(15, 100);
    }

    // Tentativa 3: compactação emergencial mantendo todas as movimentações recém-criadas do inventário
    if (attempt.estimatedBytes > DOC_SIZE_SAFE_CEILING_BYTES) {
      attempt = buildCandidate(10, 60);
    }

    const ok =
      attempt.estimatedBytes <= DOC_SIZE_HARD_CEILING_BYTES &&
      attempt.estimatedBytes < MAX_FIRESTORE_DOC_BYTES;

    return {
      ok,
      estimatedBytes: attempt.estimatedBytes,
      hardCeilingBytes: DOC_SIZE_HARD_CEILING_BYTES,
      safeCeilingBytes: DOC_SIZE_SAFE_CEILING_BYTES,
      sanitizedPatch: attempt.patchObj,
    };
  }

  /**
   * Resolve e valida no estado autoritativo do servidor o usuário autenticado para o Inventário Scan.
   */
  private static resolveAuthorizedServerActorForInventoryScan(
    serverState: DatabaseState,
    sessionCompanyId: string
  ): { ok: true; actor: User } | { ok: false; code: InventoryScanApplyErrorCode; message: string } {
    const fbUser = auth.currentUser;
    if (!fbUser) {
      return {
        ok: false,
        code: 'OFFLINE_OR_UNAUTHENTICATED',
        message: 'Usuário não autenticado no Firebase Authentication.',
      };
    }

    const users = Array.isArray(serverState.users) ? serverState.users : [];
    const authEmail = (fbUser.email || '').trim().toLowerCase();
    const isMasterEmail = authEmail === MASTER_ADMIN_EMAIL.toLowerCase();

    let serverActor =
      users.find((u) => u.firebaseUid && u.firebaseUid === fbUser.uid) ||
      (authEmail
        ? users.find((u) => (u.email || '').trim().toLowerCase() === authEmail)
        : undefined);

    if (!serverActor && isMasterEmail) {
      serverActor =
        users.find((u) => u.login === 'admin' || u.role === 'admin') ||
        Database.getCurrentUser();
    }

    if (!serverActor) {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message:
          'Perfil do usuário autenticado não foi localizado no cadastro oficial do servidor.',
      };
    }

    if (serverActor.status === 'inativo') {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message: 'Seu perfil de usuário encontra-se inativo no servidor.',
      };
    }

    if (!canUserAccessInventoryScan(serverActor)) {
      return {
        ok: false,
        code: 'PERMISSION_DENIED',
        message:
          'Permissão negada: seu perfil não possui acesso autorizado ao Gestão Fácil Scan / Inventário Scan.',
      };
    }

    // Isolamento de empresa para operadores não-administradores/não-gerentes
    const isElevated = Database.isAdmin(serverActor) || Database.isGerente(serverActor);
    if (!isElevated && serverActor.companyId && serverActor.companyId !== sessionCompanyId) {
      return {
        ok: false,
        code: 'INVALID_COMPANY_OR_LOCATION',
        message:
          'Seu usuário não está autorizado a efetivar inventários em uma empresa/filial diferente da sua unidade.',
      };
    }

    return { ok: true, actor: serverActor };
  }

  /**
   * Sincronização transacional dedicada de rascunho/pausa/cancelamento de sessão do Inventário Scan.
   * Atualiza EXCLUSIVAMENTE `state.inventoryCounts` sem jamais tocar em `stockBalances` ou `stockMovements`,
   * e sem ampliar chaves graváveis genéricas no mecanismo de sincronização.
   */
  public static async commitInventoryScanSessionDraft(params: {
    session: InventoryCount;
  }): Promise<InventoryScanDraftSyncResult> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        ok: true,
        synced: false,
        message: 'Sessão salva localmente (sem conexão com a nuvem no momento).',
        session: params.session,
      };
    }

    const fbUser = auth.currentUser;
    if (!fbUser) {
      return {
        ok: true,
        synced: false,
        message: 'Sessão salva localmente (autenticação na nuvem pendente).',
        session: params.session,
      };
    }

    const targetCompId = getSyncRootCompanyId();
    const docRef = doc(db, 'erp_sync', targetCompId);

    try {
      let committedVersion = 0;
      let committedUpdatedAt = new Date().toISOString();
      let committedInventoryCounts: InventoryCount[] = [];
      let committedBytes = 0;

      await runTransaction(db, async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists()) {
          throw new Error('INV_SCAN_ABORT:INVALID_SESSION:Documento central do ERP não encontrado no servidor.');
        }

        const data = snap.data() as Record<string, any>;
        const serverState = (data.state || {}) as DatabaseState;
        const actorCheck = this.resolveAuthorizedServerActorForInventoryScan(
          serverState,
          params.session.companyId
        );
        if (!actorCheck.ok) {
          throw new Error(`INV_SCAN_ABORT:${actorCheck.code}:${actorCheck.message}`);
        }

        const existingList = Array.isArray(serverState.inventoryCounts)
          ? [...serverState.inventoryCounts]
          : [];
        const existingIdx = existingList.findIndex((inv) => inv.id === params.session.id);

        // Proteção contra sobrescrita de inventário já aplicado no servidor
        if (existingIdx >= 0) {
          const serverRec = existingList[existingIdx];
          if (
            getEffectiveScanStatus(serverRec) === 'aplicado' ||
            serverRec.status === 'concluido' ||
            Boolean(serverRec.appliedAt)
          ) {
            throw new Error(
              'INV_SCAN_ABORT:ALREADY_APPLIED:Este inventário já foi aplicado no servidor e não pode mais ser editado.'
            );
          }
          existingList[existingIdx] = params.session;
        } else {
          existingList.unshift(params.session);
        }

        const nextVersion = (typeof data.version === 'number' ? data.version : 0) + 1;
        const nowIso = new Date().toISOString();
        const sizeCheck = this.validateErpSyncDocumentSizeForInventoryUpdate({
          existingDoc: data,
          nextStatePatch: { inventoryCounts: existingList },
          updatedAt: nowIso,
          updatedBy: fbUser.uid,
          version: nextVersion,
        });

        if (!sizeCheck.ok) {
          throw new Error(
            `INV_SCAN_ABORT:DOCUMENT_SIZE_LIMIT_EXCEEDED:O tamanho estimado do documento (${Math.round(
              sizeCheck.estimatedBytes / 1024
            )} KB) excede o limite operacional do Firestore.`
          );
        }

        tx.update(docRef, {
          updatedAt: nowIso,
          updatedBy: fbUser.uid,
          version: nextVersion,
          clientInstanceId: CLIENT_INSTANCE_ID,
          'state.inventoryCounts': sizeCheck.sanitizedPatch.inventoryCounts,
        });

        committedVersion = nextVersion;
        committedUpdatedAt = nowIso;
        committedInventoryCounts = existingList;
        committedBytes = sizeCheck.estimatedBytes;
      });

      this.ownWrittenVersions.add(committedVersion);
      this.lastKnownRemoteVersion = committedVersion;
      if (this.lastRemoteStateSnapshot) {
        this.lastRemoteStateSnapshot.inventoryCounts = cloneValue(
          sanitizeForFirestore(committedInventoryCounts)
        );
      }
      this.updateDocumentSizeMetrics(committedBytes);
      this.status.lastSyncAt = committedUpdatedAt;
      this.notify();

      return {
        ok: true,
        synced: true,
        message: 'Sessão de inventário sincronizada com a nuvem.',
        session: params.session,
        estimatedDocBytes: committedBytes,
      };
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.startsWith('INV_SCAN_ABORT:')) {
        const parts = msg.split(':');
        return {
          ok: false,
          synced: false,
          message: parts.slice(2).join(':') || 'Não foi possível salvar a sessão no servidor.',
        };
      }
      console.warn('Aviso ao sincronizar rascunho do Inventário Scan:', err);
      return {
        ok: true,
        synced: false,
        message: 'Contagem mantida localmente. A nuvem será sincronizada quando disponível.',
        session: params.session,
      };
    }
  }

  /**
   * Efetivação DEDICADA E ATÔMICA do Inventário Scan via transação no servidor (`runTransaction`).
   *
   * GARANTIAS:
   * - Executa 100% das validações no snapshot autoritativo do Firestore ANTES de alterar
   *   qualquer dado local (`stockBalances`, `stockMovements`, `inventoryCounts`).
   * - Valida usuário autenticado e ativo, permissão exata do Gestão Fácil Scan, empresa e depósito,
   *   integridade de produtos/quantidades, trava de idempotência (nunca reaplica), movimentações
   *   concorrentes no servidor e teto de tamanho do documento `/erp_sync/{companyId}`.
   * - Em caso de erro, conflito, limite de espaço, falta de conexão ou falha na escrita,
   *   NENHUM item é aplicado (nem remotamente nem localmente).
   */
  public static async commitInventoryScanApplication(params: {
    session: InventoryCount;
    nowIso?: string;
  }): Promise<InventoryScanCloudCommitResult> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        ok: false,
        code: 'OFFLINE_OR_UNAUTHENTICATED',
        message:
          'Sem conexão com a internet. Para garantir aplicação atômica e evitar conflitos de estoque, conecte-se à internet antes de finalizar o Inventário Scan. Sua contagem continua salva.',
      };
    }

    const fbUser = auth.currentUser;
    if (!fbUser) {
      return {
        ok: false,
        code: 'OFFLINE_OR_UNAUTHENTICATED',
        message:
          'Sessão de autenticação na nuvem expirada ou ausente. Faça login novamente para aplicar o Inventário Scan com segurança.',
      };
    }

    const targetCompId = getSyncRootCompanyId();
    const docRef = doc(db, 'erp_sync', targetCompId);

    class InventoryScanTxAbortError extends Error {
      public readonly code: InventoryScanApplyErrorCode;
      public readonly conflicts?: InventoryScanConcurrentConflict[];
      public readonly serverBalances?: ProductStockBalance[];
      public readonly serverMovements?: StockMovement[];

      constructor(payload: {
        code: InventoryScanApplyErrorCode;
        message: string;
        conflicts?: InventoryScanConcurrentConflict[];
        serverBalances?: ProductStockBalance[];
        serverMovements?: StockMovement[];
      }) {
        super(payload.message);
        this.code = payload.code;
        this.conflicts = payload.conflicts;
        this.serverBalances = payload.serverBalances;
        this.serverMovements = payload.serverMovements;
      }
    }

    try {
      let committedVersion = 0;
      let committedUpdatedAt = '';
      let committedBytes = 0;
      let committedAppliedSession: InventoryCount | null = null;
      let committedBalances: ProductStockBalance[] = [];
      let committedMovements: StockMovement[] = [];
      let committedInventoryCounts: InventoryCount[] = [];
      let committedAuditLogs: DatabaseState['auditLogs'] = [];

      await runTransaction(db, async (tx) => {
        const snap = await tx.get(docRef);
        if (!snap.exists()) {
          throw new InventoryScanTxAbortError({
            code: 'INVALID_SESSION',
            message: 'Documento oficial do ERP não encontrado no servidor.',
          });
        }

        const data = snap.data() as Record<string, any>;
        const serverState = (data.state || {}) as DatabaseState;

        // 1. Validação de usuário autenticado, ativo e com permissão exata do Gestão Fácil Scan
        const actorCheck = this.resolveAuthorizedServerActorForInventoryScan(
          serverState,
          params.session.companyId
        );
        if (!actorCheck.ok) {
          throw new InventoryScanTxAbortError({
            code: actorCheck.code,
            message: actorCheck.message,
          });
        }

        // 2. Preparação e validação integral no snapshot autoritativo do servidor
        const nowIso = params.nowIso || new Date().toISOString();
        const prepared = prepareInventoryApplicationOnState(
          serverState,
          params.session,
          actorCheck.actor,
          { nowIso }
        );

        if (!prepared.ok) {
          throw new InventoryScanTxAbortError({
            code: prepared.code,
            message: prepared.message,
            conflicts: prepared.conflicts,
            serverBalances: cloneValue(serverState.stockBalances || []),
            serverMovements: cloneValue(serverState.stockMovements || []),
          });
        }

        // 3. Monta logs de auditoria e valida limite de tamanho do documento /erp_sync/{companyId}
        const nextAuditLogs = canonicalizeAuditLogs(
          [prepared.auditLog, ...(serverState.auditLogs || [])],
          30
        );
        const nextVersion = (typeof data.version === 'number' ? data.version : 0) + 1;

        const sizeCheck = this.validateErpSyncDocumentSizeForInventoryUpdate({
          existingDoc: data,
          nextStatePatch: {
            stockBalances: prepared.updatedBalances,
            stockMovements: prepared.updatedMovements,
            inventoryCounts: prepared.updatedInventoryCounts,
            auditLogs: nextAuditLogs,
          },
          updatedAt: nowIso,
          updatedBy: fbUser.uid,
          version: nextVersion,
        });

        if (!sizeCheck.ok) {
          throw new InventoryScanTxAbortError({
            code: 'DOCUMENT_SIZE_LIMIT_EXCEEDED',
            message: `Aplicação bloqueada para proteger a integridade do banco: o documento final (${Math.round(
              sizeCheck.estimatedBytes / 1024
            )} KB) ultrapassaria o limite operacional seguro do Firestore (${Math.round(
              sizeCheck.hardCeilingBytes / 1024
            )} KB). Nenhum item foi aplicado.`,
          });
        }

        // 4. Escrita atômica única de TODOS os campos impactados pelo inventário
        tx.update(docRef, {
          updatedAt: nowIso,
          updatedBy: fbUser.uid,
          version: nextVersion,
          clientInstanceId: CLIENT_INSTANCE_ID,
          'state.stockBalances': sizeCheck.sanitizedPatch.stockBalances,
          'state.stockMovements': sizeCheck.sanitizedPatch.stockMovements,
          'state.inventoryCounts': sizeCheck.sanitizedPatch.inventoryCounts,
          'state.auditLogs': sizeCheck.sanitizedPatch.auditLogs,
        });

        committedVersion = nextVersion;
        committedUpdatedAt = nowIso;
        committedBytes = sizeCheck.estimatedBytes;
        committedAppliedSession = prepared.appliedSession;
        committedBalances = prepared.updatedBalances;
        committedMovements = sizeCheck.sanitizedPatch.stockMovements || prepared.updatedMovements;
        committedInventoryCounts = prepared.updatedInventoryCounts;
        committedAuditLogs = sizeCheck.sanitizedPatch.auditLogs || nextAuditLogs;
      });

      // 5. SOMENTE APÓS confirmação efetiva da transação no servidor, aplica no estado local
      this.ownWrittenVersions.add(committedVersion);
      this.lastKnownRemoteVersion = committedVersion;

      this.isRemoteApplying = true;
      try {
        const localState = Database.getState();
        localState.stockBalances = cloneValue(committedBalances);
        localState.stockMovements = cloneValue(committedMovements);
        localState.inventoryCounts = cloneValue(committedInventoryCounts);
        localState.auditLogs = cloneValue(committedAuditLogs);

        if (this.lastRemoteStateSnapshot) {
          this.lastRemoteStateSnapshot.stockBalances = cloneValue(
            sanitizeForFirestore(committedBalances)
          );
          this.lastRemoteStateSnapshot.stockMovements = cloneValue(
            sanitizeForFirestore(committedMovements)
          );
          this.lastRemoteStateSnapshot.inventoryCounts = cloneValue(
            sanitizeForFirestore(committedInventoryCounts)
          );
          this.lastRemoteStateSnapshot.auditLogs = cloneValue(
            sanitizeForFirestore(committedAuditLogs)
          );
        }

        Database.persist();
      } finally {
        this.isRemoteApplying = false;
      }

      this.updateDocumentSizeMetrics(committedBytes);
      this.status.lastSyncAt = committedUpdatedAt;
      this.status.lastError = null;
      this.status.lastErrorCode = null;
      this.notify();

      const finalAppliedSession = committedAppliedSession as InventoryCount | null;
      return {
        ok: true,
        message: `Inventário ${
          finalAppliedSession?.code || params.session.id
        } aplicado atomicamente com sucesso!`,
        appliedSession: finalAppliedSession || undefined,
        estimatedDocBytes: committedBytes,
      };
    } catch (err: any) {
      if (err instanceof InventoryScanTxAbortError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          conflicts: err.conflicts,
          serverBalances: err.serverBalances,
          serverMovements: err.serverMovements,
        };
      }

      const classified = classifyFirestoreError(err);
      if (classified.code === 'QUOTA_EXCEEDED') {
        this.activateQuotaCircuitBreaker(classified.message);
      }

      const mappedCode: InventoryScanApplyErrorCode =
        classified.code === 'PERMISSION_DENIED'
          ? 'PERMISSION_DENIED'
          : classified.code === 'AUTH_REQUIRED' || classified.code === 'OFFLINE'
          ? 'OFFLINE_OR_UNAUTHENTICATED'
          : classified.code === 'DOCUMENT_TOO_LARGE'
          ? 'DOCUMENT_SIZE_LIMIT_EXCEEDED'
          : 'TRANSACTION_FAILED';

      return {
        ok: false,
        code: mappedCode,
        message: `${classified.message} Nenhum item do inventário foi aplicado.`,
      };
    }
  }
}
