import runpy, tempfile, socket, threading, io, json, unittest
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
    self.assertNotEqual(lines[0].split()[1],lines[2].split()[1])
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
unittest.main()
