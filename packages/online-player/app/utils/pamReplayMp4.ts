/**
 * PAM online-player MP4 export client.
 * Uses the SAME Core endpoints, job locks and 30-minute output file cache as
 * Lina Audits. Never fetches or re-encodes replay material in the browser.
 */
import { reactive } from "vue";
import { apiRequest } from "#imports";
import { replayRequestOrgId } from "#online-player/utils/replay";
import { publishPamMp4, subscribePamMp4, type PamSyncEvent } from "#online-player/utils/pamMp4Sync";

export interface PamReplayTarget {
  id: string;
  orgId?: string;
  originalUrl: string;
}
export type PamToastStatus = "processing" | "success" | "error" | "warning" | "cancelled";
export interface PamReplayToast {
  id: number;
  status: PamToastStatus;
  stage: string;
  record: string;
  filename?: string;
  percent: number;
  visualPercent: number;
  isRdp: boolean;
  mirrored?: boolean;
  stepSince: number;
  stepKey: string;
  current: number;
  total: number;
  message: string;
  hovered: boolean;
  cancelling: boolean;
  cancel?: () => Promise<void>;
  retry?: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

// PAM MP4 V14 - Long Recording Support.
const MAX_TOASTS = 3;
const POLL_MS = 5000;
const MAX_JOB_MS = 9 * 60 * 60 * 1000;
const DISMISS_MS = 5000;
const inFlight: { target: PamReplayTarget; jobId?: string; cancelled: boolean; toast: PamReplayToast }[] = [];
const recentClicks = new Map<string, number>();
let toastId = 0;
let throttledUntil = 0;
export const pamMp4Toasts = reactive<PamReplayToast[]>([]);

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const text = (vi: string, en: string) => /^vi/i.test(document.documentElement.lang || navigator.language) ? vi : en;

export function parsePamReplayDownloadUrl(raw?: string): PamReplayTarget | null {
  if (!raw || typeof window === "undefined") return null;
  let url: URL;
  try { url = new URL(raw, window.location.origin); } catch { return null; }
  if (url.origin !== window.location.origin || url.username || url.password) return null;
  const match = url.pathname.match(/^\/api\/v1\/terminal\/sessions\/([0-9a-f-]{36})\/replay\/download\/?$/i);
  if (!match) return null;
  const orgId = url.searchParams.get("oid") || replayRequestOrgId(window.location.search) || undefined;
  return { id: match[1], orgId: orgId || undefined, originalUrl: raw };
}

function removeToast(notice: PamReplayToast) {
  if (notice.timer) clearTimeout(notice.timer);
  notice.timer = null;
  const index = pamMp4Toasts.indexOf(notice);
  if (index !== -1) pamMp4Toasts.splice(index, 1);
}
function scheduleHide(notice: PamReplayToast) {
  if (notice.timer) clearTimeout(notice.timer);
  notice.timer = null;
  if (notice.status !== "processing" && !notice.hovered) {
    notice.timer = setTimeout(() => removeToast(notice), DISMISS_MS);
  }
}
export function pamToastHover(notice: PamReplayToast, entered: boolean) {
  notice.hovered = entered;
  scheduleHide(notice);
}
export function pamToastClose(notice: PamReplayToast) {
  if (notice.status !== "processing") removeToast(notice);
}
function showToast(status: PamToastStatus, record: string, message = "", isRdp = false) {
  const notice: PamReplayToast = reactive({
    id: ++toastId, status, stage: "queued", record,
    percent: 0, visualPercent: 0, isRdp, stepSince: Date.now(), stepKey: "",
    current: 0, total: 0, message, hovered: false, cancelling: false,
    timer: null
  });
  while (pamMp4Toasts.length >= MAX_TOASTS) {
    // Processing jobs are never displaced: they must retain their Cancel UI.
    const idx = pamMp4Toasts.findIndex((entry) => entry.status !== "processing" && !entry.hovered);
    if (idx < 0) return notice; // Too many protected notices; don't obscure them.
    removeToast(pamMp4Toasts[idx]!);
  }
  pamMp4Toasts.push(notice);
  scheduleHide(notice);
  return notice;
}
function updateToastStage(notice: PamReplayToast, job: any) {
  const stage = String(job?.stage || job?.status || "processing");
  const current = Math.max(0, Number(job?.current) || 0);
  const total = Math.max(0, Number(job?.total) || 0);
  const key = `${stage}:${current}:${total}`;
  if (key !== notice.stepKey) {
    notice.stepKey = key;
    notice.stepSince = Date.now();
  }
  notice.stage = notice.cancelling ? "cancelling" : stage;
  notice.current = current;
  notice.total = total;
  notice.percent = stage === "finalizing" ? 98 : total > 0 ? Math.min(95, Math.floor(current / total * 95)) : 0;
  // Both SSH and RDP use the same bounded visual progression (V12).
  if (typeof job?.filename === "string" && job.filename.toLowerCase().endsWith(".mp4")) {
    notice.filename = job.filename;
    notice.record = job.filename.slice(0, -4);
  }
}

/** RDP visual estimate, bounded to the NEXT real worker milestone. */
export function rdpEstimatedTarget(stage: string, current: number, total: number, elapsedSeconds: number) {
  if (stage === "cancelling") return null;
  if (stage === "finalizing") return 98;
  if (stage === "queued" || !total) return 0;
  const n = Math.max(1, Number(total) || 1);
  const completed = Math.min(n, Math.max(0, Number(current) || 0));
  const low = completed / n * 95;
  if (completed >= n) return 95;
  const high = Math.max(low, (completed + 1) / n * 95 - 1);
  return Math.min(95, low + (high - low) * (1 - Math.exp(-Math.max(0, elapsedSeconds) / 55)));
}
function startAnimation(notice: PamReplayToast) {
  return setInterval(() => {
    if (notice.status !== "processing" || notice.cancelling || notice.stage === "ready") return;
    const target = rdpEstimatedTarget(notice.stage, notice.current, notice.total, (Date.now() - notice.stepSince) / 1000);
    if (target === null) return;
    notice.visualPercent = Math.min(98, notice.visualPercent + Math.min(1.4, Math.max(0, target - notice.visualPercent) * .12));
  }, 350);
}

function getStatus(error: unknown) {
  const candidate = error as { status?: number; response?: { status?: number } } | null;
  return Number(candidate?.status || candidate?.response?.status || 0);
}
function getRetryAfter(error: unknown) {
  const candidate = error as { retryAfter?: number; response?: { headers?: { get?: (n: string) => string | null } } } | null;
  const header = candidate?.response?.headers?.get?.("retry-after");
  const seconds = Number(header || candidate?.retryAfter);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(600, Math.ceil(seconds)) : 60;
}
function apiBase(target: PamReplayTarget) {
  return `/api/v1/terminal/sessions/${encodeURIComponent(target.id)}/replay/mp4/`;
}
function originalDownload(url: string) {
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}
function preparedDownload(target: PamReplayTarget, jobId: string) {
  const url = new URL(`${apiBase(target)}download/`, window.location.origin);
  if (target.orgId) url.searchParams.set("oid", target.orgId);
  url.searchParams.set("job_id", jobId);
  originalDownload(url.pathname + url.search);
}


// V12: a page owns only jobs it created. Mirrored tabs do not initiate a job
// or a second download, and authorization is checked with Core before showing
// session-specific data. The bus does not carry cookies, auth tokens or video.
// V13: unlike Audits (which is a session dashboard), a Luna Player shows
// remote activity only for the recording currently open in this player.
// Core still enforces one active export/user regardless of the visible toast.
let currentReplayTarget: { id: string; orgId?: string } | null = null;

const norm = (value?: string) => String(value || '').trim().toLowerCase();
function matchesCurrentReplay(packet: Pick<PamSyncEvent, 'sessionId' | 'orgId'>): boolean {
  const current = currentReplayTarget;
  if (!current || !packet.sessionId || norm(current.id) !== norm(packet.sessionId)) return false;
  // Session UUIDs are unique; if either org is unavailable, defer authority
  // to the authenticated Core status endpoint rather than guessing an org.
  return !(current.orgId && packet.orgId && norm(current.orgId) !== norm(packet.orgId));
}

/** Called by ReplayControls when the visible player session changes. */
export function setPamReplayActiveTarget(target: PamReplayTarget | null): void {
  const next = target?.id ? { id: target.id, orgId: target.orgId } : null;
  const changed = norm(currentReplayTarget?.id) !== norm(next?.id) ||
    norm(currentReplayTarget?.orgId) !== norm(next?.orgId);
  currentReplayTarget = next;
  if (!changed) return;
  // Remove mirrors belonging to the previously viewed recording. This does
  // NOT cancel the conversion owned by another tab or delete its Core cache.
  for (const [key, remote] of remoteSyncJobs) {
    const [orgId, sessionId] = key.split(':');
    if (!matchesCurrentReplay({ sessionId, orgId })) {
      clearInterval(remote.animation);
      removeToast(remote.toast);
      remoteSyncJobs.delete(key);
    }
  }
  for (const [key, event] of pendingJobs) {
    if (!matchesCurrentReplay(event)) pendingJobs.delete(key);
  }
  // Subscriptions are installed before ReplayControls is mounted. A targeted
  // hello after binding the current session makes late-opened tabs catch up.
  if (currentReplayTarget) publishPamMp4({
    kind: 'hello', sessionId: currentReplayTarget.id, orgId: currentReplayTarget.orgId
  });
}

const ownedSyncJobs = new Map<string, PamSyncEvent>();
const remoteSyncJobs = new Map<string, { toast: PamReplayToast; animation: ReturnType<typeof setInterval> }>();
const verifyingJobs = new Set<string>();
const pendingJobs = new Map<string, PamSyncEvent>();
// V13: keep a short-lived, anonymous BUSY hint for other recordings. No toast,
// metadata, or Core status GET is created for a nonmatching recording. Core is
// still the authoritative lock if a hint expires or was never received.
const remoteActiveHints = new Map<string, number>();
function rememberRemoteActivity(packet: PamSyncEvent): void {
  if (!packet.sessionId || !packet.jobId) return;
  const key = `${packet.orgId || ''}:${packet.sessionId}:${packet.jobId}`;
  if (packet.status === 'processing') remoteActiveHints.set(key, Date.now() + 18000);
  else remoteActiveHints.delete(key);
  if (remoteActiveHints.size > 64) {
    for (const [id, expires] of remoteActiveHints) {
      if (expires <= Date.now()) remoteActiveHints.delete(id);
    }
    // A bounded map cannot grow without limit if an untrusted tab spams IDs.
    if (remoteActiveHints.size > 64) remoteActiveHints.clear();
  }
}
function anyRemoteActiveHint(): boolean {
  for (const [key, expires] of remoteActiveHints) {
    if (expires <= Date.now()) remoteActiveHints.delete(key);
  }
  return remoteActiveHints.size > 0;
}
function publishOwnedState(target: PamReplayTarget, jobId: string | undefined,
  notice: PamReplayToast, status: 'processing' | 'ready' | 'cancelled' | 'failed' = 'processing'): void {
  if (!jobId) return;
  const key = `${target.orgId || ''}:${target.id}`;
  const packet: PamSyncEvent = {
    kind: 'state', sessionId: target.id, orgId: target.orgId, jobId, status,
    stage: notice.stage, protocol: notice.isRdp ? 'rdp' : 'ssh',
    current: notice.current, total: notice.total, percent: notice.visualPercent,
    cancelling: notice.cancelling
  };
  if (status === 'processing') ownedSyncJobs.set(key, packet);
  else ownedSyncJobs.delete(key);
  publishPamMp4(packet);
}
function applyRemoteState(remote: { toast: PamReplayToast; animation: ReturnType<typeof setInterval> },
    packet: PamSyncEvent): void {
  const notice = remote.toast;
  if (notice.status !== 'processing' && packet.status === 'processing') return;
  if (packet.record) notice.record = packet.record.slice(0, 255);
  if (notice.stage === 'ready' && packet.status === 'processing') return;
  notice.isRdp = packet.protocol === 'rdp';
  if (packet.status === 'processing') {
    notice.cancelling = Boolean(packet.cancelling);
    notice.stage = notice.cancelling ? 'cancelling' : String(packet.stage || 'queued');
    updateToastStage(notice, {
      stage: notice.stage, current: packet.current, total: packet.total
    });
    notice.visualPercent = Math.min(98, Math.max(notice.visualPercent, Number(packet.percent) || 0));
  } else {
    clearInterval(remote.animation);

    const finish = () => {
      notice.status = packet.status === 'ready' ? 'success' : packet.status === 'cancelled' ? 'cancelled' : 'error';
      notice.cancelling = false;
      notice.stage = packet.status || '';
      notice.message = packet.status === 'ready'
        ? text('MP4 đã sẵn sàng tại tab bắt đầu tải.', 'MP4 is ready in the initiating tab.')
        : packet.status === 'cancelled'
          ? text('Đã dừng xử lý. Recording gốc được giữ nguyên.', 'Conversion stopped. Original recording was not changed.')
          : text('Chuyển đổi MP4 thất bại.', 'MP4 conversion failed.');
      scheduleHide(notice);
      const key = `${packet.orgId || ''}:${packet.sessionId}:${packet.jobId}`;
      setTimeout(() => remoteSyncJobs.delete(key), 120000);
    };

    if (packet.status === 'ready') {
      if (notice.status !== 'processing' || notice.stage === 'ready') return;

      notice.stage = 'ready';
      notice.cancelling = false;
      notice.percent = 100;
      notice.visualPercent = 100;
      notice.message = text('MP4 đã sẵn sàng.', 'MP4 is ready.');

      setTimeout(() => {
        if (notice.status === 'processing' && notice.stage === 'ready') finish();
      }, 1200);
    } else {
      finish();
    }
  }
}
async function receiveSyncPacket(packet: PamSyncEvent): Promise<void> {
  if (packet.kind === 'hello') {
    for (const value of ownedSyncJobs.values()) {
      if ((!packet.sessionId || norm(packet.sessionId) === norm(value.sessionId)) &&
          (!packet.orgId || !value.orgId || norm(packet.orgId) === norm(value.orgId))) {
        publishPamMp4(value);
      }
    }
    return;
  }
  if (!packet.sessionId || !packet.jobId) return;
  rememberRemoteActivity(packet); // global one-job hint, invisible to the user
  // Do not show, query or cache any other recording's toast in this Player.
  if (!matchesCurrentReplay(packet)) return;
  const key = `${packet.orgId || ''}:${packet.sessionId}`;
  if (inFlight.some(entry => `${entry.target.orgId || ''}:${entry.target.id}` === key)) return;
  const full = `${key}:${packet.jobId}`;
  const existing = remoteSyncJobs.get(full);
  if (existing) { applyRemoteState(existing, packet); return; }
  pendingJobs.set(full, packet);
  if (verifyingJobs.has(full)) return;
  verifyingJobs.add(full);
  try {
    const base = `/api/v1/terminal/sessions/${encodeURIComponent(packet.sessionId)}/replay/mp4/`;
    const checked = await apiRequest<{ status: string; filename?: string }>({
      method: 'GET', path: `${base}status/`, query: { job_id: packet.jobId }, orgId: packet.orgId
    });
    if (!['queued', 'processing', 'ready', 'cancelled', 'failed'].includes(checked?.status)) return;
    const latest = pendingJobs.get(full) || packet;
    // The user might have navigated to another replay during the Core GET.
    if (!matchesCurrentReplay(latest)) return;
    const notice = showToast('processing', checked?.filename?.replace(/\.mp4$/i, '') || 'MP4 recording',
      '', latest.protocol === 'rdp');
    notice.mirrored = true;
    notice.cancel = async () => {
      if (notice.status !== 'processing' || notice.cancelling) return;
      notice.cancelling = true;
      notice.stage = 'cancelling';
      try {
        await apiRequest({ method: 'POST', path: `${base}cancel/`,
          query: { job_id: packet.jobId }, orgId: packet.orgId });
      } catch {
        notice.cancelling = false;
        notice.message = text('Không gửi được lệnh hủy. Thử lại.', 'Cancellation failed. Retry.');
      }
    };
    const remote = { toast: notice, animation: startAnimation(notice) };
    remoteSyncJobs.set(full, remote);
    applyRemoteState(remote, latest);
  } catch { /* Core denied access or GET was temporarily rate-limited; never mirror unchecked sessions */ }
  finally {
    verifyingJobs.delete(full);
    pendingJobs.delete(full);
  }
}
if (typeof window !== 'undefined') subscribePamMp4((packet) => { void receiveSyncPacket(packet); });

export async function startPamReplayMp4(target: PamReplayTarget, isRdp = false): Promise<void> {
  const now = Date.now();
  if (throttledUntil > now) {
    showToast("warning", target.id, text(`Giới hạn API. Thử lại sau ${Math.ceil((throttledUntil - now)/1000)} giây.`,
      `API rate limit. Retry in ${Math.ceil((throttledUntil - now)/1000)}s.`));
    return;
  }
  if (anyRemoteActiveHint()) {
    showToast('warning', target.id, text('Đang có một recording khác được chuyển đổi.',
      'Another recording is being converted. Finish or cancel it first.'));
    return;
  }
  if ([...remoteSyncJobs.values()].some(entry => entry.toast.status === 'processing')) {
    showToast('warning', target.id, text('Một conversion đang chạy trong tab khác.',
      'A conversion is already running in another tab.'));
    return;
  }
  if (inFlight.length) {
    showToast("warning", target.id, text("Một recording khác đang được xử lý.", "Another recording is being processed."));
    return;
  }
  const key = `${target.orgId || ""}:${target.id}`;
  if (now - (recentClicks.get(key) || 0) < 2500) return;
  recentClicks.set(key, now);
  if (recentClicks.size > 100) recentClicks.clear();

  const toast = showToast("processing", target.id, "", isRdp);
  const operation = { target, jobId: undefined as string | undefined, cancelled: false, toast };
  inFlight.push(operation);
  const animation = startAnimation(toast);
  const base = apiBase(target);
  toast.cancel = async () => {
    if (toast.cancelling || toast.stage === "ready" || toast.status !== "processing") return;
    operation.cancelled = true;
    toast.cancelling = true;
    toast.stage = "cancelling";
    publishOwnedState(target, operation.jobId, toast);
    if (!operation.jobId) return;
    try {
      const response = await apiRequest<{ status: string }>({
        method: "POST", path: `${base}cancel/`, query: { job_id: operation.jobId }, orgId: target.orgId
      });
      if (response.status === "ready") toast.cancelling = false;
    } catch (error) {
      toast.cancelling = false;
      operation.cancelled = false;
      toast.message = text("Không thể gửi yêu cầu hủy; có thể thử lại.", "Could not cancel; you can retry.");
    }
  };
  try {
    const created = await apiRequest<{ job_id: string; status: string }>({
      method: "POST", path: base, orgId: target.orgId
    });
    if (!created?.job_id) throw new Error("Missing export job ID");
    operation.jobId = created.job_id;
    publishOwnedState(target, operation.jobId, toast);
    if (operation.cancelled) {
      // User clicked Cancel before the create request completed.
      toast.cancelling = false;
      operation.cancelled = false;
      await toast.cancel?.();
    }
    const deadline = Date.now() + MAX_JOB_MS;
    while (Date.now() < deadline) {
      let result: { status: string; stage?: string; current?: number; total?: number;
        error_code?: string; filename?: string };
      try {
        result = await apiRequest({
          method: "GET", path: `${base}status/`, query: { job_id: operation.jobId }, orgId: target.orgId
        });
      } catch (error) {
        if (getStatus(error) === 429) {
          toast.stage = "rate_limited";
          await wait(Math.min(getRetryAfter(error) * 1000, Math.max(0, deadline - Date.now())));
          continue; // Safe to retry GET; never blindly retry POST.
        }
        throw error;
      }
      updateToastStage(toast, result);
      if (result.status !== 'ready' && result.status !== 'cancelled' && result.status !== 'failed') {
        publishOwnedState(target, operation.jobId, toast);
      }
      if (result.status === "ready") {
        // PAM MP4 V15 Final - show 100% before downloading.
        toast.stage = "ready";
        toast.cancelling = false;
        toast.percent = 100;
        toast.visualPercent = 100;
        toast.message = text("MP4 đã sẵn sàng.", "MP4 is ready.");
        clearInterval(animation);
        publishOwnedState(target, operation.jobId, toast, 'ready');

        await wait(1200);

        toast.status = "success";
        preparedDownload(target, operation.jobId);
        toast.message = created.status === "ready"
          ? text("MP4 có sẵn trong cache. Đang yêu cầu tải.", "Cached MP4 is ready; starting download.")
          : text("MP4 đã sẵn sàng. Đang yêu cầu tải.", "MP4 is ready; starting download.");
        scheduleHide(toast);
        return;
      }
      if (result.status === "cancelled") {
        toast.status = "cancelled";
        toast.stage = "cancelled";
        toast.cancelling = false;
        toast.message = text("Đã dừng xử lý. Recording gốc được giữ nguyên.",
          "Conversion stopped. Original recording was not changed.");
        publishOwnedState(target, operation.jobId, toast, 'cancelled');
        scheduleHide(toast);
        return;
      }
      if (result.status === "failed") {
        publishOwnedState(target, operation.jobId, toast, 'failed');
        throw new Error(result.error_code || "unexpected_error");
      }
      await wait(POLL_MS);
    }
    throw new Error("processing_timeout");
  } catch (error) {
    const status = getStatus(error);
    if (status === 415) {
      // Keep the original behavior for protocols the MP4 service does not support.
      removeToast(toast);
      originalDownload(target.originalUrl);
      return;
    }
    toast.status = status === 429 || status === 409 ? "warning" : "error";
    if (status === 429) {
      const seconds = getRetryAfter(error);
      throttledUntil = Date.now() + seconds * 1000;
      toast.message = text(`Giới hạn yêu cầu. Thử lại sau ${seconds}s.`, `Request limit reached; retry in ${seconds}s.`);
    } else if (status === 409) {
      toast.message = text("Job khác đang chạy; không tạo conversion mới.", "Another export is active; no new job created.");
    } else {
      toast.message = text(`Không thể tạo MP4 (${error instanceof Error ? error.message : "unknown"}).`,
        `Cannot create MP4 (${error instanceof Error ? error.message : "unknown"}).`);
      toast.retry = () => { recentClicks.delete(key); removeToast(toast); void startPamReplayMp4(target, isRdp); };
    }
    // Do not auto-cancel on a client-side network/status error: this may be a
    // shared job currently monitored by Audits in another tab. Explicit
    // Cancel still works. Otherwise the 180-second worker lease expires if no
    // active consumer keeps polling.
    scheduleHide(toast);
  } finally {
    clearInterval(animation);
    if (operation.jobId) ownedSyncJobs.delete(`${target.orgId || ''}:${target.id}`);
    const index = inFlight.indexOf(operation);
    if (index >= 0) inFlight.splice(index, 1);
  }
}
