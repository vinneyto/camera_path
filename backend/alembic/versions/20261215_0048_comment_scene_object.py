"""Record the scene instance hit by a comment pin without attaching its position."""

import sqlalchemy as sa

from alembic import op

revision = "20261215_0048"
down_revision = "20261215_0047"
branch_labels = None
depends_on = None

FK = "fk_comment_pins_scene_object_id"
INDEX = "ix_comment_pins_scene_object_id"


def _sqlite_batch_options(*, with_scene_object: bool) -> dict:
    context = op.get_context()
    if context.dialect.name != "sqlite":
        return {}
    # The migration connection is separate from application connections. Do
    # not drop/recreate the parent table with FK cascades enabled on it.
    if context.as_sql:
        op.execute("PRAGMA foreign_keys=OFF")
    elif op.get_bind().exec_driver_sql("PRAGMA foreign_keys").scalar_one():
        raise RuntimeError("Comment pin migration requires foreign_keys=OFF on its connection")
    # SQLite's legacy transaction mode does not start a transaction for DDL.
    op.execute("UPDATE projects SET revision = revision WHERE 0")

    # Freeze revision 0047's table shape, including the inline status CHECK.
    # Revision 0047's downgrade relies on being able to drop that column.
    metadata = sa.MetaData()
    sa.Table("projects", metadata, sa.Column("id", sa.Text(), primary_key=True))
    sa.Table("scene_objects", metadata, sa.Column("id", sa.Text(), primary_key=True))
    table = sa.Table(
        "comment_pins",
        metadata,
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("position_x", sa.Float(), nullable=False),
        sa.Column("position_y", sa.Float(), nullable=False),
        sa.Column("position_z", sa.Float(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column(
            "status",
            sa.String(15),
            sa.CheckConstraint(
                "status IN ('not_in_progress', 'in_progress', 'done')",
                name="ck_comment_pins_status",
            ),
            nullable=False,
            server_default="not_in_progress",
        ),
    )
    sa.Index("ix_comment_pins_project_id", table.c.project_id)
    if with_scene_object:
        table.append_column(
            sa.Column(
                "scene_object_id",
                sa.Text(),
                sa.ForeignKey("scene_objects.id", name=FK, ondelete="SET NULL"),
            )
        )
        sa.Index(INDEX, table.c.scene_object_id)
    return {"copy_from": table, "recreate": "always"}


def _check_sqlite_references() -> None:
    context = op.get_context()
    if context.dialect.name != "sqlite" or context.as_sql:
        return
    for table in ("comment_pins", "comment_messages", "comment_submissions"):
        if op.get_bind().exec_driver_sql(f"PRAGMA foreign_key_check({table})").first():
            raise RuntimeError(f"Comment pin migration left a dangling reference in {table}")


def upgrade() -> None:
    # SQLAlchemy reflects ON DELETE from table-level FK clauses, not inline REFERENCES.
    with op.batch_alter_table(
        "comment_pins", **_sqlite_batch_options(with_scene_object=False)
    ) as batch:
        batch.add_column(sa.Column("scene_object_id", sa.Text(), nullable=True))
        batch.create_foreign_key(
            FK, "scene_objects", ["scene_object_id"], ["id"], ondelete="SET NULL"
        )
        batch.create_index(INDEX, ["scene_object_id"])
    _check_sqlite_references()


def downgrade() -> None:
    with op.batch_alter_table(
        "comment_pins", **_sqlite_batch_options(with_scene_object=True)
    ) as batch:
        batch.drop_index(INDEX)
        batch.drop_constraint(FK, type_="foreignkey")
        batch.drop_column("scene_object_id")
    _check_sqlite_references()
