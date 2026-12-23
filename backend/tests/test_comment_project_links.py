import pytest
import test_auth
from httpx import ASGITransport, AsyncClient

from camera_path.models import new_id
from camera_path.persistence.records import ProjectRecord
from camera_path.repositories import ProjectRepository

auth_app = test_auth.auth_app


@pytest.mark.asyncio
async def test_comment_links_follow_metadata_read_scope_on_write_and_every_projection(
    auth_app, monkeypatch
):
    async with AsyncClient(transport=ASGITransport(app=auth_app), base_url="http://test") as client:
        auth = {"Authorization": f"Bearer {await test_auth.sign_in(client)}"}
        for key in ("source", "target"):
            created = await client.post("/api/v1/projects", headers=auth, json={"name": key})
            assert created.status_code == 201
            if key == "source":
                source = f"/api/v1/projects/{created.json()['id']}"
                revision = created.headers["etag"]
            else:
                target = created.json()["id"]
        payload = {
            "text": "First message",
            "position": [0, 0, 0],
            "client_message_id": new_id(),
            "linked_project_id": target,
        }
        create = f"{source}/comment-pins/thread"
        accepted = await client.post(create, headers={**auth, "If-Match": revision}, json=payload)
        assert accepted.status_code == 201
        pin = accepted.json()["pin"]["id"]
        thread = f"{source}/comment-pins/{pin}/thread"
        assert accepted.json()["message"]["linked_project"] == {
            "project_id": target,
            "name": "target",
        }

        normal_scope = ProjectRepository.readable_project_names
        with monkeypatch.context() as hidden:
            # Current production policy is public. Exercise the fail-closed
            # behavior with a target that still exists but leaves that scope.
            hidden.setattr(
                ProjectRepository,
                "readable_project_names",
                staticmethod(lambda: normal_scope().where(ProjectRecord.id != target)),
            )
            assert (await client.get(f"/api/v1/projects/{target}")).status_code == 404
            catalog = await client.get("/api/v1/projects")
            assert target not in {project["id"] for project in catalog.json()}
            denied = await client.post(
                thread,
                headers={**auth, "If-Match": accepted.headers["etag"]},
                json={"text": "Denied", "linked_project_id": target, "client_message_id": new_id()},
            )
            assert denied.status_code == 409
            assert denied.json()["detail"] == "Linked project is unavailable"
            history = await client.get(thread, headers=auth)
            assert history.headers["etag"] == accepted.headers["etag"]
            retry = await client.post(create, headers={**auth, "If-Match": revision}, json=payload)
            assert retry.status_code == 201
            assert retry.json()["message"] == history.json()["messages"][0]
            edited = await client.patch(
                f"{thread}/messages/{pin}",
                headers={**auth, "If-Match": accepted.headers["etag"]},
                json={"text": "New text, same stored link"},
            )
            assert edited.status_code == 200
            for response in (denied, history, retry, edited):
                assert target not in response.text
                assert "linked_project" not in response.text

        assert (await client.get(thread, headers=auth)).json()["messages"][0]["linked_project"] == {
            "project_id": target,
            "name": "target",
        }
