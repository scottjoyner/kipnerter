#!/usr/bin/env python3
"""Read-only startup check; never starts a model, registers a provider or deploys."""
import json
import os
import re
import subprocess
import urllib.request
from pathlib import Path

MODEL = "deathstar-lfm3-omni-2b-q8-rx480"
ORIGIN = "http://100.78.106.121:1236"
ROSTER = [{
    "name": "deathstar_omni_q8",
    "baseUrl": ORIGIN,
    "model": MODEL,
    "adapter": "openai",
    "role": "interactive",
    "maxInflight": 1,
    "maxOutputTokens": 128,
    "disableThinking": True,
}]
ROOT = Path(__file__).resolve().parents[2]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def check_config(env):
    sha = env.get("KIPNERTER_RELEASE_SHA", "")
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("release must be pinned to an exact commit")
    if json.loads(env.get("KIPNERTER_LFM3_ENDPOINTS", "[]")) != ROSTER:
        raise ValueError("unreviewed endpoint roster")
    return sha


def check_catalog(doc):
    if not isinstance(doc, dict) or not isinstance(doc.get("data"), list):
        raise ValueError("invalid model catalog")
    rows = doc["data"]
    if len(rows) != 1 or not isinstance(rows[0], dict) or rows[0].get("id") != MODEL:
        raise ValueError("model identity mismatch")


def check_release(root, sha):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(root), *args], text=True, timeout=5).strip()
    if git("rev-parse", "HEAD") != sha or git("status", "--porcelain", "--untracked-files=no"):
        raise ValueError("release checkout mismatch")
    build = root / "apps/web/.next/BUILD_ID"
    if not build.is_file() or not build.read_text().strip():
        raise ValueError("missing production build")


def main():
    try:
        sha = check_config(os.environ)
        check_release(ROOT, sha)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        with opener.open(ORIGIN + "/v1/models", timeout=3) as reply:
            if reply.status != 200 or reply.geturl() != ORIGIN + "/v1/models":
                raise ValueError("unexpected catalog response")
            raw = reply.read(65537)
        if len(raw) > 65536:
            raise ValueError("catalog response too large")
        check_catalog(json.loads(raw))
    except (OSError, ValueError, subprocess.SubprocessError, TypeError):
        print("OMNI_Q8_WEB_HOLD: release, roster or model catalog not verified")
        return 3
    print("OMNI_Q8_WEB_PREFLIGHT_PASS: catalog only; generation must be tested after start")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
