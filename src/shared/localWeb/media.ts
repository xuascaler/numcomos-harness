export const Media = {
  Api: '/api/media', Asset: '/api/media/asset', Admin: '/api/admin/media', Internal: '/internal/runtime/media',
  Image: 'image', Video: 'video', Create: 'create', Cancel: 'cancel', Resume: 'resume', Remove: 'remove',
  Save: 'save', Resolve: 'resolve', Disable: 'disable', Enable: 'enable',
  Queued: 'queued', Sending: 'sending', Running: 'running', Completed: 'completed', Failed: 'failed',
  Review: 'review', Cancelled: 'cancelled', Paused: 'paused',
  ImagePlugin: 'dsh-image-gen', MediaPlugin: 'dsh-media-gen',
  MaxSource: 6 * 1024 * 1024, MaxPrompt: 4000, Batch: 4,
} as const;

export const MediaProtocol = {
  Images: 'openai-images', Video: 'openai-compatible', Sora: 'sora', Wan: 'dashscope', Seedance: 'volcengine',
} as const;
export type MediaProtocol = typeof MediaProtocol[keyof typeof MediaProtocol];
export type MediaKind = typeof Media.Image | typeof Media.Video;
export type MediaState = typeof Media.Queued | typeof Media.Sending | typeof Media.Running | typeof Media.Completed
  | typeof Media.Failed | typeof Media.Review | typeof Media.Cancelled | typeof Media.Paused;
export type MediaModel = {
  id: string; label: string; model: string; kind: MediaKind; protocol: MediaProtocol;
  micros: number; reference: boolean; revision: number; seconds: number;
};
export type MediaProvider = MediaModel & { endpoint: string; enabled: boolean; rollout: number };
export type MediaJob = {
  id: string; prompt: string; kind: MediaKind; label: string; model: string; status: MediaState;
  progress: number; created: string; micros: number; charged: boolean | null; mime?: string; bytes?: number;
};
export type MediaFeed = { models: MediaModel[]; jobs: MediaJob[]; more: boolean };
export type MediaAdmin = {
  providers: MediaProvider[]; endpoints: string[]; configured: boolean;
  reviews: { id: string; owner: string; model: string; micros: number; created: string }[];
  totals: { owner: string; team: string; kind: MediaKind; count: number; completed: number; micros: number }[];
};
export const activeMedia = (state: MediaState) =>
  state === Media.Queued || state === Media.Sending || state === Media.Running;
export const mediaKind = (protocol: MediaProtocol) => protocol === MediaProtocol.Images ? Media.Image : Media.Video;
export const mediaCost = (micros: number) => '$' + (micros / 1e6).toFixed(6).replace(/0{1,4}$/, '');
export const mediaUrl = (owner: string, id: string, download = false) =>
  Media.Asset + '?' + new URLSearchParams({ owner, id, ...(download && { download: '1' }) });
