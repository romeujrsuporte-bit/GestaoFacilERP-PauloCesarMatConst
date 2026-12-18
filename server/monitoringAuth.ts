import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

/**
 * E-mail exclusivo do Administrador Geral (proprietário da plataforma Gestão Fácil).
 * Somente tokens criptograficamente assinados pelo Firebase Auth pertencentes a este
 * e-mail (e ao projeto Firebase oficial da aplicação) recebem autorização administrativa
 * para acessar a Central de Monitoramento.
 */
export const PLATFORM_OWNER_EMAIL = 'romeujr.suporte@gmail.com';

export type ServerAppEnvironmentMode = 'producao' | 'homologacao';

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

export interface ServerFirebaseRuntimeConfig {
  appEnv: ServerAppEnvironmentMode;
  isStaging: boolean;
  projectId: string;
  databaseId: string;
  autoEmailsEnabled: boolean;
}

export function resolveServerAppEnvironment(
  envSource: NodeJS.ProcessEnv = process.env
): ServerAppEnvironmentMode {
  const normalized = String(envSource?.APP_ENV || '')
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

export function isServerStagingEnvironment(
  envSource: NodeJS.ProcessEnv = process.env
): boolean {
  return resolveServerAppEnvironment(envSource) === 'homologacao';
}

function readProductionAppletConfigReference(
  configFilePath?: string
): { projectId: string; databaseId: string } {
  const fallbackProdProjectId = 'gestaofacilerp-paulocesarmc';
  const fallbackProdDatabaseId =
    'ai-studio-gestofcilerpbase-e1e7ac21-f8dc-4aab-91e2-8356a116d8b3';
  try {
    const resolvedPath =
      configFilePath || path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(resolvedPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(resolvedPath, 'utf8')
      ) as FirebaseAppletConfig;
      return {
        projectId: String(parsed.projectId || fallbackProdProjectId).trim(),
        databaseId: String(parsed.firestoreDatabaseId || fallbackProdDatabaseId).trim(),
      };
    }
  } catch {
    // Mantém referência conhecida de produção para proteção fail-closed
  }
  return {
    projectId: fallbackProdProjectId,
    databaseId: fallbackProdDatabaseId,
  };
}

/**
 * Resolve a configuração Firebase do backend usando EXCLUSIVAMENTE variáveis server-side
 * (`APP_ENV`, `FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID`), sem depender de variáveis `VITE_*`.
 *
 * - Em HOMOLOGAÇÃO (`APP_ENV=homologacao`): modo estritamente fail-closed — exige
 *   `FIREBASE_PROJECT_ID` e `FIREBASE_DATABASE_ID`, proíbe fallback para `firebase-applet-config.json`
 *   e bloqueia qualquer apontamento para o projeto/banco de produção.
 * - Em PRODUÇÃO (padrão quando `APP_ENV` não é `homologacao`): variáveis server-side têm
 *   precedência, mantendo fallback seguro para `firebase-applet-config.json` quando ausentes.
 */
export function resolveServerFirebaseRuntimeConfig(
  envSource: NodeJS.ProcessEnv = process.env,
  configFilePath?: string
): ServerFirebaseRuntimeConfig {
  const safeEnv = envSource || {};
  const appEnv = resolveServerAppEnvironment(safeEnv);
  const serverProjectId = String(safeEnv.FIREBASE_PROJECT_ID || '').trim();
  const serverDatabaseId = String(safeEnv.FIREBASE_DATABASE_ID || '').trim();
  const productionRef = readProductionAppletConfigReference(configFilePath);

  if (appEnv === 'homologacao') {
    const missing: string[] = [];
    if (!serverProjectId) missing.push('FIREBASE_PROJECT_ID');
    if (!serverDatabaseId) missing.push('FIREBASE_DATABASE_ID');
    if (missing.length > 0) {
      throw new Error(
        `[Monitoramento • Homologação] Inicialização bloqueada: variáveis server-side obrigatórias ausentes (${missing.join(', ')}). O backend de homologação não usa variáveis VITE_* nem fallback para firebase-applet-config.json.`
      );
    }

    const prodProjectLower = productionRef.projectId.toLowerCase();
    const prodDbLower = productionRef.databaseId.toLowerCase();
    if (
      (prodProjectLower && serverProjectId.toLowerCase() === prodProjectLower) ||
      (prodDbLower && serverDatabaseId.toLowerCase() === prodDbLower)
    ) {
      throw new Error(
        `[Monitoramento • Homologação] Inicialização bloqueada por segurança: configuração server-side aponta para o Firebase de PRODUÇÃO (${productionRef.projectId}).`
      );
    }

    return {
      appEnv: 'homologacao',
      isStaging: true,
      projectId: serverProjectId,
      databaseId: serverDatabaseId,
      autoEmailsEnabled: false,
    };
  }

  // Produção: bloqueia configuração parcial/híbrida (exige ambas server-side ou nenhuma)
  const hasProject = Boolean(serverProjectId);
  const hasDatabase = Boolean(serverDatabaseId);
  if (hasProject !== hasDatabase) {
    const present = hasProject ? 'FIREBASE_PROJECT_ID' : 'FIREBASE_DATABASE_ID';
    const missing = hasProject ? 'FIREBASE_DATABASE_ID' : 'FIREBASE_PROJECT_ID';
    throw new Error(
      `[Monitoramento • Produção] Inicialização bloqueada: configuração server-side parcial/híbrida detectada (definida: ${present}; ausente: ${missing}). Defina ambas FIREBASE_PROJECT_ID e FIREBASE_DATABASE_ID ou deixe ambas vazias para utilizar firebase-applet-config.json.`
    );
  }

  if (hasProject && hasDatabase) {
    return {
      appEnv: 'producao',
      isStaging: false,
      projectId: serverProjectId,
      databaseId: serverDatabaseId,
      autoEmailsEnabled: true,
    };
  }

  // Produção padrão (nenhuma variável server-side definida): preserva firebase-applet-config.json
  return {
    appEnv: 'producao',
    isStaging: false,
    projectId: productionRef.projectId,
    databaseId: productionRef.databaseId || '(default)',
    autoEmailsEnabled: true,
  };
}

export const FIREBASE_RUNTIME_CONFIG = resolveServerFirebaseRuntimeConfig();
export const SERVER_APP_ENV: ServerAppEnvironmentMode = FIREBASE_RUNTIME_CONFIG.appEnv;
export const IS_SERVER_STAGING_ENV: boolean = FIREBASE_RUNTIME_CONFIG.isStaging;

function getFirebaseAdminApp() {
  if (getApps().length > 0) {
    return getApp();
  }
  if (!FIREBASE_RUNTIME_CONFIG.projectId) {
    throw new Error('Firebase projectId não configurado para validação de tokens.');
  }
  // Inicialização apenas com projectId: verifica assinaturas de ID tokens (verifyIdToken)
  // diretamente pelas chaves públicas do Google sem exigir credenciais IAM nem Service Account.
  return initializeApp({
    projectId: FIREBASE_RUNTIME_CONFIG.projectId,
  });
}

export interface VerifiedFirebaseCaller {
  uid: string;
  email: string;
  emailVerified: boolean;
  signInProvider: string;
  isPlatformOwner: boolean;
}

export type TokenVerifierFn = (idToken: string) => Promise<{
  uid: string;
  email?: string;
  email_verified?: boolean;
  firebase?: { sign_in_provider?: string };
}>;

let customTokenVerifierForTests: TokenVerifierFn | null = null;

/**
 * Permite injeção controlada de verificador apenas em testes automatizados locais.
 * Em produção utiliza exclusivamente getAuth(adminApp).verifyIdToken(token).
 */
export function setTokenVerifierForTesting(verifier: TokenVerifierFn | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Token verifier override não é permitido em produção.');
  }
  customTokenVerifierForTests = verifier;
}

export function extractBearerToken(authorizationHeader?: string): string | null {
  if (!authorizationHeader || typeof authorizationHeader !== 'string') {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = trimmed.slice(7).trim();
  if (!token || token.length < 20 || token.length > 8192) {
    return null;
  }
  return token;
}

export function isPlatformOwnerEmail(email?: string | null): boolean {
  if (!email || typeof email !== 'string') return false;
  return email.trim().toLowerCase() === PLATFORM_OWNER_EMAIL;
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseCaller> {
  const decoded = customTokenVerifierForTests
    ? await customTokenVerifierForTests(idToken)
    : await getAuth(getFirebaseAdminApp()).verifyIdToken(idToken);

  const signInProvider = String(decoded.firebase?.sign_in_provider || 'unknown');
  if (signInProvider === 'anonymous') {
    throw new Error('Sessões anônimas não são autorizadas.');
  }

  const normalizedEmail = typeof decoded.email === 'string' ? decoded.email.trim().toLowerCase() : '';
  if (!decoded.uid || !normalizedEmail) {
    throw new Error('Token de autenticação sem identificador ou e-mail válido.');
  }

  return {
    uid: decoded.uid,
    email: normalizedEmail,
    emailVerified: Boolean(decoded.email_verified),
    signInProvider,
    isPlatformOwner: isPlatformOwnerEmail(normalizedEmail),
  };
}

export interface MonitoringAuthenticatedRequest extends Request {
  verifiedCaller?: VerifiedFirebaseCaller;
}

export interface UnauthorizedAttemptContext {
  path: string;
  method: string;
  email?: string;
  uid?: string;
  reason: string;
}

export function createRequireAuthenticatedUserMiddleware(
  onUnauthorized?: (ctx: UnauthorizedAttemptContext) => void
) {
  return async (req: MonitoringAuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      onUnauthorized?.({
        path: req.originalUrl || req.path,
        method: req.method,
        reason: 'Token Bearer ausente ou malformado.',
      });
      res.status(401).json({
        authorized: false,
        error: 'Autenticação obrigatória.',
      });
      return;
    }

    try {
      const caller = await verifyFirebaseIdToken(token);
      req.verifiedCaller = caller;
      next();
    } catch {
      onUnauthorized?.({
        path: req.originalUrl || req.path,
        method: req.method,
        reason: 'Token Firebase inválido ou expirado.',
      });
      res.status(401).json({
        authorized: false,
        error: 'Sessão inválida ou expirada.',
      });
    }
  };
}

export function createRequirePlatformOwnerMiddleware(
  onUnauthorized?: (ctx: UnauthorizedAttemptContext) => void
) {
  return async (req: MonitoringAuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      onUnauthorized?.({
        path: req.originalUrl || req.path,
        method: req.method,
        reason: 'Tentativa de acesso à Central de Monitoramento sem token de autenticação.',
      });
      res.status(401).json({
        authorized: false,
        error: 'Autenticação obrigatória.',
      });
      return;
    }

    try {
      const caller = await verifyFirebaseIdToken(token);
      if (!caller.isPlatformOwner) {
        onUnauthorized?.({
          path: req.originalUrl || req.path,
          method: req.method,
          email: caller.email,
          uid: caller.uid,
          reason: `Usuário autenticado (${caller.email}) sem permissão exclusiva de Administrador Geral.`,
        });
        res.status(403).json({
          authorized: false,
          error: 'Acesso negado. Recurso exclusivo do Administrador Geral da plataforma.',
        });
        return;
      }

      req.verifiedCaller = caller;
      next();
    } catch {
      onUnauthorized?.({
        path: req.originalUrl || req.path,
        method: req.method,
        reason: 'Token Firebase inválido ou expirado ao acessar Central de Monitoramento.',
      });
      res.status(401).json({
        authorized: false,
        error: 'Sessão inválida ou expirada.',
      });
    }
  };
}
