# Release do Relinker

1. Confirme que `VERSION` e `extension/CSXS/manifest.xml` têm a mesma versão `X.Y.Z` e que o `CHANGELOG.md` foi atualizado.
2. Gere o pacote Windows:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File tools\pack.ps1
   ```

   Saída: `release\Relinker\vX.Y.Z\Relinker X.Y.Z (Windows).zip` e `.sha256`. O empacotador recusa sobrescrever pacote existente. Se `extension\python\` existir, o runtime Python embutido entra no ZIP; `.bak`, `__pycache__` e temporários ficam fora.
3. Ao publicar no GitHub (somente quando o Eduardo autorizar), use a tag `premiere-relinker-vX.Y.Z`, anexe o ZIP e cole no texto da release a linha do `.sha256`:

   ```text
   <sha256>  Relinker X.Y.Z (Windows).zip
   ```

4. Não edite nem reenvie release publicada. Correção vira novo `PATCH`.
5. A autoatualização instala em `%APPDATA%\Adobe\CEP\extensions\com.noevfx.relinker`, preserva a versão anterior em `_backups` e exige reabrir o Premiere ou recarregar o painel.
