import hashlib,json
from datetime import datetime,timezone,timedelta
import pytest
from app.native_capacity_observer import native_capacity, EXPECTED

def fixture(now):
    return {'schema':'assistx.native-runtime-slot-observation.v1','observed_at_utc':now.isoformat(),'admission_applied':False,'observations':[dict(runtime_id=k,model_id=v,capacity_verified=True,catalog_exact_match=True,parallel_slots=2,context_per_slot=16384,idle_slots=1,total_context_tokens=32768,inference_admitted=False,physical_attestation=False,completion_verified=False,private_url='never-export') for k,v in EXPECTED.items()]}

def write(path,r):
    r=dict(r);r['sha256']=hashlib.sha256(json.dumps(r,sort_keys=True,separators=(',',':')).encode()).hexdigest();path.write_text(json.dumps(r));path.chmod(0o600)

def test_projection(tmp_path):
    now=datetime.now(timezone.utc);p=tmp_path/'receipt';r=fixture(now);r['observations'][0]['capacity_verified']=False;write(p,r);out=native_capacity(p,now);assert len(out['runtimes'])==4 and out['runtimes'][0]['parallel_slots'] is None and not out['admission_applied'];assert 'never-export' not in str(out)

@pytest.mark.parametrize('kind',['stale','claim','duplicate','context','tamper','wrong-model'])
def test_denied(tmp_path,kind):
    now=datetime.now(timezone.utc);p=tmp_path/'receipt';r=fixture(now)
    if kind=='stale':r['observed_at_utc']=(now-timedelta(seconds=661)).isoformat()
    if kind=='claim':r['observations'][0]['inference_admitted']=True
    if kind=='duplicate':r['observations'][1]=r['observations'][0]
    if kind=='context':r['observations'][0]['context_per_slot']=1
    if kind=='wrong-model':r['observations'][0]['model_id']='wrong'
    write(p,r)
    if kind=='tamper':p.write_text(p.read_text().replace('16384','16385'))
    with pytest.raises(ValueError):native_capacity(p,now)


def test_gateway_capacity_projection(tmp_path):
    from app.control_plane import _capacity_projection
    now=datetime.now(timezone.utc);p=tmp_path/'receipt';write(p,fixture(now));v=native_capacity(p,now)
    assert _capacity_projection(v)['runtimes'][0]['parallel_slots']==2
    v['runtimes'][0]['private_url']='never-export'
    assert 'never-export' not in str(_capacity_projection(v))
    v['admission_applied']=True;assert _capacity_projection(v) is None


def test_deathstar_q8_replaces_old_loadout(tmp_path):
    from app.control_plane import _capacity_projection
    now=datetime.now(timezone.utc);p=tmp_path/'receipt';r=fixture(now)
    row=next(x for x in r['observations'] if x['runtime_id']=='deathstar-rx480')
    assert row['model_id']=='deathstar-lfm3-omni-2b-q8-rx480'
    row.update(parallel_slots=1,context_per_slot=8192,idle_slots=1,total_context_tokens=8192)
    write(p,r)
    projected=_capacity_projection(native_capacity(p,now))
    assert projected is not None
    actual=next(x for x in projected['runtimes'] if x['runtime_id']=='deathstar-rx480')
    assert actual['model_id']=='deathstar-lfm3-omni-2b-q8-rx480'
    assert actual['context_per_slot']==8192
    row['model_id']='deathstar-lfm3-1.7b-rx480'
    write(p,r)
    with pytest.raises(ValueError,match='unexpected runtime identity'):
        native_capacity(p,now)
