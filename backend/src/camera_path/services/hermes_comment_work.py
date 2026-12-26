"""Server-owned conversation turns and scoped Hermes scene tools."""

import json
import sqlite3
from collections import defaultdict
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from typing import Annotated

from pydantic import StringConstraints, TypeAdapter, ValidationError
from sqlalchemy import and_, func, select, text, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from camera_path.persistence.comment_proposals import (
    CommentProposalVersionRecord as ProposalVersion,
)
from camera_path.persistence.comment_proposals import CommentToolActivityRecord as ToolActivity
from camera_path.persistence.comment_scene_diff import CommentSceneDiffRecord as ManualDraft
from camera_path.persistence.comment_threads import CommentMessageRecord as Message
from camera_path.persistence.records import (
    CommentPinRecord as Pin,
)
from camera_path.persistence.records import (
    ProjectRecord,
)
from camera_path.repositories.exceptions import ReferenceConflictError
from camera_path.services.comment_events import CommentEvent, CommentEventHub
from camera_path.services.comment_pins import (
    MAX_COMMENT_LENGTH,
    CommentText,
    append_reply,
    comment_time,
)
from camera_path.services.comment_proposal_graph import (
    PlacementGraph,
    load_placement_graph,
    proposal_summary,
)
from camera_path.services.comment_scene_diffs import OperationList
from camera_path.services.hermes_comment_protocol import MAX_CONTEXT_BYTES, conversation_bytes
from camera_path.services.hermes_scene_query import (
    BoundTurn,
    ProposalFence,
    SceneInspection,
    ScenePage,
    ToolRejected,
    TurnStale,
    select_page,
)
from camera_path.services.io import finish_on_cancel
from camera_path.services.revisions import advance_project_revision, lock_project_revision
from camera_path.services.scene_diff_operations import (
    SceneDiffDeleteLight,
    SceneDiffDeleteModel,
    SceneDiffObject,
    SceneDiffUpdateLight,
    SceneDiffUpdateModel,
    require_unreferenced_placement,
)

REPLY_TEXT = TypeAdapter(CommentText)
TRUNCATION_NOTICE = "\n\n[Reply truncated to fit this comment.]"
HISTORY_LIMIT = 12
PROPOSAL_HISTORY_LIMIT = 4
QUERY_TOOL = "query_scene_objects"
# Keep the public/persisted activity label for historic records and clients.
INSPECTION_ACTIVITY = "read_scene"
ACTIVITY_TEXT = {
    INSPECTION_ACTIVITY: ("Inspecting scene", "Inspected scene", "Scene inspection failed"),
    "create_proposal": ("Preparing proposal", "Published proposal", "Proposal was not published"),
}
DELETE_OPERATIONS = (SceneDiffDeleteModel, SceneDiffDeleteLight)
ALLOWED_OPERATIONS = (*DELETE_OPERATIONS, SceneDiffUpdateModel, SceneDiffUpdateLight)


class ProposalArgs(SceneDiffObject):
    operations: OperationList
    # Accept a model summary in the tool protocol, but derive visible audit text
    # from typed operations rather than copying any untrusted string argument.
    summary: Annotated[
        str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=500)
    ]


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
        events = []
        async with self._commit(events) as session:
            await session.execute(
                update(Pin)
                .where(Pin.hermes_turn_message_id.is_not(None))
                .values(hermes_turn_message_id=None)
            )
            rows = await session.execute(
                select(ToolActivity, Message, Pin)
                .join(Message, Message.id == ToolActivity.message_id)
                .join(Pin, Pin.id == Message.pin_id)
                .where(ToolActivity.state == "started")
            )
            for activity, message, pin in rows:
                self._settle_activity(activity, message, False)
                events.append(CommentEvent.message("updated", pin.project_id, pin.id, message.id))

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

    @classmethod
    async def retire_pin_turn(cls, session: AsyncSession, pin: Pin) -> None:
        """Retire a scoped pin's work inside the transaction that suspends it."""
        pin.hermes_turn_message_id = None
        await session.execute(
            update(Message)
            .where(Message.pin_id == pin.id, Message.hermes_pending.is_(True))
            .values(hermes_pending=False)
        )
        rows = await session.execute(
            select(ToolActivity, Message)
            .join(Message, Message.id == ToolActivity.message_id)
            .where(Message.pin_id == pin.id, ToolActivity.state == "started")
        )
        for activity, message in rows:
            cls._settle_activity(activity, message, False)

    async def read_conversation(self, bound: BoundTurn) -> dict:
        async with self.sessions() as session:
            # SQLite does not automatically start a snapshot on SELECT.
            await session.execute(text("BEGIN"))
            pin, owner = await self.require_current_turn(session, bound)
            context = {
                "message": owner.text,
                "prior_messages": [],
                "pin_placement_hint": pin.scene_object_id,
                "prior_proposals": [],
            }
            # Every eligible group includes its original note, so the latest
            # HISTORY_LIMIT roots suffice. Membership uses the real sequence, not
            # the display slot; even replies posted after the new input count.
            group = func.coalesce(Message.hermes_reply_to_sequence, Message.sequence)
            prior_pin = Message.pin_id == pin.id
            is_root = Message.hermes_reply_to_sequence.is_(None)
            display_order = func.coalesce(Message.display_sequence, Message.sequence)
            recent_roots = (
                select(Message.sequence)
                .where(prior_pin, is_root, Message.sequence < owner.sequence)
                .order_by(display_order.desc(), Message.sequence.desc())
                .limit(HISTORY_LIMIT)
            )
            version_link = and_(
                ProposalVersion.version_id == Message.id, ProposalVersion.pin_id == pin.id
            )
            is_dialogue = (
                ~select(ToolActivity.message_id)
                .where(ToolActivity.message_id == Message.id)
                .exists()
            )
            # Count all members before loading any dialogue text or proposal JSON.
            counts = await session.execute(
                select(
                    group,
                    func.count().filter(is_dialogue),
                    func.count(ProposalVersion.version_id),
                )
                .select_from(Message)
                .outerjoin(ProposalVersion, version_link)
                .where(prior_pin, group.in_(recent_roots))
                .group_by(group)
                .order_by(func.max(display_order).filter(is_root).desc(), group.desc())
            )
            groups = []  # Newest first; both source caps keep a chronological suffix.
            message_count = proposal_count = 0
            for sequence, messages, proposals in counts:
                message_count += messages
                proposal_count += proposals
                if message_count > HISTORY_LIMIT or proposal_count > PROPOSAL_HISTORY_LIMIT:
                    break
                groups.append(sequence)
            if not groups:
                return context

            selection = (prior_pin, group.in_(groups))
            history = await session.execute(
                select(group, Message.text, Message.author_kind, Message.author_id)
                .where(*selection, is_dialogue)
                .order_by(Message.sequence)
            )
            versions = await session.execute(
                select(
                    group,
                    ProposalVersion.version_id,
                    ProposalVersion.number,
                    ProposalVersion.summary,
                    ProposalVersion.operations,
                )
                .select_from(Message)
                .join(ProposalVersion, version_link)
                .where(*selection)
                .order_by(ProposalVersion.number)
            )
            messages_by_turn = defaultdict(list)
            proposals_by_turn = defaultdict(list)
            for sequence, message, author_kind, author_id in history:
                messages_by_turn[sequence].append(
                    {
                        "text": message,
                        "author_kind": author_kind or ("human" if author_id else "unknown"),
                    }
                )
            for sequence, version_id, number, summary, operations in versions:
                proposals_by_turn[sequence].append(
                    {
                        "version_id": version_id,
                        "number": number,
                        "summary": summary,
                        "operations": operations,
                    }
                )
            # Trim the same groups for byte size, without shortening the trigger
            # or any immutable proposal payload.
            for sequence in groups:
                extended = {
                    **context,
                    "prior_messages": messages_by_turn[sequence] + context["prior_messages"],
                    "prior_proposals": proposals_by_turn[sequence] + context["prior_proposals"],
                }
                if len(conversation_bytes(extended)) > MAX_CONTEXT_BYTES:
                    break  # Keep a chronological suffix, including at the byte boundary.
                context = extended
            return context

    @staticmethod
    async def _proposal_fence(session: AsyncSession, pin_id: str) -> ProposalFence:
        manual = (
            await session.execute(
                select(ManualDraft.revision, ManualDraft.applied_scene_revision).where(
                    ManualDraft.pin_id == pin_id
                )
            )
        ).one_or_none()
        latest = await session.scalar(
            select(func.max(ProposalVersion.number)).where(ProposalVersion.pin_id == pin_id)
        )
        return (
            None if manual is None else (manual.revision, manual.applied_scene_revision),
            latest or 0,
        )

    @staticmethod
    def scene_inspection(bound: BoundTurn) -> SceneInspection:
        return SceneInspection(bound)

    async def query_scene_objects(
        self, bound: BoundTurn, inspection: SceneInspection, args: dict
    ) -> ScenePage:
        inspection.require_bound(bound)
        async with self.sessions() as session:
            # SQLite does not automatically start a snapshot on SELECT.
            await session.execute(text("BEGIN"))
            await self.require_current_turn(session, bound)
            revision = await session.scalar(
                select(ProjectRecord.revision).where(ProjectRecord.id == bound.project_id)
            )
            assert revision is not None
            fence = inspection.fence
            if fence is None:
                fence = await self._proposal_fence(session, bound.pin_id)
            return await select_page(session, inspection, revision, fence, args)

    async def begin_tool(self, bound: BoundTurn, tool: str) -> str:
        if tool not in {QUERY_TOOL, "create_proposal"}:
            raise ToolRejected("Tool is not allowed in this turn")
        if tool == QUERY_TOOL:
            tool = INSPECTION_ACTIVITY
        events = []
        async with self._commit(events) as session:
            # Serialize against scene/thread writes, but leave the project ETag
            # alone. Managed activity uses no-store thread reads and invalidation.
            await lock_project_revision(session, bound.project_id)
            pin, owner = await self.require_current_turn(session, bound)
            message = append_reply(
                session,
                pin.id,
                ACTIVITY_TEXT[tool][0],
                author_id=bound.author_id,
                author_kind="local_agent",
            )
            message.hermes_reply_to_sequence = owner.sequence
            await session.flush()  # The relational activity references this exact message.
            session.add(
                ToolActivity(
                    message_id=message.id,
                    turn_message_id=bound.message_id,
                    turn_message_version=bound.message_version,
                    tool=tool,
                    state="started",
                )
            )
            events.append(CommentEvent.message("created", bound.project_id, pin.id, message.id))
            return message.id

    @staticmethod
    def _settle_activity(activity, message, success: bool) -> None:
        activity.state = "succeeded" if success else "failed"
        activity.finished_at = comment_time()
        message.text = ACTIVITY_TEXT[activity.tool][1 if success else 2]

    @staticmethod
    def _activity_query(bound: BoundTurn):
        return (
            select(ToolActivity, Message)
            .join(Message, Message.id == ToolActivity.message_id)
            .join(Pin, Pin.id == Message.pin_id)
            .where(
                Pin.project_id == bound.project_id,
                Message.pin_id == bound.pin_id,
                Message.author_id == bound.author_id,
                Message.author_kind == "local_agent",
                ToolActivity.turn_message_id == bound.message_id,
                ToolActivity.turn_message_version == bound.message_version,
            )
        )

    async def finish_tool(self, bound: BoundTurn, activity_id: str, *, success: bool) -> None:
        events = []
        async with self._commit(events) as session:
            revision = await lock_project_revision(session, bound.project_id)
            if success:
                await self.require_current_turn(session, bound)
            if revision is None:
                return
            row = (
                await session.execute(
                    self._activity_query(bound).where(ToolActivity.message_id == activity_id)
                )
            ).one_or_none()
            if row is None or row[0].state != "started":
                if success:
                    raise TurnStale("The bound scene inspection is no longer active")
                return
            activity, message = row
            if success and activity.tool != INSPECTION_ACTIVITY:
                raise ToolRejected("Publication can only succeed with a committed version")
            self._settle_activity(activity, message, success)
            events.append(
                CommentEvent.message("updated", bound.project_id, bound.pin_id, message.id)
            )

    async def publish(
        self, bound: BoundTurn, activity_id: str, inspection: SceneInspection, raw: dict
    ) -> dict:
        inspection.require_bound(bound)
        try:
            data = ProposalArgs.model_validate(raw)
        except ValidationError as error:
            raise ToolRejected("Invalid proposal operations or summary") from error
        if inspection.fence is None:
            raise ToolRejected("Query the target placements before proposing changes")
        self._require_operation_types(data.operations)
        targets = inspection.require_targets(data.operations, deletion_types=DELETE_OPERATIONS)
        expected = {
            "version_id": activity_id,
            "pin_id": bound.pin_id,
            "turn_message_id": bound.message_id,
            "number": inspection.fence[1] + 1,
            "operations": data.model_dump(mode="json", include={"operations"})["operations"],
            "summary": proposal_summary(data.operations),
        }
        try:
            await self._write_proposal(bound, inspection, targets, data.operations, expected)
        except (DBAPIError, sqlite3.Error):
            # A commit failure can be reported after SQLite committed. Never replay
            # the write. Only exact, scoped readback may recover its tool outcome.
            if "dependency_fingerprint" not in expected or not await self._publication_matches(
                bound, expected
            ):
                raise
            self.events.publish_committed(
                CommentEvent.message(
                    "updated",
                    bound.project_id,
                    bound.pin_id,
                    activity_id,
                )
            )
        else:
            if not await self._publication_matches(bound, expected):
                raise ToolRejected("Could not confirm the exact published proposal")
        return {key: expected[key] for key in ("version_id", "number", "summary")}

    async def _write_proposal(self, bound, inspection, targets, operations, expected):
        activity_id = expected["version_id"]
        events = []
        async with self._commit(events) as session:
            revision = await lock_project_revision(session, bound.project_id)
            row = (
                await session.execute(
                    self._activity_query(bound).where(ToolActivity.message_id == activity_id)
                )
            ).one_or_none()
            if row is None or row[0].tool != "create_proposal":
                raise ToolRejected("No authorized publication invocation")
            activity, message = row
            if activity.state == "succeeded":
                # Check the canonical request against the already committed
                # version, with its original server-derived compatibility data.
                saved = await session.get(ProposalVersion, activity_id)
                if saved is None:
                    raise ToolRejected("Could not confirm the exact published proposal")
                expected.update(
                    base_scene_revision=saved.base_scene_revision,
                    asset_files=saved.asset_files,
                    dependency_fingerprint=saved.dependency_fingerprint,
                )
                return
            if activity.state != "started":
                raise ToolRejected("Publication invocation already ended")
            await self.require_current_turn(session, bound)
            if await self._proposal_fence(session, bound.pin_id) != inspection.fence:
                raise TurnStale("A proposal changed after the scene was inspected")
            if (
                await session.scalar(
                    select(ProposalVersion.version_id).where(
                        ProposalVersion.pin_id == bound.pin_id,
                        ProposalVersion.turn_message_id == bound.message_id,
                    )
                )
                is not None
            ):
                raise ToolRejected("This turn already published a proposal")
            graph = await load_placement_graph(session, bound.project_id, targets=targets)
            inspection.require_current(graph, operations, deletion_types=DELETE_OPERATIONS)
            try:
                await self.validate_scene_operations(session, bound, operations, graph=graph)
            except ReferenceConflictError as error:
                raise ToolRejected("A placement is referenced by a comment thread") from error
            dependencies = graph.dependencies(operations)
            if dependencies is None:
                raise ToolRejected("A proposal placement dependency is not available")
            dependency_fingerprint, assets = dependencies
            expected.update(
                base_scene_revision=revision,
                asset_files=[item.model_dump(mode="json") for item in assets],
                dependency_fingerprint=dependency_fingerprint,
            )
            session.add(ProposalVersion(**expected))
            self._settle_activity(activity, message, True)
            events.append(
                CommentEvent.message("updated", bound.project_id, bound.pin_id, activity_id)
            )

    async def _publication_matches(self, bound, expected) -> bool:
        async with self.sessions() as session:
            row = (
                await session.execute(
                    self._activity_query(bound)
                    .join(ProposalVersion, ProposalVersion.version_id == ToolActivity.message_id)
                    .add_columns(ProposalVersion)
                    .where(
                        ToolActivity.message_id == expected["version_id"],
                        ToolActivity.tool == "create_proposal",
                        ToolActivity.state == "succeeded",
                    )
                )
            ).one_or_none()
            if row is None:
                return False
            # JSON objects are order-independent; values are exact after input
            # normalization. Python numeric equality would lose signed zero.
            actual = {key: getattr(row[2], key) for key in expected}
            return json.dumps(actual, sort_keys=True) == json.dumps(expected, sort_keys=True)

    @staticmethod
    def _require_operation_types(operations):
        if any(not isinstance(op, ALLOWED_OPERATIONS) for op in operations):
            raise ToolRejected(
                "Only model/light transforms, visibility and typed deletion are allowed"
            )

    async def validate_scene_operations(
        self, session, bound: BoundTurn, operations, *, graph: PlacementGraph | None = None
    ):
        # Use the same typed payload as a manual proposal, with a much narrower
        # allowlist. Validate live placement relationships without running writes.
        await self.require_current_turn(session, bound)
        self._require_operation_types(operations)
        if graph is None:
            graph = await load_placement_graph(
                session, bound.project_id, targets={op.object_id for op in operations}
            )
        removed = set()
        for op in operations:
            object_id = op.object_id
            row = graph.placements.get(object_id)
            is_model = isinstance(op, (SceneDiffUpdateModel, SceneDiffDeleteModel))
            if (
                row is None
                or object_id in removed
                or row["kind"] != ("model" if is_model else "light")
            ):
                raise ToolRejected(
                    "The target is not an existing placement of the required kind in this scene"
                )
            if isinstance(op, DELETE_OPERATIONS):
                if any(child not in removed for child in graph.children.get(object_id, ())):
                    raise ToolRejected("A parent cannot be deleted while it has surviving children")
                await require_unreferenced_placement(session, object_id)
                removed.add(object_id)
            else:
                allowed = (
                    {"position", "quaternion", "scale", "visible"} if is_model else {"visible"}
                )
                if not is_model and row["light"]["type"] == "point":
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
            pending = (
                await session.execute(
                    self._activity_query(bound).where(ToolActivity.state == "started")
                )
            ).all()
            for activity, message in pending:
                self._settle_activity(activity, message, False)
                events.append(CommentEvent.message("updated", bound.project_id, pin.id, message.id))
            if owner is None or reply is None:
                return None
            await advance_project_revision(session, bound.project_id, current)
            message = append_reply(
                session, pin.id, reply, author_id=bound.author_id, author_kind="local_agent"
            )
            message.hermes_reply_to_sequence = owner.sequence
            events.append(CommentEvent.message("created", bound.project_id, pin.id, message.id))
            return message.id
