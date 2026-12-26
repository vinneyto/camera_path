"""Persist transform-only scene groups and exact local affine transforms."""

import sqlalchemy as sa

from alembic import op

revision = "20261226_0070"
down_revision = "20261226_0069"
branch_labels = None
depends_on = None

_MODELS = (
    "(light IS NULL AND ((primitive IS NOT NULL AND library_asset_id IS NULL"
    " AND library_asset_file_id IS NULL) OR (primitive IS NULL AND library_asset_id"
    " IS NOT NULL AND library_asset_file_id IS NOT NULL)))"
)
_LIGHT = (
    "light IS NOT NULL AND primitive IS NULL AND library_asset_id IS NULL"
    " AND library_asset_file_id IS NULL"
)
_OLD_SOURCE = f"({_LIGHT} AND parent_id IS NULL) OR {_MODELS}"
_NEW_SOURCE = (
    "(is_group AND primitive IS NULL AND light IS NULL AND library_asset_id IS NULL"
    " AND library_asset_file_id IS NULL)"
    f" OR (NOT is_group AND (({_LIGHT} AND ((parent_id IS NULL AND local_matrix IS NULL)"
    f" OR COALESCE((light ->> 'type') = 'point', false))) OR {_MODELS}))"
)


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Alembic's dedicated migration connection starts with FKs off. Refuse a
        # batch rebuild with them on: dropping the old table would clear pin links.
        if bind.exec_driver_sql("PRAGMA foreign_keys").scalar_one():
            raise RuntimeError("Scene group migration requires foreign_keys=OFF")
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def _check_references(bind: sa.Connection) -> None:
    if bind.dialect.name == "sqlite" and bind.exec_driver_sql("PRAGMA foreign_key_check").first():
        raise RuntimeError("Scene group migration left a dangling foreign key")


def upgrade() -> None:
    bind = _begin()
    with op.batch_alter_table("scene_objects") as batch:
        batch.drop_constraint("ck_scene_objects_source", type_="check")
        batch.add_column(
            sa.Column("is_group", sa.Boolean(), nullable=False, server_default=sa.false())
        )
        batch.add_column(sa.Column("local_matrix", sa.JSON(none_as_null=True)))
        batch.create_check_constraint("ck_scene_objects_source", _NEW_SOURCE)
    _check_references(bind)


def downgrade() -> None:
    bind = _begin()
    if bind.execute(
        sa.text("SELECT 1 FROM scene_objects WHERE is_group OR local_matrix IS NOT NULL LIMIT 1")
    ).first():
        raise RuntimeError("Scene groups or exact local matrices would be lost by downgrading")
    if bind.execute(
        sa.text(
            "SELECT 1 FROM scene_objects WHERE light IS NOT NULL AND parent_id IS NOT NULL LIMIT 1"
        )
    ).first():
        raise RuntimeError("Nested point lights are not supported by the previous schema")
    with op.batch_alter_table("scene_objects") as batch:
        batch.drop_constraint("ck_scene_objects_source", type_="check")
        batch.drop_column("local_matrix")
        batch.drop_column("is_group")
        batch.create_check_constraint("ck_scene_objects_source", _OLD_SOURCE)
    _check_references(bind)
