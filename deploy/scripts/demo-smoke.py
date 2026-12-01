#!/usr/bin/env python3
"""Verify routes and perform a destructive reset on a disposable loopback demo."""

import argparse
from http.client import HTTPConnection
import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
ORIGIN = "http://127.0.0.1:18305"
REALM = "/realms/open-fimra-demo"


def smoke(env_file):
    compose = [
        "docker", "compose", "--project-name", "open-fimra-demo", "--env-file", env_file,
        "-f", str(ROOT / "deploy/compose/compose.demo.yml"),
    ]

    def output(*args):
        return subprocess.check_output([*compose, *args], text=True).strip()

    config = json.loads(output("config", "--format", "json"))
    services = config["services"]
    assert services["demo-web"]["environment"]["FIMRA_DEMO_ORIGIN"] == ORIGIN
    assert output("exec", "-T", "demo-web", "printenv", "FIMRA_DEMO_ORIGIN") == ORIGIN
    published = {
        (name, port.get("host_ip"), str(port["published"]), port["target"])
        for name, service in services.items()
        for port in service.get("ports", [])
    }
    assert published == {("demo-web", "127.0.0.1", "18305", 8080)}
    for name in ("demo-api", "demo-db", "demo-keycloak", "demo-seed"):
        assert set(services[name]["networks"]) == {"default"}
    assert config["networks"]["default"]["internal"]

    def request(path, want, method="GET", headers=None, body=None):
        connection = HTTPConnection("127.0.0.1", 18305, timeout=10)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            payload = response.read()
            assert response.status == want, f"{method} {path} returned {response.status}, expected {want}"
            assert response.getheader("X-Content-Type-Options") == "nosniff"
            return payload
        finally:
            connection.close()

    for path in (
        "/admin", "/admin/", "/admin/realms/open-fimra-demo", "/realms/master",
        "/realms/master/.well-known/openid-configuration", "/health", "/health/ready",
        "/healthz", "/livez", "/readyz", "/metrics", "/lb-check",
        f"{REALM}/account", f"{REALM}/login-actions/reset-credentials",
        f"{REALM}/login-actions/registration", f"{REALM}/login-actions/required-action",
        f"{REALM}/protocol/openid-connect/token/introspect",
    ):
        request(path, 404)
    request(f"{REALM}/account", 404, method="POST")
    request(f"{REALM}/protocol/openid-connect/auth?kc_action=UPDATE_PASSWORD", 404)
    request("/api/v1/workspaces/demo/layer-imports", 403, method="POST")
    request("/api/v1/workspaces/demo/alerts/example/attachments/example", 403, method="PUT")
    request("/api/v1/workspaces/demo/operations-records/example/attachments/example", 403, method="PUT")
    request(f"{REALM}/protocol/openid-connect/token", 413, method="POST", body=b"x" * (16 * 1024 + 1))
    request("/", 421, headers={"Host": "unexpected.example.invalid"})
    request("/callback", 200)
    request("/api/v1/me", 401)
    assert json.loads(request("/config.json", 200))["demo"] is True
    discovery = json.loads(request(f"{REALM}/.well-known/openid-configuration", 200))
    assert discovery["issuer"] == ORIGIN + REALM
    for name in ("authorization_endpoint", "token_endpoint", "jwks_uri", "end_session_endpoint"):
        assert discovery[name].startswith(ORIGIN + REALM + "/")
    request(discovery["jwks_uri"].removeprefix(ORIGIN), 200)
    print("Compose isolation, Caddy route rules and request caps passed.", flush=True)

    def sql(query):
        return output("exec", "-T", "demo-db", "psql", "-XAt", "-v", "ON_ERROR_STOP=1",
                      "-U", "fimra_demo", "-d", "fimra_demo", "-c", query)

    before = int(sql("SELECT extract(epoch FROM seeded_at)::bigint FROM demo_seed_ready"))
    sql("UPDATE workspaces SET name = 'Reset smoke test' WHERE slug = 'demo'")
    output("exec", "-T", "demo-api", "touch", "/demo-files/reset-smoke-test")
    subprocess.run([sys.executable, str(ROOT / "deploy/scripts/demo-ops.py"), "--env-file", env_file, "reset"], check=True)
    assert sql("SELECT name FROM workspaces WHERE slug = 'demo'") == "Demo State"
    after = int(sql("SELECT extract(epoch FROM seeded_at)::bigint FROM demo_seed_ready"))
    assert after > before
    assert sql("SELECT max(observed_at) BETWEEN now() - interval '3 hours' AND now() FROM detections") == "t"
    assert sql("SELECT count(DISTINCT role_slug) FROM role_assignments") == "5"
    output("exec", "-T", "demo-api", "test", "!", "-e", "/demo-files/reset-smoke-test")
    print("Reset restored the synthetic workspace, refreshed timestamps and removed visitor files.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, required=True)
    smoke(str(parser.parse_args().env_file.resolve()))
