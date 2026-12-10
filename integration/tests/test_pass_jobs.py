"""Drive a pass-based job through the public REST API with fixture artifacts."""

import pytest
from test_chat_assets import PNG
from test_library import upload

JOBS = "/api/v1/jobs"


def pass_(id_, type_, **input_):
    return {"id": id_, "type": type_, "input": input_}


def definition(*passes):
    return {"schema_version": 1, "passes": list(passes)}


def ref(value):
    return {"$ref": value}


def test_job_lifecycle_and_asset_bindings(editor):
    b = editor
    image = upload(b, PNG, "png")
    model = upload(b)
    draft = b.request("POST", JOBS, 201, json={"definition": definition()}).json()
    job = f"{JOBS}/{draft['id']}"
    b.request("POST", job + "/start", 422)
    plan = definition(
        pass_("source", "generate_image", prompt="A chair"),
        pass_("chair", "generate_3dgs", image=ref("source.image")),
    )
    edited = b.request("PUT", job + "/definition", json=plan).json()
    assert edited["definition"] == plan
    assert [v["status"] for v in edited["execution"]["passes"].values()] == ["pending"] * 2
    assert b.request("POST", job + "/start").json()["status"] == "queued"
    b.request("PUT", job + "/definition", 409, json=plan)
    b.request("POST", job + "/passes/chair/start", 409)

    source = job + "/passes/source"
    b.request("POST", source + "/start")
    assert b.request("POST", job + "/stop").json()["status"] == "stopping"
    b.request("POST", source + "/complete", 422, json={"outputs": {"image": []}})
    b.request(
        "POST",
        source + "/complete",
        422,
        json={"outputs": {"image": [{"asset_id": model["id"]}]}},
    )
    b.request(
        "POST",
        source + "/complete",
        422,
        json={"outputs": {"image": [{"asset_id": image["id"], "file_id": "missing"}]}},
    )
    bindings = {"image": [{"asset_id": image["id"]}]}
    stopped = b.request("POST", source + "/complete", json={"outputs": bindings}).json()
    assert stopped["status"] == "stopped"
    assert stopped["execution"]["asset_bindings"]["source"]["image"][0]["asset_id"] == image["id"]
    assert stopped["execution"]["passes"]["source"]["status"] == "succeeded"
    assert stopped["execution"]["passes"]["chair"]["status"] == "pending"
    assert b.request("POST", source + "/complete", json={"outputs": bindings}).json() == stopped
    b.request("POST", source + "/complete", 409, json={"outputs": {"image": []}})

    b.stop()
    b.start()
    assert b.request("GET", job).json() == stopped
    b.request("POST", job + "/start")
    b.request("POST", job + "/passes/chair/start")
    complete = b.request(
        "POST",
        job + "/passes/chair/complete",
        json={"outputs": {"model": [{"asset_id": model["id"], "file_id": "main"}]}},
    ).json()
    assert complete["status"] == "succeeded"
    assert complete["execution"]["passes"]["chair"]["status"] == "succeeded"
    assert [asset["id"] for asset in complete["assets"]] == [image["id"], model["id"]]
    assert b.request("GET", JOBS).json()[0]["asset_count"] == 2


def test_failed_pass_preserves_earlier_assets(editor):
    b = editor
    image = upload(b, PNG, "png")
    plan = definition(
        pass_("first", "generate_image", prompt="Chair"),
        pass_("second", "edit_image", prompt="Add arms", image=ref("first.image")),
    )
    draft = b.request("POST", JOBS, 201, json={"definition": plan}).json()
    job = f"{JOBS}/{draft['id']}"
    b.request("POST", job + "/start")
    b.request("POST", job + "/passes/first/start")
    b.request(
        "POST",
        job + "/passes/first/complete",
        json={"outputs": {"image": [{"asset_id": image["id"]}]}},
    )
    b.request("POST", job + "/passes/second/start")
    error = {"code": "model_unavailable", "message": "Image editor unavailable."}
    failed = b.request("POST", job + "/passes/second/fail", json={"error": error}).json()
    assert failed["status"] == "failed" and failed["error"] == error
    assert failed["execution"]["passes"]["second"]["error"] == error
    assert failed["execution"]["asset_bindings"]["first"]["image"][0]["asset_id"] == image["id"]


@pytest.mark.parametrize("invalid", ["unknown_pass", "forward", "unknown", "type"])
def test_invalid_definitions_report_field_errors(editor, invalid):
    producer = pass_("image", "generate_image", prompt="Chair")
    consumer = pass_("edit", "edit_image", prompt="Add arms", image=ref("image.image"))
    if invalid == "unknown_pass":
        plan = definition(pass_("mystery", "unknown_pass"))
    elif invalid == "forward":
        plan = definition(consumer, producer)
    elif invalid == "unknown":
        consumer["input"]["image"] = ref("image.model")
        plan = definition(producer, consumer)
    else:
        producer = pass_("image", "generate_3dgs", prompt="Chair")
        consumer["input"]["image"] = ref("image.model")
        plan = definition(producer, consumer)
    body = editor.request("POST", JOBS, 422, json={"definition": plan}).json()
    assert body["code"] == "validation_error"
    assert body["field_errors"]
    assert editor.request("GET", JOBS).json() == []


def test_duplicate_pass_ids_are_rejected_on_create_and_edit(editor):
    original = definition(pass_("chair", "generate_image", prompt="Chair"))
    duplicate = definition(*original["passes"], pass_("chair", "generate_3dgs", prompt="Table"))

    response = editor.request("POST", JOBS, 422, json={"definition": duplicate}).json()
    assert response["code"] == "validation_error"
    assert response["field_errors"] == [
        {
            "location": ["body", "definition", "passes", 1, "id"],
            "message": "Duplicate pass ID: chair.",
            "type": "value_error",
        }
    ]
    assert editor.request("GET", JOBS).json() == []

    job = editor.request("POST", JOBS, 201, json={"definition": original}).json()
    path = f"{JOBS}/{job['id']}"
    response = editor.request("PUT", path + "/definition", 422, json=duplicate).json()
    assert response["code"] == "validation_error"
    assert response["field_errors"] == [
        {
            "location": ["body", "passes", 1, "id"],
            "message": "Duplicate pass ID: chair.",
            "type": "value_error",
        }
    ]
    assert editor.request("GET", path).json()["definition"] == original


def test_publish_image_is_rejected_in_created_and_edited_jobs(editor):
    payload = definition(
        pass_("source", "publish_image", source={"url": "https://example.com/ref.png"})
    )
    response = editor.request("POST", JOBS, 422, json={"definition": payload})
    assert response.json()["code"] == "validation_error"
    job = editor.request("POST", JOBS, 201, json={"definition": definition()}).json()
    path = f"{JOBS}/{job['id']}"
    editor.request("PUT", path + "/definition", 422, json=payload)
    assert editor.request("GET", path).json()["definition"] == definition()


def test_agent_can_associate_generation_only_job_with_editor(editor):
    from test_api_keys import issue

    project = editor.project("Target")
    other = editor.project("Other")
    _, agent = issue(editor, "agent")
    plan = {
        **definition(pass_("image", "generate_image", prompt="Chair")),
        "project_id": project.id,
    }
    job_id = editor.request(
        "POST", JOBS, 201, json={"definition": plan}, auth=False, headers=agent
    ).json()["id"]
    assert editor.request("GET", project.path + "/generation-jobs").json()[0]["id"] == job_id
    assert editor.request("GET", other.path + "/generation-jobs").json() == []


def test_delete_job_requires_stop_and_keeps_library_results_and_scene_objects(editor):
    image = upload(editor, PNG, "png")
    model = upload(editor)
    project = editor.project()
    scene_object = project.mutate(
        "POST", "/scene-objects", 201, json={"library_asset_id": model["id"]}
    ).json()
    plan = definition(
        pass_("first", "generate_image", prompt="Chair"),
        pass_("second", "generate_3dgs", image=ref("first.image")),
    )
    draft = editor.request("POST", JOBS, 201, json={"definition": plan}).json()
    job = f"{JOBS}/{draft['id']}"
    editor.request("DELETE", job, 401, auth=False)
    editor.request("POST", job + "/start")
    assert editor.request("DELETE", job, 409).json()["code"] == "job_must_be_stopped"
    editor.request("POST", job + "/passes/first/start")
    editor.request("DELETE", job, 409)
    assert editor.request("POST", job + "/stop").json()["status"] == "stopping"
    editor.request("DELETE", job, 409)
    stopped = editor.request(
        "POST",
        job + "/passes/first/complete",
        json={"outputs": {"image": [{"asset_id": image["id"]}]}},
    ).json()
    assert stopped["status"] == "stopped"
    editor.request("DELETE", job, 204)
    editor.request("GET", job, 404, auth=False)
    editor.request("DELETE", job, 404)
    assert editor.request("GET", JOBS, auth=False).json() == []
    for asset in (image, model):
        editor.request("GET", f"/api/v1/library/{asset['id']}", auth=False)
        editor.request("GET", asset["download_url"], auth=False)
    assert project.get("/scene-objects").json() == [scene_object]
