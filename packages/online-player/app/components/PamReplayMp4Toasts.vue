<script setup lang="ts">
import { watch, onBeforeUnmount } from "vue";
import { pamMp4Toasts, pamToastHover, pamToastClose,
  setPamReplayActiveTarget, type PamReplayTarget } from "#online-player/utils/pamReplayMp4";

const props = defineProps<{ activeTarget: PamReplayTarget | null }>();
watch(() => props.activeTarget, (target) => {
  if (typeof window !== "undefined") setPamReplayActiveTarget(target);
}, { immediate: true });
onBeforeUnmount(() => {
  if (typeof window !== "undefined") setPamReplayActiveTarget(null);
});

const { locale } = useI18n();
const vi = computed(() => locale.value.toLowerCase().startsWith("vi"));
const tr = (v: string, e: string) => vi.value ? v : e;
const stageLabel = (stage: string) => {
  const stages: Record<string, [string, string]> = {
    queued: ["Đang xếp hàng", "Queued"],
    loading: ["Đang đọc bản ghi", "Reading recording"],
    rendering: ["Đang dựng video", "Rendering video"],
    encoding: ["Đang mã hóa", "Encoding video"],
    finalizing: ["Đang hoàn tất", "Finalizing video"],
    ready: ["Hoàn tất", "Complete"],
    cancelling: ["Đang hủy", "Cancelling"],
    rate_limited: ["Chờ giới hạn API", "Waiting for rate limit"]
  };
  const words = stages[stage] || ["Đang xử lý", "Processing"];
  return tr(words[0], words[1]);
};
</script>

<template>
  <Teleport to="body">
    <div class="pam-player-toast-host" aria-live="polite">
      <TransitionGroup name="pam-player-notice" tag="div" class="pam-player-toast-stack">
        <section
          v-for="notice in pamMp4Toasts"
          :key="notice.id"
          class="pam-player-toast"
          :class="[
            `pam-player-toast--${notice.status}`,
            { 'pam-player-toast--ready': notice.status === 'processing' && notice.stage === 'ready' }
          ]"
          @mouseenter="pamToastHover(notice, true)"
          @mouseleave="pamToastHover(notice, false)"
        >
          <header class="pam-player-toast-head">
            <span class="pam-player-toast-icon">{{ notice.status === 'success' || notice.status === 'cancelled' ? '✓' : notice.status === 'error' ? '!' : 'i' }}</span>
            <div class="pam-player-toast-title-block">
              <strong>{{ notice.status === 'success' ? tr('Video MP4 đã sẵn sàng', 'MP4 video is ready') :
                notice.status === 'error' ? tr('Tạo MP4 thất bại', 'MP4 conversion failed') :
                notice.status === 'cancelled' ? tr('Đã hủy chuyển đổi MP4', 'MP4 conversion cancelled') :
                notice.status === 'warning' ? tr('Thông báo MP4', 'MP4 notice') :
                tr('Đang chuẩn bị MP4', 'Preparing MP4 video') }}</strong>
              <small>{{ notice.message || (notice.status === 'processing'
                ? tr('Có thể tiếp tục xem replay. Giữ tab mở.', 'You can keep watching. Keep this tab open.') : '') }}</small>
            </div>
            <button v-if="notice.status !== 'processing'" class="pam-player-toast-close" type="button"
              :aria-label="tr('Đóng', 'Dismiss')" @click="pamToastClose(notice)">×</button>
          </header>
          <p class="pam-player-toast-record" :title="notice.record">{{ notice.record }}</p>
          <template v-if="notice.status === 'processing'">
            <div class="pam-player-toast-progress-label">
              <span>{{ stageLabel(notice.stage) }}<span v-if="!notice.cancelling && notice.stage !== 'ready'"> · {{ tr('ước tính', 'estimated') }}</span></span>
              <b>{{ Math.floor(notice.visualPercent) }}%</b>
            </div>
            <div class="pam-player-toast-track" role="progressbar"
              :aria-valuenow="Math.floor(notice.visualPercent)" aria-valuemin="0" aria-valuemax="100"
              :aria-label="tr('Tiến độ ước tính', 'Estimated progress')">
              <div class="pam-player-toast-fill" :style="{ width: `${Math.floor(notice.visualPercent)}%` }" />
            </div>
            <button v-if="notice.stage !== 'ready'" class="pam-player-toast-cancel" type="button" :disabled="notice.cancelling"
              @click="notice.cancel?.()">{{ notice.cancelling ? tr('Đang hủy…', 'Cancelling…') : tr('Hủy chuyển đổi', 'Cancel conversion') }}</button>
          </template>
          <button v-else-if="notice.status === 'error' && notice.retry" type="button"
            class="pam-player-toast-cancel" @click="notice.retry?.()">{{ tr('Thử lại', 'Retry') }}</button>
        </section>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style>
.pam-player-toast-host {
  position: fixed; top: 56px; right: 16px; z-index: 900;
  width: min(385px, calc(100vw - 32px)); pointer-events: none;
}
.pam-player-toast-stack { display: flex; flex-direction: column; gap: 12px; }
.pam-player-toast {
  pointer-events: auto; position: relative; box-sizing: border-box;
  padding: 13px 14px; border-radius: 12px; border: 1px solid #bcd4f9;
  border-left: 3px solid #2563eb; background: #eff6ff; color: #334155;
  box-shadow: 0 10px 28px rgba(12, 32, 68, .14); font-family: inherit; font-size: 12px;
}
.pam-player-toast--success { background: #eafaf0; border-color: #a9ddbe; border-left-color: #16a34a; }
.pam-player-toast--error { background: #fff1f2; border-color: #fecdd3; border-left-color: #dc2626; }
.pam-player-toast--warning { background: #fff7ed; border-color: #fed7aa; border-left-color: #d97706; }
.pam-player-toast-head { display: flex; align-items: flex-start; gap: 10px; }
.pam-player-toast-icon { display: grid; place-items: center; flex-shrink: 0; border-radius: 100%;
  color: #2563eb; background: rgba(37,99,235,.1); width: 24px; height: 24px; font-weight: 700; }
.pam-player-toast--success .pam-player-toast-icon { color: #15803d; background: #dcfce7; }
.pam-player-toast--error .pam-player-toast-icon { color: #b91c1c; background: #fee2e2; }
.pam-player-toast-title-block { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: 4px; }
.pam-player-toast-title-block strong { font-size: 13px; line-height: 1.3; }
.pam-player-toast-title-block small { color: #64748b; line-height: 1.4; }
.pam-player-toast-close { border: 0; background: transparent; color: #64748b; padding: 0 2px;
  font-size: 19px; line-height: 1; cursor: pointer; }
.pam-player-toast-record { margin: 10px 0 9px; padding: 6px 8px; border-radius: 6px;
  background: rgba(37, 99, 235, .06); font-size: 11px; overflow-wrap: anywhere; line-height: 1.4;
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.pam-player-toast-progress-label { display: flex; justify-content: space-between; gap: 8px; align-items: center;
  color: #64748b; font-size: 11px; margin-bottom: 6px; }
.pam-player-toast-track { height: 7px; border-radius: 10px; background: #dbeafe; overflow: hidden; }
.pam-player-toast-fill { height: 100%; position: relative; border-radius: 10px; background: #eab308;
  transition: width .35s ease; }
.pam-player-toast-fill::after { content: ''; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent, rgba(255,255,255,.48), transparent);
  transform: translateX(-100%); animation: pam-player-shimmer 2.1s infinite; }
@keyframes pam-player-shimmer { to { transform: translateX(100%); } }
.pam-player-toast-cancel { cursor: pointer; background: #fff; border: 1px solid #93c5fd;
  border-radius: 6px; color: #1d4ed8; font-weight: 650; font-size: 11px; padding: 6px 10px; margin-top: 10px; }
.pam-player-toast-cancel:disabled { opacity: .55; cursor: wait; }
.pam-player-notice-enter-active, .pam-player-notice-leave-active,
.pam-player-notice-move { transition: opacity .28s ease, transform .28s ease; }
.pam-player-notice-enter-from, .pam-player-notice-leave-to { opacity: 0; transform: translateX(32px); }
.pam-player-notice-leave-active { position: absolute; width: 100%; }
@media (prefers-reduced-motion: reduce) {
  .pam-player-notice-enter-active, .pam-player-notice-leave-active, .pam-player-notice-move { transition: none; }
  .pam-player-toast-fill::after { animation: none; }
}
</style>

<style>
/* V12: same compact cancellation acknowledgement as Audits. */
.pam-player-toast--cancelled {
  padding: 11px 13px;
  border-color: #fde68a;
  border-left-color: #d97706;
  background: #fffbeb;
}
.pam-player-toast--cancelled .pam-player-toast-icon {
  background: #fef3c7;
  color: #b45309;
}
.pam-player-toast--cancelled .pam-player-toast-title-block strong { color: #92400e; }
.pam-player-toast--cancelled .pam-player-toast-record {
  margin: 7px 0 3px;
  background: rgba(245, 158, 11, .065);
}
.pam-player-toast--cancelled .pam-player-toast-title-block small { color: #78716c; }
</style>


<style>
/* PAM MP4 V15 Final: confirmed completion before download. */
.pam-player-toast--ready .pam-player-toast-fill {
  background: #16a34a;
}
.pam-player-toast--ready .pam-player-toast-fill::after {
  animation: none;
  display: none;
}
</style>
