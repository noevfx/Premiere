/*
 * 35-update.js — auto-atualizacao via GitHub Releases (noevfx/Premiere).
 *
 * Procura tags premiere-toolkit-vX.Y.Z, confere o SHA-256 do zip da plataforma
 * e instala na pasta local de plugins UXP sem precisar rodar instalador manual.
 */
var PT = PT || {};
PT.update = (function () {
  "use strict";

  var REPO_API = "https://api.github.com/repos/noevfx/Premiere/releases?per_page=20";
  var ASSET_RE = /^https:\/\/github\.com\/noevfx\/Premiere\/releases\/download\/premiere-toolkit-v\d+\.\d+\.\d+\/Premiere(?:%20|\.| )Toolkit(?:%20|\.| )\d+\.\d+\.\d+(?:%20|\.| )(?:\(?(?:Windows|Mac)\)?)\.zip$/i;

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

  function parseReleases(releases, currentVer, isMac) {
    if (!Array.isArray(releases)) {
      return { ok: false, error: "Resposta invalida do GitHub." };
    }
    var bestTag = null;
    var bestRel = null;
    for (var i = 0; i < releases.length; i++) {
      var rel = releases[i];
      if (!rel || rel.draft || rel.prerelease) continue;
      var tm = String(rel.tag_name || "").match(/^premiere-toolkit-v(\d+\.\d+\.\d+)$/i);
      if (!tm) continue;
      if (!bestTag || cmpVer(tm[1], bestTag) > 0) {
        bestTag = tm[1];
        bestRel = rel;
      }
    }
    if (!bestTag || !bestRel) {
      return {
        ok: true,
        current: currentVer,
        latest: currentVer,
        newer: false,
        canApply: false,
      };
    }

    var newer = cmpVer(bestTag, currentVer) > 0;
    var wantSpace = "Premiere Toolkit " + bestTag + (isMac ? " (Mac).zip" : " (Windows).zip");
    var wantDot = "Premiere.Toolkit." + bestTag + (isMac ? ".Mac.zip" : ".Windows.zip");
    var assets = Array.isArray(bestRel.assets) ? bestRel.assets : [];
    var asset = null;
    for (var j = 0; j < assets.length; j++) {
      var an = assets[j] && assets[j].name;
      if (an === wantSpace || an === wantDot) {
        asset = assets[j];
        break;
      }
    }

    var url = asset ? String(asset.browser_download_url || "") : "";
    var sha = asset ? String(asset.digest || "").toLowerCase().replace(/^sha256:/, "") : "";
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      var body = String(bestRel.body || "");
      var lines = body.split(/\r?\n/);
      for (var k = 0; k < lines.length; k++) {
        if (lines[k].indexOf(wantSpace) !== -1 || lines[k].indexOf(wantDot) !== -1) {
          var hm = lines[k].match(/\b([0-9a-fA-F]{64})\b/);
          if (hm) { sha = hm[1].toLowerCase(); break; }
        }
      }
    }

    var canApply = newer && !!asset && ASSET_RE.test(url) && /^[0-9a-f]{64}$/.test(sha);
    return {
      ok: true,
      current: currentVer,
      latest: bestTag,
      newer: newer,
      canApply: canApply,
      asset: url,
      sha256: sha,
      reason: !newer ? "" : !asset ? "pacote da plataforma ausente na release" : !sha ? "SHA-256 ausente na release" : "",
    };
  }

  async function readInstalledVersion() {
    try {
      var uxp = require("uxp");
      var lfs = uxp && uxp.storage && uxp.storage.localFileSystem;
      if (lfs && typeof lfs.getPluginFolder === "function") {
        var folder = await lfs.getPluginFolder();
        var entry = await folder.getEntry("manifest.json");
        var raw = await entry.read();
        var m = JSON.parse(raw);
        if (m && m.version) return String(m.version);
      }
    } catch (e) { /* ambiente de teste ou sem acesso */ }
    return PT.VERSION || "1.0.2";
  }

  async function check(currentOverride) {
    var cur = currentOverride || (await readInstalledVersion());
    if (typeof fetch === "function") {
      try {
        var res = await fetch(REPO_API, {
          headers: { "Accept": "application/vnd.github+json", "User-Agent": "NoeVFX-PremiereToolkit" },
        });
        if (res && res.ok) {
          var data = await res.json();
          return parseReleases(data, cur, PT.env.isMac);
        }
      } catch (e) { /* tenta fallback PowerShell no Windows */ }
    }
    if (PT.env.canRunHelper && PT.helpers && PT.helpers.runHelper) {
      var r = await PT.helpers.runHelper("check-update", { Current: cur }, 25000);
      if (r && r.ok && r.data) return r.data;
      return { ok: false, error: (r && r.error) || "Nao consegui consultar o GitHub." };
    }
    return { ok: false, error: "Sem conexao com o GitHub." };
  }

  /* Leitor de ZIP sem compressao (store, metodo 0 — formato gerado por tools/pack.mjs) */
  function readStoredZip(bytes) {
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var eocd = -1;
    for (var i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("ZIP invalido (EOCD nao encontrado).");
    var count = view.getUint16(eocd + 10, true);
    var cdOff = view.getUint32(eocd + 16, true);
    var dec = new TextDecoder("utf-8");
    var files = {};
    var pos = cdOff;
    for (var n = 0; n < count; n++) {
      if (view.getUint32(pos, true) !== 0x02014b50) throw new Error("ZIP corrompido.");
      var method = view.getUint16(pos + 10, true);
      var size = view.getUint32(pos + 24, true);
      var nameLen = view.getUint16(pos + 28, true);
      var extraLen = view.getUint16(pos + 30, true);
      var commLen = view.getUint16(pos + 32, true);
      var locOff = view.getUint32(pos + 42, true);
      var name = dec.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commLen;
      if (name.slice(-1) === "/") continue;
      if (method !== 0) throw new Error("Metodo ZIP nao suportado no UXP (" + method + ").");
      var locNameLen = view.getUint16(locOff + 26, true);
      var locExtraLen = view.getUint16(locOff + 28, true);
      var dataStart = locOff + 30 + locNameLen + locExtraLen;
      files[name] = bytes.subarray(dataStart, dataStart + size);
    }
    return files;
  }

  async function sha256Hex(bytes) {
    if (typeof crypto !== "undefined" && crypto.subtle && crypto.subtle.digest) {
      var hash = await crypto.subtle.digest("SHA-256", bytes);
      var arr = new Uint8Array(hash);
      var hex = "";
      for (var i = 0; i < arr.length; i++) {
        hex += (arr[i] < 16 ? "0" : "") + arr[i].toString(16);
      }
      return hex;
    }
    throw new Error("WebCrypto indisponivel neste host UXP.");
  }

  async function applyMac(info) {
    var uxp = require("uxp");
    var lfs = uxp.storage.localFileSystem;
    var res = await fetch(info.asset);
    if (!res || !res.ok) throw new Error("Falha ao baixar o pacote (" + (res ? res.status : "rede") + ").");
    var bytes = new Uint8Array(await res.arrayBuffer());
    var gotSha = await sha256Hex(bytes);
    if (gotSha.toLowerCase() !== String(info.sha256 || "").toLowerCase()) {
      throw new Error("SHA-256 nao confere — instalacao cancelada.");
    }
    var entries = readStoredZip(bytes);
    var dec = new TextDecoder("utf-8");
    var prefix = "Premiere Toolkit/";
    var manRaw = entries[prefix + "manifest.json"];
    if (!manRaw) throw new Error("manifest.json ausente no pacote.");
    var man = JSON.parse(dec.decode(manRaw));
    if (String(man.version) !== String(info.latest)) {
      throw new Error("Versao do pacote difere da anunciada.");
    }

    var pluginFolder = await lfs.getPluginFolder();
    var nativePlugin = pluginFolder.nativePath.replace(/\/+$/, "");
    var externalPath = nativePlugin.substring(0, nativePlugin.lastIndexOf("/"));
    var uxpRootPath = externalPath.substring(0, externalPath.lastIndexOf("/Plugins/External"));
    var externalFolder = await lfs.getEntryWithUrl("file:" + externalPath);
    var destName = man.id + "_" + man.version;
    var destFolder;
    try { destFolder = await externalFolder.getEntry(destName); } catch (e) { destFolder = null; }
    if (!destFolder) destFolder = await externalFolder.createFolder(destName);

    var srcNames = Object.keys(entries).filter(function (k) {
      return k.indexOf(prefix + "src/") === 0 && /\.js$/.test(k);
    }).sort();
    var bundle = "/* Premiere Toolkit - gerado pelo auto-updater a partir de src/. Nao edite. */\n";
    for (var s = 0; s < srcNames.length; s++) {
      var shortName = srcNames[s].slice((prefix + "src/").length);
      bundle += "\n/* ===== " + shortName + " ===== */\n" + dec.decode(entries[srcNames[s]]) + "\n";
    }

    var toWrite = ["manifest.json", "index.html", "styles.css"];
    for (var w = 0; w < toWrite.length; w++) {
      var fn = toWrite[w];
      if (!entries[prefix + fn]) throw new Error("Arquivo ausente no pacote: " + fn);
      var fEntry = await destFolder.createFile(fn, { overwrite: true });
      await fEntry.write(dec.decode(entries[prefix + fn]));
    }
    var mainEntry = await destFolder.createFile("main.js", { overwrite: true });
    await mainEntry.write(bundle);

    var infoFolder = await lfs.getEntryWithUrl("file:" + uxpRootPath + "/PluginsInfo/v1");
    var regFile;
    var plugins = [];
    try {
      regFile = await infoFolder.getEntry("premierepro.json");
      var regRaw = await regFile.read();
      var parsed = JSON.parse(regRaw);
      if (parsed && Array.isArray(parsed.plugins)) plugins = parsed.plugins;
    } catch (e) {
      regFile = await infoFolder.createFile("premierepro.json", { overwrite: true });
    }
    plugins = plugins.filter(function (p) { return p && p.pluginId !== man.id; });
    plugins.push({
      hostMinVersion: (man.host && man.host.minVersion) || "25.6.0",
      name: man.name || "Premiere Toolkit",
      path: "$localPlugins/External/" + destName,
      pluginId: man.id,
      status: "enabled",
      type: "uxp",
      versionString: man.version,
    });
    await regFile.write(JSON.stringify({ plugins: plugins }));
    return { ok: true, version: man.version };
  }

  async function apply(info) {
    if (!info || !info.canApply || !ASSET_RE.test(info.asset || "")) {
      return { ok: false, error: "Pacote invalido para atualizacao automatica." };
    }
    if (PT.env.canRunHelper && PT.helpers && PT.helpers.runHelper) {
      var r = await PT.helpers.runHelper("self-update", {
        Version: info.latest,
        AssetUrl: info.asset,
        Sha256: info.sha256,
      }, 180000);
      if (r && r.ok) return { ok: true, version: info.latest };
      return { ok: false, error: (r && r.error) || "Falha ao instalar a atualizacao." };
    }
    try {
      return await applyMac(info);
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  }

  return {
    parseReleases: parseReleases,
    readInstalledVersion: readInstalledVersion,
    check: check,
    apply: apply,
  };
})();
