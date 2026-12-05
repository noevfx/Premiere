// Testes estaticos e com mock para o host ExtendScript do Relinker.
// Uso: node tests/jsx/run_tests.js

var assert = require('assert/strict');
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var relinkerRoot = path.resolve(__dirname, '..', '..');
var hostPath = path.join(relinkerRoot, 'extension', 'jsx', 'host.jsx');
var source = fs.readFileSync(hostPath, 'utf8');

function testStatic() {
	var forbidden = [
		['le' + 't', new RegExp('\\b' + 'le' + 't\\b')],
		['con' + 'st', new RegExp('\\b' + 'con' + 'st\\b')],
		['arrow function', null],
		['JSON.' + 'stringify', new RegExp('JSON\\.' + 'stringify')]
	];
	var i;
	var name;
	var rx;
	var found;
	for (i = 0; i < forbidden.length; i++) {
		name = forbidden[i][0];
		rx = forbidden[i][1];
		found = rx ? rx.test(source) : source.indexOf('=' + '>') >= 0;
		assert.equal(found, false, 'host.jsx nao deve usar ' + name);
	}
	assert.equal(/,\s*[}\]]/.test(source), false, 'host.jsx nao deve ter virgula sobrando em literal');
	new vm.Script(source, { filename: hostPath });
}

function loadHost() {
	var sandbox = {};
	vm.createContext(sandbox);
	new vm.Script(source, { filename: hostPath }).runInContext(sandbox);
	return sandbox;
}

function testJsonEscapeAndParse() {
	var host = loadHost();
	var samples = [
		'',
		'texto simples',
		'aspas " e barra \\',
		'linha\r\nnova\tcom\x01controle',
		'acentos éãõ e unicode '
	];
	var i;
	var sample;
	var encoded;
	for (i = 0; i < samples.length; i++) {
		sample = samples[i];
		encoded = host.rlJsonString(sample);
		assert.equal(JSON.parse(encoded), sample, 'escape JSON deve preservar o texto');
		assert.equal(/[\r\n]/.test(encoded), false, 'JSON de uma linha nao pode conter quebra literal');
	}
	var controls = '';
	for (i = 0; i < 32; i++) controls += String.fromCharCode(i);
	assert.equal(JSON.parse(host.rlJsonString(controls)), controls, 'todos os controles devem sair escapados');

	var obj = {
		texto: 'a"b\\c\r\n',
		numero: 12.5,
		verdade: true,
		nulo: null,
		lista: ['x', 2, false]
	};
	assert.deepEqual(JSON.parse(host.rlJsonEncode(obj)), obj, 'encoder manual deve gerar JSON valido');

	var parsed = host.rlJsonParse(host.rlJsonEncode(obj));
	assert.equal(parsed.ok, true, 'parser deve aceitar JSON valido: ' + parsed.error);
	assert.deepEqual(JSON.parse(host.rlJsonEncode(parsed.value)), obj, 'parser deve preservar objeto');
	assert.equal(host.rlJsonParse('{"a":1} lixo').ok, false, 'parser deve recusar conteudo extra');
	assert.equal(host.rlJsonParse('{"a":"\n"}').ok, false, 'parser deve recusar controle sem escape');
	var uni = host.rlJsonParse('{"s":"\\u0041\\n\\u00e9"}');
	assert.equal(uni.ok, true, 'parser deve aceitar escape unicode');
	assert.equal(uni.value.s, 'A\né', 'parser deve montar escape unicode e newline');

	host.ProjectItemType = { CLIP: { nome: 'clip' }, BIN: { nome: 'bin' }, ROOT: { nome: 'root' }, FILE: { nome: 'file' } };
	assert.equal(host.rlNormalizeType(host.ProjectItemType.CLIP).value, 1, 'enum CLIP do Premiere deve virar tipo 1');
	assert.equal(host.rlNormalizeType(host.ProjectItemType.FILE).value, 4, 'enum FILE do Premiere deve virar tipo 4');
	assert.equal(host.rlNormalizeType('CLIP').value, 1, 'tipo textual CLIP deve ser reconhecido');

	assert.equal(JSON.parse(host.relinkerScan()).error, 'no project', 'scan sem Premiere deve falhar controlado');
	assert.equal(JSON.parse(host.relinkerPlayhead()).hasProject, false, 'playhead sem Premiere deve responder controlado');
}

function collection(items) {
	var arr = items.slice();
	arr.numItems = items.length;
	return arr;
}

function makeItem(opts) {
	var item = {
		nodeId: opts.nodeId || '',
		name: opts.name || '',
		treePath: opts.treePath || '',
		type: opts.type,
		children: opts.children || null,
		mediaPathValue: opts.mediaPath || '',
		offlineValue: opts.offline ? true : false,
		canChangeValue: opts.canChange === false ? false : true,
		failWithoutOverride: opts.failWithoutOverride ? true : false,
		changeCalls: [],
		refreshCalls: 0,
		getMediaPath: function () { return this.mediaPathValue; },
		isOffline: function () { return this.offlineValue; },
		canChangeMediaPath: function () { return this.canChangeValue; },
		isSequence: function () { return false; },
		changeMediaPath: function (newPath, overrideChecks) {
			this.changeCalls.push([newPath, overrideChecks]);
			if (this.failWithoutOverride && overrideChecks !== true) return 1;
			this.mediaPathValue = newPath;
			this.offlineValue = false;
			return 0;
		},
		refreshMedia: function () {
			this.refreshCalls++;
			return 0;
		}
	};
	return item;
}

function makeWeirdItem() {
	var weird = {};
	Object.defineProperty(weird, 'nodeId', { get: function () { throw new Error('nodeId estranho'); } });
	Object.defineProperty(weird, 'name', { get: function () { throw new Error('nome estranho'); } });
	Object.defineProperty(weird, 'type', { get: function () { throw new Error('tipo estranho'); } });
	Object.defineProperty(weird, 'children', { get: function () { throw new Error('filhos estranhos'); } });
	return weird;
}

function loadHostWithPremiereMock() {
	var host = loadHost();
	var seconds = 12.5;
	var clip = makeItem({
		nodeId: 'clip-off',
		name: 'Clipe "A".mov',
		type: 1,
		mediaPath: 'D:\\Cloud\\A.mov',
		treePath: '\\Projeto Teste.prproj\\Bin A\\Clipe A.mov',
		offline: true,
		failWithoutOverride: true
	});
	var online = makeItem({
		nodeId: 'clip-on',
		name: 'Online.mp4',
		type: 1,
		mediaPath: 'D:\\Cloud\\Online.mp4',
		treePath: '\\Projeto Teste.prproj\\Bin A\\Online.mp4',
		offline: false
	});
	var locked = makeItem({
		nodeId: 'clip-locked',
		name: 'Locked.mov',
		type: 1,
		mediaPath: 'D:\\Cloud\\Locked.mov',
		treePath: '\\Projeto Teste.prproj\\Bin A\\Locked.mov',
		offline: true,
		canChange: false
	});
	var file = makeItem({
		nodeId: 'file-off',
		name: 'Arquivo solto.wav',
		type: 4,
		mediaPath: 'D:\\Cloud\\Arquivo solto.wav',
		treePath: '\\Projeto Teste.prproj\\Arquivo solto.wav',
		offline: true
	});
	var weird = makeWeirdItem();
	var bin = makeItem({
		nodeId: 'bin-a',
		name: 'Bin A',
		type: 2,
		treePath: '\\Projeto Teste.prproj\\Bin A'
	});
	bin.children = collection([clip, online, locked, weird]);
	var root = makeItem({ nodeId: 'root', name: 'Projeto Teste.prproj', type: 3 });
	root.children = collection([bin, file]);
	host.app = {
		project: {
			name: 'Projeto Teste.prproj',
			rootItem: root,
			activeSequence: {
				name: 'Sequencia 01',
				getPlayerPosition: function () {
					return { seconds: seconds, ticks: String(Math.round(seconds * 254016000000)) };
				}
			}
		}
	};
	return {
		host: host,
		clip: clip,
		locked: locked,
		file: file,
		setSeconds: function (v) { seconds = v; }
	};
}

function testScan() {
	var fx = loadHostWithPremiereMock();
	var scan = JSON.parse(fx.host.relinkerScan());
	var i;
	var item;
	var ids = [];
	var clipRow = null;
	var onlineFound = false;
	assert.equal(scan.ok, true, 'scan deve responder ok');
	assert.equal(scan.count, 3, 'scan deve retornar somente os 3 itens offline');
	for (i = 0; i < scan.items.length; i++) {
		item = scan.items[i];
		ids.push(item.nodeId);
		assert.equal(item.offline, true, 'item retornado deve estar offline');
		assert.equal(typeof item.nodeId, 'string', 'nodeId deve existir');
		assert.equal(typeof item.name, 'string', 'name deve existir');
		assert.equal(typeof item.mediaPath, 'string', 'mediaPath deve existir');
		assert.equal(typeof item.treePath, 'string', 'treePath deve existir');
		assert.equal(typeof item.bin, 'string', 'bin deve existir');
		assert.equal(typeof item.type, 'number', 'type deve ser numerico');
		assert.equal(typeof item.canChangeMediaPath, 'boolean', 'canChangeMediaPath deve existir');
		assert.equal(item.id, item.nodeId, 'alias legado id deve acompanhar nodeId');
		assert.equal(item.path, item.mediaPath, 'alias legado path deve acompanhar mediaPath');
		assert.equal(item.canChange, item.canChangeMediaPath, 'alias legado canChange deve acompanhar canChangeMediaPath');
		if (item.nodeId === 'clip-off') clipRow = item;
		if (item.nodeId === 'clip-on') onlineFound = true;
	}
	ids.sort();
	assert.deepEqual(ids, ['clip-locked', 'clip-off', 'file-off'].sort(), 'scan deve ignorar item online');
	assert.equal(clipRow.name, 'Clipe "A".mov', 'scan deve preservar aspas no nome');
	assert.equal(clipRow.bin, '\\Projeto Teste.prproj\\Bin A', 'bin deve ser o caminho pai na arvore');
	assert.equal(onlineFound, false, 'item online nao pode aparecer');
	assert.equal(scan.truncated, false, 'mock pequeno nao pode truncar');
}

function testMultiProject() {
	var fx = loadHostWithPremiereMock();
	var activeProject = fx.host.app.project;
	var otherClip = makeItem({
		nodeId: 'other-off',
		name: 'Other.mov',
		type: 1,
		mediaPath: 'D:\\Cloud\\Other.mov',
		treePath: '\\Outro.prproj\\Other.mov',
		offline: true
	});
	var otherRoot = makeItem({ nodeId: 'root-other', name: 'Outro.prproj', type: 3 });
	var otherProject;
	var projects;
	var list;
	var scanAll;
	var otherRow = null;
	var i;
	var target;
	var applied;
	var notFound;
	activeProject.documentID = 'doc-active';
	activeProject.path = 'D:\\Projetos\\Ativo.prproj';
	otherRoot.children = collection([otherClip]);
	otherProject = {
		documentID: 'doc-other',
		name: 'Outro.prproj',
		path: 'D:\\Projetos\\Outro.prproj',
		rootItem: otherRoot
	};
	projects = [activeProject, otherProject];
	projects.numProjects = 2;
	fx.host.app.projects = projects;

	list = JSON.parse(fx.host.relinkerListProjects());
	assert.equal(list.ok, true, 'lista de projetos deve responder ok');
	assert.equal(list.count, 2, 'lista deve ver os dois projetos mockados');
	assert.equal(list.projects[0].key, 'doc-active', 'primeiro projeto deve usar documentID como chave');
	assert.equal(list.projects[0].active, true, 'projeto ativo deve ser reconhecido');
	assert.equal(list.projects[1].active, false, 'projeto inativo nao pode ser marcado como ativo');

	scanAll = JSON.parse(fx.host.relinkerScanAll());
	assert.equal(scanAll.ok, true, 'scanAll deve responder ok');
	assert.equal(scanAll.projectCount, 2, 'scanAll deve percorrer dois projetos');
	assert.equal(scanAll.count, 4, 'scanAll deve somar offline dos dois projetos');
	for (i = 0; i < scanAll.items.length; i++) {
		if (scanAll.items[i].nodeId === 'other-off') otherRow = scanAll.items[i];
	}
	assert.equal(!!otherRow, true, 'scanAll deve trazer item do segundo projeto');
	assert.equal(otherRow.projectKey, 'doc-other', 'item do segundo projeto deve carregar a chave dele');

	target = 'D:\\Cloud\\Nova\\Other.mov';
	notFound = JSON.parse(fx.host.relinkerApply(fx.host.rlJsonEncode({ id: 'other-off', newPath: target })));
	assert.equal(notFound.ok, false, 'sem projectKey o apply nao deve procurar em projeto inativo');
	applied = JSON.parse(fx.host.relinkerApply(fx.host.rlJsonEncode({ id: 'other-off', newPath: target, projectKey: 'doc-other' })));
	assert.equal(applied.ok, true, 'apply com projectKey deve achar o item no segundo projeto: ' + applied.error);
	assert.equal(otherClip.mediaPathValue, target, 'item do segundo projeto deve ser alterado');
	assert.equal(applied.pathMatches, true, 'read-back do segundo projeto deve conferir');
}

function testRelinkAndVerify() {
	var fx = loadHostWithPremiereMock();
	var target = 'D:\\Cloud\\Nova\\A.mov';
	var result = JSON.parse(fx.host.relinkerApply(fx.host.rlJsonEncode({ id: 'clip-off', newPath: target })));
	assert.equal(result.ok, true, 'relink deveria verificar com sucesso: ' + result.error);
	assert.equal(result.pathMatches, true, 'read-back deve conferir o caminho');
	assert.equal(result.offline, false, 'item deve ficar online no mock');
	assert.equal(result.online, true, 'campo online deve refletir isOffline falso');
	assert.equal(result.verified, true, 'relink deve ser verificado');
	assert.equal(result.overrideAttempted, true, 'override deve ser tentado apos falha normal');
	assert.equal(result.forced, true, 'resultado final veio do override');
	assert.equal(result.attempts.length, 2, 'deve haver tentativa normal e override');
	assert.equal(result.attempts[0].overrideChecks, false, 'primeira tentativa deve ser normal');
	assert.equal(result.attempts[1].overrideChecks, true, 'segunda tentativa deve usar override true');
	assert.equal(fx.clip.changeCalls.length, 2, 'mock deve receber duas chamadas');
	assert.equal(fx.clip.changeCalls[0][1], undefined, 'normal nao deve passar override true');
	assert.equal(fx.clip.changeCalls[1][1], true, 'override deve passar true');
	assert.equal(fx.clip.refreshCalls, 1, 'refreshMedia deve ser chamado apos relink');
	assert.equal(result.refresh.called, true, 'resposta deve informar refreshMedia');
	assert.equal(result.now, target, 'now deve vir do read-back');
	assert.equal(result.readBack.mediaPath, target, 'readBack deve conter getMediaPath atual');

	var verify = JSON.parse(fx.host.relinkerVerify('clip-off', target));
	assert.equal(verify.ok, true, 'verify deve encontrar o item');
	assert.equal(verify.verified, true, 'verify deve confirmar caminho e online');
	assert.equal(verify.pathMatches, true, 'verify deve comparar caminho');
	assert.equal(verify.offline, false, 'verify deve ler isOffline');

	var fileTarget = 'D:\\Cloud\\Nova\\Arquivo solto.wav';
	var fileResult = JSON.parse(fx.host.relinkerApply(fx.host.rlJsonEncode({ nodeId: 'file-off', target: fileTarget })));
	assert.equal(fileResult.ok, true, 'relink normal deveria bastar: ' + fileResult.error);
	assert.equal(fileResult.attempts.length, 1, 'quando o normal funciona nao deve chamar override');
	assert.equal(fileResult.overrideAttempted, false, 'override nao deve ser marcado');
	assert.equal(fileResult.attempts[0].successReturn, true, 'retorno 0 do Premiere deve ser tratado como sucesso');

	var lockedResult = JSON.parse(fx.host.relinkerApply(fx.host.rlJsonEncode({ id: 'clip-locked', newPath: 'D:\\Cloud\\Nova\\Locked.mov' })));
	assert.equal(lockedResult.ok, false, 'item sem permissao nao pode relinkar');
	assert.equal(lockedResult.error, 'cannot change media path', 'erro de permissao deve ser claro');

	var bad = JSON.parse(fx.host.relinkerApply('{json quebrado'));
	assert.equal(bad.ok, false, 'JSON quebrado nao pode relinkar');
	assert.equal(bad.error.indexOf('bad json:'), 0, 'JSON quebrado deve ter erro claro');
	var missing = JSON.parse(fx.host.relinkerApply(fx.host.rlJsonEncode({ id: 'nao-existe', newPath: target })));
	assert.equal(missing.error, 'item not found', 'nodeId ausente deve falhar controlado');
}

function testPathNormalizationAndPlayhead() {
	var fx = loadHostWithPremiereMock();
	assert.equal(fx.host.rlPathsEqual('D:/Pasta/Arquivo.MOV', 'd:\\pasta\\arquivo.mov'), true, 'comparacao deve normalizar barra e caixa');
	assert.equal(fx.host.rlPathsEqual('\\\\?\\D:\\Pasta\\Arquivo.MOV', 'd:\\pasta\\arquivo.mov'), true, 'comparacao deve remover prefixo longo do Windows');
	assert.equal(fx.host.rlPathsEqual('D:\\Pasta\\A.mov', 'D:\\Pasta\\B.mov'), false, 'caminhos diferentes nao podem ser iguais');
	fx.host.Folder = { fs: 'Macintosh' };
	assert.equal(fx.host.rlPathsEqual('/Volumes/X/A.mov', '/Volumes/x/a.mov'), false, 'no Mac a caixa nao deve ser ignorada');
	fx.host.Folder = { fs: 'Windows' };
	assert.equal(fx.host.rlPathsEqual('D:/Pasta/A.mov', 'd:\\pasta\\a.mov'), true, 'no Windows a caixa deve ser ignorada');

	var ph = JSON.parse(fx.host.relinkerPlayhead());
	assert.equal(ph.ok, true, 'playhead deve responder');
	assert.equal(ph.hasSequence, true, 'playhead deve ver sequencia ativa');
	assert.equal(ph.sequenceName, 'Sequencia 01', 'playhead deve ler nome da sequencia');
	assert.equal(ph.positionSeconds, 12.5, 'posicao deve ser numerica');
	assert.equal(ph.position.seconds, 12.5, 'posicao detalhada deve existir');
	assert.equal(ph.positionChangeKnown, false, 'primeira amostra nao tem comparacao');
	fx.setSeconds(13);
	ph = JSON.parse(fx.host.relinkerPlayhead());
	assert.equal(ph.positionSeconds, 13, 'segunda posicao deve ser lida');
	assert.equal(ph.positionChangeKnown, true, 'segunda amostra deve ter comparacao');
	assert.equal(ph.positionChangedSinceLastCall, true, 'mudanca de posicao deve ser informada');
	assert.equal(ph.movingKnown, false, 'sem QE nao deve afirmar que sabe se esta reproduzindo');
	fx.host.qe = {
		project: {
			getActiveSequence: function () {
				return { player: { isPlaying: true } };
			}
		}
	};
	ph = JSON.parse(fx.host.relinkerPlayhead());
	assert.equal(ph.movingKnown, true, 'QE mockado deve informar estado conhecido');
	assert.equal(ph.isPlaying, true, 'QE mockado deve informar reproducao');
}

function run() {
	testStatic();
	testJsonEscapeAndParse();
	testScan();
	testMultiProject();
	testRelinkAndVerify();
	testPathNormalizationAndPlayhead();
	console.log('OK: testes estaticos e mocks do host.jsx passaram');
}

run();
