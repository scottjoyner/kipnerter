#!/usr/bin/env python3
"""Rehearse the two-file observer migration on a disposable package copy.

Requires the pre-migration installed package and a fresh local snapshot.
Never installs files, restarts services, changes routes, or reads real credentials.
Only aggregate counts and source fingerprints are emitted. Retains the rehearsal
directory for inspection; does not delete existing files.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

NAMES = ("tailnet_observer.py", "fleet_observation_observer.py")
ROOT = Path(__file__).resolve().parents[1]
SMOKE = r"""
import json, os, secrets, threading, urllib.error, urllib.request
from app.tailnet_observer import Handler, ThreadingHTTPServer
phase = __import__('sys').argv[1]
token = secrets.token_urlsafe(48)
os.environ['FLEET_MONITOR_TOKEN'] = token
server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
worker = threading.Thread(target=server.serve_forever, daemon=True)
worker.start()
base = 'http://127.0.0.1:' + str(server.server_port)
def read(path, credential=None):
    headers = {} if credential is None else {'Authorization': 'Bearer ' + credential}
    try:
        response = urllib.request.urlopen(urllib.request.Request(base + path, headers=headers), timeout=5)
    except urllib.error.HTTPError as exc:
        response = exc
    with response:
        raw = response.read(65537)
        assert len(raw) <= 65536 and response.headers['Cache-Control'] == 'no-store'
        return response.status, json.loads(raw)
try:
    assert read('/health')[0] == 200
    for path in ('/v1/nodes', '/v1/private-preview', '/v1/native-capacity'):
        assert read(path)[0] == 401, path
    assert read('/v1/unknown', token)[0] == 404
    route = '/v1/fleet-observations'
    if phase == 'candidate':
        assert read(route)[0] == 401
        assert read(route, 'incorrect')[0] == 401
        status, body = read(route, token)
        assert status == 200 and body['readonly'] is True
        print(json.dumps({'phase':phase, 'health':200, 'anonymous':401,
            'wrong_token':401, 'authenticated':status, 'existing_route_guards':3,
            'streams':len(body['streams']), 'usage_groups':len(body['agent_usage']),
            'timing_rows':len(body['runtime_timing'])}, sort_keys=True))
    else:
        assert read(route, token)[0] == 404
        print(json.dumps({'phase':phase, 'health':200, 'new_route':404,
            'existing_route_guards':3}, sort_keys=True))
finally:
    server.shutdown()
    server.server_close()
    worker.join(timeout=3)
"""

def manifest(directory):
    result = {}
    for path in sorted(directory.glob("*.py")):
        if path.is_symlink() or not path.is_file():
            raise ValueError("Unexpected package entry: " + path.name)
        result[path.name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return result

def copy(source, destination):
    if source.is_symlink() or not source.is_file():
        raise ValueError("Invalid source: " + source.name)
    shutil.copyfile(source, destination)
    destination.chmod(0o600)

def smoke(work, phase):
    subprocess.run([sys.executable, "-B", "-c", SMOKE, phase], cwd=work,
                   env={"PATH":"/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE":"1"},
                   check=True, timeout=15)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--installed-package", type=Path, required=True)
    parser.add_argument("--workspace", type=Path, required=True)
    args = parser.parse_args()
    installed = args.installed_package.resolve(strict=True)
    workspace = args.workspace.resolve(strict=True)
    if not workspace.is_dir() or not installed.is_dir():
        raise ValueError("Both paths must be directories")
    if workspace == installed or installed in workspace.parents:
        raise ValueError("Rehearsal workspace must be outside installed package")
    before = manifest(installed)
    if NAMES[0] not in before or NAMES[1] in before:
        raise ValueError("Expected pre-migration package; no changes made")
    work = Path(tempfile.mkdtemp(prefix="observer-rehearsal.", dir=workspace))
    app = work / "app"
    app.mkdir(mode=0o700)
    print("evidence_directory=" + str(work), flush=True)
    for name in before:
        copy(installed / name, app / name)
    assert manifest(app) == before
    smoke(work, "baseline")
    for name in NAMES:
        copy(ROOT / "apps/api/app" / name, app / name)
    candidate = manifest(app)
    assert {name for name in candidate if before.get(name) != candidate[name]} == set(NAMES)
    smoke(work, "candidate")
    preserved = work / "candidate-files"
    preserved.mkdir(mode=0o700)
    for name in NAMES:
        copy(app / name, preserved / name)
    # Roll back only the disposable package; retain the introduced module.
    (app / NAMES[1]).rename(work / "introduced-module.retained.py")
    copy(installed / NAMES[0], app / NAMES[0])
    assert manifest(app) == before
    smoke(work, "rollback")
    assert manifest(installed) == before
    print(json.dumps({"baseline_manifest":before, "candidate_manifest":candidate,
        "rollback_exact":True, "installed_unchanged":True}, sort_keys=True))
    print("PASS isolated upgrade and rollback")

if __name__ == "__main__":
    main()
