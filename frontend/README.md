# Camera Path frontend

Next.js, TypeScript and React Three Fiber editor, split into npm workspace packages.
The host lives in `apps/host`, with Next/Vercel routes retained in `src/app`.

## Frontend architecture

See [Пакеты frontend и типизированные слоты](docs/feature-packages.md) for package dependencies,
providers, the full feature/slot map and review entrypoints.

- `store` contains project-scoped Zustand state; `actions` contains its synchronous updates and
  server mutations. `api` owns transport, auth/preferences and React Query resource hooks.
- Each `features/*` package owns its UI and behavior, imports shared hooks, and exports an optional typed `slots` object
  containing ready React components without required props. Features do not import the host or one another.
- Host loads the slot objects in one catalog and mounts `<Slot name="project.scene" />` and
  other typed containers. A plain React context selects components; there is no feature manifest
  or registration/activation protocol.
- Server resources remain in React Query. Local transient inputs remain inside their feature.
- `trajectory-math` contains pure geometry and motion functions; `scene-runtime` contains renderer
  adapters and neutral viewport services; `ui-kit` contains shared UI and theme.

## Inspect an exploded group

In desktop Orbit view, double-click a group to focus it, then move the pointer near
its center and drag the four-arrow handle. Drag back to the center to reassemble
the group, or release to keep inspecting at the current spread. Re-grab the
displaced handle to continue, or hover near the center and choose **Reset exploded
view**. Escape during a drag restores its starting spread without leaving the group.
Entering a nested group, leaving the group, or reloading starts assembled again.

The center is the midpoint of the union of the ready, visible members' assembled
world-space geometry bounds, not a physical center of mass. Each direct part
uses the midpoint of its own bounds; a direct subgroup uses the union of its
descendants' bounds. Baked geometry and the equivalent placement pivot give
the same spread. The center and those references stay fixed from the start of
the drag until reset or exit. A part with no usable bounds stays assembled
until its first bounds arrive. A late child of an already represented subgroup
inherits that subgroup's fixed translation without shifting its siblings.

Spread uses the unsigned metre distance from the center to the handle's ray
hit on the fixed drag-start camera-facing plane. The dimensionless multiplier
is `1 + distance / 1 metre`. Only world-space positions move: a nested group
and all its descendants translate together, and no part changes shape or scale.
Authored lights and their shadow-camera fitting stay in assembled space.

Selection follows the displayed parts, and objects outside the focus keep their
ordinary focus treatment. You can place and open comments on a group's saved parts
while it is assembled or exploded. The pin is saved at the assembled point and
follows its specific placement while spread; changed or preview-only surfaces
cannot receive a saved-placement comment. An unshifted After hit can still target
its proposal. A displaced preview part only blocks hits behind it, because a
proposal pin does not retain the preview part's identity. Other authoring tools
still see assembled geometry. Inspection does not save transforms or use undo history.

## Pending scene changes from comments

Editors and signed-out viewers of public projects see **After** by default:
compatible pending proposals are composed in proposal-ID order (pin-ID order on
older APIs). A proposal linked to several saved threads is composed only once.
This changes rendering,
not the saved scene. Each proposal is included or skipped as a whole; a skipped
proposal shows **Conflict** in its thread. Editors also see a red dot on its pin.
Signed-out viewers get the saved conversation, annotated screenshots, raster
previews and file downloads, but not the composer or **Apply changes**. Against
an older API, the signed-out view falls back to the public first note and saved scene.

Open any linked saved pin to compare the same proposal without leaving its thread.
**Before** omits the proposal's
contribution from the compatible set. If another accepted operation depends on
it (for example, deleting a parent after the selected change moves its child),
Before skips that operation but keeps unrelated edits from the same proposal.
This never changes After or revives a rejected proposal. Closing the thread
restores **After**.
Placing a comment keeps the pending preview visible. An unchanged saved surface
accepts an ordinary pin; a supported After surface accepts a peer comment on the
proposal that owns the actual hit, not the open thread. A preview surface blocks
placement on saved geometry hidden behind it. Starting a preview comment from
another proposal's Before side keeps that comparison for the placement draft.
If the rendered hit is retired, Send preserves the text but requires a fresh
placement. Other geometry tools keep their saved-scene behavior. Comment screenshots pause
preview placement; the open draft can use its original hit only once the same
preview draws again.

**Apply changes** in any linked thread saves the exact reviewed proposal. The
other linked threads see the same saved result and retain their conversations
and files. Editors can activate it directly from either comparison
side, without a confirmation dialog or a switch to After. It requires fresh
matching scene/proposal revisions and a compatible proposal, not an After
frame. If a comparison was already on screen, it stays visible during Apply
until the saved scene and its render assets can replace it. The held display
is not another review or a way to edit the scene. If the result cannot be
verified, **Retry refresh** only reads the result. If a saved asset fails to
load after Apply, the editor refreshes its download once; **Retry assets**
repeats only that read and load without applying the proposal again. The header
trash button deletes that thread, not shared changes linked to other active
threads or any saved scene changes.

## Mobile Camera View comments

A stationary long press on a model or the visible grid can open a comment
draft in Camera View. During Play, an admitted contact pauses at the time and
camera pose of the rendered frame it hit. A timeline seek invalidates an
unfinished hold and any older frame: touch again after the new frame appears.
Placement does not save a comment until you send it.

## Comment annotations

The **Screenshot** camera button in an ordinary comment composer freezes the
frame already on screen, even if a model, scene update, or camera route is
still loading. It does not refresh data, change the view, or wait for another
draw. An explicitly selected Before/After comparison still uses its exact side;
if that side changes before a frame is available, take a new screenshot rather
than falling back to the saved scene. Send with a text comment either as-is or
with freehand marks.
Undo and Redo affect whole strokes in the current capture only. The drawing
layer blocks scene input and uses the frozen canvas, not a screenshot of the
page. Desktop keeps the comment editor and project chat available. Mobile
fits the frozen frame above the composer and temporarily collapses the pin's
history. Touch and pen marks share that fitted rectangle even when the keyboard
resizes the visual viewport. Closing drawing does not send a comment or clear
its text.

`scene-runtime/src/viewport` owns the frame snapshot and the separate stroke
painter. WebGL reads the retained display buffer on activation; WebGPU retains
composited pixels only while the editor's viewport can open an ordinary comment
composer, so the first tap can use the current frame. Both associate the
display with the view and projection matrices recorded after the draw. The drawing
surface can resize without changing the saved frame's CSS dimensions or normalized
stroke coordinates. For replay, use the [version 1 contract](../backend/README.md#private-desktop-annotation-version-1),
including its column-major matrices, depth convention and top-left CSS-to-raster
mapping. Do not apply DPR a second time when painting replay strokes.

The browser downsamples uniformly if required and limits the exact annotated JSON
request to 4,000,000 UTF-8 bytes for the same-origin hosting proxy. A failed capture
or encode does not send text alone; the sender must retry or explicitly cancel
the attachment. The public pin still contains only its ordinary first-note text.
The private PNG and thumbnail use the editor session, not the image optimizer.

Desktop and mobile comment composers can also attach up to four PNG, JPEG,
WebP or PDF originals to the first message or a reply. The chooser does not
upload anything: file bytes, text and the optional screenshot are sent together.
The **4,000,000-byte** limit applies to the complete UTF-8 JSON request, including
base64, so the browser can send less than 3 MB of raw originals and less again
with a screenshot. This is the existing conservative budget for the Vercel-hosted
`www` editor ([4.5 MB request limit by default](https://vercel.com/docs/functions/limitations#request-body-size));
the Scene Caddy configuration routes comment POSTs directly to the Next editor,
not through the Library URL-issuing sidecar. A rejected upload keeps the draft;
an uncertain result offers an exact replay, never a text-only retry.

After an exact retry proves a recovered comment or reply was not saved, its
explicit reviewed send uses the same-origin Next proxy's `POST` to the normal
thread URL with `/reviewed-send` appended. `X-Camera-Path-Comment-Session` is
required there and carries the `session_id` returned by `GET /api/v1/auth/session`
for the editor who confirmed the send. This UUID identifies a session; it is
not a credential. The proxy uses the HttpOnly cookie to check the active
session with the backend before forwarding the comment and its original
`If-Match` header. The binding is not forwarded. A rejected binding returns
`409` (`reviewed_comment_session_unverified`) without sending the comment or
clearing the browser session. An explicit retry of an unconfirmed reviewed
send keeps its original binding, payload and message ID. Ordinary thread
routes and direct API/agent-key authentication are unchanged. An older backend
without `session_id` cannot accept reviewed sends; deploy the additive session
response before enabling the updated frontend.

Deploy the [comment-file API](../backend/docs/comment-file-attachments.md) before
exposing this composer to editors. Older APIs reject the new field; previous
messages without originals remain readable. Original images use the authenticated,
re-encoded thumbnail for inline previews, with a separate authorized download.
PDFs are download-only.

Editing a recovered comment never sends the ordinary composer draft. If recovery
saves the first comment on the currently open placement, a newer unsent draft
stays open as a reply on that exact saved pin, with its own attachments intact.
It is private until you choose **Send comment**; closing the composer still
discards it like any other unsent reply.

For browser automation on the normal project viewport, see the typed
[`window.editor` contract](docs/editor-window.md). The separate agent viewer
remains read-only.

The comment WebSocket is off by default. Enable it only after the
[Scene Caddy upgrade route and API allowlist](../backend/docs/comment-events.md#opt-in-ingress-camera-path-vps-caddy)
are configured. For Scene, the API's `CAMERA_PATH_COMMENT_EVENT_BROWSER_ORIGINS`
must include `https://scene.camerapath.dev`; separately set the frontend runtime
variable `CAMERA_PATH_COMMENT_EVENTS_ORIGIN=https://scene.camerapath.dev` (also
passed through by image Compose). The frontend setting is one exact origin,
with no trailing slash. Vercel and ordinary Next dev do not tunnel that upgrade;
leave it unset there. Comment REST and project SSE keep their existing routes.

## LiDAR data path

Both viewport renderers capture six floating-point depth faces at the trajectory sensor pose.
Depth merging and angular sampling stay on the GPU; the shared `SceneDepthLidar` only schedules
scans and passes a pose matrix. The resulting R32F range texture uses zero for misses, with
integer texel (0,0) representing the highest-elevation, first-azimuth bin.

Instanced analytic spheres fetch their centers from this texture in the shader. Each sphere
uses four vertices, ray/sphere intersection, surface lighting and fragment depth; there are
no per-hit JavaScript calculations or instance-matrix uploads. Scans run at most 20 Hz, and
GPU completion fences prevent more than one scan from being queued at a time.

`capture()` and `readRanges()` are explicit diagnostic/export readbacks. Live visualization
uses `render()` and never invokes them. Spark still performs its own Gaussian-sort readback;
the WebGPU Gaussian library can read a small status counter. These internal operations do not
transfer LiDAR depth or hit positions to the CPU.

## Run

The project viewport defaults to Spark/WebGL. To use Three.js WebGPU and `3dgs-tile-webgpu`,
turn on **Use WebGPU renderer** in **Profile & settings**.
Upload a glTF 2.0 binary model with embedded buffers and textures in **Library**, then
choose **Model: Add GLB** in the project's command palette. Click the viewport to place
an instance. Use **Scene objects** to select a placement from the hierarchy and edit
its name, parent, visibility, and scale. The viewport's move and rotate tools edit the
selected placement. Each placement references the Library file independently.

Selecting a primitive or an opaque/alpha-masked GLB in the viewport or **Scene objects**
draws its outer silhouette in both renderers. Hover alone does not draw the outline.
Overlapping meshes in one GLB are treated as one shape rather than outlined individually.
Blended/transmissive surfaces and Gaussian splats do not contribute to this mesh outline.
Splats keep their existing selection tint and are composited over mesh outlines in both viewports.

Editors can also add ambient, point and directional lights from **Scene objects**. Select a light
and **Save** to apply its color, intensity and (for point lights) position or (for directional lights)
direction of travel. **Cast Shadows** changes mesh shadows independently of illumination and is
available for point and directional lights only. Visible custom lights replace the built-in lighting;
hiding or removing the last one restores the defaults. Lights don't affect picking or framing, and
mesh shadows do not extend to Gaussian splats.

To set a background, upload an opaque RGB, 2:1 equirectangular PNG (up to
4096 × 2048) to the Library. In **Scene objects**, choose that PNG and click
**Add skybox**. A project can have one skybox. Select its row to replace the
image, hide or show it, or remove it without deleting the Library asset. The
skybox is only a background: it doesn't light the scene or affect picking or
framing. If the image fails to load, the viewport keeps its default background.

Library assets and project cloud instances are loaded from the backend. In the WebGPU viewport,
splat downloads run in parallel. Each splat appears independently after its Rust/WASM
mipmap cut is ready to render. Pending visible instances show a horizontal loading ring at their
saved translation: a faint full ring and a brighter progress arc. The ring diameter is 0.6 m
(the same proportions as the anchor platform, at a larger size). Download byte progress occupies
0–90%; the remaining segment stays pending during parsing, mipmap construction and render
preparation, then the ring is replaced by the model. If the server does not provide a usable total
size, the download arc rotates instead of displaying a made-up percentage.
Initial framing includes pending model positions and expands as real bounds arrive, until the
user starts orbiting/panning/zooming. Failed models do not block others; their errors remain in the
viewport. Removing a pending model or leaving the project aborts its download.
**Profile & settings** contains sign-in, renderer, grid and Gaussian DPR controls. Changing the
renderer saves the preference and reloads the current page. For editors, the save must succeed first.
The current renderer remains mounted during saving and after errors. Grid and DPR
changes continue to apply without reloading.

Visitors can browse projects, library details/downloads, scenes and playback. Chat history and the agent composer are available only to signed-in editors.
Sign in with the editor account to create/delete projects, upload/delete library assets, edit
clouds/anchors/timelines, send messages and run the agent. The backend
enforces these permissions for direct API requests too. Create the account with the backend's
`editor-create` command before signing in.

Wrap editing forms, menus and controls in `EditorOnly` at their composition boundary. Guests see
the shared content and read-only anchor markers; the anchor keyboard shortcut mounts only for editors.

`api/identity` checks the server session on startup, window focus and once a minute. A 401 drops
editor mode immediately. Settings remain available to guests. Renderer/grid/DPR choices
are always stored under `camera-path-editor-settings` in localStorage (the existing key is retained).
Local values take priority over the backend fallback, survive login/logout and session expiry, and
remain usable when backend profile reads fail. Guests only edit local preferences; editors also
publish changed fields to the backend. Failed saves show an error without reverting local choices.
The desktop sidebar and the mobile navigation menu both contain **Profile & settings** and
the theme toggle. The settings modal can be closed with its close button or Escape.

Local development uses Node.js 24.

Start the backend first, then:

```bash
cd frontend
cp .env.example .env.local
npm ci
npm run dev
```

Open <http://localhost:3000>. Browser requests use same-origin `/api/v1` route handlers.
Set server-only `CAMERA_PATH_BACKEND_URL` to the FastAPI address for local development. On Vercel,
set it to the HTTPS `ApiUrl` output from the [CDK stack](../infra/README.md).
The proxy keeps JWTs in HttpOnly cookies, validates Origin on writes, forwards revision headers,
streams binary local uploads/downloads and SSE for chat and jobs, and rewrites local content URLs to itself.
Signed S3 URLs stay direct browser transfers. Production cookies require HTTPS.
The backend must have `OPENAI_API_KEY` configured for chat; project and anchor APIs work without it.
Generated/edited chat images use `CAMERA_PATH_OPENAI_IMAGE_MODEL` on the backend. The chat renders
persisted command pipelines (including single actions), step states and generated image versions.
SSE delivers each completed step and restores current state on reconnect. Pipelines start
automatically unless the user asks to wait; pending definitions can be confirmed in chat or with
the card button. Each card can copy its definition or full execution JSON for debugging.

Orval generates the API client and TanStack Query hooks from `backend/openapi.json` under
`packages/api/src/client/generated` and the DTO types under `packages/types/src/api`.
After changing the backend contract, run `npm run api:generate` in `frontend` and commit the
result. The normal build never regenerates code. `api:check` verifies the committed output.
Mutations send the latest project revision as `If-Match`; the backend exposes revision ETags
to the browser. A revision conflict requires refetching the affected resources.

## Checks

```bash
npm run api:check
npm run boundaries:check
npm run modules:check
npm run typecheck
npm run format:check
npm run lint
npm test
npm run build
```

Use the anchor placement tool to create a labeled path anchor. Click an anchor's invisible cylinder
or upper pin to append `@label` to the chat draft without selecting the anchor; dragging the pin
changes its height without inserting a mention. Selecting a model or trajectory appends `@name`
once when selection changes. The draft is scoped to the project and survives closing the mobile
chat. User messages use these explicit text references, without hidden current-selection context.
Ask the agent to build a spline or spiral, then click the rendered trajectory to open its
speed and camera-aim panels. Playback uses the compiled speed profile and camera direction track.

### Gaussian backend and file formats

The `3dgs-tile-webgpu` dependency pinned in [package.json](package.json) uses a Rust/WASM
backend inside a Web Worker. Adding a cloud retains the current scene's displayed
LOD while preparing the new cloud's target cut, then activates it atomically.
Removing a cloud hides only its own active slots and retains the surviving clouds'
detail while preparing any refined replacement cut.
The first view-dependent selection uses the actual drawing-buffer dimensions.
Its npm package includes the compiled WASM and inline worker; no local Rust toolchain is needed.
The diagnostic mode `?gaussianBackendDebug` wraps the same worker backend. GPU capacity is negotiated by
the Gaussian pass from renderer capabilities.

The library accepts PLY and self-contained `.sog` ZIP containers (SOG v1/v2). Both local
and S3 storage check the declared size and the format signature; full format decoding
is performed by the renderer. Loose `meta.json` plus separate SOG textures are unsupported.
Each loaded cloud requests a standard mipmap tree with a picking snapshot of up to
25,000 frontier Gaussians. Picking is approximate at that resolution and independent
of the current GPU draw cut. Buffer loads pass the source filename as a format hint.
URL loads pass the library asset's format explicitly through preview and project-cloud
responses, so local `/content` endpoints and signed URLs do not need a file extension.

### Dependency audit

Run `npm audit` in `frontend` to check the locked dependency tree against current advisories.
Use `npm audit --omit=dev` for the production dependency tree.

### Cloud placement

All library clouds enter placement mode, including the first cloud in an empty scene.
The preview follows the nearest raycast hit on an existing visible cloud. The visible grid
is a fallback when no cloud is hit, even if it is geometrically closer: WebGPU composites
the grid underneath splats. Anchor pointer events use the same pass ordering.
When the ray misses, the preview stays at the origin; clicking confirms that default position.
Escape cancels placement. The preview is excluded from placement raycasts.

Preview and saved cloud share one keyed React/R3F owner so handing off the loaded cloud
retains pointer events and raycasting without loading the model twice.

### Agent message formatting

Assistant text is rendered with `react-markdown` and `remark-gfm`, including tables and
fenced code blocks. User messages stay literal. Raw HTML is skipped, the default safe URL
transform is retained, and external links open with `noopener noreferrer`.
Code and tables have local horizontal scroll; formatting uses the existing theme colors.
The same renderer handles partial content updates and saved history without changing message
content or the existing chat request transport.

### Editor sign-in

The backend selects the sign-in method. In Authentik mode, **Sign in with Authentik**
returns to the current Camera Path page after sign-in, including a CLI device approval
page. Use Authentik to manage your password. The HTTPS callback is
`/api/v1/auth/authentik/callback` on the frontend origin. The proxy keeps both the
short-lived browser binding and the app session in HttpOnly cookies.

In password mode, profile sign-in asks for the editor email/password, then a six-digit code delivered by the configured email or Telegram provider when required.
The challenge step shows expiry and resend cooldown, handles incorrect codes and
allows starting again or cancellation without retaining the password. The proxy
exposes no JWT to browser JavaScript: it creates the HttpOnly session cookie only
after successful confirmation (or explicit local off mode). Password-only challenge
responses clear any prior authenticated cookie. See the
[local Mailpit setup](../backend/README.md#local-verification-before-any-cdk-deployment) for
testing sign-in.
