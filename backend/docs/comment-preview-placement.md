# Comments placed on a scene proposal preview

`POST /api/v1/projects/{project_id}/comment-pins/thread` accepts optional
`preview_hit: {proposal_id, revision}` for a placement on rendered After geometry.
Do not send a non-null `scene_object_id` with it. The normal comment permission,
project `If-Match`, and client-message receipt still apply. The API checks that the
exact proposal revision is pending in this project and has an active linked thread.
It does not attempt to reconstruct a client raycast. It stores the submitted world
position without snapping; only the original object association is server-derived.

Ordinary linked source pins identify candidate original objects. If exactly one
same-project saved object is identified, the new pin references it. No candidates
or conflicting candidates produce a null association. Preview-origin pins remain
peers of the original threads, not additional evidence for later placement. The
optional read field `preview_proposal_id` exposes placement provenance, not general
proposal membership. The latter remains available through the existing proposal
reads. Applying does not reproject or retarget these pins.

## Migration and rollback

`20261228_0074` follows the shared-proposal migration `20261227_0073`. It adds a
non-null, default-false `comment_pins.preview_origin` column. Existing linked pins
remain ordinary scene pins, and existing receipt digests do not change when
`preview_hit` is omitted or null.

Run the migration and deploy the API before exposing the new editor; older APIs do
not accept `preview_hit`. Older clients can still submit ordinary comments against
the updated API, but do not understand marker provenance. Refresh old browser
sessions before authoring After comments if their view must respect Before.

Once an After pin exists, an old API/client is not a behaviorally compatible
rollback: it treats such a pin as an ordinary marker. The database downgrade
refuses while any preview-origin pin (including a suspended pin) exists rather
than dropping provenance. Do not remove the column or clear that distinction to
force a rollback; preserve the data and roll forward with a compatible build.
