import { onAuthStateChanged } from 'firebase/auth';
import {
  auth,
  FIREBASE_DATABASE_ID,
  FIREBASE_PROJECT_ID,
  MASTER_ADMIN_EMAIL,
} from './firebase';
import { Database, DatabaseState } from './db';

export type MonitoringSeverity = 'informativo' | 'atencao' | 'critico';
export type DocumentThresholdLevel = 'normal' | 'informativo' | 'atencao' | 'critico';

export interface PlatformOwnerAuthState {
  checked: boolean;
  checking: boolean;
  authorized: boolean;
  email: string | null;
  uid: string | null;
  verifiedAt: string | null;
}

export interface MonitoringDashboardResponse {
  authorized: true;
  ownerEmail: string;
  verifiedCaller: {
    uid: string;
    email: string;
  };
  serverTime: string;
  filterInstallationId: string;
  installations: Array<{
    installationId: string;
    installationMode: 'cloud' | 'local';
    projectId: string;
    databaseId: string;
    companyId: string;
    companyName: string;
    companyTradeName?: string;
    companyType?: string;
    firstSeenAt: string;
    lastSeenAt: string;
  }>;
  firebaseProject: {
    projectId: string;
    databaseId: string;
    consoleUsageUrl: string | null;
    consoleBillingUrl: string | null;
    freeTierReference: {
      dailyReads: number;
      dailyWritesStandard: number;
      dailyWritesEnterprise: number;
      dailyDeletes: number;
      maxDocumentBytes: number;
    };
    dataSourceTransparency: {
      observedMetricsAvailable: boolean;
      observedMetricsLabel: string;
      cloudMonitoringApiAvailable: boolean;
      cloudBillingApiAvailable: boolean;
      limitationNotice: string;
    };
  };
  firebaseUsage: {
    today: {
      date: string;
      reads: number;
      writes: number;
      deletes: number;
      realtimeUpdates: number;
      lastUpdatedAt: string | null;
    };
    history: Array<{
      date: string;
      reads: number;
      writes: number;
      deletes: number;
      realtimeUpdates: number;
      lastUpdatedAt: string;
    }>;
    exceedsFreeTierReference: {
      reads: boolean;
      writesStandard: boolean;
      writesEnterprise: boolean;
      deletes: boolean;
    };
  };
  documentMonitoring: {
    maxBytes: number;
    thresholds: {
      informativo: number;
      atencao: number;
      critico: number;
    };
    documents: Array<{
      documentPath: string;
      installationId: string;
      companyId: string;
      companyName: string;
      currentBytes: number;
      maxBytes: number;
      currentPercent: number;
      currentLevel: DocumentThresholdLevel;
      lastMeasuredAt: string;
      collectionBreakdown: Array<{
        key: string;
        bytes: number;
        count: number;
        percentOfDoc: number;
      }>;
      history: Array<{
        timestamp: string;
        bytes: number;
        percent: number;
        level: DocumentThresholdLevel;
      }>;
    }>;
  };
  syncMonitoring: {
    snapshots: Array<{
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
      pendingOperations: Array<{
        id: string;
        entityType: string;
        label: string;
        status: string;
        attempts: number;
        updatedAt: string;
        errorCode?: string;
        lastError?: string;
      }>;
      updatedAt: string;
    }>;
    recentEvents: Array<{
      id: string;
      timestamp: string;
      installationId: string;
      companyId: string;
      companyName: string;
      eventType: string;
      severity: MonitoringSeverity;
      errorCode?: string;
      message: string;
      attempts: number;
      pendingCount: number;
    }>;
    totals: {
      pendingOperations: number;
      failedOperations: number;
      retryAttempts: number;
      communicationErrorsCount: number;
      syncFailuresCount: number;
    };
  };
  backupMonitoring: {
    latestBackup: BackupLogItem | null;
    latestSuccessfulBackup: BackupLogItem | null;
    failureCount: number;
    totalExecuted: number;
    recoveryStatus: {
      level: 'saudavel' | 'atencao' | 'critico';
      summary: string;
    };
    history: BackupLogItem[];
  };
  systemHealth: {
    unacknowledgedCount: number;
    criticalOpenCount: number;
    events: Array<{
      id: string;
      timestamp: string;
      installationId: string;
      companyId: string;
      companyName: string;
      category: string;
      eventType: string;
      severity: MonitoringSeverity;
      title: string;
      description: string;
      interventionGuidance: string;
      acknowledged: boolean;
      acknowledgedAt?: string;
    }>;
  };
  emailNotifications: {
    config: {
      configured: boolean;
      provider: 'smtp' | 'resend' | 'none';
      recipient: string;
      fromAddress: string | null;
      cooldownMinutesDefault: number;
      docAlertCooldownMinutes: number;
      missingEnvVars: string[];
      setupHint: string;
    };
    logs: Array<{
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
    }>;
  };
}

export interface BackupLogItem {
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

const MAX_DOC_BYTES = 1048576;

function isBrowserRuntime(): boolean {
  return typeof window !== 'undefined' && typeof fetch === 'function';
}

function estimateUtf8Bytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(json).length;
    }
    return json.length;
  } catch {
    return 0;
  }
}

function getActiveCompanyContext() {
  try {
    const state = Database.getState();
    const matriz = state.companies?.find((c) => c.type === 'matriz') || state.companies?.[0];
    const active = state.companies?.find((c) => c.id === state.currentCompanyId) || matriz;
    return {
      companyId: active?.id || matriz?.id || 'comp-matriz',
      companyName: active?.name || matriz?.name || 'Empresa Matriz',
      companyTradeName: active?.tradeName || matriz?.tradeName || active?.name || 'Empresa Matriz',
      companyType: active?.type || 'matriz',
    };
  } catch {
    return {
      companyId: 'comp-matriz',
      companyName: 'Empresa Matriz',
      companyTradeName: 'Empresa Matriz',
      companyType: 'matriz',
    };
  }
}

function detectInstallationMode(): 'cloud' | 'local' {
  if (!isBrowserRuntime()) return 'cloud';
  const host = (window.location.hostname || '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')) {
    return 'local';
  }
  return 'cloud';
}

function computeCollectionBreakdown(state: DatabaseState | Record<string, unknown>, totalBytes: number) {
  if (!state || typeof state !== 'object') return [];
  const entries: Array<{ key: string; bytes: number; count: number; percentOfDoc: number }> = [];
  const safeTotal = Math.max(1, totalBytes);
  for (const [key, val] of Object.entries(state)) {
    if (val === undefined || val === null) continue;
    const bytes = estimateUtf8Bytes(val);
    if (bytes < 512) continue;
    const count = Array.isArray(val) ? val.length : typeof val === 'object' ? Object.keys(val).length : 1;
    entries.push({
      key,
      bytes,
      count,
      percentOfDoc: Math.round((bytes / safeTotal) * 1000) / 10,
    });
  }
  return entries.sort((a, b) => b.bytes - a.bytes).slice(0, 12);
}

class MonitoringClientImpl {
  private authState: PlatformOwnerAuthState = {
    checked: false,
    checking: false,
    authorized: false,
    email: null,
    uid: null,
    verifiedAt: null,
  };

  private authListeners = new Set<(state: PlatformOwnerAuthState) => void>();
  private initializedAuthWatcher = false;
  private lastVerifiedUid: string | null = null;

  private pendingOps = { reads: 0, writes: 0, deletes: 0, realtimeUpdates: 0 };
  private opsFlushTimer: ReturnType<typeof setTimeout> | null = null;

  private lastReportedDocBytes = -1;
  private lastReportedDocAt = 0;
  private lastReportedDocBand = 0;
  private lastSyncHeartbeatAt = 0;

  public init(): void {
    if (!isBrowserRuntime() || this.initializedAuthWatcher) return;
    this.initializedAuthWatcher = true;

    onAuthStateChanged(auth, (fbUser) => {
      if (!fbUser) {
        this.lastVerifiedUid = null;
        this.setAuthState({
          checked: true,
          checking: false,
          authorized: false,
          email: null,
          uid: null,
          verifiedAt: null,
        });
        return;
      }

      const email = (fbUser.email || '').trim().toLowerCase();
      if (email !== MASTER_ADMIN_EMAIL.toLowerCase()) {
        // Perfis comuns e admins de empresas clientes nunca recebem autorização
        this.lastVerifiedUid = fbUser.uid;
        this.setAuthState({
          checked: true,
          checking: false,
          authorized: false,
          email,
          uid: fbUser.uid,
          verifiedAt: null,
        });
        return;
      }

      // Validação obrigatória no backend via Firebase ID Token criptograficamente assinado
      void this.verifyPlatformOwnerAccess(true);
    });
  }

  private setAuthState(next: PlatformOwnerAuthState): void {
    this.authState = next;
    this.authListeners.forEach((cb) => {
      try {
        cb({ ...next });
      } catch {
        // ignore subscriber errors
      }
    });
  }

  public getAuthState(): PlatformOwnerAuthState {
    if (!this.initializedAuthWatcher && isBrowserRuntime()) {
      this.init();
    }
    return { ...this.authState };
  }

  public isPlatformOwnerVerified(): boolean {
    return this.authState.checked && this.authState.authorized;
  }

  public subscribeAuth(listener: (state: PlatformOwnerAuthState) => void): () => void {
    if (!this.initializedAuthWatcher && isBrowserRuntime()) {
      this.init();
    }
    this.authListeners.add(listener);
    listener({ ...this.authState });
    return () => {
      this.authListeners.delete(listener);
    };
  }

  public async verifyPlatformOwnerAccess(force = false): Promise<PlatformOwnerAuthState> {
    if (!isBrowserRuntime()) {
      return { ...this.authState };
    }

    const fbUser = auth.currentUser;
    if (!fbUser) {
      this.setAuthState({
        checked: true,
        checking: false,
        authorized: false,
        email: null,
        uid: null,
        verifiedAt: null,
      });
      return { ...this.authState };
    }

    if (!force && this.authState.checked && this.lastVerifiedUid === fbUser.uid && !this.authState.checking) {
      return { ...this.authState };
    }

    this.setAuthState({
      ...this.authState,
      checking: true,
    });

    try {
      const idToken = await fbUser.getIdToken();
      const res = await fetch('/api/monitoring/auth-check', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${idToken}`,
          Accept: 'application/json',
        },
      });

      if (!res.ok) {
        this.lastVerifiedUid = fbUser.uid;
        this.setAuthState({
          checked: true,
          checking: false,
          authorized: false,
          email: (fbUser.email || '').trim().toLowerCase() || null,
          uid: fbUser.uid,
          verifiedAt: null,
        });
        return { ...this.authState };
      }

      const data = (await res.json()) as {
        authorized?: boolean;
        email?: string;
        uid?: string;
        verifiedAt?: string;
      };

      const isAuthorized =
        data.authorized === true &&
        typeof data.email === 'string' &&
        data.email.trim().toLowerCase() === MASTER_ADMIN_EMAIL.toLowerCase();

      this.lastVerifiedUid = fbUser.uid;
      this.setAuthState({
        checked: true,
        checking: false,
        authorized: isAuthorized,
        email: data.email || null,
        uid: data.uid || fbUser.uid,
        verifiedAt: isAuthorized ? data.verifiedAt || new Date().toISOString() : null,
      });
      return { ...this.authState };
    } catch {
      this.setAuthState({
        checked: true,
        checking: false,
        authorized: false,
        email: (fbUser.email || '').trim().toLowerCase() || null,
        uid: fbUser.uid,
        verifiedAt: null,
      });
      return { ...this.authState };
    }
  }

  private async postIngest(payload: Record<string, unknown>): Promise<void> {
    if (!isBrowserRuntime()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const fbUser = auth.currentUser;
    if (!fbUser) return;

    try {
      const idToken = await fbUser.getIdToken();
      const comp = getActiveCompanyContext();
      await fetch('/api/monitoring/ingest', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${idToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          installationMode: detectInstallationMode(),
          projectId: FIREBASE_PROJECT_ID,
          databaseId: FIREBASE_DATABASE_ID,
          companyId: comp.companyId,
          companyName: comp.companyName,
          companyTradeName: comp.companyTradeName,
          companyType: comp.companyType,
          ...payload,
        }),
      });
    } catch {
      // Telemetria nunca pode bloquear nem lançar erro nas telas operacionais do ERP
    }
  }

  public recordFirebaseOps(delta: {
    reads?: number;
    writes?: number;
    deletes?: number;
    realtimeUpdates?: number;
  }): void {
    if (!isBrowserRuntime()) return;
    this.pendingOps.reads += Math.max(0, Math.round(delta.reads || 0));
    this.pendingOps.writes += Math.max(0, Math.round(delta.writes || 0));
    this.pendingOps.deletes += Math.max(0, Math.round(delta.deletes || 0));
    this.pendingOps.realtimeUpdates += Math.max(0, Math.round(delta.realtimeUpdates || 0));

    if (!this.opsFlushTimer) {
      this.opsFlushTimer = setTimeout(() => {
        this.opsFlushTimer = null;
        const batch = { ...this.pendingOps };
        this.pendingOps = { reads: 0, writes: 0, deletes: 0, realtimeUpdates: 0 };
        if (batch.reads > 0 || batch.writes > 0 || batch.deletes > 0 || batch.realtimeUpdates > 0) {
          void this.postIngest({
            kind: 'firebase_ops',
            ...batch,
          });
        }
      }, 6000);
    }
  }

  public reportDocumentSize(params: {
    documentPath: string;
    bytes: number;
    stateForBreakdown?: DatabaseState | Record<string, unknown> | null;
  }): void {
    if (!isBrowserRuntime() || !Number.isFinite(params.bytes) || params.bytes <= 0) return;

    const pct = (params.bytes / MAX_DOC_BYTES) * 100;
    const band = pct >= 95 ? 95 : pct >= 85 ? 85 : pct >= 70 ? 70 : 0;
    const now = Date.now();
    const bytesChangedSignificantly = Math.abs(params.bytes - this.lastReportedDocBytes) >= 8192;
    const bandChanged = band !== this.lastReportedDocBand;
    const intervalElapsed = now - this.lastReportedDocAt >= 120_000;

    if (!bandChanged && !bytesChangedSignificantly && !intervalElapsed) {
      return;
    }

    this.lastReportedDocBytes = params.bytes;
    this.lastReportedDocBand = band;
    this.lastReportedDocAt = now;

    const breakdown = params.stateForBreakdown
      ? computeCollectionBreakdown(params.stateForBreakdown, params.bytes)
      : [];

    void this.postIngest({
      kind: 'document_size',
      documentPath: params.documentPath,
      bytes: Math.round(params.bytes),
      maxBytes: MAX_DOC_BYTES,
      collectionBreakdown: breakdown,
    });
  }

  public reportSyncEvent(params: {
    status: 'connected' | 'syncing' | 'offline' | 'error' | 'pending';
    isOnline: boolean;
    pendingCount: number;
    failedCount: number;
    retryAttemptsDelta?: number;
    lastSyncAt: string | null;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    pendingOperations?: Array<{
      id: string;
      entityType: string;
      label: string;
      status: string;
      attempts: number;
      updatedAt: string;
      errorCode?: string;
      lastError?: string;
    }>;
    eventType?:
      | 'sync_success'
      | 'sync_failure'
      | 'communication_error'
      | 'quota_exceeded'
      | 'retry_attempt'
      | 'permission_denied'
      | 'document_too_large';
  }): void {
    if (!isBrowserRuntime()) return;

    const isCriticalOrError =
      params.eventType === 'sync_failure' ||
      params.eventType === 'communication_error' ||
      params.eventType === 'quota_exceeded' ||
      params.eventType === 'permission_denied' ||
      params.eventType === 'document_too_large' ||
      params.eventType === 'retry_attempt';

    const now = Date.now();
    if (!isCriticalOrError && now - this.lastSyncHeartbeatAt < 30_000) {
      return;
    }
    this.lastSyncHeartbeatAt = now;

    void this.postIngest({
      kind: 'sync_status',
      ...params,
    });
  }

  public reportBackupEvent(params: {
    backupType: 'local' | 'remote_firestore';
    status: 'sucesso' | 'falha';
    fileName?: string;
    totalRecords?: number;
    collectionsCount?: number;
    confirmedInCloud?: boolean;
    hasPendingSync?: boolean;
    operatorName?: string;
    operatorRole?: string;
    errorMessage?: string;
  }): void {
    if (!isBrowserRuntime()) return;
    void this.postIngest({
      kind: 'backup_event',
      ...params,
    });
  }

  public reportHealthEvent(params: {
    category: 'documento' | 'sincronizacao' | 'comunicacao' | 'backup' | 'integridade' | 'sistema';
    eventType: string;
    severity: MonitoringSeverity;
    title: string;
    description: string;
    interventionGuidance?: string;
    notifyEmail?: boolean;
  }): void {
    if (!isBrowserRuntime()) return;
    void this.postIngest({
      kind: 'health_event',
      ...params,
    });
  }

  public async fetchDashboard(installationId = 'all'): Promise<MonitoringDashboardResponse> {
    const fbUser = auth.currentUser;
    if (!fbUser) {
      throw new Error('Autenticação obrigatória para consultar a Central de Monitoramento.');
    }

    const idToken = await fbUser.getIdToken();
    const qs = installationId && installationId !== 'all'
      ? `?installationId=${encodeURIComponent(installationId)}`
      : '';
    const res = await fetch(`/api/monitoring/dashboard${qs}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${idToken}`,
        Accept: 'application/json',
      },
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Acesso negado (HTTP ${res.status}).`);
    }
    return data as MonitoringDashboardResponse;
  }

  public async acknowledgeHealthEvent(eventId: string): Promise<void> {
    const fbUser = auth.currentUser;
    if (!fbUser) {
      throw new Error('Autenticação obrigatória.');
    }
    const idToken = await fbUser.getIdToken();
    const res = await fetch(`/api/monitoring/health/${encodeURIComponent(eventId)}/ack`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Falha ao confirmar evento.');
    }
  }

  public async sendTestEmail(): Promise<{
    ok: boolean;
    log: MonitoringDashboardResponse['emailNotifications']['logs'][number];
    config: MonitoringDashboardResponse['emailNotifications']['config'];
  }> {
    const fbUser = auth.currentUser;
    if (!fbUser) {
      throw new Error('Autenticação obrigatória.');
    }
    const idToken = await fbUser.getIdToken();
    const comp = getActiveCompanyContext();
    const res = await fetch('/api/monitoring/test-email', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        companyId: comp.companyId,
        companyName: comp.companyTradeName || comp.companyName,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Falha ao testar e-mail (HTTP ${res.status}).`);
    }
    return data;
  }
}

export const MonitoringClient = new MonitoringClientImpl();
