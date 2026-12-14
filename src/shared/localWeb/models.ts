import type { ProviderConfig } from '../providers';

export const WebModelStorage = {
  Memory: 'memory',
  Locked: 'locked',
  Unlocked: 'unlocked',
} as const;
export type WebModelStorage = typeof WebModelStorage[keyof typeof WebModelStorage];

// Non-Latin-1 characters make this invalid as an HTTP Authorization header.
// The web backend resolves this reference only for a matching provider route.
export const WEB_MODEL_KEY = '••••••••';

export type WebModel = NonNullable<ProviderConfig['models']>[number];
export type WebProvider = Pick<ProviderConfig, 'baseUrl' | 'apiFormat' | 'openaiApiMode' | 'displayName' | 'authType' | 'codingPlanEnabled'> & {
  enabled?: boolean;
  models: WebModel[];
  hasKey?: boolean;
};

export const WebMedia = { Image: 'image', Voice: 'voice' } as const;
export type WebMedia = typeof WebMedia[keyof typeof WebMedia];
export const WEB_DECISION_ROUTE = '/api/agent/decision-model';
export const TRANSCRIBE_ROUTE = '/api/agent/transcribe';
export interface WebMediaEndpoint {
  model: string;
  baseUrl: string;
  provider?: string;
  hasKey?: boolean;
}

export interface WebModelCatalog {
  media?: Partial<Record<WebMedia, WebMediaEndpoint>>;
  configured: boolean;
  model: string;
  models?: string[];
  baseUrl: string;
  defaultProvider?: string;
  hasKey?: boolean;
  providers?: Record<string, WebProvider>;
  storage?: WebModelStorage;
}
