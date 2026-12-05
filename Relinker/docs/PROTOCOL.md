# Protocolo interno Relinker 1.0.0

Comunicação painel CEP ↔ helper Python por JSON Lines em stdin/stdout, UTF-8, uma mensagem por linha. Caminhos nunca passam por shell.

## Comandos do painel

- `{"cmd":"ping"}`
- `{"cmd":"roots"}`
- `{"cmd":"scanmatch","jobId":"...","items":[...],"roots":[...opcional...],"options":{}}`
- `{"cmd":"hydrate","jobId":"...","jobs":[{"key":"...","path":"...","size":123,"provider":"Dropbox","state":"cloud"}],"concurrency":2}`
- `{"cmd":"cancel","jobId":"..."}` — cancela trabalho ainda não iniciado; arquivo em curso pode terminar.
- `{"cmd":"shutdown"}`

## Itens do Premiere

Entrada mínima:

```json
{"id":"nodeId","name":"clipe","path":"C:/old/file.mp4","bin":"bin/path","offline":true,"canChange":true}
```

Saída de match:

```json
{
  "id":"nodeId",
  "match":"original|exact|sequence|stem|missing|unsupported",
  "confidence":"high|ambiguous|manual",
  "target":"C:/found/file.mp4",
  "size":123,
  "state":"local|cloud|unknown",
  "provider":"Dropbox",
  "score":80,
  "candidates":[{"path":"...","size":123,"provider":"...","score":80}]
}
```

## Eventos do helper

- `ready`
- `roots`
- `scan-started`, `root-start`, `scan-progress`, `root-done`, `scan-complete`
- `match-found`, `match-ambiguous`, `match-missing`, `match-complete`
- `download-started`, `download-progress`, `download-complete`, `download-failed`
- `hydrate-complete`
- `cancelled`
- `error`

`download-progress` usa bytes quando a leitura controlada está em uso:

```json
{"type":"download-progress","key":"...","done":123,"total":456,"percent":26.9,"bytesPerSecond":12345}
```

Quando o provedor não expõe progresso confiável, o helper deve dizer `progressMode:"indeterminate"` em vez de inventar porcentagem.

## Regras de segurança

1. Scan e matching nunca abrem conteúdo de arquivo.
2. Download/hidratação só depois do painel escolher o candidato.
3. O caminho original exibido é preservado; comparação usa NFC+casefold, mas nunca altera o arquivo real.
4. Windows long path usa `\?\` ou `\?\UNC\` nas chamadas de filesystem.
5. Múltiplos itens do projeto com o mesmo target compartilham uma única hidratação; o painel relinka todos os nodeIds associados.
