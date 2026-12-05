import copy
import time
import unittest
from unittest.mock import AsyncMock, patch
from fastapi import FastAPI
from fastapi.testclient import TestClient
from app import control_plane as cp
from app import fleet_observation_observer as obs

TOKEN = "test-fixture-gateway-token-not-production"

def fixture():
    now = int(time.time())
    return {"schema":"fleet-observation-summary.v1","generated_s":now,
        "scope":"observation-only","agent_scope":"fixture","timing_scope":"fixture",
        "streams":[{"stream":"x1-370:hermes","initial_coverage_s":now-60,
            "observed_through_s":now,"age_s":0,"records_retained":1}],
        "agent_usage":[{"stream":"x1-370:hermes","kind":"session_cumulative",
            "provider":"lmstudio","model":"fixture","records":1,"input_tokens":123,
            "output_tokens":45,"api_calls":1,"unknown_input":0,"unknown_output":0}],
        "runtime_timing":[{"host":"x1-370","phase":"generation","samples":1,
            "reported_tokens":45,"median_tokens_per_second":22.97,
            "observed_s":now,"model_attribution":None}]}

class TestFleetObservations(unittest.TestCase):
    def setUp(self):
        self.payload=obs.validate(fixture())
        app=FastAPI()
        app.include_router(cp.router)
        self.client=TestClient(app)
    def call(self,payload,token=TOKEN):
        with patch("app.gateway._configured_token",return_value=TOKEN), patch.object(cp,"_tailscale_read",new=AsyncMock(return_value=payload)) as read:
            result=self.client.get("/api/v1/control-plane/fleet-observations",headers={"Authorization":"Bearer "+token} if token else {})
            return result,read
    def test_reported_partial(self):
        r,read=self.call(self.payload)
        self.assertEqual(r.status_code,200)
        self.assertEqual(r.json(),{"status":"reported",**self.payload})
        self.assertEqual(r.headers["cache-control"],"private, no-store")
        read.assert_awaited_once_with("/v1/fleet-observations")
    def test_auth(self):
        for token in ("","wrong"):
            r,read=self.call(self.payload,token)
            self.assertEqual(r.status_code,401)
            read.assert_not_called()
    def test_unavailable(self):
        r,_=self.call(None)
        self.assertEqual(r.json(),{"status":"unavailable","readonly":True})
    def test_no_secret_or_wrong_provenance(self):
        for bad in ({**self.payload,"source":"untrusted"},
                    {**self.payload,"observed_at":"2000-01-01T00:00:00Z"},
                    {**self.payload,"observed_at":None}):
            r,_=self.call(bad)
            self.assertEqual(r.json()["status"],"unavailable")
        bad=copy.deepcopy(self.payload)
        bad["agent_usage"][0]["raw_prompt"]="PRIVATE_CANARY"
        r,_=self.call(bad)
        self.assertEqual(r.json()["status"],"unavailable")
        self.assertNotIn("PRIVATE_CANARY",r.text)
    def test_attribution_and_counter_rejection(self):
        for key,value in (("input_tokens",-1),("unknown_input",2)):
            bad=fixture()
            bad["agent_usage"][0][key]=value
            with self.assertRaises(ValueError):obs.validate(bad)
        bad=fixture()
        bad["runtime_timing"][0]["model_attribution"]="invented"
        with self.assertRaises(ValueError):obs.validate(bad)
