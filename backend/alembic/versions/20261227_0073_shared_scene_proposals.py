"""Move legacy pin-keyed scene drafts and receipts to project-owned proposals."""

import sqlalchemy as sa

from alembic import op

revision = "20261227_0073"
down_revision = "20261227_0072"
branch_labels = None
depends_on = None


RECEIPT_CHECK = (
    "(reviewed_scene_revision IS NULL AND applied_scene_revision IS NULL) OR "
    "(reviewed_scene_revision IS NOT NULL AND applied_scene_revision IS NOT NULL AND "
    "reviewed_scene_revision >= 0 AND applied_scene_revision = reviewed_scene_revision + 1)"
)
PIN_SCOPE_TRIGGERS = (
    ("trg_comment_pin_proposal_insert", "INSERT"),
    ("trg_comment_pin_proposal_update", "UPDATE OF proposal_id, project_id"),
)
PROPOSAL_SCOPE_TRIGGER = "trg_scene_proposal_project_update"


def _begin() -> sa.Connection:
    bind = op.get_bind()
    # SQLite does not automatically start a transaction for DDL. Lock before
    # reading or changing the old layout, and hold the lock through the stamp.
    bind.exec_driver_sql("UPDATE comment_pins SET id=id WHERE 0")
    return bind


def _version_columns() -> tuple:
    return (
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("operations", sa.JSON(), nullable=False),
        sa.Column("reviewed_scene_revision", sa.Integer()),
        sa.Column("applied_scene_revision", sa.Integer()),
    )


def upgrade() -> None:
    bind = _begin()
    op.create_table(
        "scene_proposals",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "project_id",
            sa.Text(),
            sa.ForeignKey("projects.id", ondelete="CASCADE"),
            nullable=False,
        ),
        *_version_columns(),
        sa.CheckConstraint("revision > 0", name="ck_scene_proposal_revision"),
        sa.CheckConstraint(RECEIPT_CHECK, name="ck_scene_proposal_receipt"),
    )
    op.create_index("ix_scene_proposals_project_id", "scene_proposals", ["project_id"])
    bind.exec_driver_sql("""
        INSERT INTO scene_proposals
            (id, project_id, revision, operations, reviewed_scene_revision, applied_scene_revision)
        SELECT d.pin_id, p.project_id, d.revision, d.operations,
               d.reviewed_scene_revision, d.applied_scene_revision
        FROM comment_scene_diffs d LEFT JOIN comment_pins p ON p.id = d.pin_id
    """)
    # Inline nullable FK avoids rebuilding the pin table and its cascading child tables.
    bind.exec_driver_sql("""
        ALTER TABLE comment_pins ADD COLUMN proposal_id TEXT
        REFERENCES scene_proposals(id)
    """)
    op.create_index("ix_comment_pins_proposal_id", "comment_pins", ["proposal_id"])
    for name, event in PIN_SCOPE_TRIGGERS:
        bind.exec_driver_sql(f"""
            CREATE TRIGGER {name} BEFORE {event} ON comment_pins
            WHEN NEW.proposal_id IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM scene_proposals WHERE id=NEW.proposal_id AND project_id=NEW.project_id
            ) BEGIN SELECT RAISE(ABORT, 'Comment proposal must belong to the same project'); END
        """)
    bind.exec_driver_sql(f"""
        CREATE TRIGGER {PROPOSAL_SCOPE_TRIGGER} BEFORE UPDATE OF project_id ON scene_proposals
        WHEN NEW.project_id IS NOT OLD.project_id
        BEGIN SELECT RAISE(ABORT, 'Scene proposal cannot change projects'); END
    """)
    bind.exec_driver_sql("""
        UPDATE comment_pins SET proposal_id=id
        WHERE id IN (SELECT id FROM scene_proposals)
    """)
    op.drop_table("comment_scene_diffs")


def downgrade() -> None:
    bind = _begin()
    # The predecessor uses the only pin ID as identity. Do not select a peer,
    # rekey a new singleton, or discard a proposal with no remaining links.
    if bind.exec_driver_sql("""
        SELECT 1 FROM scene_proposals s
        WHERE NOT EXISTS (
            SELECT 1 FROM comment_pins p
            WHERE p.proposal_id=s.id AND p.id=s.id AND p.project_id=s.project_id
        ) OR EXISTS (
            SELECT 1 FROM comment_pins p WHERE p.proposal_id=s.id AND p.id!=s.id
        ) LIMIT 1
    """).first():
        raise RuntimeError(
            "Cannot downgrade with proposals not representable by their legacy pin ID"
        )
    op.create_table(
        "comment_scene_diffs",
        sa.Column(
            "pin_id",
            sa.Text(),
            sa.ForeignKey("comment_pins.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        *_version_columns(),
        sa.CheckConstraint("revision > 0", name="ck_comment_scene_diff_revision"),
        sa.CheckConstraint(RECEIPT_CHECK, name="ck_comment_scene_diff_receipt"),
    )
    bind.exec_driver_sql("""
        INSERT INTO comment_scene_diffs
            (pin_id, revision, operations, reviewed_scene_revision, applied_scene_revision)
        SELECT id, revision, operations, reviewed_scene_revision, applied_scene_revision
        FROM scene_proposals
    """)
    for name, _ in PIN_SCOPE_TRIGGERS:
        bind.exec_driver_sql(f"DROP TRIGGER {name}")
    bind.exec_driver_sql(f"DROP TRIGGER {PROPOSAL_SCOPE_TRIGGER}")
    op.drop_index("ix_comment_pins_proposal_id", table_name="comment_pins")
    op.drop_column("comment_pins", "proposal_id")
    op.drop_table("scene_proposals")
