import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  FIREBASE_RUNTIME_CONFIG,
  PLATFORM_OWNER_EMAIL,
  resolveServerAppEnvironment,
  type ServerAppEnvironmentMode,
} from './monitoringAuth.ts';

export type MonitoringSeverity = 'informativo' | 'atencao' | 'critico';
export type DocumentThresholdLevel = 'normal' | 'informativo' | 'atencao' | 'critico';
export type InstallationMode = 'cloud' | 'local';

export const FIRESTORE_MAX_DOCUMENT_BYTES = 1048576; // 1 MiB oficial do Cloud Firestore
export const DOC_THRESHOLD_INFO_PERCENT = 70;
export const DOC_THRESHOLD_WARNING_PERCENT = 85;
export const DOC_THRESHOLD_CRITICAL_PERCENT = 95;

export const FIRESTORE_FREE_TIER_REFERENCE = {
  dailyReads: 50000,
  dailyWritesStandard: 20000,
  dailyWritesEnterprise: 40000,
  dailyDeletes: 20000,
  maxDocumentBytes: FIRESTORE_MAX_DOCUMENT_BYTES,
};

export interface InstallationRecord {
  installationId: string;
  installationMode: InstallationMode;
  projectId: string;
  databaseId: string;
  companyId: string;
  companyName: string;
  companyTradeName?: string;
  companyType?: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface DailyFirebaseUsageRecord {
  date: string; // YYYY-MM-DD (America/Bahia)
  installationId: string;
  companyId: string;
  companyName: string;
  reads: number;
  writes: number;
  deletes: number;
  realtimeUpdates: number;
  source: 'erp_observed_operations';
  lastUpdatedAt: string;
}

export interface DocumentCollectionSlice {
  key: string;
  bytes: number;
  count: number;
  percentOfDoc: number;
}

export interface DocumentSizeHistoryPoint {
  timestamp: string;
  bytes: number;
  percent: number;
  level: DocumentThresholdLevel;
}

export interface DocumentMonitorRecord {
  documentPath: string;
  installationId: string;
  companyId: string;
  companyName: string;
  currentBytes: number;
  maxBytes: number;
  currentPercent: number;
  currentLevel: DocumentThresholdLevel;
  lastMeasuredAt: string;
  collectionBreakdown: DocumentCollectionSlice[];
  history: DocumentSizeHistoryPoint[];
}

export interface SyncPendingOpSummary {
  id: string;
  entityType: string;
  label: string;
  status: string;
  attempts: number;
  updatedAt: string;
  errorCode?: string;
  lastError?: string;
}

export interface SyncStateSnapshot {
  installationId: string;
  companyId: string;
  companyName: string;
  status: 'connected' | 'syncing' | 'offline' | 'error' | 'pending';
  isOnline: boolean;
  pendingCount: number;
  failedCount: number;
  retryAttemptsTotal: number;
  lastSyncAt: string | null;
  lastAttemptAt: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  pendingOperations: SyncPendingOpSummary[];
  updatedAt: string;
}

export interface SyncEventRecord {
  id: string;
  timestamp: string;
  installationId: string;
  companyId: string;
  companyName: string;
  eventType:
    | 'sync_success'
    | 'sync_failure'
    | 'communication_error'
    | 'quota_exceeded'
    | 'retry_attempt'
    | 'permission_denied'
    | 'document_too_large';
  severity: MonitoringSeverity;
  errorCode?: string;
  message: string;
  attempts: number;
  pendingCount: number;
}

export interface BackupExecutionRecord {
  id: string;
  timestamp: string;
  installationId: string;
  companyId: string;
  companyName: string;
  backupType: 'local' | 'remote_firestore';
  status: 'sucesso' | 'falha';
  fileName?: string;
  totalRecords: number;
  collectionsCount: number;
  confirmedInCloud: boolean;
  hasPendingSync: boolean;
  operatorName?: string;
  operatorRole?: string;
  errorMessage?: string;
}

export interface SystemHealthEvent {
  id: string;
  timestamp: string;
  installationId: string;
  companyId: string;
  companyName: string;
  category: 'documento' | 'sincronizacao' | 'comunicacao' | 'backup' | 'integridade' | 'seguranca' | 'sistema';
  eventType: string;
  severity: MonitoringSeverity;
  title: string;
  description: string;
  interventionGuidance: string;
  acknowledged: boolean;
  acknowledgedAt?: string;
}

export interface EmailDispatchLog {
  id: string;
  timestamp: string;
  recipient: string;
  installationId: string;
  companyId: string;
  companyName: string;
  eventType: string;
  severity: MonitoringSeverity;
  subject: string;
  dedupKey: string;
  status: 'sent' | 'skipped_duplicate' | 'provider_not_configured' | 'failed';
  provider: 'smtp' | 'resend' | 'none';
  messageId?: string;
  errorDetail?: string;
}

export interface AlertDedupEntry {
  dedupKey: string;
  lastTriggeredAt: string;
  lastDispatchedAt: string | null;
  lastSeverity: MonitoringSeverity;
  lastThresholdPercent?: number;
  suppressedCount: number;
}

export interface MonitoringStoreData {
  schemaVersion: number;
  ownerEmail: string;
  updatedAt: string;
  installations: Record<string, InstallationRecord>;
  dailyFirebaseUsage: Record<string, DailyFirebaseUsageRecord>;
  documents: Record<string, DocumentMonitorRecord>;
  syncSnapshots: Record<string, SyncStateSnapshot>;
  syncEvents: SyncEventRecord[];
  backupHistory: BackupExecutionRecord[];
  healthEvents: SystemHealthEvent[];
  emailLogs: EmailDispatchLog[];
  dedupState: Record<string, AlertDedupEntry>;
}

const MAX_DOC_HISTORY_POINTS = 240;
const MAX_SYNC_EVENTS = 250;
const MAX_BACKUP_HISTORY = 150;
const MAX_HEALTH_EVENTS = 300;
const MAX_EMAIL_LOGS = 200;
const MAX_DAILY_USAGE_DAYS = 90;

export function getBrazilDateKey(date = new Date()): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Bahia',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return formatter.format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export function classifyDocumentThreshold(percent: number): DocumentThresholdLevel {
  if (percent >= DOC_THRESHOLD_CRITICAL_PERCENT) return 'critico';
  if (percent >= DOC_THRESHOLD_WARNING_PERCENT) return 'atencao';
  if (percent >= DOC_THRESHOLD_INFO_PERCENT) return 'informativo';
  return 'normal';
}

export function getDocumentThresholdPercentValue(level: DocumentThresholdLevel): number {
  if (level === 'critico') return DOC_THRESHOLD_CRITICAL_PERCENT;
  if (level === 'atencao') return DOC_THRESHOLD_WARNING_PERCENT;
  if (level === 'informativo') return DOC_THRESHOLD_INFO_PERCENT;
  return 0;
}

export function buildInstallationId(params: {
  installationMode?: InstallationMode;
  projectId?: string;
  companyId?: string;
}): string {
  const mode: InstallationMode = params.installationMode === 'local' ? 'local' : 'cloud';
  const proj = sanitizeSlug(params.projectId || FIREBASE_RUNTIME_CONFIG.projectId || 'gestaofacil');
  const comp = sanitizeSlug(params.companyId || 'comp-matriz');
  return `gf-${mode}:${proj}:${comp}`;
}

function sanitizeSlug(input: string): string {
  const clean = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return clean || 'default';
}

function createEmptyStore(): MonitoringStoreData {
  return {
    schemaVersion: 1,
    ownerEmail: PLATFORM_OWNER_EMAIL,
    updatedAt: new Date().toISOString(),
    installations: {},
    dailyFirebaseUsage: {},
    documents: {},
    syncSnapshots: {},
    syncEvents: [],
    backupHistory: [],
    healthEvents: [],
    emailLogs: [],
    dedupState: {},
  };
}

export interface MonitoringStoreOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

/**
 * Resolve o caminho do arquivo local de persistência da Central de Monitoramento:
 * - Permite configuração dedicada via variáveis server-side (`MONITORING_STORE_PATH` ou `MONITORING_DATA_DIR`).
 * - Em PRODUÇÃO: mantém `.monitoring_data/monitoring-store.json` por padrão.
 * - Em HOMOLOGAÇÃO: utiliza `.monitoring_data/monitoring-store.homologacao.json` por padrão
 *   e bloqueia apontamento para o arquivo padrão de produção.
 */
export function resolveMonitoringStorePath(options?: {
  customFilePath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}): string {
  const cwd = options?.cwd || process.cwd();
  const safeEnv = options?.env || process.env;
  const appEnv = resolveServerAppEnvironment(safeEnv);
  const defaultDir = path.resolve(cwd, '.monitoring_data');
  const defaultProductionFile = path.join(defaultDir, 'monitoring-store.json');
  const defaultStagingFile = path.join(defaultDir, 'monitoring-store.homologacao.json');

  const envStorePath = String(safeEnv.MONITORING_STORE_PATH || '').trim();
  const envDataDir = String(safeEnv.MONITORING_DATA_DIR || '').trim();

  let resolvedPath: string;
  if (options?.customFilePath && options.customFilePath.trim()) {
    resolvedPath = path.resolve(cwd, options.customFilePath.trim());
  } else if (envStorePath) {
    resolvedPath = path.resolve(cwd, envStorePath);
  } else if (envDataDir) {
    const fileName =
      appEnv === 'homologacao' ? 'monitoring-store.homologacao.json' : 'monitoring-store.json';
    resolvedPath = path.join(path.resolve(cwd, envDataDir), fileName);
  } else {
    resolvedPath = appEnv === 'homologacao' ? defaultStagingFile : defaultProductionFile;
  }

  if (appEnv === 'homologacao' && path.resolve(resolvedPath) === path.resolve(defaultProductionFile)) {
    throw new Error(
      '[Monitoramento • Homologação] Bloqueado: não é permitido gravar monitoramento de homologação no arquivo de produção (.monitoring_data/monitoring-store.json).'
    );
  }

  return resolvedPath;
}

export class MonitoringStore {
  private readonly filePath: string;
  private readonly appEnv: ServerAppEnvironmentMode;
  private data: MonitoringStoreData;

  constructor(customFilePath?: string, options?: MonitoringStoreOptions) {
    const safeEnv = options?.env || process.env;
    this.appEnv = resolveServerAppEnvironment(safeEnv);
    this.filePath = resolveMonitoringStorePath({
      customFilePath,
      env: safeEnv,
      cwd: options?.cwd,
    });
    this.data = this.loadFromDisk();
  }

  public getFilePath(): string {
    return this.filePath;
  }

  public getAppEnv(): ServerAppEnvironmentMode {
    return this.appEnv;
  }

  public isAutoEmailAllowed(): boolean {
    return this.appEnv !== 'homologacao';
  }

  private loadFromDisk(): MonitoringStoreData {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<MonitoringStoreData>;
        return {
          ...createEmptyStore(),
          ...parsed,
          ownerEmail: PLATFORM_OWNER_EMAIL,
          installations: parsed.installations && typeof parsed.installations === 'object' ? parsed.installations : {},
          dailyFirebaseUsage:
            parsed.dailyFirebaseUsage && typeof parsed.dailyFirebaseUsage === 'object'
              ? parsed.dailyFirebaseUsage
              : {},
          documents: parsed.documents && typeof parsed.documents === 'object' ? parsed.documents : {},
          syncSnapshots: parsed.syncSnapshots && typeof parsed.syncSnapshots === 'object' ? parsed.syncSnapshots : {},
          syncEvents: Array.isArray(parsed.syncEvents) ? parsed.syncEvents : [],
          backupHistory: Array.isArray(parsed.backupHistory) ? parsed.backupHistory : [],
          healthEvents: Array.isArray(parsed.healthEvents) ? parsed.healthEvents : [],
          emailLogs: Array.isArray(parsed.emailLogs) ? parsed.emailLogs : [],
          dedupState: parsed.dedupState && typeof parsed.dedupState === 'object' ? parsed.dedupState : {},
        };
      }
    } catch {
      // Se o arquivo estiver corrompido ou ilegível, inicia limpo sem travar o ERP
    }
    return createEmptyStore();
  }

  private persist(): void {
    this.data.updatedAt = new Date().toISOString();
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tempPath = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tempPath, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tempPath, this.filePath);
    } catch (err) {
      console.error('[MonitoringStore] Erro ao gravar persistência de monitoramento:', err);
    }
  }

  public getSnapshot(): MonitoringStoreData {
    return this.data;
  }

  public upsertInstallation(input: {
    installationId?: string;
    installationMode?: InstallationMode;
    projectId?: string;
    databaseId?: string;
    companyId: string;
    companyName: string;
    companyTradeName?: string;
    companyType?: string;
  }): InstallationRecord {
    const now = new Date().toISOString();
    const installationId =
      input.installationId?.trim() ||
      buildInstallationId({
        installationMode: input.installationMode,
        projectId: input.projectId,
        companyId: input.companyId,
      });

    const existing = this.data.installations[installationId];
    const next: InstallationRecord = {
      installationId,
      installationMode: input.installationMode === 'local' ? 'local' : existing?.installationMode || 'cloud',
      projectId: input.projectId || existing?.projectId || FIREBASE_RUNTIME_CONFIG.projectId,
      databaseId: input.databaseId || existing?.databaseId || FIREBASE_RUNTIME_CONFIG.databaseId,
      companyId: input.companyId || existing?.companyId || 'comp-matriz',
      companyName: input.companyName || existing?.companyName || 'Empresa Matriz',
      companyTradeName: input.companyTradeName || existing?.companyTradeName,
      companyType: input.companyType || existing?.companyType || 'matriz',
      firstSeenAt: existing?.firstSeenAt || now,
      lastSeenAt: now,
    };

    this.data.installations[installationId] = next;
    this.persist();
    return next;
  }

  public recordFirebaseOperations(input: {
    installationId: string;
    companyId: string;
    companyName: string;
    reads?: number;
    writes?: number;
    deletes?: number;
    realtimeUpdates?: number;
    dateKey?: string;
  }): DailyFirebaseUsageRecord {
    const date = input.dateKey || getBrazilDateKey();
    const key = `${date}::${input.installationId}`;
    const existing = this.data.dailyFirebaseUsage[key];
    const safeNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(100000, Math.round(v)) : 0);

    const next: DailyFirebaseUsageRecord = {
      date,
      installationId: input.installationId,
      companyId: input.companyId,
      companyName: input.companyName,
      reads: (existing?.reads || 0) + safeNum(input.reads),
      writes: (existing?.writes || 0) + safeNum(input.writes),
      deletes: (existing?.deletes || 0) + safeNum(input.deletes),
      realtimeUpdates: (existing?.realtimeUpdates || 0) + safeNum(input.realtimeUpdates),
      source: 'erp_observed_operations',
      lastUpdatedAt: new Date().toISOString(),
    };

    this.data.dailyFirebaseUsage[key] = next;

    // Retenção de até MAX_DAILY_USAGE_DAYS dias mais recentes
    const keys = Object.keys(this.data.dailyFirebaseUsage).sort();
    const uniqueDates = Array.from(new Set(keys.map((k) => k.split('::')[0]))).sort();
    if (uniqueDates.length > MAX_DAILY_USAGE_DAYS) {
      const cutoffDate = uniqueDates[uniqueDates.length - MAX_DAILY_USAGE_DAYS];
      for (const k of keys) {
        if (k.split('::')[0] < cutoffDate) {
          delete this.data.dailyFirebaseUsage[k];
        }
      }
    }

    this.persist();
    return next;
  }

  public recordDocumentSize(input: {
    installationId: string;
    companyId: string;
    companyName: string;
    documentPath: string;
    bytes: number;
    maxBytes?: number;
    collectionBreakdown?: DocumentCollectionSlice[];
  }): {
    record: DocumentMonitorRecord;
    previousLevel: DocumentThresholdLevel;
    levelEscalated: boolean;
  } {
    const now = new Date().toISOString();
    const docKey = `${input.installationId}::${input.documentPath}`;
    const maxBytes =
      typeof input.maxBytes === 'number' && input.maxBytes > 0 ? input.maxBytes : FIRESTORE_MAX_DOCUMENT_BYTES;
    const safeBytes = Math.max(0, Math.round(input.bytes));
    const percent = Math.round((safeBytes / maxBytes) * 1000) / 10;
    const level = classifyDocumentThreshold(percent);

    const existing = this.data.documents[docKey];
    const previousLevel: DocumentThresholdLevel = existing?.currentLevel || 'normal';
    const history = existing?.history ? [...existing.history] : [];
    const lastPoint = history[history.length - 1];

    const shouldAppendPoint =
      !lastPoint ||
      lastPoint.level !== level ||
      Math.abs(lastPoint.bytes - safeBytes) >= 4096 ||
      Math.abs(lastPoint.percent - percent) >= 0.5 ||
      Date.now() - new Date(lastPoint.timestamp).getTime() >= 15 * 60 * 1000;

    if (shouldAppendPoint) {
      history.push({
        timestamp: now,
        bytes: safeBytes,
        percent,
        level,
      });
      if (history.length > MAX_DOC_HISTORY_POINTS) {
        history.splice(0, history.length - MAX_DOC_HISTORY_POINTS);
      }
    }

    const record: DocumentMonitorRecord = {
      documentPath: input.documentPath,
      installationId: input.installationId,
      companyId: input.companyId,
      companyName: input.companyName,
      currentBytes: safeBytes,
      maxBytes,
      currentPercent: percent,
      currentLevel: level,
      lastMeasuredAt: now,
      collectionBreakdown: Array.isArray(input.collectionBreakdown)
        ? input.collectionBreakdown.slice(0, 20)
        : existing?.collectionBreakdown || [],
      history,
    };

    this.data.documents[docKey] = record;

    const levelOrder: Record<DocumentThresholdLevel, number> = {
      normal: 0,
      informativo: 1,
      atencao: 2,
      critico: 3,
    };
    const levelEscalated = levelOrder[level] > levelOrder[previousLevel];

    this.persist();
    return { record, previousLevel, levelEscalated };
  }

  public recordSyncStatus(input: {
    installationId: string;
    companyId: string;
    companyName: string;
    status: SyncStateSnapshot['status'];
    isOnline: boolean;
    pendingCount: number;
    failedCount: number;
    retryAttemptsDelta?: number;
    lastSyncAt: string | null;
    lastAttemptAt?: string | null;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    pendingOperations?: SyncPendingOpSummary[];
    event?: Omit<SyncEventRecord, 'id' | 'timestamp' | 'installationId' | 'companyId' | 'companyName'>;
  }): SyncStateSnapshot {
    const now = new Date().toISOString();
    const existing = this.data.syncSnapshots[input.installationId];
    const retryDelta =
      typeof input.retryAttemptsDelta === 'number' && input.retryAttemptsDelta > 0
        ? Math.round(input.retryAttemptsDelta)
        : 0;

    const next: SyncStateSnapshot = {
      installationId: input.installationId,
      companyId: input.companyId,
      companyName: input.companyName,
      status: input.status,
      isOnline: Boolean(input.isOnline),
      pendingCount: Math.max(0, Math.round(input.pendingCount || 0)),
      failedCount: Math.max(0, Math.round(input.failedCount || 0)),
      retryAttemptsTotal: (existing?.retryAttemptsTotal || 0) + retryDelta,
      lastSyncAt: input.lastSyncAt ?? existing?.lastSyncAt ?? null,
      lastAttemptAt: input.lastAttemptAt ?? now,
      lastErrorCode: input.lastErrorCode,
      lastErrorMessage: input.lastErrorMessage,
      pendingOperations: Array.isArray(input.pendingOperations)
        ? input.pendingOperations.slice(0, 30)
        : existing?.pendingOperations || [],
      updatedAt: now,
    };

    this.data.syncSnapshots[input.installationId] = next;

    if (input.event) {
      this.data.syncEvents.unshift({
        id: `sync-${crypto.randomUUID().slice(0, 12)}`,
        timestamp: now,
        installationId: input.installationId,
        companyId: input.companyId,
        companyName: input.companyName,
        ...input.event,
      });
      if (this.data.syncEvents.length > MAX_SYNC_EVENTS) {
        this.data.syncEvents.length = MAX_SYNC_EVENTS;
      }
    }

    this.persist();
    return next;
  }

  public recordBackupExecution(input: Omit<BackupExecutionRecord, 'id' | 'timestamp'>): BackupExecutionRecord {
    const record: BackupExecutionRecord = {
      id: `bkp-${crypto.randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      ...input,
    };
    this.data.backupHistory.unshift(record);
    if (this.data.backupHistory.length > MAX_BACKUP_HISTORY) {
      this.data.backupHistory.length = MAX_BACKUP_HISTORY;
    }
    this.persist();
    return record;
  }

  public recordHealthEvent(
    input: Omit<SystemHealthEvent, 'id' | 'timestamp' | 'acknowledged' | 'acknowledgedAt'>
  ): SystemHealthEvent {
    const record: SystemHealthEvent = {
      id: `evt-${crypto.randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      acknowledged: false,
      ...input,
    };
    this.data.healthEvents.unshift(record);
    if (this.data.healthEvents.length > MAX_HEALTH_EVENTS) {
      this.data.healthEvents.length = MAX_HEALTH_EVENTS;
    }
    this.persist();
    return record;
  }

  public acknowledgeHealthEvent(eventId: string): boolean {
    const found = this.data.healthEvents.find((e) => e.id === eventId);
    if (!found) return false;
    found.acknowledged = true;
    found.acknowledgedAt = new Date().toISOString();
    this.persist();
    return true;
  }

  public shouldSendDedupedAlert(params: {
    dedupKey: string;
    severity: MonitoringSeverity;
    cooldownMs: number;
    thresholdPercent?: number;
    forceEscalate?: boolean;
  }): { allowed: boolean; reason?: string } {
    // Em ambiente de homologação, envios automáticos de e-mail permanecem rigorosamente desabilitados
    if (!this.isAutoEmailAllowed()) {
      return {
        allowed: false,
        reason: 'Envio de e-mails automáticos desabilitado no ambiente de homologação.',
      };
    }

    const existing = this.data.dedupState[params.dedupKey];
    const nowMs = Date.now();

    if (!existing || !existing.lastDispatchedAt) {
      return { allowed: true };
    }

    if (params.forceEscalate) {
      return { allowed: true };
    }

    const severityRank: Record<MonitoringSeverity, number> = {
      informativo: 1,
      atencao: 2,
      critico: 3,
    };

    if (severityRank[params.severity] > severityRank[existing.lastSeverity]) {
      return { allowed: true };
    }

    if (
      typeof params.thresholdPercent === 'number' &&
      typeof existing.lastThresholdPercent === 'number' &&
      params.thresholdPercent > existing.lastThresholdPercent
    ) {
      return { allowed: true };
    }

    const elapsedMs = nowMs - new Date(existing.lastDispatchedAt).getTime();
    if (elapsedMs < params.cooldownMs) {
      const remainingMin = Math.max(1, Math.ceil((params.cooldownMs - elapsedMs) / 60000));
      return {
        allowed: false,
        reason: `Notificação já registrada recentemente para a mesma condição (aguardando intervalo de ${remainingMin} min).`,
      };
    }

    return { allowed: true };
  }

  public markDedupAlertResult(params: {
    dedupKey: string;
    severity: MonitoringSeverity;
    dispatched: boolean;
    thresholdPercent?: number;
  }): void {
    const now = new Date().toISOString();
    const existing = this.data.dedupState[params.dedupKey];
    this.data.dedupState[params.dedupKey] = {
      dedupKey: params.dedupKey,
      lastTriggeredAt: now,
      lastDispatchedAt: params.dispatched ? now : existing?.lastDispatchedAt || null,
      lastSeverity: params.dispatched ? params.severity : existing?.lastSeverity || params.severity,
      lastThresholdPercent: params.dispatched
        ? params.thresholdPercent ?? existing?.lastThresholdPercent
        : existing?.lastThresholdPercent,
      suppressedCount: params.dispatched ? 0 : (existing?.suppressedCount || 0) + 1,
    };
    this.persist();
  }

  public recordEmailLog(input: Omit<EmailDispatchLog, 'id' | 'timestamp'>): EmailDispatchLog {
    const log: EmailDispatchLog = {
      id: `mail-${crypto.randomUUID().slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      ...input,
    };
    this.data.emailLogs.unshift(log);
    if (this.data.emailLogs.length > MAX_EMAIL_LOGS) {
      this.data.emailLogs.length = MAX_EMAIL_LOGS;
    }
    this.persist();
    return log;
  }
}

export const defaultMonitoringStore = new MonitoringStore();
