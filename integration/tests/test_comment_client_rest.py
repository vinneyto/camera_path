"""Comment client writes through the canonical routes and real loopback HTTP."""

import test_approved_local_agent
import test_comment_annotations
from test_approved_local_agent import as_key
from test_comment_threads import CREATE, PINS, note, pin_thread

provision = test_approved_local_agent.provision
capture = test_comment_annotations.capture


def test_comment_client_pin_placement_and_credential_bound_replay(editor, provision):
    project, other = editor.project(), editor.project()
    primitive = {"primitive": '{"type":"cube"}'}
    box = project.mutate("POST", "/scene-objects", 201, json=primitive).json()["id"]
    foreign_box = other.mutate("POST", "/scene-objects", 201, json=primitive).json()["id"]
    key = provision(approved=False)
    initial = project.get().headers["etag"]
    first = note("Client note", position=[1, 0, 0])
    as_key(
        editor,
        key,
        "POST",
        project.path + CREATE,
        422,
        etag=initial,
        json={**first, "author_id": "forged"},
    )
    added = as_key(editor, key, "POST", project.path + CREATE, 201, etag=initial, json=first)
    pin = added.json()["pin"]
    root_id = added.json()["message"]["id"]
    assert added.json()["message"]["author_kind"] == "local_agent"
    assert (
        added.json()["message"]["author_id"]
        == editor.request("GET", "/api/v1/auth/session").json()["user_id"]
    )
    suffix = f"{PINS}/{pin['id']}"
    path = project.path + suffix
    tag = added.headers["etag"]
    as_key(editor, key, "PATCH", path, 428, json={"position": [3, 0, 0]})
    as_key(editor, key, "PATCH", path, 409, etag=initial, json={"position": [3, 0, 0]})
    as_key(
        editor,
        key,
        "PATCH",
        path,
        409,
        etag=tag,
        json={"position": [3, 0, 0], "scene_object_id": foreign_box},
    )
    for invalid in ({}, {"position": None}, {"text": None}, {"author_id": "forged"}):
        as_key(editor, key, "PATCH", path, 422, etag=tag, json=invalid)
    assert project.get().headers["etag"] == tag
    assert project.get(suffix + "/thread").json()["pin"] == pin
    moved = as_key(
        editor, key, "PATCH", path, etag=tag, json={"position": [3, 4, 5], "scene_object_id": box}
    )
    assert moved.json() == {**pin, "position": [3, 4, 5], "scene_object_id": box}
    new_tag = moved.headers["etag"]
    as_key(editor, key, "DELETE", path, 403, etag=new_tag)
    for etag in (initial, new_tag):
        replay = as_key(editor, key, "POST", project.path + CREATE, 201, etag=etag, json=first)
        assert replay.headers["etag"] == new_tag
        assert replay.json()["message"]["id"] == root_id
        assert replay.json()["pin"] == moved.json()
    editor.request("POST", project.path + CREATE, 409, headers={"If-Match": initial}, json=first)
    cleared = project.mutate("PATCH", suffix, json={"scene_object_id": None})
    assert cleared.json() == {**moved.json(), "scene_object_id": None}
    assert project.get(suffix + "/thread").json()["messages"] == [added.json()["message"]]


def test_comment_message_edit_attachment_scope_grants_and_delete_replay(editor, provision, capture):
    png, annotation = capture
    project, other = editor.project(), editor.project()
    first = project.mutate("POST", CREATE, 201, json=note("Public note", position=[0, 0, 0]))
    pin = first.json()["pin"]["id"]
    root_id = first.json()["message"]["id"]
    thread = pin_thread(pin)
    sibling = project.mutate("POST", CREATE, 201, json=note("Sibling", position=[1, 0, 0]))
    wrong_thread = pin_thread(sibling.json()["pin"]["id"])
    key = provision(approved=False)
    request_data = note("Private reply")
    before_append = sibling.headers["etag"]
    appended = as_key(
        editor, key, "POST", project.path + thread, 201, etag=before_append, json=request_data
    )
    reply = appended.json()["message"]
    message = f"{thread}/messages/{reply['id']}"
    message_path = project.path + message
    root_message = f"{thread}/messages/{root_id}"
    image = message + "/annotation"
    image_path = project.path + image
    reviewed = appended.headers["etag"]
    wrong_message = f"{wrong_thread}/messages/{reply['id']}"
    as_key(editor, key, "PATCH", message_path, 428, json={"text": "missing revision"})
    as_key(editor, key, "PATCH", message_path, 409, etag=before_append, json={"text": "stale"})
    as_key(
        editor,
        key,
        "PATCH",
        message_path,
        422,
        etag=reviewed,
        json={"text": "not saved", "author_id": "forged"},
    )
    project.mutate("PATCH", wrong_message, 404, json={"text": "wrong thread"})
    other.mutate("PATCH", message, 404, json={"text": "wrong project"})
    project.mutate("POST", wrong_message + "/annotation", 404, json=annotation)
    other.mutate("POST", image, 404, json=annotation)
    assert project.get().headers["etag"] == reviewed
    edited = as_key(editor, key, "PATCH", message_path, etag=reviewed, json={"text": "Edited"})
    edited_message = edited.json()["message"]
    assert edited_message == {**reply, "text": "Edited", "edited_at": edited_message["edited_at"]}
    assert edited_message["edited_at"] is not None
    assert edited.json()["pin"] == first.json()["pin"]
    assert edited.headers["cache-control"] == "private, no-store"
    assert project.get(thread).json()["messages"][-1] == edited_message

    project.mutate("DELETE", root_message, 409)
    edited_root = project.mutate("PATCH", root_message, json={"text": "New public note"})
    assert edited_root.json()["message"]["id"] == root_id
    assert edited_root.json()["pin"]["text"] == "New public note"
    root_tag = edited_root.headers["etag"]
    as_key(editor, key, "POST", image_path, 409, etag=reviewed, json=annotation)
    as_key(editor, key, "POST", image_path, 422, etag=root_tag, json={"library_asset_id": "id"})
    saved = as_key(editor, key, "POST", image_path, 201, etag=root_tag, json=annotation)
    (screenshot,) = saved.json()["message"]["attachments"]
    assert screenshot["kind"] == "screenshot"
    assert saved.json()["message"]["id"] == reply["id"]
    assert screenshot["image_url"] == image_path
    assert as_key(editor, key, "GET", image_path).content == png
    editor.request("GET", image_path, 401, auth=False)
    as_key(editor, key, "GET", other.path + image, 404)
    as_key(editor, key, "GET", project.path + wrong_message + "/annotation", 404)
    tag = saved.headers["etag"]
    as_key(editor, key, "POST", image_path, 409, etag=tag, json=annotation)
    as_key(editor, key, "DELETE", image_path, 403, etag=tag)
    as_key(editor, key, "DELETE", message_path, 403, etag=tag)
    assert project.get().headers["etag"] == tag

    removed = project.mutate("DELETE", image, 204)
    assert removed.headers["etag"] != tag
    assert project.get(thread).json()["messages"][-1] == edited_message
    editor.request("GET", image_path, 404)
    editor.request("GET", screenshot["thumbnail_url"], 404)
    editor.request("GET", "/api/v1/library/" + screenshot["library_asset_id"], 404)
    replay = as_key(
        editor, key, "POST", project.path + thread, 201, etag=before_append, json=request_data
    )
    assert replay.headers["etag"] == removed.headers["etag"]
    assert replay.json()["message"] == edited_message

    approved = provision(approved=True)
    restored = project.mutate("POST", image, 201, json=annotation)
    new_asset = restored.json()["message"]["attachments"][0]["library_asset_id"]
    assert new_asset != screenshot["library_asset_id"]
    as_key(editor, approved, "DELETE", message_path, 409, etag=tag)
    gone = as_key(editor, approved, "DELETE", message_path, 204, etag=restored.headers["etag"])
    assert project.get(thread).headers["etag"] == gone.headers["etag"]
    assert project.get(thread).json()["messages"] == [edited_root.json()["message"]]
    as_key(editor, approved, "GET", image_path, 404)
    editor.request("GET", "/api/v1/library/" + new_asset, 404)
    # The rotated key cannot use the old key's receipt, and the deleted ID stays gone.
    as_key(editor, key, "POST", project.path + thread, 401, etag=before_append, json=request_data)
    as_key(
        editor,
        approved,
        "POST",
        project.path + thread,
        409,
        etag=gone.headers["etag"],
        json=request_data,
    )
    editor_owned = note("Ordinary message to delete")
    editor_post = project.mutate("POST", thread, 201, json=editor_owned)
    project.mutate("DELETE", f"{thread}/messages/{editor_post.json()['message']['id']}", 204)
    editor.request(
        "POST",
        project.path + thread,
        404,
        headers={"If-Match": gone.headers["etag"]},
        json=editor_owned,
    )
    assert project.get(thread).json()["messages"] == [edited_root.json()["message"]]
    solved = project.mutate("PUT", thread + "/workflow", json={"status": "done", "solution": "Fix"})
    solution = project.get(thread).json()["messages"][-1]
    assert solution["is_solution"] and solution["author_id"] == first.json()["message"]["author_id"]
    assert solved.json()["status"] == "done"
    project.mutate("DELETE", f"{thread}/messages/{solution['id']}", 204)
    assert project.get(thread).json()["pin"]["status"] == "not_in_progress"
