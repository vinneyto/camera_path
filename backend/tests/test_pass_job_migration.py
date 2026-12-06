import asyncio
import json
import sqlite3
from uuid import uuid4

from alembic.config import Config
from conftest import create_editor_app
from httpx import ASGITransport, AsyncClient

from alembic import command
from camera_path.config import Settings, settings
from camera_path.repositories import ProjectRepository
from camera_path.services.job_pass_models import JobDefinition, PassExecution


def test_pass_job_migration_discards_legacy_jobs_without_deleting_assets(tmp_path, monkeypatch):
    database = tmp_path / "jobs.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config("alembic.ini")
    command.upgrade(config, "20261122_0028")
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("INSERT INTO projects(id,name,revision) VALUES ('project','Scene',0)")
        connection.execute("INSERT INTO jobs(id,status) VALUES ('done','draft')")
        connection.execute(
            "INSERT INTO jobs(id,status,request_key) VALUES "
            "('working','running','pipeline:waiting:generate')"
        )
        connection.execute(
            "INSERT INTO library_assets(id,name,format,object_key,size_bytes,status,created_at,"
            "job_id,job_position) VALUES ('model','Chair','ply','chair.ply',8,'ready',"
            "'2026-11-01','done',0)"
        )
        connection.execute(
            "INSERT INTO library_asset_files(asset_id,id,position,is_primary,format,object_key,"
            "size_bytes) VALUES ('model','main',0,1,'ply','chair.ply',8)"
        )
        connection.execute(
            "INSERT INTO scene_objects(id,name,project_id,library_asset_id,library_asset_file_id,"
            "sort_order,visible,position_x,position_y,position_z,quaternion_x,quaternion_y,"
            "quaternion_z,quaternion_w,scale_x,scale_y,scale_z) "
            "VALUES ('chair','Chair','project','model','main',0,1,0,0,0,0,0,0,1,1,1,1)"
        )
        connection.execute(
            "INSERT INTO inference_attempts(id,job_id,worker_id,claim_id,lease_expires_at,state,"
            "ordinal) VALUES ('attempt','working','worker','claim',0,'active',1)"
        )
        connection.execute(
            "INSERT INTO inference_uploads(id,job_id,attempt_id,file_id,format,size_bytes,sha256) "
            "VALUES ('upload','working','attempt','main','ply',8,'digest')"
        )
        connection.execute(
            "INSERT INTO command_pipelines(id,project_id,message_id,request_key,definition,steps,"
            "context,status,created_at,updated_at,version,lease_until) VALUES "
            "('waiting','project','message','pipeline','{}',?,'{}','running',"
            "'2026-11-01','2026-11-01',1,0)",
            (json.dumps([{"id": "generate", "status": "waiting", "job_id": "working"}]),),
        )

    command.upgrade(config, "head")
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT id FROM jobs").fetchall() == []
        assert connection.execute("SELECT id FROM inference_attempts").fetchall() == []
        assert connection.execute("SELECT id FROM inference_uploads").fetchall() == []
        assert connection.execute(
            "SELECT id,job_id,job_position,object_key FROM library_assets"
        ).fetchall() == [("model", None, None, "chair.ply")]
        assert connection.execute(
            "SELECT asset_id,id,object_key FROM library_asset_files"
        ).fetchall() == [("model", "main", "chair.ply")]
        assert connection.execute(
            "SELECT library_asset_id,library_asset_file_id FROM scene_objects WHERE id='chair'"
        ).fetchone() == ("model", "main")
        status, raw = connection.execute("SELECT status,steps FROM command_pipelines").fetchone()
        assert status == "failed"
        assert json.loads(raw)[0]["error"]["code"] == "legacy_job_removed"
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


def test_retiring_publish_image_preserves_replacements_and_results(tmp_path, monkeypatch):
    database = tmp_path / "jobs.sqlite3"
    monkeypatch.setattr(settings, "database_url", f"sqlite+aiosqlite:///{database}")
    config = Config("alembic.ini")
    command.upgrade(config, "20261205_0030")
    image_id, model_id, scene_id, project_id, anchor_id = (str(uuid4()) for _ in range(5))
    placement_only = str(uuid4())
    completed_compute = str(uuid4())
    published = {"asset_id": image_id}
    source = {
        "id": "reference",
        "type": "publish_image",
        "input": {"source": {"url": "https://example.com/chair.png"}},
    }
    model = {
        "id": "model",
        "type": "generate_3dgs",
        "input": {"image": {"$ref": "reference.image"}},
    }
    place = {
        "id": "place",
        "type": "replace_anchor_with_asset",
        "input": {
            "project_id": project_id,
            "anchor_id": anchor_id,
            "asset": {"$ref": "model.model"},
        },
    }

    with sqlite3.connect(database) as connection:
        for job_id, status in (
            ("historical", "succeeded"),
            ("waiting", "queued"),
            ("working", "running"),
            ("blocked", "running"),
            (placement_only, "running"),
            (completed_compute, "stopped"),
            ("draft", "draft"),
        ):
            passes = [source, model]
            if job_id not in {"waiting", completed_compute}:
                passes.append(place)
            execution = {
                "passes": {item["id"]: {"status": "pending"} for item in passes},
                "asset_bindings": {},
            }
            if job_id == "blocked":
                execution["passes"]["reference"]["status"] = "running"
            elif status != "draft":
                execution["passes"]["reference"]["status"] = "succeeded"
                execution["asset_bindings"]["reference"] = {"image": [published]}
            if status == "succeeded":
                execution["passes"]["model"]["status"] = "succeeded"
                execution["passes"]["place"] = {
                    "status": "succeeded",
                    "outputs": {"scene_object": {"scene_object_id": scene_id}},
                }
                execution["asset_bindings"]["model"] = {"model": [{"asset_id": model_id}]}
            if job_id in {placement_only, completed_compute}:
                execution["passes"]["model"]["status"] = "succeeded"
                execution["asset_bindings"]["model"] = {"model": [{"asset_id": model_id}]}
            elif job_id == "working":
                execution["passes"]["model"]["status"] = "running"
            connection.execute(
                "INSERT INTO jobs(id,status,definition,execution,completed_at) VALUES (?,?,?,?,?)",
                (
                    job_id,
                    status,
                    json.dumps({"schema_version": 1, "passes": passes}),
                    json.dumps(execution),
                    "2026-12-06" if status in {"succeeded", "stopped"} else None,
                ),
            )
        connection.execute(
            "INSERT INTO inference_attempts(id,job_id,worker_id,claim_id,lease_expires_at,state,"
            "ordinal) VALUES ('attempt','blocked','worker','claim',0,'active',1)"
        )

    command.upgrade(config, "head")
    with sqlite3.connect(database) as connection:
        rows = {
            job_id: (
                status,
                JobDefinition.model_validate_json(raw),
                PassExecution.model_validate_json(state),
            )
            for job_id, status, raw, state in connection.execute(
                "SELECT id,status,definition,execution FROM jobs"
            )
        }
        historical_status, _, historical = rows["historical"]
        assert historical_status == "succeeded"
        assert historical.asset_ids() == [image_id, model_id]
        assert str(historical.passes["place"].outputs["scene_object"].scene_object_id) == scene_id
        assert rows["waiting"][0] == "queued"
        assert rows["working"][0] == "running"
        assert rows["working"][2].passes["model"].status == "running"
        assert rows["blocked"][0] == "stopped"
        assert rows["blocked"][2].passes["reference"].status == "pending"
        assert rows[placement_only][0] == "running"
        assert rows[placement_only][2].asset_ids() == [image_id, model_id]
        assert rows[placement_only][2].passes["place"].status == "pending"
        assert rows["draft"][0] == "draft"
        assert rows["draft"][1].passes[0].input.image.ref == "reference.image"
        for job_id in ("historical", "waiting", "working", placement_only):
            generation = rows[job_id][1].passes[0]
            assert str(generation.input.image.asset_id) == image_id
        for job_id in ("historical", "working", "blocked", placement_only, "draft"):
            assert rows[job_id][1].passes[1].model_dump(mode="json", by_alias=True) == place
        assert connection.execute("SELECT state FROM inference_attempts").fetchone() == ("stopped",)

    async def check_completed_compute_stays_out_of_the_queue():
        repository = ProjectRepository(settings.database_url)
        configured = Settings(
            _env_file=None,
            database_url=settings.database_url,
            library_directory=tmp_path / "library",
        )
        app = create_editor_app(configured, repository)
        try:
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                response = await client.post(f"/api/v1/jobs/{completed_compute}/start")
                assert response.status_code == 409
                assert response.json()["code"] == "job_not_startable"
        finally:
            await repository.engine.dispose()

    asyncio.run(check_completed_compute_stays_out_of_the_queue())
