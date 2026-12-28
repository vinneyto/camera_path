import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const cfg = JSON.parse(process.env.CP_COMMENT_DEEP_LINKS_CONFIG);
const base = `/projects/${cfg.project}`;
const api = `/api/v1${base}`;
const comment = (id) => `${base}/comment/${id}`;
const url = (path) => cfg.origin + path;
const assetPath = new URL(cfg.assetPath, cfg.origin).pathname;
const shots = [];
const receipts = [];
const stepTimeout = 25_000;
const cleanupTimeout = 10_000;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM || undefined,
  args: [
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--disable-dev-shm-usage",
  ],
});
async function bounded(label, work, timeout = stepTimeout) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label()}: timed out after ${timeout} ms`)),
          timeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function screenshot(page, file) {
  const png = await page.screenshot({
    path: join(cfg.output, file),
    animations: "disabled",
  });
  shots.push({
    file,
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
    sha256: createHash("sha256").update(png).digest("hex"),
    route: new URL(page.url()).pathname,
  });
}

async function inContext(options, mark, run) {
  const { mobile = false } = options;
  mark("create isolated Chromium context");
  const context = await bounded(
    () => "create Chromium context",
    browser.newContext({
      viewport: mobile
        ? { width: 393, height: 852 }
        : { width: 1180, height: 800 },
      isMobile: mobile,
      hasTouch: mobile,
    }),
  ).catch((cause) => {
    throw new ContextCleanupError("Could not establish Chromium context", {
      cause,
    });
  });
  let qa;
  let phase = "configure context";
  const pending = (async () => {
    qa = await openBrowser(context, options, (next, detail) => {
      phase = next;
      mark(next, detail);
    });
    await run(qa);
  })();
  try {
    await bounded(() => phase, pending, 90_000);
  } catch (error) {
    mark("lane assertion or wait failed", {
      at: phase,
      message: error.message,
    });
    throw error;
  } finally {
    const drainFlight = qa?.drainFlight?.();
    try {
      await bounded(
        () => "unroute/drain B Flight handler",
        drainFlight,
        cleanupTimeout,
      );
    } finally {
      try {
        await bounded(
          () => "close browser context",
          context.close(),
          cleanupTimeout,
        );
        // A watchdog is not cancellation. Closing the target must settle the
        // old lane before another context can start.
        await bounded(
          () => "drain lane after context close",
          Promise.allSettled([pending, drainFlight]),
          cleanupTimeout,
        );
      } catch (error) {
        throw new ContextCleanupError("Could not retire Chromium context", {
          cause: error,
        });
      }
    }
  }
}

class ContextCleanupError extends Error {}

async function openBrowser(context, { mobile = false, editor = false }, mark) {
  if (editor) {
    await context.addCookies([
      {
        name: "camera-path-session",
        value: process.env.CP_COMMENT_DEEP_LINKS_TOKEN,
        url: cfg.origin,
        httpOnly: true,
      },
    ]);
  }
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  page.setDefaultTimeout(stepTimeout);
  const requests = [],
    responses = [],
    errors = [];
  page.on("request", (r) =>
    requests.push({
      path: new URL(r.url()).pathname,
      method: r.method(),
      type: r.resourceType(),
      rsc: r.headers().rsc === "1",
      prefetch: Boolean(
        r.headers()["next-router-prefetch"] ||
        r.headers()["next-router-segment-prefetch"],
      ),
    }),
  );
  page.on("response", (r) =>
    responses.push({ path: new URL(r.url()).pathname, status: r.status() }),
  );
  page.on("pageerror", (error) => errors.push(error.message));
  const named = (role, name) => page.getByRole(role, { name, exact: true });
  const marker = (pin) => named("button", `Open comment: ${pin.text}`);
  const press = (control) => (mobile ? control.tap() : control.click());
  const panel = mobile
    ? page.getByRole("dialog", { name: "Comment pin", exact: true })
    : page.locator("[data-comment-panel-side]");
  const history = panel.getByLabel("Comment history");
  const close = () =>
    press(
      panel.getByRole("button", {
        name: mobile ? "Close" : "Close comment",
        exact: true,
      }),
    );
  const historyLength = () => page.evaluate(() => window.history.length);
  async function thread(pin, path = comment(pin.id)) {
    await page.waitForURL(url(path));
    await history.getByText(pin.text).waitFor();
    await page.waitForFunction(
      (text) =>
        document
          .querySelector('[aria-label="Comment history"]')
          .innerText.includes(text),
      pin.text,
    );
    // The active desktop marker and the visible thread must agree. On touch the
    // existing sheet locks the background marker controls instead.
    if (!mobile)
      assert.equal(await marker(pin).getAttribute("aria-expanded"), "true");
    for (const other of [cfg.a, cfg.b, cfg.foreign].filter(
      ({ id }) => id !== pin.id,
    ))
      assert.equal(await history.getByText(other.text).count(), 0);
  }
  async function closed(path = base) {
    await page.waitForURL(url(path));
    await panel.waitFor({ state: "hidden" });
    assert.equal(
      await page
        .locator('button[data-scene-marker][aria-expanded="true"]')
        .count(),
      0,
    );
  }
  async function ready(projectId = cfg.project) {
    await page.waitForFunction(
      ({ projectId, editor }) =>
        window.editor?.projectId === projectId &&
        window.editor.getStatus().state === "ready" &&
        window.editor.getStatus().canEdit === editor,
      { projectId, editor },
    );
    const frame = await page.evaluate(() => window.editor.ready());
    assert.equal(frame.renderer, "webgl");
  }
  return {
    page,
    context,
    cdp,
    mark,
    requests,
    responses,
    errors,
    named,
    marker,
    press,
    panel,
    close,
    historyLength,
    thread,
    closed,
    ready,
  };
}

async function loadedSubject(qa) {
  const [asset, landing] = await Promise.all([
    qa.page.waitForResponse(
      (r) => new URL(r.url()).pathname === assetPath && r.status() === 200,
    ),
    qa.page.goto(url(base)),
  ]);
  assert.equal(landing.status(), 200);
  assert.equal((await asset.body()).subarray(0, 4).toString(), "glTF");
  await qa.ready();
  await qa.marker(cfg.a).waitFor();
  await qa.marker(cfg.b).waitFor();
  const subject = await qa.page.evaluate(async (modelId) => {
    const narrow = matchMedia(
      "(width < 1024px) and (any-pointer: coarse)",
    ).matches;
    window.editor.setCamera({
      position: narrow ? [0, 1.8, 6.2] : [0, 1.65, 4.7],
      target: [0, 0.6, 0],
      fov: 40,
      zoom: 1,
      near: 0.1,
      far: 100,
    });
    await window.editor.waitForFrame();
    const canvas = document.querySelector("canvas");
    const { left, top, width, height } = canvas.getBoundingClientRect();
    // Find a pick on the actual GLB, not a grid hit or pin's HTML overlay.
    for (const offset of [-0.08, -0.02, 0.07]) {
      for (const widthOffset of [0, 0.03, -0.03]) {
        const x = width * (0.5 + widthOffset),
          y = height * (0.5 + offset);
        if (
          window.editor.pick({ x, y })?.id === modelId &&
          document.elementFromPoint(left + x, top + y) === canvas
        )
          return { x: left + x, y: top + y };
      }
    }
    return null;
  }, cfg.modelId);
  assert.ok(subject, "The normal WebGL scene has a visible/pickable saved GLB");
  await qa.page.evaluate(() => {
    const documentAtStart = document;
    const workspace = document
      .querySelector("[data-project-sidebar]")
      .closest("main");
    const canvas = workspace.querySelector("canvas");
    const gl = canvas.getContext("webgl2");
    const editor = window.editor;
    const pose = editor.getCamera();
    let removed = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.removedNodes)
          if (node.contains(workspace) || node.contains(canvas)) removed++;
    }).observe(document, { subtree: true, childList: true });
    window.commentLinkProbe = () => ({
      document: document === documentAtStart,
      workspace:
        document.querySelector("[data-project-sidebar]").closest("main") ===
        workspace,
      canvas: document.querySelector("canvas") === canvas,
      gl:
        Boolean(gl) &&
        canvas.getContext("webgl2") === gl &&
        !gl.isContextLost(),
      editor: window.editor === editor,
      cameraPose:
        JSON.stringify(window.editor.getCamera()) === JSON.stringify(pose),
      removed,
    });
  });
  return subject;
}

async function retainedWorkspace(qa, before, first) {
  const after = await qa.page.evaluate(async () => ({
    frame: await window.editor.waitForFrame(),
    owner: window.commentLinkProbe(),
  }));
  assert.ok(after.frame.sequence > first.sequence);
  assert.deepEqual(after.owner, {
    document: true,
    workspace: true,
    canvas: true,
    gl: true,
    editor: true,
    cameraPose: true,
    removed: 0,
  });
  const unexpected = qa.requests.slice(before).filter(
    (r) =>
      r.type === "document" ||
      r.path === assetPath ||
      (r.path.startsWith(api) &&
        !r.path.startsWith(`${api}/comment-pins`) &&
        !r.path.endsWith("comment-scene-diffs") &&
        // Anchor progress has its own existing background polling clock.
        r.path !== `${api}/generation-jobs`),
  );
  assert.deepEqual(
    unexpected,
    [],
    "No document, whole-project resources, or saved GLB requests during history navigation",
  );
  assert.equal(qa.requests.filter((r) => r.path === assetPath).length, 1);
  assert.equal(qa.requests.filter((r) => r.method !== "GET").length, 0);
  return after.owner;
}

async function observePinFlightBody(page) {
  const header = "x-camera-path-test-flight";
  const id = randomUUID();
  const consumed = Promise.withResolvers();
  await page.exposeBinding("reportPinFlightBody", ({ frame }, report) => {
    if (frame === page.mainFrame() && report.id === id)
      consumed.resolve(report);
  });
  await page.evaluate(
    ({ header, id }) => {
      const body = Object.getOwnPropertyDescriptor(Response.prototype, "body");
      Object.defineProperty(Response.prototype, "body", {
        ...body,
        get() {
          const stream = body.get.call(this);
          if (!stream || this.headers.get(header) !== id) return stream;
          Object.defineProperty(Response.prototype, "body", body);
          // Observe what Next reads from this exact replay, without reading,
          // teeing, replacing the response or changing the native read promise.
          const getReader = stream.getReader;
          stream.getReader = function (...args) {
            delete stream.getReader;
            const reader = getReader.apply(this, args);
            const read = reader.read;
            const chunks = [];
            let bytes = 0;
            reader.read = function (...args) {
              const result = read.apply(this, args);
              void result
                .then(async ({ done, value }) => {
                  if (!done) {
                    chunks.push(value.slice());
                    bytes += value.byteLength;
                    return;
                  }
                  delete reader.read;
                  const payload = new Uint8Array(bytes);
                  let offset = 0;
                  for (const chunk of chunks) {
                    payload.set(chunk, offset);
                    offset += chunk.byteLength;
                  }
                  const hash = await crypto.subtle.digest("SHA-256", payload);
                  await window.reportPinFlightBody({
                    id,
                    bytes,
                    sha256: Array.from(new Uint8Array(hash), (byte) =>
                      byte.toString(16).padStart(2, "0"),
                    ).join(""),
                  });
                })
                .catch((error) =>
                  window.reportPinFlightBody({ id, error: String(error) }),
                );
              return result;
            };
            return reader;
          };
          return stream;
        },
      });
    },
    { header, id },
  );
  return { header, id, consumed: consumed.promise };
}

async function heldPinFlight(qa, pin) {
  const { page, mark } = qa;
  const target = new RegExp(`^${RegExp.escape(url(comment(pin.id)))}\\?`);
  const held = Promise.withResolvers();
  const release = Promise.withResolvers();
  const handling = Promise.withResolvers();
  let candidates = 0;
  let draining;
  qa.drainFlight = () =>
    (draining ??= (async () => {
      // Release the gate *before* waiting for the registered handler. On a
      // failure before fulfillment, the handler aborts the paused request.
      release.resolve(null);
      await page.unrouteAll({ behavior: "wait" });
      if (candidates) {
        const error = await handling.promise;
        if (error) throw error;
      }
    })());
  mark("arm B Flight interception");
  await bounded(
    () => "install B Flight interception",
    page.route(target, async (route, request) => {
      const headers = request.headers();
      if (
        draining ||
        request.method() !== "GET" ||
        headers.rsc !== "1" ||
        !new URL(request.url()).searchParams.has("_rsc") ||
        headers["next-router-prefetch"] ||
        headers["next-router-segment-prefetch"]
      ) {
        await route.fallback();
        return;
      }
      if (++candidates !== 1) {
        await route.fallback();
        return;
      }
      held.resolve(route);
      const fulfillment = await release.promise;
      try {
        if (fulfillment) await route.fulfill(fulfillment);
        else await route.abort();
        handling.resolve(null);
      } catch (error) {
        mark("B Flight handler failed", { message: error.message });
        try {
          if (fulfillment) await route.abort();
        } catch (abortError) {
          error = new AggregateError(
            [error, abortError],
            "Fulfill and abort B Flight both failed",
          );
        }
        handling.resolve(error);
      }
    }),
  );
  return async () => {
    mark("wait for intercepted B navigation request");
    const route = await bounded(
      () => "intercept B navigation Flight",
      held.promise,
    ).catch((error) => {
      mark("B navigation was not intercepted", {
        recentFlight: qa.requests.filter((r) => r.rsc).slice(-8),
      });
      throw error;
    });
    const request = route.request();
    mark("fetch upstream B Flight");
    const response = await route.fetch({ timeout: stepTimeout });
    assert.equal(response.status(), 200);
    assert.match(
      response.headers()["content-type"] ?? "",
      /^text\/x-component(?:;|$)/,
    );
    const payload = await response.body();
    assert.ok(payload.length > 0);
    const expectedHash = createHash("sha256").update(payload).digest("hex");
    const witness = await observePinFlightBody(page);
    mark("upstream B Flight 200; browser response still held");
    return async () => {
      const completed = Promise.withResolvers();
      let status, replayId, delivery;
      const onResponse = (flight) => {
        if (flight.request() !== request) return;
        status = flight.status();
        replayId = flight.headers()[witness.header];
        mark("exact B Flight response headers", { status });
      };
      const onFinished = (finished) => {
        if (finished === request) completed.resolve(null);
      };
      const onFailed = (failed) => {
        if (failed === request)
          completed.resolve(failed.failure()?.errorText ?? "requestfailed");
      };
      // Playwright's Response.finished() need not settle on requestfailed.
      // Listen before release and correlate all events to the intercepted Request.
      page.on("response", onResponse);
      page.on("requestfinished", onFinished);
      page.on("requestfailed", onFailed);
      try {
        if (request.failure()) onFailed(request);
        mark("release held B Flight");
        release.resolve({
          response,
          headers: { ...response.headers(), [witness.header]: witness.id },
        });
        await Promise.all([
          bounded(() => "fulfill B Flight route", handling.promise).then(
            (error) => {
              if (error) throw error;
              mark("B Flight route fulfillment returned");
            },
          ),
          bounded(
            () => "complete exact B browser Flight and consume its body to EOF",
            completed.promise.then(async (failure) => {
              if (failure) mark("exact B Flight requestfailed", { failure });
              assert.equal(status, 200);
              assert.equal(replayId, witness.id);
              // Chromium can report net::ERR_ABORTED when its fetch stream has
              // already reached clean EOF (Chromium issue 568852319). Never let
              // headers or another request stand in for the exact body at EOF.
              assert.ok(
                failure === null || failure === "net::ERR_ABORTED",
                `The intercepted B Flight failed: ${failure}`,
              );
              const body = await witness.consumed;
              assert.equal(body.error, undefined);
              assert.equal(body.bytes, payload.length);
              assert.equal(body.sha256, expectedHash);
              delivery = {
                status,
                browserTerminal: failure ? "requestfailed" : "requestfinished",
                failure,
                bytes: body.bytes,
                sha256: body.sha256,
              };
              mark("exact B browser Flight completed", delivery);
            }),
          ),
        ]);
      } finally {
        page.off("response", onResponse);
        page.off("requestfinished", onFinished);
        page.off("requestfailed", onFailed);
      }
      await bounded(
        () => "unroute/drain B Flight handler",
        qa.drainFlight(),
        cleanupTimeout,
      );
      assert.equal(
        candidates,
        1,
        "Only the intercepted B Flight may drive this transition",
      );
      return delivery;
    };
  };
}

async function sameUrlTraversalLane(options, mark) {
  return inContext(options, mark, async (qa) => {
    const { page, marker, thread, close, closed } = qa;
    const entries = async () => {
      const { currentIndex, entries } = await qa.cdp.send(
        "Page.getNavigationHistory",
      );
      return {
        currentIndex,
        entries: entries.map(({ id, url }) => ({ id, url })),
      };
    };
    const liveSelection = () =>
      page.evaluate(() => ({
        url: location.href,
        length: history.length,
        marker: document
          .querySelector('button[data-scene-marker][aria-expanded="true"]')
          ?.getAttribute("aria-label"),
        transcript: document.querySelector('[aria-label="Comment history"]')
          ?.innerText,
      }));
    const navigationWitness = () =>
      page.evaluate(() => {
        const current = window.navigation.currentEntry;
        return {
          current: { index: current.index, key: current.key },
          sequence: window.navigation.entries().map(({ index, key, url }) => ({
            index,
            key,
            url,
          })),
        };
      });
    qa.mark("load and pick the saved model");
    await loadedSubject(qa);
    const before = qa.requests.length;
    const start = await entries();
    const first = await page.evaluate(() => window.editor.ready());
    await marker(cfg.a).click();
    await thread(cfg.a);
    const firstA = await entries();
    await close();
    await closed();
    await marker(cfg.a).click();
    await thread(cfg.a);
    const secondA = await entries();
    assert.equal(firstA.currentIndex, start.currentIndex + 1);
    assert.equal(secondA.currentIndex, firstA.currentIndex + 2);
    const projectUrls = secondA.entries
      .slice(start.currentIndex)
      .map((entry) => entry.url);
    assert.deepEqual(
      projectUrls,
      [base, comment(cfg.a.id), base, comment(cfg.a.id)].map(url),
    );
    const firstAEntryId = firstA.entries[firstA.currentIndex].id;
    const secondAEntryId = secondA.entries[secondA.currentIndex].id;
    assert.equal(secondA.entries[firstA.currentIndex].id, firstAEntryId);
    assert.notEqual(firstAEntryId, secondAEntryId);
    const readFlight = await heldPinFlight(qa, cfg.b);
    await marker(cfg.b).click();
    const release = await readFlight();
    await thread(cfg.b, comment(cfg.a.id));
    assert.deepEqual(await entries(), secondA);
    qa.mark("B selected under newer A entry; traverse to older A");
    const beforePop = await liveSelection();
    const heldNavigation = await navigationWitness();
    // CDP may include entries (such as about:blank) before the project landing.
    // Pair the full project sequence before looking up either A by position.
    assert.deepEqual(
      heldNavigation.sequence.map((entry) => entry.url),
      projectUrls,
    );
    const target =
      heldNavigation.sequence[firstA.currentIndex - start.currentIndex];
    const outgoing =
      heldNavigation.sequence[secondA.currentIndex - start.currentIndex];
    assert.ok(target.key && outgoing.key);
    assert.notEqual(target.key, outgoing.key);
    assert.deepEqual(heldNavigation.current, {
      index: outgoing.index,
      key: outgoing.key,
    });

    await page.evaluate(() => {
      const pops = (window.commentLinkRacePops = []);
      window.addEventListener(
        "popstate",
        (event) => {
          const { index, key } = window.navigation.currentEntry;
          pops.push({
            url: window.location.href,
            length: window.history.length,
            index,
            key,
            nextAppRouterState: Boolean(event.state?.__NA),
            trusted: event.isTrusted,
          });
        },
        { capture: true },
      );
      window.history.go(-2);
    });
    await page.waitForFunction(
      ({ index, key }) =>
        window.navigation.currentEntry.index === index &&
        window.navigation.currentEntry.key === key &&
        window.commentLinkRacePops.some((pop) => pop.key === key),
      target,
    );
    const expectedHistory = { ...secondA, currentIndex: firstA.currentIndex };
    const readPops = () => page.evaluate(() => window.commentLinkRacePops);
    const nativePops = await readPops();
    assert.deepEqual(nativePops, [
      {
        url: target.url,
        length: beforePop.length,
        index: target.index,
        key: target.key,
        nextAppRouterState: true,
        trusted: true,
      },
    ]);
    assert.deepEqual(await entries(), expectedHistory);
    const navigationWhileHeld = await navigationWitness();
    assert.deepEqual(navigationWhileHeld, {
      current: { index: target.index, key: target.key },
      sequence: heldNavigation.sequence,
    });
    const afterTraversal = await liveSelection();
    const flightDelivery = await release();
    const flightStatus = flightDelivery.status;
    await page.evaluate(() => window.editor.waitForFrame());
    const owner = await retainedWorkspace(qa, before, first);
    await thread(cfg.a);
    const afterPop = await liveSelection();
    const restored = await entries();
    const navigationAfterRelease = await navigationWitness();
    console.log(
      JSON.stringify({
        buildId: cfg.buildId,
        race: "same URL, different entry during held B Flight",
        flightStatus,
        from: { index: secondA.currentIndex, ...beforePop },
        to: { index: restored.currentIndex, ...afterPop },
      }),
    );
    assert.deepEqual(restored, expectedHistory);
    assert.deepEqual(navigationAfterRelease, navigationWhileHeld);
    assert.deepEqual(await readPops(), nativePops);
    assert.equal(afterPop.url, url(comment(cfg.a.id)));
    assert.equal(afterPop.length, beforePop.length);
    qa.mark("older A and workspace retained after B delivery; capture");
    await screenshot(page, "desktop-same-url-restored-a.png");
    receipts.push({
      sameUrlTraversal: {
        afterHold: beforePop,
        afterTraversal,
        afterRelease: afterPop,
        firstAEntryId,
        secondAEntryId,
        cdpEntries: restored.entries,
        nativePop: nativePops[0],
        navigationWhileHeld,
        navigationAfterRelease,
        fromIndex: secondA.currentIndex,
        toIndex: restored.currentIndex,
        entryCount: restored.entries.length,
        flightStatus,
        flightDelivery,
        owner,
        savedAssetRequests: 1,
        projectAssetRefetches: 0,
      },
    });
    assert.deepEqual(qa.errors, []);
  });
}

async function historyLane(options, mark) {
  return inContext(options, mark, async (qa) => {
    const { mobile = false } = options;
    const { page, marker, press, thread, close, closed, historyLength, named } =
      qa;
    qa.mark("load and pick the saved model");
    const subject = await loadedSubject(qa);
    const len = await historyLength();
    const startIndex = (await qa.cdp.send("Page.getNavigationHistory"))
      .currentIndex;
    const before = qa.requests.length;
    const first = await page.evaluate(() => window.editor.ready());
    qa.mark("capture project and open A");
    await screenshot(
      page,
      mobile ? "touch-project.png" : "desktop-project.png",
    );

    await press(marker(cfg.a));
    await thread(cfg.a);
    assert.equal(await historyLength(), len + 1);
    if (mobile) {
      assert.equal(await marker(cfg.b).isEnabled(), false);
      await screenshot(page, "touch-comment-a.png");
      await close();
      await closed();
      assert.equal(await historyLength(), len + 2);
    } else {
      await press(marker(cfg.a));
      await thread(cfg.a);
      assert.equal(await historyLength(), len + 1);
      await screenshot(page, "desktop-comment-a.png");
    }
    const readFlight = mobile ? null : await heldPinFlight(qa, cfg.b);
    qa.mark("press B marker");
    await press(marker(cfg.b));
    let flightDelivery;
    if (readFlight) {
      const release = await readFlight();
      qa.mark("verify B thread under A address, with no B history entry yet");
      await thread(cfg.b, comment(cfg.a.id));
      assert.equal(await historyLength(), len + 1);
      flightDelivery = await release();
    }
    qa.mark("verify committed B route, thread and history entry");
    await thread(cfg.b);
    assert.equal(await historyLength(), len + (mobile ? 3 : 2));
    assert.equal(
      (await qa.cdp.send("Page.getNavigationHistory")).currentIndex,
      startIndex + (mobile ? 3 : 2),
    );
    if (!mobile) {
      qa.mark("capture committed B");
      await screenshot(page, "desktop-comment-b.png");
    }
    qa.mark("close B and verify native Back/Forward");
    await close();
    await closed();
    const finalLength = len + (mobile ? 4 : 3);
    assert.equal(await historyLength(), finalLength);

    const back = mobile ? [cfg.b, null, cfg.a, null] : [cfg.b, cfg.a, null];
    const forward = mobile ? [cfg.a, null, cfg.b, null] : [cfg.a, cfg.b, null];
    let index = startIndex + finalLength - len;
    for (const [direction, steps] of [
      ["back", back],
      ["forward", forward],
    ]) {
      for (const pin of steps) {
        await (direction === "back" ? page.goBack() : page.goForward());
        try {
          if (pin) await thread(pin);
          else await closed();
        } catch (error) {
          console.error(
            JSON.stringify({
              direction,
              wanted: pin?.text,
              current: page.url(),
              historyLength: await historyLength(),
              panelText: await qa.panel.allTextContents(),
              recentFlight: qa.requests.filter((r) => r.rsc).slice(-8),
            }),
          );
          throw error;
        }
        assert.equal(await historyLength(), finalLength);
        index += direction === "back" ? -1 : 1;
        assert.equal(
          (await qa.cdp.send("Page.getNavigationHistory")).currentIndex,
          index,
        );
      }
    }

    qa.mark("verify unsaved draft and retained workspace");
    if (mobile) {
      await qa.cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [subject],
      });
      await page
        .getByRole("dialog")
        .getByRole("textbox", { name: "Comment text", exact: true })
        .waitFor();
      assert.equal(await historyLength(), finalLength);
      assert.equal(page.url(), url(base));
      await qa.cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Close", exact: true })
        .tap();
    } else {
      await page.mouse.move(subject.x, subject.y);
      await page.keyboard.down("Control");
      await page.mouse.click(subject.x, subject.y);
      await page.keyboard.up("Control");
      await named("heading", "New comment").waitFor();
      assert.equal(await historyLength(), finalLength);
      assert.equal(page.url(), url(base));
      await named("button", "Close comment").click();
    }
    await closed();
    const owner = await retainedWorkspace(qa, before, first);
    assert.equal(await historyLength(), finalLength);
    const newRequests = qa.requests.slice(before);
    assert.ok(
      qa.responses.some(
        (r) =>
          r.path === `${api}/comment-pins/${cfg.a.id}/thread` &&
          r.status === 200,
      ),
    );
    assert.ok(
      newRequests.some((r) => r.rsc && r.path === comment(cfg.a.id)),
      "Next App Router Flight request (not a fixture history shim)",
    );
    assert.deepEqual(qa.errors, []);
    receipts.push({
      layout: mobile ? "Chromium touch emulation" : "Chromium desktop",
      authenticated: true,
      exactBack: back.map((pin) => pin?.id ?? null),
      exactForward: forward.map((pin) => pin?.id ?? null),
      historyIncrease: finalLength - len,
      savedAssetRequests: 1,
      projectAssetRefetches: 0,
      owner,
      normalHeldFlightStatus: flightDelivery?.status,
      normalHeldFlightDelivery: flightDelivery,
      unsavedPlacementLeftUrlUnchanged: true,
    });
    console.log(JSON.stringify(receipts.at(-1)));
    if (!mobile) {
      qa.mark("editor direct open, reload and close");
      assert.equal((await page.goto(url(comment(cfg.a.id)))).status(), 200);
      await qa.ready();
      await thread(cfg.a);
      assert.equal((await page.reload()).status(), 200);
      await qa.ready();
      await thread(cfg.a);
      await named("textbox", "Comment message").waitFor();
      await close();
      await closed();
      receipts.push({ editorDirectReloadAndClose: true });
      qa.mark("standalone agent viewer");
      const agent = `${base}/agent-viewer`;
      assert.equal((await page.goto(url(agent))).status(), 200);
      await page.waitForFunction(() => !!window.scene);
      assert.equal(
        (await page.evaluate(() => window.scene.ready())).renderer,
        "webgl",
      );
      assert.equal(await page.locator("[data-project-sidebar]").count(), 0);
      assert.deepEqual(qa.errors, []);
      receipts.push({ ancillary: "authorized standalone agent-viewer" });
    }
  });
}

async function guestDirectLane(options, mark) {
  return inContext(options, mark, async (qa) => {
    const {
      context,
      page,
      thread,
      ready,
      closed,
      historyLength,
      close,
      named,
    } = qa;
    qa.mark("anonymous direct B, public/private authorization and reload");
    const direct = comment(cfg.b.id);
    assert.equal((await page.goto(url(direct))).status(), 200);
    await ready();
    await thread(cfg.b);
    assert.equal(await named("textbox", "Comment message").count(), 0);
    assert.deepEqual(await context.cookies(), []);
    assert.ok(
      qa.responses.some(
        (r) =>
          r.path === `${api}/comment-pins/${cfg.b.id}/public-thread` &&
          r.status === 200,
      ),
    );
    assert.ok(
      !qa.requests.some(
        (r) => r.path === `${api}/comment-pins/${cfg.b.id}/thread`,
      ),
    );
    assert.equal(
      (
        await context.request.get(url(`${api}/comment-pins/${cfg.b.id}/thread`))
      ).status(),
      401,
    );
    assert.equal((await page.reload()).status(), 200);
    await thread(cfg.b);
    await screenshot(page, "guest-direct-after-reload.png");
    const len = await historyLength();
    await close();
    await closed();
    assert.equal(await historyLength(), len + 1);
    await page.goBack();
    await thread(cfg.b);

    qa.mark("deleted, missing and foreign pin isolation");
    for (const id of [cfg.deleted, cfg.missingPin, cfg.foreign.id]) {
      const wrong = comment(id);
      assert.equal((await page.goto(url(wrong))).status(), 200);
      await ready();
      await named("heading", cfg.name).waitFor();
      await qa.marker(cfg.a).waitFor();
      await closed(wrong);
      assert.equal(
        (
          await context.request.get(
            url(`${api}/comment-pins/${id}/public-thread`),
          )
        ).status(),
        404,
      );
      assert.ok(
        !qa.requests.some((r) =>
          r.path.startsWith(`${api}/comment-pins/${id}/`),
        ),
      );
    }
    qa.mark(
      "navigate to independent project without leaking the previous selection",
    );
    await page.goto(url(direct));
    await thread(cfg.b);
    await page.evaluate(() => {
      window.deepLinkDocument = document;
    });
    await named("link", "Projects").click();
    const otherBase = `/projects/${cfg.otherProject}`;
    await page.locator(`a[href="${otherBase}"]`).click();
    await closed(otherBase);
    await ready(cfg.otherProject);
    assert.equal(await qa.marker(cfg.a).count(), 0);
    assert.equal(
      await page.evaluate(() => window.deepLinkDocument === document),
      true,
    );
    await qa.marker(cfg.foreign).click();
    await thread(cfg.foreign, `${otherBase}/comment/${cfg.foreign.id}`);

    qa.mark("missing project and scoped thread 404");
    const absent = `/projects/${cfg.missingProject}/comment/${cfg.a.id}`;
    const missingApi = `/api/v1/projects/${cfg.missingProject}`;
    const [, absentPage] = await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === missingApi && r.status() === 404,
      ),
      page.goto(url(absent)),
    ]);
    assert.equal(absentPage.status(), 200);
    await page
      .getByText(/404|not found/i)
      .first()
      .waitFor();
    assert.equal(await page.locator("canvas").count(), 0);
    assert.equal(await qa.panel.count(), 0);
    assert.ok(
      !qa.requests.some((r) =>
        r.path.startsWith(`${missingApi}/comment-pins/`),
      ),
    );
    assert.equal(
      (
        await context.request.get(
          url(`${missingApi}/comment-pins/${cfg.a.id}/public-thread`),
        )
      ).status(),
      404,
    );

    qa.mark("settings and viewer sibling routes");
    const settings = `${base}/settings`;
    assert.equal((await page.goto(url(settings))).status(), 200);
    await named("heading", "Project settings").waitFor();
    assert.equal(
      await page.locator("canvas, [data-project-sidebar]").count(),
      0,
    );
    assert.equal((await page.goto(url(`${base}/viewer`))).status(), 200);
    await closed();
    await ready();
    assert.deepEqual(qa.errors, []);
    receipts.push({
      guest: true,
      publicThread: 200,
      privateThread: 401,
      foreignPin: 404,
      missingPin: 404,
      deletedPin: 404,
      missingProject: 404,
      directReloadAndClose: true,
      isolation: true,
      ancillary: ["viewer redirect", "settings"],
    });
    console.log(JSON.stringify(receipts.at(-1)));
  });
}

try {
  await mkdir(cfg.output, { recursive: true });
  const failures = [];
  const lanes = [
    [
      "same URL traversal",
      { editor: Boolean(process.env.CP_COMMENT_DEEP_LINKS_TOKEN) },
      sameUrlTraversalLane,
    ],
    ["desktop", { editor: true }, historyLane],
    ["touch", { editor: true, mobile: true }, historyLane],
    ["public direct", {}, guestDirectLane],
  ];
  for (const [label, options, run] of process.argv.includes("--same-url-only")
    ? lanes.slice(0, 1)
    : lanes) {
    const started = performance.now();
    const firstReceipt = receipts.length;
    let phase;
    const mark = (next, detail = {}) => {
      phase = next;
      console.log(
        JSON.stringify({
          lane: label,
          phase,
          elapsedMs: Math.round(performance.now() - started),
          ...detail,
        }),
      );
    };
    try {
      mark("start");
      await run(options, mark);
      mark("passed", { receipts: receipts.slice(firstReceipt) });
    } catch (error) {
      mark("failed", { at: phase });
      console.error(label, error);
      failures.push(error);
      if (error instanceof ContextCleanupError) break;
    }
  }
  if (failures.length)
    throw new AggregateError(failures, "Comment deep link acceptance failed");
  await writeFile(
    join(cfg.output, "browser.json"),
    JSON.stringify(
      {
        buildId: cfg.buildId,
        chromium: browser.version(),
        receipts,
        screenshots: shots,
      },
      null,
      2,
    ) + "\n",
  );
} finally {
  await bounded(() => "close Chromium", browser.close(), cleanupTimeout);
}
