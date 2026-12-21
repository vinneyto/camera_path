# Local scene-review viewport fixture (#382)

Run from `frontend/` with the locked dependencies and a Playwright Chromium installed:

```bash
CP_TEST_SCENE_REVIEW=1 node scripts/scene-review-browser.mjs
CP_TEST_SCENE_REVIEW=1 CP_REVIEW_RENDERER=webgpu node scripts/scene-review-browser.mjs
```

`CP_EDITOR_CHROMIUM_PATH` optionally points to an existing Chromium executable.
The runner binds a temporary port on `127.0.0.1`. It mounts the actual host
viewport and the existing model, light, panorama, camera and desktop comment
components. It serves a held PNG over loopback, seeds disposable query data for
the existing project resources, and blocks and counts project writes. It does
not start Next, contact a backend, or add a production entry point.

The injected list is a fixture, not a proposal schema or replay implementation.
The runner checks the initiating-stack fence and same-turn exit, canvas/mesh
identity, a rendered After frame and changed pixels, camera/projection/target,
canonical cache and bounds, light/panorama fallback and restoration, draft
retention, Escape/cancel and WebGL loss while the PNG read is held. Late After
stamps, a paused mutation and independently settling dispatched writes are
covered separately by the action tests. A rendered After frame is **not** an
asset-readiness receipt or permission to apply anything.

The generated proposal identity, authorized dependency resolver, full GPU asset
readiness, application and reconciliation, and an end-to-end pass against the
real backend on both layouts belong to the contract integration.

## Adapter handoff for backend `1803f9a0cca2b5dc84a55236f87bcfbedde32d43`

- Start the intent before reads, then provide the already-derived scene with
  the exact canonical scene array and quoted project ETag. Cancel on a changed
  proposal revision even if the scene ETag is unchanged. Proposal GET/PUT has
  no project ETag; its integer `revision` must never advance the project cache.
- At Apply, carry the reviewed project ETag in `If-Match` via the reviewed
  revision transport and the reviewed proposal integer in `{ revision }`.
  Neither the latest observed project revision nor a new proposal read can
  replace either half of the reviewed pair.
- Keep readback outside the viewport intent. Applying hides the pin in the
  normal list, which can close the viewport intent before readback completes.
  The exact thread and its durable receipt remain readable, and a receipt's
  original ETag need not be the latest canonical ETag. On ambiguity refresh
  reads, not Apply.
