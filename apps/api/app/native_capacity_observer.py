"""Read-only projection of the bounded native runtime observer receipt."""
import hashlib
import hmac
import json
import os
import pwd
import stat
from datetime import datetime, timezone, timedelta
from pathlib import Path

EXPECTED = {'x1-lfm3': 'lfm3-1.7b-x1-fast', 'x1-r9700-bonsai': 'bonsai2-27b-r9700', 'xwing-ornith': 'ornith-1.5-35b-rocm-128k-x2', 'deathstar-rx480': 'deathstar-lfm3-omni-2b-q8-rx480'}


def native_capacity(path=None, now=None):
    path = path or Path(pwd.getpwuid(os.getuid()).pw_dir) / '.local/state/assistx-admission-preflight/native-slot-latest.json'
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077 or st.st_size > 16384:
            raise ValueError('untrusted capacity receipt')
        raw = stream.read(16385)
    if len(raw)>16384: raise ValueError('oversized capacity receipt')
    doc = json.loads(raw)
    if not isinstance(doc,dict): raise ValueError('invalid receipt object')
    digest = doc.pop('sha256', '')
    if not isinstance(digest,str) or not hmac.compare_digest(digest,hashlib.sha256(json.dumps(doc,sort_keys=True,separators=(',',':'),allow_nan=False).encode()).hexdigest()):
        raise ValueError('capacity receipt digest mismatch')
    if doc.get('schema') != 'assistx.native-runtime-slot-observation.v1' or doc.get('admission_applied') is not False:
        raise ValueError('invalid receipt authority')
    stamp=doc.get('observed_at_utc')
    if not isinstance(stamp,str): raise ValueError('missing receipt timestamp')
    observed = datetime.fromisoformat(stamp)
    now = now or datetime.now(timezone.utc)
    if observed.tzinfo is None or not now-timedelta(seconds=660)<=observed<=now+timedelta(seconds=10):
        raise ValueError('stale capacity receipt')
    rows = doc.get('observations')
    if not isinstance(rows,list) or len(rows)!=len(EXPECTED): raise ValueError('unexpected capacity rows')
    result=[]; seen=set()
    for row in rows:
        if not isinstance(row,dict): raise ValueError('invalid runtime row')
        ident=row.get('runtime_id'); model=row.get('model_id')
        if not isinstance(ident,str): raise ValueError('invalid runtime identity')
        if ident not in EXPECTED or model!=EXPECTED[ident] or ident in seen: raise ValueError('unexpected runtime identity')
        seen.add(ident)
        if any(row.get(k) is not False for k in ('inference_admitted','physical_attestation','completion_verified')): raise ValueError('unsupported authority claim')
        verified=row.get('capacity_verified')
        if type(verified) is not bool: raise ValueError('invalid verification status')
        item={'runtime_id':ident,'model_id':model,'capacity_verified':verified,'parallel_slots':None,'context_per_slot':None,'idle_slots':None}
        if verified:
            slots,ctx,idle=(row.get(k) for k in ('parallel_slots','context_per_slot','idle_slots'))
            if row.get('catalog_exact_match') is not True or any(type(x) is not int for x in (slots,ctx,idle)) or not (1<=slots<=64 and 1<=ctx<=2000000 and 0<=idle<=slots) or row.get('total_context_tokens')!=slots*ctx: raise ValueError('invalid capacity values')
            item.update(parallel_slots=slots,context_per_slot=ctx,idle_slots=idle)
        result.append(item)
    return {'source':'native_slot_observation','observed_at':doc['observed_at_utc'],'admission_applied':False,'runtimes':result}
