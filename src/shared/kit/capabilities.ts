import type { InstalledKitRecord as InstalledKit, ResolvedKitCapabilities } from './constants';

const normalizeCapabilityList = (value: unknown): unknown[] => (
  Array.isArray(value) ? value : []
);

const pushUniqueStrings = (target: string[], seen: Set<string>, values: string[]): void => {
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    target.push(value);
  }
};

export const getInstalledKitSkillIds = (kit: InstalledKit | undefined): string[] =>
  kit?.skills?.skillIds ?? [];

export const resolveSelectedKitCapabilities = (
  kitIds: string[],
  installedKits: Record<string, InstalledKit>,
): ResolvedKitCapabilities => {
  const skillIds: string[] = [];
  const seenSkillIds = new Set<string>();
  const mcpServers: unknown[] = [];
  const connectors: unknown[] = [];

  for (const kitId of kitIds) {
    const kit = installedKits[kitId];
    if (!kit) continue;

    pushUniqueStrings(skillIds, seenSkillIds, getInstalledKitSkillIds(kit));
    mcpServers.push(...normalizeCapabilityList(kit.mcpServers));
    connectors.push(...normalizeCapabilityList(kit.connectors));
  }

  return {
    skillIds,
    mcpServers,
    connectors,
  };
};
