"""Link private Library originals to exact comment messages."""

import sqlalchemy as sa

from alembic import op

revision = "20261220_0065"
down_revision = "20261220_0063"
branch_labels = None
depends_on = None


def _begin():
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Start a real SQLite transaction before DDL so the table, index and
        # revision stamp cannot be left out of sync by a partial migration.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    _begin()
    op.create_table(
        "comment_file_originals",
        sa.Column("asset_id", sa.Text(), primary_key=True),
        sa.Column("file_id", sa.Text(), nullable=False),
        sa.Column("project_id", sa.Text(), sa.ForeignKey("projects.id", ondelete="SET NULL")),
        sa.Column(
            "message_id", sa.Text(), sa.ForeignKey("comment_messages.id", ondelete="SET NULL")
        ),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(
            ["asset_id", "file_id"],
            ["library_asset_files.asset_id", "library_asset_files.id"],
            ondelete="CASCADE",
        ),
        sa.UniqueConstraint("message_id", "position", name="uq_comment_file_message_position"),
    )
    op.create_index(
        "ix_comment_file_originals_project_id",
        "comment_file_originals",
        ["project_id"],
    )


def downgrade() -> None:
    bind = _begin()
    if bind.execute(sa.text("SELECT 1 FROM comment_file_originals LIMIT 1")).first():
        raise RuntimeError("Private comment file links must be retained")
    op.drop_table("comment_file_originals")
