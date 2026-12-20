"""Exercise reversible comment scene commits through real authenticated loopback HTTP."""

import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier
from uuid import uuid4

import pytest
from test_api_keys import issue
from test_approved_local_agent import as_key, provision  # noqa: F401 - register local key fixture
from test_cli_inference import WORKERS, attempt_path, pair, worker_request
from test_comment_annotations import capture  # noqa: F401 - register screenshot fixture
from test_comment_files import PDF
from test_comment_files import upload as upload_original
from test_library import gaussian_ply, upload
from test_marker_conversions import CONVERT, conversion
from test_pass_inference import manifest, register_pass_worker, stage
from test_pass_jobs import JOBS, definition, pass_
from websockets.sync.client import connect


def publish_library_model_with_two_files(backend):
    job = backend.request(
        "POST",
        JOBS,
        201,
        json={"definition": definition(pass_("model", "generate_3dgs", prompt="A chair"))},
    ).json()
    bearer = pair(backend)
    register_pass_worker(backend, bearer)
    path = attempt_path(job["id"])
    model = path + "/passes/model"
    url = backend.url.replace("http:", "ws:", 1) + WORKERS + "/commands"
    with connect(url, additional_headers=bearer, open_timeout=5) as commands:
        backend.request("POST", f"{JOBS}/{job['id']}/start")
        assert json.loads(commands.recv(timeout=5))["job_id"] == job["id"]
        claim = worker_request(
            backend, bearer, "POST", path + "/claim", json={"claim_id": str(uuid4())}
        )
        attempt = {"attempt_id": claim.json()["attempt_id"]}
        worker_request(backend, bearer, "POST", model + "/start", json=attempt)
        content = gaussian_ply((0, 0, 0), (1, 2, 1))
        primary = stage(backend, bearer, model, attempt, "ply", content)
        alternate = stage(backend, bearer, model, attempt, "ply", content, file_id="alternate")
        body = manifest(attempt, "Two PLYs", primary)
        body["upload_ids"].append(alternate)
        asset = worker_request(backend, bearer, "POST", model + "/publish", json=body).json()
        worker_request(
            backend,
            bearer,
            "POST",
            model + "/complete",
            json={**attempt, "outputs": {"model": [{"asset_id": asset["id"]}]}},
        )
    return backend.request("GET", f"/api/v1/library/{asset['id']}").json()


def thread(project, **fields):
    note = project.mutate(
        "POST",
        "/comment-pins/thread",
        201,
        json={
            "text": "Scene review",
            "position": [0, 0, 0],
            "client_message_id": str(uuid4()),
            **fields,
        },
    ).json()
    return f"/comment-pins/{note['pin']['id']}/thread"


def payload(*operations, text="A scene result"):
    return {"forward": list(operations), "result": {"text": text}}


def create(object_id, **fields):
    return {"op": "create", "object_id": object_id, "data": {"name": "Cube", **fields}}


def primitive(object_id, **fields):
    return create(object_id, primitive={"type": "cube"}, **fields)


def update(object_id, **fields):
    return {"op": "update", "object_id": object_id, "changes": fields}


def delete(object_id):
    return {"op": "delete", "object_id": object_id}


def objects(project):
    return {item["id"]: item for item in project.get("/scene-objects").json()}


def publish(project, path, *ops, text="A scene result"):
    return project.mutate("POST", path + "/commits", 201, json=payload(*ops, text=text))


def restore(project, path, commit, status=200):
    return project.mutate("POST", path + f"/commits/{commit['id']}/restore", status)


def test_publish_ordered_scene_commit_and_scoped_restore_preserves_assets_and_messages(
    editor, request
):
    raw, attachment = request.getfixturevalue("capture")
    first, second = publish_library_model_with_two_files(editor), upload(editor)
    asset = {"asset_id": first["id"], "file_id": "alternate"}
    replacement = {"asset_id": second["id"], "file_id": "main"}
    p = editor.project()
    a = thread(
        p, attachments=[attachment], file_attachments=[upload_original("reference.pdf", PDF)]
    )
    b = thread(p)
    model, mover, distractor, parent = [str(uuid4()) for _ in range(4)]
    base = publish(p, a, create(model, asset=asset), primitive(mover)).json()["commit"]
    tail = publish(
        p,
        a,
        update(model, asset=replacement),
        update(mover, position=[2, 0, 0]),
        update(mover, position=[4, 0, 0]),
        text="Replaced and moved",
    )
    tail_commit, result = tail.json()["commit"], tail.json()["message"]
    assert result["id"] == tail_commit["message_id"]
    assert result["text"] == "Replaced and moved"
    assert result["author_id"] == editor.request("GET", "/api/v1/auth/session").json()["user_id"]
    assert "author_kind" not in result
    assert "file_attachments" not in result
    assert tail_commit["inverse"] == [
        update(mover, position=[2, 0, 0]),
        update(mover, position=[0, 0, 0]),
        update(model, asset=asset),
    ]
    assert tail.headers["etag"] == p.get(a + "/commits").headers["etag"]
    assert int(tail.headers["etag"].strip('"')) == tail_commit["published_revision"]
    assert objects(p)[model]["library_asset_id"] == second["id"]
    assert objects(p)[mover]["position"] == [4, 0, 0]
    outside = publish(
        p,
        b,
        primitive(distractor),
        primitive(parent),
        update(mover, position=[9, 0, 0], name="Unrelated name"),
    ).json()["commit"]
    delete_model = publish(p, a, delete(model)).json()["commit"]
    assert model not in objects(p)
    assert [c["id"] for c in p.get(a + "/commits").json()] == [
        base["id"],
        tail_commit["id"],
        delete_model["id"],
    ]
    p.mutate("POST", a + f"/messages/{result['id']}/annotation", 201, json=attachment)
    before_a, before_b = p.get(a).json(), p.get(b).json()
    (original,) = before_a["messages"][0]["file_attachments"]
    assert editor.request("GET", original["download_url"]).content == PDF
    images = [att["image_url"] for msg in before_a["messages"] for att in msg["attachments"]]
    assert len(images) == 2
    for image in images:
        assert editor.request("GET", image).content == raw
    location = p.path + a + f"/commits/{base['id']}/restore"
    stale = editor.request("POST", location, 409, headers={"If-Match": tail.headers["etag"]})
    assert stale.json()["code"] == "revision_conflict"
    restore(p, b, base, 404)
    undone = restore(p, a, base)
    assert undone.json() == {"discarded_commit_ids": [delete_model["id"], tail_commit["id"]]}
    assert undone.headers["etag"] == p.get().headers["etag"]
    editor.stop()
    editor.start()
    saved = objects(p)
    assert list(saved) == [model, mover, distractor, parent]
    assert saved[model]["library_asset_id"] == first["id"]
    assert saved[model]["library_asset_file_id"] == "alternate"
    assert saved[mover]["position"] == [0, 0, 0]
    assert saved[mover]["name"] == "Unrelated name"
    assert p.get(a + "/commits").json() == [base]
    assert p.get(b + "/commits").json() == [outside]
    assert p.get(a).json() == before_a and p.get(b).json() == before_b
    assert editor.request("GET", original["download_url"]).content == PDF
    for image in images:
        assert editor.request("GET", image).content == raw
    for a_saved in (first, second):
        assert editor.request("GET", f"/api/v1/library/{a_saved['id']}").json() == a_saved
    restore(p, a, tail_commit, 404)
    unchanged = restore(p, a, base)
    assert unchanged.json() == {"discarded_commit_ids": []}
    assert unchanged.headers["etag"] == undone.headers["etag"]


def test_prepared_posts_share_no_pointer_and_stale_request_is_atomic(editor):
    p = editor.project()
    path = thread(p) + "/commits"
    ids = [str(uuid4()), str(uuid4())]
    prepared = [payload(primitive(object_id)) for object_id in ids]
    etag = p.get().headers["etag"]
    barrier = Barrier(2)

    def attempt(data):
        barrier.wait(timeout=5)
        return editor.client.post(
            p.path + path,
            headers={"If-Match": etag, "Authorization": f"Bearer {editor.token}"},
            json=data,
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(attempt, prepared))
    assert sorted(r.status_code for r in responses) == [201, 409]
    lost = next(i for i, r in enumerate(responses) if r.status_code == 409)
    assert responses[lost].json()["code"] == "revision_conflict"
    assert list(objects(p)) == [ids[1 - lost]]
    accepted = responses[1 - lost].json()["commit"]
    second = p.mutate("POST", path, 201, json=prepared[lost]).json()["commit"]
    assert p.get(path).json() == [accepted, second]
    assert len(p.get(path.removesuffix("/commits")).json()["messages"]) == 3


def test_failed_publish_and_failed_inverse_roll_back_preceding_operations(editor):
    p = editor.project()
    a, b = thread(p), thread(p)
    target, survivor, missing = [str(uuid4()) for _ in range(3)]
    base = publish(p, a, primitive(target), primitive(survivor)).json()["commit"]
    before = p.get().headers["etag"]
    rejected = p.mutate(
        "POST",
        a + "/commits",
        409,
        json=payload(
            update(survivor, position=[5, 0, 0]),
            update(missing, name="Missing"),
        ),
    )
    assert rejected.json()["code"] == "reference_conflict"
    assert "forward[1]" in rejected.json()["detail"]
    assert missing in rejected.json()["detail"]
    assert p.get().headers["etag"] == before
    assert objects(p)[survivor]["position"] == [0, 0, 0]
    assert p.get(a + "/commits").json() == [base]
    tail = publish(
        p, a, update(target, name="Renamed"), update(survivor, position=[7, 0, 0])
    ).json()["commit"]
    publish(p, b, delete(target))
    before = p.get().headers["etag"]
    messages = p.get(a).json()
    bad = restore(p, a, base, 409).json()
    assert bad["code"] == "reference_conflict"
    assert f"{tail['id']} inverse[1]" in bad["detail"] and target in bad["detail"]
    assert objects(p)[survivor]["position"] == [7, 0, 0]
    assert p.get().headers["etag"] == before
    assert p.get(a).json() == messages
    assert p.get(a + "/commits").json() == [base, tail]

    c = thread(p)
    model = str(uuid4())
    first, second = [upload(editor) for _ in range(2)]
    old = {"asset_id": first["id"], "file_id": "main"}
    new = {"asset_id": second["id"], "file_id": "main"}
    c_base = publish(p, c, create(model, asset=old)).json()["commit"]
    c_tail = publish(p, c, update(model, asset=new)).json()["commit"]
    editor.request("DELETE", f"/api/v1/library/{first['id']}", 204)
    before = p.get().headers["etag"]
    blocked = restore(p, c, c_base, 409).json()
    assert blocked["code"] == "reference_conflict"
    assert f"{c_tail['id']} inverse[0]" in blocked["detail"]
    assert first["id"] in blocked["detail"]
    assert objects(p)[model]["library_asset_id"] == second["id"]
    assert p.get(c + "/commits").json() == [c_base, c_tail]
    assert p.get().headers["etag"] == before


def test_message_write_failure_rolls_back_scene_commit_and_revision(editor):
    p = editor.project()
    a = thread(p)
    new_id = str(uuid4())
    before = p.get(a).json()
    etag = p.get().headers["etag"]
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("""
            CREATE TRIGGER reject_test_commit_message BEFORE INSERT ON comment_messages
            BEGIN SELECT RAISE(ABORT, 'fixture rejects message'); END
        """)
    failure = p.mutate("POST", a + "/commits", 500, json=payload(primitive(new_id)))
    assert "fixture rejects message" not in failure.text
    assert objects(p) == {}
    assert p.get().headers["etag"] == etag
    assert p.get(a).json() == before
    assert p.get(a + "/commits").json() == []
    with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
        db.execute("DROP TRIGGER reject_test_commit_message")
    publish(p, a, primitive(new_id))
    assert new_id in objects(p)


@pytest.mark.parametrize("delete_with_commit", [False, True])
def test_deleted_placement_id_cannot_be_repurposed_across_threads(editor, delete_with_commit):
    p, foreign = editor.project(), editor.project()
    a, b = thread(p), thread(p)
    other = thread(foreign)
    original = p.mutate("POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}).json()
    oid, witness = original["id"], str(uuid4())
    a_base = publish(p, a, primitive(witness)).json()["commit"]
    a_tail = publish(p, a, update(oid, name="Reviewed name")).json()["commit"]
    b_base = publish(p, b, update(witness, name="Keep me")).json()["commit"]
    if delete_with_commit:
        b_tail = publish(p, b, delete(oid)).json()["commit"]
    else:
        p.mutate("DELETE", f"/scene-objects/{oid}", 204)

    before = p.get().headers["etag"]
    before_thread, before_history = p.get(b).json(), p.get(b + "/commits").json()
    conflict = p.mutate(
        "POST",
        b + "/commits",
        409,
        json=payload(update(witness, name="Roll back"), primitive(oid, name="Different object")),
    ).json()
    assert conflict["code"] == "reference_conflict"
    assert "forward[1]" in conflict["detail"] and oid in conflict["detail"]
    assert p.get().headers["etag"] == before
    assert p.get(b).json() == before_thread and p.get(b + "/commits").json() == before_history
    assert list(objects(p)) == [witness] and objects(p)[witness]["name"] == "Keep me"
    assert restore(p, a, a_base, 409).json()["code"] == "reference_conflict"
    assert p.get(a + "/commits").json() == [a_base, a_tail]

    foreign_tag = foreign.get().headers["etag"]
    conflict = foreign.mutate("POST", other + "/commits", 409, json=payload(primitive(oid))).json()
    assert conflict["code"] == "reference_conflict" and oid in conflict["detail"]
    assert foreign.get().headers["etag"] == foreign_tag
    assert objects(foreign) == {} and foreign.get(other + "/commits").json() == []

    if delete_with_commit:
        assert restore(p, b, b_base).json() == {"discarded_commit_ids": [b_tail["id"]]}
        assert objects(p)[oid]["name"] == "Reviewed name"
        assert restore(p, a, a_base).json() == {"discarded_commit_ids": [a_tail["id"]]}
        assert objects(p)[oid] == original


def test_placement_identity_survives_reset_and_loss_of_history(editor):
    p = editor.project()
    a = thread(p)
    oid = str(uuid4())
    publish(p, a, primitive(oid))
    p.mutate("POST", "/reset")
    assert objects(p) == {}
    editor.request("GET", p.path + a + "/commits", 404)
    editor.stop()
    editor.start()
    b = thread(p)
    conflict = p.mutate("POST", b + "/commits", 409, json=payload(primitive(oid))).json()
    assert conflict["code"] == "reference_conflict"
    assert oid in conflict["detail"]
    assert objects(p) == {} and p.get(b + "/commits").json() == []


@pytest.fixture
def archive_only_thread(editor):
    def seed(project, object_id):
        base = [1, 2, 3]
        anchor = project.mutate(
            "POST", "/anchors", 201, json={"label": "Archive anchor", "surface_position": base}
        ).json()
        marker = anchor["id"]
        # Older conversions stored the whole thread in the archive and had no pin row.
        snapshot = {
            "base": base,
            "status": "not_in_progress",
            "messages": [
                {
                    "id": marker,
                    "text": "Archived note",
                    "created_at": 10,
                    "edited_at": None,
                    "is_solution": False,
                }
            ],
        }
        with closing(sqlite3.connect(editor.directory / "db.sqlite3")) as db, db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute(
                "INSERT INTO archived_comment_threads (anchor_id,scene_object_id,snapshot) "
                "VALUES (?,?,?)",
                (marker, object_id, json.dumps(snapshot)),
            )
            assert (
                db.execute(
                    "SELECT id FROM comment_pins WHERE scene_object_id=?", (object_id,)
                ).fetchall()
                == []
            )
        return marker

    return seed


@pytest.mark.parametrize("inverse", [False, True])
def test_scene_commit_delete_preserves_archive_only_association(
    editor, archive_only_thread, inverse
):
    p = editor.project()
    a = thread(p)
    oid, witness = str(uuid4()), str(uuid4())
    base = publish(p, a, primitive(witness)).json()["commit"]
    # Undo the witness rename first, so an inverse failure must roll that back too.
    tail = publish(p, a, primitive(oid), update(witness, name="Review")).json()["commit"]
    marker = archive_only_thread(p, oid)
    before = p.get().headers["etag"]
    before_scene, before_thread = objects(p), p.get(a).json()
    if inverse:
        conflict = restore(p, a, base, 409).json()
        assert f"{tail['id']} inverse[1]" in conflict["detail"]
    else:
        conflict = p.mutate(
            "POST",
            a + "/commits",
            409,
            json=payload(update(witness, name="Roll back"), delete(oid)),
        ).json()
        assert "forward[1]" in conflict["detail"]
    assert conflict["code"] == "reference_conflict" and oid in conflict["detail"]
    assert p.get().headers["etag"] == before
    assert objects(p) == before_scene and p.get(a).json() == before_thread
    assert p.get(a + "/commits").json() == [base, tail]
    collapsed = p.mutate("POST", CONVERT, json=conversion(marker)).json()["marker"]
    assert collapsed["scene_object_id"] == oid and collapsed["text"] == "Archived note"


def test_permissions_scope_and_nonreversible_operations(editor, request):
    provision_key = request.getfixturevalue("provision")
    p, foreign = editor.project(), editor.project()
    a, other = thread(p), thread(foreign)
    route = a + "/commits"
    tag = p.get().headers["etag"]
    oid = str(uuid4())
    body = payload(primitive(oid))
    editor.request("POST", p.path + route, 401, auth=False, json=body)
    for role in ("agent", "worker"):
        _, bearer = issue(editor, role)
        as_key(editor, bearer, "GET", p.path + route, 401)
    editor.request("GET", p.path + other + "/commits", 404)
    editor.request("POST", p.path + route, 428, json=body)
    p.mutate("POST", route, 422, json={**body, "inverse": []})
    p.mutate("POST", route, 422, json=payload(update(oid, undeclared=1)))
    plain = provision_key(approved=False)
    posted = as_key(editor, plain, "POST", p.path + route, 201, etag=tag, json=body).json()
    assert posted["message"]["author_kind"] == "local_agent"
    assert (
        posted["message"]["author_id"]
        == editor.request("GET", "/api/v1/auth/session").json()["user_id"]
    )
    assert posted["commit"]["message_id"] == posted["message"]["id"]
    assert as_key(editor, plain, "GET", p.path + route).json() == [posted["commit"]]
    tag = p.get().headers["etag"]
    as_key(editor, plain, "POST", p.path + route, 403, etag=tag, json=payload(delete(oid)))
    as_key(
        editor, plain, "POST", p.path + route + f"/{posted['commit']['id']}/restore", 403, etag=tag
    )
    assert p.get().headers["etag"] == tag
    thread(p, scene_object_id=oid)
    p.mutate("POST", route, 409, json=payload(delete(oid)))
    assert oid in objects(p)
    p.mutate("DELETE", a + f"/messages/{posted['message']['id']}", 409)
    p.mutate("DELETE", a.removesuffix("/thread"), 204)
    assert oid in objects(p)
    editor.request("GET", p.path + route, 404)

    c = thread(p)
    parent, child, lamp = [str(uuid4()) for _ in range(3)]
    light = {"type": "point", "color": "#ffffff", "intensity": 2.0, "cast_shadow": True}
    c_base = publish(
        p,
        c,
        primitive(parent),
        primitive(child, parent_id=parent),
        create(lamp, light=light),
    ).json()["commit"]
    p.mutate("POST", c + "/commits", 409, json=payload(update(parent, parent_id=child)))
    p.mutate("POST", c + "/commits", 409, json=payload(delete(parent)))
    p.mutate("POST", c + "/commits", 409, json=payload(update(lamp, scale=[2, 2, 2])))
    approved = provision_key(approved=True)
    tag = p.get().headers["etag"]
    c_tail = as_key(
        editor,
        approved,
        "POST",
        p.path + c + "/commits",
        201,
        etag=tag,
        json=payload(
            update(lamp, light={**light, "intensity": 3.0}, position=[1, 0, 0]),
            delete(child),
            delete(parent),
        ),
    ).json()["commit"]
    assert objects(p)[lamp]["light"]["intensity"] == 3.0
    tag = p.get().headers["etag"]
    undone = as_key(
        editor,
        approved,
        "POST",
        p.path + c + f"/commits/{c_base['id']}/restore",
        200,
        etag=tag,
    )
    assert undone.json() == {"discarded_commit_ids": [c_tail["id"]]}
    after = objects(p)
    assert after[child]["parent_id"] == parent
    assert after[lamp]["light"] == light and after[lamp]["position"] == [0, 0, 0]
    p.mutate("POST", "/reset")
    editor.request("GET", p.path + c + "/commits", 404)
