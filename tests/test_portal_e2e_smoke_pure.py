"""Hermetic tests for the pure response-boundary guard in the e2e smoke script.

No server, browser, credentials, or network access: only the byte-level helper
`assert_no_private_data` is exercised with in-memory payloads. The helper module
is loaded by file path so the test is independent of sys.path/package layout.
"""
import importlib.util
import unittest
from pathlib import Path

_MODULE_PATH = Path(__file__).resolve().parents[1] / "scripts" / "portal_e2e_smoke.py"
_SPEC = importlib.util.spec_from_file_location("portal_e2e_smoke_under_test", _MODULE_PATH)
_MODULE = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_MODULE)
assert_no_private_data = _MODULE.assert_no_private_data


class ResponseBoundaryTests(unittest.TestCase):
    def test_clean_payload_is_accepted(self):
        self.assertIsNone(assert_no_private_data(b'{"messages": [], "ok": true}'))
        self.assertIsNone(assert_no_private_data(b""))

    def test_sensitive_markers_rejected_case_insensitively(self):
        for marker in (b"basic_auth_pass", b"tailnetip", b"authorization", b"raw_prompt"):
            with self.subTest(marker=marker):
                payload = b"prefix " + marker.upper() + b" suffix"
                with self.assertRaises(AssertionError):
                    assert_no_private_data(payload)

    def test_boundary_is_exclusive_at_bounded_read_limit(self):
        limit = 131072
        self.assertIsNone(assert_no_private_data(b"x" * (limit - 1)))
        for size in (limit, limit + 1):
            with self.subTest(size=size):
                with self.assertRaises(AssertionError):
                    assert_no_private_data(b"x" * size)


if __name__ == "__main__":
    unittest.main()
