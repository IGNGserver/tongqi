from pathlib import Path
import hashlib
import json
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
import zipfile

from package import build


class BundleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)
        self.args = [
            "v1.2.3-rc.1", "igngserver/tongqi", "a" * 40,
            "sha256:" + "b" * 64, "sha256:" + "c" * 64, self.out,
        ]

    def test_release_archive(self):
        tag = self.args[0]
        archive = build(*self.args)
        self.assertEqual(archive.name, f"tongqi-compose-{tag}.zip")
        self.assertEqual(
            (self.out / "SHA256SUMS.txt").read_text(),
            f"{hashlib.sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n",
        )
        with zipfile.ZipFile(archive) as z:
            prefix = f"tongqi-compose-{tag}/"
            self.assertEqual(set(z.namelist()), {prefix + name for name in [
                "compose.yaml", "compose.external.yaml", "compose.github.yaml", "release.json", "VERSION",
                "init-env.sh", "README.md", "github-login.md", "LICENSE",
            ]})
            meta = json.loads(z.read(prefix + "release.json"))
            self.assertEqual(meta["version"], tag)
            self.assertEqual(meta["channel"], "preview")
            self.assertEqual(meta["source_commit"], self.args[2])
            self.assertEqual(meta["platforms"], ["linux/amd64", "linux/arm64"])
            self.assertEqual(meta["deployment_modes"], {
                "embedded_mysql": "compose.yaml", "external_mysql": "compose.external.yaml",
            })
            external = z.read(prefix + "compose.external.yaml").decode()
            self.assertIn(meta["images"]["server"], external)
            self.assertIn(meta["images"]["web"], external)
            self.assertNotIn(meta["images"]["db"], external)
            self.assertNotIn("build:", external)
            compose = z.read(prefix + "compose.yaml").decode()
            self.assertNotIn("build:", compose)
            self.assertNotIn(":latest", compose)
            for image in meta["images"].values():
                self.assertIn(image, compose)

    def test_same_provenance_produces_the_same_archive(self):
        first = build(*self.args)
        retry = self.args.copy()
        retry[-1] = self.out / "retry"
        self.assertEqual(first.read_bytes(), build(*retry).read_bytes())

    def test_rejects_bad_tag_repo_commit_or_digest(self):
        for index, value in [
            (0, "main"), (0, "v1.2.03"), (0, "v0.2.0+build.1"),
            (1, "IGNGserver/tongqi"), (1, "a/b\nimage: injected"),
            (2, "main"), (3, "latest"), (4, "sha256:abcd"),
        ]:
            with self.subTest(value=value):
                invalid = self.args.copy()
                invalid[index] = value
                with self.assertRaises(ValueError):
                    build(*invalid)

    @unittest.skipUnless(shutil.which("openssl"), "OpenSSL is needed for initialization")
    def test_initializer_does_not_replace_secrets(self):
        self.args[0] = "v1.2.3"
        archive = build(*self.args)
        with zipfile.ZipFile(archive) as z:
            z.extractall(self.out)
        work = self.out / "tongqi-compose-v1.2.3"
        subprocess.run(["sh", "init-env.sh"], cwd=work, check=True, capture_output=True)
        env = work / ".env"
        original = env.read_text()
        self.assertEqual(stat.S_IMODE(env.stat().st_mode), 0o600)
        pairs = dict(line.split("=", 1) for line in original.splitlines())
        self.assertEqual(len(set(pairs.values())), 3)
        self.assertEqual(len(pairs["TONGQI_HOOK_KEY"]), 64)
        self.assertEqual(json.loads((work / "release.json").read_text())["channel"], "stable")
        subprocess.run(["sh", "init-env.sh"], cwd=work, check=True, capture_output=True)
        self.assertEqual(env.read_text(), original)
        subprocess.run(["sh", "init-env.sh", "external"], cwd=work, check=True, capture_output=True)
        external = work / ".env.external"
        external_original = external.read_text()
        self.assertEqual(stat.S_IMODE(external.stat().st_mode), 0o600)
        self.assertNotIn("TONGQI_ROOT_PASSWORD", external_original)
        self.assertNotIn("TONGQI_DB_PASSWORD", external_original)
        self.assertIn("# DATABASE_URL=", external_original)
        self.assertIn("# MYSQL_CA_FILE=", external_original)
        self.assertEqual(env.read_text(), original)
        subprocess.run(["sh", "init-env.sh", "external"], cwd=work, check=True, capture_output=True)
        self.assertEqual(external.read_text(), external_original)

    @unittest.skipUnless(shutil.which("docker") and os.environ.get("TONGQI_TEST_COMPOSE"),
                         "enable with TONGQI_TEST_COMPOSE=1 and Docker Compose")
    def test_compose_renders_from_extracted_download(self):
        archive = build(*self.args)
        with zipfile.ZipFile(archive) as z:
            z.extractall(self.out)
        work = self.out / f"tongqi-compose-{self.args[0]}"
        subprocess.run(["sh", "init-env.sh"], cwd=work, check=True, capture_output=True)
        config = json.loads(subprocess.check_output(
            ["docker", "compose", "config", "--format", "json"], cwd=work
        ))
        meta = json.loads((work / "release.json").read_text())
        self.assertEqual(set(config["services"]), {"db", "server", "web"})
        self.assertEqual(config["name"], "tongqi")
        for name, service in config["services"].items():
            self.assertEqual(service["image"], meta["images"][name])
            self.assertNotIn("build", service)
            self.assertIn("healthcheck", service)
            for port in service.get("ports", []):
                self.assertEqual(port["host_ip"], "127.0.0.1")

        subprocess.run(["sh", "init-env.sh", "external"], cwd=work, check=True, capture_output=True)
        ca = work / "fixture-ca.pem"
        ca.write_text("Compose mapping fixture only")
        env_file = work / ".env.external"
        with env_file.open("a") as out:
            out.write("DATABASE_URL=mysql://tongqi:not-a-password@mysql.fixture/tongqi\n")
            out.write(f"MYSQL_CA_FILE={ca}\n")
        external = json.loads(subprocess.check_output([
            "docker", "compose", "--env-file", ".env.external", "-f", "compose.external.yaml",
            "config", "--format", "json",
        ], cwd=work))
        self.assertEqual(set(external["services"]), {"server", "web"})
        for name, service in external["services"].items():
            self.assertEqual(service["image"], meta["images"][name])
            self.assertNotIn("build", service)
        self.assertNotIn("volumes", external)
        server = external["services"]["server"]
        self.assertNotIn("depends_on", server)
        self.assertNotIn("MYSQL_SOCKET", server["environment"])
        self.assertNotIn("DATABASE_URL", external["services"]["web"]["environment"])
        self.assertEqual(server["environment"]["MYSQL_CA_FILE"], "/run/secrets/tongqi_mysql_ca")
        self.assertEqual(external["secrets"]["tongqi_mysql_ca"]["file"], str(ca))


if __name__ == "__main__":
    unittest.main()
