"""Email delivery contract; codes must never be written to application logs."""

import re
from typing import Literal, Protocol

CodePurpose = Literal["sign-in", "password reset"]


def normalize_email(value: str) -> str:
    email = value.strip().lower()
    if len(email) > 128 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
        raise ValueError("A valid email address is required")
    return email


class AuthEmailError(Exception):
    pass


class AuthEmailSender(Protocol):
    async def send_code(
        self, recipient: str, code: str, *, purpose: CodePurpose = "sign-in"
    ) -> None: ...


def code_message(code: str, purpose: CodePurpose = "sign-in") -> str:
    return f"Your Camera Path {purpose} code is {code}. It expires in 5 minutes."
