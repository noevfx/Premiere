# Premiere MCP - v1.0.4

Ponte propria entre agentes de IA (Claude Code, Codex) e o Adobe Premiere Pro.

- `cep-panel/` - painel CEP "PR MCP Bridge": HTTP em `127.0.0.1:47300`, exige
  o token de `%APPDATA%\prmcp\token` (gerado pelo painel) e executa ExtendScript.
- `server/` - servidor MCP stdio `premiere-bridge` com `premiere_run`,
  `premiere_status` e `premiere_frame`.
- `skill/premiere-bridge/` - skill instalada nos agentes com o uso e as armadilhas.
- `PC/`, `MAC/` - instaladores.

## Instalar (Windows e macOS)

Requer Node.js. Instrucoes para o usuario final em `LEIA-ME.txt`.

- `PC/` - `1_Install_Premiere_Extension.bat`, `2_Install_AI_Agents.bat`, `Uninstall_Premiere_MCP.bat` (logica em `install.ps1`).
- `MAC/` - os mesmos em `.command` (logica em `install.sh`).

Passo 1 instala o painel CEP e liga o PlayerDebugMode. Passo 2 copia o servidor para
`%APPDATA%\prmcp\server` (Mac: `~/Library/Application Support/prmcp/server`), roda `npm ci`,
registra `premiere-bridge` no Claude Code (escopo user) e no Codex (`~/.codex/config.toml`)
e instala a skill em `~/.claude/skills` e `~/.codex/skills`. Reinstalar e seguro.

`release/Premiere MCP/v1.0.4/Premiere_MCP_1.0.4.zip` (na raiz do repositorio) e o pacote pronto para distribuir (regerar a cada versao com `python mcp/build_zip.py`, ver `VERSIONING.md`). A partir da `v1.0.2`, o proprio painel possui auto-atualizacao em 1 clique pelo GitHub Releases.

## Changelog

v1.0.4

- Interface e console alinhados integralmente ao **A2R Link v0.2.0** (superficies `#18181B` / `#232329 -> #1D1D22` / `#111114`, cabecalho com marca, pilula com pulso esmeralda, cartao de contexto com barra luminosa, popover de atualizacao e console com etiquetas coloridas `DONE`/`RUN`/`ERR`/`INFO` + botao **Copiar**).

v1.0.3

- Correcao do `package-lock.json` portatil (sem caminhos absolutos de maquina de build) e fallback para `npm install` nos instaladores PC e MAC.

v1.0.2

- Auto-atualizacao integrada pelo GitHub Releases (`noevfx/Premiere`, tags `premiere-mcp-v*`), com verificacao de SHA-256, atualizacao automatica do painel CEP, servidor MCP e skill, e recarregamento a quente do servidor/painel sem precisar reiniciar o Premiere.
- Indicador de status convertido para elemento real (`<span class="dot">`, sem depender de `::before`) e documentacao sincronizada.

v1.0.1

- Interface do painel redesenhada (visual escuro em linha com o A2R Link: status em pilula colorida, log com barras laterais e rolagem estilizada).

v1.0.0
- Primeira versao organizada: painel + servidor + skill com instalador unico.
- Instaladores PC e MAC e pacote `Premiere_MCP_1.0.0.zip` para distribuir.
- Substitui o premiere-pro-full-mcp (terceiros), removido.
