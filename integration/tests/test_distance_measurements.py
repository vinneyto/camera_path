import json
import sqlite3
from contextlib import closing
from uuid import UUID, uuid4

from test_agent_cli import cli
from test_api_keys import issue

SUFFIX = "/distance-measurements"
GEOMETRY = {"start": [1, 2, 3], "end": [1, 5, 7]}


def assert_revision_event(lines, etag):
    assert next(lines) == "event: project-revision"
    assert json.loads(next(lines).removeprefix("data: ")) == {"revision": int(etag.strip('"'))}
    assert next(lines) == ""


def test_distance_measurement_agent_cli_lifecycle(editor):
    b = editor
    project = b.project("Measured scene")
    initial = project.get().headers["etag"]
    path = project.path + SUFFIX
    key_file = b.directory / "agent" / "agent.key"
    config = b.directory / "agent.toml"
    config.write_text(f'api_url = "{b.url}"\nkey_file = "{key_file}"\n')
    _, agent = issue(b, "agent", allow_destructive=True)
    key_file.parent.mkdir(mode=0o700)
    key_file.write_text(agent["Authorization"].removeprefix("Bearer "))
    key_file.chmod(0o600)
    body = b.directory / "measurement.json"
    scope = ("--project-id", project.id)

    def run(operation, *flags, data=None):
        if data is not None:
            body.write_text(json.dumps(data))
            flags = (*flags, "--json", str(body))
        result = cli(b, config, operation, *scope, *flags, "--with-etag")
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    with b.client.stream("GET", project.path + "/events") as stream:
        lines = stream.iter_lines()
        assert_revision_event(lines, initial)
        created = run("createDistanceMeasurement", "--if-match", initial, data=GEOMETRY)
        etag = created["etag"]
        measurement = created["data"]
        measurement_id = measurement["id"]
        assert str(UUID(measurement_id)) == measurement_id
        assert measurement == {
            **GEOMETRY,
            "id": measurement_id,
            "project_id": project.id,
            "tint": None,
            "distance_m": 5,
            "midpoint": [1, 3.5, 5],
        }
        assert int(etag.strip('"')) == int(initial.strip('"')) + 1
        assert_revision_event(lines, etag)
        target = ("--measurement-id", measurement_id)
        assert run("getDistanceMeasurement", *target) == created
        assert run("listDistanceMeasurements") == {"data": [measurement], "etag": etag}

        moved = run(
            "updateDistanceMeasurement",
            *target,
            "--if-match",
            etag,
            data={
                "end": [1, 8, 11],
            },
        )
        assert moved["data"] == {
            **measurement,
            "end": [1, 8, 11],
            "distance_m": 10,
            "midpoint": [1, 5, 7],
        }
        assert_revision_event(lines, moved["etag"])
        tinted = run(
            "updateDistanceMeasurement",
            *target,
            "--if-match",
            moved["etag"],
            data={
                "tint": "#a0b1c2",
            },
        )
        assert tinted["data"] == {**moved["data"], "tint": "#a0b1c2"}
        assert_revision_event(lines, tinted["etag"])

    b.stop()
    b.start()
    assert run("getDistanceMeasurement", *target) == tinted
    listed = b.request("GET", path, auth=False)
    assert listed.headers["etag"] == tinted["etag"]
    assert listed.json() == [tinted["data"]]
    with b.client.stream("GET", project.path + "/events") as stream:
        lines = stream.iter_lines()
        assert_revision_event(lines, tinted["etag"])
        deleted = run("deleteDistanceMeasurement", *target, "--if-match", tinted["etag"])
        assert deleted["data"] is None
        assert_revision_event(lines, deleted["etag"])
    assert run("listDistanceMeasurements") == {"data": [], "etag": deleted["etag"]}
    b.request("GET", f"{path}/{measurement_id}", 404, auth=False)

    saved = run("createDistanceMeasurement", "--if-match", deleted["etag"], data=GEOMETRY)
    reset = run("resetProject", "--if-match", saved["etag"])
    assert reset["data"]["id"] == project.id
    assert int(reset["etag"].strip('"')) == int(saved["etag"].strip('"')) + 1
    assert run("listDistanceMeasurements") == {"data": [], "etag": reset["etag"]}
    assert run("deleteProject", "--if-match", reset["etag"]) == {
        "data": None,
        "etag": reset["etag"],
    }
    b.request("GET", project.path, 404, auth=False)


def test_distance_measurement_rejections_leave_snapshot_and_revision_unchanged(editor):
    b = editor
    project = b.project()
    path = project.path + SUFFIX
    initial = project.get().headers["etag"]
    saved = b.request("POST", path, 201, headers={"If-Match": initial}, json=GEOMETRY)
    measurement = saved.json()
    target = f"{path}/{measurement['id']}"
    etag = saved.headers["etag"]

    for payload in (
        {**GEOMETRY, "end": GEOMETRY["start"]},
        {**GEOMETRY, "start": [0, 0]},
        {**GEOMETRY, "start": [0, 0, 0, 0]},
        {**GEOMETRY, "start": [True, 2, 3]},
        {**GEOMETRY, "start": ["1", 2, 3]},
        {**GEOMETRY, "start": [-1e308, 0, 0], "end": [1e308, 0, 0]},
        {**GEOMETRY, "start": [0, 0, 0], "end": [1.4e308, 1.4e308, 0]},
        {**GEOMETRY, "distance_m": 999},
        {**GEOMETRY, "midpoint": [99, 99, 99]},
        {**GEOMETRY, "label": "forged"},
        {**GEOMETRY, "position": [99, 99, 99]},
        {**GEOMETRY, "id": str(uuid4())},
        {**GEOMETRY, "tint": "red"},
    ):
        b.request("POST", path, 422, headers={"If-Match": etag}, json=payload)
    for payload in ({}, {"end": None}, {"end": GEOMETRY["start"]}, {"distance_m": 999}):
        b.request("PATCH", target, 422, headers={"If-Match": etag}, json=payload)
    for non_finite in ("1e500", "NaN", "Infinity", "-Infinity"):
        b.request(
            "PATCH",
            target,
            422,
            headers={"If-Match": etag, "Content-Type": "application/json"},
            content=f'{{"end":[{non_finite},0,0]}}',
        )
    for method, url, kwargs in (
        ("POST", path, {"json": GEOMETRY}),
        ("PATCH", target, {"json": {"tint": "#ffffff"}}),
        ("DELETE", target, {}),
    ):
        b.request(method, url, 428, **kwargs)
        for invalid in (initial, "garbage", '"' + "9" * 5000 + '"'):
            b.request(method, url, 409, headers={"If-Match": invalid}, **kwargs)
    after = b.request("GET", target, auth=False)
    assert after.json() == measurement and after.headers["etag"] == etag
    assert b.request("GET", path, auth=False).json() == [measurement]
    assert project.get().headers["etag"] == etag


def test_distance_measurement_handles_large_finite_midpoint_and_clears_tint(editor):
    b = editor
    project = b.project()
    payload = {"start": [1.7e308, 0, 0], "end": [1.7e308, 3, 4], "tint": "#abcdef"}
    created = project.mutate("POST", SUFFIX, 201, json=payload).json()
    assert created["distance_m"] == 5
    assert created["midpoint"] == [1.7e308, 1.5, 2]
    assert project.mutate("PATCH", f"{SUFFIX}/{created['id']}", json={"tint": None}).json() == {
        **created,
        "tint": None,
    }


def test_distance_measurements_are_public_reads_with_existing_write_guards(editor):
    b = editor
    project = b.project()
    other = b.project()
    path = project.path + SUFFIX
    foreign = other.path + SUFFIX
    initial = project.get().headers["etag"]
    other_etag = other.get().headers["etag"]
    _, agent = issue(b, "agent")
    _, worker = issue(b, "worker")
    for auth in ({}, worker):
        b.request(
            "POST", path, 401, auth=False, headers={**auth, "If-Match": initial}, json=GEOMETRY
        )
    created = b.request(
        "POST", path, 201, auth=False, headers={**agent, "If-Match": initial}, json=GEOMETRY
    )
    measurement = created.json()
    target = f"{path}/{measurement['id']}"
    etag = created.headers["etag"]
    assert b.request("GET", target, auth=False).json() == measurement
    assert b.request("GET", foreign, auth=False).json() == []
    b.request("GET", f"/api/v1/projects/{uuid4()}{SUFFIX}", 404, auth=False)
    wrong_target = f"{foreign}/{measurement['id']}"
    b.request("GET", wrong_target, 404, auth=False)
    b.request("PATCH", wrong_target, 404, headers={"If-Match": other_etag}, json={"tint": None})
    b.request("DELETE", wrong_target, 404, headers={"If-Match": other_etag})
    for denied in ({}, worker):
        b.request(
            "PATCH",
            target,
            401,
            auth=False,
            headers={**denied, "If-Match": etag},
            json={"tint": None},
        )
        b.request("DELETE", target, 401, auth=False, headers={**denied, "If-Match": etag})
    b.request("DELETE", target, 403, auth=False, headers={**agent, "If-Match": etag})
    assert b.request("GET", target).json() == measurement
    assert project.get().headers["etag"] == etag
    assert other.get().headers["etag"] == other_etag

    other.mutate("POST", SUFFIX, 201, json=GEOMETRY)
    reset = project.mutate("POST", "/reset")
    assert b.request("GET", path).json() == []
    assert b.request("GET", path).headers["etag"] == reset.headers["etag"]
    assert len(b.request("GET", foreign).json()) == 1


def test_distance_measurement_sql_failure_rolls_back_guarded_revision(editor):
    b = editor
    project = b.project()
    created = project.mutate("POST", SUFFIX, 201, json=GEOMETRY)
    etag = created.headers["etag"]
    target = f"{project.path}{SUFFIX}/{created.json()['id']}"
    with closing(sqlite3.connect(b.directory / "db.sqlite3")) as db, db:
        db.execute("""
            CREATE TRIGGER reject_measurement_update AFTER UPDATE ON distance_measurements
            BEGIN SELECT RAISE(FAIL, 'fixture rejects measurement update'); END
        """)
    b.request("PATCH", target, 500, headers={"If-Match": etag}, json={"end": [1, 8, 11]})
    saved = b.request("GET", target)
    assert saved.json() == created.json()
    assert saved.headers["etag"] == etag == project.get().headers["etag"]
    with closing(sqlite3.connect(b.directory / "db.sqlite3")) as db, db:
        db.execute("DROP TRIGGER reject_measurement_update")
    assert (
        b.request("PATCH", target, headers={"If-Match": etag}, json={"end": [1, 8, 11]}).json()[
            "distance_m"
        ]
        == 10
    )


def test_distance_measurement_editor_can_delete(editor):
    b = editor
    project = b.project()
    saved = project.mutate("POST", SUFFIX, 201, json=GEOMETRY)
    target = f"{SUFFIX}/{saved.json()['id']}"
    deleted = project.mutate("DELETE", target, 204)
    assert b.request("GET", project.path + SUFFIX).headers["etag"] == deleted.headers["etag"]
