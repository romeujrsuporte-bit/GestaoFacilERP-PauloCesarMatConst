// Import the functions you need from the SDKs you need
import { initializeApp, getApps, deleteApp, FirebaseApp } from "firebase/app";
import {
  getAuth,
  initializeAuth,
  inMemoryPersistence,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updateProfile,
  updatePassword,
  sendPasswordResetEmail,
  Auth,
} from "firebase/auth";
import {
  getFirestore,
  initializeFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  getDocFromServer,
} from "firebase/firestore";
import firebaseConfigJson from "../../firebase-applet-config.json";
import {
  Database,
  DatabaseState,
  DEFAULT_ROLE_MENU_SECTIONS,
  DEFAULT_ROLE_SUB_ITEMS,
  DEFAULT_ROLE_FINANCIAL_PERMISSIONS,
} from "./db";
import { User, UserRole } from "../types";
import { AuthorizerProfileInfo, canUserAuthorizeProductDiscount } from "./discountControl";

const env = (import.meta as any).env || {};

export type AppEnvironmentMode = 'producao' | 'homologacao';

export const PRODUCTION_FIREBASE_PROJECT_ID = firebaseConfigJson.projectId;
export const PRODUCTION_FIREBASE_DATABASE_ID = firebaseConfigJson.firestoreDatabaseId;
export const PRODUCTION_FIREBASE_AUTH_DOMAIN = firebaseConfigJson.authDomain;
export const PRODUCTION_FIREBASE_MESSAGING_SENDER_ID = firebaseConfigJson.messagingSenderId;
export const STAGING_ENVIRONMENT_BANNER_TEXT = 'AMBIENTE DE HOMOLOGAÇÃO — DADOS DE TESTE';

export function getEnvironmentDocumentTitle(isStaging: boolean): string {
  return isStaging
    ? '[HOMOLOGAÇÃO] Gestão Fácil ERP — Dados de Teste'
    : 'Gestão Fácil ERP';
}

export interface ResolvedFrontendFirebaseRuntime {
  appEnv: AppEnvironmentMode;
  isStaging: boolean;
  firebaseConfig: {
    apiKey: string;
    authDomain: string;
    projectId: string;
    storageBucket: string;
    messagingSenderId: string;
    appId: string;
  };
  projectId: string;
  databaseId: string;
}

const REQUIRED_FIREBASE_ENV_KEYS = [
  'VITE_FIREBASE_API_KEY',
  'VITE_FIREBASE_AUTH_DOMAIN',
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_MESSAGING_SENDER_ID',
  'VITE_FIREBASE_APP_ID',
  'VITE_FIREBASE_DATABASE_ID',
] as const;

export function normalizeAppEnvironmentMode(rawValue: unknown): AppEnvironmentMode {
  const normalized = String(rawValue || '')
    .trim()
    .toLowerCase();
  if (
    normalized === 'homologacao' ||
    normalized === 'homologação' ||
    normalized === 'staging'
  ) {
    return 'homologacao';
  }
  return 'producao';
}

/**
 * Resolve a configuração do Firebase de forma segura e determinística:
 * - Em HOMOLOGAÇÃO (VITE_APP_ENV=homologacao): modo estritamente fail-closed — exige todas
 *   as 7 variáveis VITE_FIREBASE_* preenchidas, proíbe fallback para o JSON de produção e
 *   bloqueia qualquer campo identificador que aponte para a produção (incluindo messagingSenderId).
 * - Em PRODUÇÃO (padrão quando VITE_APP_ENV não é 'homologacao'):
 *   - Se NENHUMA variável VITE_FIREBASE_* estiver definida: preserva integralmente a
 *     configuração original de `firebase-applet-config.json`.
 *   - Se TODAS as 7 variáveis VITE_FIREBASE_* estiverem definidas: utiliza o conjunto completo
 *     de forma coerente (sem mesclar com o JSON).
 *   - Se apenas PARTE das variáveis estiver definida: bloqueia a inicialização para impedir
 *     configuração híbrida entre variáveis de ambiente e o JSON de produção.
 */
export function resolveFrontendFirebaseRuntimeConfig(
  envSource: Record<string, any> = env
): ResolvedFrontendFirebaseRuntime {
  const safeEnv = envSource || {};
  const appEnv = normalizeAppEnvironmentMode(safeEnv.VITE_APP_ENV);

  const presentKeys = REQUIRED_FIREBASE_ENV_KEYS.filter(
    (key) => Boolean(String(safeEnv[key] || '').trim())
  );
  const missingKeys = REQUIRED_FIREBASE_ENV_KEYS.filter(
    (key) => !String(safeEnv[key] || '').trim()
  );

  if (appEnv === 'homologacao') {
    if (missingKeys.length > 0) {
      throw new Error(
        `[Gestão Fácil ERP • Homologação] Inicialização bloqueada: variáveis obrigatórias ausentes (${missingKeys.join(', ')}). O ambiente de homologação não permite fallback para firebase-applet-config.json.`
      );
    }

    const stagingConfig = {
      apiKey: String(safeEnv.VITE_FIREBASE_API_KEY).trim(),
      authDomain: String(safeEnv.VITE_FIREBASE_AUTH_DOMAIN).trim(),
      projectId: String(safeEnv.VITE_FIREBASE_PROJECT_ID).trim(),
      storageBucket: String(safeEnv.VITE_FIREBASE_STORAGE_BUCKET).trim(),
      messagingSenderId: String(safeEnv.VITE_FIREBASE_MESSAGING_SENDER_ID).trim(),
      appId: String(safeEnv.VITE_FIREBASE_APP_ID).trim(),
    };
    const stagingDatabaseId = String(safeEnv.VITE_FIREBASE_DATABASE_ID).trim();

    const prodProjectLower = String(PRODUCTION_FIREBASE_PROJECT_ID || '').trim().toLowerCase();
    const prodDbLower = String(PRODUCTION_FIREBASE_DATABASE_ID || '').trim().toLowerCase();
    const prodAuthDomainLower = String(PRODUCTION_FIREBASE_AUTH_DOMAIN || '').trim().toLowerCase();
    const prodStorageLower = String(firebaseConfigJson.storageBucket || '').trim().toLowerCase();
    const prodSenderId = String(PRODUCTION_FIREBASE_MESSAGING_SENDER_ID || '').trim();
    const prodAppId = String(firebaseConfigJson.appId || '').trim();
    const prodApiKey = String(firebaseConfigJson.apiKey || '').trim();

    const pointsToProduction =
      (prodProjectLower && stagingConfig.projectId.toLowerCase() === prodProjectLower) ||
      (prodProjectLower && stagingConfig.authDomain.toLowerCase().includes(prodProjectLower)) ||
      (prodAuthDomainLower && stagingConfig.authDomain.toLowerCase() === prodAuthDomainLower) ||
      (prodProjectLower && stagingConfig.storageBucket.toLowerCase().includes(prodProjectLower)) ||
      (prodStorageLower && stagingConfig.storageBucket.toLowerCase() === prodStorageLower) ||
      (prodDbLower && stagingDatabaseId.toLowerCase() === prodDbLower) ||
      (Boolean(prodSenderId) && stagingConfig.messagingSenderId === prodSenderId) ||
      (Boolean(prodAppId) && stagingConfig.appId === prodAppId) ||
      (Boolean(prodApiKey) && stagingConfig.apiKey === prodApiKey);

    if (pointsToProduction) {
      throw new Error(
        `[Gestão Fácil ERP • Homologação] Inicialização bloqueada por segurança: a configuração aponta para identificadores do projeto/banco Firebase de PRODUÇÃO (${PRODUCTION_FIREBASE_PROJECT_ID}). Configure um projeto Firebase completamente independente para homologação.`
      );
    }

    return {
      appEnv: 'homologacao',
      isStaging: true,
      firebaseConfig: stagingConfig,
      projectId: stagingConfig.projectId,
      databaseId: stagingDatabaseId,
    };
  }

  // Produção: bloqueia configuração parcial/híbrida (exige todas as 7 variáveis ou nenhuma)
  if (presentKeys.length > 0 && missingKeys.length > 0) {
    throw new Error(
      `[Gestão Fácil ERP • Produção] Inicialização bloqueada: configuração Firebase parcial/híbrida detectada (definidas: ${presentKeys.join(', ')}; ausentes: ${missingKeys.join(', ')}). Informe todas as 7 variáveis VITE_FIREBASE_* ou deixe todas vazias para utilizar firebase-applet-config.json.`
    );
  }

  if (presentKeys.length === REQUIRED_FIREBASE_ENV_KEYS.length) {
    const explicitProdConfig = {
      apiKey: String(safeEnv.VITE_FIREBASE_API_KEY).trim(),
      authDomain: String(safeEnv.VITE_FIREBASE_AUTH_DOMAIN).trim(),
      projectId: String(safeEnv.VITE_FIREBASE_PROJECT_ID).trim(),
      storageBucket: String(safeEnv.VITE_FIREBASE_STORAGE_BUCKET).trim(),
      messagingSenderId: String(safeEnv.VITE_FIREBASE_MESSAGING_SENDER_ID).trim(),
      appId: String(safeEnv.VITE_FIREBASE_APP_ID).trim(),
    };
    const explicitProdDatabaseId = String(safeEnv.VITE_FIREBASE_DATABASE_ID).trim();

    return {
      appEnv: 'producao',
      isStaging: false,
      firebaseConfig: explicitProdConfig,
      projectId: explicitProdConfig.projectId,
      databaseId: explicitProdDatabaseId,
    };
  }

  // Produção padrão (sem variáveis VITE_FIREBASE_*): preserva integralmente firebase-applet-config.json
  const firebaseConfigProd = {
    apiKey: firebaseConfigJson.apiKey,
    authDomain: firebaseConfigJson.authDomain,
    projectId: firebaseConfigJson.projectId,
    storageBucket: firebaseConfigJson.storageBucket,
    messagingSenderId: firebaseConfigJson.messagingSenderId,
    appId: firebaseConfigJson.appId,
  };
  const prodDatabaseId = firebaseConfigJson.firestoreDatabaseId || '(default)';

  return {
    appEnv: 'producao',
    isStaging: false,
    firebaseConfig: firebaseConfigProd,
    projectId: firebaseConfigProd.projectId,
    databaseId: prodDatabaseId,
  };
}

const resolvedFirebaseRuntime = resolveFrontendFirebaseRuntimeConfig(env);
const firebaseConfig = resolvedFirebaseRuntime.firebaseConfig;
const configuredDatabaseId = resolvedFirebaseRuntime.databaseId;

export const APP_ENV: AppEnvironmentMode = resolvedFirebaseRuntime.appEnv;
export const IS_STAGING_ENV: boolean = resolvedFirebaseRuntime.isStaging;

// Initialize Firebase
export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

function createResilientFirestore(targetApp: FirebaseApp) {
  const settings = { experimentalAutoDetectLongPolling: true };
  try {
    return configuredDatabaseId && configuredDatabaseId !== "(default)"
      ? initializeFirestore(targetApp, settings, configuredDatabaseId)
      : initializeFirestore(targetApp, settings);
  } catch {
    return configuredDatabaseId && configuredDatabaseId !== "(default)"
      ? getFirestore(targetApp, configuredDatabaseId)
      : getFirestore(targetApp);
  }
}

export const db = createResilientFirestore(app);

// E-mail exclusivo do Administrador Master com acesso geral a todos os recursos
export const MASTER_ADMIN_EMAIL = "romeujr.suporte@gmail.com";
export const FIREBASE_PROJECT_ID = resolvedFirebaseRuntime.projectId;
export const FIREBASE_DATABASE_ID = resolvedFirebaseRuntime.databaseId || "(default)";
export const FIRESTORE_QUOTA_UPGRADE_URL = `https://console.firebase.google.com/project/${FIREBASE_PROJECT_ID}/firestore/databases/${encodeURIComponent(FIREBASE_DATABASE_ID)}/data?openUpgradeDialog=true`;

/**
 * Verifica se a sessão atual pertence EXCLUSIVAMENTE ao usuário Master Admin
 * (`romeujr.suporte@gmail.com`), bloqueando qualquer outro usuário mesmo com
 * perfil `role === 'admin'`.
 */
export function isExclusiveMasterAdminSession(
  localUser?: { email?: string; login?: string } | null
): boolean {
  const target = MASTER_ADMIN_EMAIL.trim().toLowerCase();
  const localMatches = Boolean(
    localUser &&
      ((localUser.email || '').trim().toLowerCase() === target ||
        (localUser.login || '').trim().toLowerCase() === target)
  );
  if (!localMatches) return false;

  const fbUser = auth.currentUser;
  if (typeof window !== 'undefined') {
    if (!fbUser || fbUser.isAnonymous) return false;
    return (fbUser.email || '').trim().toLowerCase() === target;
  }

  if (fbUser) {
    if (fbUser.isAnonymous) return false;
    return (fbUser.email || '').trim().toLowerCase() === target;
  }
  return true;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map((p) => ({
        providerId: p.providerId,
        email: p.email,
      })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

let connectionTestPromise: Promise<boolean> | null = null;

// Testa a conectividade inicial com o Firestore (executa no máximo uma vez por sessão quando online, com timeout)
export async function testFirestoreConnection(): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return false;
  }
  if (connectionTestPromise) {
    return connectionTestPromise;
  }
  connectionTestPromise = (async () => {
    try {
      await withTimeout(
        getDocFromServer(doc(db, "test", "connection")),
        8000,
        "Tempo esgotado ao testar conectividade com o Firestore."
      );
      return true;
    } catch (error) {
      connectionTestPromise = null;
      if (error instanceof Error && error.message.includes("the client is offline")) {
        console.warn("Firebase Firestore: cliente offline ou aguardando conexão.");
      }
      return false;
    }
  })();
  return connectionTestPromise;
}

export interface UserProfileDoc {
  uid: string;
  erpUserId?: string;
  name: string;
  login: string;
  email: string;
  role: UserRole;
  companyId: string;
  defaultCompanyId?: string;
  status: 'ativo' | 'inativo';
  phone?: string;
  interfaceVisibility?: {
    showDashboardButton: boolean;
    canViewEstimatedNetProfit: boolean;
  };
  createdAt: string;
  updatedAt?: string;
}

/**
 * Converte senha do sistema para formato válido no Firebase Auth (mínimo de 6 caracteres)
 */
export function formatFirebaseAuthPassword(rawPassword: string): string {
  const clean = rawPassword.trim();
  if (clean.length >= 6) return clean;
  return `${clean}_erp2026!`;
}

const GOOGLE_EMAIL_REGEX = /^[a-z0-9._%+-]+@(gmail|googlemail)\.com$/i;
const SYNTHETIC_EMAIL_DOMAINS = ['@gestaofacil.com.br', '@example.com', '@test.com', '@teste.com', '@localhost'];

/**
 * Valida se o e-mail informado é uma conta Google válida (@gmail.com / @googlemail.com)
 */
export function isValidGoogleAccountEmail(emailInput: string): boolean {
  const clean = (emailInput || '').trim().toLowerCase();
  if (!clean || SYNTHETIC_EMAIL_DOMAINS.some((domain) => clean.endsWith(domain))) {
    return false;
  }
  return GOOGLE_EMAIL_REGEX.test(clean);
}

/**
 * Resolve o e-mail de autenticação Firebase de um usuário ou login
 */
export function resolveUserFirebaseEmail(loginOrEmail: string, matchedUser?: User): string {
  if (matchedUser) {
    if (matchedUser.login === 'admin' || matchedUser.email?.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase()) {
      return MASTER_ADMIN_EMAIL;
    }
    if (matchedUser.email && matchedUser.email.includes('@')) {
      return matchedUser.email.trim().toLowerCase();
    }
    return `${matchedUser.login.trim().toLowerCase().replace(/^@/, '')}@gestaofacil.com.br`;
  }

  const clean = loginOrEmail.trim().toLowerCase().replace(/^@/, '');
  if (clean === 'admin' || clean === MASTER_ADMIN_EMAIL.toLowerCase()) {
    return MASTER_ADMIN_EMAIL;
  }
  if (clean.includes('@')) {
    return clean;
  }
  return `${clean}@gestaofacil.com.br`;
}

const VALID_COMPANY_ID_REGEX = /^comp-[a-zA-Z0-9_-]{1,120}$/;

/**
 * Valida o formato oficial do identificador de empresa/filial compatível com firestore.rules
 */
export function isValidCompanyIdFormat(companyId: string | undefined | null): boolean {
  return typeof companyId === 'string' && VALID_COMPANY_ID_REGEX.test(companyId.trim());
}

/**
 * Resolve o ID da Empresa Padrão a partir de um User ou UserProfileDoc (defaultCompanyId com fallback para companyId).
 */
export function resolveUserDefaultCompanyId(
  source?: { defaultCompanyId?: string | null; companyId?: string | null } | null
): string {
  return (source?.defaultCompanyId || source?.companyId || '').trim();
}

/**
 * Valida se o companyId informado corresponde a uma empresa cadastrada e ativa no ERP.
 */
function assertActiveRegisteredCompany(companyId: string | undefined | null): string {
  const cleanId = (companyId || '').trim();
  if (!isValidCompanyIdFormat(cleanId)) {
    throw new Error(
      'Selecione uma Empresa Padrão válida (Matriz ou Filial) antes de salvar o usuário.'
    );
  }
  const companies = Database.getState().companies || [];
  const matched = companies.find((c) => c.id === cleanId);
  if (!matched) {
    throw new Error(
      `A empresa selecionada (${cleanId}) não foi encontrada no cadastro de empresas do sistema.`
    );
  }
  if (matched.status === 'inativo') {
    throw new Error(
      `A empresa "${matched.tradeName || matched.name}" está inativa e não pode ser definida como Empresa Padrão.`
    );
  }
  return cleanId;
}

export function buildUserProfilePayload(
  uid: string,
  user: User,
  fbEmail: string,
  existingCreatedAt?: string
): UserProfileDoc {
  const cleanDefaultCompanyId = resolveUserDefaultCompanyId(user);
  if (!isValidCompanyIdFormat(cleanDefaultCompanyId)) {
    throw new Error(
      'Empresa Padrão inválida ou ausente. Selecione uma empresa (Matriz ou Filial) válida para o usuário.'
    );
  }

  const nowIso = new Date().toISOString();
  const safeName = (user.name || fbEmail || 'Usuário').trim().slice(0, 128);
  const safeLogin = (user.login || fbEmail.split('@')[0] || 'usuario').trim().slice(0, 128);
  const safeEmail = (fbEmail || '').trim().toLowerCase().slice(0, 128);
  const safeRole: UserRole = (['admin', 'gerente', 'balconista', 'vendedor_externo', 'financeiro'] as UserRole[]).includes(user.role)
    ? user.role
    : 'balconista';
  const safeStatus: 'ativo' | 'inativo' = user.status === 'inativo' ? 'inativo' : 'ativo';

  const resolvedVis = Database.getUserInterfaceVisibility({
    ...user,
    role: safeRole,
    status: safeStatus,
    email: safeEmail,
    login: safeLogin,
  });

  const payload: UserProfileDoc = {
    uid: uid.trim(),
    erpUserId: (user.id || `usr-${uid.slice(0, 12)}`).trim().slice(0, 128),
    name: safeName,
    login: safeLogin,
    email: safeEmail,
    role: safeRole,
    companyId: cleanDefaultCompanyId,
    defaultCompanyId: cleanDefaultCompanyId,
    status: safeStatus,
    interfaceVisibility: {
      showDashboardButton: Boolean(resolvedVis.showDashboardButton),
      canViewEstimatedNetProfit: Boolean(resolvedVis.canViewEstimatedNetProfit),
    },
    createdAt: existingCreatedAt && existingCreatedAt.trim().length > 0 ? existingCreatedAt.trim() : nowIso,
    updatedAt: nowIso,
  };
  if (user.phone && user.phone.trim().length > 0) {
    payload.phone = user.phone.trim().slice(0, 64);
  }
  return payload;
}

function isFirestorePermissionError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return code === 'permission-denied' || msg.includes('missing or insufficient permissions');
}

function isFirestoreQuotaError(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota exceeded') ||
    msg.includes('quota limit exceeded')
  );
}

async function ensureUserProfileDocBeforePull(
  uid: string,
  fbEmail: string,
  localUser?: User
): Promise<{
  profileExists: boolean;
  existingStatus?: 'ativo' | 'inativo';
  existingCreatedAt?: string;
  existingProfile?: Partial<UserProfileDoc>;
  transientError?: boolean;
}> {
  const docPath = `users/${uid}`;
  const docRef = doc(db, 'users', uid);
  try {
    // Prioriza leitura direta do servidor (com timeout) para refletir vínculos/reparos feitos pelo Admin Master
    let snap;
    try {
      snap = await withTimeout(
        getDocFromServer(docRef),
        10000,
        `Tempo esgotado ao consultar perfil ${docPath} no servidor Firestore.`
      );
    } catch (serverErr) {
      if (isFirestorePermissionError(serverErr)) {
        throw serverErr;
      }
      snap = await withTimeout(
        getDoc(docRef),
        8000,
        `Tempo esgotado ao consultar perfil ${docPath} no Firestore.`
      );
    }

    if (snap.exists()) {
      const data = snap.data() as Partial<UserProfileDoc>;
      cachedFirestoreUserProfile = { ...data, uid: data.uid || uid };
      return {
        profileExists: true,
        existingStatus: data.status,
        existingCreatedAt: data.createdAt,
        existingProfile: cachedFirestoreUserProfile,
      };
    }

    const isMaster = fbEmail.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase();
    if (!isMaster) {
      // Usuários comuns devem ter o perfil /users/{uid} provisionado previamente pelo Administrador Master
      return { profileExists: false };
    }

    const nowIso = new Date().toISOString();
    const resolvedMasterCompany = isValidCompanyIdFormat(resolveUserDefaultCompanyId(localUser))
      ? resolveUserDefaultCompanyId(localUser)
      : 'comp-matriz';
    const initialDoc: UserProfileDoc = {
      uid,
      erpUserId: localUser?.id || 'usr-admin',
      name: localUser?.name || 'Administrador Geral',
      login: localUser?.login || 'admin',
      email: MASTER_ADMIN_EMAIL,
      role: 'admin',
      companyId: resolvedMasterCompany,
      defaultCompanyId: resolvedMasterCompany,
      status: 'ativo',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await withTimeout(
      setDoc(docRef, initialDoc),
      10000,
      `Tempo esgotado ao criar perfil inicial ${docPath} no Firestore.`
    );
    cachedFirestoreUserProfile = initialDoc;
    return {
      profileExists: true,
      existingStatus: 'ativo',
      existingCreatedAt: nowIso,
      existingProfile: initialDoc,
    };
  } catch (err) {
    console.warn(`Aviso ao verificar perfil ${docPath} no Firestore:`, err);
    return { profileExists: false, transientError: !isFirestorePermissionError(err) };
  }
}

let cachedFirestoreUserProfile: Partial<UserProfileDoc> | null = null;

export function getCachedFirestoreUserProfile(uid?: string | null): Partial<UserProfileDoc> | null {
  if (!cachedFirestoreUserProfile) return null;
  if (uid && cachedFirestoreUserProfile.uid && cachedFirestoreUserProfile.uid !== uid) {
    return null;
  }
  return cachedFirestoreUserProfile;
}

export function clearCachedFirestoreUserProfile(): void {
  cachedFirestoreUserProfile = null;
}

export async function fetchFirestoreUserProfile(
  uid: string,
  forceRefresh: boolean = false
): Promise<Partial<UserProfileDoc> | null> {
  if (!uid) return null;
  if (!forceRefresh && cachedFirestoreUserProfile && cachedFirestoreUserProfile.uid === uid && cachedFirestoreUserProfile.role) {
    return cachedFirestoreUserProfile;
  }
  try {
    const snap = await withTimeout(
      getDoc(doc(db, 'users', uid)),
      10000,
      `Tempo esgotado ao consultar perfil users/${uid} no Firestore.`
    );
    if (snap.exists()) {
      const data = snap.data() as Partial<UserProfileDoc>;
      cachedFirestoreUserProfile = { ...data, uid: data.uid || uid };
      return cachedFirestoreUserProfile;
    }
    return null;
  } catch (err) {
    console.warn(`Aviso ao consultar perfil users/${uid} no Firestore:`, err);
    // Em falhas transitórias (timeout/cota/rede), preserva cache local já validado deste mesmo UID
    if (!isFirestorePermissionError(err) && cachedFirestoreUserProfile && cachedFirestoreUserProfile.uid === uid) {
      return cachedFirestoreUserProfile;
    }
    return null;
  }
}

type RemotePullObserver = (
  remoteState: DatabaseState,
  remoteRegisteredCompanyIds?: Record<string, boolean> | null,
  remoteMeta?: { version?: number; updatedAt?: string }
) => void;

let remotePullObserver: RemotePullObserver | null = null;

export function registerRemotePullObserver(observer: RemotePullObserver) {
  remotePullObserver = observer;
}

type PreLogoutSyncHandler = (options?: {
  timeoutMs?: number;
  reason?: string;
}) => Promise<unknown>;

let preLogoutSyncHandler: PreLogoutSyncHandler | null = null;

export function registerPreLogoutSyncHandler(handler: PreLogoutSyncHandler) {
  preLogoutSyncHandler = handler;
}

async function pullRemoteStateDirectly(): Promise<{
  ok: boolean;
  permissionDenied?: boolean;
  quotaExceeded?: boolean;
  error?: string;
}> {
  const state = Database.getState();
  const matriz = state.companies?.find((c) => c.type === 'matriz') || state.companies?.[0];
  const targetCompId = matriz?.id || 'comp-matriz';
  const docPath = `erp_sync/${targetCompId}`;

  try {
    const docRef = doc(db, 'erp_sync', targetCompId);
    let snap;
    try {
      snap = await withTimeout(
        getDocFromServer(docRef),
        12000,
        `Tempo esgotado ao consultar sincronização (${docPath}) no servidor Firestore.`
      );
    } catch (serverErr) {
      if (isFirestorePermissionError(serverErr) || isFirestoreQuotaError(serverErr)) {
        throw serverErr;
      }
      snap = await withTimeout(
        getDoc(docRef),
        8000,
        `Tempo esgotado ao consultar sincronização (${docPath}) no cache Firestore.`
      );
    }

    if (snap.exists()) {
      const data = snap.data();
      if (data && data.state) {
        if (remotePullObserver) {
          remotePullObserver(
            data.state as DatabaseState,
            data.registeredCompanyIds && typeof data.registeredCompanyIds === 'object'
              ? (data.registeredCompanyIds as Record<string, boolean>)
              : null,
            {
              version: typeof data.version === 'number' ? data.version : undefined,
              updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : undefined,
            }
          );
        }
        Database.reconcileWithRemote(data.state as DatabaseState, data.updatedAt);
        return { ok: true };
      }
    }
    return { ok: false };
  } catch (err) {
    const permissionDenied = isFirestorePermissionError(err);
    const quotaExceeded = isFirestoreQuotaError(err);
    console.warn(`Aviso ao consultar sincronização (${docPath}) no Firestore:`, err);
    return {
      ok: false,
      permissionDenied,
      quotaExceeded,
      error: err instanceof Error ? err.message : String(err || ''),
    };
  }
}

export type UserProvisioningErrorCode =
  | 'PERMISSION_DENIED'
  | 'QUOTA_EXCEEDED'
  | 'TIMEOUT_INCONCLUSIVE'
  | 'UNAVAILABLE'
  | 'IDENTITY_MISMATCH'
  | 'EXISTING_ACCOUNT_CONFLICT'
  | 'WRITE_FAILED';

export class UserProvisioningError extends Error {
  readonly code: UserProvisioningErrorCode;
  readonly uid?: string;
  readonly authEmail?: string;
  readonly existingDocEmail?: string;

  constructor(
    code: UserProvisioningErrorCode,
    message: string,
    details?: { uid?: string; authEmail?: string; existingDocEmail?: string }
  ) {
    super(message);
    this.name = 'UserProvisioningError';
    this.code = code;
    this.uid = details?.uid;
    this.authEmail = details?.authEmail;
    this.existingDocEmail = details?.existingDocEmail;
  }
}

export interface UserProfileDocIO {
  getDocFromServer: (uid: string) => Promise<{ exists: boolean; data?: Partial<UserProfileDoc> }>;
  setDocMerge: (uid: string, payload: UserProfileDoc) => Promise<void>;
}

export interface WriteAndVerifyUserProfileParams {
  uid: string;
  user: User;
  canonicalEmail: string;
  mode: 'new_account' | 'reused_or_pending_uid' | 'repair' | 'update_existing';
  expectedCompanyId: string;
  accountCreationTimeMs?: number;
  nowMs?: number;
  io?: UserProfileDocIO;
  writeTimeoutMs?: number;
  verifyTimeoutMs?: number;
  preReadTimeoutMs?: number;
}

export interface WriteAndVerifyUserProfileResult {
  uid: string;
  profile: UserProfileDoc;
  action: 'written' | 'already_synced' | 'confirmed_after_timeout';
  writesPerformed: number;
  verificationsPerformed: number;
}

const PROVISION_WRITE_TIMEOUT_MARKER = '__ERP_PROVISION_WRITE_TIMEOUT__';
const PROVISION_VERIFY_TIMEOUT_MARKER = '__ERP_PROVISION_VERIFY_TIMEOUT__';
const PROVISION_PREREAD_TIMEOUT_MARKER = '__ERP_PROVISION_PREREAD_TIMEOUT__';
const RECENT_AUTH_CREATION_WINDOW_MS = 10 * 60 * 1000;

function normalizeEmailValue(email?: string | null): string {
  return (email || '').trim().toLowerCase();
}

export function hasEmailIdentityMismatch(
  existingData: Partial<UserProfileDoc> | null | undefined,
  expectedEmail: string
): { mismatch: boolean; existingEmail: string; expectedEmail: string } {
  const existingEmail = normalizeEmailValue(existingData?.email);
  const cleanExpected = normalizeEmailValue(expectedEmail);
  if (existingEmail && cleanExpected && existingEmail !== cleanExpected) {
    return { mismatch: true, existingEmail, expectedEmail: cleanExpected };
  }
  return { mismatch: false, existingEmail, expectedEmail: cleanExpected };
}

export function matchesExpectedUserProfile(
  existingData: Partial<UserProfileDoc> | null | undefined,
  expected: UserProfileDoc
): boolean {
  if (!existingData) return false;
  const existingUid = (existingData.uid || '').trim();
  const existingEmail = normalizeEmailValue(existingData.email);
  const expectedEmail = normalizeEmailValue(expected.email);
  const existingName = (existingData.name || '').trim();
  const existingCompanyId = (existingData.companyId || '').trim();
  const existingDefaultCompanyId = resolveUserDefaultCompanyId(existingData);
  const expectedDefaultCompanyId = resolveUserDefaultCompanyId(expected);

  const visibilityMatches =
    !expected.interfaceVisibility ||
    (Boolean(existingData.interfaceVisibility?.showDashboardButton) ===
      Boolean(expected.interfaceVisibility.showDashboardButton) &&
      Boolean(existingData.interfaceVisibility?.canViewEstimatedNetProfit) ===
        Boolean(expected.interfaceVisibility.canViewEstimatedNetProfit) &&
      existingData.interfaceVisibility !== undefined);

  return (
    existingUid === expected.uid.trim() &&
    existingEmail.length > 0 &&
    existingEmail === expectedEmail &&
    existingName === expected.name.trim() &&
    existingData.role === expected.role &&
    existingCompanyId === expected.companyId.trim() &&
    existingDefaultCompanyId === expectedDefaultCompanyId &&
    existingData.status === expected.status &&
    visibilityMatches
  );
}

function isTimeoutErrorLike(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    code === 'deadline-exceeded' ||
    msg.includes(PROVISION_WRITE_TIMEOUT_MARKER.toLowerCase()) ||
    msg.includes(PROVISION_VERIFY_TIMEOUT_MARKER.toLowerCase()) ||
    msg.includes(PROVISION_PREREAD_TIMEOUT_MARKER.toLowerCase()) ||
    msg.includes('tempo esgotado') ||
    msg.includes('demorou para responder') ||
    msg.includes('timeout')
  );
}

function isUnavailableErrorLike(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return (
    code === 'unavailable' ||
    code === 'aborted' ||
    code === 'cancelled' ||
    msg.includes('unavailable') ||
    msg.includes('client is offline') ||
    msg.includes('network') ||
    msg.includes('failed to fetch')
  );
}

function isUnauthenticatedErrorLike(err: unknown): boolean {
  const code = String((err as any)?.code || '').toLowerCase();
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();
  return code === 'unauthenticated' || msg.includes('unauthenticated');
}

export function classifyUserProvisioningError(
  err: unknown,
  context: {
    email: string;
    uid: string;
    timedOutInconclusive?: boolean;
  }
): UserProvisioningError {
  if (err instanceof UserProvisioningError) {
    return err;
  }

  const cleanEmail = normalizeEmailValue(context.email);
  const cleanUid = context.uid.trim();
  const rawCode = String((err as any)?.code || '').toLowerCase();
  const rawMsg = err instanceof Error ? err.message : String(err || '');

  if (isFirestorePermissionError(err) || isUnauthenticatedErrorLike(err)) {
    return new UserProvisioningError(
      'PERMISSION_DENIED',
      isUnauthenticatedErrorLike(err)
        ? `Sessão do Firebase Authentication expirada ou não autenticada ao gravar /users/${cleanUid}. Faça login novamente com ${MASTER_ADMIN_EMAIL}.`
        : `Permissão negada pelo Firestore ao gravar /users/${cleanUid} (${cleanEmail}). Verifique as regras de segurança publicadas e confirme se o Administrador Master está autenticado.`,
      { uid: cleanUid, authEmail: cleanEmail }
    );
  }

  if (isFirestoreQuotaError(err)) {
    return new UserProvisioningError(
      'QUOTA_EXCEEDED',
      `Conta autenticada no Firebase (${cleanEmail}, UID: ${cleanUid}), mas a cota diária gratuita de gravações do Firestore foi atingida. A cota reinicia à meia-noite (horário do Pacífico) ou ao atualizar o plano no Console do Firebase.`,
      { uid: cleanUid, authEmail: cleanEmail }
    );
  }

  if (context.timedOutInconclusive || isTimeoutErrorLike(err)) {
    return new UserProvisioningError(
      'TIMEOUT_INCONCLUSIVE',
      `A conta no Firebase Authentication foi vinculada (${cleanEmail}, UID: ${cleanUid}), mas a confirmação da gravação de /users/${cleanUid} no Firestore excedeu o tempo limite e o estado atual é inconclusivo (a gravação original pode ainda estar sendo processada). Nenhuma conta duplicada foi criada e nenhum dado foi sobrescrito. Aguarde alguns segundos e clique novamente em salvar para verificar se a gravação foi concluída.`,
      { uid: cleanUid, authEmail: cleanEmail }
    );
  }

  if (isUnavailableErrorLike(err)) {
    return new UserProvisioningError(
      'UNAVAILABLE',
      `Serviço do Firestore temporariamente indisponível ou sem conexão ao gravar /users/${cleanUid} (${cleanEmail}). Nenhuma conta duplicada será criada; verifique a conexão e tente novamente.`,
      { uid: cleanUid, authEmail: cleanEmail }
    );
  }

  const detailSuffix = rawCode || rawMsg ? ` (${rawCode || rawMsg})` : '';
  return new UserProvisioningError(
    'WRITE_FAILED',
    `Falha ao gravar o perfil /users/${cleanUid} (${cleanEmail}) no Firestore${detailSuffix}.`,
    { uid: cleanUid, authEmail: cleanEmail }
  );
}

const defaultUserProfileDocIO: UserProfileDocIO = {
  async getDocFromServer(uid: string) {
    const snap = await getDocFromServer(doc(db, 'users', uid));
    return {
      exists: snap.exists(),
      data: snap.exists() ? (snap.data() as Partial<UserProfileDoc>) : undefined,
    };
  },
  async setDocMerge(uid: string, payload: UserProfileDoc) {
    await setDoc(doc(db, 'users', uid), payload, { merge: true });
  },
};

export async function writeAndVerifyUserProfileDoc(
  params: WriteAndVerifyUserProfileParams
): Promise<WriteAndVerifyUserProfileResult> {
  const io = params.io || defaultUserProfileDocIO;
  const cleanUid = params.uid.trim();
  const canonicalEmail = normalizeEmailValue(params.canonicalEmail);
  const writeTimeoutMs = params.writeTimeoutMs ?? 15000;
  const verifyTimeoutMs = params.verifyTimeoutMs ?? 8000;
  const preReadTimeoutMs = params.preReadTimeoutMs ?? 6000;

  let existingCreatedAt: string | undefined;
  let writesPerformed = 0;
  let verificationsPerformed = 0;

  const userForPayload: User = {
    ...params.user,
    email: canonicalEmail,
    companyId: params.expectedCompanyId,
    defaultCompanyId: params.expectedCompanyId,
    firebaseUid: cleanUid,
  };

  // Quando o UID já existia ou está sendo reparado/atualizado, inspeciona o documento no servidor ANTES de qualquer gravação
  if (params.mode !== 'new_account') {
    let preRead: { exists: boolean; data?: Partial<UserProfileDoc> };
    try {
      verificationsPerformed += 1;
      preRead = await withTimeout(
        io.getDocFromServer(cleanUid),
        preReadTimeoutMs,
        PROVISION_PREREAD_TIMEOUT_MARKER
      );
    } catch (preReadErr) {
      if (isFirestorePermissionError(preReadErr) || isUnauthenticatedErrorLike(preReadErr) || isFirestoreQuotaError(preReadErr)) {
        throw classifyUserProvisioningError(preReadErr, { email: canonicalEmail, uid: cleanUid });
      }
      if (isTimeoutErrorLike(preReadErr)) {
        throw classifyUserProvisioningError(preReadErr, {
          email: canonicalEmail,
          uid: cleanUid,
          timedOutInconclusive: true,
        });
      }
      throw classifyUserProvisioningError(preReadErr, { email: canonicalEmail, uid: cleanUid });
    }

    if (preRead.exists && preRead.data) {
      const existingData = preRead.data;

      // Garantia absoluta: nunca atualizar automaticamente o e-mail de um documento /users/{uid} existente
      const emailCheck = hasEmailIdentityMismatch(existingData, canonicalEmail);
      if (emailCheck.mismatch) {
        throw new UserProvisioningError(
          'IDENTITY_MISMATCH',
          `Divergência de e-mail detectada para o UID ${cleanUid}: o documento /users/${cleanUid} no Firestore já está registrado com o e-mail "${emailCheck.existingEmail}", diferente do e-mail informado ("${emailCheck.expectedEmail}"). Para preservar a identidade da conta, o e-mail não foi alterado automaticamente.`,
          {
            uid: cleanUid,
            authEmail: canonicalEmail,
            existingDocEmail: emailCheck.existingEmail,
          }
        );
      }

      if (typeof existingData.createdAt === 'string' && existingData.createdAt.trim().length > 0) {
        existingCreatedAt = existingData.createdAt.trim();
      }

      const expectedPayload = buildUserProfilePayload(
        cleanUid,
        userForPayload,
        canonicalEmail,
        existingCreatedAt
      );

      // Se o documento no servidor já estiver completamente correto e compatível, conclui sem regravar (0 sobrescritas)
      if (matchesExpectedUserProfile(existingData, expectedPayload)) {
        return {
          uid: cleanUid,
          profile: {
            ...expectedPayload,
            createdAt: existingCreatedAt || expectedPayload.createdAt,
            updatedAt: existingData.updatedAt || expectedPayload.updatedAt,
          },
          action: 'already_synced',
          writesPerformed,
          verificationsPerformed,
        };
      }

      // Em modo de provisionamento de conta existente/reutilizada, NUNCA sobrescrever documento divergente de outro vínculo/empresa
      if (params.mode === 'reused_or_pending_uid') {
        const existingCompany = resolveUserDefaultCompanyId(existingData) || 'não informada';
        throw new UserProvisioningError(
          'EXISTING_ACCOUNT_CONFLICT',
          `O documento /users/${cleanUid} (${canonicalEmail}) já existe no Firestore com dados diferentes (Empresa: ${existingCompany}, Perfil: ${existingData.role || 'indefinido'}, Status: ${existingData.status || 'indefinido'}). Nenhuma sobrescrita foi realizada. Revise o cadastro existente ou utilize "Reparar Vínculo" conscientemente.`,
          { uid: cleanUid, authEmail: canonicalEmail, existingDocEmail: existingData.email }
        );
      }
    } else if (params.mode === 'reused_or_pending_uid' && typeof params.accountCreationTimeMs === 'number' && !Number.isNaN(params.accountCreationTimeMs)) {
      // Conta já existia no Firebase Auth sem documento /users/{uid}: não associar contas antigas automaticamente sem confirmação explícita
      const nowMs = params.nowMs ?? Date.now();
      const accountAgeMs = nowMs - params.accountCreationTimeMs;
      if (accountAgeMs > RECENT_AUTH_CREATION_WINDOW_MS) {
        throw new UserProvisioningError(
          'EXISTING_ACCOUNT_CONFLICT',
          `A conta Google "${canonicalEmail}" (UID: ${cleanUid}) já existia previamente no Firebase Authentication sem documento /users/${cleanUid}. Por segurança, o sistema não associa contas pré-existentes automaticamente a uma empresa. Utilize "Reparar Vínculo" para confirmar conscientemente a vinculação.`,
          { uid: cleanUid, authEmail: canonicalEmail }
        );
      }
    }
  }

  const profilePayload = buildUserProfilePayload(
    cleanUid,
    userForPayload,
    canonicalEmail,
    existingCreatedAt
  );

  try {
    writesPerformed += 1;
    await withTimeout(
      io.setDocMerge(cleanUid, profilePayload),
      writeTimeoutMs,
      PROVISION_WRITE_TIMEOUT_MARKER
    );
    return {
      uid: cleanUid,
      profile: profilePayload,
      action: 'written',
      writesPerformed,
      verificationsPerformed,
    };
  } catch (writeErr) {
    // Erros definitivos (permissão, sessão expirada, cota) nunca devem ser mascarados por verificação pós-timeout
    if (
      isFirestorePermissionError(writeErr) ||
      isUnauthenticatedErrorLike(writeErr) ||
      isFirestoreQuotaError(writeErr)
    ) {
      throw classifyUserProvisioningError(writeErr, { email: canonicalEmail, uid: cleanUid });
    }

    // Em timeout ou incerteza transitória na confirmação da gravação, executa 1 única leitura no servidor usando o mesmo UID
    if (isTimeoutErrorLike(writeErr) || isUnavailableErrorLike(writeErr)) {
      try {
        verificationsPerformed += 1;
        const postCheck = await withTimeout(
          io.getDocFromServer(cleanUid),
          verifyTimeoutMs,
          PROVISION_VERIFY_TIMEOUT_MARKER
        );

        if (postCheck.exists && postCheck.data) {
          const serverData = postCheck.data;
          const emailCheck = hasEmailIdentityMismatch(serverData, canonicalEmail);
          if (emailCheck.mismatch) {
            throw new UserProvisioningError(
              'IDENTITY_MISMATCH',
              `Divergência de e-mail detectada após verificação de /users/${cleanUid}: o servidor possui "${emailCheck.existingEmail}", diferente de "${emailCheck.expectedEmail}". O e-mail original foi preservado sem sobrescrita.`,
              {
                uid: cleanUid,
                authEmail: canonicalEmail,
                existingDocEmail: emailCheck.existingEmail,
              }
            );
          }

          if (matchesExpectedUserProfile(serverData, profilePayload)) {
            return {
              uid: cleanUid,
              profile: {
                ...profilePayload,
                createdAt: serverData.createdAt || profilePayload.createdAt,
                updatedAt: serverData.updatedAt || profilePayload.updatedAt,
              },
              action: 'confirmed_after_timeout',
              writesPerformed,
              verificationsPerformed,
            };
          }

          throw new UserProvisioningError(
            'EXISTING_ACCOUNT_CONFLICT',
            `O documento /users/${cleanUid} existe no servidor Firestore, mas seus dados atuais divergem do cadastro solicitado. Nenhuma sobrescrita automática foi realizada.`,
            {
              uid: cleanUid,
              authEmail: canonicalEmail,
              existingDocEmail: serverData.email,
            }
          );
        }

        // Documento não encontrado logo após timeout: gravação original pode ainda estar sendo processada — estado inconclusivo seguro (sem regravação)
        if (isTimeoutErrorLike(writeErr)) {
          throw classifyUserProvisioningError(writeErr, {
            email: canonicalEmail,
            uid: cleanUid,
            timedOutInconclusive: true,
          });
        }
        throw classifyUserProvisioningError(writeErr, { email: canonicalEmail, uid: cleanUid });
      } catch (verifyErr) {
        if (verifyErr instanceof UserProvisioningError) {
          throw verifyErr;
        }
        if (
          isFirestorePermissionError(verifyErr) ||
          isUnauthenticatedErrorLike(verifyErr) ||
          isFirestoreQuotaError(verifyErr)
        ) {
          throw classifyUserProvisioningError(verifyErr, { email: canonicalEmail, uid: cleanUid });
        }
        throw classifyUserProvisioningError(writeErr, {
          email: canonicalEmail,
          uid: cleanUid,
          timedOutInconclusive: isTimeoutErrorLike(writeErr) || isTimeoutErrorLike(verifyErr),
        });
      }
    }

    throw classifyUserProvisioningError(writeErr, { email: canonicalEmail, uid: cleanUid });
  }
}

function createIsolatedSecondaryAuth(prefix: string): { secondaryApp: FirebaseApp; secondaryAuth: Auth } {
  const uniqueName = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const secondaryApp = initializeApp(firebaseConfig, uniqueName);
  const secondaryAuth = initializeAuth(secondaryApp, {
    persistence: inMemoryPersistence,
  });
  return { secondaryApp, secondaryAuth };
}

async function cleanupSecondaryAppSafely(
  secondaryApp: FirebaseApp | null,
  secondaryAuth: Auth | null
): Promise<void> {
  if (!secondaryApp) return;
  try {
    if (secondaryAuth) {
      await withTimeout(signOut(secondaryAuth), 2000, 'Timeout signOut app secundária').catch(() => {});
    }
  } finally {
    await withTimeout(deleteApp(secondaryApp), 2500, 'Timeout deleteApp app secundária').catch(() => {});
  }
}

/**
 * Executa operação em instância secundária de Firebase Authentication estritamente isolada
 * em memória (inMemoryPersistence), garantindo encerramento (signOut + deleteApp) e preservação
 * intacta da sessão principal do Administrador Master.
 */
export async function withIsolatedSecondaryAuth<T>(
  prefix: string,
  operation: (secondaryAuth: Auth) => Promise<T>
): Promise<T> {
  const primaryUidBefore = auth.currentUser?.uid || null;
  const primaryEmailBefore = normalizeEmailValue(auth.currentUser?.email);

  let secondaryApp: FirebaseApp | null = null;
  let secondaryAuth: Auth | null = null;
  try {
    const isolated = createIsolatedSecondaryAuth(prefix);
    secondaryApp = isolated.secondaryApp;
    secondaryAuth = isolated.secondaryAuth;
    return await operation(secondaryAuth);
  } finally {
    await cleanupSecondaryAppSafely(secondaryApp, secondaryAuth);
    const primaryUidAfter = auth.currentUser?.uid || null;
    const primaryEmailAfter = normalizeEmailValue(auth.currentUser?.email);
    if (primaryUidBefore && (primaryUidAfter !== primaryUidBefore || primaryEmailAfter !== primaryEmailBefore)) {
      console.error(
        'Alerta de segurança: alteração inesperada na sessão principal após uso da instância secundária de autenticação.'
      );
    }
  }
}

/**
 * Lista todos os documentos da coleção /users no Firestore (exclusivo do Administrador Master)
 * para diagnosticar perfis incompletos, divergências de companyId ou vínculos pendentes.
 */
export async function listFirestoreUserProfiles(): Promise<UserProfileDoc[]> {
  if (!auth.currentUser) {
    throw new Error('Sessão do Firebase Authentication não encontrada.');
  }
  const currentAuthEmail = (auth.currentUser.email || '').trim().toLowerCase();
  if (currentAuthEmail !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    throw new Error(
      `Apenas o Administrador Master (${MASTER_ADMIN_EMAIL}) pode listar os perfis /users no Firestore.`
    );
  }

  try {
    const snap = await withTimeout(
      getDocs(collection(db, 'users')),
      12000,
      'Tempo esgotado ao consultar os perfis de usuários no Firestore.'
    );
    return snap.docs.map((docSnap) => {
      const data = docSnap.data() as Partial<UserProfileDoc>;
      const resolvedDefault = (data.defaultCompanyId || data.companyId || '').trim();
      return {
        uid: data.uid || docSnap.id,
        erpUserId: data.erpUserId,
        name: data.name || '',
        login: data.login || '',
        email: data.email || '',
        role: (data.role || 'balconista') as UserRole,
        companyId: data.companyId || resolvedDefault,
        defaultCompanyId: resolvedDefault || undefined,
        status: (data.status || 'inativo') as 'ativo' | 'inativo',
        phone: data.phone,
        createdAt: data.createdAt || '',
        updatedAt: data.updatedAt,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'users');
  }
}

/**
 * Repara ou completa o documento /users/{uid} no Firestore para uma conta JÁ EXISTENTE
 * no Firebase Authentication — NUNCA chama createUserWithEmailAndPassword (zero duplicação)
 * e nunca sobrescreve automaticamente o e-mail de um documento existente em caso de divergência.
 */
export async function repairExistingUserFirestoreProfile(params: {
  user: User;
  targetCompanyId: string;
  existingUid?: string;
  existingPassword?: string;
}): Promise<{ uid: string; profile: UserProfileDoc }> {
  if (!auth.currentUser) {
    throw new Error('Sessão do Firebase Authentication não encontrada. Faça login novamente com romeujr.suporte@gmail.com.');
  }
  const currentAuthEmail = (auth.currentUser.email || '').trim().toLowerCase();
  if (currentAuthEmail !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    throw new Error(
      `Apenas o Administrador Master (${MASTER_ADMIN_EMAIL}) pode reparar vínculos de usuários no Firestore.`
    );
  }

  const validCompanyId = assertActiveRegisteredCompany(params.targetCompanyId);
  let canonicalEmail = resolveUserFirebaseEmail(params.user.email || params.user.login, params.user);
  let resolvedUid = (params.existingUid || params.user.firebaseUid || '').trim();

  // Se o UID não foi fornecido, valida via login em app secundária isolada em memória (SEM criar nova conta)
  if (!resolvedUid) {
    const cleanPass = (params.existingPassword || '').trim();
    if (!cleanPass) {
      throw new Error(
        'Informe o UID existente do usuário (Firebase Authentication) ou a senha atual da conta já cadastrada para localizar o UID sem criar conta duplicada.'
      );
    }
    if (!isValidGoogleAccountEmail(canonicalEmail) && canonicalEmail.toLowerCase() !== MASTER_ADMIN_EMAIL.toLowerCase()) {
      throw new Error('E-mail Google inválido para localizar a conta existente no Firebase Authentication.');
    }

    try {
      const authIdentity = await withIsolatedSecondaryAuth('erp-user-repair', async (secondaryAuth) => {
        const cred = await withTimeout(
          signInWithEmailAndPassword(
            secondaryAuth,
            canonicalEmail,
            formatFirebaseAuthPassword(cleanPass)
          ),
          15000,
          'Tempo esgotado ao validar a conta existente no Firebase Authentication.'
        );
        if (!cred.user?.uid) {
          throw new Error('Não foi possível obter o UID da conta existente no Firebase Authentication.');
        }
        return {
          uid: cred.user.uid,
          email: normalizeEmailValue(cred.user.email) || canonicalEmail,
        };
      });
      resolvedUid = authIdentity.uid;
      canonicalEmail = authIdentity.email;
    } catch (authErr: any) {
      const code = authErr?.code || '';
      if (code === 'auth/user-not-found') {
        throw new Error(
          `Nenhuma conta existente foi encontrada no Firebase Authentication para "${canonicalEmail}". Use "Editar Usuário" para provisionar uma nova conta.`
        );
      }
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        throw new Error(
          `Senha incorreta para a conta existente "${canonicalEmail}". Informe a senha atual dessa conta ou cole diretamente o UID do Firebase Authentication.`
        );
      }
      if (code === 'auth/network-request-failed') {
        throw new Error('Falha de conexão com o Firebase Authentication. Verifique sua internet e tente novamente.');
      }
      throw new Error(authErr?.message || 'Não foi possível localizar a conta existente no Firebase Authentication.');
    }
  }

  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(resolvedUid)) {
    throw new Error('O UID informado possui formato inválido. Copie exatamente o UID do Firebase Authentication.');
  }

  const result = await writeAndVerifyUserProfileDoc({
    uid: resolvedUid,
    user: params.user,
    canonicalEmail,
    mode: 'repair',
    expectedCompanyId: validCompanyId,
  });

  return { uid: result.uid, profile: result.profile };
}

/**
 * Provisiona uma conta real no Firebase Authentication e documento /users/{uid} via app secundária
 * isolada em memória (inMemoryPersistence), sem interferir no IndexedDB nem encerrar a sessão atual
 * do Administrador Master (romeujr.suporte@gmail.com).
 */
export async function provisionFirebaseAuthForUser(
  user: User,
  rawPassword: string,
  options?: { knownProvisionedUid?: string }
): Promise<string> {
  if (!auth.currentUser) {
    throw new Error('Sessão do Firebase Authentication não encontrada. Faça login novamente com romeujr.suporte@gmail.com.');
  }

  const currentAuthEmail = (auth.currentUser.email || '').trim().toLowerCase();
  if (currentAuthEmail !== MASTER_ADMIN_EMAIL.toLowerCase()) {
    throw new Error(
      `Apenas o Administrador Master (${MASTER_ADMIN_EMAIL}) pode criar novos usuários no Firebase Authentication.`
    );
  }

  const validCompanyId = assertActiveRegisteredCompany(resolveUserDefaultCompanyId(user));

  const fbEmail = normalizeEmailValue(user.email);
  if (!isValidGoogleAccountEmail(fbEmail)) {
    throw new Error(
      'Informe uma conta Google válida (@gmail.com ou @googlemail.com) para criar o acesso no Firebase Authentication.'
    );
  }

  const preKnownUid = (options?.knownProvisionedUid || user.firebaseUid || '').trim();
  const hasPreKnownUid = /^[a-zA-Z0-9_-]{4,128}$/.test(preKnownUid);

  const fbPassword = (rawPassword || '').trim();
  if (!hasPreKnownUid && fbPassword.length < 6) {
    throw new Error('A senha inicial deve possuir no mínimo 6 caracteres para criação no Firebase Authentication.');
  }

  let uid = preKnownUid;
  let canonicalEmail = fbEmail;
  let reusedExistingAccount = hasPreKnownUid;
  let accountCreationTimeMs: number | undefined;

  // Se o UID já foi criado/informado (ex.: retentativa após TIMEOUT_INCONCLUSIVE ou usuário já vinculado),
  // NUNCA chama createUserWithEmailAndPassword — evita duplicação no Authentication.
  if (!hasPreKnownUid) {
    const authResult = await withIsolatedSecondaryAuth('erp-user-provisioner', async (secondaryAuth) => {
      try {
        const cred = await withTimeout(
          createUserWithEmailAndPassword(secondaryAuth, fbEmail, fbPassword),
          15000,
          'Tempo esgotado ao criar conta no Firebase Authentication. Verifique sua conexão e tente novamente.'
        );
        if (!cred.user?.uid) {
          throw new Error('O Firebase Authentication não retornou o UID do novo usuário.');
        }
        // Atualização do displayName em modo best-effort (apenas para conta recém-criada)
        await withTimeout(
          updateProfile(cred.user, { displayName: user.name }),
          4000,
          'Timeout updateProfile'
        ).catch(() => {});
        return {
          uid: cred.user.uid,
          email: normalizeEmailValue(cred.user.email) || fbEmail,
          reused: false,
          creationTimeMs: cred.user.metadata?.creationTime
            ? Date.parse(cred.user.metadata.creationTime)
            : Date.now(),
        };
      } catch (authErr: any) {
        const code = authErr?.code || '';
        if (code === 'auth/email-already-in-use') {
          // O erro auth/email-already-in-use NÃO fornece o UID.
          // Autentica na instância isolada apenas com prova de credencial para inspecionar /users/{uid} com segurança,
          // sem alterar displayName e sem associar contas pré-existentes sem validação.
          try {
            const existingCred = await withTimeout(
              signInWithEmailAndPassword(secondaryAuth, fbEmail, fbPassword),
              15000,
              'Tempo esgotado ao verificar conta existente no Firebase Authentication.'
            );
            if (!existingCred.user?.uid) {
              throw new UserProvisioningError(
                'EXISTING_ACCOUNT_CONFLICT',
                `A conta Google "${fbEmail}" já está cadastrada no Firebase Authentication e não foi possível confirmar o UID com segurança. Utilize "Reparar Vínculo" informando o UID oficial.`
              );
            }
            const parsedCreation = existingCred.user.metadata?.creationTime
              ? Date.parse(existingCred.user.metadata.creationTime)
              : undefined;
            return {
              uid: existingCred.user.uid,
              email: normalizeEmailValue(existingCred.user.email) || fbEmail,
              reused: true,
              creationTimeMs: typeof parsedCreation === 'number' && !Number.isNaN(parsedCreation)
                ? parsedCreation
                : undefined,
            };
          } catch (signInErr) {
            if (signInErr instanceof UserProvisioningError) {
              throw signInErr;
            }
            throw new UserProvisioningError(
              'EXISTING_ACCOUNT_CONFLICT',
              `A conta Google "${fbEmail}" já está cadastrada no Firebase Authentication. Como não foi possível confirmar as credenciais da conta existente, nenhuma associação automática foi feita. Confira a conta no Firebase e utilize "Reparar Vínculo" com o UID oficial caso deseje vinculá-la conscientemente.`
            );
          }
        } else if (code === 'auth/invalid-email') {
          throw new Error('O endereço de e-mail Google informado é inválido.');
        } else if (code === 'auth/weak-password') {
          throw new Error('A senha informada é muito fraca. Utilize no mínimo 6 caracteres.');
        } else if (code === 'auth/operation-not-allowed') {
          throw new Error('O provedor E-mail/Senha não está habilitado no Firebase Authentication deste projeto.');
        } else if (code === 'auth/network-request-failed') {
          throw new Error('Falha de conexão com o Firebase Authentication. Verifique sua internet e tente novamente.');
        } else {
          throw new Error(authErr?.message || 'Erro ao criar usuário no Firebase Authentication.');
        }
      }
    });

    uid = authResult.uid;
    canonicalEmail = authResult.email;
    reusedExistingAccount = authResult.reused;
    accountCreationTimeMs = authResult.creationTimeMs;
  }

  const writeResult = await writeAndVerifyUserProfileDoc({
    uid,
    user,
    canonicalEmail,
    mode: reusedExistingAccount ? 'reused_or_pending_uid' : 'new_account',
    expectedCompanyId: validCompanyId,
    accountCreationTimeMs: hasPreKnownUid ? undefined : accountCreationTimeMs,
  });

  return writeResult.uid;
}

/**
 * Atualiza status, nome, empresa de vinculação ou papel RBAC do documento /users/{uid}
 * quando alterado pelo Admin Master em Configurações, preservando sempre o e-mail original
 * da conta em caso de divergência e validando a gravação após eventual timeout.
 */
export async function syncUserProfileStatusRoleInFirestore(user: User): Promise<void> {
  if (!auth.currentUser) {
    throw new Error('Sessão Firebase não autenticada para atualizar o perfil no Firestore.');
  }
  const targetUid = user.firebaseUid || (user.id === 'usr-admin' ? auth.currentUser.uid : undefined);
  if (!targetUid) return;

  const validCompanyId = assertActiveRegisteredCompany(resolveUserDefaultCompanyId(user));
  const fbEmail = resolveUserFirebaseEmail(user.email || user.login, user);

  await writeAndVerifyUserProfileDoc({
    uid: targetUid,
    user,
    canonicalEmail: fbEmail,
    mode: 'update_existing',
    expectedCompanyId: validCompanyId,
  });
}

/**
 * Atualiza a senha do usuário atualmente logado no Firebase Authentication
 */
export async function updateFirebaseAuthPassword(newRawPassword: string): Promise<boolean> {
  if (!auth.currentUser) return false;
  try {
    await updatePassword(auth.currentUser, formatFirebaseAuthPassword(newRawPassword));
    return true;
  } catch (err: any) {
    console.warn('Firebase Auth: aviso ao atualizar senha na nuvem:', err?.message || err);
    return false;
  }
}

/**
 * Solicita o envio do link oficial de redefinição de senha exclusivamente via Firebase Authentication.
 * Não consulta nem altera senhas em Firestore, localStorage ou state.users, e não cria novos usuários.
 */
export async function requestFirebasePasswordReset(emailInput: string): Promise<string> {
  const cleanEmail = emailInput.trim().toLowerCase();

  if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    throw new Error('Informe um endereço de e-mail válido para solicitar a recuperação de senha.');
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('Sem conexão com a internet. Conecte-se para solicitar a redefinição de senha.');
  }

  try {
    auth.languageCode = 'pt';
    await sendPasswordResetEmail(auth, cleanEmail);
    return cleanEmail;
  } catch (err: any) {
    const code = err?.code || '';
    if (code === 'auth/user-not-found') {
      // Evita enumeração de contas e não cria usuário automaticamente
      return cleanEmail;
    }
    if (code === 'auth/invalid-email') {
      throw new Error('O endereço de e-mail informado é inválido.');
    }
    if (code === 'auth/too-many-requests') {
      throw new Error('Muitas solicitações seguidas. Aguarde alguns instantes antes de tentar novamente.');
    }
    if (code === 'auth/network-request-failed') {
      throw new Error('Falha de conexão ao contatar o Firebase Authentication. Verifique sua internet e tente novamente.');
    }
    throw new Error(err?.message || 'Não foi possível solicitar o e-mail de recuperação de senha.');
  }
}

/**
 * Autentica o usuário pelo seu Login (@login) ou E-mail e Senha criados.
 * Autentica no Firebase Auth, sincroniza com o Cloud Firestore e valida permissões/status.
 */
export async function loginWithSystemCredentials(
  loginOrEmail: string,
  passwordInput: string,
  rememberMe: boolean = true
): Promise<User> {
  const cleanIdentifier = loginOrEmail.trim().toLowerCase().replace(/^@/, '');
  const cleanPassword = passwordInput.trim();

  if (!cleanIdentifier) {
    throw new Error('Informe seu usuário ou e-mail de acesso.');
  }
  if (!cleanPassword) {
    throw new Error('Informe sua senha de acesso.');
  }

  // Carrega o estado local do Database
  const state = Database.getState();
  if (!state.users || state.users.length === 0) {
    Database.load();
  }

  const localUsers = Database.getState().users;
  let localMatchedUser = localUsers.find((u) => {
    const userLogin = (u.login || '').trim().toLowerCase().replace(/^@/, '');
    const userEmail = (u.email || '').trim().toLowerCase();
    return userLogin === cleanIdentifier || userEmail === cleanIdentifier;
  });

  const isMasterIdentifier =
    cleanIdentifier === 'admin' || cleanIdentifier === MASTER_ADMIN_EMAIL.toLowerCase();

  // Se o usuário existe localmente com status inativo, bloqueia antes mesmo da rede
  if (localMatchedUser && localMatchedUser.status === 'inativo') {
    throw new Error(`O usuário @${localMatchedUser.login} está desativado pelo administrador.`);
  }

  const fbEmail = resolveUserFirebaseEmail(cleanIdentifier, localMatchedUser);
  const fbPassword = formatFirebaseAuthPassword(cleanPassword);

  let firebaseSignedIn = false;
  let isNetworkOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

  if (!isNetworkOffline) {
    try {
      await withTimeout(
        signInWithEmailAndPassword(auth, fbEmail, fbPassword),
        15000,
        'Tempo esgotado ao autenticar no Firebase Authentication. Verifique sua conexão e tente novamente.'
      );
      firebaseSignedIn = true;
    } catch (authErr: any) {
      const code = authErr?.code || '';

      if (code === 'auth/network-request-failed') {
        isNetworkOffline = true;
      } else if (
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password'
      ) {
        throw new Error('Usuário ou senha incorretos.');
      } else if (code === 'auth/too-many-requests') {
        throw new Error('Muitas tentativas de login. Aguarde alguns instantes e tente novamente.');
      } else {
        throw new Error(authErr?.message || 'Falha ao autenticar no Firebase Authentication.');
      }
    }
  }

  // Sem conexão com a internet: não há armazenamento local de senhas em texto claro
  if (!firebaseSignedIn && isNetworkOffline) {
    throw new Error('Sem conexão com a internet. Conecte-se para validar suas credenciais no Firebase Authentication.');
  }

  // Após autenticar no Firebase Auth, garante documento /users/{uid} e puxa dados do Cloud Firestore
  const currentFbUser = auth.currentUser;
  let existingProfileCreatedAt: string | undefined;
  let existingFirestoreProfile: Partial<UserProfileDoc> | undefined;

  if (currentFbUser) {
    const profileCheck = await ensureUserProfileDocBeforePull(currentFbUser.uid, fbEmail, localMatchedUser);
    existingProfileCreatedAt = profileCheck.existingCreatedAt;
    existingFirestoreProfile = profileCheck.existingProfile;

    if (profileCheck.existingStatus === 'inativo') {
      clearCachedFirestoreUserProfile();
      await signOut(auth);
      throw new Error('Este usuário está desativado pelo administrador.');
    }

    if (!profileCheck.profileExists && !isMasterIdentifier) {
      clearCachedFirestoreUserProfile();
      await signOut(auth);
      throw new Error('Perfil de usuário não provisionado no Firestore (/users/{uid}). Solicite ao Administrador Master para completar o vínculo no cadastro de usuários.');
    }

    const remoteDefaultCompId = resolveUserDefaultCompanyId(existingFirestoreProfile);
    if (!isMasterIdentifier && !isValidCompanyIdFormat(remoteDefaultCompId)) {
      clearCachedFirestoreUserProfile();
      await signOut(auth);
      throw new Error('Perfil do usuário no Firestore sem Empresa Padrão válida. Solicite ao Administrador Master para definir a Empresa Padrão (Matriz ou Filial).');
    }

    // Puxa o estado oficial mais recente do Firestore para carregar Matriz, Filiais e dados do ERP
    const pullResult = await pullRemoteStateDirectly();
    if (pullResult.permissionDenied && !isMasterIdentifier) {
      clearCachedFirestoreUserProfile();
      await signOut(auth);
      throw new Error(
        'Permissão negada pelo Firebase Firestore. Verifique com o Administrador Master se o perfil do usuário está ativo e configurado no Firestore.'
      );
    }
  }

  // Reconsulta os usuários após reconciliação com o Firestore
  const syncedUsers = Database.getState().users;
  let targetUser = syncedUsers.find((u) => {
    const userLogin = (u.login || '').trim().toLowerCase().replace(/^@/, '');
    const userEmail = (u.email || '').trim().toLowerCase();
    return (
      (currentFbUser?.uid && u.firebaseUid === currentFbUser.uid) ||
      userEmail === fbEmail.toLowerCase() ||
      userLogin === cleanIdentifier ||
      userEmail === cleanIdentifier
    );
  });

  // Garante o usuário Admin Master caso o banco esteja zerado inicialmente
  if (!targetUser && isMasterIdentifier) {
    targetUser = {
      id: 'usr-admin',
      name: 'Administrador Geral',
      login: 'admin',
      role: 'admin',
      companyId: Database.getCurrentCompany().id,
      status: 'ativo',
      email: MASTER_ADMIN_EMAIL,
      firebaseUid: currentFbUser?.uid,
      permissions: {
        canViewCosts: true,
        canEditProducts: true,
        canDeleteRecords: true,
        canCancelSales: true,
        canAuthorizeDiscount: true,
        maxDiscountPercent: 100,
        canAccessFinancial: true,
        canAccessProduction: true,
        canAccessPurchases: true,
        canManageUsers: true,
        canAdjustStock: true,
        canCloseCashRegister: true,
        canViewGrossProfit: true,
        canViewNetProfit: true,
        canViewTotalRevenue: true,
        canViewProfitMargin: true,
        canViewProductCosts: true,
        canViewCashBalances: true,
      },
    };
    Database.getState().users.unshift(targetUser);
    Database.persist();
  }

  // Caso o usuário já possua perfil aprovado em /users/{uid} no Firestore, mas ainda não conste no espelho erp_sync local
  if (!targetUser && currentFbUser && existingFirestoreProfile && existingFirestoreProfile.status === 'ativo') {
    const profileRole: UserRole = existingFirestoreProfile.role || 'balconista';
    const fallbackLogin =
      existingFirestoreProfile.login ||
      (cleanIdentifier.includes('@') ? cleanIdentifier.split('@')[0] : cleanIdentifier);
    const finDefaults = DEFAULT_ROLE_FINANCIAL_PERMISSIONS[profileRole] || DEFAULT_ROLE_FINANCIAL_PERMISSIONS.balconista;
    const menuDefaults = DEFAULT_ROLE_MENU_SECTIONS[profileRole] || DEFAULT_ROLE_MENU_SECTIONS.balconista;
    const subDefaults = DEFAULT_ROLE_SUB_ITEMS[profileRole] || DEFAULT_ROLE_SUB_ITEMS.balconista;
    const isBalconistaRole = profileRole === 'balconista';

    const resolvedProfileComp = resolveUserDefaultCompanyId(existingFirestoreProfile) || Database.getCurrentCompany().id;
    targetUser = {
      id: existingFirestoreProfile.erpUserId || `usr-${currentFbUser.uid.slice(0, 12)}`,
      name: existingFirestoreProfile.name || currentFbUser.displayName || fallbackLogin,
      login: fallbackLogin,
      email: existingFirestoreProfile.email || fbEmail,
      role: profileRole,
      companyId: resolvedProfileComp,
      defaultCompanyId: resolvedProfileComp,
      status: 'ativo',
      firebaseUid: currentFbUser.uid,
      updatedAt: new Date().toISOString(),
      permissions: {
        canViewCosts: profileRole === 'admin' || profileRole === 'gerente' || profileRole === 'financeiro',
        canEditProducts: profileRole === 'admin' || profileRole === 'gerente' || profileRole === 'balconista',
        canDeleteRecords: profileRole === 'admin',
        canCancelSales: profileRole !== 'vendedor_externo',
        canAuthorizeDiscount: profileRole === 'admin' || profileRole === 'gerente' || profileRole === 'financeiro',
        maxDiscountPercent: profileRole === 'admin' ? 30 : profileRole === 'gerente' ? 20 : profileRole === 'financeiro' ? 15 : 10,
        canAccessFinancial: profileRole === 'admin' || profileRole === 'gerente' || profileRole === 'financeiro',
        canAccessProduction: profileRole === 'admin' || profileRole === 'gerente',
        canAccessPurchases: profileRole === 'admin' || profileRole === 'gerente' || profileRole === 'financeiro',
        canManageUsers: profileRole === 'admin',
        canAdjustStock: profileRole === 'admin' || profileRole === 'gerente',
        canCloseCashRegister: profileRole !== 'vendedor_externo',
        canViewGrossProfit: isBalconistaRole ? false : finDefaults.canViewGrossProfit,
        canViewNetProfit: isBalconistaRole ? false : finDefaults.canViewNetProfit,
        canViewTotalRevenue: isBalconistaRole ? false : finDefaults.canViewTotalRevenue,
        canViewProfitMargin: isBalconistaRole ? false : finDefaults.canViewProfitMargin,
        canViewProductCosts: isBalconistaRole ? false : finDefaults.canViewProductCosts,
        canViewCashBalances: isBalconistaRole ? false : finDefaults.canViewCashBalances,
        allowedMenuSections: [...menuDefaults],
        allowedSubItems: isBalconistaRole
          ? subDefaults.filter((s) => s !== 'dashboard')
          : [...subDefaults],
      },
    };
    Database.getState().users.push(targetUser);
  }

  if (!targetUser) {
    clearCachedFirestoreUserProfile();
    await signOut(auth);
    throw new Error(`Usuário "@${cleanIdentifier}" não encontrado no cadastro do sistema.`);
  }

  if (targetUser.status === 'inativo') {
    clearCachedFirestoreUserProfile();
    await signOut(auth);
    throw new Error(`O usuário @${targetUser.login} está desativado pelo administrador.`);
  }

  // Alinha em memória a Empresa Padrão e papel do usuário com o documento oficial /users/{uid} do Firestore
  if (existingFirestoreProfile) {
    const remoteDefaultComp = resolveUserDefaultCompanyId(existingFirestoreProfile);
    if (isValidCompanyIdFormat(remoteDefaultComp)) {
      targetUser.defaultCompanyId = remoteDefaultComp;
      targetUser.companyId = remoteDefaultComp;
    }
    if (!isMasterIdentifier && existingFirestoreProfile.role) {
      targetUser.role = existingFirestoreProfile.role;
    }
    if (!isMasterIdentifier && existingFirestoreProfile.status) {
      targetUser.status = existingFirestoreProfile.status;
    }
  } else if (!targetUser.defaultCompanyId && targetUser.companyId) {
    targetUser.defaultCompanyId = targetUser.companyId;
  }

  // Bloqueia acesso caso usuário não possua nenhuma empresa ativa cadastrada no ERP
  if (targetUser.role !== 'admin' && !Database.hasValidCompanyBinding(targetUser)) {
    clearCachedFirestoreUserProfile();
    await signOut(auth);
    throw new Error(
      'Nenhuma empresa ativa foi encontrada no ERP para este usuário. Solicite ao Administrador Master para revisar o cadastro de empresas.'
    );
  }

  // Sincroniza documento /users/{uid} no Firestore SOMENTE se ainda não existir ou tiver dados divergentes
  // (evita gravações redundantes na cota diária do Firestore a cada login)
  if (currentFbUser) {
    try {
      const userDocRef = doc(db, 'users', currentFbUser.uid);
      const profilePayload = buildUserProfilePayload(
        currentFbUser.uid,
        targetUser,
        fbEmail,
        existingProfileCreatedAt
      );
      if (fbEmail.toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase()) {
        const masterProfileMatches =
          existingFirestoreProfile &&
          existingFirestoreProfile.email === profilePayload.email &&
          existingFirestoreProfile.name === profilePayload.name &&
          existingFirestoreProfile.role === profilePayload.role &&
          existingFirestoreProfile.status === profilePayload.status &&
          existingFirestoreProfile.companyId === profilePayload.companyId &&
          existingFirestoreProfile.defaultCompanyId === profilePayload.defaultCompanyId;
        if (!masterProfileMatches) {
          await withTimeout(
            setDoc(userDocRef, profilePayload, { merge: true }),
            10000,
            'Tempo esgotado ao atualizar perfil Master no Firestore.'
          );
        }
      } else if (existingProfileCreatedAt && existingFirestoreProfile) {
        const safeName = (targetUser.name || fbEmail || 'Usuário').trim().slice(0, 128);
        const safePhone = targetUser.phone ? targetUser.phone.trim().slice(0, 64) : '';
        const needsSelfUpdate =
          existingFirestoreProfile.name !== safeName ||
          (safePhone && existingFirestoreProfile.phone !== safePhone);
        if (needsSelfUpdate) {
          await withTimeout(
            updateDoc(userDocRef, {
              name: safeName,
              updatedAt: new Date().toISOString(),
              ...(safePhone ? { phone: safePhone } : {}),
            }),
            10000,
            'Tempo esgotado ao atualizar perfil do usuário no Firestore.'
          );
        }
      }
    } catch (err) {
      console.warn('Aviso ao sincronizar perfil no Firestore:', err);
    }
  }

  // Garante normalização apenas para Administrador sem mutar state.users para demais perfis
  let usersMutatedOnLogin = false;
  const normalizedResult = Database.normalizeUsersList(Database.getState().users);
  if (normalizedResult.changed && targetUser.role === 'admin') {
    Database.getState().users = normalizedResult.users;
    targetUser = normalizedResult.users.find((u) => u.id === targetUser!.id) || targetUser;
    usersMutatedOnLogin = true;
  }

  // Vincula firebaseUid apenas se for admin para respeitar exclusividade de alteração em state.users
  if (currentFbUser && !targetUser.firebaseUid && targetUser.role === 'admin') {
    targetUser.firebaseUid = currentFbUser.uid;
    targetUser.updatedAt = new Date().toISOString();
    usersMutatedOnLogin = true;
  }

  // Define a sessão ativa no Database e garante que a empresa selecionada corresponda às empresas autorizadas do usuário
  Database.setCurrentUser(targetUser.id);
  Database.ensureValidCurrentCompanyForUser(targetUser, {
    preferUserLinkedCompany: true,
    skipPersist: true,
  });
  Database.setSessionAuthenticated(true, rememberMe);

  // Só dispara gravação remota no Firestore durante o login se houve alteração real em state.users
  if (usersMutatedOnLogin) {
    Database.persist();
  }

  Database.addAuditLog(
    'LOGIN_SISTEMA',
    'AUTENTICACAO',
    targetUser.id,
    `Usuário ${targetUser.name} (@${targetUser.login}) autenticado com sucesso no sistema (Perfil: ${targetUser.role.toUpperCase()}).`
  );

  return targetUser;
}

export interface DiscountAuthorizerVerificationResult {
  ok: boolean;
  errorCode?: 'INVALID_CREDENTIALS' | 'UNAUTHORIZED_ROLE' | 'AUTH_FAILED';
  message: string;
  authorizer?: AuthorizerProfileInfo;
}

/**
 * Autentica um usuário autorizador (Administrador Acesso Total ou Gerente Geral)
 * utilizando uma instância secundária e temporária do Firebase Authentication + Firestore,
 * sem encerrar nem alterar a sessão do vendedor/caixa atualmente logado e sem armazenar senhas.
 */
export async function verifyDiscountAuthorizerCredentials(
  loginOrEmail: string,
  passwordInput: string
): Promise<DiscountAuthorizerVerificationResult> {
  const cleanIdentifier = (loginOrEmail || '').trim().toLowerCase().replace(/^@/, '');
  const cleanPassword = (passwordInput || '').trim();

  if (!cleanIdentifier || !cleanPassword) {
    return {
      ok: false,
      errorCode: 'INVALID_CREDENTIALS',
      message: 'Informe usuário (ou e-mail) e senha do autorizador.',
    };
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      message: 'Falha na autenticação: sem conexão com a internet para validar as credenciais no Firebase Authentication.',
    };
  }

  const localUsers = Database.getState().users || [];
  const localMatchedUser = localUsers.find((u) => {
    const uLogin = (u.login || '').trim().toLowerCase().replace(/^@/, '');
    const uEmail = (u.email || '').trim().toLowerCase();
    return uLogin === cleanIdentifier || uEmail === cleanIdentifier;
  });

  const fbEmail = resolveUserFirebaseEmail(cleanIdentifier, localMatchedUser);
  const fbPassword = formatFirebaseAuthPassword(cleanPassword);

  const secondaryAppName = `erp-discount-auth-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  let secondaryApp: FirebaseApp | null = null;
  let authedUid = '';
  let authedEmail = fbEmail;
  let authedDisplayName = '';
  let firestoreProfile: Partial<UserProfileDoc> | null = null;

  try {
    secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
    const secondaryAuth = getAuth(secondaryApp);
    const secondaryDb = createResilientFirestore(secondaryApp);

    try {
      const cred = await withTimeout(
        signInWithEmailAndPassword(secondaryAuth, fbEmail, fbPassword),
        15000,
        'Tempo esgotado ao validar as credenciais do autorizador.'
      );
      if (!cred.user?.uid) {
        return {
          ok: false,
          errorCode: 'AUTH_FAILED',
          message: 'Falha na autenticação: não foi possível confirmar a identidade do autorizador.',
        };
      }
      authedUid = cred.user.uid;
      authedEmail = (cred.user.email || fbEmail).trim().toLowerCase();
      authedDisplayName = cred.user.displayName || '';

      try {
        const snap = await withTimeout(
          getDoc(doc(secondaryDb, 'users', authedUid)),
          8000,
          'Tempo esgotado ao consultar perfil do autorizador.'
        );
        if (snap.exists()) {
          firestoreProfile = snap.data() as Partial<UserProfileDoc>;
        }
      } catch (profileErr) {
        console.warn('Aviso ao consultar perfil /users/{uid} do autorizador:', profileErr);
      }

      await withTimeout(signOut(secondaryAuth), 3000, 'Timeout signOut autorizador').catch(() => {});
    } catch (authErr: any) {
      const code = authErr?.code || '';
      if (
        code === 'auth/user-not-found' ||
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/invalid-email'
      ) {
        return {
          ok: false,
          errorCode: 'INVALID_CREDENTIALS',
          message: 'Usuário ou senha inválidos.',
        };
      }
      if (code === 'auth/too-many-requests') {
        return {
          ok: false,
          errorCode: 'AUTH_FAILED',
          message: 'Falha na autenticação: muitas tentativas consecutivas. Aguarde alguns instantes e tente novamente.',
        };
      }
      if (code === 'auth/network-request-failed') {
        return {
          ok: false,
          errorCode: 'AUTH_FAILED',
          message: 'Falha na autenticação: erro de rede ao contatar o Firebase Authentication.',
        };
      }
      return {
        ok: false,
        errorCode: 'AUTH_FAILED',
        message: 'Falha na autenticação. Verifique a conexão e tente novamente.',
      };
    }
  } catch {
    return {
      ok: false,
      errorCode: 'AUTH_FAILED',
      message: 'Falha na autenticação ao inicializar a verificação segura.',
    };
  } finally {
    if (secondaryApp) {
      try {
        await deleteApp(secondaryApp);
      } catch {
        // ignore cleanup error
      }
    }
  }

  // Localiza o cadastro completo no ERP pelo UID, e-mail autenticado ou login
  const matchedErpUser =
    localUsers.find((u) => u.firebaseUid && u.firebaseUid === authedUid) ||
    localUsers.find((u) => (u.email || '').trim().toLowerCase() === authedEmail) ||
    localMatchedUser ||
    null;

  // Validação estrita de perfil e permissões reais (nunca confia no nome/texto exibido)
  const isPermitted = canUserAuthorizeProductDiscount(
    matchedErpUser,
    firestoreProfile,
    authedEmail
  );

  if (!isPermitted) {
    return {
      ok: false,
      errorCode: 'UNAUTHORIZED_ROLE',
      message:
        'Usuário sem permissão para autorizar. Somente Administrador (Acesso Total) ou Gerente Geral ativos podem liberar descontos acima do limite.',
    };
  }

  const effectiveRole: 'admin' | 'gerente' =
    authedEmail === MASTER_ADMIN_EMAIL.toLowerCase() ||
    matchedErpUser?.role === 'admin' ||
    firestoreProfile?.role === 'admin'
      ? 'admin'
      : 'gerente';

  return {
    ok: true,
    message: 'Autorização concedida.',
    authorizer: {
      id: matchedErpUser?.id || firestoreProfile?.erpUserId || authedUid,
      name: matchedErpUser?.name || firestoreProfile?.name || authedDisplayName || cleanIdentifier,
      login: matchedErpUser?.login || firestoreProfile?.login || cleanIdentifier,
      email: authedEmail,
      role: effectiveRole,
    },
  };
}

/**
 * Remove o documento de perfil do usuário na coleção /users do Firestore (apenas Admin Master)
 */
export async function deleteUserProfileInFirestore(targetUserId: string, firebaseUid?: string): Promise<void> {
  if (!auth.currentUser) return;
  const docId = firebaseUid || targetUserId;
  if (!docId || auth.currentUser.uid === docId) return;

  const docPath = `users/${docId}`;
  try {
    await withTimeout(
      deleteDoc(doc(db, 'users', docId)),
      10000,
      `Tempo esgotado ao excluir perfil ${docPath} no Firestore.`
    );
  } catch (err) {
    try {
      handleFirestoreError(err, OperationType.DELETE, docPath);
    } catch (loggedErr) {
      console.warn('Firestore: aviso ao excluir perfil do usuário:', loggedErr);
    }
  }
}

/**
 * Realiza o encerramento da sessão (Logout)
 */
export async function logoutFirebase(options?: {
  skipPreSignOutSync?: boolean;
  auditAlreadyRecorded?: boolean;
}): Promise<void> {
  // 1. Registra o evento de auditoria de logout ANTES de encerrar a autenticação no Firebase
  //    para que possa ser sincronizado e confirmado na nuvem sem ficar órfão na próxima sessão.
  if (!options?.auditAlreadyRecorded) {
    Database.recordLogoutAuditLog();
  }

  // 2. Tenta sincronizar pendências finais (incluindo LOGOUT_EFETUADO) enquanto o token ainda é válido.
  //    Se estiver offline ou ocorrer erro de rede, preserva integralmente os dados locais e a fila.
  const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  if (!options?.skipPreSignOutSync && preLogoutSyncHandler && auth.currentUser && isOnline) {
    try {
      await preLogoutSyncHandler({ timeoutMs: 8000, reason: 'logout_final' });
    } catch (err) {
      console.warn('Aviso ao sincronizar auditoria final antes do signOut:', err);
    }
  }

  clearCachedFirestoreUserProfile();
  try {
    await signOut(auth);
  } catch (err) {
    console.warn("Erro ao fazer signOut no Firebase:", err);
  }
  Database.logout({ skipAuditLog: true });
}

/**
 * Observa alterações de autenticação do Firebase
 */
export function onFirebaseAuthStateChanged(callback: (user: User | null, loading: boolean) => void): () => void {
  return onAuthStateChanged(auth, async (firebaseUser) => {
    if (firebaseUser) {
      const state = Database.getState();
      const fbEmail = (firebaseUser.email || '').trim().toLowerCase();
      const isMaster = fbEmail === MASTER_ADMIN_EMAIL.toLowerCase();

      // Quando online, reutiliza o perfil recém-validado no cache (evita leitura duplicada no login)
      // e consulta o Firestore apenas quando ainda não há cache em memória para este UID.
      let remoteProfile: Partial<UserProfileDoc> | null = null;
      const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
      if (!isMaster && isOnline) {
        remoteProfile = await fetchFirestoreUserProfile(firebaseUser.uid, false);
        const remoteDefaultComp = resolveUserDefaultCompanyId(remoteProfile);
        if (!remoteProfile || remoteProfile.status === 'inativo' || !isValidCompanyIdFormat(remoteDefaultComp)) {
          clearCachedFirestoreUserProfile();
          await signOut(auth);
          Database.logout();
          callback(null, false);
          return;
        }
      }

      const matchedUser =
        state.users.find((u) => u.firebaseUid === firebaseUser.uid) ||
        state.users.find((u) => (u.email || '').trim().toLowerCase() === fbEmail && fbEmail !== '') ||
        (isMaster
          ? state.users.find((u) => u.login === 'admin' || u.id === 'usr-admin')
          : undefined);

      if (matchedUser && matchedUser.status === 'inativo') {
        clearCachedFirestoreUserProfile();
        await signOut(auth);
        Database.logout();
        callback(null, false);
        return;
      }

      if (matchedUser) {
        if (remoteProfile) {
          const remoteDefaultComp = resolveUserDefaultCompanyId(remoteProfile);
          if (isValidCompanyIdFormat(remoteDefaultComp)) {
            matchedUser.defaultCompanyId = remoteDefaultComp;
            matchedUser.companyId = remoteDefaultComp;
          }
          if (!isMaster && remoteProfile.role) {
            matchedUser.role = remoteProfile.role;
          }
        }
        if (matchedUser.role !== 'admin' && !Database.hasValidCompanyBinding(matchedUser)) {
          clearCachedFirestoreUserProfile();
          await signOut(auth);
          Database.logout();
          callback(null, false);
          return;
        }
        if (state.currentUserId !== matchedUser.id) {
          Database.setCurrentUser(matchedUser.id);
        }
        Database.ensureValidCurrentCompanyForUser(matchedUser, { skipPersist: true });
        Database.setSessionAuthenticated(true);
        callback(matchedUser, false);
      } else {
        // Aguarda pullRemoteStateDirectly/ensureUserProfileDocBeforePull resolver o usuário real sem assumir usr-admin
        callback(null, false);
      }
    } else {
      clearCachedFirestoreUserProfile();
      // Se offline, mantém sessão local autenticada somente se já ativa na sessão
      const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      if (isOffline && Database.isSessionAuthenticated()) {
        callback(Database.getCurrentUser(), false);
      } else if (Database.isSessionAuthenticated()) {
        callback(Database.getCurrentUser(), false);
      } else {
        callback(null, false);
      }
    }
  });
}
