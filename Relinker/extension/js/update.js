/*
 * Version: 1.0.0
 * Relinker update.js — autoatualizacao CEP via GitHub Releases (noevfx/Premiere).
 *
 * Procura tags premiere-relinker-vX.Y.Z, baixa o asset Windows, confere SHA-256,
 * valida e extrai o ZIP em pasta temporaria e troca a extensao instalada com backup.
 * Nao remove pastas do usuario: a versao anterior e movida para _backups.
 */
(function () {
  "use strict";

  var EXT_ID = "com.noevfx.relinker";
  var REPO_API = "https://api.github.com/repos/noevfx/Premiere/releases?per_page=100";
  var TAG_RE = /^premiere-relinker-v(\d+\.\d+\.\d+)$/i;
  var ZIP_PREFIX = EXT_ID + "/";
  var USER_AGENT = "NoeVFX-Relinker-Updater/1.0";
  var MAX_API_BYTES = 4 * 1024 * 1024;
  var MAX_ZIP_BYTES = 80 * 1024 * 1024;
  var MAX_UNPACKED_BYTES = 120 * 1024 * 1024;
  var MAX_ZIP_FILES = 500;

  function unavailableApi(reason) {
    function fail() {
      return Promise.resolve({ ok: false, error: reason });
    }
    return {
      check: fail,
      apply: fail,
      parseReleases: function () { return { ok: false, error: reason }; },
      readInstalledVersion: function () { return null; },
      assetNameForVersion: assetNameForVersion,
      isAllowedAssetUrl: isAllowedAssetUrl,
    };
  }

  function assetNameForVersion(version) {
    return "Relinker " + version + " (Windows).zip";
  }

  function normalizeVersion(v) {
    var m = String(v == null ? "" : v).match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return null;
    return String(Number(m[1])) + "." + String(Number(m[2])) + "." + String(Number(m[3]));
  }

  function verTuple(v) {
    var m = String(v || "").match(/\d+/g) || [];
    return [Number(m[0] || 0), Number(m[1] || 0), Number(m[2] || 0)];
  }

  function cmpVer(a, b) {
    var x = verTuple(a), y = verTuple(b);
    for (var i = 0; i < 3; i++) {
      if (x[i] !== y[i]) return x[i] - y[i];
    }
    return 0;
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function isAllowedAssetUrl(u, version) {
    var v = normalizeVersion(version);
    if (!v || typeof u !== "string") return false;
    var ev = escapeRegExp(v);
    var re = new RegExp(
      "^https:\\/\\/github\\.com\\/noevfx\\/Premiere\\/releases\\/download\\/premiere-relinker-v" + ev +
      "\\/Relinker(?:%20| )" + ev + "(?:%20| )(?:\\(|%28)Windows(?:\\)|%29)\\.zip$",
      "i"
    );
    return re.test(u);
  }

  var req = (typeof require === "function") ? require : (typeof window !== "undefined" && window.cep_node && window.cep_node.require);
  if (!req) {
    var noNode = unavailableApi("Node.js indisponivel no painel CEP.");
    if (typeof window !== "undefined") window.RelinkerUpdate = noNode;
    if (typeof module !== "undefined" && module.exports) module.exports = noNode;
    return;
  }

  var fs, path, os, crypto, zlib, https, urlMod;
  try {
    fs = req("fs");
    path = req("path");
    os = req("os");
    crypto = req("crypto");
    zlib = req("zlib");
    https = req("https");
    urlMod = req("url");
  } catch (e) {
    var missing = unavailableApi("Modulos Node.js indisponiveis: " + (e.message || e));
    if (typeof window !== "undefined") window.RelinkerUpdate = missing;
    if (typeof module !== "undefined" && module.exports) module.exports = missing;
    return;
  }

  function sha256Hex(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
  }

  function hostIsWithin(host, domain) {
    host = String(host || "").toLowerCase();
    domain = String(domain || "").toLowerCase();
    return host === domain || (host.length > domain.length && host.slice(host.length - domain.length - 1) === "." + domain);
  }

  function isAllowedDownloadHost(host, api) {
    host = String(host || "").toLowerCase();
    if (api) return host === "api.github.com";
    if (host === "github.com") return true;
    if (host === "github-cloud.s3.amazonaws.com") return true;
    return hostIsWithin(host, "githubusercontent.com");
  }

  function parseUrl(target) {
    if (urlMod.URL) {
      var u = new urlMod.URL(target);
      return {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: (u.pathname || "/") + (u.search || ""),
      };
    }
    return urlMod.parse(target);
  }

  function resolveUrl(base, location) {
    if (urlMod.URL) return new urlMod.URL(location, base).toString();
    return urlMod.resolve(base, location);
  }

  /* GET HTTPS pequeno, com limite de bytes e redirecionamentos controlados. */
  function requestBuffer(targetUrl, options, redirects) {
    options = options || {};
    redirects = redirects == null ? 5 : redirects;
    var maxBytes = options.maxBytes || MAX_API_BYTES;
    var timeoutMs = options.timeout || 30000;
    var api = !!options.api;

    return new Promise(function (resolve, reject) {
      var finished = false;
      function finish(err, data) {
        if (finished) return;
        finished = true;
        if (err) reject(err);
        else resolve(data);
      }

      var parsed;
      try {
        parsed = parseUrl(targetUrl);
      } catch (e) {
        finish(new Error("URL invalida."));
        return;
      }
      if (!parsed || parsed.protocol !== "https:" || !parsed.hostname) {
        finish(new Error("Somente HTTPS e aceito."));
        return;
      }
      if (!isAllowedDownloadHost(parsed.hostname, api)) {
        finish(new Error("Host de download recusado: " + parsed.hostname));
        return;
      }

      var reqOpts = {
        protocol: "https:",
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.path || "/",
        method: "GET",
        headers: {
          "User-Agent": USER_AGENT,
          "Accept": api ? "application/vnd.github+json" : "application/octet-stream",
        },
      };

      var request = https.request(reqOpts, function (res) {
        var status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          if (redirects <= 0) {
            res.resume();
            finish(new Error("Excesso de redirecionamentos."));
            return;
          }
          var next = resolveUrl(targetUrl, res.headers.location);
          res.resume();
          resolve(requestBuffer(next, options, redirects - 1));
          return;
        }
        if (status !== 200) {
          res.resume();
          finish(new Error("HTTP " + status + " ao acessar o GitHub."));
          return;
        }

        var chunks = [];
        var total = 0;
        var tooLarge = false;
        res.on("data", function (chunk) {
          if (tooLarge) return;
          total += chunk.length;
          if (total > maxBytes) {
            tooLarge = true;
            if (request.abort) request.abort();
            finish(new Error("Resposta maior que o limite de seguranca."));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", function () {
          if (!tooLarge) finish(null, Buffer.concat(chunks));
        });
        res.on("error", function (err) { finish(err); });
      });

      request.on("error", function (err) { finish(err); });
      if (request.setTimeout) {
        request.setTimeout(timeoutMs, function () {
          if (request.abort) request.abort();
          finish(new Error("Tempo esgotado ao acessar o GitHub."));
        });
      }
      request.end();
    });
  }

  function digestFromBody(body, wantName) {
    var lines = String(body || "").split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf(wantName) !== -1) {
        var m = lines[i].match(/\b([0-9a-fA-F]{64})\b/);
        if (m) return m[1].toLowerCase();
      }
    }
    return "";
  }

  function parseReleases(releases, currentVer) {
    var cur = normalizeVersion(currentVer) || "1.0.0";
    if (!Array.isArray(releases)) {
      return { ok: false, error: "Resposta invalida do GitHub." };
    }

    var bestTag = null;
    var bestRel = null;
    for (var i = 0; i < releases.length; i++) {
      var rel = releases[i];
      if (!rel || rel.draft || rel.prerelease) continue;
      var tm = String(rel.tag_name || "").match(TAG_RE);
      if (!tm) continue;
      var v = normalizeVersion(tm[1]);
      if (!v) continue;
      if (!bestTag || cmpVer(v, bestTag) > 0) {
        bestTag = v;
        bestRel = rel;
      }
    }

    if (!bestTag || !bestRel) {
      return {
        ok: true,
        current: cur,
        latest: cur,
        newer: false,
        canApply: false,
        reason: "nenhuma release do Relinker encontrada",
      };
    }

    var newer = cmpVer(bestTag, cur) > 0;
    var wantName = assetNameForVersion(bestTag);
    var assets = Array.isArray(bestRel.assets) ? bestRel.assets : [];
    var asset = null;
    for (var j = 0; j < assets.length; j++) {
      if (assets[j] && String(assets[j].name || "").toLowerCase() === wantName.toLowerCase()) {
        asset = assets[j];
        break;
      }
    }

    var url = asset ? String(asset.browser_download_url || "") : "";
    var sha = asset ? String(asset.digest || "").toLowerCase().replace(/^sha256:/, "") : "";
    if (!/^[0-9a-f]{64}$/.test(sha)) sha = digestFromBody(bestRel.body, wantName);

    var validUrl = isAllowedAssetUrl(url, bestTag);
    var validSha = /^[0-9a-f]{64}$/.test(sha);
    var canApply = newer && !!asset && validUrl && validSha;
    var reason = "";
    if (newer) {
      if (!asset) reason = "asset Windows ausente na release";
      else if (!validUrl) reason = "URL do asset recusada";
      else if (!validSha) reason = "SHA-256 ausente na release";
    }

    return {
      ok: true,
      current: cur,
      latest: bestTag,
      newer: newer,
      canApply: canApply,
      asset: url,
      assetName: wantName,
      assetSize: asset ? Number(asset.size || 0) : 0,
      sha256: sha,
      releaseUrl: String(bestRel.html_url || ""),
      publishedAt: String(bestRel.published_at || ""),
      reason: reason,
    };
  }

  function readVersionFromDir(dir) {
    try {
      var xml = fs.readFileSync(path.join(dir, "CSXS", "manifest.xml"), "utf8");
      var m = xml.match(/ExtensionBundleVersion=["'](\d+\.\d+\.\d+)["']/);
      return m ? normalizeVersion(m[1]) : null;
    } catch (e) {
      return null;
    }
  }

  function readInstalledVersion() {
    try {
      if (typeof __dirname !== "undefined") {
        var v = readVersionFromDir(path.join(__dirname, ".."));
        if (v) return v;
      }
    } catch (e) { /* fallback abaixo */ }
    return "1.0.0";
  }

  /* ---------- CRC32 e leitura segura de ZIP ---------- */
  var CRC_TABLE = null;
  function crc32(buf) {
    if (!CRC_TABLE) {
      CRC_TABLE = [];
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) {
          c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xffffffff;
    for (var i = 0; i < buf.length; i++) {
      crc = (CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function hasControlChars(s) {
    for (var i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) < 32) return true;
    }
    return false;
  }

  function validateZipEntryName(name) {
    if (!name || typeof name !== "string") throw new Error("ZIP contem nome vazio.");
    if (name.length > 240) throw new Error("ZIP contem caminho longo demais.");
    if (hasControlChars(name)) throw new Error("ZIP contem caractere de controle no nome.");
    if (name.indexOf("\\") !== -1) throw new Error("ZIP contem barra invertida no nome.");
    if (name.charAt(0) === "/" || /^[A-Za-z]:/.test(name)) throw new Error("ZIP contem caminho absoluto.");

    var clean = name;
    while (clean.charAt(clean.length - 1) === "/") clean = clean.slice(0, -1);
    if (!clean) throw new Error("ZIP contem entrada de diretorio raiz invalida.");

    var reserved = { CON: 1, PRN: 1, AUX: 1, NUL: 1 };
    for (var r = 1; r <= 9; r++) {
      reserved["COM" + r] = 1;
      reserved["LPT" + r] = 1;
    }
    var parts = clean.split("/");
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || part === "." || part === "..") throw new Error("ZIP contem traversal: " + name);
      if (/[<>:"|?*]/.test(part)) throw new Error("ZIP contem nome invalido no Windows: " + name);
      if (/[. ]$/.test(part)) throw new Error("ZIP contem nome ambiguo no Windows: " + name);
      var base = part.split(".")[0].toUpperCase();
      if (reserved[base]) throw new Error("ZIP contem nome reservado do Windows: " + name);
    }
    return true;
  }

  function validateRelativePath(rel) {
    validateZipEntryName(rel);
    if (rel.charAt(rel.length - 1) === "/") throw new Error("Caminho relativo de diretorio nao permitido.");
    return true;
  }

  function parseZipEntries(buf) {
    if (!buf || buf.length < 22) throw new Error("ZIP invalido ou vazio.");
    if (!zlib.inflateRawSync) throw new Error("zlib.inflateRawSync indisponivel neste Node do CEP.");

    var min = Math.max(0, buf.length - 22 - 65535);
    var eocd = -1;
    for (var i = buf.length - 22; i >= min; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("ZIP invalido: fim do diretorio nao encontrado.");
    if (buf.readUInt16LE(eocd + 4) !== 0 || buf.readUInt16LE(eocd + 6) !== 0) {
      throw new Error("ZIP multi-volume nao suportado.");
    }

    var count = buf.readUInt16LE(eocd + 10);
    var cdSize = buf.readUInt32LE(eocd + 12);
    var cdOff = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
      throw new Error("ZIP64 nao suportado.");
    }
    if (cdOff + cdSize > buf.length) throw new Error("ZIP corrompido: diretorio fora do arquivo.");

    var files = [];
    var byName = Object.create(null);
    var seenLower = Object.create(null);
    var totalUnpacked = 0;
    var pos = cdOff;

    for (var n = 0; n < count; n++) {
      if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error("ZIP corrompido: diretorio central invalido.");
      }
      var flags = buf.readUInt16LE(pos + 8);
      var method = buf.readUInt16LE(pos + 10);
      var crc = buf.readUInt32LE(pos + 16);
      var compSize = buf.readUInt32LE(pos + 20);
      var size = buf.readUInt32LE(pos + 24);
      var nameLen = buf.readUInt16LE(pos + 28);
      var extraLen = buf.readUInt16LE(pos + 30);
      var commLen = buf.readUInt16LE(pos + 32);
      var diskStart = buf.readUInt16LE(pos + 34);
      var externalAttr = buf.readUInt32LE(pos + 38);
      var locOff = buf.readUInt32LE(pos + 42);
      if (pos + 46 + nameLen + extraLen + commLen > buf.length) throw new Error("ZIP corrompido: nome fora do arquivo.");
      var name = buf.toString("utf8", pos + 46, pos + 46 + nameLen);
      pos += 46 + nameLen + extraLen + commLen;

      validateZipEntryName(name);
      if (diskStart !== 0) throw new Error("ZIP multi-volume nao suportado.");
      if (flags & 1) throw new Error("ZIP criptografado nao suportado.");
      if (compSize === 0xffffffff || size === 0xffffffff || locOff === 0xffffffff) {
        throw new Error("ZIP64 nao suportado.");
      }
      var unixMode = Math.floor(externalAttr / 65536) & 0xffff;
      if ((unixMode & 0xf000) === 0xa000) throw new Error("ZIP com link simbolico recusado.");

      var lower = name.toLowerCase();
      if (seenLower[lower]) throw new Error("ZIP contem nomes duplicados: " + name);
      seenLower[lower] = true;

      var isDir = name.charAt(name.length - 1) === "/";
      if (isDir) continue;
      if (method !== 0 && method !== 8) throw new Error("Metodo ZIP nao suportado em " + name + ": " + method);
      if (files.length >= MAX_ZIP_FILES) throw new Error("ZIP contem arquivos demais.");
      totalUnpacked += size;
      if (totalUnpacked > MAX_UNPACKED_BYTES) throw new Error("ZIP descompactado excede o limite de seguranca.");
      if (locOff + 30 > buf.length || buf.readUInt32LE(locOff) !== 0x04034b50) {
        throw new Error("ZIP corrompido: cabecalho local invalido.");
      }
      var locNameLen = buf.readUInt16LE(locOff + 26);
      var locExtraLen = buf.readUInt16LE(locOff + 28);
      var dataStart = locOff + 30 + locNameLen + locExtraLen;
      if (dataStart + compSize > buf.length) throw new Error("ZIP corrompido: dados fora do arquivo.");

      var compressed = buf.slice(dataStart, dataStart + compSize);
      var data;
      if (method === 0) {
        if (compSize !== size) throw new Error("ZIP inconsistente em " + name + ".");
        data = compressed;
      } else {
        try {
          data = zlib.inflateRawSync(compressed);
        } catch (e) {
          throw new Error("Falha ao descompactar " + name + ".");
        }
      }
      if (data.length !== size) throw new Error("Tamanho descompactado invalido em " + name + ".");
      if ((crc32(data) >>> 0) !== (crc >>> 0)) throw new Error("CRC invalido em " + name + ".");

      files.push({ name: name, data: data, size: size });
      byName[name] = data;
    }

    return { files: files, byName: byName, totalUnpacked: totalUnpacked };
  }

  function verifyPackage(parsed, expectedVersion) {
    var required = [
      "CSXS/manifest.xml",
      "index.html",
      "js/main.js",
      "js/update.js",
      "jsx/host.jsx",
      "core/relinker_core.py",
      ".noevfx-install.json",
    ];
    for (var i = 0; i < required.length; i++) {
      if (!parsed.byName[ZIP_PREFIX + required[i]]) {
        throw new Error("Pacote incompleto: " + required[i] + " ausente.");
      }
    }

    var xml = parsed.byName[ZIP_PREFIX + "CSXS/manifest.xml"].toString("utf8");
    if (!new RegExp("ExtensionBundleId=[\"']" + escapeRegExp(EXT_ID) + "[\"']").test(xml)) {
      throw new Error("ExtensionBundleId incorreto no pacote.");
    }
    var mv = xml.match(/ExtensionBundleVersion=["'](\d+\.\d+\.\d+)["']/);
    if (!mv || normalizeVersion(mv[1]) !== normalizeVersion(expectedVersion)) {
      throw new Error("Versao do manifest difere da release anunciada.");
    }

    var meta;
    try {
      meta = JSON.parse(parsed.byName[ZIP_PREFIX + ".noevfx-install.json"].toString("utf8"));
    } catch (e) {
      throw new Error("Manifesto de instalacao invalido.");
    }
    if (!meta || meta.extensionId !== EXT_ID || normalizeVersion(meta.version) !== normalizeVersion(expectedVersion)) {
      throw new Error("Manifesto de instalacao nao confere com a versao.");
    }
    if (!Array.isArray(meta.files)) throw new Error("Manifesto de instalacao sem lista de arquivos.");

    var listed = Object.create(null);
    for (var m = 0; m < meta.files.length; m++) {
      var f = meta.files[m] || {};
      var rel = String(f.path || "");
      validateRelativePath(rel);
      if (rel === ".noevfx-install.json") throw new Error("Manifesto de instalacao nao pode assinar a si mesmo.");
      var full = ZIP_PREFIX + rel;
      var data = parsed.byName[full];
      if (!data) throw new Error("Arquivo do manifesto ausente no ZIP: " + rel);
      if (Number(f.size) !== data.length) throw new Error("Tamanho nao confere em " + rel + ".");
      if (String(f.sha256 || "").toLowerCase() !== sha256Hex(data)) throw new Error("SHA-256 interno nao confere em " + rel + ".");
      listed[rel.toLowerCase()] = true;
    }

    for (var z = 0; z < parsed.files.length; z++) {
      var nm = parsed.files[z].name;
      if (nm.slice(0, ZIP_PREFIX.length) !== ZIP_PREFIX) continue;
      var relName = nm.slice(ZIP_PREFIX.length);
      if (relName === ".noevfx-install.json") continue;
      if (!listed[relName.toLowerCase()]) throw new Error("Arquivo fora do manifesto de instalacao: " + relName);
    }
    return true;
  }

  function ensureDir(dir) {
    if (fs.existsSync(dir)) return;
    var parent = path.dirname(dir);
    if (parent && parent !== dir) ensureDir(parent);
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      if (!fs.existsSync(dir)) throw e;
    }
  }

  function pathInside(base, target) {
    var rel = path.relative(path.resolve(base), path.resolve(target));
    return rel === "" || (rel && rel.indexOf("..") !== 0 && !path.isAbsolute(rel));
  }

  function zipNameToPath(base, name) {
    var parts = name.split("/");
    var out = base;
    for (var i = 0; i < parts.length; i++) {
      if (parts[i]) out = path.join(out, parts[i]);
    }
    return out;
  }

  function extractZipTree(parsed, dest) {
    ensureDir(dest);
    for (var i = 0; i < parsed.files.length; i++) {
      var f = parsed.files[i];
      var target = zipNameToPath(dest, f.name);
      if (!pathInside(dest, target)) throw new Error("Caminho de extracao fora da pasta temporaria.");
      ensureDir(path.dirname(target));
      fs.writeFileSync(target, f.data);
    }
  }

  function copyFile(src, dst) {
    var data = fs.readFileSync(src);
    fs.writeFileSync(dst, data);
  }

  function copyDirectory(src, dst) {
    var st = fs.lstatSync(src);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("Origem de instalacao invalida.");
    if (fs.existsSync(dst)) throw new Error("Pasta de preparacao ja existe.");
    fs.mkdirSync(dst);
    var names = fs.readdirSync(src).sort();
    for (var i = 0; i < names.length; i++) {
      var s = path.join(src, names[i]);
      var d = path.join(dst, names[i]);
      var lst = fs.lstatSync(s);
      if (lst.isSymbolicLink()) throw new Error("Link simbolico recusado na instalacao: " + names[i]);
      if (lst.isDirectory()) copyDirectory(s, d);
      else if (lst.isFile()) copyFile(s, d);
      else throw new Error("Tipo de arquivo nao suportado na instalacao: " + names[i]);
    }
  }

  function removeTree(p) {
    if (!fs.existsSync(p)) return;
    var st = fs.lstatSync(p);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      var names = fs.readdirSync(p);
      for (var i = 0; i < names.length; i++) removeTree(path.join(p, names[i]));
      fs.rmdirSync(p);
    } else {
      fs.unlinkSync(p);
    }
  }

  function createTempRoot() {
    for (var i = 0; i < 20; i++) {
      var token = process.pid + "-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 0xffffff).toString(36);
      var p = path.join(os.tmpdir(), "relinker-update-" + token);
      if (!fs.existsSync(p)) {
        fs.mkdirSync(p);
        return p;
      }
    }
    throw new Error("Nao consegui criar pasta temporaria.");
  }

  function isOwnTempRoot(p) {
    var base = path.resolve(os.tmpdir()).toLowerCase();
    var full = path.resolve(p).toLowerCase();
    return full.indexOf(path.join(base, "relinker-update-").toLowerCase()) === 0;
  }

  function cleanupTemp(p) {
    if (!p || !isOwnTempRoot(p)) return;
    try { removeTree(p); } catch (e) { /* limpeza temporaria nao deve esconder erro principal */ }
  }

  function installPaths() {
    var appdata = process.env.APPDATA;
    if (!appdata) throw new Error("APPDATA nao encontrado; este atualizador e para Windows.");
    var extensionsRoot = path.resolve(appdata, "Adobe", "CEP", "extensions");
    var dest = path.join(extensionsRoot, EXT_ID);
    if (path.basename(dest).toLowerCase() !== EXT_ID.toLowerCase()) {
      throw new Error("Destino de instalacao invalido.");
    }
    return { extensionsRoot: extensionsRoot, dest: dest };
  }

  function timestamp() {
    var d = new Date();
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function uniqueBackupPath(extensionsRoot, oldVersion) {
    var safe = String(oldVersion || "desconhecida").replace(/[^0-9A-Za-z._-]/g, "_");
    var dir = path.join(extensionsRoot, "_backups", EXT_ID);
    var base = path.join(dir, EXT_ID + "-" + safe + "-" + timestamp());
    if (!fs.existsSync(base)) return base;
    return base + "-" + Math.floor(Math.random() * 0xffffff).toString(36);
  }

  function installExtracted(sourceDir, expectedVersion) {
    var paths = installPaths();
    ensureDir(paths.extensionsRoot);

    var realSource = path.resolve(sourceDir);
    var expectSource = path.resolve(paths.extensionsRoot);
    if (!pathInside(expectSource, realSource) && !pathInside(os.tmpdir(), realSource)) {
      throw new Error("Origem da atualizacao fora das pastas permitidas.");
    }

    var token = process.pid + "-" + Date.now().toString(36) + "-" + Math.floor(Math.random() * 0xffffff).toString(36);
    var staging = path.join(paths.extensionsRoot, "." + EXT_ID + ".new-" + token);
    var backupPath = null;
    var movedAway = false;
    var installed = false;

    try {
      copyDirectory(sourceDir, staging);

      if (fs.existsSync(paths.dest)) {
        var st = fs.lstatSync(paths.dest);
        if (!st.isDirectory() || st.isSymbolicLink()) {
          throw new Error("O destino existe, mas nao e uma pasta normal de extensao.");
        }
        var oldVersion = readVersionFromDir(paths.dest) || "desconhecida";
        backupPath = uniqueBackupPath(paths.extensionsRoot, oldVersion);
        ensureDir(path.dirname(backupPath));
        fs.renameSync(paths.dest, backupPath);
        movedAway = true;
      }

      try {
        fs.renameSync(staging, paths.dest);
        installed = true;
      } catch (moveErr) {
        if (movedAway && !fs.existsSync(paths.dest)) {
          try {
            fs.renameSync(backupPath, paths.dest);
            movedAway = false;
          } catch (rollbackErr) {
            moveErr.message += " (tambem falhou a restauracao do backup: " + (rollbackErr.message || rollbackErr) + ")";
          }
        }
        throw moveErr;
      }

      return {
        installDir: paths.dest,
        backupPath: backupPath,
      };
    } catch (e) {
      if (!installed && fs.existsSync(staging)) {
        try { removeTree(staging); } catch (cleanupErr) { /* staging criado por este processo */ }
      }
      throw e;
    }
  }

  function notify(cb, stage, details) {
    if (typeof cb !== "function") return;
    var evt = { stage: stage };
    details = details || {};
    for (var k in details) {
      if (Object.prototype.hasOwnProperty.call(details, k)) evt[k] = details[k];
    }
    try { cb(evt); } catch (e) { /* callback de interface nao deve abortar a atualizacao */ }
  }

  function check(currentOverride) {
    return Promise.resolve().then(function () {
      var cur = normalizeVersion(currentOverride) || readInstalledVersion();
      return requestBuffer(REPO_API, { api: true, maxBytes: MAX_API_BYTES, timeout: 30000 }).then(function (buf) {
        var data;
        try {
          data = JSON.parse(buf.toString("utf8"));
        } catch (e) {
          return { ok: false, error: "JSON invalido do GitHub." };
        }
        return parseReleases(data, cur);
      });
    }).catch(function (e) {
      return { ok: false, error: e.message || String(e) };
    });
  }

  function apply(info, onProgress) {
    var tempRoot = null;
    return Promise.resolve().then(function () {
      if (!info || info.ok === false) throw new Error("Resultado de verificacao invalido.");
      if (!info.canApply) throw new Error(info.reason || "Nao ha atualizacao aplicavel.");
      var version = normalizeVersion(info.latest);
      if (!version) throw new Error("Versao alvo invalida.");
      if (!isAllowedAssetUrl(info.asset, version)) throw new Error("URL do asset recusada.");
      if (!/^[0-9a-f]{64}$/i.test(String(info.sha256 || ""))) throw new Error("SHA-256 ausente ou invalido.");

      notify(onProgress, "download-start", { version: version });
      return requestBuffer(info.asset, { maxBytes: MAX_ZIP_BYTES, timeout: 120000 }).then(function (zipBuf) {
        if (info.assetSize && zipBuf.length !== Number(info.assetSize)) {
          throw new Error("Tamanho do ZIP baixado nao confere com o asset da release.");
        }

        tempRoot = createTempRoot();
        var zipPath = path.join(tempRoot, assetNameForVersion(version));
        fs.writeFileSync(zipPath, zipBuf);

        notify(onProgress, "verify-sha256", { version: version });
        var gotSha = sha256Hex(zipBuf);
        if (gotSha !== String(info.sha256).toLowerCase()) {
          throw new Error("SHA-256 nao confere; instalacao cancelada.");
        }

        notify(onProgress, "verify-zip", { version: version });
        var parsed = parseZipEntries(zipBuf);
        verifyPackage(parsed, version);

        // O runtime python/ tambem entra na troca atomica: a pasta antiga e movida
        // inteira para backup, sem sobrescrever python.exe/DLLs em uso no destino.
        notify(onProgress, "extract", { version: version });
        var extractDir = path.join(tempRoot, "extracted");
        extractZipTree(parsed, extractDir);
        var sourceDir = path.join(extractDir, EXT_ID);
        if (!fs.existsSync(path.join(sourceDir, "CSXS", "manifest.xml"))) {
          throw new Error("Pasta da extensao ausente apos extracao.");
        }

        notify(onProgress, "install", { version: version });
        var installed = installExtracted(sourceDir, version);
        notify(onProgress, "done", { version: version });

        return {
          ok: true,
          version: version,
          current: info.current || null,
          asset: info.asset,
          sha256: gotSha,
          installDir: installed.installDir,
          backupPath: installed.backupPath,
          requiresReload: true,
          restartRequired: true,
          message: "Atualizacao instalada. Reabra o Premiere Pro ou feche e abra o painel Relinker para carregar a nova versao.",
        };
      });
    }).then(function (result) {
      cleanupTemp(tempRoot);
      return result;
    }, function (err) {
      cleanupTemp(tempRoot);
      throw err;
    }).catch(function (e) {
      notify(onProgress, "error", { error: e.message || String(e) });
      return { ok: false, error: e.message || String(e), requiresReload: false };
    });
  }

  var api = {
    extensionId: EXT_ID,
    repoApi: REPO_API,
    assetNameForVersion: assetNameForVersion,
    isAllowedAssetUrl: isAllowedAssetUrl,
    parseReleases: parseReleases,
    readInstalledVersion: readInstalledVersion,
    check: check,
    apply: apply,
    _test: {
      crc32: crc32,
      parseZipEntries: parseZipEntries,
      validateZipEntryName: validateZipEntryName,
      verifyPackage: verifyPackage,
    },
  };

  if (typeof window !== "undefined") window.RelinkerUpdate = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
