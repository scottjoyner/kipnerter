"""Recorded run usage must reconcile against the exact round projection."""
from datetime import datetime,timezone
import importlib.util
import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

ROOT=Path(__file__).resolve().parents[3]
sys.path.insert(0,str(ROOT/"apps/api"))
from app.trace_snapshot_observer import project_agent_loop,recent_traces

spec=importlib.util.spec_from_file_location("refresh_trace_summary",ROOT/"scripts/refresh_assistx_trace_snapshot.py")
publisher=importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)

CID="agentloop:"+"a"*64

def fixture():
    counts={"prompt_tokens":0,"completion_tokens":5,"total_tokens":5}
    rounds=[{"profile":"qwen","round":1,"usage":counts,"usage_source":"provider_reported"}]
    summary={"profile":"qwen","rounds_started":2,"rounds_received":1,"rounds_with_usage":1,
             "usage_coverage":"partial","usage":counts.copy(),"usage_source":"provider_reported"}
    return rounds,summary


def test_exact_round_total_and_zero_are_preserved():
    rounds,summary=fixture()
    assert project_agent_loop(summary,rounds)==summary
    assert project_agent_loop(summary,rounds)["usage"]["prompt_tokens"]==0


@pytest.mark.parametrize("change",[{"rounds_received":2},{"rounds_with_usage":0},{"usage_coverage":"complete"},
    {"usage":{"prompt_tokens":False,"completion_tokens":5,"total_tokens":5}},
    {"usage":{"prompt_tokens":1,"completion_tokens":5,"total_tokens":6}},
    {"model_handle":"private-model"},{"profile":"inkling"}])
def test_inconsistent_summary_rejected(change):
    rounds,summary=fixture()
    with pytest.raises(ValueError):
        project_agent_loop({**summary,**change},rounds)


def test_publisher_observer_round_trip_and_opt_in(tmp_path,monkeypatch):
    rounds,summary=fixture()
    raw={"source":"assistx_trace_index","observed_at":datetime.now(timezone.utc).isoformat(),
         "traces":[{"correlation_id":CID,"outcome":"open","events":3,"last_ts_ms":100,"duration_ms":10,
                    "agent_rounds":rounds,"agent_loop":summary,"raw_prompt":"private"}]}
    calls=[]
    def run(argv,**kw):
        calls.append(argv)
        return SimpleNamespace(returncode=0,stdout=json.dumps(raw))
    target=tmp_path/"snap"/"traces.json"
    monkeypatch.setenv("KIPNERTER_WEB_AGENT_ROUNDS","0")
    assert publisher.refresh(run=run,destination=target)==1
    assert "agent_loop" not in recent_traces(target)["traces"][0]
    monkeypatch.setenv("KIPNERTER_WEB_AGENT_ROUNDS","1")
    assert publisher.refresh(run=run,destination=target)==1
    assert calls[-1][-1]=="--agent-rounds"
    safe=recent_traces(target)["traces"][0]
    assert safe["agent_loop"]==summary and safe["agent_rounds"]==rounds
    assert "private" not in target.read_text()
    raw["traces"][0]["agent_loop"]={**summary,"rounds_with_usage":2}
    publisher.refresh(run=run,destination=target)
    safe=recent_traces(target)["traces"][0]
    assert "agent_loop" not in safe and "agent_rounds" not in safe
