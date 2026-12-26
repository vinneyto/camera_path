"""Bounded placement discovery and private per-turn inspection evidence."""

from dataclasses import dataclass, field
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from camera_path.persistence.records import SceneObjectRecord as Placement
from camera_path.services.comment_proposal_graph import (
    PlacementGraph,
    fingerprint,
    load_placement_graph,
)
from camera_path.services.hermes_comment_protocol import response_bytes

DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = MAX_QUERY_IDS = 50
# Preserve the existing per-tool IPC/model budget including the response envelope.
MAX_QUERY_BYTES = 8_000
MUTABLE_FIELDS = frozenset({"position", "quaternion", "scale", "visible"})
SceneField = Literal[
    "kind",
    "position",
    "quaternion",
    "scale",
    "visible",
    "asset_id",
    "file_id",
    "light_type",
    "primitive_type",
]
SelectorId = Annotated[str, Field(min_length=1, max_length=128, pattern=r"\S")]
ProposalFence = tuple[tuple[int, int | None] | None, int]
SCALAR_COLUMNS = {
    "kind": (
        case(
            (Placement.is_skybox, "skybox"), (Placement.light.is_not(None), "light"), else_="model"
        ).label("kind"),
    ),
    "visible": (Placement.visible,),
    "asset_id": (Placement.library_asset_id,),
    "file_id": (Placement.library_asset_file_id,),
    "light_type": (func.json_extract(Placement.light, "$.type"),),
    "primitive_type": (func.json_extract(Placement.primitive, "$.type"),),
}
TRANSFORM_COLUMNS = {
    name: tuple(getattr(Placement, f"{name}_{axis}") for axis in axes)
    for name, axes in (("position", "xyz"), ("quaternion", "xyzw"), ("scale", "xyz"))
}
FIELD_COLUMNS = SCALAR_COLUMNS | TRANSFORM_COLUMNS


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


class SceneQuery(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    parent_id: SelectorId | None = None
    name: Annotated[str, Field(min_length=1, max_length=200, pattern=r"\S")] | None = None
    ids: Annotated[list[SelectorId], Field(min_length=1, max_length=MAX_QUERY_IDS)] | None = None
    fields: Annotated[list[SceneField], Field(max_length=len(FIELD_COLUMNS))] = Field(
        default_factory=list
    )
    limit: Annotated[int, Field(ge=1, le=MAX_PAGE_SIZE)] = DEFAULT_PAGE_SIZE
    cursor: Annotated[str, Field(min_length=1, max_length=128)] | None = None

    @model_validator(mode="after")
    def require_concrete_filters(self):
        if any(
            getattr(self, key) is None for key in {"name", "ids", "cursor"} & self.model_fields_set
        ):
            raise ValueError("Only parent_id may be null")
        return self

    def canonical(self) -> tuple:
        return (
            "parent_id" in self.model_fields_set,
            self.parent_id,
            None if self.name is None else self.name.casefold(),
            tuple(sorted(set(self.ids or ()))),
            tuple(sorted(set(self.fields))),
            self.limit,
        )


@dataclass(frozen=True)
class Cursor:
    revision: int
    query: tuple
    after_id: str


@dataclass
class PlacementInspection:
    # Hash only returned values, never a dense model snapshot. Structure hashes
    # are backend-only and tied to the detailed fields actually returned.
    # Keep the incarnation per field: rereading a replacement's base row must
    # not discard or renew separately projected evidence from the old lifetime.
    fields: dict[str, tuple[str | None, str]]
    update_scopes: dict[str, str] = field(default_factory=dict)
    deletion_scope: str | None = None


@dataclass(frozen=True)
class ScenePage:
    bound: BoundTurn
    result: dict
    encoded: bytes
    fence: ProposalFence
    placements: dict[str, PlacementInspection]
    cursor: Cursor | None


@dataclass
class SceneInspection:
    bound: BoundTurn
    fence: ProposalFence | None = None
    placements: dict[str, PlacementInspection] = field(default_factory=dict)
    cursors: dict[str, Cursor] = field(default_factory=dict)

    def require_bound(self, bound: BoundTurn) -> None:
        if bound != self.bound:
            raise ToolRejected("Scene inspection belongs to another turn")

    def remember(self, page: ScenePage) -> None:
        self.require_bound(page.bound)
        # The dispatcher calls this only after a bounded success was sent. The
        # existing turn call budget bounds both cursor count and observed IDs.
        if self.fence is None:
            self.fence = page.fence
        if page.cursor is not None:
            self.cursors[page.result["next_cursor"]] = page.cursor
        for object_id, new in page.placements.items():
            old = self.placements.get(object_id)
            if old is None:
                self.placements[object_id] = new
            else:
                old.fields.update(new.fields)
                for name in new.fields:
                    old.update_scopes.pop(name, None)
                old.update_scopes.update(new.update_scopes)
                if "kind" in new.fields:
                    old.deletion_scope = new.deletion_scope

    def require_targets(self, operations, *, deletion_types: tuple) -> set[str]:
        targets = set()
        for operation in operations:
            object_id = operation.object_id
            row = self.placements.get(object_id)
            if row is None:
                raise ToolRejected("A proposal target was not returned by a scene query")
            required = (
                {"kind"} if isinstance(operation, deletion_types) else operation.changes.keys()
            )
            if not required <= row.fields.keys():
                raise ToolRejected("Query the required placement fields before proposing changes")
            targets.add(object_id)
        return targets

    def require_current(self, graph: PlacementGraph, operations, *, deletion_types: tuple) -> None:
        # Publication loads only the targets and their ancestor/subtree closure
        # under the writer lock. Check any evidence already projected from that
        # closure, even if a later target query saw newer dependency state.
        for object_id in self.placements.keys() & graph.placements.keys():
            row = graph.placements[object_id]
            incarnation = graph.incarnations[object_id]
            for name, (seen_incarnation, value) in self.placements[object_id].fields.items():
                if seen_incarnation != incarnation:
                    raise TurnStale("A queried placement is no longer the same saved placement")
                if fingerprint(_project_field(row, name)) != value:
                    raise TurnStale("A queried placement field changed after it was inspected")

        for operation in operations:
            object_id = operation.object_id
            old = self.placements[object_id]
            if object_id not in graph.placements:
                raise TurnStale("A queried placement is no longer the same saved placement")
            if isinstance(operation, deletion_types):
                current = graph.placement_dependencies({object_id})
                if current is None or current[0] != old.deletion_scope:
                    raise TurnStale("A placement dependency changed after it was inspected")
            else:
                current = graph.placement_dependencies(
                    {object_id}, omit_target_fields=MUTABLE_FIELDS
                )
                if current is None or any(
                    old.update_scopes.get(name) != current[0] for name in operation.changes
                ):
                    raise TurnStale("A placement dependency changed after it was inspected")


def _project_field(row: dict, name: str):
    if name in {"asset_id", "file_id"}:
        asset = row["asset"]
        return None if asset is None else asset["id" if name == "asset_id" else "file_id"]
    if name in {"light_type", "primitive_type"}:
        source = row[name.removesuffix("_type")]
        return None if source is None else source["type"]
    return row[name]


async def select_page(
    session: AsyncSession,
    inspection: SceneInspection,
    revision: int,
    fence: ProposalFence,
    raw: dict,
) -> ScenePage:
    try:
        args = SceneQuery.model_validate(raw)
    except ValidationError as error:
        raise ToolRejected("Invalid scene query arguments") from error
    canonical = args.canonical()
    project_id = inspection.bound.project_id
    scope = Placement.project_id == project_id
    criteria = [scope]
    if args.cursor is not None:
        cursor = inspection.cursors.get(args.cursor)
        if cursor is None or cursor.revision != revision or cursor.query != canonical:
            raise ToolRejected("Invalid or stale scene query cursor; start a new query")
        criteria.append(Placement.id > cursor.after_id)
    if "parent_id" in args.model_fields_set:
        criteria.append(Placement.parent_id == args.parent_id)
    if args.name is not None:
        # SQLite LOWER/NOCASE only fold ASCII. Use literal substring search,
        # including Unicode and names containing LIKE wildcards.
        connection = await (await session.connection()).get_raw_connection()
        await connection.driver_connection.create_function(
            "cp_hermes_casefold", 1, str.casefold, deterministic=True
        )
        criteria.append(
            func.instr(func.cp_hermes_casefold(Placement.name), args.name.casefold()) > 0
        )
    requested_ids = set(args.ids or ())
    if args.parent_id is not None:
        requested_ids.add(args.parent_id)
    if requested_ids:
        scoped_ids = set(
            await session.scalars(
                select(Placement.id).where(scope, Placement.id.in_(requested_ids))
            )
        )
        if requested_ids != scoped_ids:
            raise ToolRejected("One or more requested IDs are not in the authorized scene")
    if args.ids is not None:
        criteria.append(Placement.id.in_(args.ids))
    fields = sorted(set(args.fields))
    columns = [column for name in fields for column in FIELD_COLUMNS[name]]
    rows = (
        await session.execute(
            select(
                Placement.id, Placement.name, Placement.parent_id, Placement.incarnation, *columns
            )
            .where(*criteria)
            .order_by(Placement.id)
            .limit(args.limit + 1)
        )
    ).all()
    objects = []
    for object_id, name, parent_id, _, *details in rows[: args.limit]:
        obj = {"id": object_id, "name": name, "parent_id": parent_id}
        offset = 0
        for key in fields:
            count = len(FIELD_COLUMNS[key])
            obj[key] = details[offset] if count == 1 else details[offset : offset + count]
            offset += count
        objects.append(obj)
    # Partition by the actual response budget as well as requested row count.
    # An omitted row never authorizes publication and is not skipped by the cursor.
    token = uuid4().hex
    while True:
        has_more = len(rows) > len(objects)
        result = {
            "objects": objects,
            "has_more": has_more,
            "next_cursor": token if has_more else None,
        }
        encoded = response_bytes({"ok": True, "result": result})
        if len(encoded) <= MAX_QUERY_BYTES:
            break
        objects.pop()
        if not objects:
            raise ToolRejected("A scene query row exceeds the private result limit")
    cursor = Cursor(revision, canonical, objects[-1]["id"]) if has_more else None
    scopes = None
    changes = MUTABLE_FIELDS.intersection(fields)
    if objects and (changes or "kind" in fields):
        scopes = await load_placement_graph(
            session, project_id, targets={obj["id"] for obj in objects}
        )
    evidence = {}
    for obj, row in zip(objects, rows, strict=False):
        object_id = obj["id"]
        seen = PlacementInspection(
            {
                name: (row.incarnation, fingerprint(value))
                for name, value in obj.items()
                if name != "id"
            },
        )
        if scopes is not None:
            if (
                changes
                and (
                    dependency := scopes.placement_dependencies(
                        {object_id}, omit_target_fields=MUTABLE_FIELDS
                    )
                )
                is not None
            ):
                seen.update_scopes = dict.fromkeys(changes, dependency[0])
            if (
                "kind" in fields
                and (dependency := scopes.placement_dependencies({object_id})) is not None
            ):
                seen.deletion_scope = dependency[0]
        evidence[object_id] = seen
    return ScenePage(inspection.bound, result, encoded, fence, evidence, cursor)
