"""Persist the playhead time at which a spatial comment was placed."""

import sqlalchemy as sa

from alembic import op

revision = "20261230_0085_comment_timeline_time"
down_revision = "20261228_0084_project_timeline"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "comment_pins",
        sa.Column(
            "elapsed_seconds",
            sa.Float(),
            sa.CheckConstraint(
                "elapsed_seconds BETWEEN 0 AND 9007199254740.99",
                name="ck_comment_pins_elapsed_seconds",
            ),
            nullable=True,
        ),
    )


def downgrade() -> None:
    # A batch rebuild briefly removes the table referenced by the existing
    # screenshot-revocation trigger on comment_messages.
    op.drop_column("comment_pins", "elapsed_seconds")
