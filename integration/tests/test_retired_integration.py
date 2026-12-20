"""Retirement acceptance against disposable SQLite and real loopback HTTP."""

import json
import select
import socket
import sqlite3
import subprocess
import tempfile
from contextlib import closing
from hashlib import sha256
from pathlib import Path
from uuid import uuid4

from conftest import Backend, Project
from test_api_keys import issue
from test_comment_annotations import capture  # noqa: F401 - register the PNG fixture
from test_comment_scene_view import scene_view
from test_comment_threads import CREATE, PINS, note, pin_thread

LEGACY = "20261219_0061"


def test_legacy_config_does_not_send_comments_or_select_another_chat_provider(editor):
    p = editor.project()
    _, agent = issue(editor, "agent")
    _, worker = issue(editor, "worker")
    editor.stop()
    with (
        tempfile.TemporaryDirectory(prefix="cp-retired-") as temp,
        socket.socket() as tcp,
        socket.socket(socket.AF_UNIX) as unix,
    ):
        tcp.bind(("127.0.0.1", 0))
        tcp.listen()
        peer = str(Path(temp) / "peer.sock")
        unix.bind(peer)
        unix.listen()
        origin = f"http://127.0.0.1:{tcp.getsockname()[1]}"
        editor.env.update(
            CAMERA_PATH_HERMES_CHAT_ENABLED="true",
            CAMERA_PATH_HERMES_PROFILES=json.dumps(
                {p.id: {"url": origin + "/v1", "api_key": "fixture-old-chat-key"}}
            ),
            CAMERA_PATH_COMMENT_EVENTS=json.dumps(
                {
                    "editor_username": editor.email,
                    "gateway_socket": peer,
                    "gateway_peer_key": "fixture-old-peer-key",
                    "hermes_origin": origin,
                    "hermes_api_key": "fixture-old-runs-key",
                }
            ),
        )
        editor.start()
        first = p.mutate("POST", CREATE, 201, json=note("Scene note", position=[1, 2, 3])).json()
        thread = pin_thread(first["pin"]["id"])
        reply = p.mutate("POST", thread, 201, json=note("Manual reply")).json()
        assert p.get(thread).json()["messages"] == [first["message"], reply["message"]]
        for denied in ({}, worker):
            editor.request(
                "POST",
                p.path + "/chat/messages",
                401,
                auth=False,
                headers=denied,
                json={"id": "denied", "message": "Do not save"},
            )
        data = {"id": "ordinary", "message": "Ordinary OpenAI chat"}
        response = editor.request(
            "POST",
            p.path + "/chat/messages",
            auth=False,
            headers={**agent, "If-Match": p.get().headers["etag"]},
            json=data,
        )
        assert response.json()["answer"] == "Fixture answer"
        assert response.headers["etag"] == p.get().headers["etag"]
        streamed = p.mutate(
            "POST", "/chat/messages/stream", json={"id": "stream", "message": "One more"}
        )
        assert streamed.headers["content-type"].startswith("text/event-stream")
        assert "event: delta\n" in streamed.text and "event: result\n" in streamed.text
        assert len(editor.llm.requests) == 2
        history = p.get("/chat/messages").json()
        assert [(row["role"], row["content"]) for row in history] == [
            ("user", data["message"]),
            ("assistant", "Fixture answer"),
            ("user", "One more"),
            ("assistant", "Fixture answer"),
        ]
        editor.stop()
        assert not select.select([tcp, unix], [], [], 0)[0]
        editor.start()
        assert p.get("/chat/messages").json() == history
        assert p.get(thread).json()["messages"] == [first["message"], reply["message"]]
        assert not select.select([tcp, unix], [], [], 0)[0]


def frame_numbers(frame):
    # The 0061 write contract stores matrix values and CSS dimensions as floats.
    return {
        **frame,
        "css_width": float(frame["css_width"]),
        "css_height": float(frame["css_height"]),
        "view_matrix": list(map(float, frame["view_matrix"])),
        "projection_matrix": list(map(float, frame["projection_matrix"])),
    }


def seed_legacy(backend, raw, annotation, original):
    view = frame_numbers(original["scene_view"])
    fields = {**original, "scene_view": view}
    replay = frame_numbers({k: v for k, v in annotation.items() if k != "png_base64"})
    replay["strokes"] = [
        {**stroke, "width_css_px": float(stroke["width_css_px"])} for stroke in replay["strokes"]
    ]
    fields["annotation"] = {**replay, "png_sha256": sha256(raw).hexdigest()}
    digest = sha256(json.dumps([None, fields], sort_keys=True).encode()).hexdigest()
    image = "_comment_annotations/historic-image.png"
    image_file = backend.directory / "library" / image
    image_file.parent.mkdir(parents=True)
    image_file.write_bytes(raw)
    with closing(sqlite3.connect(backend.directory / "db.sqlite3")) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO projects (id,name,revision) VALUES ('history','Previous',7)")
        db.execute("INSERT INTO motion_profiles (project_id,default_speed) VALUES ('history',1)")
        db.execute(
            "INSERT INTO camera_tracks (project_id,default_aim_kind,default_aim_direction,"
            "world_up_x,world_up_y,world_up_z,default_orientation_yaw_deg,"
            "default_orientation_pitch_deg,default_orientation_roll_deg) "
            "VALUES ('history','follow_path','forward',0,1,0,0,0,0)"
        )
        db.execute(
            "INSERT INTO comment_pins (id,project_id,position_x,position_y,position_z,text,status) "
            "VALUES ('live','history',1,2,3,'Original','done'),"
            "('raised','history',1,2,3,'Raised note','in_progress')"
        )
        db.executemany(
            "INSERT INTO anchors (id,project_id,label,surface_position_x,surface_position_y,"
            "surface_position_z,surface_normal_x,surface_normal_y,surface_normal_z,lift,lift_axis) "
            "VALUES (?,'history','Anchor',1,2,3,0,1,0,1,'world_up')",
            [("raised",), ("old-archive",)],
        )
        archive = {
            "base": [1, 2, 3],
            "text": "Archived note",
            "status": "not_in_progress",
            "messages": [
                {
                    "id": "old-archive",
                    "text": "Archived note",
                    "created_at": 10,
                    "edited_at": None,
                    "is_solution": False,
                }
            ],
        }
        db.executemany(
            "INSERT INTO archived_comment_threads (anchor_id,snapshot) VALUES (?,?)",
            [
                (
                    "raised",
                    json.dumps(
                        {
                            **archive,
                            "text": "Raised note",
                            "status": "in_progress",
                            "messages": [
                                {
                                    "id": "raised",
                                    "text": "Raised note",
                                    "is_solution": False,
                                    "created_at": 21,
                                    "edited_at": None,
                                },
                                {
                                    "id": "raised-reply",
                                    "text": "Raised reply",
                                    "is_solution": False,
                                    "created_at": 22,
                                    "edited_at": None,
                                    "author_kind": "local_agent",
                                },
                            ],
                        }
                    ),
                ),
                ("old-archive", json.dumps(archive)),
            ],
        )
        db.execute(
            "UPDATE comment_pins SET suspended_by_anchor_id=id,marker_epoch=4 WHERE id='raised'"
        )
        # Late projection rearranged only the mapped slots. The ordinary solution stays put.
        db.execute(
            "INSERT INTO comment_messages "
            "(id,pin_id,text,created_at,edited_at,is_solution,author_kind,scene_view,"
            "gateway_order,gateway_origin) "
            "VALUES ('live','live','Original',10,11,0,NULL,?,4,'user:4'),"
            "('solution','live','Explicit solution',12,NULL,1,NULL,NULL,NULL,NULL),"
            "('remote','live','Historic reply',9,NULL,0,'local_agent',NULL,2,'assistant:2'),"
            "('raised','raised','Raised note',21,NULL,0,NULL,NULL,NULL,NULL),"
            "('raised-reply','raised','Raised reply',22,NULL,0,'local_agent',NULL,1,'assistant:1')",
            (json.dumps(view),),
        )
        db.execute(
            "INSERT INTO comment_submissions VALUES ('history', ?, ?, 'live', 1)",
            (original["client_message_id"], digest),
        )
        db.execute(
            "INSERT INTO library_assets (id,name,format,object_key,size_bytes,status,created_at) "
            "VALUES ('historic-image','Screenshot','png',?,?,'ready','2026-01-01')",
            (image, len(raw)),
        )
        db.execute(
            "INSERT INTO library_asset_files "
            "(asset_id,id,position,is_primary,object_key,format,size_bytes) "
            "VALUES ('historic-image','main',0,1,?,'png',?)",
            (image, len(raw)),
        )
        db.execute(
            "INSERT INTO comment_annotations VALUES ('historic-image','history','live','live',?)",
            (json.dumps(replay),),
        )
        db.execute(
            "INSERT INTO comment_gateway_threads "
            "VALUES ('raised','history',?,'dest','handle','1',0)",
            (backend.email,),
        )
        db.execute(
            "INSERT INTO comment_event_outbox (event_id,project_id,pin_id,message_id,version,"
            "project_revision,has_annotation,created_at_ms,attempts,next_attempt_ms,publisher_username,"
            "hermes_destination,hermes_input,gateway_submit_pending) VALUES "
            "('fenced','history','raised','raised',4,7,0,10,1,0,?,'dest','Raised note',1),"
            "('old','history','live','live',3,6,1,9,1,0,?,'old-dest','Original',0)",
            (backend.email, backend.email),
        )
        db.execute(
            "INSERT INTO chat_messages (id,project_id,position,role,content) VALUES "
            "('sent','history',0,'user','Keep the scene'),"
            "('saved','history',1,'assistant','Saved project reply'),"
            "('pending','history',2,'user','Possibly already executed')"
        )
        db.execute(
            "INSERT INTO hermes_chat_turns VALUES ('history','sent',0,'saved'),"
            "('history','pending',0,'missing')"
        )
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_upgrade_preserves_populated_comment_and_chat_history(tmp_path, request):
    backend = Backend(tmp_path)
    try:
        subprocess.run(
            [*backend.bootstrap[:-1], LEGACY],
            cwd=backend.directory,
            env=backend.env,
            stdout=backend.log,
            stderr=backend.log,
            timeout=backend.bootstrap_timeout,
            check=True,
        )
        raw, annotation = request.getfixturevalue("capture")
        original = note(
            "Original", position=[1.0, 2.0, 3.0], scene_view=scene_view(), annotation=annotation
        )
        seed_legacy(backend, raw, annotation, original)
        backend.setup()  # Upgrade and launch the actual packaged server, not a TestClient.
        backend.login()
        p = Project(backend, "history")
        thread = pin_thread("live")
        assert p.get().headers["etag"] == '"7"'
        with closing(sqlite3.connect(tmp_path / "db.sqlite3")) as db:
            assert db.execute("PRAGMA foreign_key_check").fetchall() == []
            assert not db.execute(
                "SELECT name FROM sqlite_schema WHERE name IN "
                "('hermes_chat_turns','comment_gateway_threads','comment_event_outbox')"
            ).fetchall()
        before = p.get(thread).json()
        assert before["pin"]["status"] == "done" and before["pin"]["text"] == "Original"
        remote, solution, first = before["messages"]
        assert (remote["id"], remote["text"], remote["created_at"], remote["author_kind"]) == (
            "remote",
            "Historic reply",
            9,
            "local_agent",
        )
        assert solution["id"] == "solution" and solution["is_solution"]
        assert first["id"] == "live" and first["edited_at"] == 11
        assert first["scene_view"] == scene_view()
        image = first["annotation"]["image_url"]
        backend.request("GET", image, 401, auth=False)
        image_response = backend.request("GET", image)
        assert image_response.content == raw
        assert image_response.headers["cache-control"] == "private, no-store"
        replay = backend.request(
            "POST", p.path + CREATE, 201, headers={"If-Match": '"1"'}, json=original
        )
        assert replay.json() == {"pin": before["pin"], "message": first}
        assert replay.headers["etag"] == '"7"'

        completed = {"id": "sent", "message": "Keep the scene"}
        saved = p.mutate("POST", "/chat/messages", json=completed)
        assert saved.json()["answer"] == "Saved project reply"
        streamed = p.mutate("POST", "/chat/messages/stream", json=completed)
        assert "event: result\n" in streamed.text and "Saved project reply" in streamed.text
        _, agent = issue(backend, "agent")
        backend.request(
            "POST",
            p.path + "/chat/messages",
            401,
            auth=False,
            headers={**agent, "If-Match": '"7"'},
            json=completed,
        )
        p.mutate("POST", "/chat/messages", 409, json={"id": "sent", "message": "Changed"})
        pending = {"id": "pending", "message": "Possibly already executed"}
        p.mutate("POST", "/chat/messages", 409, json=pending)
        p.mutate("POST", "/chat/messages/stream", 409, json=pending)
        assert [m["id"] for m in p.get("/chat/messages").json()] == ["sent", "saved", "pending"]
        assert not backend.llm.requests
        assert p.get().headers["etag"] == '"7"'
        backend.request("GET", p.path + pin_thread("raised"), 404)
        assert [row["id"] for row in p.get(PINS).json()] == ["live"]
        for marker in ("raised", "old-archive"):
            p.mutate(
                "POST",
                PINS + "/convert",
                json={
                    "client_conversion_id": str(uuid4()),
                    "marker_id": marker,
                    "destination": "comment",
                },
            )
        raised = p.get(pin_thread("raised")).json()
        assert raised["pin"]["status"] == "in_progress"
        assert [(m["id"], m["text"]) for m in raised["messages"]] == [
            ("raised", "Raised note"),
            ("raised-reply", "Raised reply"),
        ]
        assert p.get(pin_thread("old-archive")).json()["messages"][0]["text"] == "Archived note"
        p.mutate("PATCH", PINS + "/live", json={"text": "Edited original"})
        edited = p.get(thread).json()["messages"]
        assert edited[:2] == before["messages"][:2]
        assert edited[2]["id"] == "live" and edited[2]["text"] == "Edited original"
        for destination in ("anchor", "comment"):
            lift = {"lift": 1} if destination == "anchor" else {}
            p.mutate(
                "POST",
                PINS + "/convert",
                json={
                    "client_conversion_id": str(uuid4()),
                    "marker_id": "live",
                    "destination": destination,
                    **lift,
                },
            )
        assert p.get(thread).json()["messages"] == edited
        assert backend.request("GET", image).content == raw
        assert not backend.llm.requests
    finally:
        backend.close()
