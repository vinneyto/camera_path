"""Deterministic scene/library operations available to the conversational agent."""

import json
from typing import Any
from uuid import UUID

from sqlalchemy import text

from camera_path.persistence.records import LibraryAssetRecord
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.services.anchor_asset_fit import fit_asset_to_anchor
from camera_path.services.anchor_replacement import replace_anchor
from camera_path.services.anchors import AnchorService
from camera_path.services.job_pass_models import PassJobCreate, ReplaceAnchorPass
from camera_path.services.jobs import PassJob
from camera_path.services.library_metadata import BoundingBox
from camera_path.services.scene_objects import SceneObjectCreate, SceneObjectUpdate
from camera_path.services.scene_primitives import ScenePrimitive


async def read_scene_state(
    repository: SceneObjectRepository, project_id: str
) -> list[dict[str, Any]]:
    records, _ = await repository.list(project_id)
    return [
        {
            "id": r.id,
            "name": r.name,
            "library_asset_id": r.library_asset_id,
            "primitive": json.loads(r.primitive) if r.primitive is not None else None,
            **({"light": r.light} if r.light is not None else {}),
            "parent_id": r.parent_id,
            "visible": r.visible,
            **{
                field: [getattr(r, f"{field}_{axis}") for axis in axes]
                for field, axes in (
                    ("position", "xyz"),
                    ("quaternion", "xyzw"),
                    ("scale", "xyz"),
                )
            },
        }
        for r in records
    ]


def describe_asset(asset):
    return {
        "id": asset.id,
        "name": asset.name,
        "format": asset.format,
        "bbox": asset.bbox,
        "default_rotation_deg": [getattr(asset, f"default_rotation_{a}_deg") for a in "xyz"],
        "default_scale": asset.default_scale,
    }


class SceneAgentTools:
    def __init__(self, repository, library, jobs, scene_objects, attachments, pass_jobs):
        self.repository, self.library, self.jobs = repository, library, jobs
        self.scene_objects, self.attachments = scene_objects, attachments
        self.sessions = repository.session_factory
        self.pass_jobs = pass_jobs

    async def state(self, project_id: str) -> list[dict[str, Any]]:
        return await read_scene_state(self.scene_objects.repository, project_id)

    async def execute(self, draft, message_id, name, args, request, *, allow_destructive=True):
        if name == "list_library_assets":
            return {
                "assets": [describe_asset(a) for a in await self.library.repository.list_ready()]
            }
        if name == "create_library_asset":
            allowed = {a.id for m in draft.chat_history for a in m.attachments}
            if args["attachment_id"] not in allowed:
                raise ValueError("Attachment is not in this project's chat history")
            asset = await self.attachments.publish(
                draft.id, args["attachment_id"], request, expected_revision=draft.revision
            )
            return {"id": asset.id, "name": asset.name, "format": asset.format}
        if name == "get_generation_job":
            job = await self.jobs.get(args["job_id"], request)
            return {
                "id": job.id,
                "name": job.name,
                "status": job.status,
                "error": job.error.model_dump() if job.error else None,
                "assets": [
                    {"id": asset.id, "name": asset.name, "format": asset.format}
                    for asset in job.assets
                ],
                **(
                    {"execution": job.execution.model_dump(mode="json")}
                    if isinstance(job, PassJob)
                    else {"scene_placement": job.scene_placement}
                ),
            }
        if name == "submit_job":
            data = PassJobCreate.model_validate(
                {"name": args["name"], "definition": args["definition"]}
            )
            for item in data.definition.passes:
                if isinstance(item, ReplaceAnchorPass):
                    if str(item.input.project_id) != draft.id:
                        raise ValueError("Replacement must target the current project")
                    anchor = draft.anchors.get(str(item.input.anchor_id))
                    if anchor is None or anchor.lift <= 0:
                        raise ValueError(
                            "Replacement requires an existing anchor with positive height"
                        )
            job = await self.pass_jobs.create(
                data,
                request,
                chat_origin=(draft.id, message_id),
                expected_project_revision=draft.revision,
                start=args["start"],
                allow_destructive=allow_destructive,
            )
            return {"id": job.id, "name": job.name, "status": job.status}
        if name == "start_chat_job":
            job_id = args["job_id"]
            if not any(job_id in message.job_ids for message in draft.chat_history):
                raise ValueError("Job is not linked to this project chat")
            job = await self.pass_jobs.start(
                UUID(job_id),
                request,
                allow_destructive=allow_destructive,
                project_revision=(draft.id, draft.revision),
            )
            return {"id": job.id, "name": job.name, "status": job.status}
        if name in {"fit_library_asset_to_anchor", "replace_anchor_with_asset"}:
            asset = await self.library.get_record(args["library_asset_id"])
            if asset.status != "ready" or asset.format not in {"ply", "sog"}:
                raise ValueError("Expected a ready 3DGS library asset")
            anchor = draft.anchors.get(args["anchor_id"])
            if anchor is None:
                raise ValueError("Anchor not found")
            if name == "fit_library_asset_to_anchor":
                transform = fit_asset_to_anchor(
                    anchor,
                    BoundingBox.model_validate(asset.bbox) if asset.bbox else None,
                    tuple(getattr(asset, f"default_rotation_{a}_deg") for a in "xyz"),
                )
                return transform.model_dump(exclude_unset=True)
            async with self.sessions.begin() as session:
                await session.execute(text("BEGIN IMMEDIATE"))
                locked_asset = await session.get(LibraryAssetRecord, asset.id)
                if locked_asset is None:
                    raise ValueError("Library asset was removed")
                record = await replace_anchor(
                    session, draft.id, anchor.id, locked_asset, draft.revision
                )
            return {"scene_object_id": record.id, "removed_anchor_id": anchor.id}
        if name == "create_scene_primitive":
            primitive = ScenePrimitive(
                **{key: args[key] for key in ("type", "color") if args.get(key) is not None}
            )
            data = SceneObjectCreate(
                primitive=primitive.model_dump_json(),
                **{key: args[key] for key in ("parent_id", "position", "quaternion", "scale")},
            )
            obj, _ = await self.scene_objects.add(draft.id, data, draft.revision, request)
            return obj.model_dump(mode="json")
        if name == "create_scene_object":
            obj, _ = await self.scene_objects.add(
                draft.id, SceneObjectCreate(**args), draft.revision, request
            )
            return obj.model_dump(mode="json")
        if name == "update_scene_object":
            obj, _ = await self.scene_objects.update(
                draft.id,
                args["id"],
                SceneObjectUpdate(**{k: v for k, v in args.items() if k != "id" and v is not None}),
                draft.revision,
                request,
            )
            return obj.model_dump(mode="json")
        if name == "delete_scene_object":
            await self.scene_objects.remove(draft.id, args["id"], draft.revision)
            return {"removed_scene_object_id": args["id"]}
        if name == "delete_anchor":
            await AnchorService(self.repository).delete_anchor(
                draft.id, args["id"], expected_revision=draft.revision
            )
            return {"removed_anchor_id": args["id"]}
        raise ValueError(f"Unknown scene tool {name}")
