// dsh-media-gen 0.2.2, upstream lib/video-protocol.js, distributed under LICENSE.dsh-media-gen.
type Active = { baseUrl: string; apiKeyEnv: string; protocol: string; model: string; parameters: { duration: number } };
type RequestSpec = { url: string; headers: Record<string, string>; method: string };
export function compileVideoRequest(active: Active, input: { prompt: string; operation: string; sourceUrl?: string }): RequestSpec & { body: Record<string, unknown> };
export function compileVideoQuery(active: Active, taskId: string): RequestSpec;
export function compileVideoDownload(active: Active, taskId: string): RequestSpec | null;
export function parseVideoResponse(active: Active, payload: unknown): {
  taskId?: string; status: string; progress?: number; url?: string;
};
