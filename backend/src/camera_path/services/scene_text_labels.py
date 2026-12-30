from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, BeforeValidator, ConfigDict, Field, with_config
from sqlalchemy.orm.attributes import flag_modified
from typing_extensions import TypedDict

from camera_path.models import new_id, timeline_target_key
from camera_path.persistence.records import SceneTextLabelRecord
from camera_path.repositories.scene_object import SceneObjectRepository
from camera_path.repositories.scene_text_label import SceneTextLabelRepository
from camera_path.services.revisions import advance_project_revision

MAX_WORLD_COORDINATE = 1_000_000_000


def _admit_coordinate(value: object) -> object:
    # Reject huge Python integers before Pydantic tries to convert them to floats.
    if type(value) is int and abs(value) > MAX_WORLD_COORDINATE:
        raise ValueError(f"Coordinate must be within ±{MAX_WORLD_COORDINATE} world units")
    return value


def _validate_text(value: str) -> str:
    if not value.strip() or "\x00" in value:
        raise ValueError("Text must contain non-whitespace content and no NUL characters")
    return value  # Never rewrite accepted source, including its line endings.


def _require_changes(value: object) -> object:
    if isinstance(value, dict) and not value:
        raise ValueError("Specify at least one scene text label field to change")
    return value


Coordinate = Annotated[
    float,
    Field(strict=True, allow_inf_nan=False, ge=-MAX_WORLD_COORDINATE, le=MAX_WORLD_COORDINATE),
    BeforeValidator(_admit_coordinate),
]
Position = Annotated[
    tuple[Coordinate, Coordinate, Coordinate], Field(description="World-space [x, y, z] point.")
]
LabelText = Annotated[
    str,
    Field(
        strict=True,
        min_length=1,
        max_length=8192,
        description="Authored text preserved verbatim; whitespace-only and NUL are rejected.",
    ),
    AfterValidator(_validate_text),
]
LineMode = Annotated[
    Literal["single-line", "multiline"],
    Field(description="Single-line never wraps and ellipsizes fixed-width overflow."),
]
LabelFormat = Annotated[
    Literal["plain", "markdown"],
    Field(description="Plain text or safe Markdown; no raw HTML or active content."),
]
LabelWidth = Annotated[
    Annotated[int, Field(strict=True, ge=48, le=1024)] | None,
    Field(description="Fixed outer width in CSS pixels. Null fits to the content."),
]
LabelHeight = Annotated[
    Annotated[int, Field(strict=True, ge=32, le=768)] | None,
    Field(description="Scrollable multiline height cap in CSS pixels. Null disables scrolling."),
]


class SceneTextLabelCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    position: Position
    text: LabelText
    line_mode: LineMode = "single-line"
    format: LabelFormat = "plain"
    width_px: LabelWidth = None
    max_height_px: LabelHeight = None


@with_config(ConfigDict(extra="forbid", json_schema_extra={"minProperties": 1}))
class SceneTextLabelUpdate(TypedDict, total=False):
    position: Position
    text: LabelText
    line_mode: LineMode
    format: LabelFormat
    width_px: LabelWidth
    max_height_px: LabelHeight


LabelChanges = Annotated[SceneTextLabelUpdate, BeforeValidator(_require_changes)]


class SceneTextLabel(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    position: Position
    text: LabelText
    line_mode: LineMode
    format: LabelFormat
    width_px: LabelWidth
    max_height_px: LabelHeight


class SceneTextLabelService:
    def __init__(self, repository: SceneTextLabelRepository) -> None:
        self.repository = repository

    async def list(self, project_id: str) -> tuple[list[SceneTextLabel], int]:
        records, revision = await self.repository.list(project_id)
        return [SceneTextLabel.model_validate(record) for record in records], revision

    async def get(self, project_id: str, label_id: str) -> tuple[SceneTextLabel, int]:
        record, revision = await self.repository.get(project_id, label_id)
        return SceneTextLabel.model_validate(record), revision

    async def create(
        self, project_id: str, data: SceneTextLabelCreate, expected: int
    ) -> tuple[SceneTextLabel, int]:
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = SceneTextLabelRecord(
                id=new_id(), project_id=project_id, **data.model_dump(mode="json")
            )
            result = SceneTextLabel.model_validate(record)
            session.add(record)
        return result, revision

    async def update(
        self, project_id: str, label_id: str, changes: SceneTextLabelUpdate, expected: int
    ) -> tuple[SceneTextLabel, int]:
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = await self.repository.get_in_write(session, project_id, label_id)
            for field, value in changes.items():
                setattr(record, field, value)
            if "position" in changes:
                # JSON distinguishes +0.0 from -0.0, unlike ORM equality.
                flag_modified(record, "position")
            result = SceneTextLabel.model_validate(record)
        return result, revision

    async def delete(self, project_id: str, label_id: str, expected: int) -> int:
        async with self.repository.sessions.begin() as session:
            revision = await advance_project_revision(session, project_id, expected)
            record = await self.repository.get_in_write(session, project_id, label_id)
            await SceneObjectRepository.retire_timeline_targets(
                session, project_id, {timeline_target_key("text_label", label_id)}
            )
            await session.delete(record)
        return revision
