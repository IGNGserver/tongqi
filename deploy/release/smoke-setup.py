"""Check an isolated release through the Web proxy, without contacting GitHub."""
from http.client import HTTPConnection
import json
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit


def verify(web, env_file, compose):
    env = dict(line.split("=", 1) for line in Path(env_file).read_text().splitlines()
               if line.startswith("TONGQI_") or line.startswith("DATABASE_URL="))
    if "DATABASE_URL" in env:
        env["MYSQL_PASSWORD"] = urlsplit(env["DATABASE_URL"]).password or ""

    def post(action, data):
        # Reproduce the original Origin preserved by the private TLS gateway.
        connection = HTTPConnection(web, timeout=15)
        try:
            connection.request("POST", "/v1/setup/" + action, json.dumps(data),
                               {"Origin": "https://" + web, "Content-Type": "application/json"})
            response = connection.getresponse()
            if response.status != 200 or response.getheader("Cache-Control") != "no-store":
                raise ValueError()
            return json.load(response)
        finally:
            connection.close()

    if post("status", {}) != {"phase": "setup"}:
        sys.exit("Fresh Web panel did not offer setup")
    result = post("unlock", {"token": env["TONGQI_SETUP_TOKEN"]})
    if (set(result) != {"binding", "app"} or result["app"] is not None
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", result["binding"])):
        sys.exit("Unexpected setup response")
    logs = subprocess.check_output([*compose, "logs", "--no-color", "server", "web"], stderr=subprocess.STDOUT)
    for value in [*env.values(), result["binding"]]:
        if len(value) >= 32 and value.encode() in logs:
            sys.exit("Credential found in service logs")


if __name__ == "__main__":
    try:
        verify(sys.argv[1], sys.argv[2], sys.argv[3:])
    except Exception:
        # A malformed response or subprocess error must never expose its payload.
        sys.exit("Unable to verify first setup or inspect service logs")
