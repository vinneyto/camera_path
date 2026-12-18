"""Private camera snapshots with plain comments over real loopback HTTP."""

from copy import deepcopy

import pytest
from test_comment_threads import CREATE, PINS, comment_counts, note, pin_thread
from test_marker_conversions import CONVERT, conversion


def scene_view(x=2):
    return {
        "version": 1,
        "css_width": 781.5,
        "css_height": 423,
        "raster_width": 1563,
        "raster_height": 846,
        "view_matrix": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, 1, -3, 1],
        "projection_matrix": [1, 0, 0, 0, 0, 2, 0, 0, 0.1, -0.2, -1.02, -1, 0, 0, -0.02, 0],
        "ndc_depth": "minus_one_to_one",
    }


def test_save_private_views_without_attachments_through_restart_and_conversion(editor):
    project = editor.project()
    before = project.get().headers["etag"]
    first = note("Viewed from A", position=[1, 2, 3], scene_view=scene_view())
    saved = project.mutate("POST", CREATE, 201, json=first).json()
    pin = saved["pin"]["id"]
    thread = pin_thread(pin)
    second_view = {**scene_view(7), "ndc_depth": "zero_to_one"}
    reply = note("Viewed from B", scene_view=second_view)
    reply_tag = project.get().headers["etag"]
    second = project.mutate("POST", thread, 201, json=reply).json()
    legacy = project.mutate("POST", thread, 201, json=note("No live camera")).json()
    assert saved["message"]["scene_view"] == first["scene_view"]
    assert second["message"]["scene_view"] == second_view
    assert "scene_view" not in legacy["message"]
    assert all(row["message"]["annotation"] is None for row in (saved, second, legacy))
    assert editor.request("GET", project.path + PINS, auth=False).json() == [saved["pin"]]
    editor.request("GET", project.path + thread, 401, auth=False)
    assert editor.request("GET", "/api/v1/library").json() == []
    assert list((editor.directory / "library").rglob("*.png")) == []
    editor.stop()
    editor.start()
    original = project.get(thread).json()
    assert original["messages"] == [row["message"] for row in (saved, second, legacy)]
    current = project.get().headers["etag"]
    for path, body, tag, expected in (
        (CREATE, first, before, saved),
        (thread, reply, reply_tag, second),
    ):
        retry = editor.request(
            "POST", project.path + path, 201, json=body, headers={"If-Match": tag}
        )
        assert retry.json() == expected
        assert retry.headers["etag"] == current
        editor.request(
            "POST",
            project.path + path,
            409,
            json={**body, "scene_view": scene_view(99)},
            headers={"If-Match": tag},
        )
    project.mutate("POST", CONVERT, json=conversion(pin, lift=1))
    project.mutate("POST", CONVERT, json=conversion(pin))
    assert project.get(thread).json() == original
    assert editor.request("GET", "/api/v1/library").json() == []


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("view_matrix", [0] * 16),
        ("projection_matrix", [1] * 16),
        ("view_matrix", [0] * 15),
        ("projection_matrix", ["NaN"] + [0] * 15),
        ("ndc_depth", "unknown"),
        ("version", 2),
        ("css_width", 0),
        ("raster_width", 4097),
        ("raster_height", 1.5),
        ("raster_width", True),
        ("raster_height", 4096),
    ],
)
def test_invalid_views_are_atomic(editor, field, value):
    project = editor.project()
    counts = comment_counts(editor)
    tag = project.get().headers["etag"]
    metadata = deepcopy(scene_view())
    if field == "raster_height" and value == 4096:
        metadata["raster_width"] = 4096
    metadata[field] = value
    project.mutate(
        "POST", CREATE, 422, json=note("Invalid", position=[1, 2, 3], scene_view=metadata)
    )
    assert project.get().headers["etag"] == tag
    assert comment_counts(editor) == counts
