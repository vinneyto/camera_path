"""Reserve stable placement IDs beyond deletion."""

import sqlalchemy as sa

from alembic import op

revision = "20261220_0065"
down_revision = "20261220_0064"
branch_labels = None
depends_on = None

objects = sa.table("scene_objects", sa.column("id", sa.Text), sa.column("project_id", sa.Text))


def _writer():
    if op.get_context().as_sql:
        raise RuntimeError("Scene object identity backfill requires an online migration")
    bind = op.get_bind()
    if bind.dialect.name == "sqlite":
        # Start a physical transaction before DDL in legacy SQLite driver mode.
        bind.exec_driver_sql("UPDATE projects SET revision = revision WHERE 0")
    return bind


def upgrade() -> None:
    bind = _writer()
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

    owners = dict(bind.execute(sa.select(objects.c.id, objects.c.project_id)).tuples().all())
    pins = sa.table("comment_pins", sa.column("id", sa.Text), sa.column("project_id", sa.Text))
    commits = sa.table(
        "comment_scene_commits",
        sa.column("pin_id", sa.Text),
        sa.column("forward", sa.JSON),
        sa.column("inverse", sa.JSON),
    )
    history = sa.select(pins.c.project_id, commits.c.forward, commits.c.inverse).join_from(
        commits, pins, commits.c.pin_id == pins.c.id
    )
    # A retained delta may be the only remaining record of a deleted placement or parent.
    for project_id, forward, inverse in bind.execute(history):
        for command in (*forward, *inverse):
            fields = command.get("data", command.get("changes", {}))
            for oid in (command["object_id"], fields.get("parent_id")):
                if oid is not None and owners.setdefault(oid, project_id) != project_id:
                    raise RuntimeError(
                        "Cannot backfill a scene object ID used by multiple projects"
                    )
    if owners:
        bind.execute(
            identities.insert(), [{"id": oid, "project_id": owner} for oid, owner in owners.items()]
        )


def downgrade() -> None:
    if _writer().scalar(
        sa.text("""
        SELECT 1 FROM scene_object_identities AS identity
        LEFT JOIN scene_objects AS object
          ON object.id = identity.id AND object.project_id = identity.project_id
        WHERE object.id IS NULL LIMIT 1
    """)
    ):
        raise RuntimeError("Cannot downgrade with retired scene object identities")
    op.drop_table("scene_object_identities")
