"""Loopback-only Python socket guard used for the disposable probe."""

import ipaddress
import socket


def local(host):
    if host in (None, "", "localhost", b"localhost"):
        return
    try:
        if ipaddress.ip_address(host).is_loopback:
            return
    except ValueError:
        pass
    raise OSError("Probe blocks non-loopback networking")


def guard(original):
    def wrapped(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6):
            local(address[0])
        return original(sock, address)

    return wrapped


socket.socket.connect = guard(socket.socket.connect)
socket.socket.connect_ex = guard(socket.socket.connect_ex)
original_resolve = socket.getaddrinfo


def resolve(host, *args, **kwargs):
    local(host)
    return original_resolve(host, *args, **kwargs)


socket.getaddrinfo = resolve
