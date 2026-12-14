import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { EmailSkillAccountConfig } from '../../main/skills/skillManager';
import { EmailCheck, EmailStatus, SAVED_EMAIL_PASSWORD, SkillAction, SkillError } from '../../shared/localWeb/skillConstants';
import { CoreSkillId, EMAIL_SKILL_CONFIG_DIR_NAME } from '../../shared/skills/constants';
import { WebEmail } from './email';

const id = CoreSkillId.Email;
const signal = new AbortController().signal;
const fixture: EmailSkillAccountConfig = {
  id: 'work', name: 'Work', email: 'work@example.invalid', enabled: true, password: 'fixture only',
  imapHost: 'imap.example.invalid', smtpHost: 'smtp.example.invalid',
};
const mock = vi.fn(async (code: EmailCheck, _env: Record<string, string>, _signal: AbortSignal): Promise<EmailStatus> =>
  code === EmailCheck.Imap ? EmailStatus.Pass : EmailStatus.Fail);
let root: string;
let service: WebEmail;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'web-email-'));
  mock.mockClear();
  service = new WebEmail(root, mock);
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

const read = async () => (await service.handle({ id, action: SkillAction.EmailRead }, signal)).json();
const save = (accounts: EmailSkillAccountConfig[]) => service.handle({
  id, action: SkillAction.EmailWrite, config: { version: 1, defaultAccountId: fixture.id, accounts },
}, signal);

describe('web IMAP/SMTP skill', () => {
  test('keeps the desktop default-account behavior and never returns saved credentials to the renderer', async () => {
    expect(service.enabled()).toBe(false);
    await save([{ ...fixture, enabled: false }, fixture]);
    expect(service.enabled()).toBe(true);
    const result = await read();
    expect(JSON.stringify(result)).not.toContain(fixture.password);
    expect(result.config.defaultAccountId).toBe('work-2');
    expect(result.config.accounts[0].password).toBe(SAVED_EMAIL_PASSWORD);
    await save(result.config.accounts);
    const file = join(root, EMAIL_SKILL_CONFIG_DIR_NAME, 'accounts.json');
    expect(JSON.parse(readFileSync(file, 'utf8')).accounts[0].password).toBe(fixture.password);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    await save([]);
    expect(service.enabled()).toBe(false);
    expect(mock).not.toHaveBeenCalled();
  });

  test('reads the original legacy .env format and prevents redirecting a saved password', async () => {
    const directory = join(root, EMAIL_SKILL_CONFIG_DIR_NAME);
    mkdirSync(directory);
    writeFileSync(join(directory, '.env'), 'IMAP_USER=work@example.invalid\nIMAP_PASS="fixture only"\nIMAP_HOST=imap.example.invalid\nSMTP_HOST=smtp.example.invalid');
    const [account] = (await read()).config.accounts;
    expect(account).toMatchObject({ id: 'default', enabled: true, password: SAVED_EMAIL_PASSWORD });
    for (const patch of [{ smtpHost: 'other.invalid' }, { email: 'other@example.invalid' }, { imapRejectUnauthorized: false }]) {
      await expect(save([{ ...account, ...patch }])).rejects.toThrow(SkillError.Invalid);
      await expect(service.handle({ id, action: SkillAction.EmailTest, account: { ...account, ...patch } }, signal))
        .rejects.toThrow(SkillError.Invalid);
    }
    expect(mock).not.toHaveBeenCalled();
    const data = await (await service.handle({ id, action: SkillAction.EmailTest, account }, signal)).json();
    expect(data.result.verdict).toBe(EmailStatus.Fail);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mock).toHaveBeenCalledWith(EmailCheck.Imap, expect.objectContaining({ IMAP_PASS: fixture.password }), signal);
    expect(mock).toHaveBeenCalledWith(EmailCheck.Smtp, expect.objectContaining({ SMTP_PASS: fixture.password }), signal);
    expect(JSON.stringify(data)).not.toContain(fixture.password);
  });
});
