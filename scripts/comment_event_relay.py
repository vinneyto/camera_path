"""Private Camera Path comment event intake. Routing data never grants tool authority."""

import hashlib
import hmac
import re
import sqlite3
import time
from collections.abc import Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    ValidationError,
    field_validator,
    model_validator,
)

MAX_EVENT_BYTES = 4096
MAX_SKEW_MS = 300_000
MAX_EVENT_AGE_MS = 86_400_000
MAX_PENDING = 1000
MAX_READ_ATTEMPTS = 8
Identifier = Annotated[str, Field(pattern=r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")]
# Backend commit revisions are stored as SQLite signed integers.
Revision = Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
Token = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
Session = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")]
DELIVERY_STATES = (
    "pending",
    "claimed",
    "uncertain",
    "completed",
    "discarded",
    "failed",
)
# A backing-off head blocks later revisions of its pin, not other pins. Reuse the
# predicate at selection and after the private read, when claiming atomically.
THREAD_HEAD = """
    NOT EXISTS (
        SELECT 1 FROM delivery AS other
        WHERE other.generation=candidate.generation AND other.event_id!=candidate.event_id
          AND json_extract(other.payload,'$.pin_id')=json_extract(candidate.payload,'$.pin_id')
          AND (other.state='claimed' OR (other.state='pending' AND
              (json_extract(other.payload,'$.project_revision'), other.event_id) <
              (json_extract(candidate.payload,'$.project_revision'), candidate.event_id)))
    )
"""
POSSIBLE_HANDOFF_STATES = "('completed','admitted','uncertain')"


def current_ms() -> int:
    return time.time_ns() // 1_000_000


class Event(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True, frozen=True)

    type: Literal["comment.message.created"]
    version: Literal[1]
    event_id: Identifier
    project_id: Identifier
    pin_id: Identifier
    message_id: Identifier
    project_revision: Revision
    has_annotation: StrictBool

    @field_validator("version", mode="before")
    @classmethod
    def reject_bool_version(cls, value: object) -> object:
        if type(value) is not int:
            raise ValueError("Invalid event version type")
        return value


class Control(BaseModel):
    """Fixed local-only RPC; never accepted from the producer or HTTP handler."""

    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    op: Literal["status", "enable", "disable"]
    project_id: Identifier
    expected: Token | None = None
    generation: Token | None = None
    session_id: Session | None = None

    @model_validator(mode="after")
    def operation_fields(self):
        fields = {"op", "project_id"}
        if self.op != "status":
            fields |= {"expected", "generation"}
        if self.op == "enable":
            fields.add("session_id")
        if self.model_fields_set != fields or any(getattr(self, f) is None for f in fields):
            raise ValueError("Invalid control fields")
        return self


@dataclass(frozen=True)
class Pending:
    event: Event
    generation: str
    attempts: int
    created_ms: int


class Inbox:
    """The process that binds a session and the worker share a durable admission fence."""

    def __init__(self, path: Path, project_id: str, *, initialize: bool = True):
        self.path = path
        self.project_id = project_id
        if not initialize:
            return
        with self.transaction() as connection:
            connection.execute("""
                CREATE TABLE IF NOT EXISTS binding (
                    slot INTEGER PRIMARY KEY CHECK (slot = 1), project TEXT NOT NULL,
                    generation TEXT, session_id TEXT, since_ms INTEGER, control_revision TEXT
                )
            """)
            connection.execute("""
                CREATE TABLE IF NOT EXISTS delivery (
                    event_id TEXT PRIMARY KEY, payload TEXT NOT NULL, generation TEXT NOT NULL,
                    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                    due_ms INTEGER NOT NULL, created_ms INTEGER NOT NULL
                )
            """)
            connection.execute("""
                CREATE INDEX IF NOT EXISTS due_delivery ON delivery(generation, state, due_ms)
            """)
            connection.execute("""
                CREATE INDEX IF NOT EXISTS thread_delivery ON delivery(
                    json_extract(payload,'$.pin_id'), json_extract(payload,'$.project_revision'),
                    generation, state)
            """)
            connection.execute(
                "INSERT OR IGNORE INTO binding(slot, project) VALUES(1, ?)",
                (project_id,),
            )
            if self.binding(connection)[0] != project_id:
                raise ValueError("Inbox database belongs to another project")
            columns = {record[1] for record in connection.execute("PRAGMA table_info(binding)")}
            if "control_revision" not in columns:
                connection.execute("ALTER TABLE binding ADD COLUMN control_revision TEXT")
            if connection.execute("SELECT control_revision FROM binding").fetchone()[0] is None:
                # Legacy split-gate bindings lack a coordinated generation. Keep receipts, but
                # do not deliver any of their queued work after upgrading to chat control.
                self._disable(connection, uuid4().hex)

    @contextmanager
    def transaction(self, *, write: bool = True):
        location = self.path if write else self.path.as_uri() + "?mode=ro"
        connection = sqlite3.connect(location, uri=not write, timeout=5)
        try:
            connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield connection
            connection.commit()
        finally:
            connection.close()

    @staticmethod
    def binding(connection: sqlite3.Connection):
        return connection.execute(
            "SELECT project, generation, session_id, since_ms FROM binding"
        ).fetchone()

    @staticmethod
    def _disable(connection, revision):
        connection.execute(
            "UPDATE binding SET generation=NULL, session_id=NULL, since_ms=NULL, "
            "control_revision=?",
            (revision,),
        )
        connection.execute("UPDATE delivery SET state='discarded' WHERE state='pending'")

    def control(self, request: Control) -> dict:
        if request.project_id != self.project_id:
            return {"error": "wrong_project"}
        with self.transaction(write=request.op != "status") as connection:
            if request.op == "status":
                return {"status": self._status(connection)}
            current, revision = connection.execute(
                "SELECT generation, control_revision FROM binding"
            ).fetchone()
            if request.expected != revision:
                return {"error": "conflict"}
            if request.op == "enable":
                if current is not None:
                    return {"error": "conflict"}
                connection.execute(
                    "UPDATE binding SET generation=?, session_id=?, since_ms=?, control_revision=?",
                    (request.generation, request.session_id, current_ms(), uuid4().hex),
                )
            else:
                if current is not None and current != request.generation:
                    return {"error": "conflict"}
                # Even a disable on an empty slot invalidates an enable RPC whose reply was lost
                # and whose request may still be about to reach this transaction.
                self._disable(connection, uuid4().hex)
            return {"status": self._status(connection)}

    def recover_claimed(self):
        """Only the exclusive server at startup may mark a dead worker's claims uncertain."""
        with self.transaction() as connection:
            connection.execute("UPDATE delivery SET state='uncertain' WHERE state='claimed'")
            # Include rows from before the ordering fence was introduced.
            connection.execute(f"""
                UPDATE delivery AS pending SET state='discarded'
                WHERE state='pending' AND EXISTS (
                    SELECT 1 FROM delivery AS later WHERE later.state IN {POSSIBLE_HANDOFF_STATES}
                      AND json_extract(later.payload,'$.pin_id')
                          = json_extract(pending.payload,'$.pin_id')
                      AND json_extract(later.payload,'$.project_revision') >=
                          json_extract(pending.payload,'$.project_revision')
                )
            """)

    def status(self, *, phases: bool = True) -> dict:
        with self.transaction(write=False) as connection:
            return self._status(connection, phases=phases)

    def _status(self, connection, *, phases: bool = False) -> dict:
        project, generation, session_id, since_ms = self.binding(connection)
        if project != self.project_id:
            raise ValueError("Inbox database belongs to another project")
        counts = dict(connection.execute("SELECT state, COUNT(*) FROM delivery GROUP BY state"))
        gateway_admitted = counts.get("admitted", 0)
        legacy_completed = counts.get("completed", 0)
        # Existing callers interpret completed as the successful transport total.
        # Keep that field and the control RPC schema, but expose the phases separately.
        counts["completed"] = legacy_completed + gateway_admitted
        return {
            "project_id": project,
            "generation": generation,
            "session_id": session_id,
            "enabled_since_ms": since_ms,
            "control_revision": connection.execute(
                "SELECT control_revision FROM binding"
            ).fetchone()[0],
            **{name: counts.get(name, 0) for name in DELIVERY_STATES},
            **(
                {"gateway_admitted": gateway_admitted, "legacy_completed": legacy_completed}
                if phases
                else {}
            ),
        }

    def enqueue(self, event: Event, created_ms: int, now_ms: int) -> bool:
        with self.transaction() as connection:
            project, generation, _, since_ms = self.binding(connection)
            if generation is None or project != event.project_id or created_ms <= since_ms:
                # Off, wrong project, or older than the binding: acknowledge the discard.
                return True
            if connection.execute(
                "SELECT 1 FROM delivery WHERE event_id=?", (event.event_id,)
            ).fetchone():
                return True
            # The producer may deliver an older commit late after its own retry.
            # Once a newer handoff may have taken effect, never offer the old one.
            superseded = connection.execute(
                f"SELECT 1 FROM delivery WHERE state IN {POSSIBLE_HANDOFF_STATES} "
                "AND json_extract(payload,'$.pin_id')=? "
                "AND json_extract(payload,'$.project_revision')>=? LIMIT 1",
                (event.pin_id, event.project_revision),
            ).fetchone()
            if not superseded:
                (count,) = connection.execute(
                    "SELECT COUNT(*) FROM delivery WHERE state='pending'"
                ).fetchone()
                if count >= MAX_PENDING:
                    return False
            connection.execute(
                "INSERT INTO delivery(event_id,payload,generation,state,due_ms,created_ms) "
                "VALUES (?,?,?,?,?,?)",
                (
                    event.event_id,
                    event.model_dump_json(),
                    generation,
                    "discarded" if superseded else "pending",
                    now_ms,
                    created_ms,
                ),
            )
        return True

    def next_pending(self, now_ms: int) -> Pending | None:
        with self.transaction(write=False) as connection:
            row = connection.execute(
                "SELECT payload,generation,attempts,created_ms FROM delivery AS candidate "
                "WHERE generation=(SELECT generation FROM binding) AND state='pending' "
                f"AND due_ms<=? AND {THREAD_HEAD} ORDER BY due_ms,created_ms,event_id LIMIT 1",
                (now_ms,),
            ).fetchone()
        return Pending(Event.model_validate_json(row[0]), row[1], row[2], row[3]) if row else None

    def claim(self, row: Pending) -> str | None:
        with self.transaction() as connection:
            _, generation, session_id, _ = self.binding(connection)
            if row.generation != generation:
                return None
            changed = connection.execute(
                "UPDATE delivery AS candidate SET state='claimed' "
                "WHERE event_id=? AND generation=? AND state='pending' AND attempts=? "
                f"AND {THREAD_HEAD}",
                (row.event.event_id, generation, row.attempts),
            )
            return session_id if changed.rowcount == 1 else None

    def retry(self, row: Pending, now_ms: int, *, preclaim_refused: bool = False):
        with self.transaction() as connection:
            attempts = row.attempts + 1
            state = "failed" if attempts >= MAX_READ_ATTEMPTS else "pending"
            if preclaim_refused and self.binding(connection)[1] != row.generation:
                # Disable closes pending work; do not resurrect an in-flight offer whose
                # explicitly unclaimed response came back after the owner's fence.
                state = "discarded"
            due = now_ms + min(60, 2**attempts) * 1000
            connection.execute(
                "UPDATE delivery SET attempts=?,state=?,due_ms=? WHERE event_id=? AND generation=? "
                "AND state=? AND attempts=?",
                (
                    attempts,
                    state,
                    due,
                    row.event.event_id,
                    row.generation,
                    "claimed" if preclaim_refused else "pending",
                    row.attempts,
                ),
            )

    def retire(self, row: Pending, *, offered: bool = False):
        self.transition(row, "claimed" if offered else "pending", "discarded")

    def complete(self, row: Pending, *, gateway: bool = False):
        self.transition(row, "claimed", "admitted" if gateway else "completed")

    def uncertain(self, row: Pending):
        self.transition(row, "claimed", "uncertain")

    def transition(self, row: Pending, old: str, new: str):
        with self.transaction() as connection:
            changed = connection.execute(
                "UPDATE delivery SET state=? WHERE event_id=? AND generation=? AND state=?",
                (new, row.event.event_id, row.generation, old),
            )
            if changed.rowcount and new in {"completed", "admitted", "uncertain"}:
                # An older row can arrive while a newer offer is in flight. Drop it only
                # once that handoff succeeds or is ambiguous, not on proven refusal.
                connection.execute(
                    "UPDATE delivery SET state='discarded' WHERE state='pending' "
                    "AND json_extract(payload,'$.pin_id')=? "
                    "AND json_extract(payload,'$.project_revision')<=?",
                    (row.event.pin_id, row.event.project_revision),
                )


def receive(
    inbox: Inbox, secret: bytes, body: bytes, headers: Mapping[str, str], *, now_ms: int
) -> int:
    if len(body) > MAX_EVENT_BYTES:
        return 413
    stamp = headers.get("X-Camera-Path-Timestamp", "")
    created = headers.get("X-Camera-Path-Event-Created-Ms", "")
    signature = headers.get("X-Camera-Path-Signature", "")
    if not (
        re.fullmatch(r"[0-9]{1,12}", stamp)
        and re.fullmatch(r"[0-9]{1,15}", created)
        and re.fullmatch(r"v1=[a-f0-9]{64}", signature)
    ):
        return 401
    attempt_ms = int(stamp) * 1000
    created_ms = int(created)
    if (
        abs(now_ms - attempt_ms) > MAX_SKEW_MS
        or not -MAX_SKEW_MS <= now_ms - created_ms <= MAX_EVENT_AGE_MS
    ):
        return 401
    expected = hmac.new(
        secret, f"{stamp}.{created}.".encode("ascii") + body, hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(signature, "v1=" + expected):
        return 401
    try:
        event = Event.model_validate_json(body)
    except ValidationError:
        return 400
    return 204 if inbox.enqueue(event, created_ms, now_ms) else 503
