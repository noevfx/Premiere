# Changelog — Premiere

Versionamento semântico **por produto**. Cada versão fica em `release/<Produto>/vX.Y.Z/` e não é sobrescrita (diretriz: `D:\.IA agents\global\RELEASES.md`). Tags no git: `premiere-toolkit-vX.Y.Z`, `premiere-mcp-vX.Y.Z`.

## Versões atuais

| Produto | Versão | Tipo | Pacote |
| :--- | :--- | :--- | :--- |
| Premiere Toolkit | 1.0.5 | painel UXP | `release/Premiere Toolkit/v1.0.5/` (Windows e Mac) |
| Premiere MCP | 1.0.4 | servidor MCP + painel CEP + skill | `release/Premiere MCP/v1.0.4/` |

---

## Premiere Toolkit

### [1.0.5] — 2026-12-05
- **Correções de renderização UXP:** logo em azul sólido `#2563EB` (evitando fallback preto de `<linearGradient>` no UXP), pílulas `v1.0.5` e `selected` com raio compatível (sem cantos mordidos), chaves deslizantes limpas e `User-Agent` explícito na consulta ao GitHub.

### [1.0.4] — 2026-12-04
- **Alinhamento visual e mecânico com o A2R Link v0.2.0:** superfícies em grafite-zinco `#18181B` com luz ambiente superior, cartões `#232329 → #1D1D22`, botão principal `#3B82F6 → #2563EB`, cabeçalho com marca + popover de atualização e chaves deslizantes por mola (`.sw-track` / `.sw-thumb`).

### [1.0.3] — 2026-12-04
- **Compatibilidade de nomes no GitHub Releases:** o auto-atualizador agora aceita tanto o nome original do pacote (`Premiere Toolkit X.Y.Z (Windows).zip` / `(Mac).zip`) quanto o nome normalizado com pontos gerado pela API do GitHub Releases (`Premiere.Toolkit.X.Y.Z.Windows.zip` / `.Mac.zip`).

### [1.0.2] — 2026-12-04
- **Auto-atualização integrada pelo GitHub Releases:** consulta `noevfx/Premiere` (`premiere-toolkit-v*`), valida o hash SHA-256 do pacote da plataforma e instala em 1 clique direto pelo painel (Windows via PowerShell e macOS via UXP nativo; basta reiniciar o Premiere após concluir). Clicar na versão no rodapé verifica atualizações na hora.
- **Rodapé e paleta `.Labs`:** versão lida dinamicamente (`1.0.2`), alinhamento das cores semânticas (`#3fce7c`, `#f5b53f`, `#f2545b`) e restauração dos zips originais imutáveis da `v1.0.0`.

### [1.0.1] — 2026-12-04
- Paleta azul-escura alinhada à família `.Labs` (`A2R Link` / `PR MCP Bridge`) e barra de rolagem escura.

### [1.0.0] — 2026-10-20
- Painel UXP oficial para o Adobe Premiere Pro: limpeza e organização do projeto, consolidação de duplicados e remoção de tracks vazias na timeline.
- Instaladores para Windows e macOS; pacotes `Premiere Toolkit 1.0.0 (Windows).zip` e `(Mac).zip`.
- Substitui o painel UXP legado (`uxp-panel`, 0.1.1 de 2026-08-15, descartado).

---

## Premiere MCP

### [1.0.4] — 2026-12-04
- **Alinhamento visual e console estilo A2R Link v0.2.0:** cabeçalho com marca, pílula com pulso esmeralda, cartão de contexto `127.0.0.1:47300` com barra luminosa, popover de atualização e terminal `#111114` com etiquetas coloridas (`DONE`, `RUN`, `ERR`, `INFO`), contador e botão **Copiar**.

### [1.0.3] — 2026-12-04
- **Correção do instalador do servidor MCP:** `package-lock.json` regerado com caminhos relativos portáteis (o lockfile original trazia caminhos absolutos da máquina de origem e fazia `npm ci` falhar fora do diretório de dev) + fallback automático para `npm install` nos instaladores PC e MAC.

### [1.0.2] — 2026-12-04
- **Auto-atualização integrada pelo GitHub Releases:** consulta `noevfx/Premiere` (`premiere-mcp-v*`), confere o SHA-256 do pacote, atualiza painel CEP + servidor MCP + skill e recarrega `host.jsx` e a interface a quente sem precisar fechar o Premiere.
- **Refino estrutural:** indicador de status com elemento real (`<span class="dot">`, sem `::before`), instaladores preparados para atualização com o painel aberto e sincronia completa de versão nos 4 pontos + documentação.

### [1.0.1] — 2026-12-04
- Interface do painel redesenhada na linguagem azul-escura `.Labs` (status em pílula colorida, log com barras laterais e rolagem estilizada).

### [1.0.0] — 2026-10-20
- Servidor Model Context Protocol (`premiere-bridge`, Node.js) e painel CEP (`com.prmcp.bridge`) para controlar projeto e timeline do Premiere Pro por agentes de IA.
- Instaladores PC e MAC e o pacote `Premiere_MCP_1.0.0.zip` (com skill `premiere-bridge`).
- Unificado neste repositório em 2026-10-20.

---

## Repositório

### 2026-10-25 — Reorganização
- Zips que ficavam soltos dentro das pastas dos produtos foram para `release/<Produto>/vX.Y.Z/`.
- `tools/pack.mjs` (Toolkit) e `mcp/build_zip.py` (MCP) gravam direto em `release/` e deixam as versões antigas intactas.
- Duas cópias antigas do projeto (`Premiere-mcp` e `Scripts Premiere`) foram arquivadas em `_Arquivo\Premiere` em `D:\Noe VFX\.Labs`.
