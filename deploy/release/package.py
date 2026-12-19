#!/usr/bin/env python3
"""Build a self-contained, no-build Compose bundle from exact release inputs."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import zipfile

HERE = Path(__file__).resolve().parent
NUMBER = r"(?:0|[1-9][0-9]*)"
VERSION = re.compile(rf"v{NUMBER}\.{NUMBER}\.{NUMBER}(?:-(?:alpha|beta|rc)\.{NUMBER})?\Z")
REPOSITORY = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*/[a-z0-9]+(?:[._-][a-z0-9]+)*\Z")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
COMMIT = re.compile(r"[0-9a-f]{40}\Z")
# Official multiarch MySQL 8.4.7 index; bump only via a tested PR.
DB = "docker.io/library/mysql:8.4.7@sha256:0426ec38c7a10aa45ba383887df7878f74ee70e2fd589c7b69207f3577901903"


def add(z, path, data, mode=0o644):
    entry = zipfile.ZipInfo(path)
    entry.create_system = 3  # Unzip source files with a predictable Unix mode.
    entry.external_attr = (0o100000 | mode) << 16
    z.writestr(entry, data, compress_type=zipfile.ZIP_DEFLATED)


def build(tag, repo, commit, server_digest, web_digest, output):
    if not VERSION.fullmatch(tag) or len(tag) > 64:
        raise ValueError("use vX.Y.Z, vX.Y.Z-alpha.N, -beta.N or -rc.N")
    if not REPOSITORY.fullmatch(repo):
        raise ValueError("use a lowercase owner and repository name")
    if not COMMIT.fullmatch(commit):
        raise ValueError("use the full source commit SHA")
    if not all(DIGEST.fullmatch(d) for d in (server_digest, web_digest)):
        raise ValueError("use full sha256 image digests")
    pinned = {
        "db": DB,
        "server": f"ghcr.io/{repo}-server:{tag}@{server_digest}",
        "web": f"ghcr.io/{repo}-web:{tag}@{web_digest}",
    }
    def render(filename):
        template = (HERE / (filename + ".in")).read_text()
        for token, value in {
            "@VERSION@": tag, "@DB_IMAGE@": pinned["db"], "@SERVER_IMAGE@": pinned["server"],
            "@WEB_IMAGE@": pinned["web"],
        }.items():
            template = template.replace(token, value)
        if re.search(r"@[A-Z_]+@", template):
            raise ValueError(f"unrendered marker in {filename}")
        return template

    name = f"tongqi-compose-{tag}"
    archive = output / f"{name}.zip"
    metadata = {
        "version": tag,
        "channel": "preview" if "-" in tag else "stable",
        "source_commit": commit,
        "images": pinned,
        "platforms": ["linux/amd64", "linux/arm64"],
        "deployment_modes": {"embedded_mysql": "compose.yaml", "external_mysql": "compose.external.yaml"},
    }
    output.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as z:
        for filename in metadata["deployment_modes"].values():
            add(z, f"{name}/{filename}", render(filename))
        add(z, f"{name}/release.json", json.dumps(metadata, indent=2) + "\n")
        add(z, f"{name}/VERSION", tag + "\n")
        for src, dst in [
            (HERE / "init-env.sh", "init-env.sh"),
            (HERE.parent.parent / "docs" / "release.md", "README.md"),
            (HERE.parent.parent / "docs" / "github-login.md", "github-login.md"),
            (HERE.parent.parent / "compose.github.yaml", "compose.github.yaml"),
            (HERE.parent.parent / "LICENSE", "LICENSE"),
        ]:
            add(z, f"{name}/{dst}", src.read_bytes(), 0o755 if dst == "init-env.sh" else 0o644)
    with (output / "SHA256SUMS.txt").open("x") as checksum:
        checksum.write(f"{hashlib.sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n")
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--server-digest", required=True)
    parser.add_argument("--web-digest", required=True)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    try:
        print(build(args.tag, args.repo, args.commit, args.server_digest, args.web_digest, args.output))
    except (ValueError, FileExistsError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
