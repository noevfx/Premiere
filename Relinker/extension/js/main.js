/* Relinker 1.0.0 - interface e orquestrador CEP nao bloqueante */
(function(){
'use strict';

var req=(typeof require==='function')?require:(window.cep_node&&window.cep_node.require);
var cp=null,path=null,fs=null,hasNode=false;
if(req){
  try{cp=req('child_process');path=req('path');fs=req('fs');hasNode=!!(cp&&path&&fs)}catch(e0){hasNode=false}
}

var $=function(id){return document.getElementById(id)};

/*
  Maquina de estados principal:
  boot -> idle -> scanning -> working -> complete
                     \----------> complete (quando tudo vira pendencia)
  error pode sair de qualquer estado; scanning/working podem ser retomados pelo usuario.
  Pausa de relink e pausa da fila de downloads sao flags ortogonais, para nao misturar
  controle do usuario com o estado real do processo.
*/
var machine='boot';
var TRANSITIONS={
  boot:{idle:1,error:1},
  idle:{scanning:1,error:1,boot:1},
  scanning:{working:1,complete:1,error:1,idle:1},
  working:{complete:1,error:1,scanning:1},
  complete:{scanning:1,working:1,idle:1,error:1},
  error:{scanning:1,idle:1,boot:1,error:1}
};

var items={},order=[],needs={},knownRoots=[];
var projectsSeen={};
var scanScope='all';
var scan={active:false,phase:'idle',kind:'initial',id:'',files:0,dirs:0,roots:0,processed:0,total:0,root:''};
var downloads={groups:{},groupOrder:[],queue:[],jobToGroup:{},activeJobs:{},batchActive:false,pauseRequested:false,seq:1,batch:0};
var relink={queue:[],busy:false,activeId:null,paused:false};
var playback={moving:false,known:false,checkedAt:0,polling:false,deferLogged:false,checking:false,waiting:[],unprotected:false};
var dirtyProjects={};
var saveState={enabled:false,doneForCycle:false};
var helper={proc:null,starting:false,ready:false,pending:[],using:'',manualStop:false,lastError:'',capabilities:{}};
var hostQueue=[],hostBusy=false;
var renderTimer=null,downloadPumpTimer=null;
var versions={queue:0,needs:0};
var uiCache={queue:-1,needs:-1};
var needsDisplayLimit=60;
var MAX_LOG_LINES=240;
var MAX_RENDER_NEEDS=60;
var DOWNLOAD_BATCH_SIZE=2;

function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function objLen(o){var n=0,k;for(k in o)if(Object.prototype.hasOwnProperty.call(o,k))n++;return n}
function idxOf(arr,v){for(var i=0;i<arr.length;i++)if(arr[i]===v)return i;return-1}
function basename(p){var a=String(p||'').replace(/\//g,'\\').split('\\');return a[a.length-1]||String(p||'')}
function fmtBytes(n){n=Number(n)||0;if(n<0)n=0;var u=['B','KB','MB','GB','TB'],i=0;while(n>=1024&&i<u.length-1){n/=1024;i++}return(n>=10||i===0?n.toFixed(0):n.toFixed(1))+' '+u[i]}
function fmtSpeed(n){return n?'~'+fmtBytes(n)+'/s':'--'}
function fmtMaybeBytes(n){return Number(n)>0?fmtBytes(n):'--'}
function fmtDuration(sec){if(!isFinite(sec)||sec<0)return'';sec=Math.round(sec);if(sec<60)return sec+'s';var m=Math.floor(sec/60),s=sec%60;if(m<60)return m+'min '+s+'s';var h=Math.floor(m/60);m%=60;return h+'h '+m+'min'}
function clampPct(n){if(!isFinite(n)||n<0)return 0;if(n>100)return 100;return n}
function stripLongPrefix(s){
  if(s.substr(0,8).toLowerCase()==='\\\\?\\unc\\')return '\\\\'+s.substring(8);
  if(s.substr(0,4).toLowerCase()==='\\\\?\\')return s.substring(4);
  return s;
}
function pathKey(p){var s=stripLongPrefix(String(p||'').replace(/\//g,'\\'));if(s.normalize)s=s.normalize('NFC');return s.toLowerCase()}
function nowMs(){return(new Date()).getTime()}
function bumpQueue(){versions.queue++}
function bumpNeeds(){versions.needs++}

function log(msg,level){
  var box=$('log');
  if(!box)return;
  var row=document.createElement('div');
  row.className='logline '+(level||'');
  row.textContent=new Date().toLocaleTimeString()+'  '+msg;
  box.appendChild(row);
  while(box.childNodes.length>MAX_LOG_LINES)box.removeChild(box.firstChild);
  box.scrollTop=box.scrollHeight;
}

function transition(to,reason){
  if(machine===to)return true;
  if(!TRANSITIONS[machine]||!TRANSITIONS[machine][to]){
    log('Transicao de estado ignorada: '+machine+' -> '+to+(reason?' ('+reason+')':''),'lwarn');
    return false;
  }
  machine=to;
  scheduleRender(true);
  return true;
}

function scheduleRender(immediate){
  if(renderTimer)return;
  renderTimer=setTimeout(function(){
    renderTimer=null;
    render();
  },immediate?0:70);
}

/* ---------- helper Python: child_process + JSON Lines ---------- */

function extensionDir(){
  // Ordem de confianca: API oficial do CEP -> teste de existencia do core ->
  // fallbacks de __dirname/location. Em producao o layout e
  // %APPDATA%/Adobe/CEP/extensions/com.noevfx.relinker/{core,jsx,js,python}.
  var candidates=[];
  try{
    if(window.__adobe_cep__&&typeof window.__adobe_cep__.getSystemPath==='function'){
      var official=window.__adobe_cep__.getSystemPath('extension');
      if(official)candidates.push(String(official));
    }
  }catch(e0){}
  if(typeof __dirname!=='undefined'){
    candidates.push(__dirname);
    candidates.push(path.join(__dirname,'..'));
  }
  var p=decodeURIComponent(window.location.pathname||'');
  if(/^\/[A-Za-z]:/.test(p))p=p.slice(1);
  candidates.push(path.dirname(p));
  for(var i=0;i<candidates.length;i++){
    try{
      if(candidates[i]&&fs&&fs.existsSync(path.join(candidates[i],'core','relinker_core.py')))return candidates[i];
    }catch(e){}
  }
  for(var j=0;j<candidates.length;j++)if(candidates[j])return candidates[j];
  return path.dirname(p);
}

function startHelper(){
  if(helper.proc||helper.starting)return;
  if(!hasNode){
    helperFatal('Node.js do CEP indisponivel; nao foi possivel iniciar o helper Python');
    return;
  }
  var core=path.join(extensionDir(),'core','relinker_core.py');
  if(!fs.existsSync(core)){
    helperFatal('helper Python nao encontrado em '+core);
    return;
  }
  helper.starting=true;
  helper.ready=false;
  helper.manualStop=false;
  helper.lastError='';
  log('Pasta da extensao: '+extensionDir(),'lmute');
  var embedded=path.join(extensionDir(),'python','python.exe');
  var embeddedExists=fs.existsSync(embedded);
  var tries=[];
  if(embeddedExists)tries.push({cmd:embedded,args:['-u',core]});
  tries.push({cmd:'python',args:[core]});
  tries.push({cmd:'py',args:['-3',core]});
  var tix=0;
  var spawnTry=function(){
    if(tix>=tries.length){
      helper.starting=false;
      helperFatal('nenhum interpretador Python respondeu (tentado: '+(embeddedExists?'embutido, ':'')+'python, py -3)');
      return;
    }
    var t=tries[tix++],p=null;
    try{
      p=cp.spawn(t.cmd,t.args,{stdio:['pipe','pipe','pipe']});
    }catch(e){
      log('Falha ao iniciar '+t.cmd+': '+e.message,'lwarn');
      setTimeout(spawnTry,0);
      return;
    }
    wireHelper(p,t,function(){return tix<tries.length},spawnTry);
  };
  spawnTry();
}

function wireHelper(p,t,canFallback,spawnTry){
  helper.proc=p;
  helper.using=t.cmd;
  var outBuf='',errBuf='',ended=false;
  function finish(code){
    if(ended)return;
    ended=true;
    if(helper.proc!==p)return;
    helper.proc=null;
    var wasReady=helper.ready;
    helper.ready=false;
    helper.starting=false;
    if(helper.manualStop)return;
    if(!wasReady&&canFallback()){
      log(t.cmd+' encerrou antes de ficar pronto; tentando proximo interpretador','lwarn');
      spawnTry();
      return;
    }
    helperFatal('helper Python encerrou'+(code!=null?' com codigo '+code:''));
  }
  p.stdout.on('data',function(d){
    outBuf+=d.toString('utf8');
    var lines=outBuf.split(/\r?\n/);
    outBuf=lines.pop();
    for(var i=0;i<lines.length;i++)onHelperLine(lines[i]);
  });
  p.stderr.on('data',function(d){
    errBuf+=d.toString('utf8');
    var lines=errBuf.split(/\r?\n/);
    errBuf=lines.pop();
    for(var i=0;i<lines.length;i++)if(lines[i])log('helper: '+lines[i].slice(0,500),'lerr');
  });
  p.on('error',function(e){
    if(helper.proc===p)helper.proc=null;
    if(!helper.ready&&canFallback()){
      log(t.cmd+' nao iniciou ('+(e.code||e.message)+'); tentando proximo interpretador','lwarn');
      spawnTry();
      return;
    }
    helper.starting=false;
    helperFatal('falha ao iniciar helper Python: '+(e.message||e));
  });
  p.on('close',finish);
  p.on('exit',finish);
}

function writeCmd(cmd){
  if(!helper.proc||!helper.proc.stdin){
    helper.pending.push(cmd);
    return true;
  }
  try{
    helper.proc.stdin.write(JSON.stringify(cmd)+'\n','utf8');
    return true;
  }catch(e){
    log('Falha ao enviar comando ao helper: '+e.message,'lerr');
    return false;
  }
}

function sendCmd(cmd){
  if(!hasNode)return false;
  if(!helper.proc&&!helper.starting)startHelper();
  if(!helper.ready){
    helper.pending.push(cmd);
    return true;
  }
  return writeCmd(cmd);
}

function flushHelperCommands(){
  var q=helper.pending.slice(0);
  helper.pending=[];
  for(var i=0;i<q.length;i++)if(!writeCmd(q[i]))helper.pending.push(q[i]);
}

function helperFatal(msg){
  helper.lastError=msg;
  helper.ready=false;
  helper.starting=false;
  scan.active=false;
  failActiveDownloads('helper encerrou durante o download');
  downloads.batchActive=false;
  transition('error','helper');
  log(msg,'lerr');
  scheduleRender(true);
}

function onHelperLine(line){
  if(!line||!line.replace(/\s/g,''))return;
  var e;
  try{e=JSON.parse(line)}catch(err){
    log('helper enviou linha fora de JSON: '+line.slice(0,180),'lwarn');
    return;
  }
  if(!e||!e.type)return;
  var scanEventType=e.type.indexOf('scan-')===0||e.type.indexOf('match-')===0||e.type.indexOf('root-')===0;
  if(scanEventType&&e.scanId&&String(e.scanId)!==scan.id)return;
  if(e.type==='ready'){
    helper.ready=true;
    helper.starting=false;
    helper.capabilities={protocolVersion:e.protocolVersion||'',coreVersion:e.coreVersion||'',commands:[],hydrationConcurrency:0};
    log('Helper Python pronto ('+(helper.using||'python')+')','lok');
    writeCmd({cmd:'capabilities'});
    flushHelperCommands();
    writeCmd({cmd:'roots'});
    if(machine==='boot')transition('idle','helper pronto');
  }else if(e.type==='capabilities'){
    helper.capabilities=e;
    if(e.hydrationConcurrency)log('Helper com concorrencia de download: '+e.hydrationConcurrency,'lmute');
  }else if(e.type==='pong'){
    log('helper respondeu ao ping','lmute');
  }else if(e.type==='roots'){
    knownRoots=e.roots||[];
    if(knownRoots.length)log('Raizes de nuvem detectadas: '+knownRoots.length,'lmute');
  }else if(e.type==='scan-accepted'){
    scan.phase='accepted';
    scan.total=e.items||scan.total;
  }else if(e.type==='scan-started'){
    scan.phase='scan';
    scan.roots=e.roots||0;
    scan.files=0;
    scan.dirs=0;
    scan.processed=0;
  }else if(e.type==='scan-cancelled'){
    scan.phase='cancelled';
    scanFailed(new Error('varredura cancelada pelo helper'));
  }else if(e.type==='root-start'){
    scan.root=e.root||'';
  }else if(e.type==='scan-progress'){
    scan.files=e.files||scan.files;
    scan.dirs=e.dirs||scan.dirs;
  }else if(e.type==='root-done'){
    scan.files=e.files||scan.files;
    scan.dirs=e.dirs||scan.dirs;
    log('Indice concluido em '+(e.provider||e.root||'raiz')+': '+(e.files||0)+' arquivos','lmute');
  }else if(e.type==='scan-complete'){
    scan.phase='matching';
    scan.files=e.files||scan.files;
    scan.dirs=e.dirs||scan.dirs;
  }else if(e.type==='match-started'){
    scan.phase='matching';
    scan.processed=0;
    scan.total=e.total||scan.total;
  }else if(e.type==='match-progress'){
    scan.processed=e.done||scan.processed;
  }else if(e.type==='match-found'||e.type==='match-ambiguous'||e.type==='match-missing'||e.type==='match-manual'){
    scan.processed++;
  }else if(e.type==='match-complete'){
    onMatchComplete(e.items||[]);
  }else if(e.type==='hydrate-accepted'||e.type==='hydrate-enqueued'){
    if(e.accepted===0)log('Helper recusou o lote de downloads','lwarn');
  }else if(e.type==='hydrate-rejected'){
    downloads.batchActive=false;
    log('Lote de downloads rejeitado pelo helper: '+(e.reason||'sem detalhe'),'lerr');
    pumpDownloads();
    finishMaybe();
  }else if(e.type==='download-started'){
    onDownloadStarted(e);
  }else if(e.type==='download-progress'){
    onDownloadProgress(e);
  }else if(e.type==='download-complete'){
    onDownloadComplete(e);
  }else if(e.type==='download-failed'){
    onDownloadFailed(e);
  }else if(e.type==='download-cancelled'){
    e.error=e.error||e.reason||'download cancelado';
    onDownloadFailed(e);
  }else if(e.type==='download-cancel-requested'){
    log('Cancelamento solicitado para download ativo; o arquivo em curso pode terminar','lwarn');
  }else if(e.type==='hydrate-complete'){
    downloads.batchActive=false;
    pumpDownloads();
    finishMaybe();
  }else if(e.type==='cancelled'){
    log('helper confirmou cancelamento','lwarn');
  }else if(e.type==='error'){
    log('helper: '+(e.error||'erro sem detalhe'),'lerr');
    var scanError=scan.active&&((e.scanId&&String(e.scanId)===scan.id)||e.code==='scanmatch-failed'||e.code==='scan-busy'||e.command==='scanmatch'||(!e.code&&!e.command));
    if(scanError)scanFailed(new Error(e.error||'erro do helper durante a varredura'));
    if(!scanError&&(downloads.batchActive||objLen(downloads.activeJobs))&&(e.command==='hydrate'||e.code==='command-failed'||!e.code)){
      failActiveDownloads(e.error||'erro do helper durante o download');
      downloads.batchActive=false;
      pumpDownloads();
      finishMaybe();
    }
  }
  scheduleRender(false);
}

function stopHelper(){
  helper.manualStop=true;
  if(!helper.proc)return;
  try{helper.proc.stdin.write(JSON.stringify({cmd:'shutdown'})+'\n','utf8')}catch(e){}
  try{helper.proc.kill()}catch(e2){}
  helper.proc=null;
  helper.ready=false;
}

/* ---------- Premiere: evalScript assincrono, serializado e unitario ---------- */

function hostEval(script,label){
  return new Promise(function(resolve,reject){
    hostQueue.push({script:script,label:label||'operacao Premiere',resolve:resolve,reject:reject});
    pumpHost();
  });
}

function pumpHost(){
  if(hostBusy||!hostQueue.length)return;
  var job=hostQueue.shift();
  if(!window.__adobe_cep__||!window.__adobe_cep__.evalScript){
    job.reject(new Error('bridge evalScript do CEP indisponivel'));
    setTimeout(pumpHost,0);
    return;
  }
  hostBusy=true;
  var wMs=job.label.indexOf('playback')>=0?12000:180000;
  var wTimedOut=false;
  var wTimer=setTimeout(function(){
    wTimedOut=true;
    hostBusy=false;
    log('Premiere nao respondeu em '+job.label+' ('+Math.round(wMs/1000)+'s) — verifique se ha janela modal aberta no Premiere','lerr');
    job.reject(new Error('timeout aguardando o Premiere em '+job.label));
    setTimeout(pumpHost,25);
  },wMs);
  try{
    window.__adobe_cep__.evalScript(job.script,function(result){
      if(wTimedOut)return;
      clearTimeout(wTimer);
      var err=null,data=null;
      if(result==='EvalScript error.'||result==null){
        err=new Error('Premiere recusou '+job.label);
      }else{
        try{data=JSON.parse(result)}catch(e){err=new Error('resposta invalida do Premiere em '+job.label)}
      }
      hostBusy=false;
      if(err)job.reject(err);else job.resolve(data);
      setTimeout(pumpHost,25);
    });
  }catch(e){
    if(!wTimedOut)clearTimeout(wTimer);
    hostBusy=false;
    job.reject(e);
    setTimeout(pumpHost,25);
  }
}

/* ---------- estado dos itens ---------- */

function resetRun(){
  items={};
  order=[];
  needs={};
  downloads.groups={};
  downloads.groupOrder=[];
  downloads.queue=[];
  downloads.jobToGroup={};
  downloads.activeJobs={};
  downloads.batchActive=false;
  downloads.pauseRequested=false;
  downloads.seq=1;
  downloads.batch=0;
  relink.queue=[];
  relink.busy=false;
  relink.activeId=null;
  relink.paused=false;
  scan={active:false,phase:'idle',kind:'initial',id:'',files:0,dirs:0,roots:0,processed:0,total:0,root:''};
  needsDisplayLimit=MAX_RENDER_NEEDS;
  bumpQueue();
  bumpNeeds();
}

function adoptScanItems(list){
  items={};
  order=[];
  projectsSeen={};
  for(var i=0;i<list.length;i++){
    var raw=list[i]||{};
    if(!raw.id)continue;
    var pk=String(raw.projectKey||'');
    var nodeId=String(raw.id);
    var composite=(pk?pk+'|':'')+nodeId;
    if(raw.projectName)projectsSeen[pk||'active']={key:pk,name:raw.projectName,path:raw.projectPath||''};
    var it={
      id:composite,
      nodeId:nodeId,
      projectKey:pk,
      projectName:raw.projectName||'',
      projectPath:raw.projectPath||'',
      name:raw.name||raw.id||'sem nome',
      path:raw.path||'',
      bin:raw.bin||'',
      offline:raw.offline!==false,
      canChange:raw.canChange!==false,
      status:'detected',
      match:'',
      confidence:'',
      target:'',
      size:0,
      state:'unknown',
      provider:'',
      candidates:[],
      error:'',
      failureKind:'',
      downloadKey:'',
      finalPath:'',
      manualChoice:false
    };
    items[it.id]=it;
    order.push(it.id);
  }
  bumpNeeds();
  bumpQueue();
}

function serializeForScan(ids){
  var out=[];
  for(var i=0;i<ids.length;i++){
    var it=items[ids[i]];
    if(!it)continue;
    out.push({id:it.id,name:it.name,path:it.path,bin:it.bin,offline:it.offline,canChange:it.canChange});
  }
  return out;
}

function startProjectScan(){
  if(machine==='scanning'||machine==='working'||scan.active){
    log('Ja existe um processo em andamento; aguarde o fim antes de reescanear','lwarn');
    return;
  }
  if(!helper.proc&&!helper.starting)startHelper();
  resetRun();
  if(!transition('scanning','inicio da varredura'))return;
  var scanFn=scanScope==='all'?'relinkerScanAll()':'relinkerScan()';
  log(scanScope==='all'?'Lendo todos os projetos abertos do Premiere':'Lendo projeto ativo do Premiere','lmute');
  hostEval(scanFn,'leitura do projeto').then(function(r){
    if(machine!=='scanning')return;
    if(!r||r.error){
      scanFailed(new Error((r&&r.error)||'resposta vazia do Premiere'));
      return;
    }
    adoptScanItems(r.items||[]);
    log(order.length+' itens offline com caminho de midia','lmute');
    var pkCount=objLen(projectsSeen);
    if(pkCount>1){
      var perProject={};
      for(var pi=0;pi<order.length;pi++){
        var pit=items[order[pi]];
        var pn=(pit&&pit.projectName)||'projeto';
        perProject[pn]=(perProject[pn]||0)+1;
      }
      var parts=[];
      for(var pn2 in perProject)if(Object.prototype.hasOwnProperty.call(perProject,pn2))parts.push(pn2+': '+perProject[pn2]);
      log(pkCount+' projetos abertos — '+parts.join(' · '),'lmute');
    }
    if(!order.length){
      transition('complete','sem midia offline');
      log('Nenhuma midia offline encontrada no projeto','lok');
      scheduleRender(true);
      return;
    }
    if(!sendScanMatch(order,'initial',null))scanFailed(new Error('nao foi possivel enviar a varredura ao helper'));
  },scanFailed);
}

function restorePendingAfterScan(ids){
  for(var i=0;i<ids.length;i++){
    var it=items[ids[i]],n=needs[ids[i]];
    if(it&&n&&it.status==='searching')it.status=n.kind==='choice'?'choice':(n.kind==='unsupported'?'unsupported':'missing');
  }
}

function scanFailed(e){
  var incremental=scan.kind==='incremental';
  scan.active=false;
  if(incremental){
    restorePendingAfterScan(order);
    if(machine==='scanning'){
      if(hasAutomaticWork())transition('working','trabalho manual em andamento');
      else transition('complete','varredura incremental falhou');
    }
    log('Falha na busca incremental; pendencias anteriores foram preservadas: '+(e&&e.message?e.message:e),'lwarn');
    finishMaybe();
  }else{
    transition('error','falha na varredura');
    log('Falha na varredura: '+(e&&e.message?e.message:e),'lerr');
  }
  scheduleRender(true);
}

function sendScanMatch(ids,kind,roots){
  var payload=serializeForScan(ids);
  if(!payload.length)return false;
  scan.active=true;
  scan.phase='queued';
  scan.kind=kind;
  scan.id='scan-'+nowMs()+'-'+Math.floor(Math.random()*9999);
  scan.files=0;
  scan.dirs=0;
  scan.processed=0;
  scan.total=payload.length;
  for(var i=0;i<ids.length;i++)if(items[ids[i]]&&items[ids[i]].status!=='done')items[ids[i]].status='searching';
  var msg={cmd:'scanmatch',jobId:scan.id,scanId:scan.id,items:payload,options:{incremental:kind==='incremental'}};
  if(roots&&roots.length)msg.roots=roots;
  var ok=sendCmd(msg);
  if(!ok)scan.active=false;
  scheduleRender(true);
  return ok;
}

function normalizeCandidates(list){
  var out=[];
  if(!list||!list.length)return out;
  for(var i=0;i<list.length;i++){
    var c=list[i];
    if(typeof c==='string')out.push({path:c,size:0,provider:'',score:0,state:'unknown'});
    else if(c&&c.path)out.push({path:c.path,size:c.size||0,provider:c.provider||'',score:c.score||0,state:c.state||'unknown'});
  }
  return out;
}

function onMatchComplete(list){
  var autoCount=0,choiceCount=0,missingCount=0,unsupportedCount=0;
  scan.phase='matching';
  for(var i=0;i<list.length;i++){
    var before=items[list[i]&&list[i].id]?items[list[i].id].status:'';
    planItem(list[i]);
    var it=items[list[i]&&list[i].id];
    if(!it)continue;
    if(it.status==='choice')choiceCount++;
    else if(it.status==='missing')missingCount++;
    else if(it.status==='unsupported')unsupportedCount++;
    else if(it.status!==before)autoCount++;
  }
  scan.active=false;
  scan.phase='done';
  log('Comparacao concluida: '+autoCount+' automaticos, '+choiceCount+' ambiguos, '+missingCount+' sem candidato'+(unsupportedCount?', '+unsupportedCount+' sem permissao de relink':''),choiceCount||missingCount?'lwarn':'lmute');
  if(machine==='scanning'){
    if(hasAutomaticWork())transition('working','trabalho automatico encontrado');
    else{
      transition('complete','sem trabalho automatico');
      logCompletion();
    }
  }
  pumpDownloads();
  pumpRelink();
  finishMaybe();
  scheduleRender(true);
}

function planItem(raw){
  if(!raw||!raw.id)return;
  var it=items[raw.id];
  if(!it)return;
  if(it.manualChoice)return;
  it.match=raw.match||'';
  it.confidence=raw.confidence||'';
  it.target=raw.target||'';
  it.size=raw.size||0;
  it.state=raw.state||'unknown';
  it.provider=raw.provider||'';
  it.candidates=normalizeCandidates((raw.candidateDetails&&raw.candidateDetails.length)?raw.candidateDetails:raw.candidates);
  it.error='';
  it.failureKind='';
  if(raw.canChange===false)it.canChange=false;
  if(it.canChange===false||raw.match==='unsupported'){
    var samePath=raw.target&&it.path&&pathKey(raw.target)===pathKey(it.path);
    if(raw.target&&samePath){
      it.hydrateOnly=true;
      clearNeed(it.id);
      log(it.name+': item gerenciado pelo Premiere (sem troca de caminho) — o arquivo sera apenas restaurado no local original','lmute');
      prepareTarget(it);
      return;
    }
    it.status='unsupported';
    setNeed(it.id,'unsupported','item gerenciado pelo Premiere (template/mogrt) — restaure o arquivo no caminho original ou reimporte o template',[]);
    return;
  }
  if(raw.match==='missing'||!raw.target){
    it.status='missing';
    setNeed(it.id,'missing','nenhum arquivo com esse nome foi encontrado nas fontes escaneadas',[]);
    return;
  }
  if(raw.confidence!=='high'){
    it.status='choice';
    setNeed(it.id,'choice','varios candidatos parecidos; escolha um para continuar',it.candidates);
    return;
  }
  clearNeed(it.id);
  prepareTarget(it);
}

function setNeed(id,kind,reason,candidates){
  var it=items[id]||{};
  needs[id]={id:id,kind:kind,reason:reason,candidates:candidates||[],name:it.name||id,oldPath:it.path||'',since:nowMs()};
  bumpNeeds();
}

function clearNeed(id){
  if(needs[id]){
    delete needs[id];
    bumpNeeds();
  }
}

function needsHydration(state){
  state=String(state||'unknown').toLowerCase();
  return state==='cloud'||state==='unknown'||state==='online'||state==='online-only'||state==='placeholder';
}

function prepareTarget(it){
  if(!it||!it.target)return;
  if(needsHydration(it.state))enqueueDownload(it);
  else queueRelink(it.id);
}

function useCandidate(id,index){
  var n=needs[id],it=items[id];
  if(!n||!it)return;
  index=parseInt(index,10);
  var c=n.candidates[index];
  if(!c)return;
  clearNeed(id);
  it.target=c.path;
  it.size=c.size||0;
  it.provider=c.provider||'';
  it.state=c.state||'unknown';
  it.match='manual';
  it.confidence='high';
  it.manualChoice=true;
  it.error='';
  it.failureKind='';
  log('Candidato escolhido para '+it.name+': '+c.path,'lok');
  prepareTarget(it);
  finishMaybe();
  scheduleRender(true);
}

/* ---------- downloads deduplicados por target path ---------- */

function schedulePumpDownloads(){
  if(downloadPumpTimer)return;
  downloadPumpTimer=setTimeout(function(){
    downloadPumpTimer=null;
    pumpDownloads();
  },0);
}

function groupLabel(g){
  var first=g.ids.length?items[g.ids[0]]:null;
  var name=first?first.name:basename(g.path);
  if(g.ids.length>1)name+=' +'+(g.ids.length-1)+' itens';
  return name;
}

function enqueueDownload(it){
  var key=pathKey(it.target),g=downloads.groups[key];
  if(!g){
    g={key:key,path:it.target,ids:[],status:'queued',size:it.size||0,total:it.size||0,done:0,percent:null,speed:0,provider:it.provider||'',error:'',jobKey:'',lastDone:0,lastTime:0,startedAt:0};
    downloads.groups[key]=g;
    downloads.groupOrder.push(key);
    downloads.queue.push(key);
  }
  if(idxOf(g.ids,it.id)<0)g.ids.push(it.id);
  if(!g.size&&it.size)g.size=g.total=it.size;
  if(!g.provider&&it.provider)g.provider=it.provider;
  it.downloadKey=key;
  if(g.status==='done'){
    it.status='downloadDone';
    queueRelink(it.id);
    return;
  }
  if(g.status==='failed'){
    resetDownloadGroup(g);
    log('Download anteriormente falho recolocado na fila: '+basename(g.path),'lwarn');
  }
  it.status=g.status==='active'?'downloadActive':'downloadQueued';
  bumpQueue();
  ensureWorkingForManualWork();
  schedulePumpDownloads();
}

function resetDownloadGroup(g){
  g.status='queued';
  g.done=0;
  g.percent=null;
  g.speed=0;
  g.error='';
  g.jobKey='';
  g.lastDone=0;
  g.lastTime=0;
  g.startedAt=0;
  if(idxOf(downloads.queue,g.key)<0)downloads.queue.push(g.key);
  for(var i=0;i<g.ids.length;i++)if(items[g.ids[i]])items[g.ids[i]].status='downloadQueued';
  bumpQueue();
}

function downloadConcurrency(){
  var n=Number(helper.capabilities&&helper.capabilities.hydrationConcurrency)||DOWNLOAD_BATCH_SIZE;
  if(n<1)n=DOWNLOAD_BATCH_SIZE;
  return Math.min(4,Math.floor(n));
}

function pumpDownloads(){
  if(downloads.pauseRequested||downloads.batchActive)return;
  var batch=[],keys=[],limit=downloadConcurrency();
  while(downloads.queue.length&&batch.length<limit){
    var key=downloads.queue.shift();
    var g=downloads.groups[key];
    if(!g||g.status!=='queued')continue;
    var jobKey='dl'+(downloads.seq++);
    g.status='active';
    g.jobKey=jobKey;
    g.startedAt=nowMs();
    g.lastTime=0;
    g.lastDone=0;
    g.error='';
    downloads.jobToGroup[jobKey]=key;
    downloads.activeJobs[jobKey]=key;
    keys.push(key);
    batch.push({id:jobKey,key:jobKey,path:g.path,size:g.size||g.total||0,provider:g.provider||'',state:'cloud'});
    for(var i=0;i<g.ids.length;i++)if(items[g.ids[i]])items[g.ids[i]].status='downloadActive';
  }
  bumpQueue();
  if(!batch.length){
    finishMaybe();
    return;
  }
  downloads.batch++;
  downloads.batchActive=true;
  var batchId=scan.id+'-h'+downloads.batch;
  var ok=sendCmd({cmd:'hydrate',jobId:batchId,batchId:batchId,jobs:batch,concurrency:limit});
  if(!ok){
    downloads.batchActive=false;
    for(var j=0;j<keys.length;j++)resetDownloadGroup(downloads.groups[keys[j]]);
    log('Nao foi possivel enviar o lote de downloads ao helper','lerr');
  }else{
    log('Lote de downloads enviado: '+batch.length+' arquivo(s)','lmute');
  }
  scheduleRender(true);
}

function groupFromEvent(e){
  var token=e.key||e.id||'';
  var key=downloads.jobToGroup[token];
  if(!key&&e.path)key=pathKey(e.path);
  return downloads.groups[key]||null;
}

function onDownloadStarted(e){
  var g=groupFromEvent(e);
  if(!g)return;
  g.status='active';
  g.total=e.total||g.total||g.size||0;
  g.provider=e.provider||g.provider;
  g.startedAt=g.startedAt||nowMs();
  for(var i=0;i<g.ids.length;i++)if(items[g.ids[i]])items[g.ids[i]].status='downloadActive';
}

function onDownloadProgress(e){
  var g=groupFromEvent(e);
  if(!g)return;
  var t=nowMs(),done=Number(e.done)||0,total=Number(e.total)||g.total||0;
  if(e.progressMode==='indeterminate'||e.basis==='event'){
    g.percent=null;
  }else if(total>0){
    g.percent=clampPct((e.percent!=null?Number(e.percent):(done*100/total)));
  }
  var bps=Number(e.bytesPerSecond)||0;
  if(bps>0){
    g.speed=bps;
  }else if(g.lastTime&&done>g.lastDone&&t>g.lastTime){
    var inst=(done-g.lastDone)*1000/(t-g.lastTime);
    if(isFinite(inst)&&inst>0)g.speed=g.speed?(g.speed*.65+inst*.35):inst;
  }
  g.done=done;
  g.total=total;
  g.lastDone=done;
  g.lastTime=t;
}

var dlAvgSpeed=0;
var dlEstimLogged=false;

function onDownloadComplete(e){
  var g=groupFromEvent(e);
  if(!g)return;
  if(g.startedAt&&g.total>0){
    var el=(nowMs()-g.startedAt)/1000;
    if(el>1){
      var thr=g.total/el;
      if(isFinite(thr)&&thr>0)dlAvgSpeed=dlAvgSpeed?(dlAvgSpeed*.6+thr*.4):thr;
    }
  }
  g.status='done';
  g.done=e.done!=null?e.done:g.total;
  g.total=e.total||g.total;
  g.percent=100;
  clearActiveJob(g);
  log('Download concluido: '+basename(g.path)+(g.ids.length>1?' (compartilhado por '+g.ids.length+' itens)':''),'lok');
  for(var i=0;i<g.ids.length;i++){
    if(items[g.ids[i]]){
      items[g.ids[i]].status='downloadDone';
      queueRelink(g.ids[i]);
    }
  }
  pumpRelink();
  finishMaybe();
}

function onDownloadFailed(e){
  var g=groupFromEvent(e);
  if(!g)return;
  g.status='failed';
  g.error=e.error||'download incompleto';
  clearActiveJob(g);
  for(var i=0;i<g.ids.length;i++){
    var it=items[g.ids[i]];
    if(it){
      it.status='failed';
      it.failureKind='download';
      it.error=g.error;
    }
  }
  log('Falha no download de '+basename(g.path)+': '+g.error,'lerr');
  finishMaybe();
}

function clearActiveJob(g){
  if(g.jobKey){
    delete downloads.activeJobs[g.jobKey];
    delete downloads.jobToGroup[g.jobKey];
  }
}

function failActiveDownloads(reason){
  var any=false,k,key,g,i;
  for(k in downloads.activeJobs){
    if(!Object.prototype.hasOwnProperty.call(downloads.activeJobs,k))continue;
    key=downloads.activeJobs[k];
    g=downloads.groups[key];
    if(g&&g.status==='active'){
      g.status='failed';
      g.error=reason;
      for(i=0;i<g.ids.length;i++)if(items[g.ids[i]]){
        items[g.ids[i]].status='failed';
        items[g.ids[i]].failureKind='download';
        items[g.ids[i]].error=reason;
      }
      any=true;
    }
    delete downloads.activeJobs[k];
    delete downloads.jobToGroup[k];
  }
  if(any)log(reason,'lerr');
}

/* ---------- fila de relink unitario ---------- */

function queueRelink(id){
  var it=items[id];
  if(!it||it.status==='done'||!it.target)return;
  if(relink.activeId!==id&&idxOf(relink.queue,id)<0){
    relink.queue.push(id);
    bumpQueue();
  }
  if(it.status!=='relinkActive')it.status='relinkQueued';
  ensureWorkingForManualWork();
  pumpRelink();
}

function pollPlayback(){
  if(playback.polling)return;
  playback.polling=true;
  var tick=function(){
    if(!relink.queue.length&&!relink.busy){
      playback.polling=false;
      playback.moving=false;
      playback.known=false;
      return;
    }
    hostEval('relinkerPlayhead()','leitura de playback').then(function(r){
      playback.checkedAt=nowMs();
      if(r&&(r.movingKnown||r.moving===true||r.moving===false)&&r.movingKnown){
        playback.moving=r.moving===true;
        playback.known=true;
      }else if(r&&r.positionChangeKnown){
        playback.moving=r.positionChangedSinceLastCall===true;
        playback.known=true;
      }else{
        playback.known=false;
      }
    },function(){playback.known=false});
    setTimeout(tick,1500);
  };
  tick();
}

function ensurePlaybackFresh(cb){
  playback.waiting.push(cb);
  if(playback.checking)return;
  playback.checking=true;
  hostEval('relinkerPlayhead()','leitura de playback').then(function(r){
    playback.checkedAt=nowMs();
    if(r&&(r.movingKnown||r.moving===true||r.moving===false)&&r.movingKnown){
      playback.moving=r.moving===true;
      playback.known=true;
      playback.unprotected=false;
    }else if(r&&r.positionChangeKnown){
      playback.moving=r.positionChangedSinceLastCall===true;
      playback.known=true;
      playback.unprotected=false;
    }else{
      playback.known=false;
    }
    playback.checking=false;
    var ws=playback.waiting;playback.waiting=[];
    for(var wi=0;wi<ws.length;wi++)ws[wi]();
  },function(){
    playback.known=false;
    playback.checking=false;
    var ws2=playback.waiting;playback.waiting=[];
    for(var wi2=0;wi2<ws2.length;wi2++)ws2[wi2]();
  });
}

function pumpRelink(){
  if(relink.paused||relink.busy||!relink.queue.length)return;
  var fresh=playback.known&&(nowMs()-playback.checkedAt<2500);
  if(!fresh&&!playback.unprotected){
    ensurePlaybackFresh(function(){
      if(!playback.known){
        playback.unprotected=true;
        log('Estado de reproducao indisponivel no Premiere; relinks seguirao sem a protecao de playback','lwarn');
      }
      pumpRelink();
    });
    return;
  }
  if(playback.known&&playback.moving){
    // modo discreto: nunca interrompe a reproducao; tenta de novo em breve
    if(!playback.deferLogged){
      log('Reproducao em andamento no Premiere; relinks adiados ate o playhead parar','lmute');
      playback.deferLogged=true;
    }
    setTimeout(pumpRelink,1800);
    return;
  }
  if(relink.queue.length)pollPlayback();
  var id=relink.queue.shift();
  var it=items[id];
  bumpQueue();
  if(!it||it.status==='done'||!it.target){
    setTimeout(pumpRelink,0);
    return;
  }
  relink.busy=true;
  relink.activeId=id;
  playback.deferLogged=false;
  it.status='relinkActive';
  var script;
  if(it.hydrateOnly){
    script='relinkerRefreshMedia('+JSON.stringify(it.nodeId||id)+(it.projectKey?','+JSON.stringify(it.projectKey):'')+')';
  }else{
    var payload={id:it.nodeId||id,newPath:it.target};
    if(it.projectKey)payload.projectKey=it.projectKey;
    script='relinkerApply('+JSON.stringify(JSON.stringify(payload))+')';
  }
  hostEval(script,(it.hydrateOnly?'restauracao de ':'relink de ')+(it.name||id)).then(function(r){
    var pathMatches=!!(r&&r.now&&pathKey(r.now)===pathKey(it.target));
    if(it.hydrateOnly){
      var refreshed=!!(r&&r.refresh&&r.refresh.ok);
      if(!refreshed){
        it.status='failed';
        it.failureKind='relink';
        it.error=(r&&r.refresh&&r.refresh.error)||(r&&r.error)||'refreshMedia falhou ou esta indisponivel';
        log('Falha ao restaurar '+it.name+': '+it.error,'lerr');
        finishRelinkUnit();
        return;
      }
      log('Arquivo restaurado em '+it.name+'; aguardando o Premiere reconhecer...','lmute');
      verifyAfterDelay(it,id,2500);
      return;
    }
    if(r&&r.ok===true){
      it.status='done';
      it.error='';
      it.failureKind='';
      it.finalPath=r.now||it.target;
      dirtyProjects[it.projectKey||'']=true;
      log('Relinkado: '+it.name+(r.forced?' (forcado)':''),'lok');
      finishRelinkUnit();
      return;
    }
    if(r&&pathMatches&&(r.offline===true||r.offlineKnown===false)){
      log('Caminho trocado em '+it.name+', mas o Premiere ainda valida a midia; verificando novamente...','lmute');
      verifyAfterDelay(it,id,3000);
      return;
    }
    it.status='failed';
    it.failureKind='relink';
    it.error=(r&&r.error)||'Premiere recusou a troca de caminho';
    log('Falha de relink em '+it.name+': '+it.error,'lerr');
    finishRelinkUnit();
  },function(e){
    it.status='failed';
    it.failureKind='relink';
    it.error=e&&e.message?e.message:String(e);
    log('Falha de relink em '+it.name+': '+it.error,'lerr');
    finishRelinkUnit();
  });
  scheduleRender(true);
}

function verifyAfterDelay(it,id,ms){
  setTimeout(function(){
    var vs='relinkerVerify('+JSON.stringify(it.nodeId||id)+','+JSON.stringify(it.target)+(it.projectKey?','+JSON.stringify(it.projectKey):'')+')';
    hostEval(vs,'verificacao de '+(it.name||id)).then(function(v){
      if(v&&v.verified===true){
        it.status='done';
        it.error='';
        it.failureKind='';
        it.finalPath=v.mediaPath||it.target;
        dirtyProjects[it.projectKey||'']=true;
        log('Confirmado online no Premiere: '+it.name,'lok');
      }else{
        it.status='failed';
        it.failureKind='relink';
        it.error='o Premiere mantem a midia offline — verifique codec, arquivo incompleto ou template ausente';
        log('Falha de verificacao em '+it.name+': '+it.error,'lerr');
      }
      finishRelinkUnit();
    },function(e){
      it.status='failed';
      it.failureKind='relink';
      it.error=e&&e.message?e.message:String(e);
      log('Falha de verificacao em '+it.name+': '+it.error,'lerr');
      finishRelinkUnit();
    });
  },ms);
}

function finishRelinkUnit(){
  relink.busy=false;
  relink.activeId=null;
  setTimeout(function(){
    pumpRelink();
    finishMaybe();
    scheduleRender(true);
  },140);
}

function ensureWorkingForManualWork(){
  if(machine==='complete'||machine==='idle')transition('working','nova tarefa manual');
}

/* ---------- pendencias, retry e pasta adicional ---------- */

function retryFailures(){
  var relinkIds=[],groupKeys=[],it,id,key,g,i;
  for(i=0;i<order.length;i++){
    id=order[i];
    it=items[id];
    if(!it||it.status!=='failed')continue;
    if(it.failureKind==='download'&&it.downloadKey){
      if(idxOf(groupKeys,it.downloadKey)<0)groupKeys.push(it.downloadKey);
    }else{
      relinkIds.push(id);
    }
  }
  for(i=0;i<groupKeys.length;i++){
    key=groupKeys[i];
    g=downloads.groups[key];
    if(g&&g.status==='failed')resetDownloadGroup(g);
  }
  for(i=0;i<relinkIds.length;i++){
    it=items[relinkIds[i]];
    if(it){
      it.error='';
      it.failureKind='';
      queueRelink(it.id);
    }
  }
  var n=groupKeys.length+relinkIds.length;
  if(n){
    log('Repeticao solicitada para '+n+' origem(ns) de falha','lwarn');
    pumpDownloads();
    pumpRelink();
  }else{
    log('Nao ha falhas para repetir','lmute');
  }
  scheduleRender(true);
}

function unresolvedForIncremental(){
  var ids=[];
  for(var i=0;i<order.length;i++){
    var it=items[order[i]];
    if(!it)continue;
    if(needs[it.id]&&(it.status==='missing'||it.status==='choice'))ids.push(it.id);
  }
  return ids;
}

function addFolderAndScan(){
  if(scan.active){
    log('Uma varredura ja esta em andamento; aguarde antes de adicionar outra pasta','lwarn');
    return;
  }
  if(!window.cep||!window.cep.fs||!window.cep.fs.showOpenDialogEx){
    log('Selecao de pasta do CEP indisponivel','lerr');
    return;
  }
  var ids=unresolvedForIncremental();
  if(!ids.length){
    log('Nao ha pendencias de busca para uma varredura incremental','lmute');
    return;
  }
  var r=null;
  try{r=window.cep.fs.showOpenDialogEx(false,true,'Escolha uma pasta adicional para procurar midia','')}catch(e){r=null}
  if(!r||r.err||!r.data||!r.data[0])return;
  var root=String(r.data[0]);
  var rootObj={path:root,provider:'pasta adicionada',kind:'folder'};
  if(machine==='complete'||machine==='idle')transition('scanning','varredura incremental');
  log('Escaneando pasta adicional para '+ids.length+' pendencia(s): '+root,'lmute');
  if(!sendScanMatch(ids,'incremental',[rootObj]))scanFailed(new Error('nao foi possivel enviar a pasta adicional ao helper'));
}

/* ---------- progresso, pausa e fim ---------- */

function hasAutomaticWork(){
  return !!(relink.busy||relink.queue.length||downloads.queue.length||downloads.batchActive||objLen(downloads.activeJobs));
}

function finishMaybe(){
  if(machine!=='working')return;
  if(scan.active||hasAutomaticWork())return;
  transition('complete','trabalho automatico concluido');
  logCompletion();
  saveProjectsIfEnabled();
}

function saveProjectsIfEnabled(){
  if(!saveState.enabled||saveState.doneForCycle)return;
  var keys=[],k;
  for(k in dirtyProjects)if(dirtyProjects.hasOwnProperty(k))keys.push(k);
  if(!keys.length)return;
  saveState.doneForCycle=true;
  log('Salvando '+keys.length+' projeto(s) modificado(s)...','lmute');
  var chain=Promise.resolve();
  keys.forEach(function(key){
    chain=chain.then(function(){
      return hostEval('relinkerSaveProject('+JSON.stringify(key)+')','salvar projeto').then(function(r){
        if(r&&r.ok)log('Projeto salvo no disco','lok');
        else log('Falha ao salvar projeto: '+((r&&r.error)||'erro desconhecido'),'lerr');
      },function(e){
        log('Falha ao salvar projeto: '+(e&&e.message?e.message:String(e)),'lerr');
      });
    });
  });
}

function logCompletion(){
  var c=counts();
  if(c.pending)log('Processo automatico concluido; '+c.pending+' pendencia(s) continuam disponiveis sem bloquear o restante','lwarn');
  else if(c.failed)log('Processo automatico concluido com '+c.failed+' falha(s); use Repetir falhas','lwarn');
  else log('Processo concluido sem pendencias','lok');
}

function itemFlowProgress(it){
  if(!it)return 0;
  if(needs[it.id]||it.status==='done'||it.status==='failed'||it.status==='ignored')return 1;
  if(it.status==='downloadActive'){
    var g=downloads.groups[it.downloadKey];
    if(g&&g.percent!=null)return .15+.65*(clampPct(g.percent)/100);
    return .45;
  }
  if(it.status==='downloadQueued')return .15;
  if(it.status==='downloadDone')return .82;
  if(it.status==='relinkQueued')return .86;
  if(it.status==='relinkActive')return .94;
  if(it.status==='searching')return .08;
  return .04;
}

function counts(){
  var c={total:order.length,done:0,failed:0,pending:objLen(needs),downloadActive:0,downloadQueued:downloads.queue.length,relinkQueued:relink.queue.length,working:0,flow:0,activeFlow:0};
  for(var i=0;i<order.length;i++){
    var it=items[order[i]];
    if(!it)continue;
    c.flow+=itemFlowProgress(it);
    if(it.status==='done')c.done++;
    else if(it.status==='failed')c.failed++;
    else if(it.status==='downloadActive'||it.status==='downloadQueued'||it.status==='relinkActive'||it.status==='relinkQueued'||it.status==='searching')c.working++;
  }
  for(var k in downloads.groups)if(Object.prototype.hasOwnProperty.call(downloads.groups,k)&&downloads.groups[k].status==='active')c.downloadActive++;
  c.activeFlow=Math.max(0,c.flow-c.done-c.failed-c.pending);
  return c;
}

/* ---------- renderizacao ---------- */

function render(){
  var c=counts();
  $('nOff').textContent=c.total;
  $('nDone').textContent=c.done;
  $('nPend').textContent=c.pending;
  $('nFail').textContent=c.failed;
  $('nDl').textContent=c.downloadActive;
  $('nQueue').textContent=c.downloadQueued+c.relinkQueued;

  var donePct=c.total?c.done*100/c.total:0;
  var activePct=c.total?c.activeFlow*100/c.total:0;
  var pendPct=c.total?c.pending*100/c.total:0;
  var failPct=c.total?c.failed*100/c.total:0;
  var processPct=clampPct(donePct+activePct+pendPct+failPct);
  $('doneBar').style.width=clampPct(donePct)+'%';
  $('activeBar').style.width=clampPct(activePct)+'%';
  $('pendBar').style.width=clampPct(pendPct)+'%';
  $('failBar').style.width=clampPct(failPct)+'%';
  $('progressPct').textContent=Math.round(processPct)+'%';
  $('progressLabel').textContent=c.total?(c.done+' de '+c.total+' relinkados'):'Nenhum item analisado';
  $('allBarWrap').setAttribute('aria-valuenow',String(Math.round(processPct)));

  var stage=stageText(c);
  $('stage').textContent=stage;
  $('st').textContent=shortStage(stage);
  $('st').className='pill '+(machine==='error'?'err':(machine==='complete'?(c.pending||c.failed?'warn':'on'):(machine==='idle'?'':'on')));
  $('helperDot').className='dot '+(helper.ready?'on':(machine==='error'?'err':'warn'));
  $('scanInfo').textContent=scanInfoText();

  renderSteps(c);
  renderControls(c);
  renderNow(c);
  if(uiCache.queue!==versions.queue){
    renderQueue(c);
    uiCache.queue=versions.queue;
  }
  if(uiCache.needs!==versions.needs){
    renderNeeds(c);
    uiCache.needs=versions.needs;
  }
}

function stageText(c){
  if(machine==='boot')return helper.starting?'Iniciando helper Python...':'Preparando painel...';
  if(machine==='error')return helper.lastError||'Erro; verifique os logs';
  if(scan.active){
    if(scan.phase==='matching')return 'Comparando nomes, tamanhos e caminhos ('+scan.processed+'/'+scan.total+')...';
    if(scan.kind==='incremental')return 'Escaneando pasta adicional apenas para pendencias...';
    return 'Indexando nuvens e procurando midia...';
  }
  if(machine==='scanning')return 'Lendo projeto e preparando varredura...';
  if(machine==='working'){
    if(relink.paused&&relink.queue.length)return 'Relink pausado; downloads e pendencias continuam visiveis';
    if(downloads.pauseRequested&&(downloads.queue.length||downloads.batchActive))return 'Fila de downloads pausada; arquivos ativos terminam';
    if(c.downloadActive)return 'Baixando midia e relinkando o que ja esta pronto...';
    if(relink.activeId)return 'Relinkando item no Premiere...';
    return 'Processando filas...';
  }
  if(machine==='complete'){
    if(c.pending)return 'Concluido com pendencias nao bloqueantes';
    if(c.failed)return 'Concluido com falhas; voce pode repetir';
    return 'Concluido';
  }
  return 'Pronto';
}

function shortStage(s){
  if(s.length<=28)return s;
  return s.slice(0,27)+'…';
}

function scanInfoText(){
  if(scan.active){
    var base=scan.phase==='matching'?('comparando '+scan.processed+'/'+scan.total):'varrendo';
    if(scan.files||scan.dirs)return base+': '+scan.files+' arq. · '+scan.dirs+' pastas';
    return base+': '+scan.total+' item(ns)';
  }
  if(scan.files||scan.dirs)return scan.files+' arq. · '+scan.dirs+' pastas';
  if(knownRoots.length)return knownRoots.length+' fonte(s) de nuvem';
  return 'sem varredura';
}

function setStep(id,cls){
  var el=$(id);
  if(el)el.className='step'+(cls?' '+cls:'');
}

function renderSteps(c){
  var scanDone=order.length&&!scan.active&&(machine==='working'||machine==='complete');
  var dlActive=objLen(downloads.activeJobs)>0||downloads.queue.length>0;
  var dlDone=downloads.groupOrder.length>0&&!dlActive;
  var rlActive=relink.busy||relink.queue.length>0;
  var rlDone=c.done>0&&!rlActive;
  setStep('stepScan',scan.active||machine==='scanning'?'active':(scanDone?'done':''));
  setStep('stepDownload',dlActive?'active':(dlDone?'done':''));
  setStep('stepRelink',rlActive?'active':(rlDone?'done':''));
  setStep('stepDone',machine==='complete'?'done':'');
}

function renderControls(c){
  var busy=machine==='scanning'||machine==='working'||scan.active;
  $('go').disabled=machine==='boot'||busy;
  $('go').textContent=c.total?'Reescanear projeto':'Relinkar projeto';

  var runActive=machine==='scanning'||machine==='working'||scan.active;
  $('pauseRelink').disabled=!relink.paused&&!runActive&&!relink.busy&&!relink.queue.length;
  $('pauseRelink').textContent=relink.paused?'Retomar relink':'Pausar relink';
  $('pauseRelink').className='sec'+(relink.paused?' paused':'');

  $('pauseDownloads').disabled=!downloads.pauseRequested&&!runActive&&!downloads.batchActive&&!downloads.queue.length&&!objLen(downloads.activeJobs);
  $('pauseDownloads').textContent=downloads.pauseRequested?'Retomar downloads':'Pausar downloads';
  $('pauseDownloads').className='sec'+(downloads.pauseRequested?' paused':'');

  $('retry').disabled=!c.failed;
  $('addFolder').disabled=machine==='boot'||scan.active||!helper.ready||!c.total;
  $('hint').textContent=downloads.pauseRequested?'Fila de downloads pausada. Arquivos que ja estavam em curso serao concluidos antes da parada total.':'A pausa segura a fila; o protocolo atual nao pausa/retoma bytes de um arquivo ja ativo.';
}

function renderNow(c){
  var html='',active=0,k,g,it,pct,speed,eta,barClass,meta;
  for(var i=0;i<downloads.groupOrder.length;i++){
    k=downloads.groupOrder[i];
    g=downloads.groups[k];
    if(!g||g.status!=='active')continue;
    active++;
    pct=g.percent;
    speed=fmtSpeed(g.speed);
    eta='';
    if(g.speed&&g.total>g.done)eta=' · restante '+fmtDuration((g.total-g.done)/g.speed);
    barClass='bar'+(pct==null?' indet':'');
    meta=(pct==null?'em andamento':pct.toFixed(1)+'%')+' · '+fmtBytes(g.done)+' / '+fmtMaybeBytes(g.total)+' · '+speed+eta;
    // Dropbox e similares materializam de forma opaca: sem eventos parciais.
    // Nesse caso mostramos estimativa honesta pela velocidade media medida.
    var stuck=g.done<(g.total||1)*0.02;
    if(stuck&&g.startedAt&&g.total>0){
      var elapsed=(nowMs()-g.startedAt)/1000;
      if(elapsed>2.5){
        var spd=dlAvgSpeed||20*1024*1024;
        var estBytes=Math.min(g.total,elapsed*spd);
        var estPct=Math.min(99,estBytes*100/g.total);
        if(!dlEstimLogged){
          dlEstimLogged=true;
          log('Este provedor nao expoe progresso parcial; percentuais de download sao estimados pela velocidade media medida','lmute');
        }
        eta=' · restante ≈'+fmtDuration(Math.max(0,(g.total-estBytes)/spd));
        meta='≈'+Math.round(estPct)+'% estimado · decorrido '+fmtDuration(elapsed)+' · total '+fmtMaybeBytes(g.total)+eta;
        barClass='bar';
        pct=estPct;
      }
    }
    html+='<div class="item"><div class="itemHead"><div class="fname" title="'+esc(groupLabel(g))+'">'+esc(groupLabel(g))+'</div><span class="tag blue">download</span></div><div class="meta">'+esc(meta)+(g.provider?' · '+esc(g.provider):'')+'</div><div class="'+barClass+'"><div class="fill" style="width:'+clampPct(pct||0)+'%"></div></div><div class="path" title="'+esc(g.path)+'">'+esc(g.path)+'</div></div>';
  }
  if(relink.activeId&&items[relink.activeId]){
    it=items[relink.activeId];
    active++;
    html+='<div class="item"><div class="itemHead"><div class="fname" title="'+esc(it.name)+'">'+esc(it.name)+'</div><span class="tag blue">relink</span></div><div class="meta">aplicando novo caminho no Premiere</div><div class="bar indet"><div class="fill"></div></div><div class="path" title="'+esc(it.target)+'">'+esc(it.target)+'</div></div>';
  }
  $('nowCount').textContent=active+(active===1?' ativo':' ativos');
  $('now').innerHTML=html||'<div class="empty">Nenhum processo ativo.</div>';
}

function renderQueue(){
  var rows=[],key,g,id,it,max=6,i;
  for(i=0;i<downloads.queue.length&&rows.length<max;i++){
    key=downloads.queue[i];
    g=downloads.groups[key];
    if(!g)continue;
    rows.push({type:'DL '+(rows.length+1),name:groupLabel(g),path:g.path});
  }
  for(i=0;i<relink.queue.length&&rows.length<max;i++){
    id=relink.queue[i];
    it=items[id];
    if(!it)continue;
    rows.push({type:'RL '+(i+1),name:(objLen(projectsSeen)>1&&it.projectName?'['+it.projectName+'] ':'')+it.name,path:it.target});
  }
  var html='';
  for(i=0;i<rows.length;i++)html+='<div class="qrow"><div class="qtype">'+esc(rows[i].type)+'</div><div class="qtxt"><div class="qname" title="'+esc(rows[i].name)+'">'+esc(rows[i].name)+'</div><div class="qpath" title="'+esc(rows[i].path)+'">'+esc(rows[i].path)+'</div></div></div>';
  var hidden=(downloads.queue.length+relink.queue.length)-rows.length;
  if(hidden>0)html+='<div class="more">+ '+hidden+' item(ns) aguardando</div>';
  $('qCounts').textContent=downloads.queue.length+' downloads · '+relink.queue.length+' relinks';
  $('queue').innerHTML=html||'<div class="empty">Fila vazia.</div>';
}

function candidateLabel(c){
  var bits=[];
  if(c.provider)bits.push(c.provider);
  if(c.size)bits.push(fmtBytes(c.size));
  if(c.score)bits.push('nota '+c.score);
  return(bits.length?bits.join(' · ')+' · ':'')+c.path;
}

function renderNeeds(){
  var ids=[];
  for(var i=0;i<order.length;i++)if(needs[order[i]])ids.push(order[i]);
  var html='',shown=0;
  for(i=0;i<ids.length&&shown<needsDisplayLimit;i++){
    var n=needs[ids[i]],it=items[ids[i]];
    if(!n||!it)continue;
    shown++;
    var tag=n.kind==='choice'?'ambíguo':(n.kind==='unsupported'?'sem permissão':'não achado');
    html+='<div class="item need"><div class="itemHead"><div class="fname" title="'+esc(it.name)+'">'+esc(it.name)+'</div><span class="tag warn">'+esc(tag)+'</span></div><div class="needReason">'+esc(n.reason)+'</div></div>';
  }
  if(ids.length>shown)html+='<button class="tiny moreBtn" data-action="more-needs">Mostrar mais '+(ids.length-shown)+' pendencia(s)</button>';
  $('needCount').textContent=ids.length;
  $('needs').innerHTML=html||'<div class="empty">Nenhuma pendencia. O processo automatico nao espera por esta lista.</div>';
}

/* ---------- parada geral ---------- */

function stopAll(){
  var had=scan.active||downloads.queue.length||objLen(downloads.activeJobs)||relink.queue.length||relink.busy;
  if(!had){log('Nada em andamento para parar','lmute');return}
  sendCmd({cmd:'cancel',target:'all'});
  var stopped=0,i,key,g,it;
  downloads.queue=[];
  for(key in downloads.groups)if(Object.prototype.hasOwnProperty.call(downloads.groups,key)){
    g=downloads.groups[key];
    if(g.status==='active'||g.status==='queued'){
      g.status='failed';
      g.error='interrompido pelo usuario';
      for(i=0;i<g.ids.length;i++){
        it=items[g.ids[i]];
        if(it&&it.status!=='done'&&it.status!=='failed'){it.status='failed';it.failureKind='download';it.error='interrompido pelo usuario';stopped++}
      }
    }
  }
  downloads.activeJobs={};
  downloads.batchActive=false;
  relink.queue=[];
  for(i=0;i<order.length;i++){
    it=items[order[i]];
    if(!it||it.status==='done'||it.status==='failed')continue;
    if(it.status==='relinkQueued'||it.status==='downloadQueued'||it.status==='searching'){
      it.status='failed';
      it.failureKind='relink';
      it.error='interrompido pelo usuario';
      stopped++;
    }
  }
  scan.active=false;
  transition('idle','parado pelo usuario');
  log('Tudo parado. '+stopped+' item(ns) interrompidos — use Repetir para continuar de onde parou, ou inicie nova varredura','lwarn');
  scheduleRender(true);
}

/* ---------- central de resolucao de pendencias ---------- */

function openNeedOverlay(){
  $('needOverlay').className='needOverlay';
  renderNeedOverlay();
}

function closeNeedOverlay(){
  $('needOverlay').className='needOverlay hidden';
}

function renderNeedOverlay(){
  var ids=[];
  for(var i=0;i<order.length;i++)if(needs[order[i]])ids.push(order[i]);
  $('needOverlayCount').textContent=ids.length?ids.length+' restante(s)':'nenhuma';
  var html='';
  for(i=0;i<ids.length;i++){
    var n=needs[ids[i]],it=items[ids[i]];
    if(!n||!it)continue;
    var tag=n.kind==='choice'?'ambíguo':(n.kind==='unsupported'?'sem permissão':'não achado');
    html+='<div class="noCard"><div class="itemHead"><div class="fname" title="'+esc(it.name)+'">'+esc(it.name)+'</div><span class="tag warn">'+esc(tag)+'</span></div><div class="needReason">'+esc(n.reason)+'</div><div class="path" title="'+esc(n.oldPath)+'">'+esc(n.oldPath)+'</div>';
    if(n.candidates&&n.candidates.length){
      html+='<div class="candList">';
      for(var j=0;j<n.candidates.length;j++){
        var cd=n.candidates[j];
        html+='<button class="candRow" data-action="pick-candidate" data-id="'+esc(it.id)+'" data-idx="'+j+'"><span class="candName">'+esc(candidateLabel(cd))+'</span><span class="candPath">'+esc(cd.path||'')+'</span></button>';
      }
      html+='</div>';
    }
    html+='<div class="noActions">';
    if(n.kind!=='unsupported')html+='<button class="tiny" data-action="pick-file" data-id="'+esc(it.id)+'">Escolher arquivo…</button>';
    if(n.kind==='missing')html+='<button class="tiny" data-action="folder-scan" data-id="'+esc(it.id)+'">Buscar em pasta…</button>';
    html+='<button class="tiny dim" data-action="ignore-need" data-id="'+esc(it.id)+'">Ignorar</button>';
    html+='</div></div>';
  }
  $('needList').innerHTML=html||'<div class="empty" style="padding:14px 4px">Nenhuma pendência restante. O processo está limpo.</div>';
}

function pickFileForItem(id){
  var it=items[id];
  if(!it)return;
  if(!window.cep||!window.cep.fs||!window.cep.fs.showOpenDialogEx){
    log('Selecao de arquivo do CEP indisponivel','lerr');
    return;
  }
  var r=null;
  try{r=window.cep.fs.showOpenDialogEx(true,false,'Escolha o arquivo correto para '+it.name,'')}catch(e){r=null}
  if(!r||r.err||!r.data||!r.data[0])return;
  clearNeed(id);
  it.target=String(r.data[0]);
  it.size=0;
  it.provider='escolha manual';
  it.state='unknown';
  it.match='manual';
  it.confidence='high';
  it.manualChoice=true;
  it.error='';
  it.failureKind='';
  log('Arquivo escolhido manualmente para '+it.name+': '+it.target,'lok');
  ensureWorkingForManualWork();
  prepareTarget(it);
}

function ignoreNeed(id){
  var it=items[id];
  clearNeed(id);
  if(it){
    it.status='ignored';
    it.error='';
    log('Ignorado pelo usuario: '+it.name,'lmute');
  }
  scheduleRender(true);
}

/* ---------- eventos da interface ---------- */

function bindUi(){
  $('go').onclick=function(){saveState.doneForCycle=false;startProjectScan()};
  var scopeSel=$('scanScope');
  if(scopeSel){
    scanScope=scopeSel.value==='active'?'active':'all';
    scopeSel.onchange=function(){
      scanScope=scopeSel.value==='active'?'active':'all';
      log('Escopo da busca: '+(scanScope==='all'?'todos os projetos abertos':'somente o projeto ativo'),'lmute');
    };
  }
  $('pauseRelink').onclick=function(){
    relink.paused=!relink.paused;
    log(relink.paused?'Fila de relink pausada pelo usuario':'Fila de relink retomada','lwarn');
    if(!relink.paused)pumpRelink();
    scheduleRender(true);
  };
  $('pauseDownloads').onclick=function(){
    downloads.pauseRequested=!downloads.pauseRequested;
    log(downloads.pauseRequested?'Fila de downloads pausada; arquivos ativos serao concluidos':'Fila de downloads retomada','lwarn');
    if(!downloads.pauseRequested)pumpDownloads();
    scheduleRender(true);
  };
  $('retry').onclick=function(){saveState.doneForCycle=false;retryFailures()};
  $('stopAll').onclick=function(){stopAll()};
  $('openNeeds').onclick=function(){openNeedOverlay()};
  $('needBack').onclick=function(){closeNeedOverlay()};
  $('needList').addEventListener('click',function(ev){
    var t=ev.target;
    while(t&&t!==this&&!t.getAttribute('data-action'))t=t.parentNode;
    if(!t||t===this||!t.getAttribute)return;
    var act=t.getAttribute('data-action');
    if(!act)return;
    var id=t.getAttribute('data-id');
    if(act==='pick-candidate')useCandidate(id,t.getAttribute('data-idx'));
    else if(act==='pick-file')pickFileForItem(id);
    else if(act==='folder-scan'){closeNeedOverlay();addFolderAndScan()}
    else if(act==='ignore-need')ignoreNeed(id);
    renderNeedOverlay();
    scheduleRender(true);
  });
  var svT=$('saveToggle');
  if(svT){
    try{saveState.enabled=window.localStorage.getItem('relinker.saveOnComplete')==='1'}catch(eLS){saveState.enabled=false}
    svT.checked=saveState.enabled;
    svT.onchange=function(){
      saveState.enabled=!!svT.checked;
      try{window.localStorage.setItem('relinker.saveOnComplete',saveState.enabled?'1':'0')}catch(eLS2){}
      log(saveState.enabled?'Projetos serao salvos automaticamente ao final do trabalho':'Salvamento automatico desligado — salve manualmente no Premiere','lmute');
    };
  }
  $('addFolder').onclick=function(){addFolderAndScan()};
  $('needs').addEventListener('click',function(ev){
    var t=ev.target;
    while(t&&t!==document.body&&(!t.getAttribute||!t.getAttribute('data-action')))t=t.parentNode;
    if(!t||t===document.body)return;
    var action=t.getAttribute('data-action');
    if(action==='more-needs'){
      needsDisplayLimit+=MAX_RENDER_NEEDS;
      bumpNeeds();
      scheduleRender(true);
      return;
    }
    if(action!=='use-candidate')return;
    var holder=t.parentNode;
    var sel=holder?holder.getElementsByTagName('select')[0]:null;
    if(!sel)return;
    useCandidate(t.getAttribute('data-id'),sel.value);
  });
}

function debugSnapshot(){
  return{
    machine:machine,
    scan:{active:scan.active,kind:scan.kind,phase:scan.phase,files:scan.files,dirs:scan.dirs},
    counts:counts(),
    downloads:{queued:downloads.queue.length,active:objLen(downloads.activeJobs),batchActive:downloads.batchActive,paused:downloads.pauseRequested,groups:downloads.groupOrder.length},
    relink:{queued:relink.queue.length,busy:relink.busy,paused:relink.paused,activeId:relink.activeId},
    helper:{ready:helper.ready,starting:helper.starting,using:helper.using}
  };
}

window.__relinkerDebug={snapshot:debugSnapshot};
window.onunload=function(){stopHelper()};

/* ---------- autoatualizacao (GitHub releases, tag premiere-relinker-vX.Y.Z) ---------- */

var updateState={checked:false,info:null,applying:false};

function updateLogProgress(evt){
  var stage=evt&&evt.stage?evt.stage:'';
  var map={
    'download-start':'Baixando pacote de atualizacao',
    'verify-sha256':'Verificando SHA-256 do pacote',
    'verify-zip':'Validando estrutura do ZIP',
    'extract':'Extraindo arquivos',
    'install':'Instalando nova versao',
    'done':'Atualizacao instalada'
  };
  if(map[stage])log(map[stage]+(evt.version?' — v'+evt.version:''),'lmute');
  if(stage==='error')log('Atualizacao falhou: '+(evt.error||'erro'),'lerr');
}

function checkForUpdates(silent){
  if(!window.RelinkerUpdate||typeof window.RelinkerUpdate.check!=='function')return;
  window.RelinkerUpdate.check().then(function(info){
    updateState.checked=true;
    if(!info||info.ok===false){
      if(!silent)log('Verificacao de atualizacao: '+((info&&info.error)||'falha'),'lwarn');
      return;
    }
    updateState.info=info;
    if(info.canApply){
      var badge=$('updateBadge');
      if(badge){
        badge.className='badge';
        badge.textContent='atualizar v'+info.latest;
        badge.title='Clique para instalar a versao '+info.latest+' do Relinker';
      }
      log('Atualizacao disponivel: v'+info.latest+' (atual v'+(info.current||'?')+'). Clique no indicador acima para instalar.','lok');
    }else if(!silent){
      log('Relinker esta na versao mais recente','lmute');
    }
  });
}

function applyUpdate(){
  if(!window.RelinkerUpdate||updateState.applying)return;
  var info=updateState.info;
  if(!info||!info.canApply)return;
  updateState.applying=true;
  log('Iniciando atualizacao para v'+info.latest+' — o painel precisara ser reaberto ao final','lmute');
  window.RelinkerUpdate.apply(info,updateLogProgress).then(function(res){
    updateState.applying=false;
    if(res&&res.ok){
      log('Atualizacao v'+res.version+' instalada. Feche e reabra o painel (ou reinicie o Premiere) para carregar a nova versao.','lok');
      var badge=$('updateBadge');
      if(badge)badge.className='badge hidden';
    }else{
      log('Atualizacao nao concluida: '+((res&&res.error)||'erro desconhecido'),'lerr');
    }
  });
}

bindUi();
render();
startHelper();
var updBadge=$('updateBadge');
if(updBadge)updBadge.onclick=function(){applyUpdate()};
setTimeout(function(){checkForUpdates(true)},4000);
setInterval(function(){checkForUpdates(true)},6*60*60*1000);
setInterval(function(){if(objLen(downloads.activeJobs)||relink.busy)scheduleRender(false)},1000);
log('Painel Relinker iniciado','lmute');

})();
