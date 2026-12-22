import json
import sqlite3
from contextlib import closing
from uuid import UUID, uuid4

import pytest
from test_agent_cli import cli
from test_api_keys import issue
from test_distance_measurements import assert_revision_event

SUFFIX = "/area-measurements"
DISTANCE = "/distance-measurements"
TILTED = [[1, 2, 3], [4, 2, 3], [4, 5, 7], [1, 5, 7]]
CONCAVE = [[0, 0, 0], [5, 0, 0], [5, 4, 0], [4, 4, 0], [4, 1, 0], [2, 1, 0], [2, 4, 0], [0, 4, 0]]


def test_area_measurement_agent_cli_lifecycle(editor):
    b = editor
    project = b.project("Measured area")
    initial = project.get().headers["etag"]
    path = project.path + SUFFIX
    key_file = b.directory / "agent" / "agent.key"
    config = b.directory / "agent.toml"
    config.write_text(f'api_url = "{b.url}"\nkey_file = "{key_file}"\n')
    _, agent = issue(b, "agent", allow_destructive=True)
    key_file.parent.mkdir(mode=0o700)
    key_file.write_text(agent["Authorization"].removeprefix("Bearer "))
    key_file.chmod(0o600)
    body = b.directory / "area.json"

    def run(operation, *flags, data=None):
        if data is not None:
            body.write_text(json.dumps(data))
            flags = (*flags, "--json", str(body))
        result = cli(b, config, operation, "--project-id", project.id, *flags, "--with-etag")
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    with b.client.stream("GET", project.path + "/events") as stream:
        lines = stream.iter_lines()
        assert_revision_event(lines, initial)
        saved = run("createAreaMeasurement", "--if-match", initial, data={"vertices": TILTED})
        area = saved["data"]
        measurement_id = area["id"]
        assert str(UUID(measurement_id)) == measurement_id
        assert set(area) == {
            "vertices",
            "id",
            "project_id",
            "tint",
            "area_m2",
            "anchor",
            "triangles",
        }
        assert area["project_id"] == project.id and area["tint"] is None
        assert area["vertices"] == TILTED and area["area_m2"] == pytest.approx(15)
        assert len(area["triangles"]) == 2
        assert {index for triangle in area["triangles"] for index in triangle} == set(range(4))
        x, y, z = area["anchor"]
        assert 1 < x < 4 and 2 < y < 5 and z == pytest.approx(3 + 4 * (y - 2) / 3)
        assert_revision_event(lines, saved["etag"])
        item = ("--measurement-id", measurement_id)
        assert run("getAreaMeasurement", *item) == saved
        assert run("listAreaMeasurements") == {"data": [area], "etag": saved["etag"]}

        concave = run(
            "updateAreaMeasurement", *item, "--if-match", saved["etag"], data={"vertices": CONCAVE}
        )
        result = concave["data"]
        assert result["id"] == measurement_id and result["vertices"] == CONCAVE
        assert result["area_m2"] == pytest.approx(14)
        assert len(result["triangles"]) == len(CONCAVE) - 2
        x, y, z = result["anchor"]
        assert z == 0 and 0 < x < 5 and 0 < y < 4 and not (2 <= x <= 4 and y >= 1)
        assert_revision_event(lines, concave["etag"])
        tinted = run(
            "updateAreaMeasurement", *item, "--if-match", concave["etag"], data={"tint": "#a0b1c2"}
        )
        assert tinted["data"] == {**result, "tint": "#a0b1c2"}
        assert_revision_event(lines, tinted["etag"])

    b.stop()
    b.start()
    assert run("getAreaMeasurement", *item) == tinted
    listed = b.request("GET", path, auth=False)
    assert listed.json() == [tinted["data"]] and listed.headers["etag"] == tinted["etag"]
    with b.client.stream("GET", project.path + "/events") as stream:
        lines = stream.iter_lines()
        assert_revision_event(lines, tinted["etag"])
        cleared = run(
            "updateAreaMeasurement", *item, "--if-match", tinted["etag"], data={"tint": None}
        )
        assert cleared["data"] == result
        assert_revision_event(lines, cleared["etag"])
        deleted = run("deleteAreaMeasurement", *item, "--if-match", cleared["etag"])
        assert deleted["data"] is None
        assert_revision_event(lines, deleted["etag"])
    assert run("listAreaMeasurements") == {"data": [], "etag": deleted["etag"]}
    b.request("GET", f"{path}/{measurement_id}", 404, auth=False)


def test_area_vertex_replacement_persists_signed_zero_at_acknowledged_revision(editor):
    b = editor
    project = b.project()
    path = project.path + SUFFIX
    positive_zero_ring = [[0.0, 0, 0], [2, 0, 0], [0, 2, 0]]
    saved = project.mutate("POST", SUFFIX, 201, json={"vertices": positive_zero_ring})
    original = saved.json()
    assert json.dumps(original["vertices"][0][0]) == "0.0"
    assert saved.headers["etag"] == '"1"'
    target = f"{path}/{original['id']}"

    replacement = [[-0.0, 0, 0], *positive_zero_ring[1:]]
    updated = b.request(
        "PATCH",
        target,
        headers={"If-Match": saved.headers["etag"]},
        json={"vertices": replacement, "tint": "#008899"},
    )
    acknowledged = updated.json()
    etag = updated.headers["etag"]
    assert etag == '"2"'
    # Compare serialized floats: ordinary equality cannot distinguish +0.0 from -0.0.
    expected_ring = json.dumps([[float(value) for value in point] for point in replacement])
    assert json.dumps(acknowledged["vertices"]) == expected_ring
    assert acknowledged["tint"] == "#008899"

    def assert_reads_match_receipt():
        item = b.request("GET", target, auth=False)
        listed = b.request("GET", path, auth=False)
        assert item.headers["etag"] == listed.headers["etag"] == etag
        assert item.content == updated.content
        assert json.dumps(listed.json()) == json.dumps([acknowledged])

    assert_reads_match_receipt()
    with closing(sqlite3.connect(b.directory / "db.sqlite3")) as db:
        (stored_vertices,) = db.execute(
            "SELECT vertices FROM area_measurements WHERE id = ?", (original["id"],)
        ).fetchone()
        assert json.dumps(json.loads(stored_vertices)) == expected_ring

    b.stop()
    b.start()
    assert_reads_match_receipt()


def test_invalid_and_stale_area_writes_preserve_row_and_revision(editor):
    b = editor
    project = b.project()
    path = project.path + SUFFIX
    initial = project.get().headers["etag"]
    saved = project.mutate("POST", SUFFIX, 201, json={"vertices": TILTED})
    target = f"{path}/{saved.json()['id']}"
    etag = saved.headers["etag"]
    current = {"If-Match": etag}
    for vertices, reason in (
        ([*TILTED[:3], [1, 5, 8]], "not planar within 1e-08"),
        ([[0, 0, 0], [3, 0, 0], [1, 0, 0], [0, 2, 0]], "overlap"),
        ([[0, 0, 0], [1, 1, 0], [2, 2, 0]], "collinear"),
        ([TILTED[i] for i in (0, 2, 1, 3)], "intersect"),
        ([*TILTED, TILTED[0]], "repeated vertices"),
    ):
        for method, url in (("POST", path), ("PATCH", target)):
            rejected = b.request(method, url, 422, headers=current, json={"vertices": vertices})
            assert rejected.json()["code"] == "invalid_geometry"
            assert reason in rejected.json()["detail"]
    for payload in (
        {},
        {"vertices": None},
        {"vertices": TILTED[:2]},
        {"vertices": [[0, 0, 0]] * 129},
        {"vertices": [[True, 0, 0], *TILTED[1:]]},
        {"vertices": [["1", 0, 0], *TILTED[1:]]},
        {"vertices": [[1, 2, 3, 4], *TILTED[1:]]},
        {"tint": "red"},
        {"area_m2": 5},
        {"anchor": [0, 0, 0]},
        {"triangles": [[0, 1, 2]]},
        {"label": "fake"},
    ):
        b.request("PATCH", target, 422, headers=current, json=payload)
    for token in ("1e500", "NaN", "Infinity", "-Infinity"):
        b.request(
            "PATCH",
            target,
            422,
            headers={**current, "Content-Type": "application/json"},
            content=f'{{"vertices":[[{token},0,0],[1,0,0],[0,1,0]]}}',
        )
    for method, url, kwargs in (
        ("POST", path, {"json": {"vertices": TILTED}}),
        ("PATCH", target, {"json": {"tint": "#FFFFFF"}}),
        ("DELETE", target, {}),
        ("POST", project.path + "/reset", {}),
        ("DELETE", project.path, {}),
    ):
        b.request(method, url, 428, **kwargs)
        for stale in (initial, "garbage"):
            b.request(method, url, 409, headers={"If-Match": stale}, **kwargs)
    for url, expected in ((target, saved.json()), (path, [saved.json()])):
        read = b.request("GET", url, auth=False)
        assert read.json() == expected and read.headers["etag"] == etag
    assert project.get().headers["etag"] == etag


@pytest.mark.parametrize("method", ["POST", "PATCH"])
def test_inexact_integer_area_write_preserves_last_good_ring_and_revision(editor, method):
    b = editor
    project = b.project()
    path = project.path + SUFFIX
    left, right = 9007199254740992, 9007199254740996
    exact = [[left, 0, 0], [right, 0, 0], [right, 4, 0], [left, 4, 0]]
    saved = project.mutate("POST", SUFFIX, 201, json={"vertices": exact})
    assert saved.json()["vertices"] == exact and saved.json()["area_m2"] == 16
    item_suffix = f"{SUFFIX}/{saved.json()['id']}"
    target = project.path + item_suffix
    if method == "PATCH":
        exact = [[left, 0, 0], [right, 0, 0], [right, 2.5, 0], [left, 2.5, 0]]
        saved = project.mutate("PATCH", item_suffix, json={"vertices": exact})
        assert saved.json()["vertices"] == exact and saved.json()["area_m2"] == 10
    etag = saved.headers["etag"]

    # This width-3 ring previously rounded to width 4 before geometry validation.
    inexact = [[left + 1, 0, 0], [right, 0, 0], [right, 4, 0], [left + 1, 4, 0]]
    payload = {"vertices": inexact, "tint": "#008899"}
    rejected = b.request(
        method, path if method == "POST" else target, 422, headers={"If-Match": etag}, json=payload
    ).json()
    assert rejected["code"] == "validation_error"
    fields = rejected["field_errors"]
    assert [field["location"] for field in fields] == [
        ["body", "vertices", 0, 0],
        ["body", "vertices", 3, 0],
    ]
    assert all("exactly representable in binary64" in field["message"] for field in fields)

    for url, expected in ((target, saved.json()), (path, [saved.json()])):
        read = b.request("GET", url, auth=False)
        assert read.json() == expected and read.headers["etag"] == etag
    assert project.get().headers["etag"] == etag


def test_area_permission_and_project_scope_with_atomic_reset_and_cascade(editor):
    b = editor
    project, other = b.project(), b.project()
    path, foreign = project.path + SUFFIX, other.path + SUFFIX
    initial, other_etag = project.get().headers["etag"], other.get().headers["etag"]
    _, agent = issue(b, "agent")
    _, worker = issue(b, "worker")
    for auth in ({}, worker):
        b.request(
            "POST",
            path,
            401,
            auth=False,
            headers={**auth, "If-Match": initial},
            json={"vertices": TILTED},
        )
    created = b.request(
        "POST",
        path,
        201,
        auth=False,
        headers={**agent, "If-Match": initial},
        json={"vertices": TILTED},
    )
    measurement = created.json()
    etag = created.headers["etag"]
    target, wrong_target = f"{path}/{measurement['id']}", f"{foreign}/{measurement['id']}"
    assert b.request("GET", target, auth=False).json() == measurement
    assert b.request("GET", foreign, auth=False).json() == []
    b.request("GET", f"/api/v1/projects/{uuid4()}{SUFFIX}", 404, auth=False)
    b.request("GET", wrong_target, 404, auth=False)
    b.request("PATCH", wrong_target, 404, headers={"If-Match": other_etag}, json={"tint": None})
    b.request("DELETE", wrong_target, 404, headers={"If-Match": other_etag})
    for denied in ({}, worker):
        headers = {**denied, "If-Match": etag}
        b.request("PATCH", target, 401, auth=False, headers=headers, json={"tint": None})
        b.request("DELETE", target, 401, auth=False, headers=headers)
    b.request("DELETE", target, 403, auth=False, headers={**agent, "If-Match": etag})
    assert project.get().headers["etag"] == etag
    assert other.get().headers["etag"] == other_etag

    other_area = other.mutate("POST", SUFFIX, 201, json={"vertices": CONCAVE}).json()
    distance = project.mutate("POST", DISTANCE, 201, json={"start": [0, 0, 0], "end": [1, 0, 0]})
    other_distance = other.mutate(
        "POST", DISTANCE, 201, json={"start": [0, 0, 0], "end": [2, 0, 0]}
    )
    db_path = b.directory / "db.sqlite3"
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("""
            CREATE TRIGGER reject_area_delete AFTER DELETE ON area_measurements
            BEGIN SELECT RAISE(FAIL, 'fixture rejects area delete'); END
        """)
    before_reset = distance.headers["etag"]
    b.request(
        "POST",
        project.path + "/reset",
        500,
        headers={"If-Match": before_reset, "Connection": "close"},
    )
    assert b.request("GET", path).json() == [measurement]
    assert b.request("GET", project.path + DISTANCE).json() == [distance.json()]
    assert project.get().headers["etag"] == before_reset
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("DROP TRIGGER reject_area_delete")
    reset = b.request("POST", project.path + "/reset", headers={"If-Match": before_reset})
    assert b.request("GET", path).json() == []
    assert b.request("GET", path).headers["etag"] == reset.headers["etag"]
    assert b.request("GET", project.path + DISTANCE).json() == []
    assert b.request("GET", foreign).json() == [other_area]
    assert b.request("GET", other.path + DISTANCE).json() == [other_distance.json()]
    assert other.get().headers["etag"] == other_distance.headers["etag"]

    saved_again = project.mutate("POST", SUFFIX, 201, json={"vertices": TILTED}).json()
    project.mutate("DELETE", "", 204)
    b.request("GET", path, 404, auth=False)
    with closing(sqlite3.connect(db_path)) as db:
        assert (
            db.execute(
                "SELECT id FROM area_measurements WHERE id=?", (saved_again["id"],)
            ).fetchone()
            is None
        )
    assert b.request("GET", foreign).json() == [other_area]


def test_area_write_failure_rolls_back_raw_and_derived_data_and_revision(editor):
    b = editor
    project = b.project()
    path = project.path + SUFFIX
    original = project.mutate("POST", SUFFIX, 201, json={"vertices": TILTED})
    target = f"{path}/{original.json()['id']}"
    match = {"If-Match": original.headers["etag"]}
    # A tiny off-plane residual is accepted and must survive the round trip, not be snapped.
    near_planar = [*TILTED[:3], [1 + 1e-10, 5, 7 + 1e-9]]
    changes = {"vertices": near_planar, "tint": "#008899"}
    db_path = b.directory / "db.sqlite3"
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("""
            CREATE TRIGGER reject_area_update AFTER UPDATE ON area_measurements
            BEGIN SELECT RAISE(FAIL, 'fixture rejects area update'); END
        """)
    b.request("PATCH", target, 500, headers={**match, "Connection": "close"}, json=changes)
    read = b.request("GET", target)
    assert read.json() == original.json() and read.headers["etag"] == original.headers["etag"]
    assert project.get().headers["etag"] == original.headers["etag"]
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("DROP TRIGGER reject_area_update")
    result = b.request("PATCH", target, headers=match, json=changes)
    assert result.json()["id"] == original.json()["id"]
    assert result.json()["vertices"] == near_planar
    assert result.json()["tint"] == "#008899"
    assert result.json()["area_m2"] == pytest.approx(15)
    read = b.request("GET", target, headers={"If-None-Match": original.headers["etag"]})
    assert read.json() == result.json() and read.headers["etag"] == result.headers["etag"]
    deleted = b.request("DELETE", target, 204, headers={"If-Match": result.headers["etag"]})
    listed = b.request("GET", path, auth=False)
    assert listed.json() == [] and listed.headers["etag"] == deleted.headers["etag"]
