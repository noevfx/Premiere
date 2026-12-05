# Teste de protocolo do helper; usa apenas arquivos temporarios pequenos e nunca chama hydrate.
import json,os,queue,subprocess,sys,tempfile,threading,time,unittest
from pathlib import Path

ROOT=Path(__file__).resolve().parents[2]
CORE=ROOT/'extension'/'core'/'relinker_core.py'
PY=ROOT/'vendor'/'python-embed'/'python.exe'
PYTHON=str(PY if PY.exists() else Path(sys.executable))

def reader_thread(proc,q):
    for line in proc.stdout:
        try: q.put(json.loads(line))
        except Exception: pass

def read_json_line(proc,timeout=8):
    if not hasattr(proc,'_jsonq'):
        proc._jsonq=queue.Queue()
        threading.Thread(target=reader_thread,args=(proc,proc._jsonq),daemon=True).start()
    try: return proc._jsonq.get(timeout=timeout)
    except queue.Empty: raise TimeoutError('helper nao respondeu')

class ProtocoloTest(unittest.TestCase):
    def start(self):
        p=subprocess.Popen([PYTHON,'-u',str(CORE)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,encoding='utf-8',errors='replace',bufsize=1)
        first=read_json_line(p)
        self.assertEqual(first.get('type'),'ready')
        return p

    def test_scanmatch_exact_sequence_and_long_unicode(self):
        with tempfile.TemporaryDirectory() as td:
            base=Path(td)
            media=base/'Projeto Acentuado Çãõ'/'Pasta com espaços e [colchetes]'
            media.mkdir(parents=True)
            (media/'clipe final v1.mp4').write_bytes(b'x')
            for n in ['cena_0001.exr','cena_0002.exr','cena_0003.exr']:
                (media/n).write_bytes(b'x')
            items=[
              {'id':'1','name':'clipe final v1','path':str(base/'errado'/'clipe final v1.mp4'),'canChange':True},
              {'id':'2','name':'cena_0002','path':str(base/'errado'/'cena_0002.exr'),'canChange':True},
              {'id':'3','name':'inexistente','path':str(base/'errado'/'inexistente.mp4'),'canChange':True},
            ]
            proc=self.start()
            try:
                proc.stdin.write(json.dumps({'cmd':'scanmatch','jobId':'t','items':items,'roots':[{'path':str(base),'provider':'teste','kind':'folder'}]},ensure_ascii=False)+'\n')
                proc.stdin.flush()
                got=None; events=[]
                end=time.time()+12
                while time.time()<end:
                    ev=read_json_line(proc,timeout=10); events.append(ev)
                    if ev.get('type')=='match-complete': got=ev; break
                self.assertIsNotNone(got,'sem match-complete: '+repr(events[-3:]))
                rows={x['id']:x for x in got.get('items',[])}
                self.assertEqual(rows['1'].get('match'),'found',repr(rows['1'])[:300])
                self.assertEqual(rows['1'].get('confidence'),'high')
                self.assertIn('clipe final v1.mp4',rows['1'].get('target',''))
                # unicode exato preservado no target
                self.assertIn('Projeto Acentuado Çãõ',rows['1'].get('target',''))
                self.assertIn('cena_',rows['2'].get('target',''))
                self.assertEqual(rows['3'].get('match'),'missing')
            finally:
                try: proc.kill()
                except Exception: pass

if __name__=='__main__': unittest.main()
