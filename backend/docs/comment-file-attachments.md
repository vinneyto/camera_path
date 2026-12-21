# Private comment original files

On the existing create/append thread request, send `file_attachments: [{ filename, content_base64 }]` alongside nonempty `text`, `client_message_id`, and the optional screenshot (`attachments: [capture]` or `annotation`, not both). `content_base64` is standard padded base64 without a data URL prefix. Omit the list when empty. These bytes publish atomically with the message; clients cannot supply existing Library asset IDs. Pending files stay local until Send. After an ambiguous response, retry with the exact body, original `If-Match`, and client message UUID, not a text-only retry.

The committed message returns `file_attachments` in submission order (omitted for older/no-file responses). Each descriptor has `library_asset_id`, `library_file_id`, `filename`, `media_type`, `size_bytes`, `download_url`, and nullable `thumbnail_url`. `attachments` and `annotation` continue to describe only the screenshot. The original bytes are never composited or transformed in storage. Use the private thumbnail for inline raster previews and the download for the original. PDFs are download-only.

Supported originals are single-frame PNG, JPEG, WebP, and PDF. Limits are four files, 8 MiB decoded per original, 12 MiB combined decoded originals, and a 25 MiB JSON body cap on create/append (including base64 and the optional screenshot). Raster decoding is limited to 12 million pixels and 8192 pixels per side. The standalone screenshot request still caps at 9 MiB. Create/append authenticate the editor or self-issued local client before reading the body. The API cap does not raise an upstream proxy or hosting limit.

Private originals reuse the existing Library object store and import journal, not public upload reservations. Their keys are excluded from public listing, public file/content and thumbnail routes, scene use and job input. The original URL is a server-mediated Library route using private comment authorization, not a presigned object URL. Raster assets have a re-encoded PNG thumbnail. Standalone uploads and private asset sharing are out of scope.

After reading the authorized thread, agents can call `GET /api/v1/library/{asset_id}/files/{file_id}/original` with the IDs from that message. The generated `getCommentFileOriginal` agent command streams the bytes and accepts `--thumbnail` for raster previews. Agents do not need private catalog enumeration.

The relational link follows the exact message through suspend/restore; it is not duplicated into a scene diff or receipt. Submission receipts hash normalized file names, content digests and order only when files are present, so earlier screenshot/text retries stay valid. Editing text, replacing/removing the separate screenshot or applying a scene proposal leaves originals unchanged. Like screenshot originals, private files survive pin deletion/reset; deleting one reply revokes its originals, and deleting the project revokes all its originals (Library recovery reaps revoked objects).

The linear migration path is `20261220_0063` → `20261221_0064` (reviewable scene diffs) → `20261221_0065` (original files). Adding originals does not change existing messages, screenshot links, scene drafts or applied receipts. Schema downgrade to the immediate predecessor is safe only while the originals table is empty, including revoked links not yet reaped.

## Code rollback with retained originals (SQLite)

For a **code-only** rollback, stop writers, back up SQLite and Library storage, and **leave the migrated schema and data in place**. Before starting the rollback build, inspect the target database read-only:

```sql
SELECT version_num FROM alembic_version;
SELECT sql FROM sqlite_schema
WHERE type = 'trigger' AND tbl_name = 'comment_messages'
  AND name = 'revoke_originals_on_comment_message_delete';
```

Require `20261221_0065` in the database's ancestry and the trigger installed by it. The trigger revokes an individually deleted message's originals while its pin still exists, even if the older writer only deletes the message. Whole-pin deletion/reset cascades after the pin row is gone, so its originals stay private to the project. Archive/suspend does not delete the messages at all. The project FK revokes both attached and retained originals on project deletion. This requires SQLite foreign keys enabled on writer connections, as the application does. A version stamp alone is not proof: a schema made by ORM `create_all()` may lack the trigger. If either preflight fails, do **not** start the older writer against retained data. If legacy reply deletes already happened without the trigger, reconcile before serving originals again: a null message link alone cannot distinguish those rows from intentional whole-pin retention.

Only roll back to a build verified to keep `_comment_annotations/` private without migrating down. Disable the originals composer when the old server cannot accept `file_attachments`. On disposable SQLite/Library data, save files on replies, switch only code, delete one reply and a different whole pin, then switch forward without migrating down. Require `404` for the deleted reply's original and unchanged bytes for the whole-pin original; after deleting its project both must be unavailable.

## Verification

Run `tests/test_comment_files_migration.py` from `backend/` for the populated upgrade, empty-originals downgrade/re-upgrade, lossy-downgrade refusal and trigger checks. The loopback `integration/tests/test_comment_files.py` scenarios cover exact original and screenshot bytes after restart, ordered receipt replay, access controls, upload limits, storage/SQL rollback, and archive and deletion. Set `CP_TEST_COOKIE_PROXY=1` to also exercise the Next cookie proxy.
