import fs from 'fs';
import path from 'path';

import { cpRecursiveSync } from '../fsCompat';
import type { SkillRecord } from './skillManager';

type RoutingSkill = Pick<SkillRecord, 'id' | 'name' | 'description' | 'enabled' | 'prompt' | 'skillPath'>;

export function buildSkillRoutingPrompt(skills: readonly RoutingSkill[]): string | null {
  const enabled = skills.filter(s => s.enabled && s.prompt);
  if (enabled.length === 0) return null;

  const skillEntries = enabled
    .map(s => `  <skill><id>${s.id}</id><name>${s.name}</name><description>${s.description}</description><location>${s.skillPath}</location></skill>`)
    .join('\n');

  return [
    '## Skills (mandatory)',
    'Before replying: scan <available_skills> <description> entries.',
    '- If exactly one skill clearly applies: read its SKILL.md at <location> with the Read tool, then follow it.',
    '- If multiple could apply: choose the most specific one, then read/follow it.',
    '- If none clearly apply: do not read any SKILL.md.',
    '- IMPORTANT: If a description contains "Do NOT use" constraints, strictly respect them. If the user\'s request falls into a "Do NOT" category, treat that skill as non-matching — do NOT read its SKILL.md.',
    '- For the selected skill, treat <location> as the canonical SKILL.md path.',
    '- Resolve relative paths mentioned by that SKILL.md against its directory (dirname(<location>)), not the workspace root.',
    'Constraints: never read more than one skill up front; only read additional skills if the first one explicitly references them.',
    '',
    '<available_skills>',
    skillEntries,
    '</available_skills>',
  ].join('\n');
}

export function performSkillUpgrade(newSkillDir: string, existingSkillDir: string): void {
  const upgradingDir = existingSkillDir + '.upgrading';

  // Back up user-managed config files and _meta.json
  let envBackup: Buffer | null = null;
  let accountsBackup: Buffer | null = null;
  let metaBackup: Buffer | null = null;
  const envPath = path.join(existingSkillDir, '.env');
  const accountsPath = path.join(existingSkillDir, 'accounts.json');
  const metaPath = path.join(existingSkillDir, '_meta.json');
  if (fs.existsSync(envPath)) {
    envBackup = fs.readFileSync(envPath);
  }
  if (fs.existsSync(accountsPath)) {
    accountsBackup = fs.readFileSync(accountsPath);
  }
  if (fs.existsSync(metaPath)) {
    metaBackup = fs.readFileSync(metaPath);
  }

  // Atomic rename old dir to .upgrading backup
  fs.renameSync(existingSkillDir, upgradingDir);

  try {
    // Copy new version to original path
    cpRecursiveSync(newSkillDir, existingSkillDir);

    // Restore user-managed config files and _meta.json
    if (envBackup !== null) {
      fs.writeFileSync(path.join(existingSkillDir, '.env'), envBackup);
    }
    if (accountsBackup !== null) {
      fs.writeFileSync(path.join(existingSkillDir, 'accounts.json'), accountsBackup);
    }
    if (metaBackup !== null) {
      fs.writeFileSync(path.join(existingSkillDir, '_meta.json'), metaBackup);
    }
  } catch (error) {
    // Roll back: remove partial new dir and restore backup
    console.error('[SkillManager] upgrade copy failed, rolling back:', error);
    if (fs.existsSync(existingSkillDir)) {
      fs.rmSync(existingSkillDir, { recursive: true, force: true });
    }
    fs.renameSync(upgradingDir, existingSkillDir);
    throw error;
  }

  // Remove backup
  fs.rmSync(upgradingDir, { recursive: true, force: true });
}
