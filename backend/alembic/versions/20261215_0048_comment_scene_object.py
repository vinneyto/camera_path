"""Record the scene instance hit by a comment pin without attaching its position."""

from alembic import op

revision = "20261215_0048"
down_revision = "20261215_0047"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        # Start a physical transaction before DDL on legacy SQLite drivers.
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # Keep the reference inline: SQLite cannot add a separate foreign key, and
    # recreating comment_pins risks cascading to its existing message rows.
    op.execute(
        "ALTER TABLE comment_pins ADD COLUMN scene_object_id TEXT "
        "REFERENCES scene_objects (id) ON DELETE SET NULL"
    )
    op.create_index("ix_comment_pins_scene_object_id", "comment_pins", ["scene_object_id"])


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.drop_index("ix_comment_pins_scene_object_id", table_name="comment_pins")
    op.drop_column("comment_pins", "scene_object_id")
