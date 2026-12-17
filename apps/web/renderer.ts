import type { ExtensionItem, Guidance, Specialist } from './contract';
import type { Slot, Tab } from './uiPlugins';

// The browser renderer receives a scoped client, never a provider key or a runtime URL.
export interface EnterpriseHost {
  scope: string;
  agent: boolean;
  model: string;
  request(path: string, init?: RequestInit): Promise<Response>;
  open(tab: Tab): void;
  team(): Specialist[];
  progress(items: { run?: string; active: boolean; guidance?: Guidance; specialist?: string }): void;
  slot(name: Slot | ExtensionItem['kind'], node: ShadowRoot | null): void;
}

export interface RendererActions {
  view(id: string): Promise<void>;
  insert(text: string): void;
  extensionsChanged(): void;
}
export type StartRenderer = (host: EnterpriseHost) => Promise<RendererActions>;
