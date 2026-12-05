import copy
import json
import time
from unittest.mock import AsyncMock, patch
from fastapi import FastAPI
from fastapi.testclient import TestClient
from app import fleet_observation_observer as obs
from app import control_plane as cp
import pytest

def fixture():
    ts=int(time.time())
    return {"schema":"fleet-observation-summary.v1","generated_s":ts,"scope":"fixture","agent_scope":"fixture","timing_scope":"fixture",
            "streams":[{"stream":"xwing:hermes","initial_coverage_s":ts-86400,"observed_through_s":ts,"age_s":0,"records_retained":1}],
            "agent_usage":[{"stream":"xwing:hermes","kind":"session_cumulative","provider":"lmstudio","model":"fixture-model","records":1,"input_tokens":100,"output_tokens":20,"api_calls":2,"unknown_input":0,"unknown_output":0}],
            "runtime_timing":[{"host":"xwing","phase":"generation","samples":1,"reported_tokens":20,"median_tokens_per_second":7.5,"observed_s":ts,"model_attribution":None}]}

def test_valid():
    assert obs.validate(fixture())["readonly"] is True

def test_stale():
    d=fixture()
    with pytest.raises(ValueError):obs.validate(d,d["generated_s"]+91)

def test_extra_field():
    d=fixture();d["agent_usage"][0]["raw_prompt"]="private"
    with pytest.raises(ValueError):obs.validate(d)

def test_unknown_attribution():
    d=fixture();d["runtime_timing"][0]["model_attribution"]="guessed"
    with pytest.raises(ValueError):obs.validate(d)

def test_gateway_auth_and_projection():
    app=FastAPI();app.include_router(cp.router);client=TestClient(app)
    token="test-only-token";path="/api/v1/control-plane/fleet-observations"
    with patch("app.gateway._configured_token",return_value=token),patch.object(cp,"_tailscale_read",new=AsyncMock(return_value=obs.validate(fixture()))) as read:
        assert client.get(path).status_code==401
        read.assert_not_called()
        r=client.get(path,headers={"Authorization":"Bearer "+token})
        assert r.status_code==200 and r.json()["status"]=="reported"
        assert r.headers["cache-control"]=="private, no-store"
        read.assert_awaited_once_with("/v1/fleet-observations")

def test_gateway_rejects_untrusted_origin():
    payload=obs.validate(fixture());payload["source"]="wrong"
    assert cp._observer_is_fresh(payload,"/v1/fleet-observations") is False
    with pytest.raises(ValueError):cp._project_fleet_observations(payload)
