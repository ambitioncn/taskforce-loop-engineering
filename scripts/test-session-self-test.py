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
    return audit.getvalue()
 def test_retry_success(self):
    lines=self.exercise('1\n0\n',[b'R',b'R']).splitlines()
    self.assertNotEqual(lines[0].split()[1],lines[2].split()[1])
    self.assertTrue(lines[-1].endswith('passed'))
 def test_first_pass(self):self.assertIn('passed',self.exercise('0\n',[b'R']))
 def test_stop(self):self.assertEqual('',self.exercise('',[b'S']))
 def test_abort(self):self.assertIn('aborted',self.exercise('',[b'R']))
 def test_cap(self):self.assertEqual(2,self.exercise('1\n1\n',[b'R',b'R']).count('failed'))
unittest.main()
