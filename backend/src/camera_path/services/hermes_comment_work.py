"""Server-owned conversation turns and the scoped, read-only Hermes scene adapter."""

import json
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from dataclasses import dataclass

from pydantic import TypeAdapter, ValidationError
from sqlalchemy import func, or_, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.records import (
    CommentPinRecord as Pin,
)
from camera_path.persistence.records import (
    LibraryAssetFileRecord as AssetFile,
)
from camera_path.persistence.records import (
    LibraryAssetRecord as Asset,
)
from camera_path.persistence.records import (
    ProjectRecord,
)
from camera_path.persistence.records import (
    SceneObjectRecord as Placement,
)
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.comment_pins import MAX_COMMENT_LENGTH, CommentText, append_reply
from camera_path.services.io import finish_on_cancel
from camera_path.services.revisions import advance_project_revision, lock_project_revision
from camera_path.services.scene_diff_operations import (
    SceneDiffDeleteLight,
    SceneDiffDeleteModel,
    SceneDiffUpdateLight,
    SceneDiffUpdateModel,
    require_unreferenced_placement,
)

REPLY_TEXT = TypeAdapter(CommentText)
TRUNCATION_NOTICE = "\n\n[Reply truncated to fit this comment.]"
HISTORY_LIMIT = 12


class ToolRejected(Exception):
    """Safe, content-free reason returned over the private protocol."""


class TurnStale(ToolRejected):
    pass


@dataclass(frozen=True)
class BoundTurn:
    project_id: str
    pin_id: str
    message_id: str
    message_version: int
    author_id: str


class HermesCommentWork:
    def __init__(self, sessions: async_sessionmaker[AsyncSession], events: CommentEventHub):
        self.sessions = sessions
        self.events = events

    @asynccontextmanager
    async def _commit(self, events):
        async with AsyncExitStack() as transaction:
            session = await transaction.enter_async_context(self.sessions.begin())
            yield session
            await session.flush()  # Preparation is cancellable; an in-flight commit is not.

            async def settle():
                await transaction.aclose()
                self.events.publish_committed(*events)

            await finish_on_cancel(settle())

    async def claim_next(self) -> BoundTurn | None:
        async with self.sessions.begin() as session:
            # This dispatcher runs on local SQLite only. Take the writer lock
            # before reading so there is no read->write upgrade or duplicate owner.
            await session.execute(text("BEGIN IMMEDIATE"))
            row = (
                await session.execute(
                    select(Pin, Message)
                    .join(Message, Message.pin_id == Pin.id)
                    .where(
                        Message.hermes_pending.is_(True),
                        Message.author_kind.is_(None),
                        Message.author_id.is_not(None),
                        Message.is_solution.is_(False),
                        Pin.hermes_turn_message_id.is_(None),
                        Pin.suspended_by_anchor_id.is_(None),
                    )
                    .order_by(Message.sequence)
                    .limit(1)
                )
            ).one_or_none()
            if row is None:
                return None
            pin, message = row
            message.hermes_pending = False
            pin.hermes_turn_message_id = message.id
            return BoundTurn(pin.project_id, pin.id, message.id, message.version, message.author_id)

    async def recover_interrupted(self) -> None:
        # Only the singleton dispatcher may do this. A claimed input is already
        # consumed: never repeat an interrupted provider turn or an ambiguous write.
        async with self.sessions.begin() as session:
            await session.execute(
                update(Pin)
                .where(Pin.hermes_turn_message_id.is_not(None))
                .values(hermes_turn_message_id=None)
            )

    @staticmethod
    async def _leased_pin(session: AsyncSession, bound: BoundTurn) -> Pin | None:
        pin = await session.get(Pin, bound.pin_id)
        if (
            pin is not None
            and pin.project_id == bound.project_id
            and pin.hermes_turn_message_id == bound.message_id
        ):
            return pin
        return None

    async def require_current_turn(
        self, session: AsyncSession, bound: BoundTurn
    ) -> tuple[Pin, Message]:
        """Check tool/reply authority in the same snapshot or writer transaction."""
        pin = await self._leased_pin(session, bound)
        if pin is None or pin.suspended_by_anchor_id is not None:
            raise TurnStale("The bound thread or turn is no longer active")
        owner = await session.scalar(
            select(Message).where(
                Message.id == bound.message_id,
                Message.pin_id == pin.id,
                Message.author_id == bound.author_id,
                Message.author_kind.is_(None),
                Message.is_solution.is_(False),
                Message.version == bound.message_version,
            )
        )
        if owner is None:
            raise TurnStale("The triggering message was changed or removed")
        return pin, owner

    async def read_conversation(self, bound: BoundTurn) -> dict:
        async with self.sessions() as session:
            # SQLite does not automatically start a snapshot on SELECT.
            await session.execute(text("BEGIN"))
            pin, owner = await self.require_current_turn(session, bound)
            # Place Hermes replies after their triggering message in model history only.
            order = func.coalesce(
                Message.hermes_reply_to_sequence, Message.display_sequence, Message.sequence
            )
            history = (
                await session.scalars(
                    select(Message)
                    .where(
                        Message.pin_id == pin.id,
                        or_(
                            Message.sequence < owner.sequence,
                            Message.hermes_reply_to_sequence < owner.sequence,
                        ),
                    )
                    .order_by(order.desc(), Message.sequence.desc())
                    .limit(HISTORY_LIMIT)
                )
            ).all()
            return {
                "message": owner.text,
                "prior_messages": [
                    {
                        "text": item.text,
                        "author_kind": item.author_kind
                        or ("human" if item.author_id else "unknown"),
                    }
                    for item in reversed(history)
                ],
                "pin_placement_hint": pin.scene_object_id,
            }

    async def read_scene(self, bound: BoundTurn) -> tuple[dict, int]:
        async with self.sessions() as session:
            # SQLite does not automatically start a snapshot on SELECT.
            await session.execute(text("BEGIN"))
            await self.require_current_turn(session, bound)
            revision = await session.scalar(
                select(ProjectRecord.revision).where(ProjectRecord.id == bound.project_id)
            )
            rows = (
                await session.execute(
                    select(
                        Placement,
                        Asset.name,
                        Asset.tags,
                        AssetFile.format,
                        AssetFile.size_bytes,
                        AssetFile.bbox,
                    )
                    .outerjoin(Asset, Asset.id == Placement.library_asset_id)
                    .outerjoin(
                        AssetFile,
                        (AssetFile.asset_id == Placement.library_asset_id)
                        & (AssetFile.id == Placement.library_asset_file_id),
                    )
                    .where(Placement.project_id == bound.project_id)
                    .order_by(Placement.sort_order)
                )
            ).all()
            graph = []
            for row, name, tags, file_format, size, bbox in rows:
                graph.append(
                    {
                        "id": row.id,
                        "name": row.name,
                        "parent_id": row.parent_id,
                        "kind": "skybox"
                        if row.is_skybox
                        else "light"
                        if row.light is not None
                        else "model",
                        "visible": row.visible,
                        "sort_order": row.sort_order,
                        "position": [row.position_x, row.position_y, row.position_z],
                        "quaternion": [
                            row.quaternion_x,
                            row.quaternion_y,
                            row.quaternion_z,
                            row.quaternion_w,
                        ],
                        "scale": [row.scale_x, row.scale_y, row.scale_z],
                        "primitive": json.loads(row.primitive)
                        if row.primitive is not None
                        else None,
                        "light": row.light,
                        "asset": None
                        if row.library_asset_id is None
                        else {
                            "id": row.library_asset_id,
                            "file_id": row.library_asset_file_id,
                            "name": name,
                            "tags": tags,
                            "format": file_format,
                            "size_bytes": size,
                            "bbox": bbox,
                        },
                    }
                )
        assert revision is not None
        return {"placements": graph}, revision

    async def validate_scene_operations(self, session, bound: BoundTurn, operations):
        # Use the same typed payload as a manual proposal, with a much narrower
        # allowlist. Validate live placement relationships without running writes.
        await self.require_current_turn(session, bound)
        placements = {
            row.id: row
            for row in await session.scalars(
                select(Placement).where(Placement.project_id == bound.project_id)
            )
        }
        for op in operations:
            if not isinstance(
                op,
                (
                    SceneDiffUpdateModel,
                    SceneDiffUpdateLight,
                    SceneDiffDeleteModel,
                    SceneDiffDeleteLight,
                ),
            ):
                raise ToolRejected(
                    "Only model/light transforms, visibility and typed deletion are allowed"
                )
            row = placements.get(op.object_id)
            is_model = isinstance(op, (SceneDiffUpdateModel, SceneDiffDeleteModel))
            if row is None or row.is_skybox or (row.light is None) != is_model:
                raise ToolRejected(
                    "The target is not an existing placement of the required kind in this scene"
                )
            if isinstance(op, (SceneDiffDeleteModel, SceneDiffDeleteLight)):
                if any(child.parent_id == row.id for child in placements.values()):
                    raise ToolRejected("A parent cannot be deleted while it has surviving children")
                await require_unreferenced_placement(session, row.id)
                del placements[row.id]
            else:
                allowed = (
                    {"position", "quaternion", "scale", "visible"} if is_model else {"visible"}
                )
                if not is_model and row.light["type"] == "point":
                    allowed.add("position")
                if op.changes.keys() - allowed:
                    raise ToolRejected(
                        "Changes are outside the allowed transform/visibility fields"
                    )

    async def finish(self, bound: BoundTurn, reply: str | None) -> str | None:
        # Final text is untrusted worker output, not proof of any tool action.
        if isinstance(reply, str):
            reply = reply.strip()
            if len(reply) > MAX_COMMENT_LENGTH:
                prefix = reply[: MAX_COMMENT_LENGTH - len(TRUNCATION_NOTICE)].rstrip()
                reply = prefix + TRUNCATION_NOTICE
            try:
                reply = REPLY_TEXT.validate_python(reply)
            except ValidationError:
                reply = None
        else:
            reply = None
        events = []
        async with self._commit(events) as session:
            current = await lock_project_revision(session, bound.project_id)
            pin = await self._leased_pin(session, bound)
            if current is None or pin is None:
                return None
            owner = None
            if reply is not None:
                with suppress(TurnStale):
                    _, owner = await self.require_current_turn(session, bound)
            pin.hermes_turn_message_id = None
            if owner is None or reply is None:
                return None
            await advance_project_revision(session, bound.project_id, current)
            message = append_reply(
                session, pin.id, reply, author_id=bound.author_id, author_kind="local_agent"
            )
            message.hermes_reply_to_sequence = owner.sequence
            events.append(CommentEvent.message("created", bound.project_id, pin.id, message.id))
            return message.id
