"""Read-only, operator-authenticated projection; no arbitrary Tailnet proxying."""
import asyncio
import os
import re
from datetime import datetime, timezone, timedelta
from fastapi import APIRouter, Request, Response
import httpx
from .gateway import require_gateway_token, service_health
from .registry import services
from .native_capacity_observer import EXPECTED

router = APIRouter(prefix="/api/v1/control-plane", tags=["control-plane"])
AGENTS = ("assistx", "sophia", "hermes", "opencode", "fleet-monitor", "lmstudio")
TIMEOUT = httpx.Timeout(6.0, connect=3.0)


def _authorize(request: Request, response: Response) -> None:
    require_gateway_token(request)
    response.headers["Cache-Control"] = "private, no-store"


def _observer_is_fresh(payload, path, now=None):
    """Deny cached/replayed/wrong-origin readings older than 90 seconds."""
    expected = {
        "/v1/nodes": "tailscale",
        "/v1/sessions": "fleet-agent-launcher",
        "/v1/integrations": "x1-370",
        "/v1/traces": "assistx_trace_index",
        "/v1/assistx-fleet": "assistx_local_inventory",
        "/v1/runtime-catalog": "lmstudio_native_catalog",
        "/v1/fleet-runtime": "fleet_runtime_inventory",
        "/v1/native-capacity": "native_slot_observation",
        "/v1/fleet-observations": "fleet_observation_summary",
    }
    if path not in expected or not isinstance(payload, dict) or payload.get("source") != expected[path]:
        return False
    stamp = payload.get("observed_at")
    if not isinstance(stamp, str):
        return False
    try:
        observed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        if observed.tzinfo is None:
            return False
        checked = now or datetime.now(timezone.utc)
        max_age = 660 if path == "/v1/native-capacity" else 90
        return checked - timedelta(seconds=max_age) <= observed.astimezone(timezone.utc) <= checked + timedelta(seconds=10)
    except ValueError:
        return False


async def _tailscale_read(path="/v1/nodes"):
    service = next((s for s in services() if s.id == "fleet-monitor"), None)
    token = os.getenv("FLEET_MONITOR_TOKEN", "")
    if not service or len(token) < 32:
        return None
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT, follow_redirects=False) as client:
            result = await client.get(
                f"{service.base_url}{path}",
                headers={"Authorization": f"Bearer {token}"},
            )
            result.raise_for_status()
            payload = result.json()
            return payload if _observer_is_fresh(payload, path) else None
    except (httpx.HTTPError, ValueError):
        return None


@router.get("/overview")
async def overview(request: Request, response: Response):
    _authorize(request, response)
    configured = {s.id: s for s in services()}
    results = await asyncio.gather(
        *(service_health(s) for s in configured.values()),
        _tailscale_read("/v1/integrations"),
    )
    health_by_id = {h["id"]: h for h in results[:-1]}
    observer = results[-1]
    local_by_id = {}
    if isinstance(observer, dict) and isinstance(observer.get("integrations"), list):
        for item in observer["integrations"][:12]:
            if not isinstance(item, dict) or item.get("id") not in AGENTS:
                continue
            if item.get("status") not in ("healthy", "unavailable", "unverified"):
                continue
            local_by_id[item["id"]] = item
    integrations = []
    for name in AGENTS:
        remote = health_by_id.get(name)
        local = local_by_id.get(name)
        status = remote["status"] if remote else (
            local["status"] if local else "not_configured"
        )
        integrations.append({
            "id": name,
            "status": status,
            "gateway_status": remote["status"] if remote else "not_configured",
            "local_status": local["status"] if local else "unavailable",
            "source": "production_upstream_probe" if remote else
                      ("x1_observer" if local else "unconfigured"),
            "latency_ms": remote["latency_ms"] if remote else
                          (local.get("latency_ms") if local else None),
        })
    return {
        "integrations": integrations,
        "source": "read-only service probes (gateway and local presence reported separately)",
        "observer_status": "reported" if local_by_id else "unavailable",
        "observer_observed_at": observer.get("observed_at") if local_by_id else None,
        "readonly": True,
    }

@router.get("/traces")
async def traces(request: Request, response: Response):
    _authorize(request, response)
    # The browser-facing API never holds AssistX's general-purpose
    # BasicAuth credentials or falls back to querying protected execution APIs.
    payload = await _tailscale_read("/v1/traces")
    if not isinstance(payload, dict) or not isinstance(payload.get("traces"), list):
        return {"status": "unavailable", "traces": []}
    source = "assistx_trace_index"
    allowed_outcomes = {"open", "failed", "completed"}
    rows = []
    for item in payload["traces"][:25]:
        if not isinstance(item, dict):
            continue
        correlation = str(item.get("correlation_id") or "")[:128]
        if not correlation:
            continue
        rows.append({
            "correlation_id": correlation,
            "outcome": item.get("outcome") if item.get("outcome") in allowed_outcomes else "unknown",
            "events": item.get("events") if type(item.get("events")) is int else None,
            "last_ts_ms": item.get("last_ts_ms") if type(item.get("last_ts_ms")) is int else None,
            "duration_ms": item.get("duration_ms") if type(item.get("duration_ms")) is int else None,
        })
    # Freshly read historical indexes are not proof of live execution.
    # Require at least one event <= 5 minutes old for "live" activity.
    newest = max((row["last_ts_ms"] for row in rows
                  if type(row["last_ts_ms"]) is int), default=None)
    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    event_live = newest is not None and 0 <= now_ms - newest <= 300000
    last_event_at = datetime.fromtimestamp(newest / 1000, timezone.utc).isoformat() if (
        newest is not None and 0 < newest <= now_ms + 10000
    ) else None
    return {"status": "live" if event_live else "historical", "source": source,
            "observer_observed_at": payload.get("observed_at") if source == "assistx_trace_index" else None,
            "last_event_at": last_event_at,
            "traces": rows}


@router.get("/nodes")
async def nodes(request: Request, response: Response):
    _authorize(request, response)
    assistx, tailnet = await asyncio.gather(
        _tailscale_read("/v1/assistx-fleet"), _tailscale_read("/v1/nodes")
    )
    raw_assistx = assistx.get("nodes", []) if isinstance(assistx, dict) else []
    tailnet_verified = isinstance(tailnet, dict) and isinstance(tailnet.get("nodes"), list)
    raw_tailnet = tailnet.get("nodes", []) if tailnet_verified else []
    if not isinstance(raw_assistx,list): raw_assistx=[]
    if not isinstance(raw_tailnet,list): raw_tailnet=[]
    by_name = {}
    for node in raw_assistx[:50]:
        if not isinstance(node, dict):
            continue
        name = node.get("name")
        if not isinstance(name,str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}", name):
            continue
        by_name[name.lower()] = {
            "name": name, "source": "assistx_local_inventory",
            "models": node.get("models", [])[:12],
            "last_seen": "",
            "inflight": node.get("inflight") if type(node.get("inflight")) is int else None,
            "tailscale_online": None,
        }
    for node in raw_tailnet[:100]:
        if not isinstance(node, dict):
            continue
        name = str(node.get("name") or "")[:80]
        if not name or name.startswith("100."):
            continue
        key = name.lower()
        row = by_name.setdefault(key, {
            "name": name, "source": "tailscale", "models": [],
            "last_seen": "", "inflight": None, "tailscale_online": None,
        })
        row["tailscale_online"] = node.get("online") if type(node.get("online")) is bool else None
    return {
        "status": "live" if tailnet_verified else
                  ("reported" if isinstance(assistx, dict) else "unavailable"),
        "tailscale_status": "live" if tailnet_verified else "unavailable",
        "assistx_status": ("reported_empty" if not raw_assistx else "reported")
                           if isinstance(assistx, dict) else "unavailable",
        "assistx_observed_at": assistx.get("observed_at") if isinstance(assistx,dict) else None,
        "observer_observed_at": tailnet.get("observed_at") if tailnet_verified else None,
        "nodes": list(by_name.values())[:100],
    }

def _capacity_projection(payload):
    if not _observer_is_fresh(payload, "/v1/native-capacity") or payload.get("admission_applied") is not False:
        return None
    rows = payload.get("runtimes")
    if not isinstance(rows, list) or len(rows) != len(EXPECTED):
        return None
    out = []
    seen = set()
    for row in rows:
        if not isinstance(row, dict):
            return None
        ident = row.get("runtime_id")
        if not isinstance(ident, str) or ident not in EXPECTED or ident in seen or row.get("model_id") != EXPECTED[ident]:
            return None
        seen.add(ident)
        verified = row.get("capacity_verified")
        if type(verified) is not bool:
            return None
        slots, ctx, idle = (row.get(k) for k in ("parallel_slots", "context_per_slot", "idle_slots"))
        if verified:
            if any(type(x) is not int for x in (slots, ctx, idle)) or not (1 <= slots <= 64 and 1 <= ctx <= 2000000 and 0 <= idle <= slots):
                return None
        elif any(x is not None for x in (slots, ctx, idle)):
            return None
        out.append({"runtime_id": ident, "model_id": EXPECTED[ident], "capacity_verified": verified,
                    "parallel_slots": slots, "context_per_slot": ctx, "idle_slots": idle})
    return {"observed_at": payload["observed_at"], "runtimes": out, "admission_applied": False}


@router.get("/models")
async def model_inventory(request: Request, response: Response):
    _authorize(request, response)
    assistx, runtime, offhost, capacity = await asyncio.gather(
        _tailscale_read("/v1/assistx-fleet"),
        _tailscale_read("/v1/runtime-catalog"),
        _tailscale_read("/v1/fleet-runtime"),
        _tailscale_read("/v1/native-capacity"),
    )
    capacity = _capacity_projection(capacity)
    assistx_valid = isinstance(assistx, dict) and isinstance(assistx.get("models"), list)
    runtime_valid = isinstance(runtime, dict) and isinstance(runtime.get("models"), list)
    result = []
    if assistx_valid:
        for row in assistx["models"][:50]:
            if (not isinstance(row, dict) or not isinstance(row.get("id"), str)
                    or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/@+ -]{0,119}", row["id"])
                    or type(row.get("nodes")) is not int or not 0 <= row["nodes"] <= 100):
                continue
            result.append({
                "id": row["id"], "name": row["id"], "nodes": row["nodes"],
                "source": "assistx_local_inventory", "status": "assistx_reported",
                "loaded_instances": None, "independently_verified": False,
            })
    if runtime_valid:
        for row in runtime["models"][:50]:
            if (not isinstance(row, dict)
                    or not isinstance(row.get("id"), str)
                    or not re.fullmatch(r"lmstudio-[a-f0-9]{20}", row["id"])
                    or not isinstance(row.get("name"), str)
                    or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._+():-]{0,89}", row["name"])
                    or ".." in row["name"]
                    or type(row.get("loaded_instances")) is not int
                    or not 0 <= row["loaded_instances"] <= 64):
                continue
            result.append({
                "id": row["id"], "name": row["name"], "nodes": 0,
                "source": "lmstudio_native_catalog",
                "status": "runtime_reported_loaded" if row["loaded_instances"] else "catalog_available",
                "loaded_instances": row["loaded_instances"],
                "independently_verified": False,
            })
    status = ("reported" if result else "reported_empty") if (
        assistx_valid or runtime_valid) else "unavailable"
    return {
        "status": status,
        "source": "multiple_read_only_sources",
        "assistx_status": ("reported" if assistx["models"] else "reported_empty")
            if assistx_valid else "unavailable",
        "runtime_status": ("reported" if runtime["models"] else "reported_empty")
            if runtime_valid else "unavailable",
        "observer_observed_at": {
            "assistx": assistx.get("observed_at") if assistx_valid else None,
            "lmstudio": runtime.get("observed_at") if runtime_valid else None,
        },
        "models": result[:100],
        "fleet_runtime_status": "reported" if isinstance(offhost, dict) and isinstance(offhost.get("nodes"),list) else "unavailable",
        "fleet_runtime_observed_at": offhost.get("observed_at") if isinstance(offhost, dict) else None,
        "fleet_runtime_nodes": offhost["nodes"][:6] if isinstance(offhost,dict) and isinstance(offhost.get("nodes"),list) else [],
        "native_capacity": capacity,
    }


@router.get("/sessions")
async def agent_sessions(request: Request, response: Response):
    _authorize(request, response)
    payload = await _tailscale_read("/v1/sessions")
    if not isinstance(payload, dict) or not isinstance(payload.get("sessions"), list):
        return {"status": "unavailable", "sessions": []}
    allowed_agents = {"hermes", "opencode"}
    allowed_states = {"QUEUED", "RUNNING", "COMPLETED", "COMPLETED_UNVERIFIED", "FAILED",
                      "TIMEOUT", "CANCELED", "START_FAILED"}
    results = []
    for item in payload["sessions"][:50]:
        if not isinstance(item, dict) or item.get("agent") not in allowed_agents:
            continue
        job_id = item.get("id")
        state = item.get("status")
        if not isinstance(job_id, str) or not re.fullmatch(r"job-[a-f0-9]{12}", job_id):
            continue
        if state not in allowed_states:
            continue
        results.append({
            "id": job_id,
            "agent": item["agent"],
            "status": state,
            "model": str(item.get("model") or "")[:120],
            "created_utc": str(item.get("created_utc") or "")[:45],
            "ended_utc": str(item.get("ended_utc") or "")[:45],
            "model_verified": item.get("model_verified") is True,
            "archive_verified": item.get("archive_verified") is True,
            "harvest_hold": item.get("harvest_hold") is True,
        })
    return {"status": "reported", "source": "fleet-agent-launcher",
            "observer_observed_at": payload.get("observed_at"), "sessions": results}


@router.get("/fleet-observations")
async def fleet_observations(request: Request, response: Response):
    _authorize(request, response)
    payload = await _tailscale_read("/v1/fleet-observations")
    if not isinstance(payload, dict):
        return {"status": "unavailable", "readonly": True}
    try:
        return _project_fleet_observations(payload)
    except (ValueError, TypeError, KeyError):
        return {"status": "unavailable", "readonly": True}


def _project_fleet_observations(payload):
    """Validate the observer's transport contract independently at the gateway."""
    from .fleet_observation_observer import validate
    if set(payload) != {"source", "observed_at", "readonly", "streams", "agent_usage", "runtime_timing", "agent_scope", "timing_scope"} or payload["source"] != "fleet_observation_summary" or payload["readonly"] is not True:
        raise ValueError("invalid observation response")
    stamp = datetime.fromisoformat(payload["observed_at"].replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        raise ValueError("naive observation stamp")
    generated = int(stamp.timestamp())
    normalized = {"schema": "fleet-observation-summary.v1", "generated_s": generated,
                  "scope": "observation-only", "streams": payload["streams"],
                  "agent_usage": payload["agent_usage"], "runtime_timing": payload["runtime_timing"],
                  "agent_scope": payload["agent_scope"], "timing_scope": payload["timing_scope"]}
    result = validate(normalized)
    return {"status": "reported", **result}
