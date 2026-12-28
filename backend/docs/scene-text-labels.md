# Standalone scene text labels

Use `/api/v1/projects/{project_id}/scene-text-labels` (`GET`, `POST`) and
`/api/v1/projects/{project_id}/scene-text-labels/{label_id}` (`GET`, `PATCH`,
`DELETE`). The agent CLI exposes `listSceneTextLabels`, `getSceneTextLabel`,
`createSceneTextLabel`, `updateSceneTextLabel`, and `deleteSceneTextLabel`.
Label IDs are server-assigned and stable until deletion. Lists are ordered by ID.

Reads follow ordinary project visibility, including the signed-out project view.
Writes require an editor session or agent key and the current project `If-Match`
ETag; deletes require destructive permission for agent keys. The response ETag
is the revision of the returned snapshot or committed mutation. The labels share
project reset/delete lifetime, not measurement geometry or comment state.

| Field | Accepted values and defaults |
| --- | --- |
| `position` | Required world-space `[x, y, z]`; each is a finite JSON number between −1,000,000,000 and +1,000,000,000 world units. |
| `text` | Required, 1–8,192 Unicode characters; whitespace-only and NUL text are rejected. Accepted text is saved unchanged. |
| `line_mode` | `single-line` (default) or `multiline`; never inferred from text, width or format. |
| `format` | `plain` (default) or `markdown`. Markdown supports paragraphs, emphasis, lists and line breaks. Links are inert text, images and raw HTML are not rendered. |
| `width_px` | `null` (default: fit to content), or an integer 48–1,024 CSS pixels for the outer badge. |
| `max_height_px` | `null` (default: grow with content), or an integer 32–768 CSS pixels. A cap enables internal scrolling for multiline labels only. Single-line labels ignore the cap without clearing it. |

Single-line display collapses line breaks to spaces, does not wrap, and uses an
ellipsis for overflow when a fixed width is set. Multiline display preserves
line breaks and wraps to a fixed width when one is set. Fit mode sizes the badge
to the content; a very large badge can extend beyond the viewport. An enabled
multiline scroll area handles wheel and touch gestures locally instead of moving
the scene. Badges are projected above their world point and rendered in the
ordinary editor and signed-out project view, with no picker mesh or edit tool.
They are DOM overlays, not part of the dedicated canvas-only agent raster export.

PATCH accepts any non-empty subset of the fields. Omitted fields are left alone;
use explicit `null` to clear `width_px` or `max_height_px`. Changing mode/format
or width/height does not change `text`. For example:

```json
{
  "position": [1.5, 2, -3],
  "text": "**North entry**\n\n- Ramp\n- Landing",
  "line_mode": "multiline",
  "format": "markdown",
  "width_px": 180,
  "max_height_px": 64
}
```

The schema is additive. Downgrading its migration with populated labels is
refused rather than dropping saved text.

## Isolated verification

With the repository's locked backend, integration, and CLI environments installed,
run `integration/.venv/bin/pytest -c integration/pyproject.toml integration/tests/test_scene_text_labels.py`
from the repository root. The test starts its own loopback API and SQLite database.

With frontend dependencies and Playwright Chromium installed, run
`CP_TEST_SCENE_TEXT_LABELS=1 backend/.venv/bin/pytest -c integration/pyproject.toml integration/tests/test_scene_text_labels_browser.py`.
This mounts the actual host WebGL viewport and feature slots on a loopback-only Vite
fixture, not the Next production route. Its browser reads the disposable FastAPI
server; independent HTTP requests author the labels. To export exact-tree native
and annotated frames, set `CP_SCENE_LABEL_EVIDENCE` to an output directory from a
clean committed worktree. `CP_EDITOR_CHROMIUM_PATH` optionally selects an existing
Chromium executable.
