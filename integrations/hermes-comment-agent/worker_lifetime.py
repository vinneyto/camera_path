"""Linux guardian for one worker process group; never imports Hermes."""

import ctypes
import os
import select
import signal
import sys
import time
from contextlib import suppress

PR_SET_PDEATHSIG = 1


def supervise(lifetime_fd, ipc_fd, deadline_ns, run):
    if sys.platform != "linux" or os.getsid(0) != os.getpid():
        raise RuntimeError("Comment worker needs its own Linux session")
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)  # Keep the child PID reserved until waitpid.
    lifetime = select.poll()
    lifetime.register(lifetime_fd, select.POLLIN | select.POLLHUP | select.POLLERR)

    def expired():
        return time.monotonic_ns() >= deadline_ns or bool(lifetime.poll(0))

    if expired():
        return 1  # Includes backend death before this interpreter even started.

    guardian = os.getpid()
    child = os.fork()
    if child == 0:
        code = 1
        try:
            # Even forced guardian cleanup must kill its direct worker. Setting
            # the signal, then checking PPID, covers death before prctl ran.
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0) != 0:
                raise OSError(ctypes.get_errno(), "Could not bind comment worker lifetime")
            if os.getppid() == guardian and not expired():
                os.setpgid(0, 0)
                os.close(lifetime_fd)
                run()
                code = 0
        finally:
            os._exit(code)

    finished = False
    try:
        # Do this from both sides so the group exists before waiting, even if
        # the worker was stopped immediately after fork. The leader is not reaped
        # until after cleanup; this never signals a recycled group ID.
        os.setpgid(child, child)
        os.close(ipc_fd)
        pidfd = os.pidfd_open(child)
        try:
            lifetime.register(pidfd, select.POLLIN)
            remaining = max(0, (deadline_ns - time.monotonic_ns() + 999_999) // 1_000_000)
            ready = dict(lifetime.poll(remaining))
            finished = (
                lifetime_fd not in ready
                and bool(ready.get(pidfd, 0) & select.POLLIN)
                and time.monotonic_ns() < deadline_ns
            )
        finally:
            os.close(pidfd)
    finally:
        with suppress(ProcessLookupError):
            os.killpg(child, signal.SIGKILL)
        # Also cover failure before setpgid. The unreaped direct child's PID is
        # still ours, even if it has already exited.
        with suppress(ProcessLookupError):
            os.kill(child, signal.SIGKILL)
        _, status = os.waitpid(child, 0)
    return 0 if finished and os.waitstatus_to_exitcode(status) == 0 else 1
