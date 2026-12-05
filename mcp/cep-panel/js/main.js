// PR MCP Bridge - panel side. Serves POST /run on 127.0.0.1 and forwards the
// ExtendScript to Premiere, when x-prmcp-token matches %APPDATA%\prmcp\token.
// Includes automatic self-update from GitHub Releases (noevfx/Premiere).
(function () {
  var http = require("http");
  var https = require("https");
  var fs = require("fs");
  var path = require("path");
  var os = require("os");
  var crypto = require("crypto");
  var cp = require("child_process");

  var PORT = 47300;
  var PANEL_VERSION = "1.0.4";
  var WIN = process.platform === "win32";
  var DIR = WIN
    ? path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "prmcp")
    : path.join(os.homedir(), "Library", "Application Support", "prmcp");
  var TOKEN_FILE = path.join(DIR, "token");

  var REPO_API = "https://api.github.com/repos/noevfx/Premiere/releases?per_page=20";
  var ASSET_RE = /^https:\/\/github\.com\/noevfx\/Premiere\/releases\/download\/premiere-mcp-v\d+\.\d+\.\d+\/Premiere_MCP_\d+\.\d+\.\d+\.zip$/i;

  var stateEl = document.getElementById("state");
  var stateTxt = document.getElementById("stateTxt");
  var logEl = document.getElementById("log");
  var logConta = document.getElementById("logConta");
  var bCopiaLog = document.getElementById("bCopiaLog");
  var bCopiaLogTxt = document.getElementById("bCopiaLogTxt");
  var verEl = document.getElementById("ver");
  var updBtn = document.getElementById("updBtn");
  var updBox = document.getElementById("updBox");
  var updRot = document.getElementById("updRot");
  var updTxt = document.getElementById("updTxt");
  var updMini = document.getElementById("updMini");
  var bUpd = document.getElementById("bUpd");

  var logRaw = "";
  var logCount = 0;

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function logTag(cls) {
    if (cls === "ok") return ["done", "DONE"];
    if (cls === "busy") return ["warn", "RUN"];
    if (cls === "err") return ["erro", "ERR"];
    return ["info", "INFO"];
  }

  function log(msg, cls) {
    var stamp = new Date().toLocaleTimeString();
    var line = stamp + "  " + msg;
    logRaw = line + "\n" + logRaw;
    logCount++;
    if (logConta) logConta.textContent = String(logCount);

    var tg = logTag(cls);
    var d = document.createElement("div");
    d.className = "reg";
    d.innerHTML = '<span class="tag tag-' + tg[0] + '">' + tg[1] + "</span><span>" + esc(line) + "</span>";
    logEl.insertBefore(d, logEl.firstChild);
    while (logEl.childNodes.length > 60) logEl.removeChild(logEl.lastChild);
  }

  function setState(t, c) {
    if (stateTxt) stateTxt.textContent = t;
    stateEl.className = "pilula" + (c ? " " + c : "");
  }

  if (bCopiaLog) {
    bCopiaLog.onclick = function () {
      try {
        var ta = document.createElement("textarea");
        ta.value = logRaw.trim();
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        bCopiaLog.className = "copia-log copiado";
        if (bCopiaLogTxt) bCopiaLogTxt.textContent = "Copiado";
        setTimeout(function () {
          bCopiaLog.className = "copia-log";
          if (bCopiaLogTxt) bCopiaLogTxt.textContent = "Copiar";
        }, 1500);
      } catch (e) {}
    };
  }

  fs.mkdirSync(DIR, { recursive: true });
  if (!fs.existsSync(TOKEN_FILE)) {
    fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(32).toString("hex"), "utf-8");
  }
  var token = Buffer.from(fs.readFileSync(TOKEN_FILE, "utf-8").trim());

  function tokenOk(header) {
    var got = Buffer.from(String(header || ""));
    return got.length === token.length && crypto.timingSafeEqual(got, token);
  }

  // evalScript calls are serialized so long scripts never interleave.
  var chain = Promise.resolve();
  function runInPremiere(code) {
    var job = chain.then(function () {
      return new Promise(function (resolve) {
        window.__adobe_cep__.evalScript("prmcp_run(" + JSON.stringify(code) + ")", function (res) {
          try {
            resolve(JSON.parse(res));
          } catch (e) {
            resolve({ success: false, data: null, error: "Resposta invalida do Premiere: " + res });
          }
        });
      });
    });
    chain = job.catch(function () {});
    return job;
  }

  var n = 0;
  var server = http.createServer(function (req, res) {
    function send(status, obj) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    }
    if (req.method !== "POST" || req.url !== "/run") return send(404, { success: false, error: "not found" });
    if (!tokenOk(req.headers["x-prmcp-token"])) {
      log("pedido recusado: token invalido", "err");
      return send(403, { success: false, error: "token invalido" });
    }
    var body = "";
    req.on("data", function (c) { body += c; });
    req.on("end", function () {
      var code;
      try { code = JSON.parse(body).code; } catch (e) { return send(400, { success: false, error: "JSON invalido" }); }
      var id = ++n;
      setState("executando #" + id, "busy");
      runInPremiere(code).then(function (r) {
        setState("aguardando", "ok");
        log("#" + id + (r.success ? " ok" : " erro: " + r.error), r.success ? "ok" : "err");
        send(200, r);
      });
    });
  });

  var currentVer = PANEL_VERSION;
  if (verEl) verEl.textContent = "v" + currentVer;
  try {
    window.__adobe_cep__.evalScript("PRMCP_VERSION", function (v) {
      if (v && /^\d+\.\d+\.\d+$/.test(v)) {
        currentVer = v;
        if (verEl) verEl.textContent = "v" + v;
      }
    });
  } catch (e) {}

  server.on("error", function (e) { setState("erro: " + e.message, "err"); });
  server.listen(PORT, "127.0.0.1", function () {
    setState("aguardando", "ok");
    log("ouvindo 127.0.0.1:" + PORT, "info");
  });

  // ---------------- auto-atualizacao (GitHub Releases) ----------------
  function cmpVer(a, b) {
    var x = (String(a || "").match(/\d+/g) || []).map(Number);
    var y = (String(b || "").match(/\d+/g) || []).map(Number);
    for (var i = 0; i < 3; i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
    }
    return 0;
  }

  function httpsGetBuffer(url, maxBytes, hops) {
    hops = hops || 0;
    return new Promise(function (resolve, reject) {
      if (hops > 5) return reject(new Error("muitos redirecionamentos"));
      var req = https.get(url, {
        headers: {
          "User-Agent": "NoeVFX-PRMCPBridge/" + currentVer,
          "Accept": url.indexOf("api.github.com") !== -1 ? "application/vnd.github+json" : "*/*"
        },
        timeout: 45000
      }, function (res) {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return resolve(httpsGetBuffer(res.headers.location, maxBytes, hops + 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error("HTTP " + res.statusCode));
        }
        var chunks = [];
        var total = 0;
        res.on("data", function (c) {
          total += c.length;
          if (total > (maxBytes || 60 * 1024 * 1024)) {
            req.destroy();
            reject(new Error("pacote grande demais"));
            return;
          }
          chunks.push(c);
        });
        res.on("end", function () { resolve(Buffer.concat(chunks)); });
      });
      req.on("timeout", function () { req.destroy(); reject(new Error("tempo esgotado")); });
      req.on("error", reject);
    });
  }

  function parseMcpReleases(releases, cur) {
    if (!Array.isArray(releases)) return null;
    var bestVer = null;
    var bestRel = null;
    for (var i = 0; i < releases.length; i++) {
      var rel = releases[i];
      if (!rel || rel.draft || rel.prerelease) continue;
      var tm = String(rel.tag_name || "").match(/^premiere-mcp-v(\d+\.\d+\.\d+)$/i);
      if (!tm) continue;
      if (!bestVer || cmpVer(tm[1], bestVer) > 0) {
        bestVer = tm[1];
        bestRel = rel;
      }
    }
    if (!bestVer || !bestRel) return { newer: false, current: cur, latest: cur };
    var newer = cmpVer(bestVer, cur) > 0;
    var wantName = "Premiere_MCP_" + bestVer + ".zip";
    var asset = (bestRel.assets || []).filter(function (a) { return a && a.name === wantName; })[0];
    var url = asset ? String(asset.browser_download_url || "") : "";
    var sha = asset ? String(asset.digest || "").toLowerCase().replace(/^sha256:/, "") : "";
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      var lines = String(bestRel.body || "").split(/\r?\n/);
      for (var k = 0; k < lines.length; k++) {
        if (lines[k].indexOf(wantName) !== -1) {
          var hm = lines[k].match(/\b([0-9a-fA-F]{64})\b/);
          if (hm) { sha = hm[1].toLowerCase(); break; }
        }
      }
    }
    return {
      newer: newer,
      current: cur,
      latest: bestVer,
      asset: url,
      sha256: sha,
      canApply: newer && !!asset && ASSET_RE.test(url) && /^[0-9a-f]{64}$/.test(sha)
    };
  }

  var updInfo = null;
  var updBusy = false;

  function checkUpdates(manual) {
    if (updBusy) return;
    if (manual) log("verificando atualizacoes no GitHub...", "busy");
    httpsGetBuffer(REPO_API, 4 * 1024 * 1024)
      .then(function (buf) {
        var data = JSON.parse(buf.toString("utf8"));
        var info = parseMcpReleases(data, currentVer);
        if (!info) throw new Error("resposta invalida");
        updInfo = info;
        if (info.newer && info.canApply) {
          if (updRot) updRot.textContent = "Nova versao v" + info.latest + " (sua: v" + currentVer + ")";
          updTxt.textContent = "Atualizacao disponivel para painel e servidor MCP.";
          updMini.textContent = "";
          bUpd.classList.remove("oculto");
          updBtn.classList.remove("oculto");
          updBtn.title = "Nova versao v" + info.latest + " disponivel";
          if (manual) {
            updBox.classList.remove("oculto");
            log("nova versao disponivel: v" + info.latest, "ok");
          }
        } else if (manual) {
          log("voce ja esta na versao mais recente (v" + currentVer + ")", "ok");
        }
      })
      .catch(function (e) {
        if (manual) log("falha ao verificar atualizacoes: " + e.message, "err");
      });
  }

  function applyUpdate() {
    if (updBusy || !updInfo || !updInfo.canApply) return;
    updBusy = true;
    bUpd.disabled = true;
    bUpd.textContent = "Atualizando...";
    updMini.textContent = "Baixando pacote e conferindo SHA-256...";
    log("baixando Premiere MCP v" + updInfo.latest + "...", "busy");

    var stamp = crypto.randomBytes(4).toString("hex");
    var zipPath = path.join(os.tmpdir(), "prmcp_upd_" + updInfo.latest + "_" + stamp + ".zip");
    var extDir = path.join(os.tmpdir(), "prmcp_upd_" + updInfo.latest + "_" + stamp);

    function cleanTmp() {
      try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (e) {}
      try { if (fs.existsSync(extDir)) fs.rmSync(extDir, { recursive: true, force: true }); } catch (e) {}
    }

    httpsGetBuffer(updInfo.asset, 50 * 1024 * 1024)
      .then(function (buf) {
        var gotSha = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
        if (gotSha !== updInfo.sha256) {
          throw new Error("SHA-256 nao confere — nada foi alterado");
        }
        fs.writeFileSync(zipPath, buf);
        fs.mkdirSync(extDir, { recursive: true });
        updMini.textContent = "Instalando painel, servidor e skill...";

        return new Promise(function (resolve, reject) {
          var env = Object.assign({}, process.env);
          var extraPaths = WIN
            ? [path.dirname(process.execPath), "C:\\Program Files\\nodejs"]
            : [path.dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin"];
          env.PATH = extraPaths.concat([env.PATH || ""]).join(WIN ? ";" : ":");

          var cmd, args;
          if (WIN) {
            var psCmd =
              "Expand-Archive -LiteralPath '" + zipPath.replace(/'/g, "''") + "' -DestinationPath '" + extDir.replace(/'/g, "''") + "' -Force; " +
              "$inst = Join-Path '" + extDir.replace(/'/g, "''") + "' 'Premiere_MCP_" + updInfo.latest + "\\PC\\install.ps1'; " +
              "& $inst";
            cmd = "powershell.exe";
            args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psCmd];
          } else {
            var shCmd =
              'unzip -q "' + zipPath + '" -d "' + extDir + '" && ' +
              'bash "' + extDir + '/Premiere_MCP_' + updInfo.latest + '/MAC/install.sh"';
            cmd = "/bin/bash";
            args = ["-c", shCmd];
          }

          var proc = cp.spawn(cmd, args, { windowsHide: true, env: env });
          var errOut = "";
          proc.stderr.on("data", function (d) { errOut += d.toString("utf8"); });
          proc.on("error", reject);
          proc.on("close", function (code) {
            if (code === 0) resolve();
            else reject(new Error((errOut.trim() || ("instalador saiu com codigo " + code)).slice(0, 160)));
          });
        });
      })
      .then(function () {
        cleanTmp();
        log("atualizado para v" + updInfo.latest + " — recarregando painel...", "ok");
        updTxt.textContent = "Atualizado para v" + updInfo.latest;
        updMini.textContent = "Recarregando painel...";
        bUpd.classList.add("oculto");
        var panelExt = WIN
          ? path.join(process.env.APPDATA || "", "Adobe", "CEP", "extensions", "com.prmcp.bridge", "jsx", "host.jsx")
          : path.join(os.homedir(), "Library", "Application Support", "Adobe", "CEP", "extensions", "com.prmcp.bridge", "jsx", "host.jsx");
        server.close(function () {
          try {
            window.__adobe_cep__.evalScript("$.evalFile(" + JSON.stringify(panelExt.replace(/\\/g, "/")) + ")", function () {
              setTimeout(function () { location.reload(); }, 300);
            });
          } catch (e) {
            setTimeout(function () { location.reload(); }, 300);
          }
        });
      })
      .catch(function (e) {
        cleanTmp();
        updBusy = false;
        bUpd.disabled = false;
        bUpd.textContent = "Tentar novamente";
        updMini.textContent = e.message;
        log("falha na atualizacao: " + e.message, "err");
      });
  }

  if (verEl) verEl.onclick = function (ev) { ev.stopPropagation(); checkUpdates(true); };
  if (updBtn) {
    updBtn.onclick = function (ev) {
      ev.stopPropagation();
      updBox.classList.toggle("oculto");
    };
  }
  document.addEventListener("click", function (ev) {
    if (updBox && !updBox.contains(ev.target) && ev.target !== updBtn && ev.target !== verEl) {
      updBox.classList.add("oculto");
    }
  });
  if (bUpd) bUpd.onclick = applyUpdate;
  setTimeout(function () { checkUpdates(false); }, 1800);
})();
