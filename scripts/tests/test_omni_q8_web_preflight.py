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
        self.assertIn("MemoryMax=384M", service)
        self.assertIn("MemorySwapMax=0", service)
        self.assertIn("--hostname 127.0.0.1 --port 3357", service)
        self.assertNotIn("0.0.0.0", service)


class WebAdmissionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        path = ROOT / "deploy/lfm3/omni-q8-web-admission.py"
        spec = importlib.util.spec_from_file_location("web_admission", path)
        cls.mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.mod)

    def fixtures(self, io_avg10="0.1", memory_avg10="0.0",
                 mem_available="32768000", swap_free="4194304"):
        mem = (f"MemAvailable: {mem_available} kB\n"
               "SwapTotal: 8388608 kB\n"
               f"SwapFree: {swap_free} kB\n")
        io = f"some avg10=0.1 avg60=0.1 avg300=0.1 total=1\nfull avg10={io_avg10} avg60=0.2 avg300=0.1 total=1\n"
        memory = f"some avg10=0.0 avg60=0.0 avg300=0.0 total=1\nfull avg10={memory_avg10} avg60=0.0 avg300=0.0 total=1\n"
        return mem, io, memory, "3600 0"

    def test_secondary_reserve_is_not_a_dependency_of_root_only_service(self):
        mem, io, memory, uptime = self.fixtures()
        self.assertEqual(self.mod.evaluate(100 * 1024**3, mem, io, memory, uptime), [])

    def test_root_reserve_and_io_memory_pressure_still_hold(self):
        mem, io, memory, uptime = self.fixtures(io_avg10="6")
        self.assertIn("ROOT_DISK_RESERVE_LOW",
                      self.mod.evaluate(63 * 1024**3, mem, io.replace("avg10=6", "avg10=0"), memory, uptime))
        self.assertIn("IO_PRESSURE",
                      self.mod.evaluate(100 * 1024**3, mem, io, memory, uptime))
        mem, io, memory, uptime = self.fixtures(mem_available="1000000")
        self.assertIn("RAM_LOW", self.mod.evaluate(100 * 1024**3, mem, io, memory, uptime))

    def test_swap_pressure_and_boot_settling_fail_closed(self):
        mem, io, memory, uptime = self.fixtures(swap_free="1000000")
        reasons = self.mod.evaluate(100 * 1024**3, mem, io, memory, "300 0")
        self.assertIn("SWAP_RESERVE_LOW", reasons)
        self.assertIn("BOOT_SETTLING", reasons)

    def test_invalid_psi_fails_closed(self):
        mem, _, memory, uptime = self.fixtures()
        with self.assertRaises(ValueError):
            self.mod.evaluate(100 * 1024**3, mem, "some avg10=0 avg60=0", memory, uptime)

    def test_next_build_worker_count_is_bounded(self):
        config = (ROOT / "apps/web/next.config.mjs").read_text()
        self.assertIn("cpus: 2", config)
