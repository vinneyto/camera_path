"""Store typed, non-geometric lights alongside scene model placements."""

import sqlalchemy as sa

from alembic import op

revision = "20261216_0050"
down_revision = "20261215_0049"
branch_labels = None
depends_on = None

_PREVIOUS_SOURCE = (
    "(primitive IS NOT NULL AND library_asset_id IS NULL AND library_asset_file_id IS NULL)"
    " OR (primitive IS NULL AND library_asset_id IS NOT NULL AND library_asset_file_id IS NOT NULL)"
)


def _start_schema_transaction() -> None:
    context = op.get_context()
    if context.dialect.name != "sqlite":
        return
    if context.as_sql:
        op.execute("PRAGMA foreign_keys=OFF")
    elif op.get_bind().exec_driver_sql("PRAGMA foreign_keys").scalar_one():
        # A batch rebuild would otherwise clear active and archived pin references.
        raise RuntimeError("Scene light migration requires foreign_keys=OFF on its connection")
    op.execute("UPDATE projects SET revision = revision WHERE 0")


def upgrade() -> None:
    _start_schema_transaction()
    with op.batch_alter_table("scene_objects") as batch:
        batch.drop_constraint("ck_scene_objects_source", type_="check")
        batch.add_column(sa.Column("light", sa.JSON(none_as_null=True), nullable=True))
        batch.create_check_constraint(
            "ck_scene_objects_source",
            "(light IS NOT NULL AND primitive IS NULL AND library_asset_id IS NULL"
            " AND library_asset_file_id IS NULL AND parent_id IS NULL)"
            f" OR (light IS NULL AND ({_PREVIOUS_SOURCE}))",
        )


def downgrade() -> None:
    _start_schema_transaction()
    if (
        op.get_bind()
        .execute(sa.text("SELECT 1 FROM scene_objects WHERE light IS NOT NULL LIMIT 1"))
        .scalar()
    ):
        raise RuntimeError("Remove scene lights or restore a pre-migration backup before downgrade")
    with op.batch_alter_table("scene_objects") as batch:
        batch.drop_constraint("ck_scene_objects_source", type_="check")
        batch.drop_column("light")
        batch.create_check_constraint("ck_scene_objects_source", _PREVIOUS_SOURCE)
