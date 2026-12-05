"""Read only the pre-sanitized local AssistX index snapshot. No Docker access."""
import json
import os
import pwd
import re
import stat
from pathlib import Path
from datetime import datetime, timezone, timedelta


def trace_path():
    return Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/kipnerter-observer/traces.json"


def project_agent_rounds(value):
    """Bounded per-round observations, never a total execution cost or hardware proof."""
    if not isinstance(value, list) or len(value) > 6:
        raise ValueError("invalid agent rounds")
    rows, seen = [], set()
    for row in value:
        if (not isinstance(row, dict) or set(row) != {"profile", "round", "usage", "usage_source"}
                or row["profile"] not in ("lfm3", "inkling", "qwen", "ornith", "omni")
                or type(row["round"]) is not int or not 1 <= row["round"] <= 6
                or row["round"] in seen):
            raise ValueError("invalid round identity")
        seen.add(row["round"])
        usage = row["usage"]
        if usage is None:
            if row["usage_source"] is not None:
                raise ValueError("usage provenance without counts")
        elif (not isinstance(usage, dict) or set(usage) != {"prompt_tokens", "completion_tokens", "total_tokens"}
                or row["usage_source"] != "provider_reported"
                or any(type(usage[k]) is not int or not 0 <= usage[k] <= 1000000000
                       for k in ("prompt_tokens", "completion_tokens"))
                or type(usage["total_tokens"]) is not int
                or usage["total_tokens"] != usage["prompt_tokens"] + usage["completion_tokens"]):
            raise ValueError("invalid provider token accounting")
        rows.append({"profile":row["profile"], "round":row["round"], "usage":usage,
                     "usage_source":row["usage_source"]})
    if len({row["profile"] for row in rows}) > 1:
        raise ValueError("conflicting agent profile")
    return sorted(rows, key=lambda row:row["round"])


def recent_traces(path=None, now=None):
    target = path or trace_path()
    if target.parent.is_symlink():
        raise ValueError("symlinked trace directory")
    fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        state = os.fstat(fd)
        if not stat.S_ISREG(state.st_mode) or state.st_size > 65536 or state.st_uid != os.getuid():
            raise ValueError("unsafe trace snapshot")
        if state.st_mode & 0o077:
            raise ValueError("trace snapshot permissions not private")
        with os.fdopen(fd, "r", encoding="utf-8") as stream:
            fd = -1
            body = stream.read(65537)
        if len(body) > 65536:
            raise ValueError("trace snapshot oversized")
    finally:
        if fd != -1:
            os.close(fd)
    record = json.loads(body)
    if not isinstance(record, dict) or record.get("source") != "assistx_trace_index":
        raise ValueError("invalid trace snapshot provenance")
    stamp = record.get("observed_at")
    if not isinstance(stamp,str):
        raise ValueError("missing trace observation time")
    try:
        observed = datetime.fromisoformat(stamp.replace("Z","+00:00"))
    except ValueError as exc:
        raise ValueError("invalid trace observation time") from exc
    if observed.tzinfo is None:
        raise ValueError("naive trace timestamp")
    current = now or datetime.now(timezone.utc)
    if not current - timedelta(seconds=90) <= observed.astimezone(timezone.utc) <= current + timedelta(seconds=10):
        raise ValueError("trace snapshot not fresh")
    raw = record.get("traces")
    if not isinstance(raw, list) or len(raw) > 25:
        raise ValueError("invalid trace rows")
    traces = []
    for row in raw:
        required = {"correlation_id", "outcome", "events", "last_ts_ms", "duration_ms"}
        if not isinstance(row,dict) or set(row) not in (required, required | {"agent_rounds"}):
            raise ValueError("unexpected trace snapshot schema")
        if not isinstance(row["correlation_id"],str) or not re.fullmatch(
                r"[A-Za-z0-9_.:/-]{1,128}",row["correlation_id"]):
            raise ValueError("unsafe trace correlation id")
        if row["outcome"] not in ("open","completed","failed"):
            raise ValueError("invalid trace outcome")
        for key in ("events","last_ts_ms","duration_ms"):
            value = row[key]
            if value is not None and (type(value) is not int or not 0 <= value <= 10000000000000):
                raise ValueError("invalid trace scalar")
        safe = {key:row[key] for key in (
            "correlation_id", "outcome", "events", "last_ts_ms", "duration_ms")}
        if "agent_rounds" in row:
            if not re.fullmatch(r"agentloop:[0-9a-f]{64}", row["correlation_id"]):
                raise ValueError("agent rounds not bound to agent-loop trace")
            safe["agent_rounds"] = project_agent_rounds(row["agent_rounds"])
        traces.append(safe)
    return {"source":"assistx_trace_index", "observed_at":stamp, "traces":traces}
