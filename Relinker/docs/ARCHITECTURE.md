# Arquitetura do Relinker

## Princípio

O Relinker é uma central de operação, não um assistente modal. O processo automático deve ir até onde for seguro; interação humana só para ambiguidade real, arquivo não encontrado ou falha de provedor.

## Componentes

1. **Painel CEP** — interface, estado da fila, eventos e decisões de usuário.
2. **Helper Python embutido** — raízes de nuvem, scan metadata-only, matching, hidratação/download e autoatualização pesada quando couber.
3. **ExtendScript JSX** — única camada que fala com o projeto aberto do Premiere.

## Regras de não bloqueio

- Scan/download nunca rodam no JSX.
- O painel envia relinks unitários ou lotes muito pequenos para o Premiere.
- Downloads e relinks são filas independentes.
- O usuário pode pausar relink sem pausar download.
- Se o playhead estiver andando, o painel deve adiar novos relinks quando esse modo estiver ativo.

## Caminhos longos e Unicode

- Nunca passar caminhos por shell.
- JSON Lines UTF-8 entre processos.
- Filesystem Windows com `\?\` e `\?\UNC\`.
- Comparar chaves em NFC + casefold; preservar o caminho original para uso real.

## Matching automático seguro

Alta confiança:

1. caminho original existe;
2. nome exato único;
3. nome exato repetido, mas contexto de pasta dá vantagem clara;
4. sequência de imagens única e coerente.

Nunca automático sem revisão:

- empate ou margem pequena entre candidatos;
- apenas stem com extensão diferente;
- resultado em pasta de cache/exportação suspeita;
- item que o Premiere não permite alterar.

## Hidratação

- Primeiro tentar Cloud Files API (`CfHydratePlaceholder`) para placeholders compatíveis.
- Monitorar `OnDiskDataSize` para progresso quando possível.
- Fallback: leitura controlada somente do arquivo escolhido, que também serve para Google Drive/drives virtuais e dá progresso real por bytes.
- Nunca scanear/hashear conteúdo para encontrar arquivos.

## Distribuição

- Release no repositório `noevfx/Premiere` com tag `premiere-relinker-vX.Y.Z`.
- O painel nunca usa `/releases/latest`, porque o repositório tem vários produtos.
- SHA-256 obrigatório antes de instalar.
- Instalação em `%APPDATA%\Adobe\CEP\extensions\com.noevfx.relinker`.
- Runtime Python embutido fica separado dos arquivos atualizáveis sempre que possível, para evitar bloqueio de DLLs em uso.
