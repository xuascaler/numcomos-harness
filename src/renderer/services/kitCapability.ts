import {
  buildKitReferenceUri,
  type KitReference,
  KitReferenceKind,
  KitReferenceSource,
} from '../../shared/kit/constants';
import type { MarketplaceKit } from '../types/kit';
import { resolveLocalizedText } from './skill';

export { getInstalledKitSkillIds, resolveSelectedKitCapabilities } from '../../shared/kit/capabilities';

export const buildKitReferences = (
  kitIds: string[],
  marketplaceKits: MarketplaceKit[],
): KitReference[] => {
  return kitIds.map((kitId) => {
    const kit = marketplaceKits.find(item => item.id === kitId);
    const name = kit?.name ? resolveLocalizedText(kit.name) : undefined;
    return {
      kind: KitReferenceKind.Kit,
      id: kitId,
      ...(name ? { name } : {}),
      uri: buildKitReferenceUri(kitId),
      source: KitReferenceSource.LobsterAiKits,
    };
  });
};
