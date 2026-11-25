/** Same-origin best-effort mirror transport. Core authorizes every remote job. */
export type PamSyncEvent = {
  kind: 'hello' | 'state'; version?: number; from?: string; at?: number;
  sessionId?: string; orgId?: string; jobId?: string;
  status?: 'processing' | 'ready' | 'cancelled' | 'failed';
  stage?: string; current?: number; total?: number; record?: string;
  protocol?: string; percent?: number; filename?: string;
  errorCode?: string; cancelling?: boolean;
};
const CHANNEL = 'pam-replay-mp4-ui-v12';
const instance = (() => {
  try { return crypto.randomUUID(); } catch { return `${Date.now()}-${Math.random()}`; }
})();
const channel = typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel(CHANNEL) : null;
const listeners = new Set<(event: PamSyncEvent) => void>();
const guid = /^[0-9a-f-]{36}$/i;

export function publishPamMp4(event: PamSyncEvent): void {
  if (!channel) return;
  if (event.kind !== 'hello' && (!guid.test(event.sessionId || '') || !guid.test(event.jobId || ''))) return;
  try { channel.postMessage({ ...event, version: 12, from: instance, at: Date.now() }); }
  catch { /* UI sync is optional */ }
}
export function subscribePamMp4(callback: (event: PamSyncEvent) => void): () => void {
  if (!channel) return () => {};
  listeners.add(callback);
  publishPamMp4({ kind: 'hello' });
  return () => listeners.delete(callback);
}
if (channel) channel.onmessage = ({ data: msg }: MessageEvent<PamSyncEvent>) => {
  if (!msg || msg.version !== 12 || msg.from === instance ||
      !Number.isFinite(msg.at) || Math.abs(Date.now() - (msg.at || 0)) > 30000 ||
      !['hello', 'state'].includes(msg.kind)) return;
  if (msg.kind === 'state' && (!guid.test(msg.sessionId || '') || !guid.test(msg.jobId || '') ||
      !['processing', 'ready', 'cancelled', 'failed'].includes(msg.status || ''))) return;
  for (const listener of listeners) {
    try { listener(msg); } catch { /* never break other tab listeners */ }
  }
};
