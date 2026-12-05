# Verificacao estatica do Relinker; nao abre midia nem baixa arquivos.
import os,sys,xml.etree.ElementTree as ET,py_compile,subprocess,json,re
ROOT=os.path.abspath(os.path.join(os.path.dirname(__file__),'..'))
errors=[]
def need(path):
 p=os.path.join(ROOT,path)
 if not os.path.exists(p): errors.append('ausente: '+path)
 return p
for p in ['extension/CSXS/manifest.xml','extension/index.html','extension/js/main.js','extension/js/update.js','extension/jsx/host.jsx','extension/core/relinker_core.py','tools/install.ps1','tools/pack.ps1','VERSION']:
 need(p)
try:
 ET.parse(os.path.join(ROOT,'extension/CSXS/manifest.xml'))
except Exception as e: errors.append('manifest XML invalido: '+str(e))
try:
 py_compile.compile(os.path.join(ROOT,'extension/core/relinker_core.py'),doraise=True)
except Exception as e: errors.append('python invalido: '+str(e))
for js in ['extension/js/main.js','extension/js/update.js']:
 p=os.path.join(ROOT,js)
 if os.path.exists(p):
  r=subprocess.run(['node','--check',p],capture_output=True,text=True)
  if r.returncode: errors.append(js+' invalido: '+(r.stderr or r.stdout).strip().split('\n')[0])
html=''
try: html=open(os.path.join(ROOT,'extension/index.html'),encoding='utf-8').read()
except Exception: pass
for frag in ['js/update.js','js/main.js','Relinker']:
 if frag not in html: errors.append('index.html sem '+frag)
ver=open(os.path.join(ROOT,'VERSION'),encoding='utf-8').read().strip() if os.path.exists(os.path.join(ROOT,'VERSION')) else ''
man=open(os.path.join(ROOT,'extension/CSXS/manifest.xml'),encoding='utf-8').read() if os.path.exists(os.path.join(ROOT,'extension/CSXS/manifest.xml')) else ''
if ver and ver not in man: errors.append('VERSION nao confere com manifest')
if errors:
 print('FALHOU')
 for e in errors: print('-',e)
 sys.exit(1)
print('OK: verificacao estatica passou')
