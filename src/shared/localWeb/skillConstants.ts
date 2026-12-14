export const SkillAction = {
  Import: 'import', Confirm: 'confirm', Delete: 'delete', SetEnabled: 'setEnabled',
  Marketplace: 'marketplace', Upgrade: 'upgrade', Routing: 'routing',
  EmailRead: 'emailRead', EmailWrite: 'emailWrite', EmailTest: 'emailTest',
  KitStore: 'kitStore', KitList: 'kitList', KitInstall: 'kitInstall', KitUninstall: 'kitUninstall',
} as const;

export const SAVED_EMAIL_PASSWORD = '••••••••';
export const EMAIL_TARGET_FIELDS = [
  'email', 'imapHost', 'imapPort', 'imapTls', 'imapRejectUnauthorized',
  'smtpHost', 'smtpPort', 'smtpSecure', 'smtpRejectUnauthorized',
] as const;
export const EmailCheck = { Imap: 'imap_connection', Smtp: 'smtp_connection' } as const;
export type EmailCheck = typeof EmailCheck[keyof typeof EmailCheck];
export const EmailStatus = { Pass: 'pass', Fail: 'fail' } as const;
export type EmailStatus = typeof EmailStatus[keyof typeof EmailStatus];

export const SkillReview = { Install: 'install', Disabled: 'installDisabled', Cancel: 'cancel' } as const;
export const SkillPicker = { Folder: 'web-pick-folder', Zip: 'web-pick-zip' } as const;
export const SkillError = {
  Invalid: 'SKILL_INVALID', TooLarge: 'SKILL_TOO_LARGE', Missing: 'SKILL_MISSING',
  Expired: 'SKILL_EXPIRED', Source: 'SKILL_SOURCE', Download: 'SKILL_DOWNLOAD',
} as const;

export const SkillArchive = {
  File: 'SKILL.md', Mime: 'application/zip',
  Limits: { maxFileBytes: 32 * 1024 * 1024, maxExpandedBytes: 80 * 1024 * 1024, maxPartBytes: 16 * 1024 * 1024, maxParts: 8192 },
} as const;

// Skip machine-specific caches, git metadata and local configuration/credentials.
export function ignoredSkillPath(path: string): boolean {
  return path.split('/').some(part => part.startsWith('.') || ['node_modules', '__pycache__', '__MACOSX'].includes(part));
}
