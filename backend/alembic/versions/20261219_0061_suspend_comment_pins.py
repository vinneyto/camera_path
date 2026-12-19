"""Keep the original comment and its Gateway state while its marker is raised."""

import sqlalchemy as sa

from alembic import op

revision = "20261219_0061"
down_revision = "20261219_0060"
branch_labels = None
depends_on = None

FK = "fk_comment_pins_suspended_by_anchor_id"


def _prepare_sqlite() -> bool:
    context = op.get_context()
    if context.dialect.name != "sqlite":
        return False
    # As in revision 0048, rebuild on the separate migration connection only.
    # Dropping the old table with cascades enabled would delete its children.
    if op.get_bind().exec_driver_sql("PRAGMA foreign_keys").scalar_one():
        raise RuntimeError("Comment pin migration requires foreign_keys=OFF on its connection")
    op.execute("UPDATE projects SET revision = revision WHERE 0")
    return True


def _check_sqlite_references(sqlite: bool) -> None:
    if sqlite and op.get_bind().exec_driver_sql("PRAGMA foreign_key_check").first():
        raise RuntimeError("Comment pin migration left a dangling foreign key")


def upgrade() -> None:
    sqlite = _prepare_sqlite()
    # SQLite's SQLAlchemy reflection only reads ON DELETE from table-level FKs.
    with op.batch_alter_table("comment_pins") as batch:
        batch.add_column(sa.Column("suspended_by_anchor_id", sa.Text(), nullable=True))
        batch.create_foreign_key(
            FK,
            "archived_comment_threads",
            ["suspended_by_anchor_id"],
            ["anchor_id"],
            ondelete="CASCADE",
        )
        batch.add_column(
            sa.Column("marker_epoch", sa.Integer(), server_default="0", nullable=False)
        )
    _check_sqlite_references(sqlite)


def downgrade() -> None:
    sqlite = _prepare_sqlite()
    suspended = op.get_bind().scalar(
        sa.text("SELECT 1 FROM comment_pins WHERE suspended_by_anchor_id IS NOT NULL LIMIT 1")
    )
    if suspended:
        raise RuntimeError("Restore suspended comments before dropping their Gateway lifecycle")
    with op.batch_alter_table("comment_pins") as batch:
        batch.drop_constraint(FK, type_="foreignkey")
        batch.drop_column("marker_epoch")
        batch.drop_column("suspended_by_anchor_id")
    _check_sqlite_references(sqlite)
