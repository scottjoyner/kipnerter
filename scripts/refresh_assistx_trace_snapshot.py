#!/usr/bin/env python3
"""Local-only scheduled AssistX trace-metadata snapshot.

The privileged Docker command runs only in the scheduled one-shot publisher,
never from the HTTP observer. No credentials, transcripts or event payloads
cross the container boundary. Snapshot is replace-only, never a raw archive.
"""
import json
import os
import pwd
import re
from datetime import datetime, timezone, timedelta
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

MAX_BYTES = 65536
CONTAINER = "assistx-api"
SOURCE = r'''
import base64, datetime, json, os, re, sys, urllib.request
u = os.environ.get("BASIC_AUTH_USER")
p = os.environ.get("BASIC_AUTH_PASS")
if not u or not p: raise SystemExit(3)
basic = base64.b64encode((u + ":" + p).encode()).decode("ascii")
request = urllib.request.Request(
  "http://127.0.0.1:8000/api/traces?limit=25&offset=0",
  headers={"Authorization": "Basic " + basic, "Accept": "application/json"},
  method="GET",
)
with urllib.request.urlopen(request, timeout=10) as r:
  if r.status != 200: raise SystemExit(4)
  body = r.read(500001)
if len(body) > 500000: raise SystemExit(5)
obj = json.loads(body)
if not isinstance(obj, dict) or not isinstance(obj.get("traces"), list):
  raise SystemExit(6)
rows = []
for t in obj["traces"][:25]:
  if not isinstance(t,dict): continue
  cid = t.get("correlation_id")
  outcome = t.get("outcome")
  if not isinstance(cid,str) or not re.fullmatch(r"[A-Za-z0-9_.:/-]{1,128}",cid):
    continue
  if outcome not in ("open","completed","failed"): continue
  row = {"correlation_id":cid, "outcome":outcome}
  for field in ("events","last_ts_ms","duration_ms"):
    value = t.get(field)
    row[field] = value if type(value) is int and 0 <= value <= 10000000000000 else None
  # Prefer the single index observation, avoiding independent graph reads for
  # every trace. Older producers may still use the bounded timeline fallback.
  if ("--agent-rounds" in sys.argv and os.getenv("KIPNERTER_GATEWAY_TRACE_SURFACE") == "1"
      and re.fullmatch(r"agentloop:[0-9a-f]{64}",cid) and "agent_rounds" in t and "agent_loop" in t):
    row["agent_rounds"]=t["agent_rounds"]
    row["agent_loop"]=t["agent_loop"]
  rows.append(row)
# Optional local publisher capability: only the already returned index IDs,
# at most five agent-loop traces, with no raw payload or model handle export.
# Requires both the publisher opt-in and the backend's qualified trace switch.
if "--agent-rounds" in sys.argv and os.getenv("KIPNERTER_GATEWAY_TRACE_SURFACE") == "1":
  try:
    from assistx.mobile_trace_projection import read_timeline
  except ImportError:
    read_timeline = None
  if read_timeline is not None:
    for row in [x for x in rows if re.fullmatch(r"agentloop:[0-9a-f]{64}",x["correlation_id"]) and "agent_rounds" not in x][:5]:
      try:
        cid = row["correlation_id"]
        timeline = read_timeline(cid, "local_monitor")
        if (not isinstance(timeline,dict) or timeline.get("correlation_id") != cid
            or timeline.get("source") != "assistx_trace_index" or timeline.get("truncated") is not False):
          continue
        observed = []
        for event in timeline.get("events",[]):
          if event.get("event_type") != "agentloop.inference.received": continue
          item = event.get("agent_loop")
          if not isinstance(item,dict): continue
          observed.append({"profile":item["profile"],"round":item["round"],
            "usage":item.get("usage"),"usage_source":item.get("usage_source")})
        if observed and len(observed) <= 6:
          row["agent_rounds"] = observed
      except Exception:
        # Unavailable round evidence does not erase the existing index.
        continue
result = {"source":"assistx_trace_index",
 "observed_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
 "traces": rows}
print(json.dumps(result,separators=(",",":"),allow_nan=False))
'''

def snapshot_path():
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    return home / ".local/state/kipnerter-observer/traces.json"

def refresh(run=None, destination=None):
    run = run or subprocess.run
    include_rounds = os.getenv("KIPNERTER_WEB_AGENT_ROUNDS", "0") == "1"
    argv = ["docker", "exec", "-i", CONTAINER, "python", "-c", SOURCE]
    if include_rounds:
        argv.append("--agent-rounds")
    result = run(
        argv,
        input="", text=True, capture_output=True, timeout=20, check=False,
    )
    if result.returncode != 0 or len(result.stdout) > MAX_BYTES:
        raise RuntimeError("trace index source unavailable")
    data = json.loads(result.stdout)
    if not isinstance(data,dict) or data.get("source") != "assistx_trace_index":
        raise ValueError("unexpected trace index projection")
    stamp = data.get("observed_at")
    try:
        ts = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        now = datetime.now(timezone.utc)
        if ts.tzinfo is None or not now - timedelta(seconds=90) <= ts <= now + timedelta(seconds=10):
            raise ValueError("trace index source timestamp invalid")
    except (AttributeError, TypeError) as exc:
        raise ValueError("trace index source timestamp invalid") from exc
    rows = data.get("traces")
    if not isinstance(rows,list) or len(rows) > 25:
        raise ValueError("unexpected trace index rows")
    sanitized = []
    for row in rows:
        if not isinstance(row,dict) or not isinstance(row.get("correlation_id"),str) or not re.fullmatch(
                r"[A-Za-z0-9_.:/-]{1,128}",row["correlation_id"]):
            raise ValueError("invalid trace metadata")
        if row.get("outcome") not in ("open","completed","failed"):
            raise ValueError("invalid trace outcome")
        safe = {"correlation_id":row["correlation_id"], "outcome":row["outcome"]}
        for key in ("events","last_ts_ms","duration_ms"):
            value = row.get(key)
            if value is not None and (type(value) is not int or not 0 <= value <= 10000000000000):
                raise ValueError("invalid trace count")
            safe[key] = value
        if include_rounds and "agent_rounds" in row and re.fullmatch(r"agentloop:[0-9a-f]{64}", row["correlation_id"]):
            # In the installed publisher, app is next to this script. In a
            # source checkout the reviewed validator is under apps/api.
            repo_api = Path(__file__).resolve().parents[1] / "apps/api"
            if repo_api.is_dir() and str(repo_api) not in sys.path:
                sys.path.insert(0, str(repo_api))
            from app.trace_snapshot_observer import project_agent_rounds, project_agent_loop
            try:
                safe["agent_rounds"] = project_agent_rounds(row["agent_rounds"])
                if "agent_loop" in row:
                    safe["agent_loop"] = project_agent_loop(row["agent_loop"],safe["agent_rounds"])
            except ValueError:
                safe.pop("agent_rounds",None)
                safe.pop("agent_loop",None)
        sanitized.append(safe)
    # Defense in depth: discard every other producer key before disk write.
    data = {"source":"assistx_trace_index", "observed_at":ts.isoformat(),
            "traces":sanitized}
    target = destination or snapshot_path()
    directory = target.parent
    if directory.is_symlink():
        raise ValueError("trace directory is a symlink")
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    directory.chmod(0o700)
    if target.is_symlink() or (target.exists() and not stat.S_ISREG(target.stat().st_mode)):
        raise ValueError("unsafe snapshot target")
    fd, temp = tempfile.mkstemp(prefix=".traces-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            os.fchmod(stream.fileno(),0o600)
            json.dump(data,stream,separators=(",",":"))
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp,target)
    finally:
        if os.path.exists(temp): os.unlink(temp)
    return len(data["traces"])

if __name__ == "__main__":
    try:
        count = refresh()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        raise SystemExit("Trace metadata snapshot failed; previous data remains stale")
    print(f"Published {count} sanitized trace-index receipts")
