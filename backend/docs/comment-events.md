# Comment event integration handoff

The event hub is allocated per API app. There are no producers or mounted routes in this
preparation. Project revision SSE and the inference socket are unchanged.

## Transport and authorization

- Proposed receive-only path: `WS /api/v1/projects/{project_id}/comment-events`. After REST and
  ingress integration, mount `comment_event_router(browser_origins: Iterable[str])` under
  `API_PREFIX` only. Do not mount an anonymous or unversioned variant.
- Browser: same-origin WebSocket with the existing HttpOnly `camera-path-session` cookie. The
  socket checks one exact configured `Origin` against the original `Host`, then validates the
  editor session. Pass a reviewed list of exact frontend origins (development ports are part of
  the origin); do not infer origins from forwarded headers. The ordinary Next `/api/v1/[...path]`
  handler calls `proxyApiRequest`, an HTTP `fetch` BFF that converts this cookie to a Bearer
  header for REST, not a WebSocket tunnel. The opt-in VPS route below leaves REST and SSE on
  their existing paths. Do not move the browser JWT into JS.
- Non-browser: use the existing `Authorization: Bearer <key>` on the API upgrade, without
  `Origin` or the session cookie. No client token in a URL, subprotocol, frame or forwarded header.
- `authenticate_project_data_actor(connection, auth_service, token)` is shared with the pinned
  REST thread/screenshot guard: an active editor session or operator-approved local agent key.
  Worker and generic agent keys are denied on this baseline. Reconcile this helper against #355’s
  **actual** private thread/message read policy before mounting (including any change to which
  self-issued keys can read). Do not require a stronger grant just for the socket, and do not infer
  private thread access from the anonymous marker list or broaden REST grants here. The exact
  project must exist; if #355 adds an ACL, check that same ACL on upgrade and rechecks.
- Credentials and project scope are checked before accept, on idle (5-second interval) and before
  every event. An accepted connection closes with `1008` when the grant/project is lost or the
  client sends a frame. `1013` means queue overflow or slow send; `1011` means failure during the
  authorization/storage check. Detach and drop pending events; refetch authoritative REST state
  initially and after reconnect, with backoff and no blind retry on denied authorization.
- Default queue: 64 pending events per subscriber. No durable replay, event cursor, broker or
  cross-worker fanout. Final ingress must route publishers and subscribers to the same API process
  (one worker/replica for this feature). A process loss between commit and publish is recoverable
  only by a client REST refresh; this is not a guaranteed-delivery feed.

## Opt-in ingress: existing Camera Path VPS Caddy

`scene.camerapath.dev` uses the VPS frontend behind operator-managed Caddy, with the API at
`http://camera-path-api:8000` on the existing private `camera-path-edge` network. The live
Caddyfile is not in this repo. The repo's [AWS Nginx generator](../../infra/scripts/configure_https.py)
is for the EC2 API and only configures upgrades for `/api/v1/inference/commands`; it is not the
Scene ingress. [Image Compose](../../compose.images.yml) does not install a proxy. Vercel-backed
hosts remain unchanged and unsupported for the browser comment socket.

After reconciling with #355's actual read policy and integrating the #356 router mount and
publication hooks, place [comment-events.caddy](../../infra/caddy/comment-events.caddy) next to the
existing Caddyfile as part of an approved ingress change. Import it at file scope, then import
the matching route **first in each existing HTTPS site's ordered handler chain**, ahead of
catch-all proxying and any path/header rewrites. These are insertion points, not replacement sites:

```caddyfile
import comment-events.caddy

scene.camerapath.dev {
    route {
        import camera_path_scene_comment_events
        # Existing Scene handlers, in their current effective order.
    }
}

api.camerapath.dev {
    route {
        import camera_path_api_comment_events
        # Existing API handlers, in their current effective order.
    }
}
```

- Confirm both sites and the private upstream in the operator's deployment before opting in.
  Do not add a listener, publish the API port, join another network, or use public API DNS as
  the Scene upstream. Configure the router's browser allowlist with `https://scene.camerapath.dev`.
- Only upgrade attempts on the exact versioned, one-project comment-events path enter these
  handlers. Normal HTTP, project SSE, inference WebSocket and file routes stay on the existing
  handlers. The Scene leg passes original `Host`, `Origin` and `Cookie`, but never `Authorization`;
  the API leg requires no `Origin`, passes native `Authorization` and removes all `Cookie` headers.
  Bad handshake/credential transport does not fall through. The API validates the session/key
  and project scope; Caddy does not authenticate either credential. Do not enable credential
  logging or add header, cookie or bearer capture while testing.
- Before any reload, adapt an offline Caddyfile with both imports on the deployed Caddy version
  (`caddy adapt --adapter caddyfile --config ./Caddyfile`); review handler order and the unchanged
  fallthrough. Adaptation does not exercise a socket. On the approved target, test a real signed-in
  Scene browser and a disposable native key against their own hosts. Verify that missing/foreign
  Origin on Scene, a bearer-only Scene request, a browser attempt on the API host, a wrong path,
  query credentials and subprotocols never upgrade. Check existing REST, the initial project SSE
  payload and inference independently. Roll back by restoring the prior Caddyfile (removing these
  imports) and verifying the existing routes again.

## Publish after commit in #355

```python
from camera_path.services.comment_events import CommentEvent, CommentEventHub

# Inject the same app.state.comment_event_hub into each relevant write service.
# Only after its successful transaction exit, and only on a real state change:
hub.publish_committed(
    CommentEvent(
        entity="message", action="created", project_id=project_id,
        comment_id=pin_id, message_id=message_id,
    ),
)
```

Signature: `CommentEventHub.publish_committed(*events: CommentEvent) -> None` (synchronous,
nonblocking); `CommentEventHub.subscribe(project_id: str)` is a context manager whose
`CommentSubscription.receive() -> CommentEvent` is async. Envelope: `entity` (`comment` or
`message`), `action` (`created`, `updated`, `deleted`), `project_id`, `comment_id`, `message_id`
(required for `message`, omitted for `comment`). Use persisted, server-scoped IDs only; no text,
status values, screenshots, actors or credentials. All authorized connections receive the event,
including the connection belonging to the caller. Reconcile by stable IDs rather than inserting a
second message when HTTP and WebSocket both complete.

| REST entry point on the preparation baseline | Transaction exit and event proposal |
| --- | --- |
| `createCommentThread` / `appendCommentThreadMessage` (`routers/comment_pins.py::submit_thread`) | `CommentThreads._commit_submission`: stage events only after the receipt-replay branch. On new thread emit `comment.created` and `message.created` for the first message; on reply emit `message.created`, plus `comment.updated` only if a completed comment actually reopens. Verify the annotation staging/journal commit on #355 before placing the hook. |
| `createCommentPin` / `updateCommentPin` / `deleteCommentPin` | `CommentPins.create/update/delete`: emit at the outer commit exit if these compatibility operations survive; a new initial message gets `message.created`, and changing the initial message gets `message.updated` plus `comment.updated` only if the pin projection changes. Delete invalidates the whole comment with `comment.deleted`; do not fabricate separate message events for cascades. |
| New #355 message edit/delete | Use the actual write transaction after successful exit; emit `message.updated/deleted` for the affected persisted ID. Emit `comment.updated` only if the edit/delete changed data served by a comment read (first-note projection or status). If the operation instead removes the comment, emit `comment.deleted`. No event for an unchanged edit, rejected delete, or rollback. |
| `setCommentThreadWorkflow` | `CommentThreads.set_workflow`: compare prior/new status under the writer lock; emit `comment.updated` when it changes. If completion creates a solution message in the same commit, emit `message.created` using that message's saved ID. |
| `convertSceneMarker` | `MarkerConversions.convert`: record the real conversion separately from historical receipt rendering. Proposed collection semantics: raise/suspend emits `comment.deleted` (not a physical delete); collapse/restore emits `comment.created` for the visible comment. Never re-emit the restored history as new messages. A freshly created first message may emit `message.created`. No event for a matching conversion receipt replay. |

Capture transition flags and IDs inside the winning writer transaction; publish only after it
exits successfully, not after `flush()`, a revision bump, response serialization, or a REST 2xx.
Both submission and conversion can return old receipts as ordinary success. Compare old/new
visible values for updates; a revision bump alone does not establish a comment change. Audit
project reset/delete and any indirect pin changes (such as scene-object delete clearing a
reference) when rebasing. If covering reset, capture affected visible IDs under its write lock and
emit comment deletions only after commit; a deleted project invalidates its connections on scope
recheck. Never publish archived-history changes as visible comment events.

Before enabling: exercise actual ingress upgrades with two browser tabs (including the writer)
and a disposable allowed key; compare with private REST reads and check wrong-origin, wrong-scope,
credential expiry/revocation, denied writes, idempotent and rollback paths, overflow/reconnect
REST recovery, and uninterrupted project SSE. The preparation tests exercise only ASGI and a
disposable SQLite database, with no listener.
