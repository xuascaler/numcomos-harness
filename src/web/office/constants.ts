import type { OfficeAgentRequest, OfficeAgentResponse } from '../../shared/office/core/officeFile';

/** Browser and Node share the routes, but editor handles never contain server paths. */
export const OfficeRoute = {
  List: '/api/office/list',
  Download: '/api/office/download',
  Upload: '/api/office/upload',
  Create: '/api/office/create',
  Delete: '/api/office/delete',
  Rename: '/api/office/rename',
  Open: '/api/office/open',
  Read: '/api/office/read',
  Save: '/api/office/save',
  Checkpoint: '/api/office/checkpoint',
  DiscardDraft: '/api/office/discardDraft',
  KeepAlive: '/api/office/keepAlive',
  Release: '/api/office/release',
} as const;
export type OfficeRoute = typeof OfficeRoute[keyof typeof OfficeRoute];

export interface OfficeEntry {
  filePath: string;
  size: number;
  modifiedAt: number;
}

export const OFFICE_HEARTBEAT_MS = 60_000;

/** One same-origin control socket per tab, separate from individual Cowork turns. */
export const OfficeSocketPath = '/api/office/online';
export const OfficeFrame = {
  Ready: 'ready', Call: 'call', Done: 'done', Cancel: 'cancel',
} as const;

export interface OnlineOfficeCall {
  type: typeof OfficeFrame.Call;
  request: OfficeAgentRequest;
  agentId: string;
  cwd: string;
  relative: string;
  /** If a document was already open, the same handle must still own it when dispatched. */
  handleId?: string;
}
export type OfficeCommand = OnlineOfficeCall | { type: typeof OfficeFrame.Cancel; requestId: string };
export type OfficeReport = { type: typeof OfficeFrame.Ready; handles: string[] }
  | (OfficeAgentResponse & { type: typeof OfficeFrame.Done; handleId?: string });
