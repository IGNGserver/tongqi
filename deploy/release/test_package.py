from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
import zipfile

from package import build


SETUP_VARS = ("TONGQI_SETUP_TOKEN", "TONGQI_SETUP_KEY")


def values(path):
    return dict(line.split("=", 1) for line in path.read_text().splitlines()
                if line and not line.startswith("#"))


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
        result = subprocess.run(["sh", "init-env.sh"], cwd=work, check=True, capture_output=True)
        env = work / ".env"
        original = env.read_text()
        self.assertEqual(stat.S_IMODE(env.stat().st_mode), 0o600)
        pairs = values(env)
        self.assertEqual(len(set(pairs.values())), 5)
        self.assertEqual(len(pairs["TONGQI_HOOK_KEY"]), 64)
        self.assertEqual(json.loads((work / "release.json").read_text())["channel"], "stable")
        subprocess.run(["sh", "init-env.sh"], cwd=work, check=True, capture_output=True)
        self.assertTrue(env.read_text() == original, "initializer changed .env")
        ext = subprocess.run(["sh", "init-env.sh", "external"], cwd=work, check=True, capture_output=True)
        external = work / ".env.external"
        external_original = external.read_text()
        self.assertEqual(stat.S_IMODE(external.stat().st_mode), 0o600)
        external_pairs = values(external)
        self.assertEqual(len(set(external_pairs.values())), 3)
        self.assertFalse(set(pairs.values()).intersection(external_pairs.values()))
        for generated, process in [(pairs, result), (external_pairs, ext)]:
            for name in SETUP_VARS:
                self.assertTrue(re.fullmatch("[a-f0-9]{64}", generated[name]), name)
            self.assertFalse(any(secret.encode() in process.stdout + process.stderr
                                 for secret in generated.values()), "initializer leaked a credential")
        self.assertFalse("TONGQI_ROOT_PASSWORD" in external_pairs)
        self.assertFalse("TONGQI_DB_PASSWORD" in external_pairs)
        self.assertTrue("# DATABASE_URL=" in external_original)
        self.assertTrue("# MYSQL_CA_FILE=" in external_original)
        self.assertTrue(env.read_text() == original, "initializer changed .env")
        subprocess.run(["sh", "init-env.sh", "external"], cwd=work, check=True, capture_output=True)
        self.assertTrue(external.read_text() == external_original, "initializer changed .env.external")

    def check_setup_secrets(self, config, path):
        env = values(path)
        for name, service in config["services"].items():
            for key in SETUP_VARS:
                if name == "server":
                    self.assertTrue(service["environment"][key] == env[key], key)
                else:
                    self.assertFalse(key in service["environment"], f"{key} reached {name}")

    @unittest.skipUnless(shutil.which("docker") and os.environ.get("TONGQI_TEST_COMPOSE"),
                         "enable with TONGQI_TEST_COMPOSE=1 and Docker Compose")
    def test_compose_renders_from_extracted_download(self):
        archive = build(*self.args)
        with zipfile.ZipFile(archive) as z:
            z.extractall(self.out)
        work = self.out / f"tongqi-compose-{self.args[0]}"
        subprocess.run(["sh", "init-env.sh"], cwd=work, check=True, capture_output=True)

        def render(*args):
            environment = {k: v for k, v in os.environ.items()
                           if not k.startswith(("TONGQI_", "MYSQL_", "COMPOSE_")) and k != "DATABASE_URL"}
            return json.loads(subprocess.check_output(
                ["docker", "compose", *args, "config", "--format", "json"], cwd=work, env=environment
            ))

        config = render()
        meta = json.loads((work / "release.json").read_text())
        self.assertEqual(set(config["services"]), {"db", "server", "web"})
        self.assertEqual(config["name"], "tongqi")
        self.check_setup_secrets(config, work / ".env")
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
        external = render("--env-file", ".env.external", "-f", "compose.external.yaml")
        self.assertEqual(set(external["services"]), {"server", "web"})
        for name, service in external["services"].items():
            self.assertEqual(service["image"], meta["images"][name])
            self.assertNotIn("build", service)
        self.check_setup_secrets(external, env_file)
        self.assertNotIn("volumes", external)
        server = external["services"]["server"]
        self.assertNotIn("depends_on", server)
        self.assertNotIn("MYSQL_SOCKET", server["environment"])
        self.assertNotIn("DATABASE_URL", external["services"]["web"]["environment"])
        self.assertEqual(server["environment"]["MYSQL_CA_FILE"], "/run/secrets/tongqi_mysql_ca")
        self.assertEqual(external["secrets"]["tongqi_mysql_ca"]["file"], str(ca))

        # Existing deployments must still render without either setup secret.
        legacy = work / ".env.legacy"
        with legacy.open("x") as out:
            for name, value in values(work / ".env").items():
                if name not in SETUP_VARS:
                    out.write(f"{name}={value}\n")
            out.write(f"TONGQI_GH_CONFIG_FILE={work / 'fixture.json'}\n")
        (work / "fixture.json").write_text("{}")
        overlay = render("--env-file", str(legacy), "-f", "compose.yaml", "-f", "compose.github.yaml")
        env = overlay["services"]["server"]["environment"]
        self.assertEqual(env["TONGQI_GH_CONFIG"], "/run/secrets/tongqi_github")
        self.assertFalse(any(env.get(key) for key in SETUP_VARS))


if __name__ == "__main__":
    unittest.main()
