import json
from copy import deepcopy
from pathlib import Path
from uuid import uuid4

JOBS = "/api/v1/jobs"
DEFINITION = {
    "schema_version": 1,
    "passes": [
        {"id": "image", "type": "generate_image", "input": {"prompt": "A chair"}},
        {"id": "chair", "type": "generate_3dgs", "input": {"image": {"$ref": "image.image"}}},
    ],
}


def test_agent_edits_a_job_draft_and_rejects_an_invalid_revision(editor):
    backend = editor
    job = backend.request("POST", JOBS, 201, json={"definition": {"passes": []}}).json()
    path = f"{JOBS}/{job['id']}"
    chat = f"{path}/chat"
    assert backend.request("GET", chat).json()["turns"] == []
    backend.request("GET", chat, 401, auth=False)

    first = {"id": str(uuid4()), "message": "Make a chair image and turn it into 3DGS."}
    backend.llm.answer = json.dumps({"answer": "Added two passes.", "definition": DEFINITION})
    saved = backend.request("POST", chat, json=first).json()
    assert saved["job"]["definition"] == DEFINITION
    assert saved["job"]["status"] == "draft"
    assert saved["turns"] == [{**first, "answer": "Added two passes."}]
    prompt = backend.llm.requests[0]
    context = json.loads(prompt["input"][1]["content"])
    output = context["definition_schema"]["$defs"]["Generate3dgsPass"]["x-pass-outputs"]
    assert output["model"]["$ref"] == "#/$defs/GaussianSplatAssetRef"
    assert not prompt.get("tools")

    assert backend.request("POST", chat, json=first).json() == saved
    assert len(backend.llm.requests) == 1

    revised = deepcopy(DEFINITION)
    revised["passes"][0]["input"]["prompt"] = "A red chair"
    backend.llm.answer = json.dumps({"answer": "Changed the image prompt.", "definition": revised})
    second = {"id": str(uuid4()), "message": "Make it red."}
    saved = backend.request("POST", chat, json=second).json()
    assert saved["job"]["definition"] == revised
    assert saved["job"]["status"] == "draft"
    assert backend.llm.requests[-1]["input"][2:4] == [
        {"role": "user", "content": first["message"]},
        {"role": "assistant", "content": "Added two passes."},
    ]
    assert (
        json.loads(backend.llm.requests[-1]["input"][1]["content"])["job_definition"] == DEFINITION
    )

    invalid = deepcopy(DEFINITION)
    invalid["passes"][1]["input"]["image"]["$ref"] = "missing.image"
    backend.llm.answer = json.dumps({"answer": "Proposed an edit.", "definition": invalid})
    third = {"id": str(uuid4()), "message": "Try an invalid reference."}
    failure = backend.request("POST", chat, 422, json=third).json()
    assert failure["field_errors"][0]["location"][-2:] == ["image", "$ref"]
    assert backend.request("GET", chat).json() == saved

    duplicate = deepcopy(revised)
    duplicate["passes"][1]["id"] = duplicate["passes"][0]["id"]
    backend.llm.answer = json.dumps({"answer": "Proposed an edit.", "definition": duplicate})
    fourth = {"id": str(uuid4()), "message": "Try a duplicate pass ID."}
    failure = backend.request("POST", chat, 422, json=fourth).json()
    assert failure["field_errors"][0]["location"] == ["body", "passes", 1, "id"]
    assert failure["field_errors"][0]["message"] == "Duplicate pass ID: image."
    assert backend.request("GET", chat).json() == saved

    backend.stop()
    backend.start()
    assert backend.request("GET", chat).json() == saved
    assert backend.request("POST", f"{path}/start").json()["status"] == "queued"
    backend.request("POST", chat, 409, json=third)
    assert len(backend.llm.requests) == 4


def test_chat_history_is_scoped_to_its_job(editor):
    backend = editor
    one, two = [
        backend.request("POST", JOBS, 201, json={"definition": {"passes": []}}).json()
        for _ in range(2)
    ]
    backend.llm.answer = json.dumps({"answer": "Still a draft.", "definition": None})
    body = {"id": str(uuid4()), "message": "What can I add?"}
    backend.request("POST", f"{JOBS}/{one['id']}/chat", json=body)
    assert backend.request("GET", f"{JOBS}/{two['id']}/chat").json()["turns"] == []


def test_job_chat_logs_provider_error_without_response_body(editor):
    backend = editor
    job = backend.request("POST", JOBS, 201, json={"definition": {"passes": []}}).json()
    chat = f"{JOBS}/{job['id']}/chat"
    backend.llm.mode = "failure"

    backend.request("POST", chat, 502, json={"id": str(uuid4()), "message": "Add a pass."})

    log = Path(backend.log.name).read_text()
    assert "OpenAI job draft request failed: model=" in log
    assert "status=400 code=None request_id=req_fixture error=BadRequestError" in log
    assert "fixture failure" not in log
