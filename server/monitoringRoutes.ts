import express from 'express';
import type { Router, Response } from 'express';
import {
  createRequireAuthenticatedUserMiddleware,
  createRequirePlatformOwnerMiddleware,
  FIREBASE_RUNTIME_CONFIG,
  isServerStagingEnvironment,
  PLATFORM_OWNER_EMAIL,
  type MonitoringAuthenticatedRequest,
} from './monitoringAuth.ts';
import {
  buildInstallationId,
  DOC_THRESHOLD_CRITICAL_PERCENT,
  DOC_THRESHOLD_INFO_PERCENT,
  DOC_THRESHOLD_WARNING_PERCENT,
  FIRESTORE_FREE_TIER_REFERENCE,
  FIRESTORE_MAX_DOCUMENT_BYTES,
  getBrazilDateKey,
  getDocumentThresholdPercentValue,
  type DocumentCollectionSlice,
  type InstallationMode,
  type MonitoringSeverity,
  type MonitoringStore,
  type SyncPendingOpSummary,
} from './monitoringStore.ts';
import {
  dispatchAdminAlertEmail,
  getEmailProviderConfigStatus,
  getMonitoringCooldownConfig,
  STAGING_EMAIL_DISABLED_MESSAGE,
} from './monitoringEmail.ts';

function sanitizeText(value: unknown, maxLen: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLen) || fallback;
}

function sanitizeNumber(value: unknown, min = 0, max = 10_000_000): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.max(min, Math.min(max, num));
}

function sanitizeSeverity(value: unknown): MonitoringSeverity {
  if (value === 'critico' || value === 'atencao' || value === 'informativo') {
    return value;
  }
  return 'informativo';
}

function sanitizeBreakdown(raw: unknown): DocumentCollectionSlice[] {
  if (!Array.isArray(raw)) return [];
  const result: DocumentCollectionSlice[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const key = sanitizeText(obj.key, 64);
    if (!key) continue;
    result.push({
      key,
      bytes: Math.round(sanitizeNumber(obj.bytes, 0, FIRESTORE_MAX_DOCUMENT_BYTES * 5)),
      count: Math.round(sanitizeNumber(obj.count, 0, 1_000_000)),
      percentOfDoc: Math.round(sanitizeNumber(obj.percentOfDoc, 0, 100) * 10) / 10,
    });
  }
  return result;
}

function sanitizePendingOps(raw: unknown): SyncPendingOpSummary[] {
  if (!Array.isArray(raw)) return [];
  const result: SyncPendingOpSummary[] = [];
  for (const item of raw.slice(0, 30)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = sanitizeText(obj.id, 80);
    if (!id) continue;
    result.push({
      id,
      entityType: sanitizeText(obj.entityType, 32, 'general'),
      label: sanitizeText(obj.label, 140, 'Operação pendente'),
      status: sanitizeText(obj.status, 32, 'pending'),
      attempts: Math.round(sanitizeNumber(obj.attempts, 0, 1000)),
      updatedAt: sanitizeText(obj.updatedAt, 64, new Date().toISOString()),
      errorCode: sanitizeText(obj.errorCode, 40) || undefined,
      lastError: sanitizeText(obj.lastError, 240) || undefined,
    });
  }
  return result;
}

function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

export function createMonitoringRouter(store: MonitoringStore): Router {
  const router = express.Router();

  // Rate limit leve em memória para evitar abuso de ingestão e disparos de teste
  const ingestRateMap = new Map<string, { windowStart: number; count: number }>();
  const testEmailLastSentMap = new Map<string, number>();

  const recordUnauthorizedAttempt = (ctx: {
    path: string;
    method: string;
    email?: string;
    uid?: string;
    reason: string;
  }) => {
    const installationId = buildInstallationId({
      installationMode: 'cloud',
      projectId: FIREBASE_RUNTIME_CONFIG.projectId,
      companyId: 'comp-matriz',
    });
    store.recordHealthEvent({
      installationId,
      companyId: 'comp-matriz',
      companyName: 'Plataforma Gestão Fácil',
      category: 'seguranca',
      eventType: 'UNAUTHORIZED_ACCESS_ATTEMPT',
      severity: 'atencao',
      title: 'Tentativa bloqueada de acesso à Central de Monitoramento',
      description: `${ctx.method} ${ctx.path} — ${ctx.reason}${ctx.email ? ` (E-mail: ${ctx.email})` : ''}`,
      interventionGuidance:
        'Nenhuma ação imediata necessária; o bloqueio foi aplicado no backend. Verifique se há tentativas recorrentes do mesmo usuário.',
    });
  };

  const requireAuthenticatedUser = createRequireAuthenticatedUserMiddleware();
  const requirePlatformOwner = createRequirePlatformOwnerMiddleware(recordUnauthorizedAttempt);

  router.use((_req, res, next) => {
    setNoStoreHeaders(res);
    next();
  });

  // =========================================================================
  // 1. VERIFICAÇÃO DE AUTORIZAÇÃO EXCLUSIVA NO BACKEND (somente Administrador Geral)
  // =========================================================================
  router.get('/auth-check', requirePlatformOwner, (req: MonitoringAuthenticatedRequest, res: Response) => {
    const caller = req.verifiedCaller!;
    res.json({
      authorized: true,
      role: 'platform_owner',
      email: caller.email,
      uid: caller.uid,
      verifiedAt: new Date().toISOString(),
    });
  });

  // =========================================================================
  // 2. INGESTÃO SOMENTE-ESCRITA DE TELEMETRIA OPERACIONAL (qualquer usuário autenticado)
  //    Nunca retorna dados de monitoramento, histórico ou status de e-mail.
  // =========================================================================
  router.post('/ingest', requireAuthenticatedUser, async (req: MonitoringAuthenticatedRequest, res: Response) => {
    const caller = req.verifiedCaller!;
    const nowMs = Date.now();
    const rateEntry = ingestRateMap.get(caller.uid);
    if (!rateEntry || nowMs - rateEntry.windowStart > 60_000) {
      ingestRateMap.set(caller.uid, { windowStart: nowMs, count: 1 });
    } else {
      rateEntry.count += 1;
      if (rateEntry.count > 120) {
        res.status(429).json({ accepted: false, error: 'Limite de telemetria excedido temporariamente.' });
        return;
      }
    }

    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    if (!body) {
      res.status(400).json({ accepted: false, error: 'Payload inválido.' });
      return;
    }

    const kind = sanitizeText(body.kind, 40);
    const companyId = sanitizeText(body.companyId, 64, 'comp-matriz');
    const companyName = sanitizeText(body.companyName, 140, 'Empresa Matriz');
    const companyTradeName = sanitizeText(body.companyTradeName, 140) || undefined;
    const companyType = sanitizeText(body.companyType, 32, 'matriz');
    const installationMode: InstallationMode = body.installationMode === 'local' ? 'local' : 'cloud';
    const projectId = sanitizeText(body.projectId, 128, FIREBASE_RUNTIME_CONFIG.projectId);
    const databaseId = sanitizeText(body.databaseId, 128, FIREBASE_RUNTIME_CONFIG.databaseId);

    const installation = store.upsertInstallation({
      installationMode,
      projectId,
      databaseId,
      companyId,
      companyName,
      companyTradeName,
      companyType,
    });

    const cooldowns = getMonitoringCooldownConfig();

    try {
      if (kind === 'firebase_ops') {
        const reads = sanitizeNumber(body.reads, 0, 50_000);
        const writes = sanitizeNumber(body.writes, 0, 50_000);
        const deletes = sanitizeNumber(body.deletes, 0, 50_000);
        const realtimeUpdates = sanitizeNumber(body.realtimeUpdates, 0, 50_000);

        if (reads > 0 || writes > 0 || deletes > 0 || realtimeUpdates > 0) {
          store.recordFirebaseOperations({
            installationId: installation.installationId,
            companyId: installation.companyId,
            companyName: installation.companyTradeName || installation.companyName,
            reads,
            writes,
            deletes,
            realtimeUpdates,
          });
        }

        res.status(202).json({ accepted: true });
        return;
      }

      if (kind === 'document_size') {
        const documentPath = sanitizeText(body.documentPath, 160, 'erp_sync/comp-matriz');
        const bytes = sanitizeNumber(body.bytes, 0, FIRESTORE_MAX_DOCUMENT_BYTES * 4);
        const maxBytes = sanitizeNumber(body.maxBytes, 1024, FIRESTORE_MAX_DOCUMENT_BYTES * 2) || FIRESTORE_MAX_DOCUMENT_BYTES;
        const collectionBreakdown = sanitizeBreakdown(body.collectionBreakdown);

        const { record, levelEscalated } = store.recordDocumentSize({
          installationId: installation.installationId,
          companyId: installation.companyId,
          companyName: installation.companyTradeName || installation.companyName,
          documentPath,
          bytes,
          maxBytes,
          collectionBreakdown,
        });

        if (record.currentLevel !== 'normal') {
          const thresholdPct = getDocumentThresholdPercentValue(record.currentLevel);
          const kb = Math.round(record.currentBytes / 1024);
          const maxKb = Math.round(record.maxBytes / 1024);
          const topSummary = record.collectionBreakdown
            .slice(0, 4)
            .map((c) => `${c.key}: ${Math.round(c.bytes / 1024)} KB (${c.count} reg.)`)
            .join(', ');

          const guidanceByLevel: Record<MonitoringSeverity, string> = {
            informativo:
              'Monitoramento preventivo (nível 70%). Nenhuma ação emergencial necessária hoje, mas recomenda-se acompanhar o ritmo de crescimento e planejar o particionamento em subcoleções.',
            atencao:
              'Atenção recomendada (nível 85%). Planeje a migração das coleções de maior volume para subcoleções independentes antes que o documento atinja o limite de 1 MiB do Firestore.',
            critico:
              'INTERVENÇÃO ADMINISTRATIVA URGENTE (nível 95%). O documento está prestes a atingir o limite rígido de 1 MiB do Firestore, o que pode impedir novas gravações na nuvem. Inicie imediatamente o plano de particionamento.',
          };

          const eventType = `DOC_SIZE_${thresholdPct}`;
          const description = `O documento ${record.documentPath} atingiu ${record.currentPercent.toFixed(1)}% do limite máximo (${kb} KB / ${maxKb} KB).${
            topSummary ? ` Maiores coleções: ${topSummary}.` : ''
          }`;

          const dedupKey = `${installation.installationId}:${record.documentPath}:doc_size_threshold`;

          const shouldNotify = store.shouldSendDedupedAlert({
            dedupKey,
            severity: record.currentLevel,
            cooldownMs: cooldowns.documentThresholdCooldownMs,
            thresholdPercent: thresholdPct,
            forceEscalate: levelEscalated,
          });

          if (shouldNotify.allowed) {
            store.recordHealthEvent({
              installationId: installation.installationId,
              companyId: installation.companyId,
              companyName: installation.companyTradeName || installation.companyName,
              category: 'documento',
              eventType,
              severity: record.currentLevel,
              title: `Documento ${record.documentPath} atingiu ${record.currentPercent.toFixed(1)}% (faixa ${thresholdPct}%)`,
              description,
              interventionGuidance: guidanceByLevel[record.currentLevel],
            });
          }

          await dispatchAdminAlertEmail(store, {
            installationId: installation.installationId,
            companyId: installation.companyId,
            companyName: installation.companyTradeName || installation.companyName,
            eventType,
            occurrenceTitle: `Limite preventivo de documento Firestore (${thresholdPct}%)`,
            description,
            severity: record.currentLevel,
            interventionGuidance: guidanceByLevel[record.currentLevel],
            dedupKey,
            cooldownMs: cooldowns.documentThresholdCooldownMs,
            thresholdPercent: thresholdPct,
            forceEscalate: levelEscalated,
          });
        }

        res.status(202).json({ accepted: true });
        return;
      }

      if (kind === 'sync_status') {
        const statusRaw = sanitizeText(body.status, 24, 'connected');
        const allowedStatus = new Set(['connected', 'syncing', 'offline', 'error', 'pending']);
        const status = (allowedStatus.has(statusRaw) ? statusRaw : 'connected') as
          | 'connected'
          | 'syncing'
          | 'offline'
          | 'error'
          | 'pending';

        const isOnline = body.isOnline !== false;
        const pendingCount = Math.round(sanitizeNumber(body.pendingCount, 0, 50_000));
        const failedCount = Math.round(sanitizeNumber(body.failedCount, 0, 50_000));
        const retryAttemptsDelta = Math.round(sanitizeNumber(body.retryAttemptsDelta, 0, 1000));
        const lastSyncAt = typeof body.lastSyncAt === 'string' ? sanitizeText(body.lastSyncAt, 64) : null;
        const lastErrorCode = typeof body.lastErrorCode === 'string' ? sanitizeText(body.lastErrorCode, 48) : null;
        const lastErrorMessage = typeof body.lastErrorMessage === 'string' ? sanitizeText(body.lastErrorMessage, 320) : null;
        const pendingOperations = sanitizePendingOps(body.pendingOperations);
        const eventTypeRaw = sanitizeText(body.eventType, 40);

        const validSyncEventTypes = new Set([
          'sync_success',
          'sync_failure',
          'communication_error',
          'quota_exceeded',
          'retry_attempt',
          'permission_denied',
          'document_too_large',
        ]);

        const eventSeverity: MonitoringSeverity =
          eventTypeRaw === 'document_too_large' || eventTypeRaw === 'quota_exceeded'
            ? 'critico'
            : eventTypeRaw === 'sync_failure' ||
              eventTypeRaw === 'communication_error' ||
              eventTypeRaw === 'permission_denied'
            ? 'atencao'
            : 'informativo';

        store.recordSyncStatus({
          installationId: installation.installationId,
          companyId: installation.companyId,
          companyName: installation.companyTradeName || installation.companyName,
          status,
          isOnline,
          pendingCount,
          failedCount,
          retryAttemptsDelta,
          lastSyncAt,
          lastErrorCode,
          lastErrorMessage,
          pendingOperations,
          ...(validSyncEventTypes.has(eventTypeRaw)
            ? {
                event: {
                  eventType: eventTypeRaw as
                    | 'sync_success'
                    | 'sync_failure'
                    | 'communication_error'
                    | 'quota_exceeded'
                    | 'retry_attempt'
                    | 'permission_denied'
                    | 'document_too_large',
                  severity: eventSeverity,
                  errorCode: lastErrorCode || undefined,
                  message: lastErrorMessage || `Evento de sincronização: ${eventTypeRaw}`,
                  attempts: retryAttemptsDelta || 1,
                  pendingCount,
                },
              }
            : {}),
        });

        const shouldAlertOnSyncEvent =
          eventTypeRaw === 'sync_failure' ||
          eventTypeRaw === 'communication_error' ||
          eventTypeRaw === 'quota_exceeded' ||
          eventTypeRaw === 'permission_denied' ||
          eventTypeRaw === 'document_too_large';

        if (shouldAlertOnSyncEvent) {
          const titleMap: Record<string, string> = {
            sync_failure: 'Falha de sincronização com o Firestore',
            communication_error: 'Erro de comunicação com o backend Firebase',
            quota_exceeded: 'Limite de cota do Firestore atingido',
            permission_denied: 'Permissão negada em operação de sincronização',
            document_too_large: 'Bloqueio de gravação: documento Firestore no limite de 1 MiB',
          };
          const guidanceMap: Record<string, string> = {
            sync_failure:
              'Verifique a Central de Monitoramento na aba Sincronização para inspecionar a fila pendente e o erro reportado.',
            communication_error:
              'Verifique a conectividade da estação cliente e a disponibilidade do projeto Firebase no Google Cloud.',
            quota_exceeded:
              'Verifique imediatamente o plano e faturamento (Blaze) e o consumo diário no console do Firebase.',
            permission_denied:
              'Verifique o perfil do usuário em /users/{uid} e o vínculo com a empresa na Central de Monitoramento.',
            document_too_large:
              'INTERVENÇÃO URGENTE: novas gravações na nuvem estão bloqueadas pelo limite de 1 MiB de erp_sync/comp-matriz.',
          };

          const description = `${lastErrorMessage || titleMap[eventTypeRaw]} (Operações pendentes: ${pendingCount}, falhas: ${failedCount}, código: ${lastErrorCode || eventTypeRaw}).`;
          const dedupKey = `${installation.installationId}:sync:${eventTypeRaw}:${lastErrorCode || 'default'}`;

          const dedupPreview = store.shouldSendDedupedAlert({
            dedupKey,
            severity: eventSeverity,
            cooldownMs: cooldowns.operationalCooldownMs,
          });

          if (dedupPreview.allowed) {
            store.recordHealthEvent({
              installationId: installation.installationId,
              companyId: installation.companyId,
              companyName: installation.companyTradeName || installation.companyName,
              category: eventTypeRaw === 'communication_error' ? 'comunicacao' : 'sincronizacao',
              eventType: eventTypeRaw.toUpperCase(),
              severity: eventSeverity,
              title: titleMap[eventTypeRaw],
              description,
              interventionGuidance: guidanceMap[eventTypeRaw],
            });
          }

          await dispatchAdminAlertEmail(store, {
            installationId: installation.installationId,
            companyId: installation.companyId,
            companyName: installation.companyTradeName || installation.companyName,
            eventType: eventTypeRaw.toUpperCase(),
            occurrenceTitle: titleMap[eventTypeRaw],
            description,
            severity: eventSeverity,
            interventionGuidance: guidanceMap[eventTypeRaw],
            dedupKey,
            cooldownMs: cooldowns.operationalCooldownMs,
          });
        }

        res.status(202).json({ accepted: true });
        return;
      }

      if (kind === 'backup_event') {
        const backupType = body.backupType === 'remote_firestore' ? 'remote_firestore' : 'local';
        const status = body.status === 'falha' ? 'falha' : 'sucesso';
        const fileName = sanitizeText(body.fileName, 160) || undefined;
        const totalRecords = Math.round(sanitizeNumber(body.totalRecords, 0, 5_000_000));
        const collectionsCount = Math.round(sanitizeNumber(body.collectionsCount, 0, 500));
        const confirmedInCloud = Boolean(body.confirmedInCloud);
        const hasPendingSync = Boolean(body.hasPendingSync);
        const operatorName = sanitizeText(body.operatorName, 120) || undefined;
        const operatorRole = sanitizeText(body.operatorRole, 40) || undefined;
        const errorMessage = sanitizeText(body.errorMessage, 320) || undefined;

        store.recordBackupExecution({
          installationId: installation.installationId,
          companyId: installation.companyId,
          companyName: installation.companyTradeName || installation.companyName,
          backupType,
          status,
          fileName,
          totalRecords,
          collectionsCount,
          confirmedInCloud,
          hasPendingSync,
          operatorName,
          operatorRole,
          errorMessage,
        });

        if (status === 'falha') {
          const description = `Falha na execução do backup (${backupType === 'remote_firestore' ? 'Nuvem Firestore' : 'Local Inteligente'}). Motivo: ${
            errorMessage || 'erro não detalhado'
          }.`;
          const guidance =
            'Verifique a integridade do armazenamento local/nuvem e oriente o cliente a realizar novo backup na aba Backup & Restauração.';
          const dedupKey = `${installation.installationId}:backup_failure:${backupType}`;

          store.recordHealthEvent({
            installationId: installation.installationId,
            companyId: installation.companyId,
            companyName: installation.companyTradeName || installation.companyName,
            category: 'backup',
            eventType: 'BACKUP_FAILURE',
            severity: 'critico',
            title: `Falha no backup (${backupType === 'remote_firestore' ? 'Nuvem' : 'Local'})`,
            description,
            interventionGuidance: guidance,
          });

          await dispatchAdminAlertEmail(store, {
            installationId: installation.installationId,
            companyId: installation.companyId,
            companyName: installation.companyTradeName || installation.companyName,
            eventType: 'BACKUP_FAILURE',
            occurrenceTitle: 'Falha na geração de backup do ERP',
            description,
            severity: 'critico',
            interventionGuidance: guidance,
            dedupKey,
            cooldownMs: cooldowns.operationalCooldownMs,
          });
        }

        res.status(202).json({ accepted: true });
        return;
      }

      if (kind === 'health_event') {
        const allowedCategories = new Set([
          'documento',
          'sincronizacao',
          'comunicacao',
          'backup',
          'integridade',
          'sistema',
        ]);
        const categoryRaw = sanitizeText(body.category, 32, 'sistema');
        const category = (allowedCategories.has(categoryRaw) ? categoryRaw : 'sistema') as
          | 'documento'
          | 'sincronizacao'
          | 'comunicacao'
          | 'backup'
          | 'integridade'
          | 'sistema';
        const eventType = sanitizeText(body.eventType, 64, 'SYSTEM_HEALTH_EVENT').toUpperCase();
        const severity = sanitizeSeverity(body.severity);
        const title = sanitizeText(body.title, 160, 'Evento técnico registrado');
        const description = sanitizeText(body.description, 500, 'Ocorrência técnica registrada no ERP.');
        const interventionGuidance = sanitizeText(
          body.interventionGuidance,
          320,
          severity === 'critico'
            ? 'Intervenção administrativa recomendada: verifique a Central de Monitoramento.'
            : 'Acompanhe a evolução na Central de Monitoramento.'
        );
        const notifyEmail = Boolean(body.notifyEmail) || severity === 'critico' || category === 'integridade';

        store.recordHealthEvent({
          installationId: installation.installationId,
          companyId: installation.companyId,
          companyName: installation.companyTradeName || installation.companyName,
          category,
          eventType,
          severity,
          title,
          description,
          interventionGuidance,
        });

        if (notifyEmail) {
          const dedupKey = `${installation.installationId}:health:${category}:${eventType}`;
          await dispatchAdminAlertEmail(store, {
            installationId: installation.installationId,
            companyId: installation.companyId,
            companyName: installation.companyTradeName || installation.companyName,
            eventType,
            occurrenceTitle: title,
            description,
            severity,
            interventionGuidance,
            dedupKey,
            cooldownMs: cooldowns.operationalCooldownMs,
          });
        }

        res.status(202).json({ accepted: true });
        return;
      }

      res.status(400).json({ accepted: false, error: 'Tipo de evento de telemetria desconhecido.' });
    } catch (err) {
      console.error('[MonitoringRoutes] Erro ao processar ingestão:', err);
      res.status(500).json({ accepted: false, error: 'Falha interna ao registrar telemetria.' });
    }
  });

  // =========================================================================
  // 3. PAINEL COMPLETO DA CENTRAL DE MONITORAMENTO (exclusivo Administrador Geral)
  // =========================================================================
  router.get('/dashboard', requirePlatformOwner, (req: MonitoringAuthenticatedRequest, res: Response) => {
    const caller = req.verifiedCaller!;
    const snapshot = store.getSnapshot();
    const filterInstallationId =
      typeof req.query.installationId === 'string' && req.query.installationId.trim() !== '' && req.query.installationId !== 'all'
        ? sanitizeText(req.query.installationId, 160)
        : null;

    const installations = Object.values(snapshot.installations).sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt)
    );

    const matchesFilter = (instId: string) => !filterInstallationId || instId === filterInstallationId;

    const usageEntries = Object.values(snapshot.dailyFirebaseUsage).filter((u) => matchesFilter(u.installationId));
    const usageByDateMap = new Map<
      string,
      { date: string; reads: number; writes: number; deletes: number; realtimeUpdates: number; lastUpdatedAt: string }
    >();

    for (const u of usageEntries) {
      const existing = usageByDateMap.get(u.date);
      if (!existing) {
        usageByDateMap.set(u.date, {
          date: u.date,
          reads: u.reads,
          writes: u.writes,
          deletes: u.deletes,
          realtimeUpdates: u.realtimeUpdates,
          lastUpdatedAt: u.lastUpdatedAt,
        });
      } else {
        existing.reads += u.reads;
        existing.writes += u.writes;
        existing.deletes += u.deletes;
        existing.realtimeUpdates += u.realtimeUpdates;
        if (u.lastUpdatedAt > existing.lastUpdatedAt) {
          existing.lastUpdatedAt = u.lastUpdatedAt;
        }
      }
    }

    const usageHistory = Array.from(usageByDateMap.values()).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);
    const todayKey = getBrazilDateKey();
    const todayUsage = usageByDateMap.get(todayKey) || {
      date: todayKey,
      reads: 0,
      writes: 0,
      deletes: 0,
      realtimeUpdates: 0,
      lastUpdatedAt: null,
    };

    const documents = Object.values(snapshot.documents)
      .filter((d) => matchesFilter(d.installationId))
      .sort((a, b) => b.currentPercent - a.currentPercent);

    const syncSnapshots = Object.values(snapshot.syncSnapshots)
      .filter((s) => matchesFilter(s.installationId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const syncEvents = snapshot.syncEvents.filter((e) => matchesFilter(e.installationId)).slice(0, 80);
    const backupHistory = snapshot.backupHistory.filter((b) => matchesFilter(b.installationId)).slice(0, 80);
    const healthEvents = snapshot.healthEvents.filter((h) => matchesFilter(h.installationId)).slice(0, 120);
    const emailLogs = snapshot.emailLogs.filter((m) => matchesFilter(m.installationId)).slice(0, 100);

    const latestBackup = backupHistory[0] || null;
    const latestSuccessfulBackup = backupHistory.find((b) => b.status === 'sucesso') || null;
    const backupFailureCount = backupHistory.filter((b) => b.status === 'falha').length;

    let recoveryStatus: {
      level: 'saudavel' | 'atencao' | 'critico';
      summary: string;
    };

    if (!latestSuccessfulBackup) {
      recoveryStatus = {
        level: 'atencao',
        summary: 'Nenhum backup concluído registrado nesta Central até o momento. Recomenda-se validar a geração de backup.',
      };
    } else {
      const hoursSinceBackup = (Date.now() - new Date(latestSuccessfulBackup.timestamp).getTime()) / 3_600_000;
      if (latestBackup?.status === 'falha') {
        recoveryStatus = {
          level: 'critico',
          summary: `O último backup falhou. Último ponto de recuperação íntegro: ${latestSuccessfulBackup.fileName || latestSuccessfulBackup.timestamp}.`,
        };
      } else if (hoursSinceBackup > 72) {
        recoveryStatus = {
          level: 'atencao',
          summary: `Último backup bem-sucedido há ${Math.round(hoursSinceBackup)} horas. Considere gerar uma nova cópia de segurança.`,
        };
      } else if (latestSuccessfulBackup.hasPendingSync) {
        recoveryStatus = {
          level: 'atencao',
          summary: 'Último backup local foi concluído, mas havia pendências de sincronização com a nuvem no momento da geração.',
        };
      } else {
        recoveryStatus = {
          level: 'saudavel',
          summary: `Recuperação pronta: último backup íntegro concluído com ${latestSuccessfulBackup.totalRecords} registro(s).`,
        };
      }
    }

    const projectId = FIREBASE_RUNTIME_CONFIG.projectId;
    const databaseId = FIREBASE_RUNTIME_CONFIG.databaseId;

    res.json({
      authorized: true,
      ownerEmail: PLATFORM_OWNER_EMAIL,
      verifiedCaller: {
        uid: caller.uid,
        email: caller.email,
      },
      serverTime: new Date().toISOString(),
      filterInstallationId: filterInstallationId || 'all',
      installations,
      firebaseProject: {
        projectId,
        databaseId,
        consoleUsageUrl: projectId
          ? `https://console.firebase.google.com/project/${encodeURIComponent(projectId)}/firestore/databases/${encodeURIComponent(databaseId)}/usage`
          : null,
        consoleBillingUrl: projectId
          ? `https://console.cloud.google.com/billing?project=${encodeURIComponent(projectId)}`
          : null,
        freeTierReference: FIRESTORE_FREE_TIER_REFERENCE,
        dataSourceTransparency: {
          observedMetricsAvailable: true,
          observedMetricsLabel: 'Medição real das operações executadas pelas sessões do ERP reportadas a esta Central.',
          cloudMonitoringApiAvailable: false,
          cloudBillingApiAvailable: false,
          limitationNotice:
            'A leitura oficial consolidada de faturamento Blaze e telemetria direta da API do Google Cloud Monitoring não está integrada nesta instância (exigiria credenciais IAM dedicadas de Cloud Monitoring / Cloud Billing no servidor). Os contadores exibidos abaixo refletem exclusivamente operações reais observadas pelo ERP, sem estimativas sintéticas.',
        },
      },
      firebaseUsage: {
        today: todayUsage,
        history: usageHistory,
        exceedsFreeTierReference: {
          reads: todayUsage.reads > FIRESTORE_FREE_TIER_REFERENCE.dailyReads,
          writesStandard: todayUsage.writes > FIRESTORE_FREE_TIER_REFERENCE.dailyWritesStandard,
          writesEnterprise: todayUsage.writes > FIRESTORE_FREE_TIER_REFERENCE.dailyWritesEnterprise,
          deletes: todayUsage.deletes > FIRESTORE_FREE_TIER_REFERENCE.dailyDeletes,
        },
      },
      documentMonitoring: {
        maxBytes: FIRESTORE_MAX_DOCUMENT_BYTES,
        thresholds: {
          informativo: DOC_THRESHOLD_INFO_PERCENT,
          atencao: DOC_THRESHOLD_WARNING_PERCENT,
          critico: DOC_THRESHOLD_CRITICAL_PERCENT,
        },
        documents,
      },
      syncMonitoring: {
        snapshots: syncSnapshots,
        recentEvents: syncEvents,
        totals: {
          pendingOperations: syncSnapshots.reduce((acc, s) => acc + s.pendingCount, 0),
          failedOperations: syncSnapshots.reduce((acc, s) => acc + s.failedCount, 0),
          retryAttempts: syncSnapshots.reduce((acc, s) => acc + s.retryAttemptsTotal, 0),
          communicationErrorsCount: syncEvents.filter((e) => e.eventType === 'communication_error').length,
          syncFailuresCount: syncEvents.filter(
            (e) =>
              e.eventType === 'sync_failure' ||
              e.eventType === 'quota_exceeded' ||
              e.eventType === 'document_too_large' ||
              e.eventType === 'permission_denied'
          ).length,
        },
      },
      backupMonitoring: {
        latestBackup,
        latestSuccessfulBackup,
        failureCount: backupFailureCount,
        totalExecuted: backupHistory.length,
        recoveryStatus,
        history: backupHistory,
      },
      systemHealth: {
        unacknowledgedCount: healthEvents.filter((e) => !e.acknowledged).length,
        criticalOpenCount: healthEvents.filter((e) => !e.acknowledged && e.severity === 'critico').length,
        events: healthEvents,
      },
      emailNotifications: {
        config: getEmailProviderConfigStatus(process.env, {
          forceStagingDisabled: !store.isAutoEmailAllowed(),
        }),
        logs: emailLogs,
      },
    });
  });

  // =========================================================================
  // 4. RECONHECER EVENTO DE SAÚDE (exclusivo Administrador Geral)
  // =========================================================================
  router.post('/health/:eventId/ack', requirePlatformOwner, (req: MonitoringAuthenticatedRequest, res: Response) => {
    const eventId = sanitizeText(req.params.eventId, 64);
    if (!/^[a-zA-Z0-9_-]{3,64}$/.test(eventId)) {
      res.status(400).json({ ok: false, error: 'Identificador de evento inválido.' });
      return;
    }
    const updated = store.acknowledgeHealthEvent(eventId);
    if (!updated) {
      res.status(404).json({ ok: false, error: 'Evento não encontrado.' });
      return;
    }
    res.json({ ok: true, eventId });
  });

  // =========================================================================
  // 5. TESTE DE ENVIO DE E-MAIL EXCLUSIVO PARA romeujr.suporte@gmail.com
  // =========================================================================
  router.post('/test-email', requirePlatformOwner, async (req: MonitoringAuthenticatedRequest, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const companyName = sanitizeText(body.companyName, 140, 'Gestão Fácil ERP (Teste Administrativo)');
    const companyId = sanitizeText(body.companyId, 64, 'comp-matriz');
    const installationId = buildInstallationId({
      installationMode: 'cloud',
      projectId: FIREBASE_RUNTIME_CONFIG.projectId,
      companyId,
    });

    if (!store.isAutoEmailAllowed() || isServerStagingEnvironment()) {
      const log = await dispatchAdminAlertEmail(store, {
        installationId,
        companyId,
        companyName,
        eventType: 'TEST_NOTIFICATION',
        occurrenceTitle: 'Teste de Notificação da Central de Monitoramento',
        description:
          'Solicitação manual de envio de e-mail bloqueada automaticamente no ambiente de homologação.',
        severity: 'informativo',
        interventionGuidance: STAGING_EMAIL_DISABLED_MESSAGE,
        dedupKey: `${installationId}:manual_test_email`,
        cooldownMs: 0,
        bypassDedup: true,
      });

      res.status(403).json({
        ok: false,
        blocked: true,
        disabledInStaging: true,
        error: STAGING_EMAIL_DISABLED_MESSAGE,
        log,
        config: getEmailProviderConfigStatus(process.env, { forceStagingDisabled: true }),
      });
      return;
    }

    const caller = req.verifiedCaller!;
    const lastSent = testEmailLastSentMap.get(caller.uid) || 0;
    if (Date.now() - lastSent < 15_000) {
      res.status(429).json({
        ok: false,
        error: 'Aguarde 15 segundos antes de disparar outro e-mail de teste.',
      });
      return;
    }
    testEmailLastSentMap.set(caller.uid, Date.now());

    const log = await dispatchAdminAlertEmail(store, {
      installationId,
      companyId,
      companyName,
      eventType: 'TEST_NOTIFICATION',
      occurrenceTitle: 'Teste de Notificação da Central de Monitoramento',
      description:
        'Disparo de validação solicitado manualmente pelo Administrador Geral para confirmar a entrega de alertas técnicos por e-mail.',
      severity: 'informativo',
      interventionGuidance: 'Nenhuma intervenção necessária. Este é apenas um e-mail de verificação do canal de alertas.',
      dedupKey: `${installationId}:manual_test_email`,
      cooldownMs: 0,
      bypassDedup: true,
    });

    res.json({
      ok: log.status === 'sent',
      log,
      config: getEmailProviderConfigStatus(),
    });
  });

  return router;
}
