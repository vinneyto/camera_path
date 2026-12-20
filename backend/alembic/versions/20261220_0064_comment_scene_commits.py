"""Store reversible comment scene commits and reserve stable placement IDs."""

import sqlalchemy as sa

from alembic import op

revision = "20261220_0064"
down_revision = "20261220_0063"
branch_labels = None
depends_on = None


def _writer():
    bind = op.get_bind()
    if bind.dialect.name == "sqlite" and not op.get_context().as_sql:
        # Begin a physical SQLite transaction before DDL in legacy driver mode.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    _writer()
    op.create_index(
        "uq_comment_messages_pin_id_id", "comment_messages", ["pin_id", "id"], unique=True
    )
    op.create_table(
        "comment_scene_commits",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "pin_id",
            sa.Text(),
            sa.ForeignKey("comment_pins.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("message_id", sa.Text(), nullable=False),
        sa.Column("published_revision", sa.Integer(), nullable=False),
        sa.Column("forward", sa.JSON(), nullable=False),
        sa.Column("inverse", sa.JSON(), nullable=False),
        sa.UniqueConstraint("pin_id", "published_revision", name="uq_comment_scene_commit_order"),
        sa.UniqueConstraint("message_id", name="uq_comment_scene_commit_message"),
        sa.ForeignKeyConstraint(
            ["pin_id", "message_id"],
            ["comment_messages.pin_id", "comment_messages.id"],
            name="fk_comment_scene_commit_thread_message",
            deferrable=True,
            initially="DEFERRED",
        ),
    )
    identities = op.create_table(
        "scene_object_identities",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
    )
    op.create_index(
        "ix_scene_object_identities_project_id", "scene_object_identities", ["project_id"]
    )
    # The predecessor has no scene commit history; only existing placements need seeding.
    placements = sa.table("scene_objects", sa.column("id"), sa.column("project_id"))
    op.execute(identities.insert().from_select(["id", "project_id"], sa.select(placements)))


def downgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Comment scene commit downgrade requires an online migration")
    bind = _writer()
    if bind.scalar(sa.text("SELECT 1 FROM comment_scene_commits LIMIT 1")):
        raise RuntimeError("Cannot downgrade with retained comment scene commit history")
    if bind.scalar(
        sa.text("""
        SELECT 1 FROM scene_object_identities AS reservation
        WHERE NOT EXISTS (
            SELECT 1 FROM scene_objects AS placement
            WHERE placement.id = reservation.id AND placement.project_id = reservation.project_id
        ) LIMIT 1
    """)
    ):
        raise RuntimeError("Cannot downgrade with retired scene object identities")
    op.drop_table("scene_object_identities")
    op.drop_table("comment_scene_commits")
    op.drop_index("uq_comment_messages_pin_id_id", table_name="comment_messages")
