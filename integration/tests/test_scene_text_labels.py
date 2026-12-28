import json
import sqlite3
from contextlib import closing
from uuid import UUID, uuid4

from test_agent_cli import cli
from test_api_keys import issue
from test_distance_measurements import assert_revision_event

SUFFIX = "/scene-text-labels"
TEXT = "Long authored label with two lines — exactly as saved.\r\nSecond line."
CREATE = {"position": [1, 2, 3], "text": TEXT}


def test_scene_text_label_agent_lifecycle(editor):
    b = editor
    project = b.project("Standalone text labels")
    revision = project.get().headers["etag"]
    path = project.path + SUFFIX
    key_file = b.directory / "agent" / "agent.key"
    config = b.directory / "scene-label-agent.toml"
    config.write_text(f'api_url = "{b.url}"\nkey_file = "{key_file}"\n')
    _, agent = issue(b, "agent", allow_destructive=True)
    key_file.parent.mkdir(mode=0o700)
    key_file.write_text(agent["Authorization"].removeprefix("Bearer "))
    key_file.chmod(0o600)
    body = b.directory / "label.json"

    def run(operation, *flags, data=None):
        if data is not None:
            body.write_text(json.dumps(data))
            flags = (*flags, "--json", str(body))
        result = cli(b, config, operation, "--project-id", project.id, *flags, "--with-etag")
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    empty = b.request("GET", path, auth=False)
    assert empty.json() == [] and empty.headers["etag"] == revision
    with b.client.stream("GET", project.path + "/events") as stream:
        lines = stream.iter_lines()
        assert_revision_event(lines, revision)
        saved = run("createSceneTextLabel", "--if-match", revision, data=CREATE)
        label = saved["data"]
        assert str(UUID(label["id"])) == label["id"]
        assert label == {
            "id": label["id"],
            "project_id": project.id,
            **CREATE,
            "line_mode": "single-line",
            "format": "plain",
            "width_px": None,
            "max_height_px": None,
        }
        assert_revision_event(lines, saved["etag"])
        item = ("--label-id", label["id"])
        assert run("getSceneTextLabel", *item) == saved
        assert run("listSceneTextLabels") == {"data": [label], "etag": saved["etag"]}

        layout = {
            "line_mode": "multiline",
            "format": "markdown",
            "width_px": 180,
            "max_height_px": 64,
        }
        updated = run("updateSceneTextLabel", *item, "--if-match", saved["etag"], data=layout)
        assert updated["data"] == {**label, **layout}
        assert_revision_event(lines, updated["etag"])
        changes = {
            "text": "Moved **label**",
            "position": [0.0, -3.25, 4],
            "width_px": None,
            "max_height_px": None,
        }
        moved = run("updateSceneTextLabel", *item, "--if-match", updated["etag"], data=changes)
        assert moved["data"] == {**updated["data"], **changes}
        assert_revision_event(lines, moved["etag"])
        signed_zero = run(
            "updateSceneTextLabel",
            *item,
            "--if-match",
            moved["etag"],
            data={"position": [-0.0, -3.25, 4]},
        )
        assert json.dumps(signed_zero["data"]["position"]) == "[-0.0, -3.25, 4.0]"
        assert_revision_event(lines, signed_zero["etag"])

    target = f"{path}/{label['id']}"
    b.stop()
    b.start()
    guest = b.request("GET", target, auth=False)
    assert guest.headers["etag"] == signed_zero["etag"]
    assert json.dumps(guest.json()) == json.dumps(signed_zero["data"])
    listed = b.request("GET", path, auth=False)
    assert listed.headers["etag"] == signed_zero["etag"]
    assert json.dumps(listed.json()) == json.dumps([signed_zero["data"]])
    deleted = run("deleteSceneTextLabel", *item, "--if-match", signed_zero["etag"])
    assert deleted["data"] is None
    assert run("listSceneTextLabels") == {"data": [], "etag": deleted["etag"]}
    b.request("GET", target, 404, auth=False)


def test_scene_text_label_validation_scope_and_project_lifetime(editor):
    b = editor
    project, other = b.project(), b.project()
    path, other_path = project.path + SUFFIX, other.path + SUFFIX
    initial, other_etag = project.get().headers["etag"], other.get().headers["etag"]
    _, agent = issue(b, "agent")
    _, worker = issue(b, "worker")
    for auth in ({}, worker):
        b.request("POST", path, 401, auth=False, headers={**auth, "If-Match": initial}, json=CREATE)
    saved = project.mutate("POST", SUFFIX, 201, json=CREATE)
    label = saved.json()
    target = f"{path}/{label['id']}"
    foreign = f"{other_path}/{label['id']}"
    b.request("GET", foreign, 404, auth=False)
    b.request("GET", f"/api/v1/projects/{uuid4()}{SUFFIX}", 404, auth=False)
    b.request("PATCH", foreign, 404, headers={"If-Match": other_etag}, json={"text": "Foreign"})
    b.request("DELETE", foreign, 404, headers={"If-Match": other_etag})
    assert other.get().headers["etag"] == other_etag

    distance = project.mutate(
        "POST", "/distance-measurements", 201, json={"start": [0, 0, 0], "end": [1, 0, 0]}
    )
    revision = distance.headers["etag"]
    match = {"If-Match": revision}
    for auth in ({}, worker):
        headers = {**auth, **match}
        b.request("PATCH", target, 401, auth=False, headers=headers, json={"text": "No"})
        b.request("DELETE", target, 401, auth=False, headers=headers)
    b.request("DELETE", target, 403, auth=False, headers={**agent, **match})
    for method, url, kwargs in (
        ("POST", path, {"json": CREATE}),
        ("PATCH", target, {"json": {"line_mode": "multiline"}}),
        ("DELETE", target, {}),
    ):
        b.request(method, url, 428, **kwargs)
        b.request(method, url, 409, headers={"If-Match": saved.headers["etag"]}, **kwargs)
    for invalid in (
        {"position": [1, 2]},
        {"position": [1, 2, 3, 4]},
        {"position": [True, 2, 3]},
        {"position": ["1", 2, 3]},
        {"position": [10**350, 2, 3]},
        {"position": [1e9 + 1, 2, 3]},
        {"position": None},
        {"text": None},
        {"text": ""},
        {"text": " \n "},
        {"text": "A" * 8193},
        {"text": "A\x00B"},
        {"line_mode": "auto"},
        {"line_mode": None},
        {"format": "html"},
        {"format": None},
        {"width_px": 47},
        {"width_px": 1025},
        {"width_px": 48.5},
        {"width_px": "64"},
        {"max_height_px": 31},
        {"max_height_px": 769},
        {"max_height_px": True},
        {"project_id": other.id},
        {"anchor": [0, 0, 0]},
    ):
        b.request("POST", path, 422, headers=match, json={**CREATE, **invalid})
        b.request("PATCH", target, 422, headers=match, json=invalid)
    b.request("PATCH", target, 422, headers=match, json={})
    for token in ("1e500", "NaN", "Infinity", "-Infinity"):
        b.request(
            "PATCH",
            target,
            422,
            headers={**match, "Content-Type": "application/json"},
            content=f'{{"position":[{token},0,0]}}',
        )
    invalid_unicode = r'{"text":"\ud800"}'
    b.request(
        "PATCH",
        target,
        422,
        headers={**match, "Content-Type": "application/json"},
        content=invalid_unicode,
    )
    read = b.request("GET", path, auth=False)
    assert read.json() == [label] and read.headers["etag"] == revision
    assert project.get().headers["etag"] == revision
    assert b.request("GET", project.path + "/distance-measurements").json() == [distance.json()]

    second = project.mutate(
        "POST", SUFFIX, 201, json={**CREATE, "width_px": 48, "max_height_px": 768}
    ).json()
    ordered = b.request("GET", path, auth=False).json()
    assert ordered == sorted([label, second], key=lambda row: row["id"])
    other_label = other.mutate("POST", SUFFIX, 201, json=CREATE).json()
    second_suffix = f"{SUFFIX}/{second['id']}"
    before_update = project.get().headers["etag"]
    with closing(sqlite3.connect(b.directory / "db.sqlite3")) as db, db:
        db.execute("""
            CREATE TRIGGER reject_label_update AFTER UPDATE ON scene_text_labels
            BEGIN SELECT RAISE(FAIL, 'fixture rejects label update'); END
        """)
    b.request(
        "PATCH",
        project.path + second_suffix,
        500,
        headers={"If-Match": before_update, "Connection": "close"},
        json={"text": "Rolled back", "line_mode": "multiline"},
    )
    after_failure = b.request("GET", path, auth=False)
    assert after_failure.json() == ordered and after_failure.headers["etag"] == before_update
    assert project.get().headers["etag"] == before_update
    with closing(sqlite3.connect(b.directory / "db.sqlite3")) as db, db:
        db.execute("DROP TRIGGER reject_label_update")
    changed = project.mutate("PATCH", second_suffix, json={"line_mode": "multiline"})
    assert changed.json() == {**second, "line_mode": "multiline"}
    deleted = project.mutate("DELETE", second_suffix, 204)
    assert b.request("GET", path, auth=False).headers["etag"] == deleted.headers["etag"]
    assert b.request("GET", path, auth=False).json() == [label]
    reset = project.mutate("POST", "/reset")
    empty = b.request("GET", path, auth=False)
    assert empty.json() == [] and empty.headers["etag"] == reset.headers["etag"]
    assert b.request("GET", other_path, auth=False).json() == [other_label]
    cascaded = project.mutate("POST", SUFFIX, 201, json=CREATE).json()
    project.mutate("DELETE", "", 204)
    b.request("GET", path, 404, auth=False)
    with closing(sqlite3.connect(b.directory / "db.sqlite3")) as db:
        assert db.execute("SELECT id FROM scene_text_labels ORDER BY id").fetchall() == [
            (other_label["id"],)
        ]
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert cascaded["id"] != other_label["id"]
