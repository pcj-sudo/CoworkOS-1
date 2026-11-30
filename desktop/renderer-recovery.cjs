const RETRY_DELAYS_MS = [500, 1500, 4000];

function createRendererRecovery({
  isClosing,
  getWindow,
  recreateWindow,
  onFailure,
  setTimeoutFn = setTimeout,
  logger = console
}) {
  let scheduled = false;
  let attempts = 0;

  return {
    markHealthy() {
      attempts = 0;
    },
    handle(crashedWindow, details = {}) {
      logger.error?.("CoworkOS renderer exited", {
        reason: details.reason,
        exitCode: details.exitCode
      });
      if (scheduled || isClosing() || getWindow() !== crashedWindow) return;

      if (attempts >= RETRY_DELAYS_MS.length) {
        onFailure(new Error("页面进程连续崩溃，已停止自动恢复。请重启 CoworkOS。"));
        return;
      }

      const delay = RETRY_DELAYS_MS[attempts++];
      scheduled = true;
      setTimeoutFn(async () => {
        scheduled = false;
        if (isClosing() || getWindow() !== crashedWindow) return;
        try {
          await recreateWindow(crashedWindow);
        } catch (error) {
          logger.error?.("CoworkOS renderer recovery failed", error);
          onFailure(error instanceof Error ? error : new Error(String(error)));
        }
      }, delay);
    }
  };
}

module.exports = { createRendererRecovery };
