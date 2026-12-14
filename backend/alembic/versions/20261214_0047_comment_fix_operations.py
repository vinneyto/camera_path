"""Persist one-shot execution grants and atomic scene-edit receipts."""

import sqlalchemy as sa

from alembic import op

revision = "20261214_0047"
down_revision = "20261214_0046"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    # Existing claims are recoverable but cannot be granted execution again.
    op.add_column("comment_fix_requests", sa.Column("execution_token_sha256", sa.Text()))
    op.create_table(
        "comment_fix_operations",
        sa.Column(
            "request_id",
            sa.Text(),
            sa.ForeignKey("comment_fix_requests.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("operation_id", sa.Text(), nullable=False),
        sa.Column("object_id", sa.Text(), nullable=False),
        sa.Column("before_name", sa.Text(), nullable=False),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
    )


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.execute("UPDATE projects SET revision = revision WHERE 0")
    op.drop_table("comment_fix_operations")
    op.drop_column("comment_fix_requests", "execution_token_sha256")
