#!/usr/bin/env python3
"""Fail-closed admission for the 384 MiB root-only Kipnerter web service.

This is deliberately NOT an admission path for inference, builds, databases,
or general heavy jobs. It preserves the fleet memory/swap/PSI and root reserve
checks while omitting the secondary-SSD reserve because this unit's checkout,
build output, cache, and runtime all reside on the root filesystem.
"""
import importlib.util
from pathlib import Path

GUARD = Path.home() / ".local/libexec/fleet-launch-pressure-guard-v1.py"
SPEC = importlib.util.spec_from_file_location("fleet_guard", GUARD)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("fleet guard unavailable")
FLEET = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FLEET)
GIB = 1024**3
ROOT_RESERVE = 64 * GIB


def evaluate(root_free, mem, io, memory, uptime):
    reasons = FLEET.evaluate(mem, io, memory, uptime)
    if not isinstance(root_free, int) or root_free < ROOT_RESERVE:
        reasons.append("ROOT_DISK_RESERVE_LOW")
    return sorted(set(reasons))


def main():
    try:
        mem = Path("/proc/meminfo").read_text()
        io = Path("/proc/pressure/io").read_text()
        memory = Path("/proc/pressure/memory").read_text()
        uptime = Path("/proc/uptime").read_text()
        root_free = FLEET.local_disk_free()[0]
        reasons = evaluate(root_free, mem, io, memory, uptime)
    except (OSError, ValueError, IndexError, TypeError):
        reasons = ["METRICS_INVALID"]
    print("KIPNERTER_WEB_" + ("HOLD " + ",".join(reasons) if reasons else "PASS"))
    return int(bool(reasons))


if __name__ == "__main__":
    raise SystemExit(main())
