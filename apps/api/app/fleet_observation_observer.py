"""Private, observation-only snapshot reader; no network, subprocess or DB access."""
import json,os,pwd,re,stat,time,math
from pathlib import Path
from datetime import datetime,timezone
MAX_BYTES=65536
STREAMS={'x1-370:hermes','x1-370:opencode','x1-370:opencode-isolated','xwing:hermes','xwing:opencode'}
HOSTS={'x1-370','xwing'}
def label(s):
 return isinstance(s,str) and not s.startswith('/') and bool(re.fullmatch(r'[A-Za-z0-9_.:/@+ -]{1,120}',s))
def num(v,maximum=10**14):
 return type(v)==int and 0<=v<=maximum
def exact(d,keys):
 if not isinstance(d,dict) or set(d)!=set(keys):raise ValueError('unexpected fields')
def validate(data,now=None):
 now=int(time.time()) if now is None else now
 exact(data,('schema','generated_s','streams','agent_usage','runtime_timing','scope','agent_scope','timing_scope'))
 if data['schema']!='fleet-observation-summary.v1' or not num(data['generated_s']) or not now-90<=data['generated_s']<=now+10:raise ValueError('stale snapshot')
 for name in ('scope','agent_scope','timing_scope'):
  if not isinstance(data[name],str) or len(data[name])>300:raise ValueError('invalid scope')
 latest_observation=min(now,data['generated_s'])+10
 streams={};groups=set();timings=set()
 if not isinstance(data['streams'],list) or not 1<=len(data['streams'])<=len(STREAMS):raise ValueError('stream count')
 for r in data['streams']:
  exact(r,('stream','initial_coverage_s','observed_through_s','age_s','records_retained'))
  s=r['stream']
  if s not in STREAMS or s in streams or not all(num(r[k]) for k in ('initial_coverage_s','observed_through_s','age_s','records_retained')) or not r['initial_coverage_s']<=r['observed_through_s']<=latest_observation:raise ValueError('stream bounds')
  if r['age_s']!=max(0,data['generated_s']-r['observed_through_s']):raise ValueError('age mismatch')
  streams[s]=r
 if not isinstance(data['agent_usage'],list) or len(data['agent_usage'])>256:raise ValueError('agent count')
 for r in data['agent_usage']:
  exact(r,('stream','kind','provider','model','records','input_tokens','output_tokens','api_calls','unknown_input','unknown_output'))
  s=r['stream'];kind=r['kind']
  if s not in streams or kind!=('session_cumulative' if s.endswith(':hermes') else 'assistant_message_usage') or not label(r['provider']) or not label(r['model']):raise ValueError('agent identity')
  key=(s,kind,r['provider'],r['model'])
  if key in groups:raise ValueError('duplicate group')
  groups.add(key)
  if not all(num(r[k]) for k in ('records','input_tokens','output_tokens','unknown_input','unknown_output')) or max(r['unknown_input'],r['unknown_output'])>r['records'] or r['records']>streams[s]['records_retained']:raise ValueError('agent counters')
  if (kind=='assistant_message_usage' and r['api_calls'] is not None) or (kind=='session_cumulative' and not num(r['api_calls'])):raise ValueError('call count')
 if not isinstance(data['runtime_timing'],list) or len(data['runtime_timing'])>4:raise ValueError('timing count')
 for r in data['runtime_timing']:
  exact(r,('host','phase','samples','reported_tokens','median_tokens_per_second','observed_s','model_attribution'))
  key=(r['host'],r['phase'])
  if r['host'] not in HOSTS or r['phase'] not in ('prompt','generation') or key in timings or r['model_attribution'] is not None:raise ValueError('unsupported attribution')
  timings.add(key)
  if not all(num(r[k]) for k in ('samples','reported_tokens','observed_s')) or r['observed_s']>latest_observation:raise ValueError('runtime counters')
  v=r['median_tokens_per_second']
  if type(v) not in (int,float) or not math.isfinite(v) or not 0<=v<=10**7:raise ValueError('runtime rate')
 return {'source':'fleet_observation_summary','observed_at':datetime.fromtimestamp(data['generated_s'],timezone.utc).isoformat(),'readonly':True,'streams':data['streams'],'agent_usage':data['agent_usage'],'runtime_timing':data['runtime_timing'],'agent_scope':'Last 24h by record creation; Hermes counters cumulative by session; no cross-source sum.','timing_scope':'Bounded log windows; timing phases are not request counts; model attribution unverified.'}
def observations(path=None,now=None):
 target=Path(path) if path else Path(pwd.getpwuid(os.getuid()).pw_dir)/'.local/state/kipnerter-observer/fleet-observations.json'
 if target.parent.is_symlink():raise ValueError('symlink directory')
 fd=os.open(target,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
 try:
  st=os.fstat(fd)
  if not stat.S_ISREG(st.st_mode) or st.st_uid!=os.getuid() or st.st_mode&0o077 or st.st_size>MAX_BYTES:raise ValueError('unsafe snapshot')
  with os.fdopen(fd,'rb') as f:
   fd=-1;b=f.read(MAX_BYTES+1)
  if len(b)>MAX_BYTES:raise ValueError('oversized snapshot')
 finally:
  if fd!=-1:os.close(fd)
 return validate(json.loads(b),now)
