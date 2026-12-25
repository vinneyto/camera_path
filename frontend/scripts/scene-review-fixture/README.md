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

## Real HTTP and Chromium integration

Run from the repository root with the locked frontend, backend, and CLI
dependencies and a Playwright Chromium installed:

```bash
CP_TEST_REVIEW_HTTP=1 integration/.venv/bin/pytest -x -s -q integration/tests/test_comment_scene_review_browser.py
CP_TEST_REVIEW_HTTP=1 CP_REVIEW_RENDERER=webgpu integration/.venv/bin/pytest -x -s -q integration/tests/test_comment_scene_review_browser.py
```

Set `CP_EDITOR_CHROMIUM_PATH` to an installed Chromium executable if the
Playwright-pinned binary is not installed. These cases mount the actual shared
host viewport, both saved-comment surfaces, their marker slots, and application
CSS. Each fixture starts a disposable FastAPI server and migrated SQLite DB
with local Library files, real editor authentication and saved annotation bytes.
The fixture proxy only forwards to that loopback server and can hold a real GET,
drop a request before forwarding, or discard a committed Apply response. This is
not a Next proxy or physical mobile device test.

The frontend lockfile pins Playwright 1.58.2 (default Chromium revision 1208).
Use `npm ci` and `uv sync --locked` for the test dependencies. On a host lacking
the default browser, set `CP_EDITOR_CHROMIUM_PATH` to an explicitly installed
Chromium executable and record its version with the result.

Desktop tests an intervening real scene write and a `409` on the exact stale
pair. It holds the browser refresh to inspect the rejection and red dot, then
checks both disappear when the new pair becomes eligible without another POST.
It then drops the next Apply before forwarding, verifies the unchanged
pair stays fenced, and advances the canonical revision through independent HTTP.
A GET-only refresh clears the fence, allowing another thread to be reviewed and
the originating proposal to be explicitly reviewed and applied at the new
revision. Touch emulation drops a committed Apply response, then the backend
returns 401 on receipt readback. The fixture restores a separately signed-in
session for the same editor without remounting. Only an explicit GET-only
refresh reconciles the receipt; no second Apply is sent.

Both verify two compatible drafts render by default, a square PNG causes the
whole third draft (including its valid prefix) to be skipped, and replacing that
draft at the same scene revision removes its conflict indicator. They verify
per-pin Before/After on one canvas, held Library metadata and GLB bytes, no
automatic writes, and header deletion of a pending proposal after Apply. Reload
and independent scene, pin-list, exact proposal and attachment reads check the
result. The desktop guest does not fetch or render private draft data.

The focused `desktop-handoff-panorama-recovery` and
`desktop-handoff-panorama-exhaustion` cases replace the saved panorama on its
existing placement. The preview has a separate lease for the replacement PNG
bytes, and the fixture fails the committed panorama GET with 503. The cases
verify that the scene reread returns the same committed revision and URL, the
retry uses that exact URL, and exhaustion waits for **Retry assets** before a
third GET. The WebGL frame trace checks the preview texture stays painted until
the committed texture takes over alongside the committed GLB, without a gap or
another Apply. `desktop-handoff-crossed-panorama-lease` instead refreshes the
healthy saved panorama URL in the same-revision scene reread after a committed
GLB 503. Any request to that renewed URL is held even after the GLB retry is
released. Takeover must retain the exact drawn WebGL texture with no extra PNG
GET, draw the staged GLB owner and only then re-enable unrelated Apply. The
browser counts one POST and the HTTP harness independently rereads saved state.
`desktop-handoff-panorama-prefailed` fails the unchanged saved PNG before an
unrelated Apply. The same mounted owner must report its existing failure to the
successor, retry after a GET-only scene refresh, and draw the recovered texture
with the staged GLB before unrelated Apply re-enables. No panorama edit or
lease change is made; independent HTTP reads verify the exact saved placement,
applied receipt and untouched proposal.

`desktop-handoff-panorama-null-lease` instead makes only the browser's scene
responses omit the saved panorama URL until **Retry assets**. The first
automatic read still has a null lease at the committed ETag. Reads with a
changed saved object or a different ETag do not start an image GET. A correct
read at the committed ETag starts one actual image GET; holding its response
proves that unrelated Apply still waits for the rendered successor. The WebGL
frame trace confirms the recovered texture was drawn. Independent HTTP
readback verifies the one Apply and original panorama placement.

Both layouts mount a measured, nonzero timeline backed by a saved trajectory.
The single comparison group stays centered above it, and on touch above the
portaled sheet (including when the viewport shrinks). The test checks button
hit targets and exercises touch taps and desktop keyboard focus.

The focused `desktop-before`, `desktop-after`, `mobile-before` and
`mobile-after` cases each start with two independent drafts in a fresh scene.
They assert both themes' computed pressed colors, no Apply before Library
metadata resolves, no writes on view or toggle, and direct click, keyboard or
touch activation without a modal. They pin the selected side and frame while
Apply is held and check no After acknowledgement before dispatch. A held real
proposal GET exercises a retired intent across a side round-trip. A real 409
requires fresh review; repeated activation during the new preflight and held
response still commits only the selected draft once. Independent reads verify
the exact saved inventory and both draft outcomes; an anonymous POST with the
valid pair is denied without changing either draft or the scene.

For native visual receipts from an exact-head checkout, set
`CP_REVIEW_CAPTURE_DIR` to an existing private directory and select the focused
cases only. This blocks browser writes and captures the enabled control from
each selected side. `CP_REVIEW_CAPTURE_THEME` selects `dark` (default) or
`light`. Separately opting into `CP_REVIEW_CAPTURE_PENDING=1` intentionally
commits one disposable proposal per case while holding the real success
response. That capture is labeled `pending-write` and verifies readback and
reload. Never aim the fixture at shared data.

## Immutable conversation proposals

For immutable conversation proposals in the same mounted host, run:

```bash
CP_TEST_PROPOSAL_BROWSER=1 integration/.venv/bin/python -m pytest -sxq -c integration/pyproject.toml integration/tests/test_comment_proposal_browser.py
```

The opt-in test app drives real tool lifecycle and storage services in a
disposable backend, without starting a model provider. The viewport and thread
consume the ordinary APIs and scoped WebSocket. Both desktop and emulated touch
test exact-version previews, reconnect, session reset, GET-only recovery after a
lost Apply response, a real scene-conflict 409, and independent scene/receipt
readback. `CP_TEST_PROPOSAL_PREVIEW_ONLY=1` blocks browser writes; combine it
with `CP_TEST_PROPOSAL_CAPTURE` set to an existing private directory for PNGs.
The two additional desktop cases check a real pin deletion and subsequent edit
before the browser receives (or loses) the successful response. They verify
the exact endpoint is now 404; outstanding readback does not stop unrelated
manual and historical Apply. Both cases check the actual canvas contains the
selected and independent placements on both sides, with the same-thread draft
and an incompatible neighbor omitted from comparison. Select `-k acknowledged`
in preview-only mode for the two composed comparison PNGs. Set
`CP_TEST_PROPOSAL_RECEIPTS` to an existing private directory for the recovery
traces (review tokens are checked but not stored).
See the separate pinned-runtime HTTP integration tests for real model ingress.

## Comment placement over a pending preview

```bash
CP_TEST_PLACEMENT_PREVIEW=1 integration/.venv/bin/python -m pytest -q -s -c integration/pyproject.toml integration/tests/test_comment_placement_preview_browser.py
```

The mounted host uses the real desktop modifier/click and emulated touch hold
with synthetic meshes backed by the disposable API. It checks preview
continuity, blocked hits (including an occluded saved model), the unchanged
saved placement ID, and independent HTTP and SQLite readback. Set
`CP_PLACEMENT_CAPTURE` to a private output directory to capture PNGs instead
of submitting; that run rejects all browser writes.

## Reviewed revision boundary

- Pair discovery with the exact canonical scene array and quoted project ETag
  before providing an overlay. Invalidate the presentation on a changed proposal
  revision even when the scene ETag is unchanged. Proposal GET/PUT has no project
  ETag; its integer `revision` must never advance the project cache. The older
  injected viewport fixture separately exercises explicit review-intent fencing.
- At Apply, carry the reviewed project ETag in `If-Match` via the reviewed
  revision transport and the reviewed proposal integer in `{ revision }`.
  Neither the latest observed project revision nor a new proposal read can
  replace either half of the reviewed pair.
- For legacy manual proposals, keep readback outside the viewport intent. Applying hides the pin in the
  normal list, which can close the viewport intent before readback completes.
  The exact thread and its durable receipt remain readable, and a receipt's
  original ETag need not be the latest canonical ETag. On ambiguity refresh
  reads, not Apply. Read the proposal after observing the canonical scene: an
  earlier draft read cannot rule out a commit between the two observations.
- For an immutable version, the scoped successful response is already an exact
  receipt. Publish only a coherent current canonical read at or beyond its
  revision; don't require the version to survive deletion. If the response was
  lost, a 404 says nothing about the outcome, so keep the replay fence on that
  exact pin/version and leave other targets eligible. Recheck the editor and
  attached viewport before publishing a readback.
