import type { AgentModelSelectionMode, AgentSource, SubagentCollaborationMode } from '../../shared/agent/constants';
import type { ModelThinkingLevel } from '../../shared/providers/modelThinking';

export const AGENT_HEADER = 'X-Lobster-Agent';
export const DIRECTORY_HEADER = 'X-Lobster-Directory';
export const WORKSPACES_ROUTE = '/api/workspaces';
export const ExpertAction = {
  Catalog: 'catalog', Install: 'install', Upgrade: 'upgrade', Dismiss: 'dismiss', Busy: 'busy',
  Reorder: 'reorder', Templates: 'templates', Presets: 'presets',
} as const;
export type ExpertAction = typeof ExpertAction[keyof typeof ExpertAction];
export const EXPERT_QUERY = 'experts';
export const DirectoryAction = { Browse: 'browse', Create: 'create' } as const;
export interface FolderListing {
  path: string;
  parent?: string;
  children: string[];
}
export const DIRECTORY_ROUTE = WORKSPACES_ROUTE + '/directory';
export const FilesRoute = {
  Git: '/api/files/git',
  Services: '/api/files/services',
  List: '/api/files/list',
  Upload: '/api/files/upload',
  Download: '/api/files/download',
  Write: '/api/files/write',
  Rename: '/api/files/rename',
  Delete: '/api/files/delete',
} as const;
export type FilesRoute = typeof FilesRoute[keyof typeof FilesRoute];

export interface WorkspaceAgent {
  id: string;
  name: string;
  workingDirectory?: string;
  configuredDirectory?: string;
  description: string;
  systemPrompt: string;
  identity: string;
  model: string;
  modelSelectionMode: AgentModelSelectionMode;
  thinkingLevel: ModelThinkingLevel | '';
  icon: string;
  skillIds: string[];
  subagentCollaborationMode: SubagentCollaborationMode;
  subagentAllowAgentIds: string[];
  enabled: boolean;
  pinned: boolean;
  sortOrder: number | null;
  isDefault: boolean;
  source: AgentSource;
  presetId: string;
  presetRevision?: number;
  dismissedPresetRevision?: number;
  iconCustomized?: boolean;
  pinOrder?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceEntry {
  filePath: string;
  name: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: number;
}
