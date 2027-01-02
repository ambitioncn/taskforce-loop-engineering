import os, runpy, signal, subprocess, sys, time, tempfile, socket, threading, io, json, unittest
from pathlib import Path
s=runpy.run_path(str(Path(__file__).with_name('test-session.py')))
class Tests(unittest.TestCase):
 def setUp(self):
    t=tempfile.TemporaryDirectory()
    self.addCleanup(t.cleanup)
    self.root=Path(t.name)
    self.file=self.root/'plan.json'
    self.plan=dict(project='demo',entry='test.py',files=['candidate.py'],rounds=2,seconds=3,window=10)
    (self.root/'candidate.py').write_text('a')
 def checkPlan(self,**overrides):
    self.file.write_text(json.dumps({**self.plan,**overrides}))
    return s['load'](self.file)
 def test_limits(self):
    for k,v in [('rounds',13),('window',7201),('seconds',301),('rounds',True),('entry','../x.py'),('files',['test.py']),('files',['/etc/passwd'])]:
        with self.assertRaises(ValueError):self.checkPlan(**{k:v})
 def test_symlink(self):
    (self.root/'link').symlink_to('candidate.py')
    with self.assertRaises(OSError):s['snapshot'](self.root,['link'])
 def test_worker(self):
    compile(s['WORKER'],'worker','exec')
    cmd=s['command'](10)
    for prop in ['DynamicUser=yes','PrivateNetwork=yes','NoNewPrivileges=yes','RuntimeMaxSec=10']:
        self.assertIn('--property='+prop,cmd)
 def exercise(self,results,ops):
    audit=io.StringIO()
    class Proc:
        stdout=io.StringIO('ready\n'+results)
        stdin=io.StringIO()
    addr=str(self.root/'sock')
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(addr);server.listen()
        errors=[]
        def run():
            try:s['serve'](self.checkPlan(),self.root,{'test.py':'YQ=='},server,Proc,audit)
            except BaseException as e:errors.append(e)
        thread=threading.Thread(target=run);thread.start()
        for i,op in enumerate(ops):
            (self.root/'candidate.py').write_text(str(i))
            with socket.socket(socket.AF_UNIX) as c:
                c.settimeout(2);c.connect(addr);c.sendall(op);self.assertTrue(c.recv(100))
        thread.join(1)
        self.assertFalse(thread.is_alive());self.assertEqual(errors,[])
    Path(addr).unlink()
    return audit.getvalue()
 def test_retry_success(self):
    lines=self.exercise('1\n0\n',[b'R',b'R']).splitlines()
    started=[l.split()[1] for l in lines if l.endswith('started')]
    self.assertEqual(len(set(started)),2)
    self.assertTrue(lines[-1].endswith('passed'))
 def test_first_pass(self):self.assertIn('passed',self.exercise('0\n',[b'R']))
 def test_stop(self):self.assertEqual('',self.exercise('',[b'S']))
 def test_abort(self):self.assertIn('aborted',self.exercise('',[b'R']))
 def test_cap(self):self.assertEqual(2,self.exercise('1\n1\n',[b'R',b'R']).count('failed'))
 def test_bad_assets(self):
    for a in [{'../bad':'ok'},{'bin':'../private'},{'bin':'/etc'},{'bin':'a//b'}]:
        with self.assertRaises(ValueError):self.checkPlan(assets=a)
 def test_snapshot(self):
    source=self.root/'bundle';source.mkdir()
    exe=source/'node';exe.write_bytes(b'A');exe.chmod(0o755)
    stage=self.root/'stage';stage.mkdir()
    h=s['assets_api']['stage'](self.root,{'app':'bundle'},stage)
    exe.write_bytes(b'B')
    self.assertEqual((stage/'app/node').read_bytes(),b'A')
    self.assertEqual(h['app/node'][1],0o555)
 def test_escape(self):
    (self.root/'dir').symlink_to(self.root)
    with self.assertRaises(OSError):s['assets_api']['stage'](self.root,{'app':'dir'},self.root)
 def test_fifo(self):
    import os
    src=self.root/'src';src.mkdir();os.mkfifo(src/'pipe')
    with self.assertRaises(ValueError):s['assets_api']['stage'](self.root,{'app':'src'},self.root)
 def test_mount(self):
    with self.assertRaises(ValueError):s['command'](5,[Path('/home/test')])
    args=s['command'](5,[Path('/tmp/loop-assets-abc/app')])
    self.assertIn('--property=BindReadOnlyPaths=/tmp/loop-assets-abc/app:/opt/loop-assets/app',args)
 def test_redact(self):
    for v in ['1 capture /private/key','0 token','1 foo exception','1 login denied secret']:
        self.assertEqual(s['decode_result'](v),('aborted','invalid-response'))
 def test_diagnostic(self):
    self.assertIn('arm:exception',self.exercise('1 arm exception\n0\n',[b'R',b'R']))
 def test_unsafe(self):
    for err in ['timeout','unsafe']:
        self.assertIn('aborted',self.exercise('1 isolation '+err+'\n',[b'R']))
 def test_worker_report(self):
    import ast
    tree=ast.parse(s['WORKER'])
    tree.body=[x for x in tree.body if isinstance(x,(ast.Import,ast.FunctionDef)) or isinstance(x,ast.Assign) and x.targets[0].id in ('STAGES','ERRORS')]
    ns={}
    exec(compile(tree,'report','exec'),ns)
    path=self.root/'.loop-stage'
    path.write_text('login /private/secret')
    self.assertEqual(ns['report'](str(self.root),1),'1 setup exception')
    path.write_text('sandbox unsafe')
    self.assertEqual(ns['report'](str(self.root),1),'2 sandbox unsafe')
    path.unlink();path.symlink_to(self.root/'candidate.py')
    self.assertEqual(ns['report'](str(self.root),1),'1 setup exception')
 def test_busy_status_and_stop(self):
    import os
    from types import SimpleNamespace
    audit=io.StringIO()
    r,w=os.pipe()
    addr=str(self.root/'live')
    with os.fdopen(r) as reader,os.fdopen(w,'w') as writer,socket.socket(socket.AF_UNIX) as server:
        server.bind(addr);server.listen(10)
        proc=SimpleNamespace(stdin=io.StringIO(),stdout=reader)
        writer.write('ready\n');writer.flush()
        def request(op):
            with socket.socket(socket.AF_UNIX) as c:
                c.settimeout(2);c.connect(addr);c.sendall(op)
                return c.recv(512).decode().strip()
        t=threading.Thread(target=s['serve'],args=(self.plan,self.root,{},server,proc,audit))
        t.start()
        try:
            self.assertEqual(json.loads(request(b'Q'))['used'],0)
            with socket.socket(socket.AF_UNIX) as first:
                first.connect(addr);first.sendall(b'R')
            for _ in range(6):self.assertEqual(request(b'R'),'busy')
            state=json.loads(request(b'Q'))
            self.assertEqual((state['state'],state['used'],state['left']),('running',1,1))
            self.assertEqual(request(b'S'),'stopping')
            self.assertEqual(json.loads(request(b'Q'))['state'],'stopping')
            self.assertEqual(request(b'R'),'busy')
        finally:
            writer.write('1 guard exception\n');writer.flush()
            t.join(2)
        self.assertFalse(t.is_alive())
        self.assertEqual(len(proc.stdin.getvalue().splitlines()),1)
        self.assertEqual(audit.getvalue().count('started'),1)
        self.assertIn('guard:exception',audit.getvalue())
 def test_bad_request_no_charge(self):
    self.assertEqual(self.exercise('0\n',[b'X',b'Q',b'R']).count('started'),1)
 def test_chrome_pin(self):
    p=self.checkPlan(assets={'chrome':'browser'},chromeSha256='a'*64)
    for item in [('a'*64,0o444),('b'*64,0o555)]:
        with self.assertRaises(ValueError):s['check_chrome'](p,{'chrome/chrome':item})
    self.assertTrue(s['check_chrome'](p,{'chrome/chrome':('a'*64,0o555)}))
    self.assertFalse(s['check_chrome']({},{}))
 def test_standard_chrome_destination(self):
    path=Path('/tmp/loop-assets-abc/chrome')
    self.assertIn('--property=BindReadOnlyPaths='+str(path)+':/opt/google/chrome',s['command'](10,[path],True))
    self.assertIn('--property=BindReadOnlyPaths='+str(path)+':/opt/loop-assets/chrome',s['command'](10,[path]))
 def worker_functions(self):
    import ast
    tree=ast.parse(s['WORKER'])
    tree.body=[x for x in tree.body if isinstance(x,(ast.Import,ast.FunctionDef))]
    ns={}
    exec(compile(tree,'worker','exec'),ns)
    return ns
 def round(self,code,limit,close):
    r,w=os.pipe()
    child=subprocess.Popen([sys.executable,'-c',code],start_new_session=True)
    timer=threading.Timer(0.3,os.close,[w])
    if close:timer.start()
    began=time.monotonic()
    try:out=self.worker_functions()['wait_round'](child,limit,r)
    finally:
        if close:timer.join()
        else:os.close(w)
        os.close(r)
    self.assertIsNotNone(child.returncode)
    return out,time.monotonic()-began
 def test_round_ends_with_controller(self):
    out,took=self.round('import time;time.sleep(30)',20,True)
    self.assertEqual(out,(None,'closed'));self.assertLess(took,5)
 def test_round_timeout_and_exit(self):
    self.assertEqual(self.round('import time;time.sleep(30)',0.3,False)[0],(None,'timeout'))
    self.assertEqual(self.round('raise SystemExit(1)',20,False)[0],(1,None))
 def test_interrupt_closes_running_round(self):
    # A stand-in worker that answers only once its control pipe closes.
    code="import sys;print('ready',flush=True);sys.stdin.readline();sys.stdin.read();print('2 setup closed',flush=True)"
    audit=io.StringIO();addr=str(self.root/'int');replies=[]
    old=signal.signal(signal.SIGALRM,lambda *a:(_ for _ in ()).throw(s['Interrupted'](signal.SIGINT)))
    self.addCleanup(signal.signal,signal.SIGALRM,old)
    with socket.socket(socket.AF_UNIX) as server,subprocess.Popen([sys.executable,'-c',code],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as proc:
        server.bind(addr);server.listen()
        def request():
            with socket.socket(socket.AF_UNIX) as c:
                c.settimeout(5);c.connect(addr);c.sendall(b'R')
                signal.setitimer(signal.ITIMER_REAL,0.5)
                replies.append(c.recv(100))
        t=threading.Thread(target=request);t.start()
        with self.assertRaises(s['Interrupted']):s['serve']({**self.plan,'seconds':8},self.root,{},server,proc,audit)
        t.join(5)
    self.assertEqual(replies,[b'1 interrupted aborted\n'])
    self.assertTrue(audit.getvalue().endswith('interrupted\n'))
 def test_leftover_socket_and_live_session(self):
    addr=str(self.root/'claimed')
    with socket.socket(socket.AF_UNIX) as dead:dead.bind(addr)
    self.assertTrue(Path(addr).exists())
    lock=s['claim'](addr)
    self.assertFalse(Path(addr).exists())
    Path(addr).touch()
    with self.assertRaises(SystemExit):s['claim'](addr)
    self.assertTrue(Path(addr).exists())
    lock.close()
    s['claim'](addr).close()
 def test_audit_has_plain_file_digests(self):
    import hashlib
    audit=self.exercise('1\n0\n',[b'R',b'R'])
    for used,content in [(1,b'0'),(2,b'1')]:
        self.assertIn(f"{used} file {hashlib.sha256(content).hexdigest()} candidate.py\n",audit)
        self.assertIn(f"{used} file {hashlib.sha256(b'a').hexdigest()} test.py\n",audit)
 def script(self,body,*args):
    code="import os,runpy,signal,sys\ns=runpy.run_path(sys.argv.pop(1))\ng=s['run'].__globals__\n"+body+"\nraise SystemExit(s['main']())"
    return subprocess.run([sys.executable,'-c',code,str(Path(__file__).with_name('test-session.py')),*args],capture_output=True,text=True,timeout=20)
 def test_signal_during_teardown_keeps_cleanup(self):
    # The terminal may close while an ended session removes its snapshot.
    body="""
def controller(tmp):
    print(tmp,flush=True)
    for i in range(20):(tmp/str(i)).mkdir()
    return 0
g['controller']=controller
real,calls=os.rmdir,[]
def rmdir(*a,**k):
    calls.append(1)
    if len(calls)==5:os.kill(os.getpid(),signal.SIGHUP)
    return real(*a,**k)
os.rmdir=rmdir"""
    done=self.script(body)
    self.assertEqual(done.returncode,0,done.stderr)
    self.assertFalse(Path(done.stdout.strip()).exists())
 def test_problems_are_named(self):
    for overrides,text in [(dict(rounds=13),'rounds must be'),(dict(files=[1]),'not a flat file name'),(dict(files=[['a']]),'not a flat file name'),
        (dict(project=1),'project must be'),(dict(extra=1),'unknown key extra'),(dict(assets={'chrome':'b'},chromeSha256=5),'chromeSha256 must be')]:
        with self.assertRaisesRegex(ValueError,text):self.checkPlan(**overrides)
    self.file.write_text('[]')
    with self.assertRaisesRegex(ValueError,'JSON object'):s['load'](self.file)
    self.file.write_text(json.dumps({**self.plan,'window':0}))
    done=self.script("os.getuid=lambda:12345",'plan',str(self.file))
    self.assertEqual((done.returncode,done.stderr),(1,'test-session: plan: window must be a whole number from 1 to 7200\n'))
unittest.main()
