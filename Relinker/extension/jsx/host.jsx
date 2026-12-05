// Relinker host 1.0.1 - ES3
// Varredura e relink do Premiere com JSON montado manualmente.
// v1.0.1 changelog:
// - Reescrito em ES3: JSON manual, varredura offline, relink verificado e playhead.

var RELINKER_HOST_VERSION = '1.0.1';
var RL_TYPE_CLIP = 1;
var RL_TYPE_BIN = 2;
var RL_TYPE_ROOT = 3;
var RL_TYPE_FILE = 4;
var RL_MAX_DEPTH = 64;
var RL_MAX_ITEMS = 20000;
var RL_LAST_PLAYHEAD_SECONDS = null;
var RL_LAST_PLAYHEAD_TICKS = '';
var RL_LAST_PLAYHEAD_AT = 0;

function rlPresent(v) {
	return v !== null && typeof v !== 'undefined';
}

function rlToString(v) {
	if (v === null || typeof v === 'undefined') return '';
	try {
		return String(v);
	} catch (e) {
		return '';
	}
}

function rlErrorText(e) {
	var m = '';
	if (!e) return 'erro desconhecido';
	try {
		if (e.message) m = String(e.message);
	} catch (e1) {}
	if (!m) {
		try {
			m = String(e);
		} catch (e2) {
			m = 'erro sem detalhe';
		}
	}
	return m;
}

function rlAddError(arr, where, e) {
	if (!arr) return;
	if (arr.length < 12) arr.push(where + ': ' + rlErrorText(e));
}

function rlSafeGet(obj, key) {
	if (!rlPresent(obj)) return null;
	try {
		return obj[key];
	} catch (e) {
		return null;
	}
}

function rlTrim(s) {
	s = rlToString(s);
	var a = 0;
	var b = s.length;
	while (a < b && s.charCodeAt(a) <= 32) a++;
	while (b > a && s.charCodeAt(b - 1) <= 32) b--;
	return s.substring(a, b);
}

function rlJsonString(v) {
	var s = rlToString(v);
	var bs = String.fromCharCode(92);
	var out = '"';
	var i;
	var code;
	var hex;
	for (i = 0; i < s.length; i++) {
		code = s.charCodeAt(i);
		if (code === 34) {
			out += bs + '"';
		} else if (code === 92) {
			out += bs + bs;
		} else if (code === 8) {
			out += bs + 'b';
		} else if (code === 9) {
			out += bs + 't';
		} else if (code === 10) {
			out += bs + 'n';
		} else if (code === 12) {
			out += bs + 'f';
		} else if (code === 13) {
			out += bs + 'r';
		} else if (code < 32) {
			hex = code.toString(16);
			while (hex.length < 4) hex = '0' + hex;
			out += bs + 'u' + hex;
		} else {
			out += s.charAt(i);
		}
	}
	return out + '"';
}

function rlIsArray(v) {
	if (!rlPresent(v)) return false;
	if (v instanceof Array) return true;
	try {
		return Object.prototype.toString.call(v) === '[object Array]';
	} catch (e) {
		return false;
	}
}

function rlJsonEncode(v, depth) {
	if (typeof depth === 'undefined') depth = 0;
	if (depth > 24) return 'null';
	if (v === null || typeof v === 'undefined') return 'null';
	var t = typeof v;
	var i;
	var key;
	var val;
	var parts;
	if (t === 'string') return rlJsonString(v);
	if (t === 'number') return isFinite(v) ? String(v) : 'null';
	if (t === 'boolean') return v ? 'true' : 'false';
	if (rlIsArray(v)) {
		parts = [];
		for (i = 0; i < v.length; i++) parts.push(rlJsonEncode(v[i], depth + 1));
		return '[' + parts.join(',') + ']';
	}
	if (t === 'object') {
		parts = [];
		for (key in v) {
			try {
				val = v[key];
				if (typeof val !== 'function') parts.push(rlJsonString(key) + ':' + rlJsonEncode(val, depth + 1));
			} catch (e) {}
		}
		return '{' + parts.join(',') + '}';
	}
	return rlJsonString(v);
}

function rlJsonParse(text) {
	var s = rlToString(text);
	var len = s.length;
	var i = 0;
	var bs = String.fromCharCode(92);

	function fail(msg) {
		throw new Error(msg + ' na posicao ' + i);
	}

	function ws() {
		var code;
		while (i < len) {
			code = s.charCodeAt(i);
			if (code === 32 || code === 9 || code === 10 || code === 13) i++;
			else break;
		}
	}

	function hexVal(c) {
		var code = c.charCodeAt(0);
		if (code >= 48 && code <= 57) return code - 48;
		if (code >= 65 && code <= 70) return code - 55;
		if (code >= 97 && code <= 102) return code - 87;
		return -1;
	}

	function parseString() {
		var out = '';
		var c;
		var esc;
		var code;
		var j;
		var hv;
		if (s.charAt(i) !== '"') fail('esperava string');
		i++;
		while (i < len) {
			c = s.charAt(i);
			i++;
			if (c === '"') return out;
			if (c === bs) {
				if (i >= len) fail('escape incompleto');
				esc = s.charAt(i);
				i++;
				if (esc === '"' || esc === bs || esc === '/') {
					out += esc;
				} else if (esc === 'b') {
					out += String.fromCharCode(8);
				} else if (esc === 'f') {
					out += String.fromCharCode(12);
				} else if (esc === 'n') {
					out += String.fromCharCode(10);
				} else if (esc === 'r') {
					out += String.fromCharCode(13);
				} else if (esc === 't') {
					out += String.fromCharCode(9);
				} else if (esc === 'u') {
					if (i + 4 > len) fail('unicode incompleto');
					code = 0;
					for (j = 0; j < 4; j++) {
						hv = hexVal(s.charAt(i + j));
						if (hv < 0) fail('unicode invalido');
						code = code * 16 + hv;
					}
					i += 4;
					out += String.fromCharCode(code);
				} else {
					fail('escape invalido');
				}
			} else {
				if (c.charCodeAt(0) < 32) fail('controle sem escape');
				out += c;
			}
		}
		fail('string sem fim');
		return '';
	}

	function digit(c) {
		if (!c) return false;
		var code = c.charCodeAt(0);
		return code >= 48 && code <= 57;
	}

	function parseNumber() {
		var start = i;
		var n;
		if (s.charAt(i) === '-') i++;
		if (s.charAt(i) === '0') {
			i++;
		} else if (digit(s.charAt(i))) {
			while (digit(s.charAt(i))) i++;
		} else {
			fail('numero invalido');
		}
		if (s.charAt(i) === '.') {
			i++;
			if (!digit(s.charAt(i))) fail('fracao invalida');
			while (digit(s.charAt(i))) i++;
		}
		if (s.charAt(i) === 'e' || s.charAt(i) === 'E') {
			i++;
			if (s.charAt(i) === '+' || s.charAt(i) === '-') i++;
			if (!digit(s.charAt(i))) fail('expoente invalido');
			while (digit(s.charAt(i))) i++;
		}
		n = Number(s.substring(start, i));
		if (!isFinite(n)) fail('numero fora de alcance');
		return n;
	}

	function consumeWord(word, value) {
		if (s.substring(i, i + word.length) === word) {
			i += word.length;
			return value;
		}
		fail('literal invalido');
		return null;
	}

	function parseArray(depth) {
		var arr = [];
		var c;
		if (depth > 32) fail('json muito profundo');
		i++;
		ws();
		if (s.charAt(i) === ']') {
			i++;
			return arr;
		}
		while (i < len) {
			arr.push(parseValue(depth + 1));
			ws();
			c = s.charAt(i);
			if (c === ',') {
				i++;
				ws();
			} else if (c === ']') {
				i++;
				return arr;
			} else {
				fail('array invalido');
			}
		}
		fail('array sem fim');
		return arr;
	}

	function parseObject(depth) {
		var obj = {};
		var key;
		var c;
		if (depth > 32) fail('json muito profundo');
		i++;
		ws();
		if (s.charAt(i) === '}') {
			i++;
			return obj;
		}
		while (i < len) {
			ws();
			key = parseString();
			ws();
			if (s.charAt(i) !== ':') fail('esperava dois-pontos');
			i++;
			obj[key] = parseValue(depth + 1);
			ws();
			c = s.charAt(i);
			if (c === ',') {
				i++;
				ws();
			} else if (c === '}') {
				i++;
				return obj;
			} else {
				fail('objeto invalido');
			}
		}
		fail('objeto sem fim');
		return obj;
	}

	function parseValue(depth) {
		var c;
		if (depth > 32) fail('json muito profundo');
		ws();
		c = s.charAt(i);
		if (c === '"') return parseString();
		if (c === '{') return parseObject(depth + 1);
		if (c === '[') return parseArray(depth + 1);
		if (c === 't') return consumeWord('true', true);
		if (c === 'f') return consumeWord('false', false);
		if (c === 'n') return consumeWord('null', null);
		if (c === '-' || digit(c)) return parseNumber();
		fail('valor invalido');
		return null;
	}

	try {
		var value = parseValue(0);
		ws();
		if (i !== len) fail('conteudo extra');
		return { ok: true, value: value, error: '' };
	} catch (e) {
		return { ok: false, value: null, error: rlErrorText(e) };
	}
}

function rlNormalizeType(v) {
	var n = -1;
	var s;
	var up;
	var p;
	var numeric;
	if (typeof ProjectItemType !== 'undefined') {
		try {
			if (v === ProjectItemType.CLIP) n = RL_TYPE_CLIP;
			else if (v === ProjectItemType.BIN) n = RL_TYPE_BIN;
			else if (v === ProjectItemType.ROOT) n = RL_TYPE_ROOT;
			else if (v === ProjectItemType.FILE) n = RL_TYPE_FILE;
		} catch (eEnum) {}
	}
	if (n === -1) {
		if (typeof v === 'number') {
			n = v;
		} else {
			numeric = NaN;
			try {
				numeric = Number(v);
			} catch (eNumeric) {}
			if (isFinite(numeric) && numeric >= 1 && numeric <= 4) n = numeric;
			else {
				s = rlToString(v);
				up = s.toUpperCase();
				if (up === 'CLIP' || up.indexOf('CLIP') >= 0) n = RL_TYPE_CLIP;
				else if (up === 'BIN' || up.indexOf('BIN') >= 0) n = RL_TYPE_BIN;
				else if (up === 'ROOT' || up.indexOf('ROOT') >= 0) n = RL_TYPE_ROOT;
				else if (up === 'FILE' || up.indexOf('FILE') >= 0) n = RL_TYPE_FILE;
				else {
					p = parseInt(s, 10);
					if (!isNaN(p)) n = p;
				}
			}
		}
	}
	if (n === RL_TYPE_CLIP) return { value: n, name: 'CLIP' };
	if (n === RL_TYPE_BIN) return { value: n, name: 'BIN' };
	if (n === RL_TYPE_ROOT) return { value: n, name: 'ROOT' };
	if (n === RL_TYPE_FILE) return { value: n, name: 'FILE' };
	return { value: n, name: 'UNKNOWN' };
}

function rlItemTypeInfo(it) {
	var raw = -1;
	try {
		raw = it.type;
	} catch (e) {}
	return rlNormalizeType(raw);
}

function rlJoinTreePath(parent, name) {
	var bs = String.fromCharCode(92);
	parent = rlToString(parent);
	name = rlToString(name);
	if (!parent) return name;
	return parent + bs + name;
}

function rlParentTreePath(treePath) {
	var t = rlToString(treePath);
	var bs = String.fromCharCode(92);
	var a;
	var b;
	var idx;
	if (!t) return '';
	a = t.lastIndexOf(bs);
	b = t.lastIndexOf('/');
	idx = a > b ? a : b;
	if (idx <= 0) return '';
	return t.substring(0, idx);
}

function rlCollectionCount(children) {
	var n = 0;
	if (!rlPresent(children)) return 0;
	try {
		n = children.numItems;
	} catch (e) {
		return -1;
	}
	if (typeof n !== 'number') {
		try {
			n = Number(n);
		} catch (eNumber) {
			return -1;
		}
	}
	if (!isFinite(n) || n < 1) return 0;
	n = Math.floor(n);
	if (n > RL_MAX_ITEMS) return RL_MAX_ITEMS;
	return n;
}

function rlWalkProject(fn, projectObj) {
	var out = { visited: 0, errorCount: 0, truncated: false, stopped: false, errors: [] };
	var seen = {};
	var proj = rlPresent(projectObj) ? projectObj : null;

	function note(where, e) {
		out.errorCount++;
		if (out.errors.length < 12) out.errors.push(where + ': ' + rlErrorText(e));
	}

	function rec(it, parentPath, depth) {
		var nodeId = '';
		var key = '';
		var name = '';
		var treePath = '';
		var pathHere = '';
		var stop = false;
		var children = null;
		var count = 0;
		var i;
		var child;
		var typeInfo;
		if (out.stopped) return;
		if (!rlPresent(it)) return;
		if (out.visited >= RL_MAX_ITEMS) {
			out.truncated = true;
			return;
		}
		if (depth > RL_MAX_DEPTH) {
			out.truncated = true;
			return;
		}
		out.visited++;
		try {
			nodeId = rlToString(it.nodeId);
		} catch (eId) {
			note('nodeId', eId);
		}
		if (nodeId) {
			key = 'n' + nodeId;
			if (seen[key]) return;
			seen[key] = true;
		}
		try {
			name = rlToString(it.name);
		} catch (eName) {
			note('name', eName);
		}
		try {
			treePath = rlToString(it.treePath);
		} catch (eTree) {}
		pathHere = treePath;
		if (!pathHere) pathHere = rlJoinTreePath(parentPath, name ? name : 'item');
		try {
			if (fn(it, parentPath, depth) === true) stop = true;
		} catch (eFn) {
			note('leitura do item', eFn);
		}
		if (stop) {
			out.stopped = true;
			return;
		}
		typeInfo = rlItemTypeInfo(it);
		try {
			children = it.children;
		} catch (eChildren) {
			if (typeInfo.value === RL_TYPE_BIN || typeInfo.value === RL_TYPE_ROOT || typeInfo.value === -1) note('children', eChildren);
			children = null;
		}
		count = rlCollectionCount(children);
		if (count < 0) {
			note('numItems', 'falha ao ler quantidade de filhos');
			count = 0;
		}
		if (count > 0 && depth >= RL_MAX_DEPTH) {
			out.truncated = true;
			return;
		}
		for (i = 0; i < count; i++) {
			if (out.stopped) break;
			if (out.visited >= RL_MAX_ITEMS) {
				out.truncated = true;
				break;
			}
			child = null;
			try {
				child = children[i];
			} catch (eChild) {
				note('child ' + i, eChild);
			}
			if (rlPresent(child)) rec(child, pathHere, depth + 1);
		}
	}

	try {
		if (!rlPresent(proj) && typeof app !== 'undefined' && rlPresent(app)) proj = app.project;
		if (rlPresent(proj) && rlPresent(proj.rootItem)) {
			rec(proj.rootItem, '', 0);
		} else {
			note('rootItem', 'sem projeto ou rootItem');
		}
	} catch (eRoot) {
		note('rootItem', eRoot);
	}
	return out;
}

function rlProjectDocumentId(proj) {
	var id = '';
	if (!rlPresent(proj)) return id;
	try {
		id = rlToString(proj.documentID);
	} catch (eDoc) {}
	return id;
}

function rlProjectKeyOf(proj, indexHint) {
	var key = rlProjectDocumentId(proj);
	if (!key && rlPresent(proj)) {
		try {
			key = rlToString(proj.path);
		} catch (ePath) {}
	}
	if (!key && rlPresent(indexHint)) key = 'idx' + indexHint;
	return key;
}

function rlProjectInfoOf(proj, indexHint) {
	var info = { key: '', name: '', path: '', active: false, isCloudProject: false };
	var doc = '';
	var activeDoc = '';
	if (!rlPresent(proj)) return info;
	info.key = rlProjectKeyOf(proj, indexHint);
	try {
		info.name = rlToString(proj.name);
	} catch (eName) {}
	try {
		info.path = rlToString(proj.path);
	} catch (ePath) {}
	try {
		info.isCloudProject = proj.isCloudProject === true;
	} catch (eCloud) {}
	try {
		if (typeof app !== 'undefined' && rlPresent(app) && rlPresent(app.project)) {
			if (app.project === proj) info.active = true;
			else {
				doc = rlProjectDocumentId(proj);
				activeDoc = rlProjectDocumentId(app.project);
				info.active = doc !== '' && activeDoc !== '' && doc === activeDoc;
			}
		}
	} catch (eActive) {}
	return info;
}

function rlForEachProject(fn) {
	// Itera todos os projetos abertos. Em Premiere antigo sem app.projects,
	// cai para o projeto ativo. Retorna quantos projetos foram vistos.
	var count = 0;
	var i;
	var proj;
	var n = 0;
	var coll = null;
	try {
		coll = app.projects;
	} catch (eColl) {
		coll = null;
	}
	if (rlPresent(coll)) {
		try {
			n = coll.numProjects;
		} catch (eNum) {
			n = 0;
		}
	}
	if (typeof n !== 'number') {
		try {
			n = Number(n);
		} catch (eNum2) {
			n = 0;
		}
	}
	if (typeof n === 'number' && isFinite(n) && n > 0) {
		for (i = 0; i < n; i++) {
			proj = null;
			try {
				proj = coll[i];
			} catch (eGet) {}
			if (rlPresent(proj)) {
				count++;
				if (fn(proj, i) === true) break;
			}
		}
		return count;
	}
	try {
		proj = app.project;
	} catch (eProj) {
		proj = null;
	}
	if (rlPresent(proj) && rlPresent(proj.rootItem)) {
		count = 1;
		fn(proj, 0);
	}
	return count;
}

function rlFindProjectByKey(projectKey) {
	var wanted = rlToString(projectKey);
	var found = null;
	if (!wanted) return null;
	rlForEachProject(function (proj, idx) {
		if (rlProjectKeyOf(proj, idx) === wanted) {
			found = proj;
			return true;
		}
		return false;
	});
	return found;
}

function relinkerListProjects() {
	var out = { ok: true, hostVersion: RELINKER_HOST_VERSION, count: 0, projects: [], error: '' };
	if (typeof app === 'undefined' || !rlPresent(app)) {
		out.ok = false;
		out.error = 'app indisponivel';
		return rlJsonEncode(out);
	}
	rlForEachProject(function (proj, idx) {
		out.projects.push(rlProjectInfoOf(proj, idx));
		return false;
	});
	out.count = out.projects.length;
	if (out.count === 0) {
		out.ok = false;
		out.error = 'nenhum projeto aberto';
	}
	return rlJsonEncode(out);
}

function rlMediaSnapshot(it) {
	var snap = {
		nodeId: '',
		name: '',
		mediaPath: '',
		treePath: '',
		type: -1,
		typeName: 'UNKNOWN',
		offline: null,
		canChangeMediaPath: false,
		isSequence: false,
		errors: []
	};
	var ti;
	if (!rlPresent(it)) {
		snap.errors.push('item vazio');
		return snap;
	}
	try {
		snap.nodeId = rlToString(it.nodeId);
	} catch (eId) {
		rlAddError(snap.errors, 'nodeId', eId);
	}
	try {
		snap.name = rlToString(it.name);
	} catch (eName) {
		rlAddError(snap.errors, 'name', eName);
	}
	try {
		snap.treePath = rlToString(it.treePath);
	} catch (eTree) {
		rlAddError(snap.errors, 'treePath', eTree);
	}
	ti = rlItemTypeInfo(it);
	snap.type = ti.value;
	snap.typeName = ti.name;
	try {
		snap.mediaPath = rlToString(it.getMediaPath());
	} catch (ePath) {
		rlAddError(snap.errors, 'getMediaPath', ePath);
	}
	try {
		snap.offline = it.isOffline() ? true : false;
	} catch (eOff) {
		snap.offline = null;
		rlAddError(snap.errors, 'isOffline', eOff);
	}
	try {
		snap.canChangeMediaPath = it.canChangeMediaPath() ? true : false;
	} catch (eCan) {
		snap.canChangeMediaPath = false;
		rlAddError(snap.errors, 'canChangeMediaPath', eCan);
	}
	try {
		snap.isSequence = it.isSequence() ? true : false;
	} catch (eSeq) {
		snap.isSequence = false;
	}
	return snap;
}

function rlScanProjectInto(proj, idx, items, stats) {
	// Percorre um projeto e adiciona os itens offline em `items`,
	// marcando projeto de origem em cada um.
	var info = rlProjectInfoOf(proj, idx);
	var walk = rlWalkProject(function (it, parentPath, depth) {
		var ti = rlItemTypeInfo(it);
		var snap;
		if (ti.value !== RL_TYPE_CLIP && ti.value !== RL_TYPE_FILE) return false;
		snap = rlMediaSnapshot(it);
		if (snap.offline === true) {
			snap.bin = rlParentTreePath(snap.treePath);
			if (!snap.bin) snap.bin = rlToString(parentPath);
			snap.id = snap.nodeId;
			snap.path = snap.mediaPath;
			snap.canChange = snap.canChangeMediaPath;
			snap.projectKey = info.key;
			snap.projectName = info.name;
			snap.projectPath = info.path;
			items.push(snap);
		}
		return false;
	}, proj);
	stats.visited += walk.visited;
	stats.errorCount += walk.errorCount;
	if (walk.truncated) stats.truncated = true;
	stats.errors = stats.errors.concat(walk.errors);
	stats.projects.push({
		key: info.key,
		name: info.name,
		path: info.path,
		active: info.active,
		offlineCount: items.length - stats.itemsBefore,
		scanOk: walk.errorCount === 0
	});
}

function relinkerScanAll() {
	// Inventario de TODOS os projetos abertos (multi-projeto).
	var res = {
		ok: true,
		hostVersion: RELINKER_HOST_VERSION,
		mode: 'all',
		project: '',
		projectCount: 0,
		projects: [],
		count: 0,
		items: [],
		visited: 0,
		truncated: false,
		scanErrors: [],
		error: ''
	};
	var stats = { visited: 0, errorCount: 0, truncated: false, errors: [], projects: [], itemsBefore: 0 };
	if (typeof app === 'undefined' || !rlPresent(app)) {
		res.ok = false;
		res.error = 'app indisponivel';
		return rlJsonEncode(res);
	}
	res.projectCount = rlForEachProject(function (proj, idx) {
		stats.itemsBefore = res.items.length;
		try {
			rlScanProjectInto(proj, idx, res.items, stats);
		} catch (eScan) {
			stats.errorCount++;
			rlAddError(stats.errors, 'scan do projeto', eScan);
		}
		return false;
	});
	res.projects = stats.projects;
	res.visited = stats.visited;
	res.truncated = stats.truncated;
	res.scanErrors = stats.errors;
	res.count = res.items.length;
	if (stats.errorCount > 0) res.warning = 'alguns itens nao puderam ser lidos';
	if (res.projectCount === 0) {
		res.ok = false;
		res.error = 'no project';
	}
	return rlJsonEncode(res);
}

function relinkerScan() {
	var res = {
		ok: true,
		hostVersion: RELINKER_HOST_VERSION,
		mode: 'active',
		project: '',
		projectKey: '',
		count: 0,
		items: [],
		visited: 0,
		truncated: false,
		scanErrors: [],
		error: ''
	};
	var stats;
	var proj = null;
	var info;
	if (typeof app === 'undefined' || !rlPresent(app) || !rlPresent(app.project)) {
		res.ok = false;
		res.error = 'no project';
		return rlJsonEncode(res);
	}
	proj = app.project;
	try {
		if (!rlPresent(proj.rootItem)) {
			res.ok = false;
			res.error = 'no root item';
			return rlJsonEncode(res);
		}
	} catch (eRootCheck) {
		res.ok = false;
		res.error = 'no root item';
		return rlJsonEncode(res);
	}
	info = rlProjectInfoOf(proj, 0);
	res.project = info.name;
	res.projectKey = info.key;
	stats = { visited: 0, errorCount: 0, truncated: false, errors: [], projects: [], itemsBefore: 0 };
	rlScanProjectInto(proj, 0, res.items, stats);
	res.visited = stats.visited;
	res.truncated = stats.truncated;
	res.scanErrors = stats.errors;
	if (stats.errorCount > 0) res.warning = 'alguns itens nao puderam ser lidos';
	res.count = res.items.length;
	return rlJsonEncode(res);
}

function relinkerFind(id, projectKey) {
	var wanted = rlToString(id);
	var hit = null;
	var proj = null;
	if (!wanted) return null;
	if (rlTrim(rlToString(projectKey))) {
		proj = rlFindProjectByKey(projectKey);
		if (!rlPresent(proj)) return null;
	}
	rlWalkProject(function (it) {
		var nodeId = '';
		try {
			nodeId = rlToString(it.nodeId);
		} catch (e) {}
		if (nodeId === wanted) {
			hit = it;
			return true;
		}
		return false;
	}, proj);
	return hit;
}

function rlPathCaseInsensitive() {
	try {
		if (typeof Folder !== 'undefined' && Folder.fs === 'Macintosh') return false;
		if (typeof Folder !== 'undefined' && Folder.fs === 'Windows') return true;
	} catch (e) {}
	return true;
}

function rlNormalizePath(p) {
	var s = rlToString(p);
	var bs = String.fromCharCode(92);
	var out = '';
	var i;
	var c;
	for (i = 0; i < s.length; i++) {
		c = s.charAt(i);
		if (c === '/') c = bs;
		out += c;
	}
	if (out.length >= 2 && out.charAt(0) === '"' && out.charAt(out.length - 1) === '"') out = out.substring(1, out.length - 1);
	if (out.length >= 4 && out.charAt(0) === bs && out.charAt(1) === bs && out.charAt(2) === '?' && out.charAt(3) === bs) {
		if (out.length >= 8 && (out.charAt(4) === 'U' || out.charAt(4) === 'u') && (out.charAt(5) === 'N' || out.charAt(5) === 'n') && (out.charAt(6) === 'C' || out.charAt(6) === 'c') && out.charAt(7) === bs) {
			out = bs + bs + out.substring(8);
		} else {
			out = out.substring(4);
		}
	}
	if (rlPathCaseInsensitive()) out = out.toLowerCase();
	while (out.length > 3 && out.charAt(out.length - 1) === bs) out = out.substring(0, out.length - 1);
	return out;
}

function rlPathsEqual(a, b) {
	var sa = rlToString(a);
	var sb = rlToString(b);
	if (sa === sb) return true;
	if (!sa || !sb) return false;
	return rlNormalizePath(sa) === rlNormalizePath(sb);
}

function rlDescribeValue(v) {
	var t = typeof v;
	if (v === null) return 'null';
	if (t === 'undefined') return 'undefined';
	if (t === 'string') return v;
	if (t === 'number' || t === 'boolean') return String(v);
	return '[' + t + ']';
}

function rlChangeAcceptedReturn(v) {
	return v === 0 || v === true;
}

function rlTryChangeMediaPath(it, newPath, overrideChecks) {
	var r = {
		overrideChecks: overrideChecks ? true : false,
		callSucceeded: false,
		returnValue: '',
		returnType: '',
		successReturn: false,
		error: ''
	};
	var v;
	try {
		if (overrideChecks) v = it.changeMediaPath(newPath, true);
		else v = it.changeMediaPath(newPath);
		r.callSucceeded = true;
		r.returnType = typeof v;
		r.returnValue = rlDescribeValue(v);
		r.successReturn = rlChangeAcceptedReturn(v);
	} catch (e) {
		r.error = rlErrorText(e);
	}
	return r;
}

function rlTryRefreshMedia(it) {
	var r = { available: false, called: false, ok: false, returnValue: '', error: '' };
	var has = false;
	var v;
	if (!rlPresent(it)) {
		r.error = 'item vazio';
		return r;
	}
	try {
		has = !!it.refreshMedia;
	} catch (eHas) {
		has = false;
	}
	if (!has) {
		r.error = 'refreshMedia indisponivel';
		return r;
	}
	r.available = true;
	try {
		v = it.refreshMedia();
		r.called = true;
		r.ok = true;
		r.returnValue = rlDescribeValue(v);
	} catch (e) {
		r.error = rlErrorText(e);
	}
	return r;
}

function rlAttemptProblems(attempts) {
	var msgs = [];
	var i;
	var a;
	var label;
	for (i = 0; i < attempts.length; i++) {
		a = attempts[i];
		label = a.overrideChecks ? 'override' : 'normal';
		if (a.error) msgs.push(label + ': ' + a.error);
		else if (!a.successReturn) msgs.push(label + ': retorno ' + (a.returnValue || 'vazio'));
	}
	return msgs.join('; ');
}

function relinkerApply(json) {
	var out = {
		ok: false,
		hostVersion: RELINKER_HOST_VERSION,
		id: '',
		nodeId: '',
		target: '',
		found: false,
		forced: false,
		overrideAttempted: false,
		verified: false,
		pathMatches: false,
		offline: true,
		offlineKnown: false,
		online: false,
		previous: '',
		now: '',
		error: '',
		attempts: [],
		refresh: null,
		readBack: null,
		canChangeMediaPath: false
	};
	var parsed;
	var a;
	var id;
	var newPath;
	var it;
	var before;
	var mid;
	var after;
	var first;
	var second;
	var successReturn = false;
	var ai;
	var refresh;
	var pathBeforeRefresh;
	var pathMatches;
	var offlineKnown;
	var online;
	var detail;
	if (typeof json === 'string') parsed = rlJsonParse(json);
	else parsed = { ok: true, value: json, error: '' };
	if (!parsed.ok) {
		out.error = 'bad json: ' + parsed.error;
		return rlJsonEncode(out);
	}
	a = parsed.value;
	if (!rlPresent(a) || typeof a !== 'object') {
		out.error = 'bad json: esperava objeto';
		return rlJsonEncode(out);
	}
	var projectKey = '';
	id = rlToString(rlSafeGet(a, 'id'));
	if (!id) id = rlToString(rlSafeGet(a, 'nodeId'));
	newPath = rlToString(rlSafeGet(a, 'newPath'));
	if (!newPath) newPath = rlToString(rlSafeGet(a, 'target'));
	out.id = id;
	out.nodeId = id;
	out.target = newPath;
	if (!rlTrim(id)) {
		out.error = 'missing nodeId';
		return rlJsonEncode(out);
	}
	if (!rlTrim(newPath)) {
		out.error = 'missing newPath';
		return rlJsonEncode(out);
	}
	projectKey = rlToString(rlSafeGet(a, 'projectKey'));
	it = relinkerFind(id, projectKey);
	if (!rlPresent(it)) {
		out.error = rlTrim(projectKey) ? 'item not found (projeto indisponivel ou nodeId inexistente)' : 'item not found';
		return rlJsonEncode(out);
	}
	out.projectKey = projectKey;
	out.found = true;
	before = rlMediaSnapshot(it);
	out.previous = before.mediaPath;
	out.canChangeMediaPath = before.canChangeMediaPath;
	if (!before.canChangeMediaPath) {
		out.error = 'cannot change media path';
		out.readBack = before;
		out.now = before.mediaPath;
		out.offlineKnown = before.offline !== null;
		out.offline = before.offline === true;
		return rlJsonEncode(out);
	}
	first = rlTryChangeMediaPath(it, newPath, false);
	out.attempts.push(first);
	mid = rlMediaSnapshot(it);
	if (!rlPathsEqual(mid.mediaPath, newPath)) {
		out.overrideAttempted = true;
		second = rlTryChangeMediaPath(it, newPath, true);
		out.attempts.push(second);
	}
	for (ai = 0; ai < out.attempts.length; ai++) {
		if (out.attempts[ai].successReturn) successReturn = true;
	}
	after = rlMediaSnapshot(it);
	pathBeforeRefresh = rlPathsEqual(after.mediaPath, newPath);
	refresh = { available: false, called: false, ok: false, returnValue: '', error: 'nao chamado' };
	if (pathBeforeRefresh || successReturn) {
		refresh = rlTryRefreshMedia(it);
		if (refresh.called) after = rlMediaSnapshot(it);
	}
	out.refresh = refresh;
	pathMatches = rlPathsEqual(after.mediaPath, newPath);
	offlineKnown = after.offline !== null && typeof after.offline !== 'undefined';
	online = offlineKnown && after.offline === false;
	out.now = after.mediaPath;
	out.pathMatches = pathMatches;
	out.offlineKnown = offlineKnown;
	out.offline = after.offline === true;
	out.online = online;
	out.verified = pathMatches && online;
	out.ok = out.verified;
	out.forced = out.overrideAttempted && pathMatches;
	out.readBack = after;
	if (!pathMatches) {
		detail = rlAttemptProblems(out.attempts);
		out.error = 'read-back de getMediaPath nao confere com o destino';
		if (detail) out.error += '; ' + detail;
	} else if (!offlineKnown) {
		out.error = 'nao foi possivel confirmar isOffline';
	} else if (after.offline === true) {
		out.error = 'media continua offline apos changeMediaPath/refreshMedia';
	} else {
		out.error = '';
	}
	return rlJsonEncode(out);
}

function relinkerVerify(id, expectedPath, projectKey) {
	var out = {
		ok: false,
		hostVersion: RELINKER_HOST_VERSION,
		id: rlToString(id),
		nodeId: rlToString(id),
		found: false,
		mediaPath: '',
		path: '',
		treePath: '',
		bin: '',
		type: -1,
		typeName: 'UNKNOWN',
		offline: null,
		offlineKnown: false,
		online: false,
		canChangeMediaPath: false,
		canChange: false,
		expectedPath: rlToString(expectedPath),
		hasExpected: false,
		pathMatches: null,
		verified: false,
		error: ''
	};
	var it;
	var snap;
	if (!rlTrim(out.id)) {
		out.error = 'missing nodeId';
		return rlJsonEncode(out);
	}
	it = relinkerFind(out.id, projectKey);
	if (!rlPresent(it)) {
		out.error = 'item not found';
		return rlJsonEncode(out);
	}
	snap = rlMediaSnapshot(it);
	out.ok = true;
	out.found = true;
	out.mediaPath = snap.mediaPath;
	out.path = snap.mediaPath;
	out.treePath = snap.treePath;
	out.bin = rlParentTreePath(snap.treePath);
	out.type = snap.type;
	out.typeName = snap.typeName;
	out.offline = snap.offline;
	out.offlineKnown = snap.offline !== null && typeof snap.offline !== 'undefined';
	out.online = out.offlineKnown && snap.offline === false;
	out.canChangeMediaPath = snap.canChangeMediaPath;
	out.canChange = snap.canChangeMediaPath;
	out.hasExpected = rlTrim(out.expectedPath).length > 0;
	out.pathMatches = out.hasExpected ? rlPathsEqual(snap.mediaPath, out.expectedPath) : null;
	out.verified = out.online && (!out.hasExpected || out.pathMatches === true);
	out.readErrors = snap.errors;
	return rlJsonEncode(out);
}

function relinkerRefreshMedia(id, projectKey) {
	var out = { ok: false, hostVersion: RELINKER_HOST_VERSION, id: rlToString(id), found: false, refresh: null, mediaPath: '', offline: null, error: '' };
	var it;
	var snap;
	if (!rlTrim(out.id)) {
		out.error = 'missing nodeId';
		return rlJsonEncode(out);
	}
	it = relinkerFind(out.id, projectKey);
	if (!rlPresent(it)) {
		out.error = 'item not found';
		return rlJsonEncode(out);
	}
	out.found = true;
	out.refresh = rlTryRefreshMedia(it);
	snap = rlMediaSnapshot(it);
	out.mediaPath = snap.mediaPath;
	out.offline = snap.offline;
	out.ok = out.refresh.ok;
	if (!out.ok) out.error = out.refresh.error;
	return rlJsonEncode(out);
}

function rlReadQEPlaybackState() {
	var r = { known: false, isPlaying: false, source: '', error: '' };
	var qeReady = false;
	var qs = null;
	try {
		qeReady = typeof qe !== 'undefined' && rlPresent(qe);
	} catch (e0) {}
	if (!qeReady) {
		try {
			if (typeof app !== 'undefined' && rlPresent(app) && app.enableQE) app.enableQE();
		} catch (e1) {
			r.error = rlErrorText(e1);
		}
	}
	try {
		if (typeof qe !== 'undefined' && rlPresent(qe) && rlPresent(qe.project)) {
			try {
				if (qe.project.getActiveSequence) qs = qe.project.getActiveSequence();
			} catch (e2) {}
			if (!rlPresent(qs)) {
				try {
					qs = qe.project.activeSequence;
				} catch (e3) {}
			}
			if (rlPresent(qs) && rlPresent(qs.player) && typeof qs.player.isPlaying !== 'undefined') {
				r.known = true;
				r.isPlaying = qs.player.isPlaying ? true : false;
				r.source = 'qe';
			}
		}
	} catch (e) {
		if (!r.error) r.error = rlErrorText(e);
	}
	return r;
}

function relinkerPlayhead() {
	var out = {
		ok: true,
		hostVersion: RELINKER_HOST_VERSION,
		hasProject: false,
		hasSequence: false,
		project: '',
		sequenceName: '',
		positionKnown: false,
		positionSeconds: null,
		positionTicks: '',
		position: null,
		moving: false,
		movingKnown: false,
		isPlaying: false,
		playbackSource: '',
		playbackNote: 'estado de reproducao indisponivel pela API oficial',
		positionChangeKnown: false,
		positionChangedSinceLastCall: false,
		error: ''
	};
	var seq = null;
	var pos = null;
	var sec = null;
	var secKnown = false;
	var ticks = '';
	var sv;
	var sn;
	var nowMs;
	var playback;
	if (typeof app === 'undefined' || !rlPresent(app) || !rlPresent(app.project)) return rlJsonEncode(out);
	out.hasProject = true;
	try {
		out.project = rlToString(app.project.name);
	} catch (eProject) {}
	try {
		seq = app.project.activeSequence;
	} catch (eSeq) {
		out.error = rlErrorText(eSeq);
	}
	if (!rlPresent(seq)) return rlJsonEncode(out);
	out.hasSequence = true;
	try {
		out.sequenceName = rlToString(seq.name);
	} catch (eSeqName) {}
	try {
		pos = seq.getPlayerPosition();
	} catch (ePos) {
		out.error = rlErrorText(ePos);
	}
	if (rlPresent(pos)) {
		try {
			sv = pos.seconds;
			if (typeof sv === 'number' && isFinite(sv)) {
				sec = sv;
				secKnown = true;
			} else {
				sn = Number(sv);
				if (isFinite(sn)) {
					sec = sn;
					secKnown = true;
				}
			}
		} catch (eSeconds) {}
		try {
			ticks = rlToString(pos.ticks);
		} catch (eTicks) {}
		out.positionKnown = secKnown || ticks.length > 0;
		out.positionSeconds = secKnown ? sec : null;
		out.positionTicks = ticks;
		out.position = { seconds: out.positionSeconds, ticks: ticks };
		nowMs = new Date().getTime();
		if (secKnown && typeof RL_LAST_PLAYHEAD_SECONDS === 'number') {
			out.positionChangeKnown = true;
			out.positionChangedSinceLastCall = Math.abs(sec - RL_LAST_PLAYHEAD_SECONDS) > 0.000001;
		} else if (ticks && RL_LAST_PLAYHEAD_TICKS) {
			out.positionChangeKnown = true;
			out.positionChangedSinceLastCall = ticks !== RL_LAST_PLAYHEAD_TICKS;
		}
		if (secKnown) RL_LAST_PLAYHEAD_SECONDS = sec;
		if (ticks) RL_LAST_PLAYHEAD_TICKS = ticks;
		RL_LAST_PLAYHEAD_AT = nowMs;
	}
	playback = rlReadQEPlaybackState();
	if (playback.known) {
		out.movingKnown = true;
		out.moving = playback.isPlaying;
		out.isPlaying = playback.isPlaying;
		out.playbackSource = playback.source;
		out.playbackNote = '';
	} else if (playback.error) {
		out.playbackNote = 'estado de reproducao indisponivel; QE: ' + playback.error;
	}
	return rlJsonEncode(out);
}

function relinkerSaveProject(projectKey) {
	var out = { ok: false, hostVersion: RELINKER_HOST_VERSION, saved: false, error: '' };
	var proj = null;
	if (typeof app === 'undefined' || !rlPresent(app)) {
		out.error = 'app indisponivel';
		return rlJsonEncode(out);
	}
	if (rlTrim(rlToString(projectKey))) {
		proj = rlFindProjectByKey(projectKey);
	} else {
		try {
			proj = app.project;
		} catch (eProj) {
			proj = null;
		}
	}
	if (!rlPresent(proj)) {
		out.error = 'projeto nao encontrado (pode ter sido fechado)';
		return rlJsonEncode(out);
	}
	try {
		proj.save();
		out.ok = true;
		out.saved = true;
	} catch (eSave) {
		out.error = rlErrorText(eSave);
	}
	return rlJsonEncode(out);
}
