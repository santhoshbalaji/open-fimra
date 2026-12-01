#!/usr/bin/env python3
"""Operate the dedicated agency demo project."""

import argparse
import fcntl
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import subprocess
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[2]
PROJECT = "open-fimra-demo"
SERVICES = ("demo-db", "demo-keycloak", "demo-api", "demo-web")


def compose_command(env_file):
    return [
        "docker", "compose", "--project-name", PROJECT, "--env-file", str(env_file),
        "-f", str(ROOT / "deploy/compose/compose.demo.yml"),
    ]


def run(compose, *args, capture=False):
    return subprocess.run(
        [*compose, *args], check=True, text=True, stdout=subprocess.PIPE if capture else None,
    ).stdout


def reset(compose):
    # The lock is shared by invocations from any checkout on this host.
    lockfile = Path("/tmp") / f"{PROJECT}-{os.getuid()}.lock"
    with lockfile.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("A demo reset is already running.") from None
        run(compose, "up", "-d", "--wait", "demo-db")
        run(compose, "stop", "demo-web", "demo-api")
        run(compose, "run", "--rm", "--no-deps", "demo-seed", "reset")
        run(compose, "up", "-d", "--wait", "demo-web")
        health(compose)


def health(compose):
    states = run(compose, "ps", "--status", "running", "--format", "{{.Service}} {{.Health}}", capture=True)
    unhealthy = set(SERVICES) - {line.removesuffix(" healthy") for line in states.splitlines()}
    if unhealthy:
        raise RuntimeError("Demo services are unavailable: " + ", ".join(sorted(unhealthy)))

    origin = run(compose, "exec", "-T", "demo-web", "printenv", "FIMRA_DEMO_ORIGIN", capture=True).strip()
    issuer_path = "/realms/open-fimra-demo"
    checks = (
        ("/config.json", 200, "issuer"),
        (f"{issuer_path}/.well-known/openid-configuration", 200, "issuer"),
        ("/api/v1/me", 401, None),
    )
    connection = HTTPConnection("127.0.0.1", 18305, timeout=10)
    try:
        for path, status, field in checks:
            connection.request("GET", path, headers={"Host": urlsplit(origin).netloc})
            response = connection.getresponse()
            body = response.read()
            if response.status != status:
                raise RuntimeError(f"Demo front door returned HTTP {response.status} for {path} (expected {status}).")
            if field and json.loads(body).get(field) != origin + issuer_path:
                raise RuntimeError(f"Demo front door returned an unexpected issuer for {path}.")
    finally:
        connection.close()
    print("Demo database, sign-in, API and front door are healthy.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=ROOT / ".env.demo")
    parser.add_argument("action", choices=("reset", "health"))
    args = parser.parse_args()
    compose = compose_command(args.env_file.resolve())
    try:
        if args.action == "reset":
            reset(compose)
        else:
            health(compose)
    except subprocess.CalledProcessError as error:
        parser.exit(1, f"Demo operation failed with Compose exit status {error.returncode}.\n")
    except (OSError, RuntimeError, ValueError) as error:
        parser.exit(1, f"Demo operation failed. {error}\n")


if __name__ == "__main__":
    main()
