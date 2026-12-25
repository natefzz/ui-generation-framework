import type { ActivityStatus, BatchEntry, Catalog, EventPage, RunEntry } from './types';

export async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`Request failed (HTTP ${response.status})`);
  return response.json();
}

export async function postJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (!response.ok)
      throw new Error(
        text.trim().slice(0, 500) || `Submission failed (HTTP ${response.status} ${response.statusText})`,
      );
    throw new Error(`The API returned invalid JSON (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error
        : text.trim();
    throw new Error(message || `Submission failed (HTTP ${response.status} ${response.statusText})`);
  }
  if (data === null)
    throw new Error(`The API returned an empty response (HTTP ${response.status} ${response.statusText}).`);
  return data as T;
}

export const api = {
  runs: (signal?: AbortSignal) => getJson<RunEntry[]>('/api/runs', signal),
  batches: (signal?: AbortSignal) => getJson<BatchEntry[]>('/api/batches', signal),
  status: (signal?: AbortSignal) => getJson<ActivityStatus>('/api/status', signal),
  catalog: (refresh = false, signal?: AbortSignal) =>
    getJson<Catalog>(`/api/options${refresh ? '?refresh=1' : ''}`, signal),
  events: (id: string, cursor: number, agent: boolean, signal?: AbortSignal) =>
    getJson<EventPage>(
      `/api/runs/${encodeURIComponent(id)}/${agent ? 'agent-activity' : 'activity'}?cursor=${cursor}`,
      signal,
    ),
};
