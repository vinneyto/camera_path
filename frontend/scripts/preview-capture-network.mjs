// Lifetimes of Playwright operations owned by the preview camera driver.
export function matchesDiscoveryHold(gate, requestId, data) {
  return (
    !gate.released &&
    requestId > gate.afterRequestId &&
    data.scene_revision === gate.revision &&
    (gate.identity === undefined || gate.identity === JSON.stringify(data))
  );
}

export async function finishDiscoveryRoute(route, signal, holdResponse) {
  const canceled = Promise.withResolvers();
  const onAbort = () => canceled.resolve();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    let response;
    try {
      if (!signal.aborted) {
        // Playwright's underlying API fetch isn't owned by the page request.
        // Keep its late rejection observed, but don't leave the route paused.
        const prepare = async () => {
          const fetched = await route.fetch({ maxRetries: 0, timeout: 16000 });
          if (!signal.aborted && fetched.ok())
            await holdResponse(fetched, canceled.promise);
          return fetched;
        };
        response = await Promise.race([prepare(), canceled.promise]);
      }
    } catch (error) {
      // Preparation won the race with a real failure. Abort the pending
      // interception but retain that failure even if the abort fails too.
      try {
        await route.abort(signal.aborted ? "aborted" : "failed");
      } catch (abortError) {
        throw new AggregateError(
          [error, abortError],
          `Discovery preparation failed: ${error.message}; route abort failed: ${abortError.message}`,
          { cause: error },
        );
      }
      throw error;
    }
    // Choose exactly one terminal action. Errors from the action itself still
    // reach the driver; don't try to handle the same route a second time.
    if (signal.aborted) await route.abort("aborted");
    else await route.fulfill({ response });
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function waitForResponse(page, [label, matches], signal, timeout) {
  const { promise, resolve, reject } = Promise.withResolvers();
  let settled = false;
  function settle(finish, value) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    page.off("response", onResponse);
    page.off("close", onClose);
    signal.removeEventListener("abort", onAbort);
    finish(value);
  }
  async function onResponse(response) {
    try {
      if (!settled && (await matches(response))) settle(resolve, response);
    } catch (error) {
      settle(reject, error);
    }
  }
  const onClose = () =>
    settle(reject, new Error(`Page closed waiting for ${label}`));
  const onAbort = () => settle(reject, signal.reason);
  const timer = setTimeout(
    () => settle(reject, new Error(`Timed out waiting for ${label}`)),
    timeout,
  );
  page.on("response", onResponse);
  page.once("close", onClose);
  signal.addEventListener("abort", onAbort, { once: true });
  return promise;
}

export async function withResponseWaits(
  page,
  criteria,
  operate,
  { timeout = 16000, parentSignal } = {},
) {
  parentSignal?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = () => controller.abort(parentSignal.reason);
  parentSignal?.addEventListener("abort", cancel, { once: true });
  const waits = criteria.map((criterion) =>
    waitForResponse(page, criterion, signal, timeout),
  );
  try {
    // Observe every wait before letting the independent action start. Fail
    // promptly if either side fails, then unregister just these waiters.
    const [responses] = await Promise.all([
      Promise.all(waits),
      Promise.resolve().then(() => operate(signal, waits)),
    ]);
    return responses;
  } finally {
    parentSignal?.removeEventListener("abort", cancel);
    controller.abort();
  }
}
