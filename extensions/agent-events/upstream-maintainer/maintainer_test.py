import copy
import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from unittest.mock import MagicMock


spec = importlib.util.spec_from_file_location("maintainer", Path(__file__).with_name("maintainer.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

SHA = "a" * 40
BASE = "b" * 40
IMAGE = "ghcr.io/agentes-chat/agentes@sha256:" + "c" * 64
SOURCE = "https://gitlab.com/NotTrap/synara/-/tree/" + "e" * 40 + "/extensions/agent-events"


class MaintainerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.source = self.root / "source"
        self.destination = self.root / "copy"
        self.source.mkdir()
        self.destination.mkdir()

    def payload(self):
        for relative in m.PATHS:
            target = self.source / relative
            if target.suffix in (".ts", ".json"):
                target.parent.mkdir(parents=True, exist_ok=True)
            else:
                target.mkdir(parents=True)
                target /= "example.ts"
            target.write_text("preserved fork content\n")
        return m.copy_payload(self.source, self.destination, m.PATHS)

    def manifest(self, files):
        return {"version": 1, "upstream_sha": SHA, "base_sha": BASE, "image": IMAGE,
                "patch_sha256": "d" * 64, "source_url": SOURCE, "files": files}

    def test_copy_and_manifest_bind_every_byte_and_metadata(self):
        files = self.payload()
        manifest = self.manifest(files)
        m.validate_manifest(manifest, SHA)
        for name, checksum in files.items():
            self.assertEqual(hashlib.sha256((self.destination / name).read_bytes()).hexdigest(), checksum)
        altered = copy.deepcopy(manifest)
        altered["image"] = IMAGE[:-1] + "d"
        self.assertNotEqual(m.digest(manifest), m.digest(altered))
        altered = copy.deepcopy(manifest)
        altered["patch_sha256"] = "e" * 64
        self.assertNotEqual(m.digest(manifest), m.digest(altered))

    def test_rejects_symlinks_in_payload_and_ancestors(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "secret").write_text("secret")
        (self.source / "linked").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(OSError):
            m.copy_payload(self.source, self.destination, ("linked",))
        (self.source / "nested").mkdir()
        (self.source / "nested" / "secret").symlink_to(outside / "secret")
        with self.assertRaises(OSError):
            m.copy_payload(self.source, self.destination, ("nested",))
        with self.assertRaises(OSError):
            m.open_directory(self.source / "linked")

    def test_rejects_hardlinks_and_fifos_without_blocking(self):
        regular = self.source / "regular"
        regular.write_text("data")
        os.link(regular, self.source / "hardlink")
        with self.assertRaisesRegex(ValueError, "ordinary"):
            m.copy_payload(self.source, self.destination, ("hardlink",))
        os.mkfifo(self.source / "fifo")
        with self.assertRaisesRegex(ValueError, "ordinary"):
            m.copy_payload(self.source, self.destination, ("fifo",))

    def test_limits_payload_size(self):
        (self.source / "large").write_text("too large")
        with patch.object(m, "MAX_BYTES", 2):
            with self.assertRaisesRegex(ValueError, "too large"):
                m.copy_payload(self.source, self.destination, ("large",))

    def test_manifest_rejects_paths_and_mutable_images(self):
        manifest = self.manifest(self.payload())
        for name in ("../../etc/passwd", "/etc/passwd", "apps/server/src/../../secret", "packages/unexpected/file"):
            with self.subTest(name=name):
                bad = copy.deepcopy(manifest)
                bad["files"][name] = "a" * 64
                with self.assertRaises(ValueError):
                    m.validate_manifest(bad, SHA)
        manifest["image"] = "ghcr.io/agentes-chat/agentes:latest"
        with self.assertRaisesRegex(ValueError, "image"):
            m.validate_manifest(manifest, SHA)

    def test_only_fixed_read_only_mounts_are_changed(self):
        self.payload()
        config = {"name": "synara-agentes", "services": {"agentes": {
            "image": "old", "environment": {"KEEP": "private"}, "volumes": [
                {"type": "volume", "source": "files", "target": "/data/files"},
                *[{"type": "bind", "source": str(m.HOME / "build-shared-login" / p),
                   "target": "/app/" + p, "read_only": True} for p in m.PATHS],
            ]}, "postgres": {"image": "db-image"}}}
        result = m.rendered_config(copy.deepcopy(config), self.destination, IMAGE)
        self.assertEqual(result["services"]["agentes"]["image"], IMAGE)
        self.assertEqual(result["services"]["postgres"], config["services"]["postgres"])
        self.assertEqual(result["services"]["agentes"]["environment"], {"KEEP": "private"})
        self.assertEqual(result["services"]["agentes"]["volumes"][0], config["services"]["agentes"]["volumes"][0])
        config["services"]["agentes"]["volumes"][1]["source"] = "/tmp/untrusted"
        with self.assertRaisesRegex(ValueError, "source"):
            m.rendered_config(config, self.destination, IMAGE)

    def test_optional_policy_trees_get_fixed_read_only_mounts(self):
        self.payload()
        config = {"name": "synara-agentes", "services": {"agentes": {"volumes": [
            {"type": "bind", "source": str(m.HOME / "build-shared-login" / p),
             "target": "/app/" + p, "read_only": True} for p in m.PATHS]}}}
        for relative in m.OPTIONAL_PATHS:
            (self.destination / relative).mkdir(parents=True)
        result = m.rendered_config(config, self.destination, IMAGE)
        for relative in m.OPTIONAL_PATHS:
            self.assertIn({"type": "bind", "source": str(self.destination / relative),
                           "target": "/app/" + relative, "read_only": True}, result["services"]["agentes"]["volumes"])

    def test_current_policy_root_is_supported_and_provider_package_is_required(self):
        self.payload()
        config = {"name": "synara-agentes", "services": {"agentes": {"volumes": [
            {"type": "bind", "source": str(m.HOME / "build-model-policy" / p),
             "target": "/app/" + p, "read_only": True} for p in m.PATHS]}}}
        result = m.rendered_config(config, self.destination, IMAGE)
        self.assertTrue(any(v["target"] == "/app/packages/providers/package.json" for v in result["services"]["agentes"]["volumes"]))
        for volume in result["services"]["agentes"]["volumes"]:
            volume["source"] = str(m.HOME / "build-model-policy" / volume["target"][len("/app/"):])
        result["services"]["agentes"]["volumes"] = [v for v in result["services"]["agentes"]["volumes"]
                                                        if v["target"] != "/app/packages/providers/package.json"]
        with self.assertRaisesRegex(ValueError, "required production mounts"):
            m.rendered_config(result, self.destination, IMAGE)

    def test_cross_device_accounts_root_is_supported(self):
        self.payload()
        config = {"name": "synara-agentes", "services": {"agentes": {"volumes": [
            {"type": "bind", "source": str(m.HOME / "build-cross-device-accounts" / p),
             "target": "/app/" + p, "read_only": True} for p in m.PATHS]}}}
        result = m.rendered_config(config, self.destination, IMAGE)
        self.assertTrue(all(v["source"].startswith(str(self.destination))
                            for v in result["services"]["agentes"]["volumes"]))

    def test_existing_private_release_directory_becomes_traversable(self):
        home = self.root / "home"
        home.mkdir()
        releases = home / "upstream-releases"
        releases.mkdir(mode=0o700)
        approvals = home / "upstream-approvals"
        for name in (".env", "compose.yml"):
            (home / name).write_text("private")
            (home / name).chmod(0o600)
        with patch.object(m.os, "geteuid", return_value=0), patch.object(m, "root_owned"), \
                patch.object(m, "HOME", home), patch.object(m, "RELEASES", releases), patch.object(m, "APPROVALS", approvals):
            previous = os.umask(0o077)
            try:
                with m.root_lock():
                    self.assertEqual(releases.stat().st_mode & 0o777, 0o755)
            finally:
                os.umask(previous)

    def test_stage_does_not_run_as_root(self):
        with patch.object(m.os, "geteuid", return_value=0):
            with self.assertRaisesRegex(ValueError, "unprivileged"):
                m.stage(SHA, IMAGE, BASE, "anything.patch", SOURCE)

    def test_deploy_consumes_approval_before_backup_and_keeps_config_on_failure(self):
        staging = self.root / "staging"
        releases = self.root / "releases"
        approvals = self.root / "approvals"
        home = self.root / "home"
        for directory in (staging, releases, approvals, home):
            directory.mkdir()
        files = self.payload()
        manifest = self.manifest(files)
        checksum = m.digest(manifest)
        release = releases / f"{SHA}-{checksum}"
        self.destination.rename(release)
        m.write_private(release / "manifest.json", manifest)
        m.write_private(approvals / f"{SHA}.json", {"sha": SHA, "manifest": checksum, "expires": int(m.time.time()) + 100, "issued_ns": 123})
        (home / "compose.yml").write_text("original compose")
        (home / "backup.sh").write_text("backup")
        config = {"name": "synara-agentes", "services": {"agentes": {"volumes": [
            {"type": "bind", "source": str(home / "build-shared-login" / p), "target": "/app/" + p, "read_only": True}
            for p in m.PATHS]}}}
        def failed_backup(*args, **kwargs):
            self.assertFalse((approvals / f"{SHA}.json").exists())
            self.assertTrue((approvals / f"{SHA}.123.used.json").exists())
            raise m.subprocess.CalledProcessError(1, "backup")
        with patch.object(m, "HOME", home), patch.object(m, "RELEASES", releases), patch.object(m, "APPROVALS", approvals), \
                patch.object(m, "root_owned"), patch.object(m, "docker", return_value=m.encoded(config)), \
                patch.object(m, "verify_public_source"), patch.object(m.subprocess, "run", side_effect=failed_backup):
            with self.assertRaises(m.subprocess.CalledProcessError):
                m.deploy(SHA)
            self.assertEqual((home / "compose.yml").read_text(), "original compose")
            with self.assertRaises(FileNotFoundError):
                m.deploy(SHA)

    def test_source_url_is_immutable_and_env_change_preserves_other_values(self):
        manifest = self.manifest(self.payload())
        for url in ("https://example.com/patch", SOURCE.replace("e" * 40, "main"), SOURCE + "?other=1"):
            manifest["source_url"] = url
            with self.assertRaisesRegex(ValueError, "source URL"):
                m.validate_manifest(manifest, SHA)
        previous = b"PASSWORD=private\nSOURCE_URL=old\nexport SOURCE_URL=other\nKEEP=value\n"
        result = m.source_environment(previous, SOURCE)
        self.assertIn(b"PASSWORD=private\n", result)
        self.assertIn(b"KEEP=value\n", result)
        self.assertEqual(result.count(b"SOURCE_URL="), 1)
        self.assertIn(SOURCE.encode(), result)

    def test_public_patch_must_match_approved_hash(self):
        manifest = self.manifest(self.payload())
        body = b"reviewed fork patch"
        manifest["patch_sha256"] = hashlib.sha256(body).hexdigest()
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 200
        response.read.return_value = body
        opener = MagicMock()
        opener.open.return_value = response
        with patch.object(m.urllib.request, "build_opener", return_value=opener):
            m.verify_public_source(manifest)
            self.assertEqual(opener.open.call_args.args[0], SOURCE.replace("/-/tree/", "/-/raw/") + "/agentes-chat.patch")
            response.read.return_value = b"different patch"
            with self.assertRaisesRegex(ValueError, "published patch"):
                m.verify_public_source(manifest)

    def test_staged_sources_must_equal_upstream_plus_patch(self):
        repo = self.root / "repo"
        repo.mkdir()
        def git(*args):
            return m.subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", str(repo), *args],
                                             env=m.isolated_git_environment())
        git("init", "-q")
        file = repo / "apps/server/src/main.ts"
        file.parent.mkdir(parents=True)
        file.write_text("upstream\n")
        (repo / ".gitattributes").write_text("apps/server/src/main.ts export-ignore\nkept.txt export-subst\n")
        (repo / "kept.txt").write_text("$Format:%H$\n")
        git("add", ".")
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base")
        sha = git("rev-parse", "HEAD").decode().strip()
        file.write_text("fork\n")
        patch_file = self.root / "candidate.patch"
        patch_file.write_bytes(git("diff", "--binary"))
        files = m.copy_payload(repo, self.destination, ("apps/server/src",))
        previous = Path.cwd()
        try:
            os.chdir(repo)
            archive = self.root / "source.tar"
            m.verify_source_payload(sha, patch_file, self.destination, files, archive=archive)
            with m.tarfile.open(archive) as source:
                self.assertEqual(source.extractfile("apps/server/src/main.ts").read(), b"fork\n")
                self.assertEqual(source.extractfile("kept.txt").read(), b"$Format:%H$\n")
            (self.destination / "apps/server/src/main.ts").write_text("unpublished modification\n")
            with self.assertRaisesRegex(ValueError, "source bytes"):
                m.verify_source_payload(sha, patch_file, self.destination, files)
        finally:
            os.chdir(previous)

    def test_root_source_proof_uses_fixed_remote_without_operator_git_configuration(self):
        manifest = self.manifest({})
        manifest["patch_sha256"] = hashlib.sha256(b"patch").hexdigest()
        with patch.object(m, "RELEASES", self.root), patch.object(m, "verify_public_source", return_value=b"patch"), \
                patch.object(m.subprocess, "run") as run, patch.object(m, "verify_source_payload") as proof:
            m.verify_frozen_source(manifest, self.destination)
        fetch = run.call_args_list[1]
        self.assertIn("https://github.com/agentes-chat/agentes-chat.git", fetch.args[0])
        self.assertEqual(fetch.args[0][-1], SHA)
        self.assertIn("core.hooksPath=/dev/null", fetch.args[0])
        self.assertEqual(fetch.kwargs["env"]["GIT_CONFIG_NOSYSTEM"], "1")
        self.assertEqual(fetch.kwargs["env"]["GIT_CONFIG_GLOBAL"], "/dev/null")
        self.assertEqual(fetch.kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")
        self.assertNotIn("PYTHONPATH", fetch.kwargs["env"])
        proof.assert_called_once()

    def test_self_source_archive_is_root_generated_and_url_uses_trusted_origin(self):
        import tarfile
        manifest = self.manifest({})
        manifest["source_url"] = "self"
        content = b"reviewed patch"
        manifest["patch_sha256"] = hashlib.sha256(content).hexdigest()
        (self.destination / "source.patch").write_bytes(content)
        (self.destination / "apps/web/dist").mkdir(parents=True)
        def proof(sha, patch_file, candidate, files, repo, environment, archive):
            with tarfile.open(archive, "w"):
                pass
        with patch.object(m, "RELEASES", self.root), patch.object(m.subprocess, "run"), \
                patch.object(m, "verify_source_payload", side_effect=proof):
            m.verify_frozen_source(manifest, self.destination)
        archive = self.destination / "apps/web/dist/upstream-source" / f"{SHA}-{manifest['patch_sha256']}.tar.gz"
        with tarfile.open(archive) as source:
            self.assertEqual(source.extractfile("synara-source.patch").read(), content)
        config = {"services": {"agentes": {"environment": {"PUBLIC_URL": "https://bots.example.com"}}}}
        self.assertEqual(m.self_source_url(manifest, config), f"https://bots.example.com/upstream-source/{archive.name}")
        config["services"]["agentes"]["environment"]["PUBLIC_URL"] = "http://unsafe.example.com"
        with self.assertRaises(ValueError):
            m.self_source_url(manifest, config)


if __name__ == "__main__":
    unittest.main()
