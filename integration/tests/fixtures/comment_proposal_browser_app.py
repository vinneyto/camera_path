"""Loopback test app: drive the real tool lifecycle one committed step at a time."""

import os
import secrets

from camera_path.api import create_app
from camera_path.persistence.comment_threads import CommentMessageRecord
from camera_path.services.hermes_comment_work import HermesCommentWork
from fastapi import Header, HTTPException, Request
from sqlalchemy import update

app = create_app()
turn = None
marker = None


@app.post("/__fixture/tool/{step}", include_in_schema=False)
async def fixture_tool(step: str, request: Request, x_test_driver: str = Header(default="")):
    global turn, marker
    expected = os.environ.get("CP_TEST_COMMENT_PROPOSAL_DRIVER")
    if not expected or not secrets.compare_digest(x_test_driver, expected):
        raise HTTPException(404)
    payload = await request.json()
    sessions = app.state.project_repository.session_factory
    work = HermesCommentWork(sessions, app.state.comment_event_hub)
    if step == "claim":
        assert turn is None
        owner = payload["owner"]
        # Only admission is seeded. Claims, activity, publication, replies and
        # associated invalidations below use the same services as the worker.
        async with sessions() as session, session.begin():
            await session.execute(
                update(CommentMessageRecord)
                .where(CommentMessageRecord.id == owner)
                .values(hermes_pending=True)
            )
        turn = await work.claim_next()
        assert turn is not None and turn.message_id == owner
    elif step == "begin":
        marker = await work.begin_tool(turn, payload["tool"])
        return {"marker": marker}
    elif step == "end":
        await work.finish_tool(turn, marker, success=payload["success"])
    elif step == "publish":
        inspection = work.scene_inspection(turn)
        for operation in payload["operations"]:
            fields = list(operation["changes"]) if "changes" in operation else ["kind"]
            page = await work.query_scene_objects(
                turn, inspection, {"ids": [operation["object_id"]], "fields": fields}
            )
            inspection.remember(page)
        version_id = await work.begin_tool(turn, "create_proposal")
        return await work.publish(turn, version_id, inspection, payload)
    elif step == "finish":
        await work.finish(turn, payload.get("reply"))
        turn = None
    else:
        raise HTTPException(404)
    return {}
