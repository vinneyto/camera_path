from contextvars import ContextVar

from sqlalchemy import delete, event
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.comment_scene_diff import SceneProposalRecord
from camera_path.persistence.scene_edit_history import SceneEditHistoryRecord
from camera_path.services.scene_history_operations import read_scene_rows, scene_operations

current_undo_manager: ContextVar["UndoManager | None"] = ContextVar(
    "scene_undo_manager", default=None
)


async def clear_project_history(session: AsyncSession, project_id: str) -> None:
    await session.execute(
        delete(SceneEditHistoryRecord).where(SceneEditHistoryRecord.project_id == project_id)
    )


class UndoManager:
    """Stage a single logical edit alongside its scene transaction."""

    def __init__(self, project_id: str, label: str) -> None:
        self.project_id = project_id
        self.label = label
        self.user_id: str | None = None
        self._session: AsyncSession | None = None

    async def begin(self, session: AsyncSession, project_id: str, revision: int) -> None:
        if not self.user_id or project_id != self.project_id or self._session is session:
            return

        self._session = session
        before = await session.run_sync(read_scene_rows, project_id)
        user_id = self.user_id

        @event.listens_for(session.sync_session, "before_commit")
        def save(sync_session):
            if sync_session.in_nested_transaction():
                return
            sync_session.flush()
            operations = scene_operations(before, read_scene_rows(sync_session, project_id))
            if not any(
                operation.table != SceneProposalRecord.__tablename__ for operation in operations
            ):
                return
            history = SceneEditHistoryRecord.__table__
            sync_session.execute(
                delete(history).where(
                    history.c.project_id == project_id,
                    history.c.user_id == user_id,
                    history.c.undone.is_(True),
                )
            )
            sync_session.add(
                SceneEditHistoryRecord(
                    project_id=project_id,
                    user_id=user_id,
                    revision=revision,
                    label=self.label,
                    operations=[operation.model_dump(mode="json") for operation in operations],
                )
            )
