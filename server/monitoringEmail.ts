import nodemailer from 'nodemailer';
import { isServerStagingEnvironment, PLATFORM_OWNER_EMAIL } from './monitoringAuth.ts';
import type { EmailDispatchLog, MonitoringSeverity, MonitoringStore } from './monitoringStore.ts';

export const STAGING_EMAIL_DISABLED_MESSAGE =
  'Envio de e-mails desabilitado no ambiente de homologação.';

export interface AlertEmailPayload {
  installationId: string;
  companyId: string;
  companyName: string;
  eventType: string;
  occurrenceTitle: string;
  description: string;
  severity: MonitoringSeverity;
  interventionGuidance: string;
  dedupKey: string;
  cooldownMs: number;
  thresholdPercent?: number;
  forceEscalate?: boolean;
  bypassDedup?: boolean;
}

export interface EmailProviderConfigStatus {
  configured: boolean;
  provider: 'smtp' | 'resend' | 'none';
  recipient: string;
  fromAddress: string | null;
  cooldownMinutesDefault: number;
  docAlertCooldownMinutes: number;
  missingEnvVars: string[];
  setupHint: string;
}

const SEVERITY_LABELS: Record<MonitoringSeverity, { label: string; color: string; bg: string }> = {
  informativo: { label: 'INFORMATIVO', color: '#1d4ed8', bg: '#eff6ff' },
  atencao: { label: 'ATENÇÃO', color: '#b45309', bg: '#fffbeb' },
  critico: { label: 'CRÍTICO', color: '#be123c', bg: '#fff1f2' },
};

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBrazilDateTime(date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Bahia',
      dateStyle: 'short',
      timeStyle: 'medium',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function getMonitoringCooldownConfig(): {
  operationalCooldownMs: number;
  documentThresholdCooldownMs: number;
  operationalCooldownMinutes: number;
  documentThresholdCooldownMinutes: number;
} {
  const opMinRaw = Number(process.env.MONITORING_ALERT_COOLDOWN_MINUTES || 60);
  const docMinRaw = Number(process.env.MONITORING_DOC_ALERT_COOLDOWN_MINUTES || 1440);
  const opMin = Number.isFinite(opMinRaw) && opMinRaw >= 1 ? Math.min(10080, opMinRaw) : 60;
  const docMin = Number.isFinite(docMinRaw) && docMinRaw >= 5 ? Math.min(43200, docMinRaw) : 1440;
  return {
    operationalCooldownMinutes: opMin,
    documentThresholdCooldownMinutes: docMin,
    operationalCooldownMs: opMin * 60 * 1000,
    documentThresholdCooldownMs: docMin * 60 * 1000,
  };
}

export function getEmailProviderConfigStatus(
  envSource: NodeJS.ProcessEnv = process.env,
  options?: { forceStagingDisabled?: boolean }
): EmailProviderConfigStatus {
  const cooldowns = getMonitoringCooldownConfig();
  const isStagingDisabled =
    Boolean(options?.forceStagingDisabled) || isServerStagingEnvironment(envSource);

  if (isStagingDisabled) {
    return {
      configured: false,
      provider: 'none',
      recipient: PLATFORM_OWNER_EMAIL,
      fromAddress: null,
      cooldownMinutesDefault: cooldowns.operationalCooldownMinutes,
      docAlertCooldownMinutes: cooldowns.documentThresholdCooldownMinutes,
      missingEnvVars: [],
      setupHint: STAGING_EMAIL_DISABLED_MESSAGE,
    };
  }

  const resendApiKey = (envSource.MONITORING_RESEND_API_KEY || '').trim();
  const smtpHost = (envSource.MONITORING_SMTP_HOST || '').trim();
  const smtpUser = (envSource.MONITORING_SMTP_USER || '').trim();
  const smtpPass = (envSource.MONITORING_SMTP_PASS || '').trim();
  const fromAddress = (envSource.MONITORING_EMAIL_FROM || '').trim();

  if (resendApiKey) {
    return {
      configured: true,
      provider: 'resend',
      recipient: PLATFORM_OWNER_EMAIL,
      fromAddress: fromAddress || 'Gestão Fácil Monitoramento <onboarding@resend.dev>',
      cooldownMinutesDefault: cooldowns.operationalCooldownMinutes,
      docAlertCooldownMinutes: cooldowns.documentThresholdCooldownMinutes,
      missingEnvVars: fromAddress ? [] : ['MONITORING_EMAIL_FROM (opcional — recomendado domínio verificado)'],
      setupHint: 'Provedor Resend ativo no servidor. Notificações enviadas exclusivamente para o Administrador Geral.',
    };
  }

  if (smtpHost && smtpUser && smtpPass) {
    return {
      configured: true,
      provider: 'smtp',
      recipient: PLATFORM_OWNER_EMAIL,
      fromAddress: fromAddress || smtpUser,
      cooldownMinutesDefault: cooldowns.operationalCooldownMinutes,
      docAlertCooldownMinutes: cooldowns.documentThresholdCooldownMinutes,
      missingEnvVars: [],
      setupHint: `Provedor SMTP (${smtpHost}) ativo no servidor. Notificações enviadas exclusivamente para o Administrador Geral.`,
    };
  }

  return {
    configured: false,
    provider: 'none',
    recipient: PLATFORM_OWNER_EMAIL,
    fromAddress: null,
    cooldownMinutesDefault: cooldowns.operationalCooldownMinutes,
    docAlertCooldownMinutes: cooldowns.documentThresholdCooldownMinutes,
    missingEnvVars: [
      'MONITORING_RESEND_API_KEY (Opção A: Resend)',
      'OU MONITORING_SMTP_HOST + MONITORING_SMTP_PORT + MONITORING_SMTP_USER + MONITORING_SMTP_PASS (Opção B: SMTP)',
      'MONITORING_EMAIL_FROM (remetente autorizado)',
    ],
    setupHint:
      'Serviço de envio de e-mail ainda não configurado no servidor. Configure Resend ou SMTP nas variáveis de ambiente do servidor (Secrets) para ativar os envios automáticos.',
  };
}

export function buildAlertEmailContent(payload: AlertEmailPayload): {
  subject: string;
  text: string;
  html: string;
  timestampFormatted: string;
} {
  const sev = SEVERITY_LABELS[payload.severity];
  const timestampFormatted = formatBrazilDateTime(new Date());
  const subject = `[Gestão Fácil • ${sev.label}] ${payload.occurrenceTitle} — ${payload.companyName}`;

  const text = [
    `CENTRAL DE MONITORAMENTO — GESTÃO FÁCIL ERP`,
    `==========================================================`,
    `Nome da empresa: ${payload.companyName} (${payload.companyId})`,
    `Instalação: ${payload.installationId}`,
    `Tipo de ocorrência: ${payload.occurrenceTitle} (${payload.eventType})`,
    `Data e horário: ${timestampFormatted}`,
    `Nível de gravidade: ${sev.label}`,
    ``,
    `Descrição objetiva do problema:`,
    `${payload.description}`,
    ``,
    `Orientação sobre intervenção administrativa:`,
    `${payload.interventionGuidance}`,
    ``,
    `----------------------------------------------------------`,
    `Notificação exclusiva do Administrador Geral (${PLATFORM_OWNER_EMAIL}).`,
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 24px; color: #0f172a;">
      <div style="max-width: 620px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 14px; overflow: hidden;">
        <div style="background: #0f172a; color: #ffffff; padding: 18px 24px;">
          <div style="font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase; color: #34d399; font-weight: 700;">
            Gestão Fácil ERP • Central de Monitoramento
          </div>
          <div style="font-size: 18px; font-weight: 800; margin-top: 4px;">
            ${escapeHtml(payload.occurrenceTitle)}
          </div>
        </div>
        <div style="padding: 20px 24px;">
          <div style="display: inline-block; padding: 4px 10px; border-radius: 6px; font-size: 11px; font-weight: 800; color: ${sev.color}; background: ${sev.bg}; border: 1px solid ${sev.color}33; margin-bottom: 16px;">
            GRAVIDADE: ${sev.label}
          </div>
          <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 16px;">
            <tr>
              <td style="padding: 8px 0; color: #64748b; width: 170px; border-bottom: 1px solid #f1f5f9;"><strong>Empresa:</strong></td>
              <td style="padding: 8px 0; color: #0f172a; border-bottom: 1px solid #f1f5f9;">${escapeHtml(payload.companyName)} <span style="color:#64748b;">(${escapeHtml(payload.companyId)})</span></td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #64748b; border-bottom: 1px solid #f1f5f9;"><strong>Tipo de ocorrência:</strong></td>
              <td style="padding: 8px 0; color: #0f172a; border-bottom: 1px solid #f1f5f9;">${escapeHtml(payload.occurrenceTitle)} <span style="color:#64748b; font-family: monospace;">[${escapeHtml(payload.eventType)}]</span></td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #64748b; border-bottom: 1px solid #f1f5f9;"><strong>Data e horário:</strong></td>
              <td style="padding: 8px 0; color: #0f172a; border-bottom: 1px solid #f1f5f9;">${escapeHtml(timestampFormatted)}</td>
            </tr>
            <tr>
              <td style="padding: 8px 0; color: #64748b;"><strong>Instalação:</strong></td>
              <td style="padding: 8px 0; color: #334155; font-family: monospace; font-size: 12px;">${escapeHtml(payload.installationId)}</td>
            </tr>
          </table>
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; margin-bottom: 14px;">
            <div style="font-size: 11px; text-transform: uppercase; font-weight: 700; color: #475569; margin-bottom: 6px;">Descrição objetiva do problema</div>
            <div style="font-size: 13px; line-height: 1.5; color: #1e293b;">${escapeHtml(payload.description)}</div>
          </div>
          <div style="background: ${sev.bg}; border: 1px solid ${sev.color}33; border-radius: 10px; padding: 14px;">
            <div style="font-size: 11px; text-transform: uppercase; font-weight: 700; color: ${sev.color}; margin-bottom: 6px;">Orientação sobre intervenção</div>
            <div style="font-size: 13px; line-height: 1.5; color: #1e293b;">${escapeHtml(payload.interventionGuidance)}</div>
          </div>
        </div>
        <div style="background: #f8fafc; border-top: 1px solid #e2e8f0; padding: 12px 24px; font-size: 11px; color: #64748b;">
          Mensagem gerada automaticamente pela Central de Monitoramento exclusiva do Administrador Geral (${escapeHtml(PLATFORM_OWNER_EMAIL)}).
        </div>
      </div>
    </div>
  `.trim();

  return { subject, text, html, timestampFormatted };
}

export type EmailTransportExecutor = (args: {
  to: string;
  from: string;
  subject: string;
  text: string;
  html: string;
}) => Promise<{ provider: 'smtp' | 'resend'; messageId?: string }>;

let customEmailExecutorForTests: EmailTransportExecutor | null = null;

export function setEmailExecutorForTesting(executor: EmailTransportExecutor | null): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Email executor override não é permitido em produção.');
  }
  customEmailExecutorForTests = executor;
}

async function sendViaConfiguredProvider(args: {
  to: string;
  subject: string;
  text: string;
  html: string;
  allowSend?: boolean;
  envSource?: NodeJS.ProcessEnv;
}): Promise<{ provider: 'smtp' | 'resend'; messageId?: string }> {
  // Bloqueio incondicional em homologação (antes de qualquer transporte real ou mock)
  if (args.allowSend === false || isServerStagingEnvironment(args.envSource || process.env)) {
    throw new Error(`EMAIL_DISABLED_IN_STAGING: ${STAGING_EMAIL_DISABLED_MESSAGE}`);
  }

  // Segurança absoluta: o destinatário é sempre fixado no Administrador Geral
  if (args.to.trim().toLowerCase() !== PLATFORM_OWNER_EMAIL) {
    throw new Error('Destinatário não autorizado para notificações administrativas.');
  }

  if (customEmailExecutorForTests) {
    return customEmailExecutorForTests({
      to: PLATFORM_OWNER_EMAIL,
      from: 'monitoramento@gestaofacil.local',
      subject: args.subject,
      text: args.text,
      html: args.html,
    });
  }

  const resendApiKey = (process.env.MONITORING_RESEND_API_KEY || '').trim();
  const fromAddress = (process.env.MONITORING_EMAIL_FROM || '').trim();

  if (resendApiKey) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress || 'Gestão Fácil Monitoramento <onboarding@resend.dev>',
        to: [PLATFORM_OWNER_EMAIL],
        subject: args.subject,
        text: args.text,
        html: args.html,
      }),
    });

    const data = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!response.ok) {
      throw new Error(data.message || `Resend HTTP ${response.status}`);
    }
    return { provider: 'resend', messageId: data.id };
  }

  const smtpHost = (process.env.MONITORING_SMTP_HOST || '').trim();
  const smtpPort = Number(process.env.MONITORING_SMTP_PORT || 587);
  const smtpSecure = String(process.env.MONITORING_SMTP_SECURE || '').toLowerCase() === 'true' || smtpPort === 465;
  const smtpUser = (process.env.MONITORING_SMTP_USER || '').trim();
  const smtpPass = (process.env.MONITORING_SMTP_PASS || '').trim();

  if (!smtpHost || !smtpUser || !smtpPass) {
    throw new Error('EMAIL_PROVIDER_NOT_CONFIGURED');
  }

  const transporter = nodemailer.createTransport({
    host: smtpHost,
    port: Number.isFinite(smtpPort) ? smtpPort : 587,
    secure: smtpSecure,
    auth: {
      user: smtpUser,
      pass: smtpPass,
    },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  const info = await transporter.sendMail({
    from: fromAddress || `Gestão Fácil Monitoramento <${smtpUser}>`,
    to: PLATFORM_OWNER_EMAIL,
    subject: args.subject,
    text: args.text,
    html: args.html,
  });

  return { provider: 'smtp', messageId: info.messageId };
}

export async function dispatchAdminAlertEmail(
  store: MonitoringStore,
  payload: AlertEmailPayload
): Promise<EmailDispatchLog> {
  const { subject, text, html } = buildAlertEmailContent(payload);

  // Bloqueio total de disparo de e-mails no ambiente de homologação (inclui bypassDedup: true e testes manuais)
  if (!store.isAutoEmailAllowed() || isServerStagingEnvironment()) {
    return store.recordEmailLog({
      recipient: PLATFORM_OWNER_EMAIL,
      installationId: payload.installationId,
      companyId: payload.companyId,
      companyName: payload.companyName,
      eventType: payload.eventType,
      severity: payload.severity,
      subject,
      dedupKey: payload.dedupKey,
      status: 'provider_not_configured',
      provider: 'none',
      errorDetail: STAGING_EMAIL_DISABLED_MESSAGE,
    });
  }

  if (!payload.bypassDedup) {
    const dedupCheck = store.shouldSendDedupedAlert({
      dedupKey: payload.dedupKey,
      severity: payload.severity,
      cooldownMs: payload.cooldownMs,
      thresholdPercent: payload.thresholdPercent,
      forceEscalate: payload.forceEscalate,
    });

    if (!dedupCheck.allowed) {
      store.markDedupAlertResult({
        dedupKey: payload.dedupKey,
        severity: payload.severity,
        dispatched: false,
        thresholdPercent: payload.thresholdPercent,
      });
      return store.recordEmailLog({
        recipient: PLATFORM_OWNER_EMAIL,
        installationId: payload.installationId,
        companyId: payload.companyId,
        companyName: payload.companyName,
        eventType: payload.eventType,
        severity: payload.severity,
        subject,
        dedupKey: payload.dedupKey,
        status: 'skipped_duplicate',
        provider: getEmailProviderConfigStatus().provider,
        errorDetail: dedupCheck.reason,
      });
    }
  }

  const configStatus = getEmailProviderConfigStatus();
  if (!configStatus.configured && !customEmailExecutorForTests) {
    // Registra a condição no controle de duplicidade para evitar encher o log com repetições idênticas
    if (!payload.bypassDedup) {
      store.markDedupAlertResult({
        dedupKey: payload.dedupKey,
        severity: payload.severity,
        dispatched: true,
        thresholdPercent: payload.thresholdPercent,
      });
    }
    return store.recordEmailLog({
      recipient: PLATFORM_OWNER_EMAIL,
      installationId: payload.installationId,
      companyId: payload.companyId,
      companyName: payload.companyName,
      eventType: payload.eventType,
      severity: payload.severity,
      subject,
      dedupKey: payload.dedupKey,
      status: 'provider_not_configured',
      provider: 'none',
      errorDetail: configStatus.setupHint,
    });
  }

  try {
    const result = await sendViaConfiguredProvider({
      to: PLATFORM_OWNER_EMAIL,
      subject,
      text,
      html,
    });

    if (!payload.bypassDedup) {
      store.markDedupAlertResult({
        dedupKey: payload.dedupKey,
        severity: payload.severity,
        dispatched: true,
        thresholdPercent: payload.thresholdPercent,
      });
    }

    return store.recordEmailLog({
      recipient: PLATFORM_OWNER_EMAIL,
      installationId: payload.installationId,
      companyId: payload.companyId,
      companyName: payload.companyName,
      eventType: payload.eventType,
      severity: payload.severity,
      subject,
      dedupKey: payload.dedupKey,
      status: 'sent',
      provider: result.provider,
      messageId: result.messageId,
    });
  } catch (err) {
    const errorDetail = err instanceof Error ? err.message : String(err || 'Erro desconhecido ao enviar e-mail.');
    return store.recordEmailLog({
      recipient: PLATFORM_OWNER_EMAIL,
      installationId: payload.installationId,
      companyId: payload.companyId,
      companyName: payload.companyName,
      eventType: payload.eventType,
      severity: payload.severity,
      subject,
      dedupKey: payload.dedupKey,
      status: 'failed',
      provider: configStatus.provider,
      errorDetail,
    });
  }
}
