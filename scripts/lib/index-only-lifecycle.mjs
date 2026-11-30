// Shared by the local harness and its real-process interruption regressions.
// No server selection or process discovery happens here: stop owns that scope.
export function installIndexOnlyLifecycle({ stop, save, onInterrupt = () => {} }) {
  const controller = new AbortController();
  let firstSignal = null, cleanupPromise, interruptError;
  const codes = { SIGINT: 130, SIGTERM: 143 };

  function cleanup() {
    // Reserve the promise before invoking callbacks, including callbacks that
    // may emit another signal synchronously. Every caller joins this shutdown.
    cleanupPromise ??= Promise.resolve().then(async () => {
      const result = { stopped: true, error: interruptError, signal: firstSignal };
      try { result.stopped = (await stop()) !== false; }
      catch (error) { result.stopped = false; result.error = error; }
      result.error ??= interruptError;
      result.signal = firstSignal;
      try { await save(result); }
      catch (error) { result.error ??= error; }
      if (!result.stopped || result.error) process.exitCode ||= 1;
      return result;
    });
    return cleanupPromise;
  }

  function handleSignal(signal) {
    if (firstSignal) return;
    firstSignal = signal;
    const reason = new Error(`Interrupted by ${signal}`);
    reason.name = "AbortError";
    controller.abort(reason);
    process.exitCode = codes[signal];
    try { onInterrupt(signal); } catch (error) { interruptError = error; }
    // Default signal exit would bypass async finally. Keep the process alive
    // through stop/save, then preserve a failing signal-specific exit status.
    void cleanup().then(() => process.exit(codes[signal]));
  }

  const onSigint = () => handleSignal("SIGINT");
  const onSigterm = () => handleSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  async function run(operation) {
    controller.signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(controller.signal.reason);
      controller.signal.addEventListener("abort", onAbort, { once: true });
      Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return operation(controller.signal);
      }).then(value => {
        controller.signal.removeEventListener("abort", onAbort);
        if (controller.signal.aborted) reject(controller.signal.reason);
        else resolve(value);
      }, error => {
        controller.signal.removeEventListener("abort", onAbort);
        reject(error);
      });
    });
  }

  return {
    cleanup, run, signal: controller.signal,
    interrupted: () => firstSignal,
    throwIfInterrupted: () => controller.signal.throwIfAborted(),
    dispose() {
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    },
  };
}
