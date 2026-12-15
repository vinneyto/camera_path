"""Project comments persist independently from model instances and anchors."""


def test_comment_pin_permissions_persistence_and_deletion(editor):
    project = editor.project()
    other = editor.project()
    box = project.mutate(
        "POST", "/scene-objects", 201, json={"primitive": '{"type":"cube"}'}
    ).json()
    path = project.path + "/comment-pins"
    data = {"position": [0.5, 0.25, -1], "text": "  <b>Plain text</b>  "}
    assert editor.request("GET", path, auth=False).json() == []
    editor.request("POST", path, 401, auth=False, json=data)
    editor.request("POST", path, 428, json=data)
    project.mutate("POST", "/comment-pins", 422, json={**data, "text": " "})
    old_etag = project.get().headers["etag"]
    pin = project.mutate("POST", "/comment-pins", 201, json=data).json()
    assert pin == {
        "id": pin["id"],
        "position": data["position"],
        "text": "<b>Plain text</b>",
        "scene_object_id": None,
        "status": "not_in_progress",
    }
    assert project.get("/anchors").json() == []

    suffix = f"/comment-pins/{pin['id']}"
    editor.request("PATCH", project.path + suffix, 401, auth=False, json={"text": "Changed"})
    editor.request("DELETE", project.path + suffix, 401, auth=False)
    editor.request(
        "PATCH", project.path + suffix, 409, headers={"If-Match": old_etag}, json={"text": "Stale"}
    )
    other.mutate("PATCH", suffix, 404, json={"text": "Other project"})
    other.mutate("DELETE", suffix, 404)
    assert other.get("/comment-pins").json() == []

    project.mutate("PUT", suffix + "/thread/workflow", json={"status": "in_progress"})
    note = project.mutate("PATCH", suffix, json={"text": "Edited"}).json()
    assert note["status"] == "in_progress"
    editor.stop()
    editor.start()
    listing = editor.request("GET", path, auth=False)
    assert listing.json() == [note]
    assert listing.headers["etag"] == project.get().headers["etag"]
    assert project.get(suffix + "/thread").json()["pin"] == note
    project.mutate("DELETE", suffix, 204)
    assert project.get("/comment-pins").json() == []
    assert project.get("/scene-objects").json() == [box]
    assert project.get("/anchors").json() == []
