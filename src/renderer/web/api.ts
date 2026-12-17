import { AgentId } from '@shared/agent';

import { AGENT_HEADER, DIRECTORY_HEADER } from '../../web/workspaces/constants';
import { enterprise } from './enterpriseHost';

type Session = { id?: string; agentId?: string; cwd?: string };
let currentAgent: () => string = () => AgentId.Main;
let currentSession: () => Session | null = () => null;
let globalDirectory = '';
const directories = new Map<string, string>();

export function bindAgent(resolve: () => string, session: () => Session | null = () => null) {
  currentAgent = resolve;
  currentSession = session;
}

export function getAgentId() { return currentAgent() || AgentId.Main; }
export function getCurrentSession() { return currentSession(); }
export function defaultDirectory() { return globalDirectory; }
export function setDefaultDirectory(path: string) { globalDirectory = path; }
export function setAgentDirectory(id: string, path?: string) {
  if (path) directories.set(id, path);
  else directories.delete(id);
}

export function agentCwd(id = getAgentId()) {
  const session = currentSession();
  if ((session?.agentId || AgentId.Main) === id && session?.cwd) return session.cwd;
  return directories.get(id) || defaultDirectory();
}

export async function apiFetch(path: string, init: RequestInit = {}, agentId = getAgentId(), cwd?: string): Promise<Response> {
  if (enterprise) {
    const { enterpriseRequest } = await import('./enterpriseApi');
    return enterpriseRequest(enterprise, path, init);
  }
  const headers = new Headers(init.headers);
  headers.set('X-Lobster-Web', '1');
  if (!headers.has(AGENT_HEADER)) headers.set(AGENT_HEADER, agentId);
  if (cwd) headers.set(DIRECTORY_HEADER, encodeURIComponent(cwd));
  return fetch(path, { ...init, headers, mode: 'same-origin', redirect: 'error' });
}
export async function apiJson<T>(path: string, init?: RequestInit, agentId = getAgentId(), cwd?: string): Promise<T> {
  const response = await apiFetch(path, init, agentId, cwd);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.code ?? body?.error ?? String(response.status));
  }
  return response.json();
}
export function postJson(payload: unknown): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
}
