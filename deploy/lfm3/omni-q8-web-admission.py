#!/usr/bin/env python3
"""Fail-closed admission for the 384 MiB root-only Kipnerter web service.

Not an admission path for inference, databases, or general heavy jobs. This
unit writes only to the root filesystem and calls an already-running remote
Deathstar model, so it preserves memory/swap/PSI and root-reserve checks while
not applying the unrelated secondary-SSD reserve.
"""
import math
import os
import stat
from pathlib import Path

ROOT_UUID = "09db7439-56b9-4c28-9356-e54dd1c07248"
GIB = 1024**3
ROOT_RESERVE = 64 * GIB


def _psi_full(data):
    rows = [row.split() for row in data.splitlines() if row.startswith("full ")]
    if len(rows) != 1:
        raise ValueError("missing full PSI")
    values = dict(item.split("=", 1) for item in rows[0][1:])
    avg10, avg60 = float(values["avg10"]), float(values["avg60"])
    if not all(math.isfinite(value) and 0 <= value <= 100 for value in (avg10, avg60)):
        raise ValueError("invalid PSI")
    return max(avg10, avg60)


def _meminfo(data):
    result = {}
    for line in data.splitlines():
        key, sep, value = line.partition(":")
        if sep and key in {"MemAvailable", "SwapTotal", "SwapFree"}:
            result[key] = int(value.strip().split()[0])
    if set(result) != {"MemAvailable", "SwapTotal", "SwapFree"}:
        raise ValueError("incomplete memory metrics")
    return result


def evaluate(root_free, mem, io, memory, uptime):
    values = _meminfo(mem)
    age = float(uptime.split()[0])
    if not math.isfinite(age) or age < 0:
        raise ValueError("invalid uptime")
    if not isinstance(root_free, int) or root_free < 0:
        raise ValueError("invalid root capacity")
    reasons = []
    if age < 600:
        reasons.append("BOOT_SETTLING")
    if values["MemAvailable"] < 24 * 1024 * 1024:
        reasons.append("RAM_LOW")
    total, free = values["SwapTotal"], values["SwapFree"]
    if total <= 0 or not 0 <= free <= total:
        raise ValueError("invalid swap capacity")
    if free < max(2 * 1024 * 1024, total * 0.2):
        reasons.append("SWAP_RESERVE_LOW")
    if _psi_full(io) >= 5:
        reasons.append("IO_PRESSURE")
    if _psi_full(memory) >= 1:
        reasons.append("MEMORY_PRESSURE")
    if root_free < ROOT_RESERVE:
        reasons.append("ROOT_DISK_RESERVE_LOW")
    return sorted(set(reasons))


def root_free_bytes():
    device = os.stat("/dev/disk/by-uuid/" + ROOT_UUID)
    if not stat.S_ISBLK(device.st_mode):
        raise ValueError("root UUID is not a block device")
    fd = os.open("/", os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        if os.fstat(fd).st_dev != device.st_rdev:
            raise ValueError("root filesystem identity mismatch")
        matches = []
        for row in Path("/proc/self/mountinfo").read_text().splitlines():
            before, sep, after = row.partition(" - ")
            fields, fs = before.split(), after.split()
            if sep and len(fields) > 4 and fields[4] == "/":
                matches.append((fields, fs))
        if len(matches) != 1:
            raise ValueError("root mount identity ambiguous")
        fields, fs = matches[0]
        expected = f"{os.major(device.st_rdev)}:{os.minor(device.st_rdev)}"
        if len(fs) < 2 or fs[0] != "ext4" or fields[2] != expected or fields[3] != "/":
            raise ValueError("root mount identity mismatch")
        info = Path(f"/proc/self/fdinfo/{fd}").read_text()
        mount_ids = [line.split()[1] for line in info.splitlines() if line.startswith("mnt_id:")]
        if mount_ids != [fields[0]]:
            raise ValueError("root mount descriptor mismatch")
        stats = os.fstatvfs(fd)
        return stats.f_bavail * stats.f_frsize
    finally:
        os.close(fd)


def main():
    try:
        reasons = evaluate(
            root_free_bytes(),
            Path("/proc/meminfo").read_text(),
            Path("/proc/pressure/io").read_text(),
            Path("/proc/pressure/memory").read_text(),
            Path("/proc/uptime").read_text(),
        )
    except (OSError, ValueError, IndexError, TypeError, KeyError):
        reasons = ["METRICS_INVALID"]
    print("KIPNERTER_WEB_" + ("HOLD " + ",".join(reasons) if reasons else "PASS"))
    return int(bool(reasons))


if __name__ == "__main__":
    raise SystemExit(main())
