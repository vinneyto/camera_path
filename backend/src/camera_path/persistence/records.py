from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from uuid import uuid4

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    Float,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    LargeBinary,
    Text,
    UniqueConstraint,
    false,
    text,
    true,
)
from sqlalchemy import (
    Enum as SqlEnum,
)
from sqlalchemy.orm import (
    DeclarativeBase,
    Mapped,
    column_property,
    composite,
    mapped_column,
    relationship,
)

from camera_path.models import CameraAim, CameraOrientation, FollowPathAim, LookAtPointAim
from camera_path.persistence.enums import (
    AimDirection,
    AimKind,
    ChatRole,
    CommentThreadStatus,
    CurveLaw,
    FocusKind,
    Interpolation,
    JobStatus,
    LibraryAssetStatus,
    LiftAxis,
    SegmentKind,
    SpiralDirection,
)
from camera_path.persistence.skybox import has_skybox_file


def enum_column(enum_type: type, constraint_name: str) -> SqlEnum:
    return SqlEnum(
        enum_type,
        values_callable=lambda values: [member.value for member in values],
        name=constraint_name,
        native_enum=False,
        create_constraint=True,
        validate_strings=True,
    )


@dataclass(frozen=True)
class Vector3:
    x: float
    y: float
    z: float

    def as_tuple(self) -> tuple[float, float, float]:
        return self.x, self.y, self.z


class Base(DeclarativeBase):
    pass


class UserSettingsRecord(Base):
    __tablename__ = "user_settings"
    gaussian_dpr: Mapped[str] = mapped_column(Text, nullable=False, server_default="1x")

    user_id: Mapped[str] = mapped_column(Text, primary_key=True)
    webgpu_tile_renderer: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false()
    )
    show_grid: Mapped[bool] = mapped_column(Boolean, default=True, server_default=true())


class EditorSettingsRecord(Base):
    __tablename__ = "editor_settings"

    # The login slot is reused on account recreation; use the stable account ID instead.
    user_id: Mapped[str] = mapped_column(Text, primary_key=True)
    webgpu_tile_renderer: Mapped[bool | None] = mapped_column(Boolean)
    show_grid: Mapped[bool | None] = mapped_column(Boolean)
    gaussian_dpr: Mapped[str | None] = mapped_column(Text)
    accent_color: Mapped[str | None] = mapped_column(Text)
    invert_touch_camera_scroll: Mapped[bool | None] = mapped_column(Boolean)
    invert_wheel_camera_scroll: Mapped[bool | None] = mapped_column(Boolean)


class ProjectRecord(Base):
    __tablename__ = "projects"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    cover_version: Mapped[str | None] = mapped_column(Text)
    bbox: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    viewport_appearance: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    trajectory_objects: Mapped[list[dict] | None] = mapped_column(JSON(none_as_null=True))
    cover_image: Mapped[bytes | None] = mapped_column(LargeBinary, deferred=True)
    scene_object_sequence: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )
    chat_generation: Mapped[int] = mapped_column(
        Integer, nullable=False, default=0, server_default="0"
    )


class ProjectTimelineRecord(Base):
    __tablename__ = "project_timelines"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    data: Mapped[dict] = mapped_column(JSON, nullable=False)


class ProjectDuplicateReceipt(Base):
    __tablename__ = "project_duplicate_receipts"

    source_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    actor_id: Mapped[str] = mapped_column(Text, primary_key=True)
    request_id: Mapped[str] = mapped_column(Text, primary_key=True)
    source_revision: Mapped[int] = mapped_column(Integer)
    requested_name: Mapped[str | None] = mapped_column(Text)
    # Keep a tombstone if the result is deleted: an old retry is not a new copy.
    copy_id: Mapped[str | None] = mapped_column(
        ForeignKey("projects.id", ondelete="SET NULL"), index=True
    )


class LegacyChatTurnReceipt(Base):
    __tablename__ = "legacy_chat_turn_receipts"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    message_id: Mapped[str] = mapped_column(Text, primary_key=True)
    generation: Mapped[int] = mapped_column(Integer, nullable=False)
    reply_id: Mapped[str] = mapped_column(Text, unique=True, nullable=False)


class McpKeyRecord(Base):
    __tablename__ = "mcp_keys"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    name: Mapped[str] = mapped_column(Text, nullable=False)
    digest: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    can_write: Mapped[bool] = mapped_column(Boolean, nullable=False)
    scene_read: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    scene_write: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )


class LibraryAssetRecord(Base):
    __tablename__ = "library_assets"
    __table_args__ = (
        UniqueConstraint("job_id", "job_position", name="uq_library_assets_job_position"),
        UniqueConstraint("thumbnail_key", name="uq_library_assets_thumbnail_key"),
        CheckConstraint(
            "(job_id IS NULL AND job_position IS NULL) OR "
            "(job_id IS NOT NULL AND job_position IS NOT NULL AND job_position >= 0)",
            name="ck_library_assets_job_position",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    job_id: Mapped[str | None] = mapped_column(
        ForeignKey("jobs.id", name="fk_library_assets_job_id", ondelete="RESTRICT"),
        index=True,
    )
    job_position: Mapped[int | None] = mapped_column(Integer)
    job: Mapped[JobRecord | None] = relationship(back_populates="assets", lazy="raise")
    thumbnail_key: Mapped[str | None] = mapped_column(Text)
    bbox: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    glb_decomposition: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    tags: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list, server_default="[]")
    files: Mapped[list[LibraryAssetFileRecord]] = relationship(
        lazy="selectin", cascade="all, delete-orphan", order_by="LibraryAssetFileRecord.position"
    )
    name: Mapped[str] = mapped_column(Text, nullable=False)
    format: Mapped[str] = mapped_column(Text, nullable=False)
    object_key: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    status: Mapped[LibraryAssetStatus] = mapped_column(
        enum_column(LibraryAssetStatus, "ck_library_assets_status"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    default_rotation_x_deg: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    default_rotation_y_deg: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    default_rotation_z_deg: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    default_scale: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    default_offset_x: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    default_offset_y: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    default_offset_z: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)


class JobRecord(Base):
    __tablename__ = "jobs"
    __table_args__ = (
        CheckConstraint(
            "(type IS NULL AND input IS NULL) OR (type IS NOT NULL AND input IS NOT NULL)",
            name="ck_jobs_input_type",
        ),
        CheckConstraint(
            "(status IN ('succeeded','failed','cancelled','stopped') AND completed_at IS NOT NULL) "
            "OR "
            "(status IN ('draft','queued','running','stopping') AND completed_at IS NULL)",
            name="ck_jobs_completion",
        ),
        CheckConstraint(
            "definition IS NULL OR (type IS NULL AND input IS NULL AND execution IS NOT NULL)",
            name="ck_jobs_pass_definition",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    name: Mapped[str | None] = mapped_column(Text)
    scene_placement: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, index=True)
    type: Mapped[str | None] = mapped_column(Text)
    input: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    definition: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    execution: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    status: Mapped[JobStatus] = mapped_column(
        enum_column(JobStatus, "ck_jobs_status"),
        nullable=False,
        default=JobStatus.DRAFT,
        server_default="draft",
    )
    error: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    generation_dispatch_pending: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    assets: Mapped[list[LibraryAssetRecord]] = relationship(
        back_populates="job",
        lazy="selectin",
        order_by="LibraryAssetRecord.job_position",
        passive_deletes="all",
    )


# Retain the historical table for existing databases and migration tooling.
class JobChatTurnRecord(Base):
    __tablename__ = "job_chat_turns"
    __table_args__ = (
        UniqueConstraint("job_id", "id", name="uq_job_chat_turn"),
        Index("ix_job_chat_turn_order", "job_id", "sequence"),
    )

    sequence: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"))
    id: Mapped[str] = mapped_column(Text, nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False)
    answer: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)


class LibraryAssetFileRecord(Base):
    __tablename__ = "library_asset_files"
    __table_args__ = (
        UniqueConstraint("object_key", name="uq_library_asset_files_object_key"),
        UniqueConstraint("asset_id", "position", name="uq_library_asset_files_position"),
        Index(
            "uq_library_asset_files_primary",
            "asset_id",
            unique=True,
            sqlite_where=text("is_primary = 1"),
        ),
    )

    asset_id: Mapped[str] = mapped_column(
        ForeignKey("library_assets.id", name="fk_library_asset_files_asset", ondelete="CASCADE"),
        primary_key=True,
    )
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    is_primary: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    format: Mapped[str] = mapped_column(Text, nullable=False)
    object_key: Mapped[str] = mapped_column(Text, nullable=False)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
    sha256: Mapped[str | None] = mapped_column(Text)
    bbox: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))


class SceneObjectRecord(Base):
    __tablename__ = "scene_objects"
    __table_args__ = (
        UniqueConstraint("project_id", "id", name="uq_scene_objects_project_id_id"),
        UniqueConstraint("project_id", "sort_order", name="uq_scene_objects_order"),
        ForeignKeyConstraint(
            ["project_id", "parent_id"],
            ["scene_objects.project_id", "scene_objects.id"],
            name="fk_scene_objects_parent",
            deferrable=True,
            initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["library_asset_id", "library_asset_file_id"],
            ["library_asset_files.asset_id", "library_asset_files.id"],
            name="fk_scene_objects_file",
            ondelete="RESTRICT",
        ),
        CheckConstraint("parent_id IS NULL OR parent_id != id", name="ck_scene_objects_parent"),
        CheckConstraint(
            "(is_group AND primitive IS NULL AND light IS NULL AND library_asset_id IS NULL"
            " AND library_asset_file_id IS NULL)"
            " OR (NOT is_group AND ("
            "(light IS NOT NULL AND primitive IS NULL AND library_asset_id IS NULL"
            " AND library_asset_file_id IS NULL AND ((parent_id IS NULL AND local_matrix IS NULL)"
            " OR COALESCE((light ->> 'type') = 'point', false)))"
            " OR (light IS NULL AND ((primitive IS NOT NULL AND library_asset_id IS NULL"
            " AND library_asset_file_id IS NULL) OR (primitive IS NULL AND library_asset_id"
            " IS NOT NULL AND library_asset_file_id IS NOT NULL)))))",
            name="ck_scene_objects_source",
        ),
        CheckConstraint(
            "scale_x > 0 AND scale_y > 0 AND scale_z > 0", name="ck_scene_objects_scale"
        ),
        Index("ix_scene_objects_parent", "project_id", "parent_id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    # Internal lifetime, independent of the public, reusable placement ID.
    incarnation: Mapped[str | None] = mapped_column(Text, default=lambda: str(uuid4()))
    name: Mapped[str] = mapped_column(Text, nullable=False)
    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    parent_id: Mapped[str | None] = mapped_column(Text)
    library_asset_id: Mapped[str | None] = mapped_column(
        ForeignKey("library_assets.id", ondelete="RESTRICT"), index=True
    )
    library_asset_file_id: Mapped[str | None] = mapped_column(Text)
    is_skybox: Mapped[bool] = column_property(
        has_skybox_file(LibraryAssetFileRecord.__table__, library_asset_id, library_asset_file_id),
        expire_on_flush=False,  # Replacements cannot change the scene-object kind.
    )
    primitive: Mapped[str | None] = mapped_column(Text)
    light: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))
    is_group: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    local_matrix: Mapped[list[float] | None] = mapped_column(JSON(none_as_null=True))
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False)
    visible: Mapped[bool] = mapped_column(nullable=False, default=True)
    position_x: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    position_y: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    position_z: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    quaternion_x: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    quaternion_y: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    quaternion_z: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
    quaternion_w: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    scale_x: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    scale_y: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)
    scale_z: Mapped[float] = mapped_column(Float, nullable=False, default=1.0)


class ProjectChildRecord:
    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )


class ProjectScopedKeyframeRecord:
    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True, index=True
    )


class AnchorRecord(ProjectChildRecord, Base):
    __tablename__ = "anchors"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    label: Mapped[str] = mapped_column(Text, nullable=False)
    surface_position: Mapped[Vector3] = composite(
        mapped_column("surface_position_x", Float, nullable=False),
        mapped_column("surface_position_y", Float, nullable=False),
        mapped_column("surface_position_z", Float, nullable=False),
    )
    surface_normal: Mapped[Vector3] = composite(
        mapped_column("surface_normal_x", Float, nullable=False),
        mapped_column("surface_normal_y", Float, nullable=False),
        mapped_column("surface_normal_z", Float, nullable=False),
    )
    lift: Mapped[float] = mapped_column(Float, nullable=False)
    lift_axis: Mapped[LiftAxis] = mapped_column(
        enum_column(LiftAxis, "ck_anchors_lift_axis"), nullable=False
    )


class CommentPinRecord(ProjectChildRecord, Base):
    __tablename__ = "comment_pins"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    proposal_id: Mapped[str | None] = mapped_column(ForeignKey("scene_proposals.id"), index=True)
    preview_origin: Mapped[bool] = mapped_column(server_default=false())
    suspended_by_anchor_id: Mapped[str | None] = mapped_column(
        ForeignKey("archived_comment_threads.anchor_id", ondelete="CASCADE")
    )
    scene_object_id: Mapped[str | None] = mapped_column(
        ForeignKey("scene_objects.id", ondelete="SET NULL"), index=True
    )
    position: Mapped[Vector3] = composite(
        mapped_column("position_x", Float, nullable=False),
        mapped_column("position_y", Float, nullable=False),
        mapped_column("position_z", Float, nullable=False),
    )
    elapsed_seconds: Mapped[float | None] = mapped_column(
        Float,
        CheckConstraint(
            "elapsed_seconds BETWEEN 0 AND 9007199254740.99",
            name="ck_comment_pins_elapsed_seconds",
        ),
    )
    status: Mapped[CommentThreadStatus] = mapped_column(
        enum_column(CommentThreadStatus, "ck_comment_pins_status"),
        server_default=CommentThreadStatus.NOT_IN_PROGRESS.value,
    )


class ScenePointRecord(ProjectChildRecord, Base):
    __tablename__ = "scene_points"
    __table_args__ = (UniqueConstraint("project_id", "id", name="uq_scene_points_project_id_id"),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    label: Mapped[str] = mapped_column(Text, nullable=False)
    position: Mapped[Vector3] = composite(
        mapped_column("position_x", Float, nullable=False),
        mapped_column("position_y", Float, nullable=False),
        mapped_column("position_z", Float, nullable=False),
    )


class DistanceMeasurementRecord(ProjectChildRecord, Base):
    __tablename__ = "distance_measurements"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    start: Mapped[Vector3] = composite(
        mapped_column("start_x", Float, nullable=False),
        mapped_column("start_y", Float, nullable=False),
        mapped_column("start_z", Float, nullable=False),
    )
    end: Mapped[Vector3] = composite(
        mapped_column("end_x", Float, nullable=False),
        mapped_column("end_y", Float, nullable=False),
        mapped_column("end_z", Float, nullable=False),
    )
    tint: Mapped[str | None] = mapped_column(Text)


class AreaMeasurementRecord(ProjectChildRecord, Base):
    __tablename__ = "area_measurements"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    vertices: Mapped[list[list[float]]] = mapped_column(JSON, nullable=False)
    tint: Mapped[str | None] = mapped_column(Text)
    # Materialize the server-derived geometry with the ring so public reads do
    # not triangulate every polygon. Store world units, not converted units.
    triangles: Mapped[list[list[int]]] = mapped_column(JSON, nullable=False)
    area_world_sq: Mapped[float] = mapped_column(Float, nullable=False)
    anchor: Mapped[list[float]] = mapped_column(JSON, nullable=False)


class SceneTextLabelRecord(ProjectChildRecord, Base):
    __tablename__ = "scene_text_labels"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    position: Mapped[list[float]] = mapped_column(JSON, nullable=False)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    line_mode: Mapped[str] = mapped_column(Text, nullable=False)
    format: Mapped[str] = mapped_column(Text, nullable=False)
    width_px: Mapped[int | None] = mapped_column(Integer)
    max_height_px: Mapped[int | None] = mapped_column(Integer)


class TrajectorySegmentRecord(ProjectChildRecord, Base):
    __tablename__ = "trajectory_segments"
    __table_args__ = (
        UniqueConstraint("project_id", "position", name="uq_trajectory_segments_position"),
        CheckConstraint(
            "(kind = 'spline' AND tension IS NOT NULL AND turns IS NULL "
            "AND direction IS NULL AND radial_law IS NULL AND axial_law IS NULL) OR "
            "(kind = 'spiral' AND tension IS NULL AND turns IS NOT NULL "
            "AND direction IS NOT NULL AND radial_law IS NOT NULL AND axial_law IS NOT NULL)",
            name="ck_segment_fields",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    kind: Mapped[SegmentKind] = mapped_column(
        enum_column(SegmentKind, "ck_trajectory_segments_kind"), nullable=False
    )
    tension: Mapped[float | None] = mapped_column(Float)
    turns: Mapped[float | None] = mapped_column(Float)
    direction: Mapped[SpiralDirection | None] = mapped_column(
        enum_column(SpiralDirection, "ck_trajectory_segments_direction")
    )
    radial_law: Mapped[CurveLaw | None] = mapped_column(
        enum_column(CurveLaw, "ck_trajectory_segments_radial_law")
    )
    axial_law: Mapped[CurveLaw | None] = mapped_column(
        enum_column(CurveLaw, "ck_trajectory_segments_axial_law")
    )
    anchors: Mapped[list[SegmentAnchorRecord]] = relationship(
        cascade="all, delete-orphan", passive_deletes=True
    )


class SegmentAnchorRecord(Base):
    __tablename__ = "segment_anchors"

    segment_id: Mapped[str] = mapped_column(
        ForeignKey("trajectory_segments.id", ondelete="CASCADE"), primary_key=True
    )
    position: Mapped[int] = mapped_column(Integer, primary_key=True)
    anchor_id: Mapped[str] = mapped_column(
        ForeignKey("anchors.id", ondelete="RESTRICT"), nullable=False, index=True
    )


class MotionProfileRecord(Base):
    __tablename__ = "motion_profiles"

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    default_speed: Mapped[float] = mapped_column(Float, nullable=False)


class SpeedKeyframeRecord(ProjectScopedKeyframeRecord, Base):
    __tablename__ = "speed_keyframes"
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    path_position: Mapped[float] = mapped_column(Float, nullable=False)
    speed: Mapped[float] = mapped_column(Float, nullable=False)
    interpolation_to_next: Mapped[Interpolation] = mapped_column(
        enum_column(Interpolation, "ck_speed_keyframes_interpolation_to_next"), nullable=False
    )


class CameraTrackRecord(Base):
    __tablename__ = "camera_tracks"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "default_aim_scene_point_id"],
            ["scene_points.project_id", "scene_points.id"],
            name="fk_camera_track_scene_point",
            deferrable=True,
            initially="DEFERRED",
        ),
        CheckConstraint(
            "(default_aim_kind = 'follow_path' AND default_aim_direction IS NOT NULL "
            "AND default_aim_scene_point_id IS NULL) OR "
            "(default_aim_kind = 'look_at_point' AND default_aim_direction IS NULL "
            "AND default_aim_scene_point_id IS NOT NULL)",
            name="ck_camera_track_aim",
        ),
    )

    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    default_aim_kind: Mapped[AimKind] = mapped_column(
        enum_column(AimKind, "ck_camera_tracks_default_aim_kind"), nullable=False
    )
    default_aim_direction: Mapped[AimDirection | None] = mapped_column(
        enum_column(AimDirection, "ck_camera_tracks_default_aim_direction")
    )
    default_aim_scene_point_id: Mapped[str | None] = mapped_column(Text)
    world_up: Mapped[Vector3] = composite(
        mapped_column("world_up_x", Float, nullable=False),
        mapped_column("world_up_y", Float, nullable=False),
        mapped_column("world_up_z", Float, nullable=False),
    )
    default_orientation_yaw_deg: Mapped[float] = mapped_column(Float, nullable=False)
    default_orientation_pitch_deg: Mapped[float] = mapped_column(Float, nullable=False)
    default_orientation_roll_deg: Mapped[float] = mapped_column(Float, nullable=False)

    def get_default_aim(self) -> CameraAim:
        if self.default_aim_kind == "follow_path":
            return FollowPathAim(direction=self.default_aim_direction.value)
        if self.default_aim_kind == "look_at_point":
            return LookAtPointAim(scene_point_id=self.default_aim_scene_point_id)
        raise ValueError(f"invalid default aim kind: {self.default_aim_kind}")

    def set_default_aim(self, aim: CameraAim) -> None:
        self.default_aim_kind = AimKind(aim.kind)
        self.default_aim_direction = (
            AimDirection(aim.direction) if isinstance(aim, FollowPathAim) else None
        )
        self.default_aim_scene_point_id = (
            aim.scene_point_id if isinstance(aim, LookAtPointAim) else None
        )

    def get_default_orientation(self) -> CameraOrientation:
        return CameraOrientation(
            yaw_deg=self.default_orientation_yaw_deg,
            pitch_deg=self.default_orientation_pitch_deg,
            roll_deg=self.default_orientation_roll_deg,
        )

    def set_default_orientation(self, value: CameraOrientation) -> None:
        self.default_orientation_yaw_deg = value.yaw_deg
        self.default_orientation_pitch_deg = value.pitch_deg
        self.default_orientation_roll_deg = value.roll_deg


class AimKeyframeRecord(ProjectScopedKeyframeRecord, Base):
    __tablename__ = "aim_keyframes"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "aim_scene_point_id"],
            ["scene_points.project_id", "scene_points.id"],
            name="fk_aim_key_scene_point",
            deferrable=True,
            initially="DEFERRED",
        ),
        CheckConstraint(
            "(aim_kind = 'follow_path' AND aim_direction IS NOT NULL "
            "AND aim_scene_point_id IS NULL) OR "
            "(aim_kind = 'look_at_point' AND aim_direction IS NULL "
            "AND aim_scene_point_id IS NOT NULL)",
            name="ck_aim_key_aim",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    path_position: Mapped[float] = mapped_column(Float, nullable=False)
    aim_kind: Mapped[AimKind] = mapped_column(
        enum_column(AimKind, "ck_aim_keyframes_aim_kind"), nullable=False
    )
    aim_direction: Mapped[AimDirection | None] = mapped_column(
        enum_column(AimDirection, "ck_aim_keyframes_aim_direction")
    )
    aim_scene_point_id: Mapped[str | None] = mapped_column(Text)
    interpolation_to_next: Mapped[Interpolation] = mapped_column(
        enum_column(Interpolation, "ck_aim_keyframes_interpolation_to_next"), nullable=False
    )

    def get_aim(self) -> CameraAim:
        if self.aim_kind == "follow_path":
            return FollowPathAim(direction=self.aim_direction.value)
        if self.aim_kind == "look_at_point":
            return LookAtPointAim(scene_point_id=self.aim_scene_point_id)
        raise ValueError(f"invalid aim kind: {self.aim_kind}")

    def set_aim(self, aim: CameraAim) -> None:
        self.aim_kind = AimKind(aim.kind)
        self.aim_direction = AimDirection(aim.direction) if isinstance(aim, FollowPathAim) else None
        self.aim_scene_point_id = aim.scene_point_id if isinstance(aim, LookAtPointAim) else None


class OrientationKeyframeRecord(ProjectScopedKeyframeRecord, Base):
    __tablename__ = "orientation_keyframes"
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    path_position: Mapped[float] = mapped_column(Float, nullable=False)
    yaw_deg: Mapped[float] = mapped_column(Float, nullable=False)
    pitch_deg: Mapped[float] = mapped_column(Float, nullable=False)
    roll_deg: Mapped[float] = mapped_column(Float, nullable=False)
    interpolation_to_next: Mapped[Interpolation] = mapped_column(
        enum_column(Interpolation, "ck_orientation_keyframes_interpolation_to_next"),
        nullable=False,
    )

    def get_orientation(self) -> CameraOrientation:
        return CameraOrientation(
            yaw_deg=self.yaw_deg, pitch_deg=self.pitch_deg, roll_deg=self.roll_deg
        )

    def set_orientation(self, value: CameraOrientation) -> None:
        self.yaw_deg = value.yaw_deg
        self.pitch_deg = value.pitch_deg
        self.roll_deg = value.roll_deg


class DepthOfFieldKeyframeRecord(ProjectScopedKeyframeRecord, Base):
    __tablename__ = "depth_of_field_keyframes"
    __table_args__ = (
        ForeignKeyConstraint(
            ["project_id", "focus_scene_point_id"],
            ["scene_points.project_id", "scene_points.id"],
            name="fk_dof_scene_point",
            deferrable=True,
            initially="DEFERRED",
        ),
        CheckConstraint(
            "(focus_kind = 'center_weighted_9' AND focus_scene_point_id IS NULL) OR "
            "(focus_kind = 'scene_point' AND focus_scene_point_id IS NOT NULL)",
            name="ck_dof_focus",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    path_position: Mapped[float] = mapped_column(Float, nullable=False)
    focus_kind: Mapped[FocusKind] = mapped_column(
        enum_column(FocusKind, "ck_depth_of_field_keyframes_focus_kind"), nullable=False
    )
    focus_scene_point_id: Mapped[str | None] = mapped_column(Text)
    focus_range_scale: Mapped[float] = mapped_column(Float, nullable=False)
    bokeh_scale: Mapped[float] = mapped_column(Float, nullable=False)


class LidarKeyframeRecord(Base):
    __tablename__ = "lidar_keyframes"
    __table_args__ = (
        CheckConstraint("vertical_fov_deg > 0 AND vertical_fov_deg < 180", name="ck_lidar_fov"),
        CheckConstraint("horizontal_resolution BETWEEN 1 AND 4096", name="ck_lidar_width"),
        CheckConstraint("vertical_resolution BETWEEN 1 AND 256", name="ck_lidar_height"),
    )
    # A project can have exactly one presence keyframe, implicitly at position zero.
    project_id: Mapped[str] = mapped_column(
        ForeignKey("projects.id", ondelete="CASCADE"), primary_key=True
    )
    id: Mapped[str] = mapped_column(Text, nullable=False)
    vertical_fov_deg: Mapped[float] = mapped_column(Float, nullable=False)
    horizontal_resolution: Mapped[int] = mapped_column(Integer, nullable=False)
    vertical_resolution: Mapped[int] = mapped_column(Integer, nullable=False)


class EditorRecord(Base):
    __tablename__ = "editors"
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    username: Mapped[str] = mapped_column(Text, nullable=False)
    password_hash: Mapped[str] = mapped_column(Text, nullable=False)
    credential_version: Mapped[str] = mapped_column(Text, nullable=False)
    temporary_password_expires_at: Mapped[int | None] = mapped_column(Integer)
    # The login slot ID is fixed; this ID identifies this account across credential changes.
    user_id: Mapped[str] = mapped_column(Text, default=lambda: str(uuid4()))


class EditorRecreationRecord(Base):
    __tablename__ = "editor_recreations"

    id: Mapped[str] = mapped_column(Text, primary_key=True)


class LinkedIdentityRecord(Base):
    __tablename__ = "linked_identities"
    __table_args__ = (UniqueConstraint("provider", "external_user_id"),)
    editor_id: Mapped[str] = mapped_column(
        ForeignKey("editors.id", ondelete="CASCADE"), primary_key=True
    )
    provider: Mapped[str] = mapped_column(Text, primary_key=True)
    external_user_id: Mapped[str] = mapped_column(Text, nullable=False)
    username: Mapped[str | None] = mapped_column(Text)
    private_chat_id: Mapped[str | None] = mapped_column(Text)
    verified_at: Mapped[int] = mapped_column(Integer, nullable=False)


class EditorPasswordSetupRecord(Base):
    __tablename__ = "editor_password_setups"

    editor_id: Mapped[str] = mapped_column(
        ForeignKey("editors.id", ondelete="CASCADE"), primary_key=True
    )
    credential_version: Mapped[str] = mapped_column(Text, nullable=False)
    telegram_bot_id: Mapped[str | None] = mapped_column(Text)
    telegram_user_id: Mapped[str | None] = mapped_column(Text)


class TelegramEnrollmentRecord(Base):
    __tablename__ = "telegram_enrollments"
    token_digest: Mapped[str] = mapped_column(Text, primary_key=True)
    session_id: Mapped[str | None] = mapped_column(Text)
    credential_version: Mapped[str] = mapped_column(Text, nullable=False)
    bot_id: Mapped[str] = mapped_column(Text, nullable=False)
    expires_at: Mapped[int] = mapped_column(Integer, nullable=False)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False)
    external_user_id: Mapped[str | None] = mapped_column(Text)
    username: Mapped[str | None] = mapped_column(Text)
    private_chat_id: Mapped[str | None] = mapped_column(Text)
    code_digest: Mapped[str | None] = mapped_column(Text)
    delivered: Mapped[bool] = mapped_column(Boolean, nullable=False)


class EditorSessionRecord(Base):
    __tablename__ = "editor_sessions"
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    expires_at: Mapped[int] = mapped_column(Integer, nullable=False)


class ChatMessageRecord(ProjectChildRecord, Base):
    __tablename__ = "chat_messages"
    __table_args__ = (UniqueConstraint("project_id", "position", name="uq_chat_messages_position"),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    role: Mapped[ChatRole] = mapped_column(
        enum_column(ChatRole, "ck_chat_messages_role"), nullable=False
    )
    content: Mapped[str] = mapped_column(Text, nullable=False)
    context: Mapped[dict | None] = mapped_column(JSON(none_as_null=True))


class ChatAttachmentRecord(ProjectChildRecord, Base):
    __tablename__ = "chat_attachments"
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    asset_id: Mapped[str | None] = mapped_column(
        ForeignKey("library_assets.id", ondelete="SET NULL"), index=True
    )
    name: Mapped[str] = mapped_column(Text, nullable=False)
    format: Mapped[str] = mapped_column(Text, nullable=False)
    ready: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)


class ChatJobRecord(Base):
    __tablename__ = "chat_jobs"

    job_id: Mapped[str] = mapped_column(ForeignKey("jobs.id", ondelete="CASCADE"), primary_key=True)
    message_id: Mapped[str] = mapped_column(
        ForeignKey("chat_messages.id", ondelete="CASCADE"), index=True
    )


# Retain the historical table for existing databases and migration tooling.
class PipelineRecord(ProjectChildRecord, Base):
    __tablename__ = "command_pipelines"
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    message_id: Mapped[str] = mapped_column(Text, nullable=False)
    request_key: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    definition: Mapped[dict] = mapped_column(JSON, nullable=False)
    steps: Mapped[list] = mapped_column(JSON, nullable=False)
    context: Mapped[dict] = mapped_column(JSON, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    version: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    lease_owner: Mapped[str | None] = mapped_column(Text)
    lease_until: Mapped[float] = mapped_column(Float, nullable=False, default=0)


class PipelineEventRecord(ProjectChildRecord, Base):
    __tablename__ = "pipeline_events"
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    pipeline_id: Mapped[str] = mapped_column(
        ForeignKey("command_pipelines.id", ondelete="CASCADE"), nullable=False
    )
    payload: Mapped[dict] = mapped_column(JSON, nullable=False)


class AuthChallengeRecord(Base):
    __tablename__ = "auth_challenges"
    id: Mapped[str] = mapped_column(Text, primary_key=True)
    credential_version: Mapped[str] = mapped_column(Text, nullable=False)
    provider: Mapped[str] = mapped_column(Text, server_default="email", nullable=False)
    session_id: Mapped[str | None] = mapped_column(Text)
    telegram_setup_binding: Mapped[str | None] = mapped_column(Text)
    code_digest: Mapped[str] = mapped_column(Text, nullable=False)
    expires_at: Mapped[int] = mapped_column(Integer, nullable=False)
    resend_at: Mapped[int] = mapped_column(Integer, nullable=False)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False)
    delivered: Mapped[bool] = mapped_column(Boolean, nullable=False)


class AuthRateLimitRecord(Base):
    __tablename__ = "auth_rate_limits"
    key: Mapped[str] = mapped_column(Text, primary_key=True)
    count: Mapped[int] = mapped_column(Integer, nullable=False)
    expires_at: Mapped[int] = mapped_column(Integer, nullable=False)
