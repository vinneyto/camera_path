"""Make comment messages canonical and link private screenshots to their messages."""

from uuid import uuid4

import sqlalchemy as sa

from alembic import op

revision = "20261220_0063"
down_revision = "20261220_0062"
branch_labels = None
depends_on = None


def _begin():
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Batch rebuilds run on the dedicated migration connection, not the app pool.
        if bind.exec_driver_sql("PRAGMA foreign_keys").scalar_one():
            raise RuntimeError("Comment message migration requires foreign_keys=OFF")
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def _check_references(bind) -> None:
    if bind.dialect.name == "sqlite" and bind.exec_driver_sql("PRAGMA foreign_key_check").first():
        raise RuntimeError("Comment message migration left a dangling foreign key")


def upgrade() -> None:
    bind = _begin()
    inconsistent = bind.execute(
        sa.text(
            "SELECT 1 FROM comment_pins p LEFT JOIN comment_messages m "
            "ON m.id = p.id AND m.pin_id = p.id "
            "WHERE m.id IS NULL OR m.text <> p.text LIMIT 1"
        )
    ).first()
    if inconsistent:
        raise RuntimeError("Comment pins must have a matching initial note before migration")

    op.add_column("editors", sa.Column("user_id", sa.Text()))
    for editor_id in bind.execute(sa.text("SELECT id FROM editors")).scalars().all():
        bind.execute(
            sa.text("UPDATE editors SET user_id = :user_id WHERE id = :id"),
            {"user_id": str(uuid4()), "id": editor_id},
        )
    with op.batch_alter_table("editors") as batch:
        batch.alter_column("user_id", existing_type=sa.Text(), nullable=False)

    # Old author_kind and message position say nothing about the owner's identity.
    op.add_column("comment_messages", sa.Column("author_id", sa.Text()))
    op.create_table(
        "comment_message_attachments",
        sa.Column("message_id", sa.Text(), primary_key=True),
        sa.Column("asset_id", sa.Text(), nullable=False, unique=True),
        sa.ForeignKeyConstraint(["message_id"], ["comment_messages.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["asset_id"], ["comment_annotations.asset_id"], ondelete="CASCADE"),
    )
    # Includes suspended pins. Deleted and old archive-only locators keep their
    # original Library rows; an archive-only thread is linked when restored.
    op.execute(
        "INSERT INTO comment_message_attachments (message_id, asset_id) "
        "SELECT m.id, a.asset_id FROM comment_annotations a "
        "JOIN comment_messages m ON m.id = a.message_id AND m.pin_id = a.pin_id "
        "JOIN comment_pins p ON p.id = m.pin_id AND p.project_id = a.project_id"
    )
    op.drop_column("comment_pins", "text")
    _check_references(bind)


def downgrade() -> None:
    bind = _begin()
    if bind.execute(
        sa.text("SELECT 1 FROM comment_messages WHERE author_id IS NOT NULL LIMIT 1")
    ).first():
        raise RuntimeError("Comment author IDs must be retained")
    # A new suspended thread keeps only its base in the archive; the previous
    # server expects a legacy snapshot even when the messages still exist.
    # Refuse rollback rather than rewriting the intact legacy archive format.
    if bind.execute(
        sa.text(
            "SELECT 1 FROM archived_comment_threads "
            "WHERE json_type(snapshot, '$.messages') IS NULL LIMIT 1"
        )
    ).first():
        raise RuntimeError("Restore newly suspended comments before downgrading")
    op.add_column("comment_pins", sa.Column("text", sa.Text()))
    op.execute(
        "UPDATE comment_pins SET text = (SELECT m.text FROM comment_messages m "
        "WHERE m.id = comment_pins.id AND m.pin_id = comment_pins.id)"
    )
    with op.batch_alter_table(
        "comment_pins",
        recreate="always",
        partial_reordering=[
            (
                "id",
                "project_id",
                "position_x",
                "position_y",
                "position_z",
                "text",
                "status",
                "scene_object_id",
                "suspended_by_anchor_id",
            )
        ],
    ) as batch:
        batch.alter_column("text", existing_type=sa.Text(), nullable=False)
    op.drop_table("comment_message_attachments")
    op.drop_column("comment_messages", "author_id")
    op.drop_column("editors", "user_id")
    _check_references(bind)
