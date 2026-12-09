import JSZip from 'jszip';
import {
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
} from 'firebase/firestore';
import firebaseConfigJson from '../../firebase-applet-config.json';
import {
  auth,
  db,
  FIREBASE_PROJECT_ID,
  MASTER_ADMIN_EMAIL,
  getCachedFirestoreUserProfile,
} from './firebase';
import { Database, DatabaseState } from './db';
import {
  FirebaseSyncService,
  getWritableKeysForRole,
  SyncErrorCode,
  SyncOperationItem,
} from './firebaseSync';
import { User, UserRole } from '../types';
import { MonitoringClient } from './monitoringClient';

export type BackupStepId =
  | 'preparing'
  | 'exporting'
  | 'compressing'
  | 'downloading'
  | 'completed';

export type BackupSourceMode = 'local' | 'remote_firestore';
export type BackupScopeMode = 'completo' | 'parcial_por_perfil';

export interface BackupProgressState {
  step: BackupStepId;
  stepLabel: string;
  percent: number;
  detail?: string;
}

export interface BackupCollectionSummary {
  colecao: string;
  arquivo: string;
  quantidadeRegistros: number;
  incluidaPorPermissao: boolean;
  motivoRestricao?: string;
}

export interface BackupSyncIntegrityInfo {
  statusSincronizacao: string;
  dispositivoOnline: boolean;
  ultimaSincronizacaoNuvem: string | null;
  ultimaVersaoRemotaConhecida: number | null;
  possuiPendenciasLocais: boolean;
  operacoesPendentesFila: number;
  operacoesComFalhaFila: number;
  alteracoesLocaisNaoSincronizadas: boolean;
  modulosPendentesSincronizacao: string[];
  filaSincronizacaoPreservada: boolean;
  confirmadoNaNuvem: boolean;
  ultimoErroCodigo: SyncErrorCode | null;
  ultimoErroMensagem: string | null;
  resumoOperacoesPendentes: Array<{
    id: string;
    operationKey: string;
    entityType: string;
    label: string;
    status: string;
    updatedAt: string;
  }>;
}

export interface BackupInfoMetadata {
  dataHoraBackup: string;
  dataHoraBackupIso: string;
  sistema: string;
  versaoSistema: string;
  origemBackup: BackupSourceMode;
  escopoBackup: BackupScopeMode;
  consultasFirestoreRealizadas: {
    leituras: number;
    gravacoes: number;
    detalhe: string;
  };
  empresa: {
    id: string;
    nome: string;
    nomeFantasia: string;
    cnpjCpf: string;
    tipo: string;
  };
  projetoFirebase: {
    projectId: string;
    firestoreDatabaseId: string;
  };
  operadorResponsavel: {
    id: string;
    nome: string;
    login: string;
    role: string;
  };
  sincronizacao: BackupSyncIntegrityInfo;
  perfisFirestoreOrigem: 'cache_local_e_estado_erp' | 'servidor_firestore';
  colecoesFirestoreConsultadas: string[];
  documentosFirestoreLidos: Array<{
    colecao: string;
    documentoId: string;
    updatedAt?: string;
    version?: number;
  }>;
  colecoesExportadas: BackupCollectionSummary[];
  colecoesRestritasPorPerfil: string[];
  quantidadesPorColecao: Record<string, number>;
  totalGeralRegistros: number;
  observacoesIntegridade: string[];
}

export interface GeneratedBackupResult {
  fileName: string;
  zipBlob: Blob;
  info: BackupInfoMetadata;
}

export interface BackupGenerationOptions {
  /** Timeout máximo em ms para compactação do ZIP (padrão: 25000ms) */
  compressionTimeoutMs?: number;
  /** Permite pular o download via DOM em ambientes de teste automatizado */
  skipDownload?: boolean;
  /** Permite injetar estado local explícito em testes automatizados */
  stateOverride?: DatabaseState;
  /** Permite injetar usuário explícito em testes automatizados */
  userOverride?: User;
}

const SYSTEM_NAME = 'Gestão Fácil ERP';
const SYSTEM_VERSION = '1.0.0';
const BACKUP_ROOT_FOLDER = 'Backup_GestaoFacil';
const DEFAULT_ZIP_COMPRESSION_TIMEOUT_MS = 25000;
const DEFAULT_REMOTE_READ_TIMEOUT_MS = 25000;

const SENSITIVE_KEY_NAMES = new Set([
  'password',
  'senha',
  'pass',
  'passwordhash',
  'salt',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'secret',
  'apikey',
  'privatekey',
  'credential',
  'credentials',
  'ststokenmanager',
  'authtoken',
  'sessiontoken',
]);

const PRODUCT_COST_SENSITIVE_FIELDS = new Set([
  'costPrice',
  'profitMarginPercent',
  'indirectCostPerUnit',
  'directLaborCostPerUnit',
  'taxPercent',
  'operatingExpensesPercent',
  'otherCostsPercent',
]);

export const COLLECTION_EXPORT_MAP: Array<{
  stateKey: keyof DatabaseState;
  fileName: string;
  collectionLabel: string;
}> = [
  { stateKey: 'companies', fileName: 'empresas.json', collectionLabel: 'empresas' },
  { stateKey: 'users', fileName: 'usuarios.json', collectionLabel: 'usuarios' },
  { stateKey: 'deletedUserIds', fileName: 'usuarios_excluidos.json', collectionLabel: 'usuarios_excluidos' },
  { stateKey: 'stockLocations', fileName: 'locais_estoque.json', collectionLabel: 'locais_estoque' },
  { stateKey: 'products', fileName: 'produtos.json', collectionLabel: 'produtos' },
  { stateKey: 'components', fileName: 'componentes_producao.json', collectionLabel: 'componentes_producao' },
  { stateKey: 'stockBalances', fileName: 'estoque.json', collectionLabel: 'estoque' },
  { stateKey: 'stockMovements', fileName: 'movimentacoes_estoque.json', collectionLabel: 'movimentacoes_estoque' },
  { stateKey: 'customers', fileName: 'clientes.json', collectionLabel: 'clientes' },
  { stateKey: 'suppliers', fileName: 'fornecedores.json', collectionLabel: 'fornecedores' },
  { stateKey: 'orders', fileName: 'pedidos_e_vendas.json', collectionLabel: 'pedidos_e_vendas' },
  { stateKey: 'cashRegisters', fileName: 'caixas_pdv.json', collectionLabel: 'caixas_pdv' },
  { stateKey: 'accountsReceivable', fileName: 'contas_a_receber.json', collectionLabel: 'contas_a_receber' },
  { stateKey: 'accountsPayable', fileName: 'contas_a_pagar.json', collectionLabel: 'contas_a_pagar' },
  { stateKey: 'purchaseOrders', fileName: 'pedidos_compra.json', collectionLabel: 'pedidos_compra' },
  { stateKey: 'purchaseReceipts', fileName: 'recebimentos_compra.json', collectionLabel: 'recebimentos_compra' },
  { stateKey: 'productionOrders', fileName: 'ordens_producao.json', collectionLabel: 'ordens_producao' },
  { stateKey: 'transferOrders', fileName: 'transferencias_estoque.json', collectionLabel: 'transferencias_estoque' },
  { stateKey: 'inventoryCounts', fileName: 'inventarios.json', collectionLabel: 'inventarios' },
  { stateKey: 'auditLogs', fileName: 'logs_auditoria.json', collectionLabel: 'logs_auditoria' },
  { stateKey: 'paymentMethods', fileName: 'formas_pagamento.json', collectionLabel: 'formas_pagamento' },
  { stateKey: 'financialAccounts', fileName: 'contas_financeiras.json', collectionLabel: 'contas_financeiras' },
  { stateKey: 'paymentTermsList', fileName: 'prazos_pagamento.json', collectionLabel: 'prazos_pagamento' },
  { stateKey: 'deliveryRoutes', fileName: 'rotas_entrega.json', collectionLabel: 'rotas_entrega' },
  { stateKey: 'deliveryDrivers', fileName: 'motoristas.json', collectionLabel: 'motoristas' },
  { stateKey: 'deliveryVehicles', fileName: 'veiculos.json', collectionLabel: 'veiculos' },
  { stateKey: 'deliveryManifests', fileName: 'romaneios_entrega.json', collectionLabel: 'romaneios_entrega' },
  { stateKey: 'marketAreas', fileName: 'pracas_mercado.json', collectionLabel: 'pracas_mercado' },
  { stateKey: 'states', fileName: 'estados.json', collectionLabel: 'estados' },
  { stateKey: 'cities', fileName: 'cidades.json', collectionLabel: 'cidades' },
  { stateKey: 'neighborhoods', fileName: 'bairros.json', collectionLabel: 'bairros' },
  { stateKey: 'companyStockTransfers', fileName: 'transferencias_empresas.json', collectionLabel: 'transferencias_empresas' },
  { stateKey: 'chartOfAccounts', fileName: 'plano_de_contas.json', collectionLabel: 'plano_de_contas' },
  { stateKey: 'nfeImportHistory', fileName: 'historico_nfe.json', collectionLabel: 'historico_nfe' },
  { stateKey: 'supplierProductMappings', fileName: 'mapeamentos_fornecedor_produto.json', collectionLabel: 'mapeamentos_fornecedor_produto' },
  { stateKey: 'salesReturns', fileName: 'devolucoes_vendas.json', collectionLabel: 'devolucoes_vendas' },
  { stateKey: 'customerVouchers', fileName: 'vales_clientes.json', collectionLabel: 'vales_clientes' },
];

const CONFIG_STATE_KEYS = new Set<string>([
  'currentCompanyId',
  'currentUserId',
  'auditLogsClearedAt',
  'printerConfig',
  'hideOverdueAlert',
  'stockControlConfig',
  'sidebarMenuConfig',
  'userDashboardPreferences',
]);

const ADMIN_ONLY_CONFIG_KEYS = new Set<string>([
  'auditLogsClearedAt',
  'sidebarMenuConfig',
]);

const KNOWN_STATE_KEYS = new Set<string>([
  ...COLLECTION_EXPORT_MAP.map((c) => String(c.stateKey)),
  ...Array.from(CONFIG_STATE_KEYS),
  'fixedExpenses',
  'fixedExpenseAccrualSummary',
]);

const FINANCEIRO_BASE_COLLECTIONS = new Set<keyof DatabaseState>([
  'companies',
  'users',
  'stockLocations',
  'products',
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
  'paymentMethods',
  'financialAccounts',
  'paymentTermsList',
  'chartOfAccounts',
  'nfeImportHistory',
  'supplierProductMappings',
  'salesReturns',
  'customerVouchers',
]);

const VENDEDOR_EXTERNO_BASE_COLLECTIONS = new Set<keyof DatabaseState>([
  'companies',
  'users',
  'products',
  'stockBalances',
  'customers',
  'orders',
  'salesReturns',
]);

export interface BackupPermissionScope {
  scopeMode: BackupScopeMode;
  role: UserRole;
  isFullAdmin: boolean;
  allowedCollectionKeys: Set<keyof DatabaseState>;
  allowedConfigKeys: Set<string>;
  onlyOwnUserRecord: boolean;
  onlyOwnCompanyRecord: boolean;
  onlyOwnOrders: boolean;
  filterByUserCompany: boolean;
  stripProductCosts: boolean;
  includeAllLocalUserProfiles: boolean;
  includeExtraCollections: boolean;
}

function canUserViewProductCosts(user: User): boolean {
  const role: UserRole = user?.role || 'balconista';
  if (role === 'admin' || user?.login === 'admin') return true;
  if (role === 'balconista') return false;
  const perms = user?.permissions;
  if (!perms) {
    return role === 'gerente' || role === 'financeiro';
  }
  if (perms.canViewProductCosts !== undefined) return Boolean(perms.canViewProductCosts);
  if (perms.canViewCosts !== undefined) return Boolean(perms.canViewCosts);
  return role === 'gerente' || role === 'financeiro';
}

/**
 * Determina exatamente quais coleções e campos cada perfil de usuário tem
 * autorização para incluir em seu backup local, preservando o RBAC atual
 * sem gerar cópia integral da empresa para perfis operacionais restritos.
 */
export function resolveBackupScopeForUser(
  user: User,
  isMasterAdmin: boolean
): BackupPermissionScope {
  const role: UserRole = user?.role || 'balconista';
  const isFullAdmin =
    isMasterAdmin ||
    role === 'admin' ||
    user?.login === 'admin' ||
    (user?.email || '').trim().toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase();

  if (isFullAdmin) {
    return {
      scopeMode: 'completo',
      role: 'admin',
      isFullAdmin: true,
      allowedCollectionKeys: new Set(COLLECTION_EXPORT_MAP.map((c) => c.stateKey)),
      allowedConfigKeys: new Set(CONFIG_STATE_KEYS),
      onlyOwnUserRecord: false,
      onlyOwnCompanyRecord: false,
      onlyOwnOrders: false,
      filterByUserCompany: false,
      stripProductCosts: false,
      includeAllLocalUserProfiles: true,
      includeExtraCollections: true,
    };
  }

  const nonAdminConfigKeys = new Set(
    Array.from(CONFIG_STATE_KEYS).filter((k) => !ADMIN_ONLY_CONFIG_KEYS.has(k))
  );

  if (role === 'gerente') {
    const allowed = new Set<keyof DatabaseState>(
      COLLECTION_EXPORT_MAP.map((c) => c.stateKey).filter((k) => k !== 'deletedUserIds')
    );
    return {
      scopeMode: 'parcial_por_perfil',
      role,
      isFullAdmin: false,
      allowedCollectionKeys: allowed,
      allowedConfigKeys: nonAdminConfigKeys,
      onlyOwnUserRecord: false,
      onlyOwnCompanyRecord: false,
      onlyOwnOrders: false,
      filterByUserCompany: false,
      stripProductCosts: !canUserViewProductCosts(user),
      includeAllLocalUserProfiles: false,
      includeExtraCollections: true,
    };
  }

  if (role === 'financeiro') {
    const allowed = new Set<keyof DatabaseState>(FINANCEIRO_BASE_COLLECTIONS);
    // Se o administrador liberou menus extras ao usuário financeiro, respeita também
    const dynamicKeys = getWritableKeysForRole(
      'balconista',
      user.companyId,
      'comp-matriz',
      user.permissions
    );
    for (const k of dynamicKeys) {
      if (k !== 'auditLogs' && k !== 'deletedUserIds') {
        allowed.add(k);
      }
    }
    return {
      scopeMode: 'parcial_por_perfil',
      role,
      isFullAdmin: false,
      allowedCollectionKeys: allowed,
      allowedConfigKeys: nonAdminConfigKeys,
      onlyOwnUserRecord: true,
      onlyOwnCompanyRecord: false,
      onlyOwnOrders: false,
      filterByUserCompany: false,
      stripProductCosts: !canUserViewProductCosts(user),
      includeAllLocalUserProfiles: false,
      includeExtraCollections: false,
    };
  }

  if (role === 'balconista') {
    const allowed = new Set<keyof DatabaseState>(['companies', 'users']);
    const dynamicKeys = getWritableKeysForRole(
      'balconista',
      user.companyId,
      'comp-matriz',
      user.permissions
    );
    for (const k of dynamicKeys) {
      if (k !== 'auditLogs' && k !== 'deletedUserIds') {
        allowed.add(k);
      }
    }
    return {
      scopeMode: 'parcial_por_perfil',
      role,
      isFullAdmin: false,
      allowedCollectionKeys: allowed,
      allowedConfigKeys: nonAdminConfigKeys,
      onlyOwnUserRecord: true,
      onlyOwnCompanyRecord: true,
      onlyOwnOrders: false,
      filterByUserCompany: true,
      stripProductCosts: !canUserViewProductCosts(user),
      includeAllLocalUserProfiles: false,
      includeExtraCollections: false,
    };
  }

  // vendedor_externo: escopo estritamente comercial do próprio vendedor (sem cópia integral da empresa)
  return {
    scopeMode: 'parcial_por_perfil',
    role: 'vendedor_externo',
    isFullAdmin: false,
    allowedCollectionKeys: new Set<keyof DatabaseState>(VENDEDOR_EXTERNO_BASE_COLLECTIONS),
    allowedConfigKeys: nonAdminConfigKeys,
    onlyOwnUserRecord: true,
    onlyOwnCompanyRecord: true,
    onlyOwnOrders: true,
    filterByUserCompany: true,
    stripProductCosts: !canUserViewProductCosts(user),
    includeAllLocalUserProfiles: false,
    includeExtraCollections: false,
  };
}

function yieldToUi(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, errorMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(errorMessage));
    }, timeoutMs);
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

function formatBackupFileName(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = date.getFullYear();
  const mm = pad(date.getMonth() + 1);
  const dd = pad(date.getDate());
  const hh = pad(date.getHours());
  const min = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `Backup_GestaoFacil_${yyyy}-${mm}-${dd}_${hh}-${min}-${ss}.zip`;
}

function formatLocalDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Converte valores do Firestore (incluindo Timestamps) e remove recursivamente
 * campos sensíveis de credenciais, senhas ou tokens internos.
 */
function sanitizeBackupValue(value: unknown): any {
  if (value === null || value === undefined) {
    return null;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (
    typeof value === 'object' &&
    typeof (value as { toDate?: unknown }).toDate === 'function'
  ) {
    try {
      return (value as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return String(value);
    }
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeBackupValue(item));
  }

  if (typeof value === 'object') {
    const cleanObj: Record<string, any> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (SENSITIVE_KEY_NAMES.has(key.toLowerCase())) {
        continue;
      }
      const fieldVal = record[key];
      if (fieldVal !== undefined) {
        cleanObj[key] = sanitizeBackupValue(fieldVal);
      }
    }
    return cleanObj;
  }

  return value;
}

function stripProductCostFields(product: Record<string, any>): Record<string, any> {
  if (!product || typeof product !== 'object') return product;
  const copy: Record<string, any> = {};
  for (const key of Object.keys(product)) {
    if (PRODUCT_COST_SENSITIVE_FIELDS.has(key)) continue;
    if (key === 'companyPrices' && product.companyPrices && typeof product.companyPrices === 'object') {
      const cleanPrices: Record<string, any> = {};
      for (const compId of Object.keys(product.companyPrices)) {
        const override = product.companyPrices[compId];
        if (override && typeof override === 'object') {
          const { costPrice: _c, profitMarginPercent: _m, ...restOverride } = override;
          cleanPrices[compId] = restOverride;
        }
      }
      copy.companyPrices = cleanPrices;
      continue;
    }
    copy[key] = product[key];
  }
  return copy;
}

function getRootCompanyId(state?: DatabaseState): string {
  const s = state || Database.getState();
  const matriz = s.companies?.find((c) => c.type === 'matriz') || s.companies?.[0];
  return matriz?.id || 'comp-matriz';
}

function appendUniqueItems(
  target: any[],
  seenKeys: Set<string>,
  items: any[],
  sourceDocId: string,
  stateKey: string
) {
  for (let i = 0; i < items.length; i++) {
    const rawItem = items[i];
    const cleanItem = sanitizeBackupValue(rawItem);

    let dedupKey: string | null = null;
    if (cleanItem && typeof cleanItem === 'object' && !Array.isArray(cleanItem)) {
      if (typeof cleanItem.id === 'string' && cleanItem.id.trim() !== '') {
        dedupKey = `${sourceDocId}::${cleanItem.id}`;
      } else if (stateKey === 'stockBalances') {
        dedupKey = `${sourceDocId}::${cleanItem.productId || ''}::${cleanItem.locationId || ''}::${cleanItem.companyId || ''}`;
      }
    } else if (typeof cleanItem === 'string' || typeof cleanItem === 'number') {
      dedupKey = `${sourceDocId}::val::${String(cleanItem)}`;
    }

    if (dedupKey) {
      if (seenKeys.has(dedupKey)) continue;
      seenKeys.add(dedupKey);
    }

    target.push(cleanItem);
  }
}

function filterRecordsByScope(
  stateKey: keyof DatabaseState,
  records: any[],
  scope: BackupPermissionScope,
  currentUser: User,
  activeCompanyId: string,
  ownOrderIds: Set<string>
): any[] {
  if (scope.isFullAdmin) {
    return records;
  }

  let filtered = records;

  if (stateKey === 'users' && scope.onlyOwnUserRecord) {
    filtered = filtered.filter(
      (u) =>
        u &&
        (u.id === currentUser.id ||
          (currentUser.firebaseUid && u.firebaseUid === currentUser.firebaseUid) ||
          (currentUser.email &&
            typeof u.email === 'string' &&
            u.email.trim().toLowerCase() === currentUser.email.trim().toLowerCase()))
    );
  }

  if (stateKey === 'companies' && scope.onlyOwnCompanyRecord) {
    const userCompanyId = currentUser.companyId || activeCompanyId;
    filtered = filtered.filter((c) => c && (c.id === userCompanyId || c.id === activeCompanyId));
  }

  if (stateKey === 'orders' && scope.onlyOwnOrders) {
    filtered = filtered.filter((o) => {
      if (!o) return false;
      const matchesUser = o.userId === currentUser.id;
      const matchesCompany = !o.companyId || o.companyId === activeCompanyId || o.companyId === currentUser.companyId;
      return matchesUser && matchesCompany;
    });
  } else if (stateKey === 'salesReturns' && scope.onlyOwnOrders) {
    filtered = filtered.filter(
      (r) => r && (r.userId === currentUser.id || (r.orderId && ownOrderIds.has(r.orderId)))
    );
  } else if (
    scope.filterByUserCompany &&
    stateKey !== 'users' &&
    stateKey !== 'companies' &&
    stateKey !== 'products' &&
    stateKey !== 'states' &&
    stateKey !== 'cities' &&
    stateKey !== 'neighborhoods'
  ) {
    const userCompanyId = currentUser.companyId || activeCompanyId;
    filtered = filtered.filter(
      (item) =>
        !item ||
        typeof item !== 'object' ||
        !item.companyId ||
        item.companyId === activeCompanyId ||
        item.companyId === userCompanyId
    );
  }

  if (stateKey === 'products' && scope.stripProductCosts) {
    filtered = filtered.map((p) => stripProductCostFields(p));
  }

  return filtered;
}

function buildLocalUserProfilesPayload(
  state: DatabaseState,
  currentUser: User,
  scope: BackupPermissionScope,
  fbUid?: string | null
): Array<Record<string, any>> {
  const cachedOwnProfile = fbUid ? getCachedFirestoreUserProfile(fbUid) : null;
  const profiles: Array<Record<string, any>> = [];
  const seenIds = new Set<string>();

  if (scope.includeAllLocalUserProfiles) {
    for (const u of state.users || []) {
      const docId = u.firebaseUid || u.id;
      if (seenIds.has(docId)) continue;
      seenIds.add(docId);

      const isCachedMatch =
        cachedOwnProfile &&
        ((fbUid && (u.firebaseUid === fbUid || cachedOwnProfile.uid === fbUid)) ||
          (cachedOwnProfile.erpUserId && cachedOwnProfile.erpUserId === u.id));

      profiles.push(
        sanitizeBackupValue({
          _firestoreDocId: docId,
          _origemLocal: isCachedMatch ? 'cache_firestore_e_erp_local' : 'estado_erp_local',
          uid: u.firebaseUid || (isCachedMatch ? cachedOwnProfile?.uid : null) || null,
          erpUserId: u.id,
          name: u.name,
          login: u.login,
          email: u.email || (isCachedMatch ? cachedOwnProfile?.email : null) || null,
          role: u.role,
          companyId: u.companyId,
          defaultCompanyId: u.defaultCompanyId || u.companyId,
          status: u.status,
          phone: u.phone || (isCachedMatch ? cachedOwnProfile?.phone : null) || null,
          updatedAt: u.updatedAt || (isCachedMatch ? cachedOwnProfile?.updatedAt : null) || null,
        })
      );
    }

    if (cachedOwnProfile && fbUid && !seenIds.has(fbUid)) {
      profiles.push(
        sanitizeBackupValue({
          _firestoreDocId: fbUid,
          _origemLocal: 'cache_firestore_local',
          ...cachedOwnProfile,
        })
      );
    }
    return profiles;
  }

  // Perfis não-administradores exportam exclusivamente o próprio perfil (respeitando isolamento de PII)
  const ownDocId = fbUid || currentUser.firebaseUid || currentUser.id;
  if (cachedOwnProfile) {
    profiles.push(
      sanitizeBackupValue({
        _firestoreDocId: ownDocId,
        _origemLocal: 'cache_firestore_local',
        ...cachedOwnProfile,
      })
    );
  } else {
    profiles.push(
      sanitizeBackupValue({
        _firestoreDocId: ownDocId,
        _origemLocal: 'estado_erp_local',
        uid: currentUser.firebaseUid || fbUid || null,
        erpUserId: currentUser.id,
        name: currentUser.name,
        login: currentUser.login,
        email: currentUser.email || null,
        role: currentUser.role,
        companyId: currentUser.companyId,
        defaultCompanyId: currentUser.defaultCompanyId || currentUser.companyId,
        status: currentUser.status,
        phone: currentUser.phone || null,
        updatedAt: currentUser.updatedAt || null,
      })
    );
  }

  return profiles;
}

function validateLocalStateForBackup(state: DatabaseState | null | undefined, currentUser?: User | null): void {
  if (!state || typeof state !== 'object') {
    throw new Error('Estado local do banco de dados indisponível. Não é possível gerar um backup íntegro.');
  }
  if (!Array.isArray(state.companies) || state.companies.length === 0) {
    throw new Error('Dados da empresa não estão carregados localmente. Recarregue o sistema antes de gerar o backup.');
  }
  if (!Array.isArray(state.users) || state.users.length === 0) {
    throw new Error('Dados de usuários não estão carregados localmente. Não foi possível validar a integridade do backup.');
  }
  if (!Array.isArray(state.products) || !Array.isArray(state.orders)) {
    throw new Error('Estrutura local de produtos ou pedidos está incompleta. Backup abortado para evitar arquivo corrompido.');
  }
  if (!currentUser || !currentUser.id) {
    throw new Error('Operador atual não identificado localmente. Não é possível determinar as permissões de backup.');
  }
}

/**
 * Dispara o download do arquivo ZIP na pasta padrão de downloads do navegador,
 * com validação de disponibilidade do DOM e tratamento explícito de falha.
 */
export function triggerBackupZipDownload(zipBlob: Blob, fileName: string): void {
  if (!(zipBlob instanceof Blob) || zipBlob.size <= 0) {
    throw new Error('Arquivo ZIP de backup inválido ou vazio para download.');
  }
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new Error('Ambiente do navegador indisponível para iniciar o download automático do arquivo ZIP.');
  }

  let url: string | null = null;
  try {
    url = URL.createObjectURL(zipBlob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.rel = 'noopener noreferrer';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    const activeUrl = url;
    setTimeout(() => {
      try {
        URL.revokeObjectURL(activeUrl);
      } catch {
        // ignore revoke errors
      }
    }, 15000);
  } catch (err) {
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    const detail = err instanceof Error ? err.message : String(err || 'Erro desconhecido');
    throw new Error(`Falha ao iniciar o download do arquivo de backup (${detail}).`);
  }
}

interface RawErpDoc {
  id: string;
  data: Record<string, any>;
}

async function assembleAndCompressBackupZip(params: {
  sourceMode: BackupSourceMode;
  erpSyncDocs: RawErpDoc[];
  firestoreUsersDocs: Array<Record<string, any>>;
  firestoreDocsReadMeta: BackupInfoMetadata['documentosFirestoreLidos'];
  firestoreCollectionsQueried: string[];
  firestoreReadsCount: number;
  firestoreReadsDetail: string;
  currentUser: User;
  currentCompany: {
    id: string;
    name: string;
    tradeName?: string;
    cnpjCpf?: string;
    type?: string;
  };
  scope: BackupPermissionScope;
  syncInfo: BackupSyncIntegrityInfo;
  pendingQueueRaw: SyncOperationItem[];
  integrityNotes: string[];
  compressionTimeoutMs: number;
  skipDownload: boolean;
  emitProgress: (step: BackupStepId, stepLabel: string, percent: number, detail?: string) => void;
  managerialFixedExpensesOverride?: any[];
}): Promise<GeneratedBackupResult> {
  const {
    sourceMode,
    erpSyncDocs,
    firestoreUsersDocs,
    firestoreDocsReadMeta,
    firestoreCollectionsQueried,
    firestoreReadsCount,
    firestoreReadsDetail,
    currentUser,
    currentCompany,
    scope,
    syncInfo,
    pendingQueueRaw,
    integrityNotes,
    compressionTimeoutMs,
    skipDownload,
    emitProgress,
    managerialFixedExpensesOverride,
  } = params;

  const zip = new JSZip();
  const rootFolder = zip.folder(BACKUP_ROOT_FOLDER);
  if (!rootFolder) {
    throw new Error('Falha ao inicializar a estrutura interna do arquivo ZIP.');
  }

  // Pré-calcula IDs de pedidos próprios caso o perfil exija filtro de devoluções por vendedor
  const ownOrderIds = new Set<string>();
  if (scope.onlyOwnOrders) {
    for (const erpDoc of erpSyncDocs) {
      const ordersArr = erpDoc.data?.state?.orders;
      if (Array.isArray(ordersArr)) {
        for (const o of ordersArr) {
          if (o && o.userId === currentUser.id && typeof o.id === 'string') {
            ownOrderIds.add(o.id);
          }
        }
      }
    }
  }

  const exportedCollections: BackupCollectionSummary[] = [];
  const restrictedCollections: string[] = [];
  const countsMap: Record<string, number> = {};
  let totalGeralRegistros = 0;

  // 1. Exportar todos os 37 arquivos JSON definidos em COLLECTION_EXPORT_MAP (preservando estrutura integral)
  const totalExportSteps = COLLECTION_EXPORT_MAP.length + 2;
  for (let idx = 0; idx < COLLECTION_EXPORT_MAP.length; idx++) {
    const mapping = COLLECTION_EXPORT_MAP[idx];
    const isAllowed = scope.allowedCollectionKeys.has(mapping.stateKey);
    const collectedRecords: any[] = [];
    const seenKeys = new Set<string>();

    if (isAllowed) {
      for (const erpDoc of erpSyncDocs) {
        const stateObj = erpDoc.data?.state;
        if (!stateObj || typeof stateObj !== 'object') continue;
        const arr = stateObj[mapping.stateKey];
        if (Array.isArray(arr) && arr.length > 0) {
          const scopedArr = filterRecordsByScope(
            mapping.stateKey,
            arr,
            scope,
            currentUser,
            currentCompany.id,
            ownOrderIds
          );
          if (scopedArr.length > 0) {
            appendUniqueItems(collectedRecords, seenKeys, scopedArr, erpDoc.id, String(mapping.stateKey));
          }
        }
      }
    } else {
      restrictedCollections.push(mapping.collectionLabel);
    }

    rootFolder.file(mapping.fileName, JSON.stringify(collectedRecords, null, 2));

    const count = collectedRecords.length;
    exportedCollections.push({
      colecao: mapping.collectionLabel,
      arquivo: mapping.fileName,
      quantidadeRegistros: count,
      incluidaPorPermissao: isAllowed,
      ...(!isAllowed
        ? { motivoRestricao: `Coleção fora do escopo de permissões do perfil '${scope.role}'.` }
        : {}),
    });
    countsMap[mapping.collectionLabel] = count;
    totalGeralRegistros += count;

    if (idx % 6 === 0) {
      const progressPct = 35 + Math.round(((idx + 1) / totalExportSteps) * 25);
      emitProgress('exporting', 'Exportando dados', progressPct, `Exportando ${mapping.collectionLabel}...`);
      await yieldToUi();
    }
  }

  // 2. Exportar perfis da coleção /users/{uid} (respeitando permissões e origem local/remota)
  rootFolder.file('perfis_usuarios_firestore.json', JSON.stringify(firestoreUsersDocs, null, 2));
  exportedCollections.push({
    colecao: 'perfis_usuarios_firestore',
    arquivo: 'perfis_usuarios_firestore.json',
    quantidadeRegistros: firestoreUsersDocs.length,
    incluidaPorPermissao: true,
  });
  countsMap['perfis_usuarios_firestore'] = firestoreUsersDocs.length;
  totalGeralRegistros += firestoreUsersDocs.length;

  // 3. Exportar configurações e metadados (incluindo fila pendente preservada no modo local)
  const configurationsPayload = erpSyncDocs.map((erpDoc) => {
    const stateObj = (erpDoc.data?.state || {}) as Record<string, any>;
    const configFields: Record<string, any> = {};
    for (const key of CONFIG_STATE_KEYS) {
      if (key in stateObj && scope.allowedConfigKeys.has(key)) {
        if (key === 'userDashboardPreferences' && !scope.isFullAdmin) {
          const allPrefs = stateObj[key];
          if (allPrefs && typeof allPrefs === 'object' && currentUser.id in allPrefs) {
            configFields[key] = sanitizeBackupValue({
              [currentUser.id]: allPrefs[currentUser.id],
            });
          }
        } else {
          configFields[key] = sanitizeBackupValue(stateObj[key]);
        }
      }
    }

    return {
      _firestoreDocId: erpDoc.id,
      companyId: erpDoc.data?.companyId || erpDoc.id,
      updatedAt: erpDoc.data?.updatedAt || null,
      updatedBy: erpDoc.data?.updatedBy || null,
      version: erpDoc.data?.version ?? null,
      registeredCompanyIds: scope.isFullAdmin
        ? sanitizeBackupValue(erpDoc.data?.registeredCompanyIds || null)
        : null,
      configuracoes: configFields,
      filaSincronizacaoPendente: sanitizeBackupValue(pendingQueueRaw),
    };
  });

  rootFolder.file('configuracoes.json', JSON.stringify(configurationsPayload, null, 2));
  exportedCollections.push({
    colecao: 'configuracoes',
    arquivo: 'configuracoes.json',
    quantidadeRegistros: configurationsPayload.length,
    incluidaPorPermissao: true,
  });
  countsMap['configuracoes'] = configurationsPayload.length;
  totalGeralRegistros += configurationsPayload.length;

  // 3b. Despesas Fixas Gerenciais (exportação estritamente exclusiva do Administrador Geral)
  if (scope.isFullAdmin) {
    const fixedRecords: any[] = [];
    const fixedSeen = new Set<string>();
    if (Array.isArray(managerialFixedExpensesOverride) && managerialFixedExpensesOverride.length > 0) {
      appendUniqueItems(fixedRecords, fixedSeen, managerialFixedExpensesOverride, 'remote', 'fixedExpenses');
    } else {
      for (const erpDoc of erpSyncDocs) {
        const arr = erpDoc.data?.state?.fixedExpenses;
        if (Array.isArray(arr) && arr.length > 0) {
          appendUniqueItems(fixedRecords, fixedSeen, arr, erpDoc.id, 'fixedExpenses');
        }
      }
    }
    if (fixedRecords.length > 0 || managerialFixedExpensesOverride !== undefined) {
      rootFolder.file('despesas_fixas_gerenciais.json', JSON.stringify(fixedRecords, null, 2));
      exportedCollections.push({
        colecao: 'despesas_fixas_gerenciais',
        arquivo: 'despesas_fixas_gerenciais.json',
        quantidadeRegistros: fixedRecords.length,
        incluidaPorPermissao: true,
      });
      countsMap['despesas_fixas_gerenciais'] = fixedRecords.length;
      totalGeralRegistros += fixedRecords.length;
    }
  } else {
    restrictedCollections.push('despesas_fixas_gerenciais');
  }

  // 4. Compatibilidade futura: coleções adicionais não mapeadas dentro de state
  const extraCollectionsByDoc: Record<string, Record<string, any>> = {};
  let extraCount = 0;
  if (scope.includeExtraCollections) {
    for (const erpDoc of erpSyncDocs) {
      const stateObj = erpDoc.data?.state;
      if (!stateObj || typeof stateObj !== 'object') continue;
      for (const key of Object.keys(stateObj)) {
        if (!KNOWN_STATE_KEYS.has(key)) {
          if (!extraCollectionsByDoc[erpDoc.id]) {
            extraCollectionsByDoc[erpDoc.id] = {};
          }
          const cleanExtra = sanitizeBackupValue(stateObj[key]);
          extraCollectionsByDoc[erpDoc.id][key] = cleanExtra;
          extraCount += Array.isArray(cleanExtra) ? cleanExtra.length : 1;
        }
      }
    }
  }
  if (extraCount > 0) {
    rootFolder.file('colecoes_adicionais.json', JSON.stringify(extraCollectionsByDoc, null, 2));
    exportedCollections.push({
      colecao: 'colecoes_adicionais',
      arquivo: 'colecoes_adicionais.json',
      quantidadeRegistros: extraCount,
      incluidaPorPermissao: true,
    });
    countsMap['colecoes_adicionais'] = extraCount;
    totalGeralRegistros += extraCount;
  }

  // 5. Gerar backup_info.json completo com rastreabilidade de origem, perfil e sincronização
  const now = new Date();
  const backupInfo: BackupInfoMetadata = {
    dataHoraBackup: formatLocalDateTime(now),
    dataHoraBackupIso: now.toISOString(),
    sistema: SYSTEM_NAME,
    versaoSistema: SYSTEM_VERSION,
    origemBackup: sourceMode,
    escopoBackup: scope.scopeMode,
    consultasFirestoreRealizadas: {
      leituras: firestoreReadsCount,
      gravacoes: 0,
      detalhe: firestoreReadsDetail,
    },
    empresa: {
      id: currentCompany.id,
      nome: currentCompany.name,
      nomeFantasia: currentCompany.tradeName || currentCompany.name,
      cnpjCpf: currentCompany.cnpjCpf || '',
      tipo: currentCompany.type || 'matriz',
    },
    projetoFirebase: {
      projectId: FIREBASE_PROJECT_ID || firebaseConfigJson.projectId || '',
      firestoreDatabaseId: firebaseConfigJson.firestoreDatabaseId || '(default)',
    },
    operadorResponsavel: {
      id: currentUser.id,
      nome: currentUser.name,
      login: currentUser.login,
      role: currentUser.role,
    },
    sincronizacao: syncInfo,
    perfisFirestoreOrigem:
      sourceMode === 'remote_firestore' ? 'servidor_firestore' : 'cache_local_e_estado_erp',
    colecoesFirestoreConsultadas: firestoreCollectionsQueried,
    documentosFirestoreLidos: firestoreDocsReadMeta,
    colecoesExportadas: exportedCollections,
    colecoesRestritasPorPerfil: restrictedCollections,
    quantidadesPorColecao: countsMap,
    totalGeralRegistros,
    observacoesIntegridade: integrityNotes,
  };

  rootFolder.file('backup_info.json', JSON.stringify(backupInfo, null, 2));

  emitProgress('compressing', 'Compactando arquivos', 65, 'Gerando arquivo ZIP compatível...');
  await yieldToUi();

  let zipBlob: Blob;
  try {
    zipBlob = await withTimeout(
      zip.generateAsync(
        {
          type: 'blob',
          compression: 'DEFLATE',
          compressionOptions: { level: 6 },
        },
        (metadata) => {
          const pct = 65 + Math.round((metadata.percent / 100) * 28);
          emitProgress(
            'compressing',
            'Compactando arquivos',
            Math.min(93, pct),
            metadata.currentFile ? `Compactando ${metadata.currentFile}...` : 'Compactando arquivos JSON...'
          );
        }
      ),
      compressionTimeoutMs,
      `Tempo esgotado (${Math.round(compressionTimeoutMs / 1000)}s) ao compactar o arquivo ZIP de backup.`
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err || 'Falha desconhecida');
    throw new Error(`Erro ao compactar os dados do backup em ZIP: ${msg}`);
  }

  if (!(zipBlob instanceof Blob) || zipBlob.size <= 0) {
    throw new Error('O arquivo ZIP gerado está vazio ou corrompido.');
  }

  const fileName = formatBackupFileName(now);

  emitProgress('downloading', 'Preparando download', 96, `Iniciando download de ${fileName}...`);
  await yieldToUi();

  if (!skipDownload) {
    triggerBackupZipDownload(zipBlob, fileName);
  }

  emitProgress(
    'completed',
    'Backup concluído',
    100,
    `${totalGeralRegistros} registro(s) exportados em ${exportedCollections.length} arquivo(s).`
  );

  return {
    fileName,
    zipBlob,
    info: backupInfo,
  };
}

/**
 * BACKUP AUTOMÁTICO LOCAL INTELIGENTE (ZERO CONSULTAS AO FIRESTORE)
 *
 * Monta o arquivo ZIP completo a partir do estado local atualizado (Database.getState()),
 * preservando alterações locais pendentes, fila de sincronização e regras de permissão
 * por perfil, funcionando online e offline sem executar getDocsFromServer/getDocFromServer.
 */
export async function createLocalDatabaseBackupZip(
  onProgress?: (progress: BackupProgressState) => void,
  options?: BackupGenerationOptions
): Promise<GeneratedBackupResult> {
  const emitProgress = (
    step: BackupStepId,
    stepLabel: string,
    percent: number,
    detail?: string
  ) => {
    if (onProgress) {
      onProgress({ step, stepLabel, percent, detail });
    }
  };

  emitProgress(
    'preparing',
    'Preparando backup',
    8,
    'Verificando integridade dos dados locais e pendências de sincronização...'
  );

  const localState = options?.stateOverride || Database.getState();
  const currentUser = options?.userOverride || Database.getCurrentUser();
  validateLocalStateForBackup(localState, currentUser);

  const currentCompany =
    localState.companies.find((c) => c.id === localState.currentCompanyId) ||
    localState.companies.find((c) => c.id === currentUser.companyId) ||
    localState.companies[0];

  if (!currentCompany) {
    throw new Error('Empresa ativa não encontrada no estado local. Backup abortado.');
  }

  await yieldToUi();

  const fbUser = auth.currentUser;
  const fbEmail = (fbUser?.email || '').trim().toLowerCase();
  const isMasterAdmin =
    fbEmail === MASTER_ADMIN_EMAIL.toLowerCase() || Database.isMasterAdmin(currentUser);
  const rootCompanyId = getRootCompanyId(localState);

  const scope = resolveBackupScopeForUser(currentUser, isMasterAdmin);
  const syncMeta = FirebaseSyncService.getLocalBackupSyncMetadata(localState);

  const syncInfo: BackupSyncIntegrityInfo = {
    statusSincronizacao: syncMeta.status,
    dispositivoOnline: syncMeta.isOnline,
    ultimaSincronizacaoNuvem: syncMeta.lastSyncAt,
    ultimaVersaoRemotaConhecida: syncMeta.lastKnownRemoteVersion,
    possuiPendenciasLocais: syncMeta.hasPendingSync,
    operacoesPendentesFila: syncMeta.pendingCount,
    operacoesComFalhaFila: syncMeta.failedCount,
    alteracoesLocaisNaoSincronizadas: syncMeta.hasUnsyncedLocalDiff,
    modulosPendentesSincronizacao: syncMeta.unsyncedModules,
    filaSincronizacaoPreservada: true,
    confirmadoNaNuvem: syncMeta.confirmedInCloud,
    ultimoErroCodigo: syncMeta.lastErrorCode,
    ultimoErroMensagem: syncMeta.lastError,
    resumoOperacoesPendentes: syncMeta.pendingOperations.map((op) => ({
      id: op.id,
      operationKey: op.operationKey,
      entityType: op.entityType,
      label: op.label,
      status: op.status,
      updatedAt: op.updatedAt,
    })),
  };

  const integrityNotes: string[] = [
    'Backup gerado prioritariamente a partir do estado local do ERP (Database.getState), sem novas consultas ao Firebase Firestore.',
  ];
  if (!syncMeta.isOnline) {
    integrityNotes.push(
      'Dispositivo offline no momento do backup. Todos os dados locais disponíveis foram preservados no ZIP; a sincronização com a nuvem ocorrerá quando a internet retornar.'
    );
  }
  if (syncMeta.hasPendingSync) {
    integrityNotes.push(
      `Existem alterações locais pendentes de sincronização (fila: ${syncMeta.pendingCount} pendente(s), ${syncMeta.failedCount} com falha). Essas alterações foram incluídas neste backup local e a fila de sincronização foi mantida intacta. Este backup local NÃO confirma que as pendências já foram gravadas na nuvem.`
    );
  }
  if (scope.scopeMode === 'parcial_por_perfil') {
    integrityNotes.push(
      `Backup filtrado conforme as permissões do perfil '${scope.role}'. Coleções fora da autorização deste usuário foram exportadas vazias ([]) para preservar a estrutura padrão sem expor dados restritos.`
    );
  }

  emitProgress(
    'exporting',
    'Exportando dados',
    24,
    'Lendo estado local atualizado (sem consultas adicionais ao Firestore)...'
  );
  await yieldToUi();

  const erpSyncDocs: RawErpDoc[] = [
    {
      id: rootCompanyId,
      data: {
        companyId: rootCompanyId,
        updatedAt: syncMeta.lastSyncAt || new Date().toISOString(),
        updatedBy: fbUser?.uid || currentUser.firebaseUid || currentUser.id,
        version: syncMeta.lastKnownRemoteVersion ?? null,
        registeredCompanyIds: syncMeta.registeredCompanyIds,
        state: localState,
      },
    },
  ];

  const firestoreUsersDocs = buildLocalUserProfilesPayload(
    localState,
    currentUser,
    scope,
    fbUser?.uid
  );

  try {
    const result = await assembleAndCompressBackupZip({
      sourceMode: 'local',
      erpSyncDocs,
      firestoreUsersDocs,
      firestoreDocsReadMeta: [],
      firestoreCollectionsQueried: [],
      firestoreReadsCount: 0,
      firestoreReadsDetail:
        'Nenhuma consulta ao Firebase Firestore executada durante a geração do backup automático local.',
      currentUser,
      currentCompany,
      scope,
      syncInfo,
      pendingQueueRaw: syncMeta.pendingOperations,
      integrityNotes,
      compressionTimeoutMs: options?.compressionTimeoutMs ?? DEFAULT_ZIP_COMPRESSION_TIMEOUT_MS,
      skipDownload: Boolean(options?.skipDownload),
      emitProgress,
    });
    MonitoringClient.reportBackupEvent({
      backupType: 'local',
      status: 'sucesso',
      fileName: result.fileName,
      totalRecords: result.info.totalGeralRegistros,
      collectionsCount: result.info.colecoesExportadas.length,
      confirmedInCloud: result.info.sincronizacao.confirmadoNaNuvem,
      hasPendingSync: result.info.sincronizacao.possuiPendenciasLocais,
      operatorName: currentUser.name,
      operatorRole: currentUser.role,
    });
    return result;
  } catch (err) {
    MonitoringClient.reportBackupEvent({
      backupType: 'local',
      status: 'falha',
      operatorName: currentUser.name,
      operatorRole: currentUser.role,
      errorMessage: err instanceof Error ? err.message : String(err || 'Falha ao gerar backup local.'),
    });
    throw err;
  }
}

/**
 * BACKUP COMPLETO DA NUVEM SOB DEMANDA (EXCLUSIVO PARA ADMINISTRADORES AUTORIZADOS)
 *
 * Executa leitura SOMENTE LEITURA diretamente do servidor Firebase Firestore
 * (getDocsFromServer / getDocFromServer) para obter uma cópia fiel dos dados
 * efetivamente persistidos na nuvem. Nunca é executado automaticamente no logout.
 */
export async function createRemoteDatabaseBackupZip(
  onProgress?: (progress: BackupProgressState) => void,
  options?: BackupGenerationOptions
): Promise<GeneratedBackupResult> {
  const emitProgress = (
    step: BackupStepId,
    stepLabel: string,
    percent: number,
    detail?: string
  ) => {
    if (onProgress) {
      onProgress({ step, stepLabel, percent, detail });
    }
  };

  emitProgress(
    'preparing',
    'Preparando backup',
    5,
    'Verificando autorização administrativa e conexão com o Firebase Firestore...'
  );

  const localState = options?.stateOverride || Database.getState();
  const currentUser = options?.userOverride || Database.getCurrentUser();
  const fbUser = auth.currentUser;
  const fbEmail = (fbUser?.email || '').trim().toLowerCase();
  const cachedProfile = fbUser?.uid ? getCachedFirestoreUserProfile(fbUser.uid) : null;

  const isMasterAdmin =
    fbEmail === MASTER_ADMIN_EMAIL.toLowerCase() || Database.isMasterAdmin(currentUser);
  const isAuthorizedAdmin =
    isMasterAdmin ||
    (Database.isAdmin(currentUser) &&
      (!cachedProfile || (cachedProfile.role === 'admin' && cachedProfile.status === 'ativo')));

  if (!isAuthorizedAdmin) {
    throw new Error(
      'Acesso negado: o backup completo direto da nuvem (Firestore) é exclusivo para o Administrador Master ou Administrador autorizado.'
    );
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error(
      'Sem conexão com a internet para consultar o servidor Firebase Firestore.'
    );
  }

  if (!fbUser) {
    throw new Error(
      'Sessão do Firebase Authentication não está ativa. Faça login novamente para gerar o backup da nuvem.'
    );
  }

  await yieldToUi();

  const rootCompanyId = getRootCompanyId(localState);

  emitProgress(
    'exporting',
    'Exportando dados',
    18,
    'Consultando documentos diretamente no servidor Firebase Firestore (somente leitura)...'
  );

  const erpSyncDocs: RawErpDoc[] = [];
  const firestoreUsersDocs: Array<Record<string, any>> = [];
  const firestoreDocsReadMeta: BackupInfoMetadata['documentosFirestoreLidos'] = [];
  let readsCount = 0;

  if (isMasterAdmin && fbEmail === MASTER_ADMIN_EMAIL.toLowerCase()) {
    const [erpSnap, usersSnap] = await withTimeout(
      Promise.all([
        getDocsFromServer(collection(db, 'erp_sync')),
        getDocsFromServer(collection(db, 'users')),
      ]),
      DEFAULT_REMOTE_READ_TIMEOUT_MS,
      'Tempo esgotado ao consultar as coleções do Firebase Firestore.'
    );

    erpSnap.forEach((docSnap) => {
      readsCount += 1;
      const data = docSnap.data() as Record<string, any>;
      erpSyncDocs.push({ id: docSnap.id, data });
      firestoreDocsReadMeta.push({
        colecao: 'erp_sync',
        documentoId: docSnap.id,
        updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
        version: typeof data.version === 'number' ? data.version : undefined,
      });
    });

    const seenUserDocIds = new Set<string>();
    usersSnap.forEach((docSnap) => {
      readsCount += 1;
      if (seenUserDocIds.has(docSnap.id)) return;
      seenUserDocIds.add(docSnap.id);
      const cleanProfile = sanitizeBackupValue(docSnap.data());
      firestoreUsersDocs.push({
        _firestoreDocId: docSnap.id,
        ...cleanProfile,
      });
      firestoreDocsReadMeta.push({
        colecao: 'users',
        documentoId: docSnap.id,
        updatedAt: typeof cleanProfile?.updatedAt === 'string' ? cleanProfile.updatedAt : undefined,
      });
    });
  } else {
    const [erpDocSnap, ownUserSnap] = await withTimeout(
      Promise.all([
        getDocFromServer(doc(db, 'erp_sync', rootCompanyId)),
        getDocFromServer(doc(db, 'users', fbUser.uid)),
      ]),
      DEFAULT_REMOTE_READ_TIMEOUT_MS,
      'Tempo esgotado ao consultar os documentos da empresa no Firebase Firestore.'
    );

    readsCount += 2;

    if (erpDocSnap.exists()) {
      const data = erpDocSnap.data() as Record<string, any>;
      erpSyncDocs.push({ id: erpDocSnap.id, data });
      firestoreDocsReadMeta.push({
        colecao: 'erp_sync',
        documentoId: erpDocSnap.id,
        updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
        version: typeof data.version === 'number' ? data.version : undefined,
      });
    }

    if (ownUserSnap.exists()) {
      const cleanProfile = sanitizeBackupValue(ownUserSnap.data());
      firestoreUsersDocs.push({
        _firestoreDocId: ownUserSnap.id,
        ...cleanProfile,
      });
      firestoreDocsReadMeta.push({
        colecao: 'users',
        documentoId: ownUserSnap.id,
        updatedAt: typeof cleanProfile?.updatedAt === 'string' ? cleanProfile.updatedAt : undefined,
      });
    }
  }

  if (erpSyncDocs.length === 0) {
    throw new Error(
      'Nenhum documento de sincronização (/erp_sync) foi encontrado no servidor Firestore.'
    );
  }

  let remoteFixedExpenses: any[] = [];
  const remoteCollectionsQueried = ['erp_sync', 'users'];
  try {
    const fixedDocSnap = await withTimeout(
      getDocFromServer(doc(db, 'managerial_fixed_expenses', rootCompanyId)),
      DEFAULT_REMOTE_READ_TIMEOUT_MS,
      'Tempo esgotado ao consultar despesas fixas gerenciais no Firestore.'
    );
    readsCount += 1;
    remoteCollectionsQueried.push('managerial_fixed_expenses');
    if (fixedDocSnap.exists()) {
      const fData = fixedDocSnap.data() as Record<string, any>;
      if (Array.isArray(fData?.items)) {
        remoteFixedExpenses = fData.items;
      }
      firestoreDocsReadMeta.push({
        colecao: 'managerial_fixed_expenses',
        documentoId: fixedDocSnap.id,
        updatedAt: typeof fData?.updatedAt === 'string' ? fData.updatedAt : undefined,
        version: typeof fData?.version === 'number' ? fData.version : undefined,
      });
    }
  } catch {
    // Documento de despesas fixas gerenciais ainda não criado na nuvem
  }

  const currentCompany = Database.getCurrentCompany();
  const scope = resolveBackupScopeForUser(currentUser, true);
  const syncMeta = FirebaseSyncService.getLocalBackupSyncMetadata(localState);

  const syncInfo: BackupSyncIntegrityInfo = {
    statusSincronizacao: syncMeta.status,
    dispositivoOnline: true,
    ultimaSincronizacaoNuvem: erpSyncDocs[0]?.data?.updatedAt || syncMeta.lastSyncAt,
    ultimaVersaoRemotaConhecida:
      typeof erpSyncDocs[0]?.data?.version === 'number'
        ? erpSyncDocs[0].data.version
        : syncMeta.lastKnownRemoteVersion,
    possuiPendenciasLocais: syncMeta.hasPendingSync,
    operacoesPendentesFila: syncMeta.pendingCount,
    operacoesComFalhaFila: syncMeta.failedCount,
    alteracoesLocaisNaoSincronizadas: syncMeta.hasUnsyncedLocalDiff,
    modulosPendentesSincronizacao: syncMeta.unsyncedModules,
    filaSincronizacaoPreservada: true,
    confirmadoNaNuvem: true,
    ultimoErroCodigo: syncMeta.lastErrorCode,
    ultimoErroMensagem: syncMeta.lastError,
    resumoOperacoesPendentes: syncMeta.pendingOperations.map((op) => ({
      id: op.id,
      operationKey: op.operationKey,
      entityType: op.entityType,
      label: op.label,
      status: op.status,
      updatedAt: op.updatedAt,
    })),
  };

  const integrityNotes: string[] = [
    'Backup completo sob demanda obtido diretamente do servidor Firebase Firestore (somente leitura).',
  ];
  if (syncMeta.hasPendingSync) {
    integrityNotes.push(
      'Aviso: este dispositivo possui alterações locais ainda não sincronizadas que NÃO constam na cópia da nuvem até serem enviadas.'
    );
  }

  try {
    const result = await assembleAndCompressBackupZip({
      sourceMode: 'remote_firestore',
      erpSyncDocs,
      firestoreUsersDocs,
      firestoreDocsReadMeta,
      firestoreCollectionsQueried: remoteCollectionsQueried,
      firestoreReadsCount: readsCount,
      firestoreReadsDetail: `Leitura sob demanda executada pelo Administrador (${readsCount} documento(s) lido(s) diretamente do servidor Firestore).`,
      currentUser,
      currentCompany,
      scope,
      syncInfo,
      pendingQueueRaw: syncMeta.pendingOperations,
      integrityNotes,
      compressionTimeoutMs: options?.compressionTimeoutMs ?? DEFAULT_ZIP_COMPRESSION_TIMEOUT_MS,
      skipDownload: Boolean(options?.skipDownload),
      emitProgress,
      managerialFixedExpensesOverride: remoteFixedExpenses,
    });
    if (readsCount > 0) {
      MonitoringClient.recordFirebaseOps({ reads: readsCount });
    }
    MonitoringClient.reportBackupEvent({
      backupType: 'remote_firestore',
      status: 'sucesso',
      fileName: result.fileName,
      totalRecords: result.info.totalGeralRegistros,
      collectionsCount: result.info.colecoesExportadas.length,
      confirmedInCloud: true,
      hasPendingSync: result.info.sincronizacao.possuiPendenciasLocais,
      operatorName: currentUser.name,
      operatorRole: currentUser.role,
    });
    return result;
  } catch (err) {
    MonitoringClient.reportBackupEvent({
      backupType: 'remote_firestore',
      status: 'falha',
      operatorName: currentUser.name,
      operatorRole: currentUser.role,
      errorMessage: err instanceof Error ? err.message : String(err || 'Falha ao gerar backup da nuvem.'),
    });
    throw err;
  }
}

/**
 * Alias retrocompatível: o backup padrão do sistema agora utiliza o modelo
 * local inteligente (zero consultas adicionais ao Firestore).
 */
export async function createDatabaseBackupZip(
  onProgress?: (progress: BackupProgressState) => void,
  options?: BackupGenerationOptions
): Promise<GeneratedBackupResult> {
  return createLocalDatabaseBackupZip(onProgress, options);
}
