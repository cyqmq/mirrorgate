#!/usr/bin/env python3
"""Use the local MirrorGate gateway from Python (standard library only).

Start the gateway first:

    mirrorgate serve --listen 127.0.0.1:8787

Then:

    python mirrorgate_gateway.py resolve https://github.com/git/git/archive/refs/tags/v2.43.0.zip
    python mirrorgate_gateway.py route   https://github.com/git/git/archive/refs/tags/v2.43.0.zip
    python mirrorgate_gateway.py download https://github.com/git/git/archive/refs/tags/v2.43.0.zip git.zip
    python mirrorgate_gateway.py status

The gateway exposes the same engine the CLI, C ABI and mobile bindings use, so
Python apps can piggyback on one shared health cache and circuit breaker.
"""
from __future__ import annotations

import json
import os
import sys
import urllib.parse
import urllib.request

BASE = os.environ.get("MIRRORGATE_GATEWAY", "http://127.0.0.1:8787").rstrip("/")


def api_get(path: str, **params: str) -> dict:
    query = urllib.parse.urlencode({k: v for k, v in params.items() if v})
    url = f"{BASE}{path}" + (f"?{query}" if query else "")
    with urllib.request.urlopen(url, timeout=120) as resp:
        return json.loads(resp.read().decode("utf-8"))


def github_path(target: str) -> str:
    """Turn https://github.com/owner/repo/... into /gh/github.com/owner/repo/..."""
    parsed = urllib.parse.urlsplit(target)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"not an absolute URL: {target}")
    path = f"/gh/{parsed.netloc.lower()}{parsed.path}"
    if parsed.query:
        path += "?" + parsed.query
    return path


def resolve(target: str, strategy: str = "auto") -> str:
    data = api_get("/api/resolve", url=target, strategy=strategy)
    return data["url"]


def route(target: str, strategy: str = "auto") -> dict:
    return api_get("/api/route", url=target, strategy=strategy)


def download(target: str, dest: str, strategy: str = "auto") -> None:
    """Stream a GitHub URL through the gateway with automatic mirror failover."""
    url = BASE + github_path(target)
    request = urllib.request.Request(url, headers={"X-MirrorGate-Strategy": strategy})
    tmp = dest + ".part"
    with urllib.request.urlopen(request, timeout=600) as resp, open(tmp, "wb") as out:
        mirror = resp.headers.get("X-MirrorGate-Mirror", "?")
        print(f"served by {mirror}, HTTP {resp.status}", file=sys.stderr)
        while True:
            chunk = resp.read(256 * 1024)
            if not chunk:
                break
            out.write(chunk)
    os.replace(tmp, dest)


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    cmd = argv[1]
    if cmd == "status":
        print(json.dumps(api_get("/api/status"), indent=2, ensure_ascii=False))
    elif cmd == "resolve" and len(argv) >= 3:
        print(resolve(argv[2], argv[3] if len(argv) > 3 else "auto"))
    elif cmd == "route" and len(argv) >= 3:
        print(json.dumps(route(argv[2], argv[3] if len(argv) > 3 else "auto"), indent=2, ensure_ascii=False))
    elif cmd == "download" and len(argv) >= 4:
        download(argv[2], argv[3], argv[4] if len(argv) > 4 else "auto")
        print(f"saved to {argv[3]}")
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Exception as exc:  # noqa: BLE001 - demo script
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)
