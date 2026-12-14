import type { EmailSkillAccountConfig, EmailSkillAccountsConfig } from './skillManager';

export function parseSkillEnvironment(raw: string): Record<string, string> {
  const config: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx < 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    // Strip surrounding quotes added by setSkillConfig / manual edits.
    // Double-quoted values may contain escape sequences (\", \\) that need reversal.
    // Single-quoted values are taken literally (no escape processing), matching dotenv behavior.
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    config[key] = value;
  }
  return config;
}

export function normalizeEmailAccountsConfig(config: Partial<EmailSkillAccountsConfig>): EmailSkillAccountsConfig {
  const usedIds = new Set<string>();
  const accounts = Array.isArray(config.accounts)
    ? config.accounts.map((account, index) => {
        const normalized = normalizeEmailAccount(account, index);
        const baseId = normalized.id;
        let id = baseId;
        let suffix = 2;
        while (usedIds.has(id)) {
          id = `${baseId}-${suffix}`;
          suffix += 1;
        }
        usedIds.add(id);
        return { ...normalized, id };
      })
    : [];
  const enabledDefault = accounts.find(account => account.id === config.defaultAccountId && account.enabled);
  const fallbackDefault = accounts.find(account => account.enabled) ?? accounts[0];
  return {
    version: 1,
    defaultAccountId: enabledDefault?.id ?? fallbackDefault?.id ?? '',
    accounts,
  };
}

function normalizeEmailAccount(
  account: Partial<EmailSkillAccountConfig>,
  index: number
): EmailSkillAccountConfig {
  const email = (account.email ?? '').trim();
  const id = slugifyEmailAccountId(account.id || email, `account-${index + 1}`);
  return {
    id,
    name: (account.name ?? (email ? email.split('@')[0] : id)).trim() || id,
    enabled: account.enabled !== false,
    provider: account.provider ?? '',
    email,
    password: account.password ?? '',
    imapHost: account.imapHost ?? '',
    imapPort: normalizePort(account.imapPort, 993),
    imapTls: account.imapTls ?? true,
    imapRejectUnauthorized: account.imapRejectUnauthorized ?? true,
    smtpHost: account.smtpHost ?? '',
    smtpPort: normalizePort(account.smtpPort, 587),
    smtpSecure: account.smtpSecure ?? false,
    smtpRejectUnauthorized: account.smtpRejectUnauthorized ?? true,
    smtpFrom: account.smtpFrom ?? email,
    mailbox: account.mailbox ?? 'INBOX',
    requireSendConfirmation: account.requireSendConfirmation ?? true,
  };
}

export function migrateLegacyEmailConfig(config: Record<string, string>): EmailSkillAccountsConfig {
  const email = (config.IMAP_USER || config.SMTP_USER || config.SMTP_FROM || '').trim();
  if (!email && !config.IMAP_HOST && !config.SMTP_HOST) {
    return { version: 1, defaultAccountId: '', accounts: [] };
  }

  const account = normalizeEmailAccount({
    id: 'default',
    name: email ? email.split('@')[0] : 'Default',
    enabled: Boolean(email && (config.IMAP_PASS || config.SMTP_PASS)),
    provider: '',
    email,
    password: config.IMAP_PASS || config.SMTP_PASS || '',
    imapHost: config.IMAP_HOST || '',
    imapPort: normalizePort(config.IMAP_PORT, 993),
    imapTls: config.IMAP_TLS !== 'false',
    imapRejectUnauthorized: config.IMAP_REJECT_UNAUTHORIZED !== 'false',
    smtpHost: config.SMTP_HOST || '',
    smtpPort: normalizePort(config.SMTP_PORT, 587),
    smtpSecure: config.SMTP_SECURE === 'true',
    smtpRejectUnauthorized: config.SMTP_REJECT_UNAUTHORIZED !== 'false',
    smtpFrom: config.SMTP_FROM || config.SMTP_USER || email,
    mailbox: config.IMAP_MAILBOX || 'INBOX',
    requireSendConfirmation: config.EMAIL_REQUIRE_SEND_CONFIRMATION !== 'false',
  }, 0);

  return { version: 1, defaultAccountId: account.enabled ? account.id : '', accounts: [account] };
}

export function buildLegacyEnvFromEmailAccount(account: EmailSkillAccountConfig): Record<string, string> {
  return {
    IMAP_HOST: account.imapHost ?? '',
    IMAP_PORT: String(account.imapPort ?? 993),
    IMAP_USER: account.email,
    IMAP_PASS: account.password ?? '',
    IMAP_TLS: String(account.imapTls ?? true),
    IMAP_REJECT_UNAUTHORIZED: String(account.imapRejectUnauthorized ?? true),
    IMAP_MAILBOX: account.mailbox || 'INBOX',
    SMTP_HOST: account.smtpHost ?? '',
    SMTP_PORT: String(account.smtpPort ?? 587),
    SMTP_SECURE: String(account.smtpSecure ?? false),
    SMTP_USER: account.email,
    SMTP_PASS: account.password ?? '',
    SMTP_FROM: account.smtpFrom || account.email,
    SMTP_REJECT_UNAUTHORIZED: String(account.smtpRejectUnauthorized ?? true),
    EMAIL_REQUIRE_SEND_CONFIRMATION: String(account.requireSendConfirmation ?? true),
  };
}

function normalizePort(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function slugifyEmailAccountId(value: string | undefined, fallback: string): string {
  const normalized = (value ?? '')
    .trim()
    .toLowerCase()
    .replace(/@.+$/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || fallback;
}
