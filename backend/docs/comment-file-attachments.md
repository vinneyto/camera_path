# Comment original files — implementation handoff (#373)

**For #372 and the composer:** use the same private Library originals, not a second upload or storage system. On the existing create/append thread request, send `file_attachments: [{ filename, content_base64 }]` alongside nonempty `text`, `client_message_id`, and the existing optional screenshot (`attachments: [capture]` or `annotation`, not both). `content_base64` is standard padded base64 without a data URL prefix. Omit the list when empty. These are bytes to publish atomically with the message, not client-supplied existing asset IDs. Pending/remove-before-send files remain local; no preupload or public Library reservation. Keep the same ordered payload and client message UUID after an ambiguous response. Do not retry by dropping failed files.

The committed message returns `file_attachments` in submission order (omitted for older/no-file responses). Each descriptor has `library_asset_id`, `library_file_id`, `filename`, `media_type`, `size_bytes`, `download_url`, and nullable `thumbnail_url`. `attachments` and `annotation` remain the legacy screenshot projection. For #372, the atomic server transaction is where overlay draft slots can be resolved to these exact asset/file references; persist actual asset/file references, not array positions or URLs. A draft can use local files/object URLs until submission. The original bytes are never composited or transformed in storage; flattened screenshots remain separate. This checkpoint does not implement overlay slot/replay metadata or the UI.

Supported originals are single-frame PNG, JPEG, WebP, and PDF. Limits are four files, 8 MiB decoded per original, 12 MiB combined decoded originals, and a 25 MiB JSON body cap on create/append (including base64 and the optional screenshot). Raster decoding is limited to 12 million pixels and 8192 pixels per side. The standalone screenshot request still caps at 9 MiB. Check the target editor ingress limit before enabling larger uploads in the UI; the API cap does not raise an upstream proxy or hosting limit.

For UI wiring, extend `useSubmitCommentThreadMessage` to recognize a file-bearing body as an attachment submission when reusing the original reviewed ETag and invalidating the Library on success. Use the same immutable submission on an ambiguous response. Render `message.file_attachments ?? []` beside (not instead of) the screenshot. Use `thumbnail_url` for previews and `download_url` as a download; never embed a PDF or put its bytes on the scene canvas.

Reuse the existing Library object store, import journal and private authorization. Public upload reservations are intentionally **not** reusable for private originals; the screenshot endpoint is PNG/replay-specific. Private keys are excluded from public listing, public file/content and thumbnail routes, scene use and job input. The original URL is a server-mediated Library route using the editor / approved comment-client auth, not a presigned object URL. Raster assets have a re-encoded PNG thumbnail; PDF is attachment-only, with no thumbnail or inline rendering. Standalone uploads and private asset sharing are out of scope.

After reading the authorized thread, agents can call `GET /api/v1/library/{asset_id}/files/{file_id}/original` with the IDs on the exact message. The generated `getCommentFileOriginal` agent command streams the bytes and accepts `--thumbnail` for raster previews. Editor catalog access is unchanged; agents do not need private catalog enumeration.

The relational link follows the exact message through suspend/restore; it is not duplicated into a scene snapshot or receipt. Receipts hash normalized file names, content digests and order only when files are present, so prior screenshot/text retries stay valid. Editing text or replacing/removing the separate screenshot leaves originals unchanged. Like screenshot originals, private Library files survive pin deletion/reset; deleting one reply revokes its originals, and deleting the project revokes all its originals (existing Library recovery reaps revoked objects). Create/append use the existing editor/self-issued local client policy before reading the JSON body; the streamed 25 MiB cap and authenticated validation still apply.

The standalone branch revises main `20261220_0063` via `20261220_0065`, reserving `20261220_0064` for #368. Before combining, verify the exact #368 commit/revision; put #368 first and reparent the still-unreleased `0065` to `0064` in the integration result (do not amend #368). Verify both feature heads are ancestors of the combined tree, one Alembic head, fresh upgrade, and `0064` → `0065` → `0064` → `0065` on disposable data; rerun both issue suites and regenerate the combined contract. Do not deploy a two-head or out-of-order tree.

## Code rollback with retained originals (SQLite)

Schema downgrade to the predecessor works only with an empty originals table; it refuses to discard existing links. For a **code-only** rollback, stop writers, back up SQLite and Library storage, and **leave the migrated schema and data in place**. Before starting the rollback build, inspect the target database read-only:

```sql
SELECT version_num FROM alembic_version;
SELECT sql FROM sqlite_schema
WHERE type = 'trigger' AND tbl_name = 'comment_messages'
  AND name = 'revoke_originals_on_comment_message_delete';
```

Require the final `0065` migration in the database's ancestry and the trigger installed by it. The trigger revokes an individually deleted message's originals while its pin still exists, even if the older writer only deletes the message. A whole-pin deletion/reset cascades after the pin row is gone, so its originals stay private to the project; archive/suspend does not delete the messages at all. The project FK still revokes both attached and retained originals on project deletion. This contract requires SQLite foreign keys enabled on writer connections, as the application does. A `0065` stamp alone is not proof: an earlier draft or a schema made by ORM `create_all()` may lack the trigger. If either preflight fails, do **not** start the older writer against retained data. If legacy reply deletes already happened without the trigger, stop and reconcile before serving originals again: a null message link alone cannot distinguish those rows from intentional whole-pin retention.

Use only a rehearsed predecessor that keeps `_comment_annotations/` private and doesn't require downgrading the database. Disable the originals composer during rollback (the old server cannot accept `file_attachments`). Rehearse on disposable SQLite/Library data with the exact rollback build: save files on replies, switch only code, delete one reply and a different whole pin, then switch forward without migrating down. Require `404` for the deleted reply's original and unchanged bytes for the whole-pin original; after deleting its project both must be unavailable. Rehearse again with the exact integration/rollback pair before release.

## Verification

On the standalone branch, a loopback code-only rollback to `e542f6d07f68d05e2fc65a72fff75fb409f3bfbf` and roll-forward on the same disposable `0065` SQLite database verified that a reply deleted by the predecessor stayed revoked, originals survived whole-pin deletion and project reset, and project deletion then revoked the retained originals. The same run used both editor sessions and keys from the local issuer to create/append file-bearing messages before rollback. This does not certify the later combined `0064`/`0065` pair.

At the initial implementation checkpoint, the focused disposable backend run from `backend/` passed 47 tests (two unrelated S3 lifecycle tests deselected):

```bash
uv run --offline --locked --extra aws pytest -q --tb=short \
  tests/test_comment_files.py tests/test_comment_files_migration.py \
  tests/test_relational_comment_messages_migration.py tests/test_openapi.py \
  tests/test_s3_library.py \
  -k 'not test_s3_project_upload_allows_writes_and_recovers_after_revision_conflict and not test_s3_api_auth_validation_restart_and_sql_recovery'
```

From the repository root with the private environments installed, the real HTTP fixture passed three pytest scenarios plus a nested Next cookie-proxy test:

```bash
CI=1 DO_NOT_TRACK=1 CP_TEST_COOKIE_PROXY=1 CP_TEST_STARTUP_TIMEOUT=75 \
  integration/.venv/bin/pytest -x -q -s --tb=short \
  integration/tests/test_comment_files.py --api-report=backend/.venv/cp-373-files-http.json
```

The new operation recorded `200/401/404`. The HTTP suite verifies exact-message links, identical bytes after restart, separate screenshot/freehand strokes, racing and changed-payload retries, cookie/agent access, anonymous and alternate-route denial, validation limits, storage and SQL failures without a partial message, archive restoration, and deletion/revocation. S3 tests stub the provider and verify private objects are not signed; no live storage was used. UI file selection/removal and browser/device acceptance are still follow-up work.
