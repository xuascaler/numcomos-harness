import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  buildLegacyEnvFromEmailAccount, migrateLegacyEmailConfig, normalizeEmailAccountsConfig, parseSkillEnvironment,
} from '../../main/skills/emailAccounts';
import type { EmailSkillAccountConfig as Account, EmailSkillAccountsConfig as Config } from '../../main/skills/skillManager';
import {
  EMAIL_TARGET_FIELDS, EmailCheck, EmailStatus, SAVED_EMAIL_PASSWORD, SkillAction, SkillError,
} from '../../shared/localWeb/skillConstants';
import { CoreSkillId, EMAIL_SKILL_CONFIG_DIR_NAME } from '../../shared/skills/constants';

const run = promisify(execFile);
const ACCOUNTS = 'accounts.json';

function read(directory: string, file: string) {
  const root = lstatSync(directory, { throwIfNoEntry: false });
  if (!root) return;
  if (!root.isDirectory()) throw new Error(SkillError.Invalid);
  const location = join(directory, file);
  const stat = lstatSync(location, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error(SkillError.Invalid);
  return readFileSync(location, 'utf8');
}

function normalize(input: Partial<Config>, stored: Config) {
  if (!Array.isArray(input?.accounts) || input.accounts.length > 100) throw new Error(SkillError.Invalid);
  const value = normalizeEmailAccountsConfig(input);
  for (const account of value.accounts) {
    for (const field of [account.email, account.password, account.imapHost, account.smtpHost, account.smtpFrom, account.mailbox]) {
      if (typeof field !== 'string' || /[\r\n\0]/.test(field) || field.length > 4096) throw new Error(SkillError.Invalid);
    }
    for (const port of [account.imapPort, account.smtpPort]) {
      if (!port || !Number.isInteger(port) || port > 65535) throw new Error(SkillError.Invalid);
    }
    if (account.password === SAVED_EMAIL_PASSWORD) {
      const previous = stored.accounts.find(item => item.id === account.id);
      // A saved password may only be sent to the same account, servers and TLS settings.
      if (!previous?.password || EMAIL_TARGET_FIELDS.some(key => previous[key] !== account[key])) throw new Error(SkillError.Invalid);
      account.password = previous.password;
    }
  }
  return value;
}

// Execute exactly the desktop connectivity probes. Never relay subprocess
// output, mailbox names, credentials or SMTP errors back to the browser.
async function probe(code: EmailCheck, env: Record<string, string>, signal: AbortSignal): Promise<EmailStatus> {
  const directory = join(process.cwd(), 'SKILLs', CoreSkillId.Email);
  const imap = code === EmailCheck.Imap;
  const script = join(directory, 'scripts', imap ? 'imap.js' : 'smtp.js');
  try {
    await run(process.execPath, [script, imap ? 'list-mailboxes' : 'verify'], {
      cwd: directory, timeout: 20_000, signal, windowsHide: true,
      env: { ...env, EMAIL_CONFIG_MODE: 'env', SystemRoot: process.env.SystemRoot },
    });
    return EmailStatus.Pass;
  } catch { return EmailStatus.Fail; }
}

export class WebEmail {
  private readonly directory: string;

  constructor(dataDir: string, private readonly check = probe) {
    this.directory = join(dataDir, EMAIL_SKILL_CONFIG_DIR_NAME);
  }

  private load(): Config {
    const json = read(this.directory, ACCOUNTS);
    if (json !== undefined) return normalizeEmailAccountsConfig(JSON.parse(json));
    return migrateLegacyEmailConfig(parseSkillEnvironment(read(this.directory, '.env') ?? ''));
  }

  enabled() {
    try { return this.load().accounts.some(account => account.enabled && !!account.email.trim()); }
    catch { return false; }
  }

  private save(config: Config) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const tmp = join(this.directory, randomUUID() + '.tmp');
    try {
      const text = JSON.stringify(config, null, 2) + '\n';
      if (Buffer.byteLength(text) > 1024 * 1024) throw new Error(SkillError.TooLarge);
      writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
      renameSync(tmp, join(this.directory, ACCOUNTS));
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  async handle(data: { id: string; action: string; config?: Config; account?: Account }, signal: AbortSignal) {
    if (data.id !== CoreSkillId.Email) throw new Error(SkillError.Invalid);
    const stored = this.load();
    if (data.action === SkillAction.EmailRead) {
      const accounts = stored.accounts.map(account => ({ ...account, password: account.password ? SAVED_EMAIL_PASSWORD : '' }));
      return Response.json({ success: true, config: { ...stored, accounts } }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (data.action === SkillAction.EmailWrite && data.config) {
      this.save(normalize(data.config, stored));
      return Response.json({ success: true });
    }
    if (data.action !== SkillAction.EmailTest || !data.account) throw new Error(SkillError.Invalid);
    const [account] = normalize({ accounts: [data.account] }, stored).accounts;
    if (!account.email || !account.password || !account.imapHost || !account.smtpHost) throw new Error(SkillError.Invalid);
    const env = buildLegacyEnvFromEmailAccount(account);
    const checks: { code: EmailCheck; level: EmailStatus; durationMs: number }[] = [];
    for (const code of Object.values(EmailCheck)) {
      signal.throwIfAborted();
      const start = Date.now();
      const level = await this.check(code, env, signal);
      checks.push({ code, level, durationMs: Date.now() - start });
    }
    const verdict = checks.every(item => item.level === EmailStatus.Pass) ? EmailStatus.Pass : EmailStatus.Fail;
    return Response.json({ success: true, result: { verdict, checks, testedAt: Date.now() } });
  }
}
