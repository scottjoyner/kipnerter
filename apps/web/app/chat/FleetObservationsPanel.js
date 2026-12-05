"use client";
import { useEffect, useState } from "react";
export default function FleetObservationsPanel({ snapshot }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(timer); }, []);
  const stamp = Date.parse(snapshot?.observed_at);
  const available = snapshot?.status === "reported" && snapshot.readonly === true &&
    snapshot.source === "fleet_observation_summary" && Array.isArray(snapshot.streams) &&
    Array.isArray(snapshot.agent_usage) && Array.isArray(snapshot.runtime_timing) &&
    Number.isFinite(stamp) && now-stamp <= 90000 && stamp-now <= 10000;
  const fmt = n => Number.isFinite(n) ? n.toLocaleString() : "—";
  return <section className="workspace-panel">
    <div className="panel-heading"><div><h2>Agent and inference observations</h2>
      <p>Read-only receipts · separate accounting sources</p></div>
      <span className="state-badge">{available ? "reported" : "unavailable"}</span>
    </div>
    {!available ? <p role="status">No fresh authenticated observation summary. Missing data is not zero usage.</p> : <>
      <h3>Agent-reported usage</h3><p>{snapshot.agent_scope}</p>
      <div className="data-list">{snapshot.agent_usage.map(r=><div className="data-row" key={[r.stream,r.kind,r.provider,r.model].join("|")}>
        <div><span className="row-main">{r.model}</span><small>{r.stream} · {r.provider} · {r.kind === "session_cumulative" ? "cumulative sessions" : "assistant messages"}</small></div>
        <div><small>{fmt(r.input_tokens)} input · {fmt(r.output_tokens)} output · {fmt(r.records)} records{r.api_calls!==null ? " · "+fmt(r.api_calls)+" calls" : ""}</small>
          {(r.unknown_input > 0 || r.unknown_output > 0) && <small>{fmt(r.unknown_input)} records missing input usage · {fmt(r.unknown_output)} missing output usage</small>}</div>
      </div>)}</div>
      <h3>Native runtime timing</h3><p>{snapshot.timing_scope}</p>
      <div className="data-list">{snapshot.runtime_timing.map(r=><div className="data-row" key={r.host+":"+r.phase}>
        <div><span className="row-main">{r.host} · {r.phase}</span><small>{fmt(r.samples)} samples · model unverified</small></div><div>{fmt(r.median_tokens_per_second)} tok/s median</div>
      </div>)}</div>
      <h3>Source freshness</h3><div className="data-list">{snapshot.streams.map(r=><div className="data-row" key={r.stream}>
        <div><span className="row-main">{r.stream}</span><small>Covered through {new Date(r.observed_through_s*1000).toLocaleString()}</small></div><div><small>{fmt(r.age_s)} s source lag at snapshot · {fmt(r.records_retained)} retained</small></div>
      </div>)}</div>
    </>}
  </section>;
}
