import assert from "node:assert/strict";

// Own the response by its scoped revision, not the Send active when the
// request started. Watch the route from enrollment, including before arm.
export function discoveryGates(initialRevision, count) {
  const gates = new Map();
  const requests = new WeakMap();
  let next = initialRevision + 1;
  let closed = false;

  function arm(revision) {
    assert.equal(revision, next++);
    const held = Promise.withResolvers();
    const gate = {
      held: held.promise,
      data: undefined,
      matches: 0,
      cancelled: 0,
      opened: false,
      pending: new Set(),
      release() {
        gate.opened = true;
        for (const finish of gate.pending) finish(!closed);
      },
    };
    gates.set(revision, { gate, held });
    return gate;
  }

  function enroll(request) {
    const entry = {};
    requests.set(request, entry);
    return entry;
  }

  function cancel(request) {
    const entry = requests.get(request);
    if (!entry || entry.failed) return;
    entry.failed = true;
    if (entry.gate) entry.gate.cancelled++;
    entry.finish?.(false);
  }

  async function admit(entry, response) {
    if (closed || entry.failed) return false;
    // This scoped reader is no-store and has no validator. A bare 304
    // supplies neither a scoped revision nor a usable confirmation body.
    assert.equal(
      response.status(),
      200,
      "Expected non-cacheable discovery JSON",
    );
    const data = await response.json();
    if (closed || entry.failed) return false;
    const revision = data.scene_revision;
    assert.ok(
      Number.isSafeInteger(revision) &&
        revision >= initialRevision &&
        revision <= initialRevision + count,
      `Unexpected scoped discovery revision ${revision}`,
    );
    if (revision === initialRevision) return true;
    const owner = gates.get(revision);
    assert.ok(
      owner,
      `Discovery revision ${revision} arrived before its Send was armed`,
    );
    const { gate, held } = owner;
    entry.gate = gate;
    gate.matches++;
    if (gate.data) assert.deepEqual(data, gate.data);
    else gate.data = data;
    if (gate.opened) return true;
    return new Promise((resolve) => {
      const finish = (deliver) => {
        gate.pending.delete(finish);
        entry.finish = undefined;
        resolve(deliver);
      };
      entry.finish = finish;
      gate.pending.add(finish);
      held.resolve(data);
    });
  }

  function close() {
    closed = true;
    for (const { gate, held } of gates.values()) {
      gate.release();
      held.resolve(null);
    }
  }

  return { arm, enroll, cancel, admit, close };
}

// Runs as a Playwright init script. No product state writes, request headers,
// extra GETs, captures or renderer invalidations. Keep the actual fetch/json
// promises; observe the body the app read, not Playwright route completion.
export function installAfterSettlement(config) {
  const { discovery, annotated, placement } =
    typeof config === "string" ? { discovery: config } : config;
  const nativeFetch = window.fetch;
  const nativeJson = Response.prototype.json;
  const generations = new WeakMap();
  const responses = new WeakMap();
  const attempts = [];
  let generation = 0;
  let currentProducer;
  let confirmedBody;
  let contentEpoch = 0;
  window.fetch = function (url, options) {
    const result = nativeFetch.apply(this, arguments);
    const signal = options?.signal;
    if (
      !signal ||
      signal.aborted ||
      (options.method ?? "GET") !== "GET" ||
      typeof url !== "string" ||
      !URL.canParse(url, location.href)
    )
      return result;
    const target = new URL(url, location.href);
    if (target.origin !== location.origin) return result;
    let producer = generations.get(signal);
    let attempt;
    if (target.pathname === discovery) {
      if (!producer) {
        producer = { generation: ++generation, signal, attempts: [] };
        generations.set(signal, producer);
        currentProducer = producer;
      }
      attempt = {
        id: attempts.length + 1,
        generation: producer.generation,
        signal,
        started: performance.now(),
      };
      attempts.push(attempt);
      producer.attempts.push(attempt);
    } else if (
      producer !== currentProducer ||
      !producer?.asset ||
      producer.attempts.length !== 1 ||
      target.pathname !== `/api/v1/library/${producer.asset.asset_id}`
    ) {
      return result;
    }
    void result.then(
      (response) => {
        if (attempt) attempt.status = response.status;
        if (response.status === 200)
          responses.set(response, { producer, attempt });
      },
      () => {},
    );
    return result;
  };
  Response.prototype.json = function () {
    const result = nativeJson.apply(this, arguments);
    const observed = responses.get(this);
    if (observed) {
      responses.delete(this);
      void result
        .then((data) => {
          const { producer, attempt } = observed;
          const current =
            producer === currentProducer && !producer.signal.aborted;
          if (!attempt) {
            if (!current || producer.attempts.length !== 1) return;
            const { asset_id, file_id } = producer.asset;
            if (data?.id !== asset_id || !Array.isArray(data.files)) return;
            // This fixture has one ready GLB. Match its stable Library file,
            // format and availability, not the renewable download URL.
            const file = data.files.find(({ id }) => id === file_id);
            producer.hasFile = !!(
              data.status === "ready" &&
              file?.format === "glb" &&
              file.download_url
            );
            // Incompatible scoped metadata has already invalidated the file
            // lifetime, even if a newer request aborts this one before confirm.
            if (!producer.hasFile) confirmedBody = undefined;
            producer.fileReadAt = performance.now();
            return;
          }
          attempt.revision = data?.scene_revision;
          attempt.at = performance.now();
          if (!current || !Number.isSafeInteger(attempt.revision)) return;
          attempt.identity = JSON.stringify(data);
          const [first, second] = producer.attempts;
          // The natural producer reuses one signal for discover -> assets ->
          // confirm. A second generation's initial read is not confirmation.
          if (attempt === first) {
            const op = data.proposals?.[0]?.operations?.[0];
            if (op?.op === "create_model") producer.asset = op.data?.asset;
            // Incompatible discovery/lease breaks the acknowledged content
            // lifetime; a later return to equal bytes cannot resurrect it.
            if (confirmedBody !== first.identity) confirmedBody = undefined;
          } else if (attempt === second) {
            if (first.identity !== second.identity || !producer.hasFile) {
              confirmedBody = undefined;
              return;
            }
            if (confirmedBody !== first.identity) {
              confirmedBody = first.identity;
              contentEpoch++;
            }
            producer.confirmation = {
              generation: second.generation,
              first: first.id,
              second: second.id,
              at: second.at,
              revision: second.revision,
              contentEpoch,
            };
          }
        })
        .catch(() => {});
    }
    return result;
  };

  const ids = new WeakMap();
  const renderers = new WeakMap();
  const acknowledgements = new WeakMap();
  let presentationId = 0;
  let rendererId = 0;
  const sceneRoots = new WeakMap();
  if ((annotated || placement) && !window.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
    // R3F is a separate reconciler. Observe its committed root via the same
    // callback available in production; do not schedule work or publish ports.
    let renderer = 0;
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      inject: () => ++renderer,
      onCommitFiberRoot(_id, root) {
        const canvas = root.containerInfo?.getState?.().gl?.domElement;
        if (canvas instanceof HTMLCanvasElement) sceneRoots.set(canvas, root);
      },
    };
  }
  function idOf(stamp) {
    if (!stamp) return null;
    if (!ids.has(stamp)) ids.set(stamp, ++presentationId);
    return ids.get(stamp);
  }
  // The DOM exposes the selected side, but not its ETag or acknowledged
  // presentation. Read the mounted providers via this canvas' React ancestry
  // (shape, not minified names); fail closed if the owners are absent. Do not
  // publish handles or touch store mutators, renderer callbacks or guards.
  function readOwners(canvas, withActions = false) {
    const key = Object.keys(canvas).find((key) =>
      key.startsWith("__reactFiber$"),
    );
    let state, viewport, actions;
    for (
      let fiber = canvas[key];
      fiber && !(state && viewport && (!withActions || actions));
      fiber = fiber.return
    ) {
      const value = fiber.memoizedProps?.value;
      if (!state && value?.getState && value.getInitialState) {
        const candidate = value.getState();
        if (candidate && "heldCommentAfter" in candidate) state = candidate;
      }
      if (!viewport && value?.frameCapture?.readFrame && value.orbitCamera)
        viewport = value;
      if (withActions && value?.captureCommentSurface) actions ??= value;
    }
    return { state, viewport, actions };
  }

  function read(canvas, live = false, includeView = false) {
    const { state, viewport } = readOwners(canvas);
    if (!state || !viewport) return null;
    const capture = viewport.frameCapture;
    const { connection, rendererGeneration } = capture;
    // Read the same renderer lifetime and error source as the editor, without
    // calling checkRenderer/getCamera (which can retire product state).
    if (
      !connection ||
      capture.error ||
      !Number.isSafeInteger(rendererGeneration) ||
      (live && connection.readError?.())
    )
      return null;
    if (renderers.get(capture)?.generation !== rendererGeneration)
      renderers.set(capture, {
        generation: rendererGeneration,
        id: ++rendererId,
      });
    const preview = state.pendingScenePreview;
    const stamp = preview?.presentation;
    const revision = Number(/^"(\d+)"$/.exec(preview?.etag)?.[1]);
    const pair = currentProducer?.confirmation;
    const confirmation =
      pair && pair.revision === revision && !currentProducer.signal.aborted
        ? pair
        : null;
    const comparison = canvas
      .closest("[data-project-scene]")
      ?.querySelector('[aria-label="Scene comparison"]');
    const ordinaryAfter = [
      ...(comparison?.querySelectorAll('button[aria-pressed="true"]:enabled') ??
        []),
    ].some(
      (button) =>
        button.textContent.trim() === "After" &&
        button.checkVisibility({ visibilityProperty: true }),
    );
    const presented = capture.readFrame();
    return {
      sequence: presented?.sequence ?? null,
      ...(includeView && { view: presented?.sceneView }),
      renderer: renderers.get(capture).id,
      presentation: idOf(stamp),
      revision,
      cameraRevision: preview?.pairedCommentCamera?.revision,
      ordinaryAfter:
        ordinaryAfter &&
        !preview?.before &&
        !state.sceneReview &&
        !state.sceneApplyHandoff,
      held: !!state.heldCommentAfter,
      rendered: preview?.rendered === true,
      included: [...(preview?.status ?? [])]
        .filter(([, status]) => status.state === "included")
        .map(([pin, status]) => [pin, status.revision]),
      surfaces: [...(stamp?.commentSurfaces ?? [])],
      confirmation,
      pose: live ? viewport.orbitCamera.current?.get() : undefined,
    };
  }

  function readAnnotationDraw(canvas) {
    const root = sceneRoots.get(canvas)?.current;
    let capture, services, models;
    // Match committed prop shapes, not compiler/minifier component names.
    for (let fiber = root; fiber;) {
      const props = fiber.memoizedProps;
      if (
        typeof props?.readOrdinaryCommentScope === "function" &&
        typeof props.readOnlyReview === "boolean"
      )
        capture = props;
      if (
        typeof props?.value?.reportPresentationBounds === "function" &&
        "reviewAfter" in props.value
      )
        services = props.value;
      if (
        typeof props?.canonicalGeometry === "function" &&
        typeof props.interactionDisabled === "boolean" &&
        "previewCommentSurfaces" in props
      )
        models = props;
      if (capture && services && models) break;
      if (fiber.child) fiber = fiber.child;
      else {
        while (fiber !== root && !fiber.sibling) fiber = fiber.return;
        fiber = fiber === root ? null : fiber.sibling;
      }
    }
    if (!capture || !services || !models) return null;
    return {
      presentation: idOf(capture.after),
      ...(placement && {
        canonicalProject: capture.trajectory?.project_id,
        canonicalRevision: capture.trajectory?.revision,
        // This fixture has no visibility tracks. This predicate checks live
        // canonical evidence and ready assets; it does not read or copy pixels.
        currentInputs: capture.canCopyAdmittedComparison?.(capture.after),
      }),
      aligned:
        services.reviewAfter === capture.after &&
        models.boundsSource === capture.after,
      readOnly: capture.readOnlyReview,
      captureOnly: capture.captureOnly,
      interactive: services.interactive,
      canEdit: services.canEdit,
      pickDisabled: models.interactionDisabled,
    };
  }

  const placementBoundaries = new WeakMap();
  function inspectPlacement(canvas, expected, successor) {
    const live = canvas?.isConnected && read(canvas, true);
    const { state } = canvas?.isConnected ? readOwners(canvas) : {};
    const draw = live && readAnnotationDraw(canvas);
    const pair = live?.confirmation;
    const sample = {
      revision: live?.revision,
      held: live?.held,
      sequence: live?.sequence,
      renderer: live?.renderer,
      presentation: live?.presentation,
      confirmation: pair,
      draw,
    };
    const no = (reason) => {
      if (canvas) placementBoundaries.delete(canvas);
      return { reason, sample };
    };
    // Closed threads have no After toggle. Observe the actual default side,
    // its canonical camera and the committed interactive renderer instead.
    if (
      !live ||
      !state ||
      !canvas.checkVisibility({ visibilityProperty: true }) ||
      live.held ||
      state.pendingScenePreview?.before ||
      state.sceneReview ||
      state.sceneApplyHandoff ||
      state.playback.playing ||
      state.camera.cameraMode !== "orbit" ||
      ![null, "comment"].includes(state.tool.activeTool) ||
      live.revision !== expected.revision ||
      !live.presentation ||
      !expected.peers.every((pin) =>
        live.included.some(
          ([id, rev]) => id === pin && rev === expected.proposalRevision,
        ),
      ) ||
      !live.surfaces.some(
        ([id, owner]) =>
          id === expected.object &&
          owner.proposalId === expected.proposal &&
          owner.revision === expected.proposalRevision,
      )
    )
      return no("no ordinary After for the expected scope");
    if (
      !Number.isSafeInteger(live.sequence) ||
      !draw ||
      draw.presentation !== live.presentation ||
      draw.canonicalProject !== expected.project ||
      draw.canonicalRevision !== expected.revision ||
      draw.currentInputs !== true ||
      !draw.aligned ||
      draw.readOnly !== false ||
      draw.captureOnly !== false ||
      !draw.interactive ||
      !draw.canEdit ||
      draw.pickDisabled !== false
    )
      return no("no matching ordinary native frame owner");
    if (successor) {
      // Starting a duplicate aborts the old producer signal, not necessarily
      // the published presentation. Do not wait on the blocked read itself.
      if (
        !confirmedBody ||
        confirmedBody !== successor.identity ||
        contentEpoch !== successor.confirmation.contentEpoch ||
        live.presentation !== successor.presentation ||
        live.renderer !== successor.renderer
      )
        return no(
          "the confirmed successor did not stay admitted during the duplicate",
        );
    } else if (!pair || !confirmedBody)
      return no("no live same-producer discovery and confirmation");

    const confirmation = successor?.confirmation ?? pair;
    const before = placementBoundaries.get(canvas);
    if (
      before?.presentation !== live.presentation ||
      before.renderer !== live.renderer ||
      before.confirmation !== confirmation.second ||
      before.successor !== successor?.sequence
    ) {
      placementBoundaries.set(canvas, {
        presentation: live.presentation,
        renderer: live.renderer,
        confirmation: confirmation.second,
        successor: successor?.sequence,
        sequence: live.sequence,
      });
      return { reason: "waiting for a fresh native frame", sample };
    }
    // The native readFrame sequence advances only on a completed frame, not
    // on a React commit or an animation callback. Both readings identify the
    // same committed ordinary After. This is not the stricter Send ack edge.
    if (live.sequence <= before.sequence)
      return { reason: "waiting for a fresh native frame", sample };
    return {
      ready: { ...sample, confirmation, identity: confirmedBody },
    };
  }

  function readAnnotationControls(canvas) {
    const { state, viewport, actions } = readOwners(canvas, true);
    const connection = viewport?.frameCapture.connection;
    if (
      !state ||
      !actions ||
      !connection?.readOrdinaryCommentScope ||
      !connection.readCommentScope ||
      connection.readError?.()
    )
      return null;
    const target = state.sceneInteraction.selectedTarget;
    const selection =
      state.desktopCommentDraft ?? (target?.kind === "comment" ? target : null);
    if (!selection) return null;
    const ordinary = connection.readOrdinaryCommentScope(selection);
    const comparison = connection.readCommentScope(selection);
    const screenshot = document.querySelector(
      'button[aria-label="Screenshot"]',
    );
    const applyButtons = [...document.querySelectorAll("button")].filter(
      (button) => button.textContent.trim() === "Apply changes",
    );
    return {
      selection: selection.kind === "comment" ? selection.id : selection.kind,
      previewHit: selection.kind === "surface" && !!selection.hit.preview,
      heldPresentation: idOf(state.heldCommentAfter),
      cameraOnly: state.heldCommentAfterCameraOnly,
      pending: idOf(state.pendingScenePreview?.presentation),
      placement: actions.captureCommentSurface()(),
      ordinaryPhoto:
        ordinary === false ? "comparison" : ordinary?.() ? "ready" : "refused",
      comparisonPhoto: !comparison
        ? "refused"
        : comparison.isCurrent()
          ? "ready"
          : "retired",
      screenshot: !screenshot
        ? "absent"
        : screenshot.disabled
          ? "disabled"
          : "enabled",
      apply: applyButtons.map((button) => ({
        enabled: button.matches(":enabled"),
        visible: button.checkVisibility({ visibilityProperty: true }),
      })),
    };
  }

  function completed(canvas, before, started) {
    const seen = read(canvas);
    if (!seen) return null;
    // rendered is the product's exact-presentation ack from the native
    // completion callback, not video continuity or a React commit by itself.
    if (
      before?.presentation &&
      before.presentation === seen.presentation &&
      before.renderer === seen.renderer &&
      !before.rendered &&
      seen.rendered &&
      !seen.held &&
      Number.isSafeInteger(before.sequence) &&
      seen.sequence > before.sequence &&
      seen.confirmation &&
      seen.confirmation.at < started
    ) {
      acknowledgements.set(canvas, {
        presentation: seen.presentation,
        renderer: seen.renderer,
        sequence: seen.sequence,
        confirmation: seen.confirmation,
      });
    }
    return { ...seen, acknowledgement: acknowledgements.get(canvas) };
  }

  function hasAckAndPaint(frame, expected) {
    const seen = frame?.observation;
    const ack = seen?.acknowledgement;
    return !!(
      ack &&
      ack.presentation === seen.presentation &&
      ack.renderer === seen.renderer &&
      ack.sequence > expected.afterNative &&
      ack.sequence <= seen.sequence &&
      frame.number > expected.afterSample &&
      frame.owner === expected.owner &&
      frame.exposedGreen >= 18 &&
      frame.exposedBlue >= 18 &&
      Number.isSafeInteger(frame.nativeBefore) &&
      Number.isSafeInteger(expected.afterNative) &&
      seen.sequence > frame.nativeBefore &&
      seen.sequence > expected.afterNative &&
      ordinary(seen, expected)
    );
  }

  function qualifies(frame, expected) {
    const seen = frame?.observation;
    return !!(
      hasAckAndPaint(frame, expected) &&
      seen.confirmation &&
      seen.confirmation.at < frame.started &&
      // The exact stamp's original native ack is not a request lease. An
      // unchanged refresh still needs its own post-confirmation repaint.
      seen.acknowledgement.confirmation.contentEpoch ===
        seen.confirmation.contentEpoch
    );
  }

  function ordinary(seen, expected) {
    return (
      seen.ordinaryAfter &&
      !seen.held &&
      seen.rendered &&
      seen.revision === expected.revision &&
      seen.cameraRevision === expected.revision &&
      seen.presentation &&
      seen.presentation !== expected.previousPresentation &&
      expected.peers.every((pin) =>
        seen.included.some(
          ([id, revision]) =>
            id === pin && revision === expected.proposalRevision,
        ),
      ) &&
      seen.surfaces.some(
        ([id, owner]) =>
          id === expected.object &&
          owner.proposalId === expected.proposal &&
          owner.revision === expected.proposalRevision,
      )
    );
  }

  function inspectCurrent(selector, expected, diagnostic = true) {
    const canvas = document.querySelector(selector);
    const visible = canvas?.checkVisibility({ visibilityProperty: true });
    const frame = visible && window.afterSendWitness.latest.get(canvas);
    const live = visible ? read(canvas, true) : null;
    const seen = frame?.observation;
    const sameFrame = !!(
      seen &&
      live?.pose &&
      live.sequence === seen.sequence &&
      live.renderer === seen.renderer &&
      live.presentation === seen.presentation &&
      ordinary(live, expected)
    );
    const painted = frame ? { ...frame, points: undefined } : null;
    // The sample proves paint and ack at draw time only. In this same turn,
    // compare it to the live frame/owner and exact latest confirming request.
    if (
      sameFrame &&
      qualifies(frame, expected) &&
      live.confirmation?.second === seen.confirmation.second
    )
      return { decision: { frame: painted, pose: live.pose } };
    if (!diagnostic) return null;

    // This describes a disallowed click, never an alternate success path.
    // Only an unchanged, acknowledged ordinary frame waiting on a new
    // producer/repaint is eligible for another *undispatched* gesture.
    const ack = seen?.acknowledgement;
    const producer = currentProducer;
    const renewing =
      sameFrame &&
      hasAckAndPaint(frame, expected) &&
      confirmedBody !== undefined &&
      ack.confirmation.contentEpoch === contentEpoch &&
      producer &&
      !producer.signal.aborted &&
      producer.generation > ack.confirmation.generation;
    const pending = renewing && !producer.confirmation;
    const awaitingPaint =
      renewing &&
      live.confirmation?.contentEpoch === contentEpoch &&
      (!seen.confirmation ||
        seen.confirmation.second !== live.confirmation.second ||
        !(seen.confirmation.at < frame.started));
    return {
      decision: null,
      at: performance.now(),
      reason: pending
        ? "discovery-pending"
        : awaitingPaint
          ? "awaiting-renewal-paint"
          : !visible
            ? "no-visible-canvas"
            : !sameFrame
              ? "live-frame-mismatch"
              : "unqualified-frame",
      retryable: !!(pending || awaitingPaint),
      latest: painted,
      live,
      discovery: producer && {
        generation: producer.generation,
        aborted: producer.signal.aborted,
        confirmation: producer.confirmation,
        fileReadAt: producer.fileReadAt,
        hasFile: producer.hasFile,
        attempts: producer.attempts.map(
          ({ id, status, revision, started, at }) => ({
            id,
            status,
            revision,
            started,
            at,
          }),
        ),
      },
    };
  }

  function current(selector, expected) {
    return inspectCurrent(selector, expected, false)?.decision || false;
  }

  window.afterSettlement = {
    read,
    completed,
    qualifies,
    current,
    inspectCurrent,
    ...(annotated && { readAnnotationDraw, readAnnotationControls }),
    ...(placement && { inspectPlacement }),
    discoveryLog: () =>
      attempts.map(({ signal, id, generation, status, revision, at }) => ({
        id,
        generation,
        status,
        revision,
        at,
        aborted: signal.aborted,
      })),
  };
}

// Browser-fixture observation only. The DOM target and store are not native
// pick authority: without ingress at previewHandler a missing draft leaves
// ray miss, native filtering, provenance/lease refusal and tap unresolved.
export function installPreviewPlacementTrace() {
  const traces = [];
  let stop = () => {};

  function projectStore(canvas) {
    const key = Object.keys(canvas).find((key) =>
      key.startsWith("__reactFiber$"),
    );
    for (let fiber = key && canvas[key]; fiber; fiber = fiber.return) {
      const value = fiber.memoizedProps?.value;
      if (
        value?.getInitialState &&
        typeof value.subscribe === "function" &&
        "heldCommentAfter" in (value.getState?.() ?? {})
      )
        return value;
    }
  }

  function arm(index, canvas, point, placementId) {
    stop("next-placement");
    if (!canvas || traces.length >= 4) return;
    const trace = {
      index,
      boundary: "dom-and-store-only",
      storeObserved: false,
      pointer: [],
      transitions: [],
      transitionsTruncated: false,
    };
    traces.push(trace);
    const owner = new AbortController();
    const close = (reason) => owner.abort(reason);
    stop = close;
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(20000)]);
    let pointerId, store, unsubscribe;
    signal.addEventListener(
      "abort",
      () => {
        trace.ended = owner.signal.aborted ? owner.signal.reason : "expired";
        unsubscribe?.();
      },
      { once: true },
    );

    function summarize(state) {
      if (!state) return null;
      const { heldCommentAfter, pendingScenePreview, desktopCommentDraft } =
        state;
      return {
        held: !!heldCommentAfter,
        previewRevision: pendingScenePreview?.etag ?? null,
        previewRendered: pendingScenePreview?.rendered === true,
        draft: desktopCommentDraft?.kind ?? null,
        proposalDraft:
          desktopCommentDraft?.hit?.preview?.placementId === placementId,
      };
    }

    function observe(event) {
      if (!event.isTrusted) return;
      const { type, clientX: x, clientY: y } = event;
      if (type === "pointerdown") {
        if (trace.pointer.length) return close("next-pointerdown");
        if (
          !event.isPrimary ||
          event.button !== 0 ||
          !event.ctrlKey ||
          x !== point.x ||
          y !== point.y
        )
          return;
        pointerId = event.pointerId;
      } else if (trace.pointer.length !== 1 || event.pointerId !== pointerId)
        return;
      const sample = {
        type,
        at: performance.now(),
        canvasTarget: event.target === canvas,
        canvasConnected: canvas.isConnected,
        ctrl: event.ctrlKey,
        x,
        y,
        state: null,
      };
      trace.pointer.push(sample);
      try {
        if (type === "pointerdown") {
          store = projectStore(canvas);
          unsubscribe = store?.subscribe((state, previous) => {
            if (
              state.desktopCommentDraft === previous.desktopCommentDraft &&
              state.heldCommentAfter === previous.heldCommentAfter &&
              state.pendingScenePreview?.etag ===
                previous.pendingScenePreview?.etag &&
              state.pendingScenePreview?.rendered ===
                previous.pendingScenePreview?.rendered
            )
              return;
            if (trace.transitions.length === 12) {
              trace.transitionsTruncated = true;
              return;
            }
            trace.transitions.push({
              at: performance.now(),
              ...summarize(state),
            });
          });
          trace.storeObserved = !!store;
        }
        sample.state = summarize(store?.getState());
      } catch {
        trace.storeUnavailable = true;
        close("store-unavailable");
      }
    }

    for (const type of ["pointerdown", "pointerup", "pointercancel"])
      window.addEventListener(type, observe, {
        capture: true,
        passive: true,
        signal,
      });
  }

  window.previewPlacementTrace = {
    arm,
    collect() {
      stop("collection");
      return traces;
    },
  };
}

// Installed before the app. A window-capture click runs before React's root
// and the native submit default. Only stopped, cancelable primary clicks on
// the armed native submit button can be rescheduled by the driver.
export function installAfterSendActivation(selector) {
  window.addEventListener(
    "submit",
    (event) => {
      if (!event.submitter?.matches('button[aria-label="Send comment"]'))
        return;
      const witness = window.afterSendWitness;
      witness.formSubmits = (witness.formSubmits ?? 0) + 1;
    },
    true,
  );
  window.addEventListener(
    "click",
    (event) => {
      const button = event.target.closest?.("button");
      const label = button?.getAttribute("aria-label");
      if (label !== "Send comment" && label !== "Screenshot") return;
      const witness = window.afterSendWitness;
      const armed = witness.armedSend;
      if (
        label !== "Send comment" ||
        !armed ||
        !event.isTrusted ||
        !event.cancelable ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.detail < 1 ||
        button.type !== "submit" ||
        !button.form
      ) {
        witness.clicks.push([label, event.isTrusted]);
        return;
      }
      witness.armedSend = null;
      const sample = armed.expected
        ? window.afterSettlement.inspectCurrent(selector, armed.expected)
        : null;
      const activation = {
        index: armed.index,
        eventAt: event.timeStamp,
        checkedAt: performance.now(),
        trusted: event.isTrusted,
        submitBefore: witness.formSubmits ?? 0,
        sample,
        status: "accepted",
      };
      if (sample && !sample.decision) {
        event.preventDefault();
        event.stopImmediatePropagation();
        activation.status = event.defaultPrevented ? "stopped" : "uncertain";
      } else witness.clicks.push([label, true]);
      witness.activation = activation;
      (witness.activations ??= []).push(activation);
    },
    { capture: true, passive: false },
  );
}
