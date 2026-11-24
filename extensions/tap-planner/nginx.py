"""Attach the planner to this self-hosted agentes.chat web shell without replacing its app bundle."""

import argparse
import shutil
import subprocess
from pathlib import Path


def attach(content):
    marker = 'src="/tap/agent-tab.js"'
    if marker in content:
        return content
    target = "    location / {\n        proxy_pass http://127.0.0.1:8790;"
    if content.count(target) != 1 or "location ^~ /tap/" not in content:
        raise ValueError(
            "O virtual host esperado e o proxy privado TAP precisam estar configurados."
        )
    mapping = "map $http_accept $tap_shell_encoding {\n    default $http_accept_encoding;\n    ~*text/html '';\n}\n"
    extra = """
        proxy_set_header Accept-Encoding $tap_shell_encoding;
        sub_filter_once on;
        sub_filter '</head>' '<script defer src="/tap/agent-tab.js"></script></head>';"""
    return mapping + content.replace(target, target + extra)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("site", type=Path)
    parser.add_argument("backup", type=Path)
    args = parser.parse_args()
    old = args.site.read_text()
    updated = attach(old)
    if updated != old:
        if not args.backup.exists():
            shutil.copy2(args.site, args.backup)
            args.backup.chmod(0o600)
        args.site.write_text(updated)
        try:
            subprocess.run(["nginx", "-t"], check=True)
            subprocess.run(["systemctl", "reload", "nginx"], check=True)
        except subprocess.CalledProcessError:
            args.site.write_text(old)
            raise
