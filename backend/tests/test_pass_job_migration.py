import json
import sqlite3

from alembic.config import Config

from alembic import command
from camera_path.config import settings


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
