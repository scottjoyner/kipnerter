import copy
import importlib.util
import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SOURCE = ROOT / "deploy/lfm3/omni-q8-web-preflight.py"
spec = importlib.util.spec_from_file_location("omni_preflight", SOURCE)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class OmniPreflightTests(unittest.TestCase):
    def test_exact_roster_and_revision(self):
        env = {"KIPNERTER_RELEASE_SHA": "a" * 40,
               "KIPNERTER_LFM3_ENDPOINTS": json.dumps(mod.ROSTER)}
        self.assertEqual(mod.check_config(env), "a" * 40)
        for key, value in [("baseUrl", "http://127.0.0.1:19181"),
                           ("model", "lfm3-1.7b-x1-fast"),
                           ("maxInflight", 2), ("disableThinking", False)]:
            roster = copy.deepcopy(mod.ROSTER)
            roster[0][key] = value
            with self.assertRaises(ValueError):
                mod.check_config({**env, "KIPNERTER_LFM3_ENDPOINTS": json.dumps(roster)})
        with self.assertRaises(ValueError):
            mod.check_config({**env, "KIPNERTER_RELEASE_SHA": "main"})

    def test_catalog_identity(self):
        mod.check_catalog({"data": [{"id": mod.MODEL}]})
        for invalid in ({}, {"data": []}, {"data": [{"id": "wrong"}]},
                        {"data": [{"id": mod.MODEL}, {"id": "wrong"}]}):
            with self.assertRaises(ValueError):
                mod.check_catalog(invalid)

    def test_service_is_web_only_guarded_and_loopback(self):
        service = (ROOT / "deploy/lfm3/kipnerter-omni-q8-web.service").read_text()
        self.assertNotIn("kipnerter-lfm3-fast-model.service", service)
        self.assertIn("fleet-launch-pressure-guard-v1.py", service)
        self.assertIn("MemorySwapMax=0", service)
        self.assertIn("--hostname 127.0.0.1 --port 3357", service)
        self.assertNotIn("0.0.0.0", service)
