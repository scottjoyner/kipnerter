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
        self.assertIn("omni-q8-web-admission.py", service)
        self.assertNotIn("fleet-launch-pressure-guard-v1.py", service)
        self.assertIn("MemorySwapMax=0", service)
        self.assertIn("--hostname 127.0.0.1 --port 3357", service)
        self.assertNotIn("0.0.0.0", service)


class WebAdmissionTests(unittest.TestCase):
    def test_secondary_reserve_does_not_block_root_only_web_service(self):
        import importlib.util
        path = ROOT / "deploy/lfm3/omni-q8-web-admission.py"
        spec = importlib.util.spec_from_file_location("web_admission", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mem = "MemAvailable: 32768000 kB\\nSwapTotal: 8388608 kB\\nSwapFree: 4194304 kB\\n"
        io = "some avg10=0.1 avg60=0.1 avg300=0.1 total=1\\nfull avg10=0.1 avg60=0.2 avg300=0.1 total=1\\n"
        memory = "some avg10=0.0 avg60=0.0 avg300=0.0 total=1\\nfull avg10=0.0 avg60=0.0 avg300=0.0 total=1\\n"
        reasons = mod.evaluate(100 * 1024**3, mem, io, memory, "3600 0")
        self.assertEqual(reasons, [])

    def test_root_reserve_and_pressure_gates_still_hold(self):
        import importlib.util
        path = ROOT / "deploy/lfm3/omni-q8-web-admission.py"
        spec = importlib.util.spec_from_file_location("web_admission", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        mem = "MemAvailable: 32768000 kB\\nSwapTotal: 8388608 kB\\nSwapFree: 4194304 kB\\n"
        io = "some avg10=0 avg60=0 avg300=0 total=1\\nfull avg10=6 avg60=1 avg300=0 total=1\\n"
        memory = "some avg10=0 avg60=0 avg300=0 total=1\\nfull avg10=0 avg60=0 avg300=0 total=1\\n"
        self.assertIn("ROOT_DISK_RESERVE_LOW", mod.evaluate(63 * 1024**3, mem, io.replace("avg10=6", "avg10=0"), memory, "3600 0"))
        self.assertIn("IO_PRESSURE", mod.evaluate(100 * 1024**3, mem, io, memory, "3600 0"))
        self.assertIn("RAM_LOW", mod.evaluate(100 * 1024**3, mem.replace("32768000", "1000000"), io.replace("avg10=6", "avg10=0"), memory, "3600 0"))
