# Premiere — HANDOFF

Raiz do repositório `noevfx/Premiere` (git próprio). Dois produtos independentes no mesmo repositório: **Premiere Toolkit** (painel UXP) e **Premiere MCP** (ponte CEP + servidor Node.js para agentes de IA). Regras gerais: `D:\.IA agents\global\AGENTS.md`, `PR_PATTERNS.md` e `RELEASES.md`.

## Mapa

```text
Premiere\
├─ Premiere Toolkit\   plugin\ (painel UXP), install\ (Windows/Mac), test\, tools\pack.mjs
├─ mcp\                server\ (Node.js, premiere-bridge), cep-panel\, skill\, PC\ e MAC\ (instaladores), build_zip.py
├─ release\<Produto>\vX.Y.Z\   pacotes de cada versão, em ordem crescente (imutáveis após publicar)
├─ CHANGELOG.md  HANDOFF.md  README.md  VERSIONING.md  AGENTS.md  CLAUDE.md
```

## Onde atualizar a versão (obrigatório antes de empacotar)

- **Premiere Toolkit:**
  1. `Premiere Toolkit/plugin/manifest.json` (`version`)
  2. `Premiere Toolkit/plugin/src/05-env.js` (`PT.VERSION`)
  3. `Premiere Toolkit/plugin/index.html` (`#verNum` inicial no rodapé)
  4. `Premiere Toolkit/README.md`, `README.md` e `CHANGELOG.md` na raiz
  5. Rodar `node "Premiere Toolkit/tools/pack.mjs"` → gera os dois zips em `release/Premiere Toolkit/v<versão>/`. **Nota:** `install.ps1` só chama `pack.mjs` quando executado no layout de dev e se os zips da versão ainda não existirem, preservando zips já gerados.
- **Premiere MCP:**
  1. `mcp/cep-panel/CSXS/manifest.xml` (`ExtensionBundleVersion` e `<Extension Version=...>`)
  2. `mcp/cep-panel/jsx/host.jsx` (`// Version:` e `PRMCP_VERSION`)
  3. `mcp/server/package.json` + `mcp/server/package-lock.json` (`version`)
  4. `mcp/server/index.js` (`version` em `McpServer`)
  5. `mcp/README.md`, `README.md` e `CHANGELOG.md` na raiz
  6. Rodar `python mcp/build_zip.py` → gera `release/Premiere MCP/v<versão>/Premiere_MCP_<versão>.zip`.

## Auto-atualização via GitHub Releases (`v1.0.2+`)

Como os dois produtos dividem o repositório `noevfx/Premiere`, `/releases/latest` do GitHub retornaria apenas o último produto lançado. Por isso os dois atualizadores consultam `https://api.github.com/repos/noevfx/Premiere/releases?per_page=20` e filtram pelo prefixo da tag:
- **Premiere Toolkit:** tags `premiere-toolkit-vX.Y.Z`, assets `Premiere Toolkit X.Y.Z (Windows).zip` / `Premiere.Toolkit.X.Y.Z.Windows.zip` e `(Mac).zip` / `.Mac.zip` (o GitHub Releases converte espaços e parênteses em pontos ao publicar). Confere SHA-256 via `asset.digest` ou linha `<sha256>  <nome-do-zip>` no corpo da release. No Windows baixa e aplica via `helpers/ppro-uia.ps1` (`check-update` / `self-update`); no macOS extrai os arquivos stored do ZIP direto via UXP `localFileSystem` e atualiza `PluginsInfo/v1/premierepro.json`.
- **Premiere MCP:** tags `premiere-mcp-vX.Y.Z`, asset `Premiere_MCP_X.Y.Z.zip`. Confere SHA-256, executa o instalador da plataforma (`PC/install.ps1 -Target All` ou `MAC/install.sh all`), fecha o servidor HTTP local na porta `47300`, reavalia `jsx/host.jsx` e executa `location.reload()` no painel CEP sem precisar reiniciar o Premiere.

## Instalação local e armadilhas

- **Toolkit (UXP):** copia para `%APPDATA%\Adobe\UXP\Plugins\External\com.noevfx.premieretoolkit_<versão>` (macOS: `~/Library/Application Support/Adobe/UXP/Plugins/External/...`) e registra em `PluginsInfo\v1\premierepro.json`. **Nunca usar UPIA** (está falhando nas builds atuais da Creative Cloud) e nunca usar `<button>` nativo nem `gap` em flexbox no CSS do UXP.
- **MCP (CEP + Node):** copia o painel direto para `%APPDATA%\Adobe\CEP\extensions\com.prmcp.bridge` + ativa `PlayerDebugMode = 1` (`CSXS.9`..`CSXS.16`), e instala o servidor em `%APPDATA%\prmcp\server\index.js` (`npm ci` só roda quando o hash do `package-lock.json` muda).
- **Git:** um commit separado por produto no mesmo repositório (`feat:` / `fix:` / `release:` em português), sem misturar `Premiere Toolkit` e `mcp` no mesmo commit.

## Estado (2026-12-04)

- **Premiere Toolkit `1.0.5`** e **Premiere MCP `1.0.4`** alinhados ao sistema visual e mecânico do **A2R Link v0.2.0**, com auto-atualização via GitHub Releases publicados em `noevfx/Premiere`.
