# Relinker

Painel CEP para Premiere Pro que encontra mídia offline em nuvens (Dropbox, Google Drive, Sync.com e similares), baixa **somente os arquivos necessários** e relinka no projeto com progresso visível — sem travar o Premiere.

## O que ele faz

- Lê os itens offline do projeto ativo **ou de todos os projetos abertos** (multi-projeto, com dedupe: o mesmo arquivo baixa uma única vez e relinka em todos os projetos que o usam).
- Descobre raízes de nuvem no Windows (Dropbox via SyncRootManager em HKLM/HKCU, Google Drive como drive virtual, e pastas manuais).
- Varre as raízes em modo **metadata-only** (nome/caminho/tamanho/atributos — nunca abre conteúdo). Na máquina de referência: ~415 mil arquivos em ~16 s.
- Encontra o arquivo certo mesmo quando o path salvo está errado: nome exato, desempate por contexto de pastas, sequências de imagens (primeiro frame), Unicode/acentos e caminhos longos (`\\?\`).
- Relinka automaticamente só o que é de alta confiança; ambíguos e não encontrados ficam em pendências não bloqueantes para escolha do usuário — inclusive com busca incremental em pasta indicada depois, sem reiniciar o processo.
- Baixa somente o arquivo escolhido: Cloud Files API (`CfHydratePlaceholder`) quando disponível, com fallback universal de leitura controlada (que também hidrata sob demanda e mede progresso real em bytes).
- Relinka no Premiere em chamadas unitárias serializadas, com verificação read-back; adia relinks enquanto a reprodução está em andamento.
- Autoatualização via GitHub Releases (`noevfx/Premiere`, tag `premiere-relinker-vX.Y.Z`) com SHA-256 verificado antes de instalar.

## Estrutura

```
extension/
  CSXS/manifest.xml     painel CEP (PPRO, node habilitado)
  index.html            interface
  js/main.js            orquestrador: filas, eventos, UI
  js/update.js          autoatualização (zip próprio, SHA-256, rollback)
  jsx/host.jsx          ExtendScript ES3: scan/apply/verify/playhead multi-projeto
  core/relinker_core.py helper Python: raízes, scan, match, hidratação
  python/               runtime Python embutido (painel self-contained)
tools/install.ps1       instalação local (%APPDATA%\Adobe\CEP\extensions)
tools/pack.ps1          pacote de release determinístico + SHA-256
tools/verify.py         verificação estática
tests/core              testes puros de matching
tests/integration       teste de protocolo helper JSON Lines
docs/PROTOCOL.md        contrato painel ↔ helper
docs/ARCHITECTURE.md    decisões de arquitetura
```

## Instalação local

```
powershell -NoProfile -ExecutionPolicy Bypass -File tools\install.ps1
```

Reabra o Premiere e use `Window > Extensions > Relinker`.

## Limites conhecidos da v1

- Google Drive stream não informa se o arquivo já está em cache; a leitura controlada hidrata sob demanda do mesmo jeito, mas sem saber antes se haverá download.
- Sync.com ainda não foi observado em máquina real; se usar Cloud Files entra na via precisa, senão na via genérica.
- Itens que o Premiere não deixa relinkar (alguns .aep, merged/multicam, sintéticos) são reportados honestamente.
- Runtime `python/` não é sobrescrito em autoatualizações (está em uso); atualização de runtime exige reinstalação pelo install.ps1.
- Scan da nuvem cobre o que está visível no Windows; pastas fora da sincronização seletiva não aparecem.

## Testes

```
python -I tools\verify.py
python -I -m unittest discover -s tests\core
python -I -m unittest discover -s tests\integration
```

Nenhum teste baixa mídia da nuvem.
