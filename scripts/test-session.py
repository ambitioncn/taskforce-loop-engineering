"""Operator-opened, short-lived Linux test window. Never a queue approval."""
import argparse, base64, fcntl, hashlib, json, os, re, signal, socket, stat, subprocess, sys, tempfile, time
from pathlib import Path
import runpy
assets_api = runpy.run_path(str(Path(__file__).with_name('test_session_assets.py')))

def require(ok, problem):
    if not ok:
        raise ValueError(problem)

def load(file):
    p = json.loads(file.read_bytes())
    require(isinstance(p,dict), 'plan: expected a JSON object')
    keys = {'project','entry','files','rounds','seconds','window'}
    require(keys <= set(p), 'plan: missing '+', '.join(sorted(keys-set(p))))
    extra = set(p)-keys-{'assets','chromeSha256'}
    require(not extra, 'plan: unknown key '+', '.join(sorted(extra)))
    assets_api['validate'](p.get('assets',{}))
    if 'chromeSha256' in p:
        require('chrome' in p.get('assets',{}), 'plan: chromeSha256 needs an asset named chrome')
        require(matches('[a-f0-9]{64}',p['chromeSha256']), 'plan: chromeSha256 must be a lowercase SHA256')
    for k, cap in [('rounds',12),('seconds',300),('window',7200)]:
        require(type(p[k]) is int and 0 < p[k] <= cap, f'plan: {k} must be a whole number from 1 to {cap}')
    require(p['seconds'] <= p['window'], 'plan: seconds must not exceed window')
    require(matches('[a-zA-Z0-9_-]{1,64}',p['project']), 'plan: project must be 1-64 letters, digits, _ or -')
    names = p['files']
    require(isinstance(names,list) and 0 < len(names) <= 256, 'plan: files must list 1 to 256 names')
    for n in names+[p['entry']]:
        require(matches(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,119}',n), f'plan: {n!r} is not a flat file name')
    require(len(set(names)) == len(names), 'plan: files has duplicates')
    require(p['entry'] not in names and p['entry'].endswith('.py'), 'plan: entry must be a .py file that is not in files')
    return p

def matches(pattern, value):
    return isinstance(value,str) and re.fullmatch(pattern,value) is not None

def snapshot(root, names):
    out = {}
    budget = 8*1024*1024
    for name in names:
        with os.fdopen(os.open(root/name, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as f:
            require(stat.S_ISREG(os.fstat(f.fileno()).st_mode), f'{name}: not a regular file')
            data = f.read(budget+1)
            budget -= len(data)
            require(budget >= 0, 'input files exceed 8 MiB')
            out[name] = base64.b64encode(data).decode()
    return out

def sha256(encoded):
    # Plain file digest, comparable with sha256sum.
    return hashlib.sha256(base64.b64decode(encoded)).hexdigest()

# Launched as a dynamic user, never as root. No host input directory mounted.
STAGES = 'setup isolation dependencies launch context page sandbox session arm content guard focus ready login capture input clipboard revoke disconnect cleanup'.split()
ERRORS = 'exception denied timeout missing mismatch closed assertion protocol unavailable unsafe'.split()

def decode_result(raw):
    fields=raw.split()
    if fields==['0']:
        return 'passed',''
    if len(fields)==1 and fields[0]=='1':
        return 'failed',''
    if len(fields)==3 and fields[1] in STAGES and fields[2] in ERRORS:
        status='failed' if fields[0]=='1' and fields[2] not in ('timeout','unsafe') else 'aborted'
        return status,fields[1]+':'+fields[2]
    return 'aborted','invalid-response'

WORKER = f"STAGES={STAGES!r};ERRORS={ERRORS!r}\n"+"""
import sys,os,json,tempfile,subprocess,socket,base64,signal,time,select
from pathlib import Path
def check():
    if os.getuid()==0 or [n for _,n in socket.if_nameindex()]!=['lo'] or not os.statvfs('/').f_flag & os.ST_RDONLY:
        raise SystemExit(2)
    if os.access('/home',os.R_OK|os.X_OK) or 'NoNewPrivs:\\t1' not in Path('/proc/self/status').read_text():
        raise SystemExit(2)
check()
import hashlib,stat
expected=json.loads(sys.stdin.readline())
base=Path('/opt/loop-assets')
actual={}
for alias in expected['aliases']:
    tree=Path('/opt/google/chrome') if alias=='chrome' and expected.get('chrome') else base/alias
    if not os.statvfs(tree).f_flag & os.ST_RDONLY: raise SystemExit(2)
    for f in tree.rglob('*'):
        if f.is_symlink(): raise SystemExit(2)
        if f.is_dir(): continue
        if not f.is_file(): raise SystemExit(2)
        digest=hashlib.sha256()
        with f.open('rb') as src:
            while chunk:=src.read(1048576): digest.update(chunk)
        actual[alias+'/'+str(f.relative_to(tree))]=[digest.hexdigest(),stat.S_IMODE(f.stat().st_mode)]
if actual!=expected['files']: raise SystemExit(2)
def report(d,rc,forced=None):
    stage,reason='setup','exception'
    try:
        fd=os.open(d+'/.loop-stage',os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
        try:
            if stat.S_ISREG(os.fstat(fd).st_mode):
                fields=os.read(fd,65).decode('ascii').split()
                if len(fields)==2 and fields[0] in STAGES and fields[1] in ERRORS:
                    stage,reason=fields
        finally: os.close(fd)
    except (OSError,UnicodeError): pass
    if forced: reason=forced
    if reason in ('unsafe','timeout'): rc=2
    return str(rc)+' '+stage+' '+reason
def wait_round(child,limit,control=0):
    # The controller sends nothing during a round, so any event on the control
    # pipe means it is gone or interrupted. Never outlive the operator.
    end=time.monotonic()+limit
    while True:
        rc=child.poll()
        if rc is not None: return rc,None
        left=end-time.monotonic()
        lost=select.select([control],[],[],max(0,min(left,0.1)))[0]
        if not lost and left>0: continue
        try: os.killpg(child.pid,signal.SIGKILL)
        except ProcessLookupError: pass
        child.wait()
        return None,'closed' if lost else 'timeout'
print('ready',flush=True)
for line in sys.stdin:
    check()
    entry,files,limit=json.loads(line)
    with tempfile.TemporaryDirectory() as d:
        for name,value in files.items():
            if Path(name).name!=name or name in ('','.','..'): raise SystemExit(2)
            (Path(d)/name).write_bytes(base64.b64decode(value,validate=True))
        with open(os.devnull,'wb') as null:
            child=subprocess.Popen(['/usr/bin/python3','-ISB',entry],cwd=d,start_new_session=True,
                env=dict(HOME=d,TMPDIR=d,PATH='/usr/bin:/bin',LANG='C.UTF-8'),
                stdin=subprocess.DEVNULL,stdout=null,stderr=null)
            rc,ended=wait_round(child,limit)
            if ended:
                print(report(d,2,ended),flush=True)
                raise SystemExit(3)
            try: os.killpg(child.pid,0)
            except ProcessLookupError: pass
            else:
                print(report(d,2,'unsafe'),flush=True)
                raise SystemExit(4)
            outcome='0' if rc==0 else report(d,rc)
    check()
    print(outcome,flush=True)
    if not outcome.startswith('1 '): break
"""

def check_chrome(p, hashes):
    if 'chromeSha256' not in p:
        return False
    require(hashes.get('chrome/chrome')==(p['chromeSha256'],0o555), 'chrome: executable missing, not executable or not the pinned SHA256')
    return True

def command(window, mounts=(),chrome=False):
    props=['DynamicUser=yes','PrivateNetwork=yes','PrivateTmp=yes','PrivateDevices=yes',
           'ProtectHome=yes','ProtectSystem=strict','NoNewPrivileges=yes','UMask=0077',
           'RestrictSUIDSGID=yes','CapabilityBoundingSet=','TasksMax=256','MemoryMax=2G',
           'ProtectControlGroups=yes','ProtectKernelTunables=yes','ProtectKernelModules=yes',
           'KillMode=control-group','TimeoutStopSec=5','RuntimeMaxSec='+str(window)]
    if mounts:
        props.append('TemporaryFileSystem=/opt:ro')
        for folder in mounts:
            require(re.fullmatch(r'/tmp/loop-assets-[a-z0-9_]+/[a-z][a-z0-9_-]{0,31}',str(folder)), 'unexpected asset snapshot path')
            destination='/opt/google/chrome' if chrome and folder.name=='chrome' else '/opt/loop-assets/'+folder.name
            props.append('BindReadOnlyPaths='+str(folder)+':'+destination)
    return ['/usr/bin/sudo','-k','--','/usr/bin/systemd-run','--quiet','--wait','--pipe','--collect',
            '--working-directory=/tmp',*['--property='+v for v in props],'/usr/bin/python3','-ISBu','-c',WORKER]

def serve(p,root,entry,server,proc,audit):
    import select
    from concurrent.futures import ThreadPoolExecutor
    end=time.monotonic()+p['window']
    require(proc.stdout.readline()=='ready\n', 'session did not start: sudo authentication failed or the isolated unit was refused')
    print('open',flush=True)
    used=0
    stopping=False
    pending=None
    last='none'

    def reply(client,text):
        try:
            client.sendall((text+'\n').encode())
        except OSError:
            pass  # A lost client must never cause a replay.
        finally:
            client.close()

    def execute(payload):
        try:
            proc.stdin.write(payload+'\n')
            proc.stdin.flush()
            return decode_result(proc.stdout.readline(96))
        except OSError:
            return 'aborted','worker-lost'

    with ThreadPoolExecutor(max_workers=1) as pool:
        try:
            while True:
                remaining=max(0,int(end-time.monotonic()))
                if pending and pending.done():
                    last,detail=pending.result()
                    if detail: print(used,digest,detail,file=audit,flush=True)
                    print(used,digest,last,file=audit,flush=True)
                    label=(detail+' ') if detail else ''
                    reply(request,f'{used} {label}{last}')
                    pending=None
                    if stopping or last!='failed' or used>=p['rounds']:
                        break
                if not remaining and not pending:
                    break
                if not select.select([server],[],[],0.05 if pending else 0.5)[0]:
                    continue
                conn,_=server.accept()
                conn.settimeout(0.3)
                try:
                    op=conn.recv(2)
                except OSError:
                    conn.close()
                    continue
                if op==b'Q':
                    state='stopping' if stopping else 'running' if pending else 'idle'
                    reply(conn,json.dumps(dict(project=p['project'],state=state,used=used,
                        left=p['rounds']-used,seconds=remaining,last=last)))
                elif op==b'S':
                    stopping=True
                    reply(conn,'stopping')
                    if not pending: break
                elif op!=b'R':
                    reply(conn,'invalid')
                elif pending or stopping:
                    reply(conn,'busy')
                else:
                    try:
                        data={**entry,**snapshot(root,p['files'])}
                    except (OSError,ValueError):
                        reply(conn,'invalid-input')
                        continue
                    limit=min(p['seconds'],int(end-time.monotonic()))
                    if limit<=0:
                        reply(conn,'expired')
                        break
                    payload=json.dumps([p['entry'],data,limit])
                    digest=hashlib.sha256(json.dumps(data,sort_keys=True).encode()).hexdigest()
                    used+=1
                    print(used,digest,'started',file=audit,flush=True)
                    for name in sorted(data):
                        print(used,'file',sha256(data[name]),name,file=audit,flush=True)
                    request=conn
                    pending=pool.submit(execute,payload)
        except BaseException:
            # Closing the control pipe makes the worker kill a running round.
            # Do it before the pool waits for that round.
            proc.stdin.close()
            if pending:
                pending.exception()
                print(used,digest,'interrupted',file=audit,flush=True)
                reply(request,f'{used} interrupted aborted')
            raise
    return last

class Interrupted(BaseException):
    pass

def ignore_signals():
    # A signal must not cut the cleanup short.
    for s in SIGNALS: signal.signal(s,signal.SIG_IGN)

def interrupt(signum,frame):
    ignore_signals()
    raise Interrupted(signum)

SIGNALS=(signal.SIGINT,signal.SIGTERM,signal.SIGHUP)

def main():
    for s in SIGNALS: signal.signal(s,interrupt)
    try:
        return run()
    except Interrupted as e:
        try: print('interrupted; session closed' if sys.argv[1:2]==['open'] else 'interrupted; an open session keeps running',file=sys.stderr,flush=True)
        except OSError: pass  # The terminal may be gone.
        return 128+e.args[0]
    except (ValueError,OSError,EOFError) as e:
        print('test-session:',e or 'no input',file=sys.stderr)
        return 1

def claim(addr):
    # Held for the whole session. The kernel drops it however the controller
    # dies, so a socket found while holding it is a leftover.
    lock=open(addr+'.lock','w')
    try:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except OSError:
        lock.close()
        raise SystemExit('a session for this plan is already open')
    Path(addr).unlink(missing_ok=True)
    return lock

def run():
    with tempfile.TemporaryDirectory(prefix='loop-assets-',dir='/tmp') as tmp:
        try:
            return controller(Path(tmp))
        finally:
            ignore_signals()

def controller(tmp):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['plan','open','run','stop','status'])
    parser.add_argument('file',type=Path)
    args=parser.parse_args()
    os.umask(0o077)
    require(os.getuid()!=0, 'run as a normal user, not root')
    file=args.file.resolve(strict=True)
    p=load(file)
    root=file.parent
    key=hashlib.sha256(str(file).encode()).hexdigest()[:20]
    directory=Path('/run/user')/str(os.getuid())
    addr=str(directory/('loop-'+key+'.sock'))
    with socket.socket(socket.AF_UNIX) as sock:
        if args.action in ('run','stop','status'):
            try:
                sock.connect(addr)
            except (FileNotFoundError,ConnectionRefusedError):
                print('no active session')
                return 1
            sock.sendall({'run':b'R','status':b'Q','stop':b'S'}[args.action])
            with sock.makefile('rb') as stream:
                reply=stream.readline(512)
            require(reply, 'the session ended without an answer; check its audit file')
            print(reply.decode().strip())
            return 0 if args.action=="status" or reply.endswith((b' passed\n',b'stopping\n')) else 1
        entry=snapshot(root,[p['entry']])
        snapshot(root,p['files'])
        print(json.dumps(p), 'fixed entry SHA256:',sha256(entry[p['entry']]))
        assets=p.get('assets',{})
        hashes=assets_api['stage'](root,assets,tmp)
        chrome=check_chrome(p,hashes)
        meta=json.dumps(dict(aliases=sorted(assets),files=hashes,chrome=chrome),sort_keys=True)
        digest=hashlib.sha256(meta.encode()).hexdigest()
        print('asset files:',len(hashes),'SHA256:',digest)
        if args.action=='plan': return 0
        require(directory.stat().st_uid==os.getuid() and not directory.stat().st_mode&0o077, f'{directory} must be private to you')
        require(os.isatty(0), 'open needs an interactive terminal')
        require(input('Allow mutable local test inputs only. Type project name: ')==p['project'], 'project name does not match; nothing was opened')
        lock=claim(addr)
        try:
            sock.bind(addr)
            sock.listen(16)
            with tempfile.NamedTemporaryFile(mode='w',dir=root,prefix='.loop-audit-',delete=False) as audit:
                print('audit:',audit.name,flush=True)
                print(json.dumps(p),digest,sha256(entry[p['entry']]),file=audit,flush=True)
                with subprocess.Popen(command(p['window'],[tmp/name for name in assets],chrome),stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as proc:
                    proc.stdin.write(meta+chr(10))
                    proc.stdin.flush()
                    try: last=serve(p,root,entry,sock,proc,audit)
                    finally: proc.stdin.close()
                require(last!='aborted', 'session closed after an aborted round; see the audit file')
                require(proc.returncode==0, f'the isolated unit ended with status {proc.returncode}')
        finally:
            ignore_signals()
            Path(addr).unlink(missing_ok=True)
            lock.close()
    return 0

if __name__=='__main__':
    raise SystemExit(main())
