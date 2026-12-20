# Comment events

`WS /api/v1/projects/{project_id}/comment-events` is a receive-only subscription to
committed comment and message changes in one project. It is not a write API, a source of
comment data, or an inference/agent transport. Project revision SSE and inference WebSockets
stay on their existing routes.

## Connect and authorize

- **Browser:** open `wss://<current-editor-host>/api/v1/projects/{project_id}/comment-events`
  on the same origin. The browser sends the existing HttpOnly `camera-path-session` cookie.
  The API requires one exact `Origin` from the comma-separated
  `CAMERA_PATH_COMMENT_EVENT_BROWSER_ORIGINS` allowlist and one original `Host` exactly matching
  that origin's authority, including its non-default port if any. The list defaults to empty
  (cookie upgrades denied), rejects malformed entries at app creation, and is separate from
  CORS. Do not copy the JWT into JavaScript or rely on `X-Forwarded-*` headers.
- **Native client:** open the same path on the API host with `Authorization: Bearer <key>`,
  without `Origin` or the session cookie. The key must be active and bound to the existing
  local issuer, exactly as for private REST thread and screenshot reads. The destructive grant
  is not needed to subscribe; generic agent and worker keys and JWTs in a bearer header cannot
  upgrade. A socket does not grant any additional REST permissions.
- No query parameters, subprotocols or inbound application frames. The API checks the same
  private read credential policy as REST and that the exact project exists before accepting,
  every five seconds when idle, and before each event. Rejected handshakes do not upgrade.
  Once connected, `1008` indicates authorization/scope loss or an unexpected client frame,
  `1013` a full queue or slow send, and `1011` an authorization/storage failure.

## Frames and recovery

```json
{"entity":"comment","action":"updated","project_id":"<project-id>","comment_id":"<comment-id>"}
```

```json
{"entity":"message","action":"created","project_id":"<project-id>","comment_id":"<comment-id>","message_id":"<message-id>"}
```

Only those fields are sent. `entity` is `comment` or `message`; `action` is `created`,
`updated`, or `deleted`. `message_id` is present only for message rows. All authorized
subscriptions in the project receive the same frames, including the writer's. Treat them as
invalidations: subscribe and read initial state via REST, reread affected pins/threads on
frames, and reconcile by stable message ID instead of appending the same row from both HTTP
and WebSocket. Refetch the authoritative state after reconnect; back off on disconnects and
stop automatic retries if authorization is denied.

| Committed change | Frames |
| --- | --- |
| New comment (plain pin or thread) with first note | `comment.created`, then `message.created` |
| Reply or solution | `message.created`, with `comment.updated` when workflow status also changes |
| Coordinate, scene-object or status change | `comment.updated`, including when scene-object deletion clears an association |
| Text edit | `message.updated`; also `comment.updated` when the public first-note projection changes |
| Screenshot attached or removed | `message.updated` for the owning message |
| Reply or solution deleted | `message.deleted`; also `comment.updated` when deleting the solution reopens the comment |
| Comment deleted, suspended by conversion, or removed by reset | `comment.deleted` per formerly visible comment; no per-message cascade frames |
| Anchor collapses to a comment | `comment.created`; also `message.created` for a new initial note, but not for restored history |
| Project deleted | Its sockets close on the project-scope recheck |

Events are queued only after commit. Receipt replays, unchanged values, rejected writes and
rollbacks do not produce frames, even if a successful no-op advanced the REST revision. The hub
is in-process with 64 pending frames per subscriber; there is no durable replay, event cursor,
broker, or cross-worker fanout. Route writes and subscriptions to one API worker/replica. A
disconnect, queue overflow or process loss can leave a gap; recover via REST.

## Opt-in ingress: Camera Path VPS Caddy

The prepared fragment targets `scene.camerapath.dev` and `api.camerapath.dev` and assumes
`http://camera-path-api:8000` on the existing private `camera-path-edge` network. Confirm both
hosts and the upstream before enabling it. The Next `/api/v1/[...path]` BFF is an ordinary HTTP
`fetch` proxy and does not forward upgrades. Vercel-backed editor hosts remain unsupported
without their own same-origin upgrade path. The repo's [AWS Nginx generator](../../infra/scripts/configure_https.py)
only configures upgrades for inference; do not reuse that location.

With separate operator approval, set
`CAMERA_PATH_COMMENT_EVENT_BROWSER_ORIGINS=https://scene.camerapath.dev` on the API.
Place [comment-events.caddy](../../infra/caddy/comment-events.caddy) next to the existing
Caddyfile, import it at file scope, and import the corresponding route **first in each
existing HTTPS site's ordered handler chain**. These are insertion points, not replacement
sites:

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

The handlers match upgrade attempts only on the exact versioned, one-project path. Scene
passes original `Host`, `Origin` and `Cookie`, but strips `Authorization`; the API leg requires
no `Origin`, keeps native `Authorization` and strips `Cookie`. Caddy does not authenticate
either credential. Failed handshake checks do not fall through. Ordinary REST, project SSE,
inference WebSocket and file routes stay on the existing handlers. Do not expose another
listener or log credentials.

Before reloading, run `caddy adapt --adapter caddyfile --config ./Caddyfile` on an offline
copy with both imports using the deployed Caddy version, and review handler order and fallthrough.
Then verify the real ingress with two signed-in Scene tabs (one writing) and an eligible native
key: origin and project rejection, revocation, IDs-only delivery, replay/no-op/rollback silence,
reconnect plus REST recovery, and unchanged REST/SSE/inference routing. Local ASGI tests do not
prove ingress or browser acceptance. Roll back by removing the imports and restoring the prior
Caddyfile and API origin setting.
