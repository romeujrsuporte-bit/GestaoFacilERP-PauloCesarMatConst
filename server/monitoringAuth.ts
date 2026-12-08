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

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseProjectConfig(): { projectId: string; databaseId: string } {
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseAppletConfig;
      return {
        projectId: String(parsed.projectId || process.env.VITE_FIREBASE_PROJECT_ID || '').trim(),
        databaseId: String(parsed.firestoreDatabaseId || process.env.VITE_FIREBASE_DATABASE_ID || '(default)').trim(),
      };
    }
  } catch {
    // Fallback para variáveis de ambiente se o arquivo não estiver presente
  }
  return {
    projectId: String(process.env.VITE_FIREBASE_PROJECT_ID || '').trim(),
    databaseId: String(process.env.VITE_FIREBASE_DATABASE_ID || '(default)').trim(),
  };
}

export const FIREBASE_RUNTIME_CONFIG = loadFirebaseProjectConfig();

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
