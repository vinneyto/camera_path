"""Persist independent project viewport styling without changing existing defaults."""

import sqlalchemy as sa

from alembic import op

revision = "20261227_0072"
down_revision = "20261226_0071"
branch_labels = None
depends_on = None


def _begin() -> sa.Connection:
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        bind.exec_driver_sql("UPDATE projects SET name = name WHERE 0")
    return bind


def upgrade():
    _begin()
    op.add_column("projects", sa.Column("viewport_appearance", sa.JSON(), nullable=True))


def downgrade():
    bind = _begin()
    if bind.exec_driver_sql(
        "SELECT 1 FROM projects WHERE viewport_appearance IS NOT NULL LIMIT 1"
    ).first():
        raise RuntimeError("Cannot downgrade while projects retain custom viewport appearance")
    drafts = sa.table("comment_scene_diffs", sa.column("operations", sa.JSON()))
    for payload in bind.scalars(sa.select(drafts.c.operations)):
        commands = payload["commands"] if isinstance(payload, dict) else payload
        if any(
            operation["op"] in {"set_viewport_background", "set_viewport_vignette"}
            for operation in commands
        ):
            raise RuntimeError("Cannot downgrade while comment proposals use viewport appearance")
    op.drop_column("projects", "viewport_appearance")
