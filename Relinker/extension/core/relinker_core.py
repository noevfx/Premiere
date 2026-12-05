"""Relinker Core: worker JSON Lines para localizar e hidratar mídia na nuvem.

Contrato de saída: uma mensagem JSON por linha em stdout. O processo nunca usa
shell, nunca monta comandos externos com caminhos e não abre conteúdo durante o
scan/match. A leitura de conteúdo acontece apenas no arquivo escolhido para
hidratação.
"""
from __future__ import annotations

import json
import ntpath
import os
import re
import stat as statmod
import sys
import threading
import time
import unicodedata
import uuid
from collections import defaultdict, deque
from typing import Any, Callable, Deque, Dict, Iterable, List, NamedTuple, Optional, Tuple

CORE_VERSION = "1.0.0"
PROTOCOL_VERSION = 2

BS = chr(92)
EXTENDED_PREFIX = BS * 2 + "?" + BS
EXTENDED_UNC_PREFIX = EXTENDED_PREFIX + "UNC" + BS

FILE_ATTRIBUTE_OFFLINE = 0x00001000
FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x00040000
FILE_ATTRIBUTE_PINNED = 0x00080000
FILE_ATTRIBUTE_UNPINNED = 0x00100000
FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x00400000
CLOUD_RECALL_MASK = (
    FILE_ATTRIBUTE_OFFLINE
    | FILE_ATTRIBUTE_RECALL_ON_OPEN
    | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
)

IMAGE_SEQUENCE_EXTENSIONS = frozenset(
    {
        ".bmp",
        ".cin",
        ".dng",
        ".dpx",
        ".exr",
        ".gif",
        ".jpeg",
        ".jpg",
        ".pic",
        ".png",
        ".psd",
        ".sgi",
        ".tga",
        ".tif",
        ".tiff",
        ".webp",
    }
)

VIDEO_EXTENSIONS = frozenset(
    {
        ".avi",
        ".braw",
        ".crm",
        ".m2t",
        ".m2ts",
        ".m4v",
        ".mkv",
        ".mov",
        ".mp4",
        ".mpeg",
        ".mpg",
        ".mts",
        ".mxf",
        ".r3d",
        ".webm",
        ".wmv",
    }
)
AUDIO_EXTENSIONS = frozenset(
    {
        ".aac",
        ".aif",
        ".aiff",
        ".alac",
        ".flac",
        ".m4a",
        ".mp3",
        ".ogg",
        ".wav",
        ".wma",
    }
)
MEDIA_EXTENSIONS = IMAGE_SEQUENCE_EXTENSIONS | VIDEO_EXTENSIONS | AUDIO_EXTENSIONS

SKIP_DIR_NAMES = frozenset(
    {
        ".dropbox.cache",
        ".git",
        ".sync",
        "$recycle.bin",
        "node_modules",
        "system volume information",
    }
)

MATCH_TYPE_WEIGHTS = {
    "original-path": 1000,
    "image-sequence": 90,
    "exact-name": 80,
    "alternate-extension": 45,
}
HIGH_CONFIDENCE_MARGIN = 25.0
MIN_USEFUL_SCORE = 60.0
MAX_SCAN_DEPTH = 256

EventEmitter = Callable[..., None]


def normalize_text(value: Any) -> str:
    """Normaliza texto para comparações Windows: Unicode NFC + casefold."""
    if value is None:
        return ""
    return unicodedata.normalize("NFC", str(value)).casefold()


def strip_extended_prefix(path: Any) -> str:
    """Remove o prefixo de caminho longo e volta para uma forma legível."""
    if path is None:
        return ""
    value = str(path).replace("/", BS)
    lowered = value.casefold()
    if lowered.startswith(EXTENDED_UNC_PREFIX.casefold()):
        return BS * 2 + value[len(EXTENDED_UNC_PREFIX) :]
    if lowered.startswith(EXTENDED_PREFIX.casefold()):
        return value[len(EXTENDED_PREFIX) :]
    return value


def canonical_display_path(path: Any) -> str:
    """Caminho Unicode NFC, sem prefixo estendido, com separadores do Windows."""
    stripped = strip_extended_prefix(path)
    if not stripped:
        return ""
    normalized = unicodedata.normalize("NFC", stripped)
    return ntpath.normpath(normalized)


def normalize_path_key(path: Any) -> str:
    """Chave estável para comparar caminhos sem depender de caixa/Unicode."""
    value = canonical_display_path(path)
    if not value:
        return ""
    return normalize_text(value)


def to_extended_path(path: Any) -> str:
    r"""Converte um caminho absoluto do Windows para a forma ``\\?\``.

    A forma estendida é passada diretamente às APIs de arquivo; ela não é uma
    linha de comando e nunca é interpolada em shell.
    """
    if path is None or str(path) == "":
        raise ValueError("caminho vazio")
    value = str(path).replace("/", BS)
    lowered = value.casefold()
    if lowered.startswith(EXTENDED_PREFIX.casefold()):
        return unicodedata.normalize("NFC", value)
    if value.startswith(BS * 2):
        return unicodedata.normalize("NFC", EXTENDED_PREFIX + "UNC" + BS + value[2:])
    if not ntpath.isabs(value):
        value = os.path.abspath(value)
    return unicodedata.normalize("NFC", EXTENDED_PREFIX + value)


def basename_windows(path: Any) -> str:
    value = canonical_display_path(path)
    if not value:
        return ""
    return ntpath.basename(value)


def split_extension(filename: Any) -> Tuple[str, str]:
    base = basename_windows(filename)
    stem, ext = ntpath.splitext(base)
    return stem, normalize_text(ext)


def path_parts(path: Any) -> List[str]:
    """Partes normalizadas do caminho, excluindo unidade/share e nome vazio."""
    value = strip_extended_prefix(path)
    if not value:
        return []
    value = unicodedata.normalize("NFC", value.replace("/", BS))
    value = ntpath.normpath(value)
    _drive, rest = ntpath.splitdrive(value)
    body = rest.lstrip(BS) if rest else value.lstrip(BS)
    return [normalize_text(part) for part in re.split(r"[\\/]+", body) if part and part != "."]


def parent_parts(path: Any) -> List[str]:
    parts = path_parts(path)
    return parts[:-1] if parts else []


def volume_key(path: Any) -> str:
    value = strip_extended_prefix(path)
    if not value:
        return ""
    drive, _rest = ntpath.splitdrive(unicodedata.normalize("NFC", value.replace("/", BS)))
    return normalize_text(drive.rstrip(BS))


def cloud_state(attrs: Any, provider: str = "") -> str:
    """Classifica o estado sem abrir conteúdo.

    ``unknown`` é usado quando o provedor (notadamente Google Drive) não expõe
    de forma confiável se o objeto já está materializado localmente.
    """
    try:
        attributes = int(attrs or 0)
    except (TypeError, ValueError):
        attributes = 0
    if attributes & CLOUD_RECALL_MASK:
        return "cloud"
    if "google drive" in normalize_text(provider):
        return "unknown"
    return "local"


def media_category(ext: str) -> Optional[str]:
    extension = normalize_text(ext)
    if extension in VIDEO_EXTENSIONS:
        return "video"
    if extension in AUDIO_EXTENSIONS:
        return "audio"
    if extension in IMAGE_SEQUENCE_EXTENSIONS:
        return "image"
    return None


class SequencePattern(NamedTuple):
    prefix: str
    suffix: str
    number: int
    padding: int
    ext: str
    key: str
    loose_key: str


def sequence_key(prefix: str, suffix: str, ext: str, padding: int) -> str:
    return "|".join(
        (
            normalize_text(prefix),
            str(int(padding)),
            normalize_text(suffix),
            normalize_text(ext),
        )
    )


def loose_sequence_key(prefix: str, suffix: str, padding: int) -> str:
    """Assinatura de sequência sem extensão, para achar transcodes de imagem."""
    return "|".join((normalize_text(prefix), str(int(padding)), normalize_text(suffix)))


def parse_sequence_pattern(filename: Any) -> Optional[SequencePattern]:
    """Reconhece nomes de quadros como ``shot_0001.exr``.

    O grupo numérico escolhido é o último do stem. Exige pelo menos dois
    dígitos para reduzir falsos positivos em nomes comuns.
    """
    base = basename_windows(filename)
    stem, ext_key = split_extension(base)
    if not stem or ext_key not in IMAGE_SEQUENCE_EXTENSIONS:
        return None
    matches = list(re.finditer(r"\d{2,12}", stem))
    if not matches:
        return None
    match = matches[-1]
    digits = match.group(0)
    prefix = stem[: match.start()]
    suffix = stem[match.end() :]
    return SequencePattern(
        prefix=prefix,
        suffix=suffix,
        number=int(digits),
        padding=len(digits),
        ext=ext_key,
        key=sequence_key(prefix, suffix, ext_key, len(digits)),
        loose_key=loose_sequence_key(prefix, suffix, len(digits)),
    )


def target_name_for_item(item: Dict[str, Any]) -> str:
    original = item.get("path") or ""
    base = basename_windows(original)
    if base:
        return base
    return str(item.get("name") or "")


class NeededMatcher:
    """Conjunto de nomes/stems/sequências que vale a pena indexar no scan."""

    def __init__(self, items: Iterable[Dict[str, Any]]):
        self.exact_names = set()
        self.stems = set()
        self.sequence_keys = set()
        for item in items:
            names = []
            base = target_name_for_item(item)
            if base:
                names.append(base)
            item_name = str(item.get("name") or "")
            if item_name and normalize_text(item_name) != normalize_text(base):
                names.append(item_name)
            for name in names:
                self.add_name(name)

    def add_name(self, filename: str) -> None:
        base = basename_windows(filename)
        if not base:
            return
        self.exact_names.add(normalize_text(base))
        stem, _ext = split_extension(base)
        if stem:
            self.stems.add(normalize_text(stem))
        pattern = parse_sequence_pattern(base)
        if pattern:
            self.sequence_keys.add(pattern.loose_key)

    def matches(self, record: Dict[str, Any]) -> bool:
        name_key = normalize_text(record.get("name") or "")
        if name_key in self.exact_names:
            return True
        stem, _ext = split_extension(record.get("name") or "")
        if stem and normalize_text(stem) in self.stems:
            return True
        pattern = parse_sequence_pattern(record.get("name") or "")
        return bool(pattern and pattern.loose_key in self.sequence_keys)


class ScanIndex:
    """Índice em memória de metadados; nunca contém bytes de arquivos."""

    def __init__(self) -> None:
        self.by_name: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        self.by_stem: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        self.by_sequence: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        self.by_sequence_loose: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        self.by_path: Dict[str, Dict[str, Any]] = {}
        self._seen_paths = set()

    def add(self, record: Dict[str, Any]) -> bool:
        path_key = normalize_path_key(record.get("path") or "")
        if not path_key or path_key in self._seen_paths:
            return False
        rec = dict(record)
        rec["pathKey"] = path_key
        name = str(rec.get("name") or basename_windows(rec.get("path")))
        rec["name"] = name
        stem, ext = split_extension(name)
        rec["ext"] = ext
        rec["stemKey"] = normalize_text(stem)
        pattern = parse_sequence_pattern(name)
        self._seen_paths.add(path_key)
        self.by_path[path_key] = rec
        self.by_name[normalize_text(name)].append(rec)
        if rec["stemKey"]:
            self.by_stem[rec["stemKey"]].append(rec)
        if pattern:
            rec["sequenceKey"] = pattern.key
            rec["sequenceLooseKey"] = pattern.loose_key
            self.by_sequence[pattern.key].append(rec)
            self.by_sequence_loose[pattern.loose_key].append(rec)
        return True

    def exact_candidates(self, filename: str) -> List[Dict[str, Any]]:
        return list(self.by_name.get(normalize_text(basename_windows(filename)), []))

    def stem_candidates(self, filename: str) -> List[Dict[str, Any]]:
        stem, _ext = split_extension(filename)
        return list(self.by_stem.get(normalize_text(stem), []))

    def sequence_candidates(self, pattern: SequencePattern) -> List[Dict[str, Any]]:
        """Quadros da mesma assinatura, inclusive extensão de imagem alternativa."""
        return list(self.by_sequence_loose.get(pattern.loose_key, []))

    def strict_sequence_candidates(self, pattern: SequencePattern) -> List[Dict[str, Any]]:
        return list(self.by_sequence.get(pattern.key, []))

    def original_candidate(self, path: str) -> Optional[Dict[str, Any]]:
        return self.by_path.get(normalize_path_key(path))

    def __len__(self) -> int:
        return len(self.by_path)


class CancellationToken:
    def __init__(self) -> None:
        self._event = threading.Event()

    def cancel(self) -> None:
        self._event.set()

    @property
    def cancelled(self) -> bool:
        return self._event.is_set()

    def throw_if_cancelled(self) -> None:
        if self.cancelled:
            raise HydrationCancelled("operação cancelada")


class HydrationCancelled(Exception):
    pass


class CfApiUnavailableError(Exception):
    pass


class JsonLineProtocol:
    """Emissor thread-safe de JSON Lines."""

    def __init__(self, stream: Any = None) -> None:
        self.stream = stream if stream is not None else sys.stdout
        self._lock = threading.Lock()
        self.closed = False

    def emit(self, event_type: str, **payload: Any) -> None:
        message = {"type": event_type}
        message.update(payload)
        line = json.dumps(message, ensure_ascii=False, separators=(",", ":"))
        try:
            with self._lock:
                self.stream.write(line + "\n")
                self.stream.flush()
        except (BrokenPipeError, ValueError):
            self.closed = True


def _noop_emit(_event_type: str, **_payload: Any) -> None:
    return None


def stat_file_metadata(path: str, provider: str = "", root: str = "", kind: str = "") -> Optional[Dict[str, Any]]:
    """Lê somente metadados de um arquivo regular, sem abrir seu conteúdo."""
    if not path:
        return None
    try:
        st = os.stat(to_extended_path(path), follow_symlinks=False)
    except (OSError, ValueError):
        return None
    if not statmod.S_ISREG(st.st_mode):
        return None
    attrs = int(getattr(st, "st_file_attributes", 0) or 0)
    display = canonical_display_path(path)
    return {
        "path": display,
        "name": basename_windows(display),
        "size": int(st.st_size),
        "mtime": float(st.st_mtime),
        "attrs": attrs,
        "pinned": bool(attrs & FILE_ATTRIBUTE_PINNED),
        "state": cloud_state(attrs, provider),
        "provider": provider,
        "root": root,
        "kind": kind,
    }


def normalize_root_specs(roots: Iterable[Any]) -> List[Dict[str, Any]]:
    normalized: List[Dict[str, Any]] = []
    seen = set()
    for entry in roots or []:
        if isinstance(entry, dict):
            raw_path = entry.get("path") or ""
            provider = str(entry.get("provider") or "manual")
            kind = str(entry.get("kind") or "folder")
        else:
            raw_path = str(entry or "")
            provider = "manual"
            kind = "folder"
        path = canonical_display_path(raw_path)
        if not path:
            continue
        key = normalize_path_key(path)
        if key in seen:
            continue
        seen.add(key)
        normalized.append({"path": path, "provider": provider, "kind": kind})
    return normalized


def path_within_root(path: Any, root: Any) -> bool:
    """Compara containment de caminho em texto, com fronteira de pasta."""
    child = normalize_path_key(path)
    root_key = normalize_path_key(root)
    if not child or not root_key:
        return False
    if child == root_key:
        return True
    prefix = root_key if root_key.endswith(BS) else root_key + BS
    return child.startswith(prefix)


def root_context_for_path(path: Any, roots: Iterable[Dict[str, Any]]) -> Tuple[str, str, str]:
    """Infere provider/kind/root mais específico para um caminho."""
    best: Optional[Dict[str, Any]] = None
    best_len = -1
    for spec in roots or []:
        root_path = str(spec.get("path") or "")
        if path_within_root(path, root_path) and len(root_path) > best_len:
            best = spec
            best_len = len(root_path)
    if best is None:
        return "caminho original", "original", ""
    return (
        str(best.get("provider") or "caminho original"),
        str(best.get("kind") or "original"),
        str(best.get("path") or ""),
    )


def precheck_original_paths(
    items: Iterable[Dict[str, Any]],
    cancel_token: Optional[CancellationToken] = None,
    emit: EventEmitter = _noop_emit,
    roots: Iterable[Dict[str, Any]] = (),
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Verifica só metadados dos caminhos originais antes de varrer nuvens.

    Retorna ``(itens_sem_original, registros_encontrados)``. Isso evita uma
    varredura completa quando o arquivo já existe no caminho que o Premiere
    conhece; nada de conteúdo é aberto aqui.
    """
    token = cancel_token or CancellationToken()
    missing: List[Dict[str, Any]] = []
    found: List[Dict[str, Any]] = []
    item_list = list(items)
    emit("scan-precheck-started", total=len(item_list), metadataOnly=True)
    for position, item in enumerate(item_list, 1):
        if token.cancelled:
            break
        original_path = str(item.get("path") or "")
        provider, kind, root = root_context_for_path(original_path, roots)
        record = stat_file_metadata(original_path, provider=provider, root=root, kind=kind) if original_path else None
        if record is None:
            missing.append(item)
        else:
            found.append(record)
        if position % 20 == 0 or position == len(item_list):
            emit("scan-precheck-progress", done=position, total=len(item_list), found=len(found), missing=len(missing))
    emit("scan-precheck-complete", total=len(item_list), found=len(found), missing=len(missing), cancelled=token.cancelled)
    return missing, found


def scan_roots(
    roots: Iterable[Any],
    needed: NeededMatcher,
    emit: EventEmitter = _noop_emit,
    cancel_token: Optional[CancellationToken] = None,
    progress_interval: float = 0.5,
) -> Tuple[ScanIndex, Dict[str, int]]:
    """Varre metadados com ``os.scandir``; nunca abre arquivos."""
    token = cancel_token or CancellationToken()
    root_specs = normalize_root_specs(roots)
    index = ScanIndex()
    totals = {"files": 0, "dirs": 0, "bytes": 0, "errors": 0, "indexed": 0}

    for root_index, spec in enumerate(root_specs):
        if token.cancelled:
            break
        root_path = spec["path"]
        provider = spec.get("provider", "")
        kind = spec.get("kind", "")
        emit(
            "root-start",
            root=root_path,
            provider=provider,
            kind=kind,
            rootIndex=root_index,
            rootCount=len(root_specs),
        )
        root_stats = {"files": 0, "dirs": 0, "bytes": 0, "errors": 0, "indexed": 0}
        suppressed_errors = 0
        started = time.monotonic()
        last_progress = started
        root_key = normalize_path_key(root_path)
        if not root_key or not os.path.isdir(to_extended_path(root_path)):
            root_stats["errors"] += 1
            totals["errors"] += 1
            emit("root-error", root=root_path, provider=provider, error="raiz inexistente ou inacessível")
            continue

        stack: List[Tuple[str, int]] = [(root_path, 0)]
        visited = {root_key}

        def note_error(path: str, exc: BaseException) -> None:
            nonlocal suppressed_errors
            root_stats["errors"] += 1
            totals["errors"] += 1
            if root_stats["errors"] <= 20:
                emit("scan-error", root=root_path, path=path, error=str(exc), errorType=exc.__class__.__name__)
            else:
                suppressed_errors += 1

        while stack and not token.cancelled:
            current, depth = stack.pop()
            root_stats["dirs"] += 1
            totals["dirs"] += 1
            if depth > MAX_SCAN_DEPTH:
                note_error(current, OSError("profundidade máxima excedida"))
                continue
            try:
                iterator = os.scandir(to_extended_path(current))
            except (OSError, ValueError) as exc:
                note_error(current, exc)
                continue

            try:
                with iterator:
                    for entry in iterator:
                        if token.cancelled:
                            break
                        name = entry.name
                        child_path = strip_extended_prefix(entry.path)
                        try:
                            try:
                                if entry.is_symlink():
                                    continue
                            except OSError:
                                pass
                            if entry.is_dir(follow_symlinks=False):
                                if normalize_text(name) not in SKIP_DIR_NAMES and depth < MAX_SCAN_DEPTH:
                                    child_key = normalize_path_key(child_path)
                                    if child_key and child_key not in visited:
                                        visited.add(child_key)
                                        stack.append((canonical_display_path(child_path), depth + 1))
                                continue
                            if not entry.is_file(follow_symlinks=False):
                                continue
                            st = entry.stat(follow_symlinks=False)
                        except OSError as exc:
                            note_error(child_path, exc)
                            continue

                        size = int(getattr(st, "st_size", 0) or 0)
                        attrs = int(getattr(st, "st_file_attributes", 0) or 0)
                        root_stats["files"] += 1
                        root_stats["bytes"] += size
                        totals["files"] += 1
                        totals["bytes"] += size
                        record = {
                            "path": canonical_display_path(child_path),
                            "name": name,
                            "size": size,
                            "mtime": float(getattr(st, "st_mtime", 0.0) or 0.0),
                            "attrs": attrs,
                            "pinned": bool(attrs & FILE_ATTRIBUTE_PINNED),
                            "state": cloud_state(attrs, provider),
                            "provider": provider,
                            "root": root_path,
                            "kind": kind,
                        }
                        if needed.matches(record) and index.add(record):
                            root_stats["indexed"] += 1
                            totals["indexed"] += 1

                        now = time.monotonic()
                        if now - last_progress >= progress_interval:
                            last_progress = now
                            emit(
                                "scan-progress",
                                root=root_path,
                                provider=provider,
                                dirs=totals["dirs"],
                                files=totals["files"],
                                bytes=totals["bytes"],
                                indexed=totals["indexed"],
                                errors=totals["errors"],
                                rootDirs=root_stats["dirs"],
                                rootFiles=root_stats["files"],
                                elapsed=round(now - started, 3),
                            )
            except OSError as exc:
                note_error(current, exc)

        elapsed = round(time.monotonic() - started, 3)
        if token.cancelled:
            emit(
                "root-cancelled",
                root=root_path,
                provider=provider,
                dirs=root_stats["dirs"],
                files=root_stats["files"],
                indexed=root_stats["indexed"],
                elapsed=elapsed,
            )
            break
        emit(
            "root-done",
            root=root_path,
            provider=provider,
            dirs=root_stats["dirs"],
            files=root_stats["files"],
            bytes=root_stats["bytes"],
            indexed=root_stats["indexed"],
            errors=root_stats["errors"],
            suppressedErrors=suppressed_errors,
            elapsed=elapsed,
        )

    return index, totals


def folder_context_score(original_path: str, candidate_path: str) -> int:
    """Score de contexto de pasta, de 0 a 100, sem consultar disco."""
    original_parents = parent_parts(original_path)
    candidate_parents = parent_parts(candidate_path)
    if not original_parents or not candidate_parents:
        return 0
    same_volume = volume_key(original_path) == volume_key(candidate_path)
    if original_parents == candidate_parents:
        return 100 if same_volume else 80

    tail = 0
    for original_part, candidate_part in zip(reversed(original_parents), reversed(candidate_parents)):
        if original_part != candidate_part:
            break
        tail += 1
    if tail == 0:
        return 5 if same_volume else 0

    score = min(70, tail * 25)
    depth_delta = abs(len(original_parents) - len(candidate_parents))
    score += max(0, 10 - depth_delta * 2)
    if same_volume:
        score += 5
    return min(100, score)


def _candidate_path(candidate: Any) -> str:
    if isinstance(candidate, dict):
        return str(candidate.get("path") or "")
    return str(candidate or "")


def score_candidate(
    original_path: str,
    candidate: Dict[str, Any],
    match_kind: str = "exact-name",
    item: Optional[Dict[str, Any]] = None,
) -> Dict[str, float]:
    """Pontua um candidato por tipo de match, contexto de pasta e tamanho."""
    folder_score = folder_context_score(original_path, _candidate_path(candidate))
    type_score = float(MATCH_TYPE_WEIGHTS.get(match_kind, 0))
    if match_kind == "image-sequence":
        count = int(candidate.get("sequenceCount") or 1)
        type_score = 60.0 + min(25.0, float(count))
        if candidate.get("sequenceExactFrame"):
            type_score += 10.0

    size_score = 0.0
    expected_size = 0
    if item:
        try:
            expected_size = int(item.get("size") or item.get("mediaSize") or 0)
        except (TypeError, ValueError):
            expected_size = 0
    try:
        candidate_size = int(candidate.get("size") or 0)
    except (TypeError, ValueError):
        candidate_size = 0
    if expected_size > 0 and candidate_size > 0:
        if candidate_size == expected_size:
            size_score = 12.0
        else:
            ratio = abs(candidate_size - expected_size) / float(expected_size)
            if ratio <= 0.01:
                size_score = 8.0
            elif ratio <= 0.05:
                size_score = 4.0

    total = type_score + folder_score + size_score
    return {
        "score": round(total, 3),
        "folderScore": float(folder_score),
        "typeScore": round(type_score, 3),
        "sizeScore": round(size_score, 3),
    }


def score(original_path: str, candidate: Dict[str, Any]) -> int:
    """Compatibilidade com a versão inicial: score inteiro de contexto+tipo."""
    kind = str(candidate.get("matchKind") or "exact-name") if isinstance(candidate, dict) else "exact-name"
    return int(score_candidate(original_path, candidate, kind).get("score") or 0)


def sequence_groups(records: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Agrupa quadros por pasta + assinatura da sequência."""
    groups: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for record in records:
        pattern = parse_sequence_pattern(record.get("name") or record.get("path") or "")
        if not pattern:
            continue
        path = str(record.get("path") or "")
        directory = canonical_display_path(ntpath.dirname(path))
        group_key = (normalize_path_key(directory), pattern.key)
        group = groups.setdefault(
            group_key,
            {"directory": directory, "sequenceKey": pattern.key, "frames": []},
        )
        frame = dict(record)
        frame["frameNumber"] = pattern.number
        frame["framePadding"] = pattern.padding
        group["frames"].append(frame)

    output = []
    for group in groups.values():
        frames = sorted(group["frames"], key=lambda rec: (int(rec.get("frameNumber") or 0), normalize_text(rec.get("path"))))
        numbers = [int(rec.get("frameNumber") or 0) for rec in frames]
        group["frames"] = frames
        group["count"] = len(frames)
        group["firstFrame"] = min(numbers) if numbers else 0
        group["lastFrame"] = max(numbers) if numbers else 0
        output.append(group)
    output.sort(key=lambda grp: (-int(grp.get("count") or 0), normalize_text(grp.get("directory"))))
    return output


def sequence_match_candidates(index: ScanIndex, pattern: SequencePattern) -> List[Dict[str, Any]]:
    """Escolhe um representante por grupo de sequência.

    Se o número do quadro original existir, ele é o representante; caso
    contrário usa o primeiro quadro disponível, que é o formato normalmente
    esperado por importadores de sequência.
    """
    representatives: List[Dict[str, Any]] = []
    for group in sequence_groups(index.sequence_candidates(pattern)):
        frames = list(group.get("frames") or [])
        if not frames:
            continue
        exact = next((rec for rec in frames if int(rec.get("frameNumber") or -1) == pattern.number), None)
        representative = dict(exact or frames[0])
        representative.update(
            {
                "sequenceCount": int(group.get("count") or len(frames)),
                "sequenceFirstFrame": int(group.get("firstFrame") or 0),
                "sequenceLastFrame": int(group.get("lastFrame") or 0),
                "sequenceExactFrame": bool(exact),
                "sequenceDirectory": group.get("directory") or "",
                "sequenceKey": group.get("sequenceKey") or pattern.key,
            }
        )
        representatives.append(representative)
    return representatives


def _add_candidate(candidates: Dict[str, Dict[str, Any]], record: Dict[str, Any], kind: str, extra: Optional[Dict[str, Any]] = None) -> None:
    key = normalize_path_key(record.get("path") or "")
    if not key:
        return
    if key not in candidates:
        candidate = dict(record)
        candidate["_kindSet"] = set()
        candidates[key] = candidate
    candidate = candidates[key]
    candidate["_kindSet"].add(kind)
    if extra:
        for extra_key, value in extra.items():
            candidate.setdefault(extra_key, value)


def collect_candidates(item: Dict[str, Any], index: ScanIndex, stat_original: bool = True) -> List[Dict[str, Any]]:
    candidates: Dict[str, Dict[str, Any]] = {}
    original_path = str(item.get("path") or "")
    target_name = target_name_for_item(item)

    if original_path:
        original = index.original_candidate(original_path)
        if original is None and stat_original:
            original = stat_file_metadata(original_path, provider="caminho original", kind="original")
        if original is not None:
            _add_candidate(candidates, original, "original-path")

    if target_name:
        for record in index.exact_candidates(target_name):
            _add_candidate(candidates, record, "exact-name")

        pattern = parse_sequence_pattern(target_name)
        if pattern:
            for record in sequence_match_candidates(index, pattern):
                _add_candidate(
                    candidates,
                    record,
                    "image-sequence",
                    {
                        "sequenceCount": record.get("sequenceCount"),
                        "sequenceFirstFrame": record.get("sequenceFirstFrame"),
                        "sequenceLastFrame": record.get("sequenceLastFrame"),
                        "sequenceExactFrame": record.get("sequenceExactFrame"),
                        "sequenceDirectory": record.get("sequenceDirectory"),
                        "sequenceKey": record.get("sequenceKey"),
                    },
                )
                record_ext = normalize_text(record.get("ext") or split_extension(record.get("name") or "")[1])
                if record_ext and record_ext != pattern.ext:
                    _add_candidate(candidates, record, "alternate-extension")

        stem, target_ext = split_extension(target_name)
        target_category = media_category(target_ext)
        if stem and target_category:
            for record in index.stem_candidates(target_name):
                record_ext = normalize_text(record.get("ext") or split_extension(record.get("name") or "")[1])
                if record_ext != target_ext and media_category(record_ext) == target_category:
                    _add_candidate(candidates, record, "alternate-extension")

    return list(candidates.values())


def _primary_match_kind(candidate: Dict[str, Any]) -> str:
    kinds = set(candidate.get("_kindSet") or candidate.get("matchKinds") or {"exact-name"})
    if "original-path" in kinds:
        return "original-path"
    if "image-sequence" in kinds and int(candidate.get("sequenceCount") or 0) > 1:
        return "image-sequence"
    return max(kinds, key=lambda kind: MATCH_TYPE_WEIGHTS.get(kind, 0))


def rank_candidates(item: Dict[str, Any], candidates: Iterable[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], str, Optional[float]]:
    original_path = str(item.get("path") or "")
    scored: List[Dict[str, Any]] = []
    for raw in candidates:
        candidate = dict(raw)
        kind = _primary_match_kind(candidate)
        details = score_candidate(original_path, candidate, kind, item)
        candidate.update(details)
        candidate["matchKind"] = kind
        kinds = set(candidate.get("_kindSet") or {kind})
        candidate["matchKinds"] = sorted(kinds, key=lambda value: MATCH_TYPE_WEIGHTS.get(value, 0), reverse=True)
        candidate["_kindSet"] = kinds
        scored.append(candidate)

    def sort_key(candidate: Dict[str, Any]) -> Tuple[float, int, int, float]:
        state_rank = {"local": 2, "unknown": 1, "cloud": 0}.get(str(candidate.get("state") or ""), 1)
        return (
            float(candidate.get("score") or 0.0),
            int(MATCH_TYPE_WEIGHTS.get(str(candidate.get("matchKind") or ""), 0)),
            state_rank,
            float(candidate.get("mtime") or 0.0),
        )

    scored.sort(key=sort_key, reverse=True)
    if not scored:
        return [], "missing", None
    if len(scored) == 1:
        margin = None
        confidence = "high" if float(scored[0].get("score") or 0.0) >= MIN_USEFUL_SCORE else "ambiguous"
    else:
        margin = round(float(scored[0].get("score") or 0.0) - float(scored[1].get("score") or 0.0), 3)
        if float(scored[0].get("score") or 0.0) < MIN_USEFUL_SCORE:
            confidence = "ambiguous"
        elif margin >= HIGH_CONFIDENCE_MARGIN:
            confidence = "high"
        else:
            confidence = "ambiguous"
    return scored, confidence, margin


def public_candidate(candidate: Dict[str, Any]) -> Dict[str, Any]:
    output = {}
    for key, value in candidate.items():
        if key.startswith("_"):
            continue
        if isinstance(value, set):
            output[key] = sorted(value)
        else:
            output[key] = value
    return output


def match_one_item(item: Dict[str, Any], index: ScanIndex, stat_original: bool = True) -> Dict[str, Any]:
    result = dict(item)
    candidates = collect_candidates(item, index, stat_original=stat_original)
    if not candidates:
        result.update({"match": "missing", "confidence": "none", "candidates": [], "candidateDetails": []})
        return result

    ranked, confidence, margin = rank_candidates(item, candidates)
    top = ranked[0]
    # Troca de extensão é uma pista útil, mas nunca deve ser automática:
    # pode ser uma versão/transcode diferente da mídia original.
    if "alternate-extension" in set(top.get("matchKinds") or []) and confidence == "high":
        confidence = "manual"
    details = [public_candidate(candidate) for candidate in ranked[:8]]
    result.update(
        {
            "match": "found",
            "target": top.get("path"),
            "size": top.get("size"),
            "state": top.get("state"),
            "provider": top.get("provider"),
            "root": top.get("root"),
            "confidence": confidence,
            "score": top.get("score"),
            "folderScore": top.get("folderScore"),
            "typeScore": top.get("typeScore"),
            "margin": margin,
            "matchKind": top.get("matchKind"),
            "matchKinds": top.get("matchKinds"),
            "candidates": [candidate.get("path") for candidate in ranked[:8]],
            "candidateDetails": details,
        }
    )
    for sequence_field in (
        "sequenceCount",
        "sequenceFirstFrame",
        "sequenceLastFrame",
        "sequenceExactFrame",
        "sequenceDirectory",
    ):
        if sequence_field in top:
            result[sequence_field] = top[sequence_field]
    if confidence != "high":
        result["hydrationRecommended"] = False
    else:
        result["hydrationRecommended"] = top.get("state") in ("cloud", "unknown")
    return result


def match_items(
    items: Iterable[Dict[str, Any]],
    index: ScanIndex,
    emit: EventEmitter = _noop_emit,
    stat_original: bool = True,
) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    for item in items:
        result = match_one_item(item, index, stat_original=stat_original)
        results.append(result)
        if result.get("match") == "missing":
            emit("match-missing", id=item.get("id"), name=item.get("name"), path=item.get("path"))
        elif result.get("confidence") == "high":
            emit(
                "match-found",
                id=item.get("id"),
                name=item.get("name"),
                target=result.get("target"),
                score=result.get("score"),
                margin=result.get("margin"),
                matchKind=result.get("matchKind"),
                candidates=result.get("candidates"),
            )
        else:
            emit(
                "match-ambiguous",
                id=item.get("id"),
                name=item.get("name"),
                target=result.get("target"),
                score=result.get("score"),
                margin=result.get("margin"),
                matchKind=result.get("matchKind"),
                candidates=result.get("candidates"),
            )
    return results


def match_counts(results: Iterable[Dict[str, Any]]) -> Dict[str, int]:
    counts = {"total": 0, "found": 0, "missing": 0, "high": 0, "manual": 0, "ambiguous": 0}
    for result in results:
        counts["total"] += 1
        if result.get("match") == "missing":
            counts["missing"] += 1
        else:
            counts["found"] += 1
            confidence = result.get("confidence")
            if confidence == "high":
                counts["high"] += 1
            elif confidence == "manual":
                counts["manual"] += 1
            else:
                counts["ambiguous"] += 1
    return counts


# API pequena de compatibilidade para testes e consumidores que trabalham só
# com o motor puro de matching. O protocolo JSONL continua usando
# ``match='found'`` para preservar o painel CEP atual.


class FileEntry(dict):
    """Entrada de metadados compatível com testes/antigas integrações."""

    def __init__(self, path: str, name: str, size: int, mtime: float, attrs: int, provider: str, kind: str) -> None:
        super().__init__(
            path=canonical_display_path(path),
            name=str(name or basename_windows(path)),
            size=int(size or 0),
            mtime=float(mtime or 0.0),
            attrs=int(attrs or 0),
            pinned=bool(int(attrs or 0) & FILE_ATTRIBUTE_PINNED),
            state=cloud_state(attrs, provider),
            provider=provider,
            root="",
            kind=kind,
        )


Index = ScanIndex


def match_item(item: Dict[str, Any], index: ScanIndex) -> Dict[str, Any]:
    """Wrapper puro de matching com rótulos curtos usados em testes.

    Não consulta o disco (``stat_original=False``) e não faz download. O
    painel usa ``match_one_item`` diretamente porque precisa do formato
    ``found/missing`` do protocolo atual.
    """
    result = dict(item)
    if item.get("canChange") is False:
        result.update({"match": "unsupported", "confidence": "none", "candidates": [], "candidateDetails": []})
        return result

    matched = match_one_item(item, index, stat_original=False)
    result.update(matched)
    if matched.get("match") == "missing":
        return result

    kind = str(matched.get("matchKind") or "")
    kinds = set(matched.get("matchKinds") or [])
    if kind == "original-path":
        short_match = "original"
    elif kind == "exact-name":
        short_match = "exact"
    elif kind == "image-sequence":
        # Se o frame exato também foi encontrado, o match principal é o nome
        # exato; a sequência entra como contexto adicional. Se falta o frame,
        # o representante do grupo é proposto como sequência.
        short_match = "exact" if matched.get("sequenceExactFrame") and "exact-name" in kinds else "sequence"
    elif kind == "alternate-extension":
        short_match = "stem"
    else:
        short_match = "found"

    result["match"] = short_match
    if "alternate-extension" in kinds:
        result["confidence"] = "manual"
    return result


# ----------------------------- Detecção de raízes -----------------------------


def _provider_from_syncroot_id(syncroot_id: str) -> str:
    first = str(syncroot_id or "").split("!", 1)[0].strip()
    return first or "Cloud Files"


def _registry_cloud_roots() -> List[Dict[str, Any]]:
    if os.name != "nt":
        return []
    roots: List[Dict[str, Any]] = []
    try:
        import winreg
    except ImportError:
        return []

    key_path = BS.join(["SOFTWARE", "Microsoft", "Windows", "CurrentVersion", "Explorer", "SyncRootManager"])
    hives = (("HKLM", winreg.HKEY_LOCAL_MACHINE), ("HKCU", winreg.HKEY_CURRENT_USER))
    for hive_name, hive in hives:
        try:
            base = winreg.OpenKeyEx(hive, key_path, 0, winreg.KEY_READ)
        except OSError:
            continue
        with base:
            subkey_index = 0
            while True:
                try:
                    syncroot_id = winreg.EnumKey(base, subkey_index)
                    subkey_index += 1
                except OSError:
                    break
                user_syncroots_path = syncroot_id + BS + "UserSyncRoots"
                try:
                    user_key = winreg.OpenKeyEx(base, user_syncroots_path, 0, winreg.KEY_READ)
                except OSError:
                    continue
                with user_key:
                    value_index = 0
                    while True:
                        try:
                            value_name, value_data, _value_type = winreg.EnumValue(user_key, value_index)
                            value_index += 1
                        except OSError:
                            break
                        if isinstance(value_data, bytes):
                            try:
                                value_data = value_data.decode("utf-16-le", errors="replace").rstrip("\x00")
                            except Exception:
                                value_data = value_data.decode(errors="replace")
                        expanded_path = os.path.expandvars(str(value_data or ""))
                        path = canonical_display_path(expanded_path)
                        if not path:
                            continue
                        roots.append(
                            {
                                "path": path,
                                "provider": _provider_from_syncroot_id(syncroot_id),
                                "kind": "cloud-files",
                                "source": hive_name + BS + key_path + BS + syncroot_id,
                                "userSid": str(value_name),
                            }
                        )
    return roots


def _google_drive_volume_roots() -> List[Dict[str, Any]]:
    if os.name != "nt":
        return []
    try:
        import ctypes
        from ctypes import wintypes
    except ImportError:
        return []

    roots: List[Dict[str, Any]] = []
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    except (OSError, AttributeError):
        return []

    get_volume_information = kernel32.GetVolumeInformationW
    get_volume_information.argtypes = [
        wintypes.LPCWSTR,
        wintypes.LPWSTR,
        wintypes.DWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
        wintypes.LPWSTR,
        wintypes.DWORD,
    ]
    get_volume_information.restype = wintypes.BOOL

    for letter in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
        root = letter + ":" + BS
        volume_name = ctypes.create_unicode_buffer(261)
        filesystem_name = ctypes.create_unicode_buffer(261)
        try:
            ok = get_volume_information(root, volume_name, 261, None, None, None, filesystem_name, 261)
        except OSError:
            ok = False
        if not ok:
            continue
        label = normalize_text(volume_name.value)
        filesystem = normalize_text(filesystem_name.value)
        if "google drive" in label or "googledrivefs" in filesystem or filesystem == "drivefs":
            roots.append(
                {
                    "path": root,
                    "provider": "Google Drive",
                    "kind": "google-drive-volume",
                    "source": "volume:" + root,
                    "volumeLabel": volume_name.value,
                    "fileSystem": filesystem_name.value,
                }
            )
    return roots


def detect_cloud_roots() -> List[Dict[str, Any]]:
    """Detecta raízes Cloud Files em HKLM/HKCU e Google Drive por volume."""
    detected = _registry_cloud_roots() + _google_drive_volume_roots()
    output: List[Dict[str, Any]] = []
    seen = set()
    for root in detected:
        key = normalize_path_key(root.get("path"))
        if not key or key in seen:
            continue
        seen.add(key)
        output.append(root)
    output.sort(key=lambda item: (normalize_text(item.get("provider")), normalize_text(item.get("path"))))
    return output


# ------------------------------- Hidratação ----------------------------------


class HydrationJob(NamedTuple):
    id: str
    path: str
    size: int
    provider: str
    batch_id: str
    state: str


def _load_cfapi() -> Dict[str, Any]:
    if os.name != "nt":
        raise CfApiUnavailableError("CfHydratePlaceholder só existe no Windows")
    try:
        import ctypes
        from ctypes import wintypes
    except ImportError as exc:
        raise CfApiUnavailableError("ctypes indisponível") from exc

    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        cldapi = ctypes.WinDLL("cldapi", use_last_error=True)
    except (OSError, AttributeError) as exc:
        raise CfApiUnavailableError("cldapi.dll indisponível") from exc

    kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    ]
    kernel32.CreateFileW.restype = wintypes.HANDLE
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    cldapi.CfHydratePlaceholder.argtypes = [
        wintypes.HANDLE,
        ctypes.c_longlong,
        ctypes.c_longlong,
        wintypes.DWORD,
        ctypes.c_void_p,
    ]
    cldapi.CfHydratePlaceholder.restype = ctypes.c_long
    return {"ctypes": ctypes, "kernel32": kernel32, "cldapi": cldapi}


def hydrate_with_cfapi(path: str) -> None:
    """Chama CfHydratePlaceholder no arquivo informado, sem shell."""
    api = _load_cfapi()
    ctypes_module = api["ctypes"]
    kernel32 = api["kernel32"]
    cldapi = api["cldapi"]

    file_share_read = 0x00000001
    file_share_write = 0x00000002
    file_share_delete = 0x00000004
    open_existing = 3
    invalid_handle = ctypes_module.c_void_p(-1).value

    handle = kernel32.CreateFileW(
        to_extended_path(path),
        0,
        file_share_read | file_share_write | file_share_delete,
        None,
        open_existing,
        0,
        None,
    )
    if handle == invalid_handle or not handle:
        error = ctypes_module.get_last_error()
        raise ctypes_module.WinError(error)

    try:
        result = int(cldapi.CfHydratePlaceholder(handle, 0, -1, 0, None))
    finally:
        kernel32.CloseHandle(handle)
    if result != 0:
        raise OSError("CfHydratePlaceholder falhou com HRESULT 0x%08X" % (result & 0xFFFFFFFF))


def hydrate_with_cfapi_observed(
    path: str,
    total: int,
    token: CancellationToken,
    progress: Callable[..., None],
) -> None:
    """Executa a API síncrona emitindo eventos honestos, sem inventar bytes."""
    progress(0, total, basis="event", phase="cfapi-requested", method="cfapi")
    outcome: Dict[str, Any] = {}

    def call_api() -> None:
        try:
            hydrate_with_cfapi(path)
            outcome["ok"] = True
        except Exception as exc:  # repassado na thread dona do job
            outcome["error"] = exc

    started = time.monotonic()
    worker = threading.Thread(target=call_api, name="relinker-cfapi", daemon=True)
    worker.start()
    last_heartbeat = started
    cancel_announced = False
    while worker.is_alive():
        worker.join(0.25)
        now = time.monotonic()
        if token.cancelled and not cancel_announced:
            cancel_announced = True
            progress(
                0,
                total,
                basis="event",
                phase="cancel-waiting-native",
                method="cfapi",
                elapsed=round(now - started, 3),
            )
        elif now - last_heartbeat >= 2.0:
            last_heartbeat = now
            progress(
                0,
                total,
                basis="event",
                phase="hydrating",
                method="cfapi",
                elapsed=round(now - started, 3),
            )
    error = outcome.get("error")
    if error is not None:
        raise error
    progress(
        0,
        total,
        basis="event",
        phase="cfapi-complete",
        method="cfapi",
        elapsed=round(time.monotonic() - started, 3),
    )


def physical_size_windows(path: str) -> int:
    """Tamanho realmente alocado em disco (cresce durante a hidratação)."""
    try:
        import ctypes as _ct
        from ctypes import wintypes as _wt
        k32 = _ct.WinDLL("kernel32", use_last_error=True)
        high = _wt.DWORD(0)
        low = k32.GetCompressedFileSizeW(str(to_extended_path(path)), _ct.byref(high))
        err = _ct.get_last_error()
        if low == 0xFFFFFFFF and err:
            return 0
        return (int(high.value) << 32) + int(low or 0)
    except Exception:
        return 0


def controlled_read_hydrate(
    path: str,
    total: int,
    token: CancellationToken,
    progress: Callable[..., None],
    chunk_size: int = 1024 * 1024,
) -> int:
    """Fallback: leitura sequencial controlada que força hidratação no local.

    Os bytes são descartados imediatamente; nada é copiado para outro arquivo.
    """
    done = 0
    progress(0, total, basis="bytes", phase="read-started", method="read-fallback")
    started = time.monotonic()
    last_emit = 0.0
    # Em provedores que materializam o arquivo inteiro em background (Dropbox),
    # o progresso real e o crescimento do tamanho fisico em disco, nao o ritmo
    # da nossa leitura. Um poller observa esse tamanho e o progresso emite o
    # maior dos dois valores.
    physical = [0]
    stop_poll = [False]

    def _poll_physical() -> None:
        while not stop_poll[0]:
            v = physical_size_windows(path)
            if v:
                physical[0] = min(v, total) if total else v
            time.sleep(0.6)

    poller = threading.Thread(target=_poll_physical, daemon=True)
    poller.start()
    try:
      with open(to_extended_path(path), "rb", buffering=0) as stream:
        while True:
            token.throw_if_cancelled()
            chunk = stream.read(chunk_size)
            if not chunk:
                break
            done += len(chunk)
            now = time.monotonic()
            complete_enough = bool(total and done >= total)
            if now - last_emit >= 0.25 or complete_enough:
                last_emit = now
                progress(
                    max(done, physical[0]),
                    total,
                    basis="bytes",
                    phase="reading",
                    method="read-fallback",
                    elapsed=round(now - started, 3),
                )
            if complete_enough:
                break
    finally:
        stop_poll[0] = True
    if total and done < total:
        raise OSError("leitura terminou antes do tamanho esperado (%s de %s bytes)" % (done, total))
    progress(
        done,
        total,
        basis="bytes",
        phase="read-complete",
        method="read-fallback",
        elapsed=round(time.monotonic() - started, 3),
    )
    return done


def should_attempt_hydration(attrs: int, state: str) -> bool:
    if int(attrs or 0) & CLOUD_RECALL_MASK:
        return True
    return normalize_text(state) in ("", "cloud", "unknown")


def hydrate_file(job: HydrationJob, token: CancellationToken, progress: Callable[..., None]) -> Dict[str, Any]:
    token.throw_if_cancelled()
    metadata = stat_file_metadata(job.path, provider=job.provider)
    if metadata is None:
        raise FileNotFoundError("arquivo não encontrado ou não é regular: " + job.path)

    total = int(metadata.get("size", job.size) or 0)
    attrs = int(metadata.get("attrs") or 0)
    state = str(metadata.get("state") or job.state or "")
    if not should_attempt_hydration(attrs, state):
        progress(total, total, basis="bytes", phase="already-local", method="already-local")
        return {"method": "already-local", "bytes": total, "size": total, "state": state}

    # A leitura controlada vem primeiro: ela emite progresso real em bytes,
    # coisa que CfHydratePlaceholder (sincrona) nao consegue informar.
    # Se a leitura falhar por causa do provedor, CfAPI ainda e tentada.
    read_error: Optional[BaseException] = None
    try:
        done = controlled_read_hydrate(job.path, total, token, progress)
        return {
            "method": "read-fallback",
            "bytes": done,
            "size": total,
            "state": "hydrated",
            "cancelledAfterCompletion": bool(token.cancelled),
        }
    except HydrationCancelled:
        raise
    except Exception as exc:
        read_error = exc
        progress(
            0,
            total,
            basis="event",
            phase="read-failed-trying-cfapi",
            method="cfapi",
            readError=str(exc),
        )

    if attrs & CLOUD_RECALL_MASK:
        try:
            hydrate_with_cfapi_observed(job.path, total, token, progress)
            return {
                "method": "cfapi",
                "bytes": total,
                "size": total,
                "state": "hydrated",
                "cancelledAfterCompletion": bool(token.cancelled),
                "readError": str(read_error),
            }
        except HydrationCancelled:
            raise
        except Exception:
            pass
    if read_error is not None:
        raise read_error
    raise OSError("hidratação não pôde ser executada")


class HydrationManager:
    """Fila de hidratação com pelo menos dois trabalhadores concorrentes."""

    def __init__(self, emit: EventEmitter, max_workers: int = 3) -> None:
        self.emit = emit
        self.max_workers = max(2, int(max_workers or 2))
        self.pending: Deque[HydrationJob] = deque()
        self.active: Dict[str, Dict[str, Any]] = {}
        self.batches: Dict[str, Dict[str, int]] = {}
        self.lock = threading.RLock()
        self._shutdown = False

    @staticmethod
    def _job_matches(job: HydrationJob, job_id: Optional[str], batch_id: Optional[str]) -> bool:
        if job_id is not None and job.id != str(job_id):
            return False
        if batch_id is not None and job.batch_id != str(batch_id):
            return False
        return True

    @staticmethod
    def _validate_jobs(raw_jobs: Iterable[Dict[str, Any]], batch_id: str) -> Tuple[List[HydrationJob], List[Dict[str, Any]]]:
        valid: List[HydrationJob] = []
        rejected: List[Dict[str, Any]] = []
        seen = set()
        for raw in raw_jobs or []:
            try:
                job_id = str(raw.get("id") or "")
                path = str(raw.get("path") or "")
                if not job_id or not path:
                    raise ValueError("job precisa de id e path")
                if job_id in seen:
                    raise ValueError("id duplicado na mesma fila")
                try:
                    size = max(0, int(raw.get("size") or 0))
                except (TypeError, ValueError):
                    size = 0
                job = HydrationJob(
                    id=job_id,
                    path=canonical_display_path(path),
                    size=size,
                    provider=str(raw.get("provider") or ""),
                    batch_id=batch_id,
                    state=str(raw.get("state") or ""),
                )
                seen.add(job_id)
                valid.append(job)
            except (AttributeError, TypeError, ValueError) as exc:
                rejected.append({"job": raw if isinstance(raw, dict) else {}, "error": str(exc)})
        return valid, rejected

    def enqueue(self, raw_jobs: Iterable[Dict[str, Any]], batch_id: Optional[str] = None) -> Dict[str, int]:
        batch = str(batch_id or uuid.uuid4())
        valid, rejected = self._validate_jobs(raw_jobs, batch)
        with self.lock:
            if self._shutdown:
                for job in valid:
                    rejected.append({"job": {"id": job.id, "path": job.path}, "error": "worker encerrando"})
                valid = []
            if batch in self.batches and valid:
                for job in valid:
                    rejected.append({"job": {"id": job.id, "path": job.path}, "error": "batchId já está em uso"})
                valid = []
            known_ids = set(self.active) | {job.id for job in self.pending}
            still_valid: List[HydrationJob] = []
            for job in valid:
                if job.id in known_ids:
                    rejected.append({"job": {"id": job.id, "path": job.path}, "error": "id já está na fila ou ativo"})
                else:
                    still_valid.append(job)
                    known_ids.add(job.id)
            valid = still_valid

        for rejection in rejected:
            job_info = rejection.get("job") or {}
            self.emit(
                "download-failed",
                id=job_info.get("id"),
                batchId=batch,
                path=job_info.get("path"),
                error=rejection.get("error"),
                code="invalid-job",
                done=0,
                total=0,
            )

        if not valid:
            self.emit("hydrate-rejected", batchId=batch, reason="nenhum job válido", rejected=len(rejected))
            return {"accepted": 0, "rejected": len(rejected)}

        total_bytes = sum(job.size for job in valid)
        self.emit(
            "hydrate-accepted",
            batchId=batch,
            totalJobs=len(valid),
            totalBytes=total_bytes,
            concurrency=self.max_workers,
        )
        for job in valid:
            self.emit(
                "download-queued",
                id=job.id,
                batchId=batch,
                path=job.path,
                total=job.size,
                provider=job.provider,
                state=job.state,
            )

        with self.lock:
            self.batches[batch] = {"total": len(valid), "finished": 0, "complete": 0, "failed": 0, "cancelled": 0}
            self.pending.extend(valid)
            self._pump_locked()
        return {"accepted": len(valid), "rejected": len(rejected)}

    def _pump_locked(self) -> None:
        while not self._shutdown and self.pending and len(self.active) < self.max_workers:
            job = self.pending.popleft()
            token = CancellationToken()
            worker = threading.Thread(
                target=self._run_job,
                args=(job, token),
                name="relinker-hydrate-" + job.id[:24],
                daemon=True,
            )
            self.active[job.id] = {"job": job, "token": token, "thread": worker}
            worker.start()

    def _run_job(self, job: HydrationJob, token: CancellationToken) -> None:
        started = time.monotonic()
        total = job.size
        self.emit(
            "download-started",
            id=job.id,
            batchId=job.batch_id,
            path=job.path,
            total=total,
            provider=job.provider,
            state=job.state,
        )

        def progress(done: int, progress_total: int, **extra: Any) -> None:
            payload = {
                "id": job.id,
                "batchId": job.batch_id,
                "path": job.path,
                "done": int(done or 0),
                "total": int(progress_total or 0),
                "provider": job.provider,
            }
            if progress_total:
                payload["percent"] = round(min(999.0, (float(done) * 100.0) / float(progress_total)), 2)
            payload.update(extra)
            self.emit("download-progress", **payload)

        outcome = "failed"
        try:
            result = hydrate_file(job, token, progress)
            elapsed = round(time.monotonic() - started, 3)
            if token.cancelled:
                outcome = "cancelled"
                bytes_done = int(result.get("bytes") or 0)
                self.emit(
                    "download-cancelled",
                    id=job.id,
                    batchId=job.batch_id,
                    path=job.path,
                    reason="cancel-requested-after-hydration-complete" if result.get("cancelledAfterCompletion") else "cancelled",
                    done=bytes_done,
                    total=int(result.get("size") or total),
                    method=result.get("method"),
                    hydratedBeforeCancel=bool(result.get("cancelledAfterCompletion")),
                    elapsed=elapsed,
                )
            else:
                outcome = "complete"
                self.emit(
                    "download-complete",
                    id=job.id,
                    batchId=job.batch_id,
                    path=job.path,
                    done=int(result.get("bytes") or 0),
                    total=int(result.get("size") or total),
                    method=result.get("method"),
                    elapsed=elapsed,
                    cfapiError=result.get("cfapiError"),
                )
        except HydrationCancelled as exc:
            outcome = "cancelled"
            self.emit(
                "download-cancelled",
                id=job.id,
                batchId=job.batch_id,
                path=job.path,
                reason=str(exc),
                done=0,
                total=total,
                elapsed=round(time.monotonic() - started, 3),
            )
        except Exception as exc:
            outcome = "failed"
            self.emit(
                "download-failed",
                id=job.id,
                batchId=job.batch_id,
                path=job.path,
                error=str(exc),
                errorType=exc.__class__.__name__,
                done=0,
                total=total,
                elapsed=round(time.monotonic() - started, 3),
            )
        finally:
            self._finish_active_job(job, outcome)

    def _record_terminal_locked(self, job: HydrationJob, outcome: str) -> Optional[Dict[str, int]]:
        batch = self.batches.get(job.batch_id)
        if batch is None:
            return None
        batch["finished"] += 1
        if outcome in ("complete", "failed", "cancelled"):
            batch[outcome] += 1
        if batch["finished"] >= batch["total"]:
            summary = dict(batch)
            del self.batches[job.batch_id]
            return summary
        return None

    def _finish_active_job(self, job: HydrationJob, outcome: str) -> None:
        with self.lock:
            self.active.pop(job.id, None)
            summary = self._record_terminal_locked(job, outcome)
        if summary is not None:
            self.emit(
                "hydrate-complete",
                batchId=job.batch_id,
                total=summary["total"],
                completed=summary["complete"],
                failed=summary["failed"],
                cancelled=summary["cancelled"],
            )
        with self.lock:
            self._pump_locked()

    def cancel(
        self,
        job_id: Optional[str] = None,
        batch_id: Optional[str] = None,
        include_active: bool = True,
        reason: str = "cancelled-by-user",
    ) -> Dict[str, int]:
        """Remove jobs pendentes e pede cancelamento dos ativos.

        CfHydratePlaceholder é síncrono e não tem aborto seguro; nesse caso o
        evento ``download-cancel-requested`` é honesto e o resultado final sai
        como ``download-cancelled`` quando a API retorna.
        """
        removed: List[HydrationJob] = []
        active_entries: List[Dict[str, Any]] = []
        with self.lock:
            kept: Deque[HydrationJob] = deque()
            for job in self.pending:
                if self._job_matches(job, job_id, batch_id):
                    removed.append(job)
                else:
                    kept.append(job)
            self.pending = kept
            if include_active:
                for entry in self.active.values():
                    job = entry["job"]
                    if self._job_matches(job, job_id, batch_id):
                        entry["token"].cancel()
                        active_entries.append(entry)

        for job in removed:
            self.emit(
                "download-cancelled",
                id=job.id,
                batchId=job.batch_id,
                path=job.path,
                reason=reason,
                status="removed-from-queue",
                done=0,
                total=job.size,
            )
            with self.lock:
                summary = self._record_terminal_locked(job, "cancelled")
            if summary is not None:
                self.emit(
                    "hydrate-complete",
                    batchId=job.batch_id,
                    total=summary["total"],
                    completed=summary["complete"],
                    failed=summary["failed"],
                    cancelled=summary["cancelled"],
                )

        for entry in active_entries:
            job = entry["job"]
            self.emit(
                "download-cancel-requested",
                id=job.id,
                batchId=job.batch_id,
                path=job.path,
                reason=reason,
            )
        return {"queuedCancelled": len(removed), "activeCancelRequested": len(active_entries)}

    def shutdown(self) -> None:
        with self.lock:
            self._shutdown = True
        self.cancel(include_active=True, reason="worker-shutdown")


# ------------------------------ Núcleo JSONL ---------------------------------


class RelinkerCore:
    def __init__(self, stream: Any = None) -> None:
        self.protocol = JsonLineProtocol(stream)
        self.emit = self.protocol.emit
        self.hydration = HydrationManager(self.emit, max_workers=3)
        self.scan_lock = threading.RLock()
        self.scan_thread: Optional[threading.Thread] = None
        self.scan_token: Optional[CancellationToken] = None
        self.scan_id: Optional[str] = None
        self.shutdown_requested = False

    def handle_line(self, line: str) -> None:
        if not line or not line.strip():
            return
        try:
            command = json.loads(line)
        except json.JSONDecodeError as exc:
            self.emit("error", code="bad-json", error=str(exc), fatal=False)
            return
        if not isinstance(command, dict):
            self.emit("error", code="bad-command", error="comando deve ser um objeto JSON", fatal=False)
            return

        name = normalize_text(command.get("cmd") or command.get("command") or "")
        try:
            if name == "ping":
                self.emit("pong", protocolVersion=PROTOCOL_VERSION, coreVersion=CORE_VERSION)
            elif name == "capabilities":
                self.emit(
                    "capabilities",
                    protocolVersion=PROTOCOL_VERSION,
                    coreVersion=CORE_VERSION,
                    commands=[
                        "ping",
                        "roots",
                        "scanmatch",
                        "hydrate",
                        "cancel",
                        "cancel-scan",
                        "cancel-hydrate",
                        "cancel-queue",
                        "shutdown",
                    ],
                    hydrationConcurrency=self.hydration.max_workers,
                    metadataOnlyScan=True,
                    shellUsed=False,
                )
            elif name == "roots":
                roots = detect_cloud_roots()
                self.emit("roots", roots=roots, count=len(roots))
            elif name == "scanmatch":
                self._start_scanmatch(command)
            elif name == "hydrate":
                batch_id = str(command.get("batchId") or command.get("batch_id") or uuid.uuid4())
                result = self.hydration.enqueue(command.get("jobs") or [], batch_id=batch_id)
                self.emit("hydrate-enqueued", batchId=batch_id, **result)
            elif name in ("cancel-hydrate", "cancel-queue"):
                self._cancel_hydration(command)
            elif name == "cancel-scan":
                self._cancel_scan(command.get("scanId") or command.get("scan_id"))
            elif name == "cancel":
                target = normalize_text(command.get("target") or command.get("what") or "hydrate")
                if target in ("scan", "scanmatch"):
                    self._cancel_scan(command.get("scanId") or command.get("scan_id"))
                elif target in ("hydrate", "hydration", "download", "downloads", "queue"):
                    self._cancel_hydration(command)
                elif target == "all":
                    self._cancel_scan(command.get("scanId") or command.get("scan_id"), quiet_missing=True)
                    self._cancel_hydration(command)
                else:
                    self.emit("error", code="bad-cancel-target", error="target deve ser scan, hydrate ou all", fatal=False)
            elif name in ("shutdown", "stop", "exit", "quit"):
                self.shutdown()
            else:
                self.emit("error", code="unknown-command", error="comando desconhecido: " + (name or "<vazio>"), fatal=False)
        except Exception as exc:
            self.emit("error", code="command-failed", command=name, error=str(exc), errorType=exc.__class__.__name__, fatal=False)

    def _start_scanmatch(self, command: Dict[str, Any]) -> None:
        items = command.get("items")
        if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
            self.emit("error", code="bad-items", error="scanmatch precisa de items como lista de objetos", fatal=False)
            return
        scan_id = str(command.get("scanId") or command.get("scan_id") or command.get("jobId") or uuid.uuid4())
        roots_input = command.get("roots") if "roots" in command else detect_cloud_roots()
        roots = normalize_root_specs(roots_input or [])

        with self.scan_lock:
            if self.scan_thread is not None and self.scan_thread.is_alive():
                self.emit("error", code="scan-busy", scanId=scan_id, activeScanId=self.scan_id, error="já existe uma varredura ativa", fatal=False)
                return
            token = CancellationToken()
            thread = threading.Thread(
                target=self._run_scanmatch,
                args=(scan_id, [dict(item) for item in items if isinstance(item, dict)], roots, token),
                name="relinker-scanmatch",
                daemon=True,
            )
            self.scan_thread = thread
            self.scan_token = token
            self.scan_id = scan_id
        self.emit("scan-accepted", scanId=scan_id, items=len(items), roots=len(roots))
        thread.start()

    def _run_scanmatch(self, scan_id: str, items: List[Dict[str, Any]], roots: List[Dict[str, Any]], token: CancellationToken) -> None:
        def scan_emit(event_type: str, **payload: Any) -> None:
            self.emit(event_type, scanId=scan_id, **payload)

        try:
            scan_emit("scan-started", roots=len(roots), items=len(items), metadataOnly=True)
            unresolved_items, original_records = precheck_original_paths(items, cancel_token=token, emit=scan_emit, roots=roots)
            if token.cancelled:
                scan_emit("scan-cancelled", phase="precheck", processed=len(original_records) + len(unresolved_items), total=len(items))
                return
            needed = NeededMatcher(unresolved_items)
            if unresolved_items:
                index, stats = scan_roots(roots, needed, emit=scan_emit, cancel_token=token)
            else:
                index = ScanIndex()
                stats = {"files": 0, "dirs": 0, "bytes": 0, "errors": 0, "indexed": 0}
                scan_emit("scan-skipped", reason="todos-os-originais-existem" if items else "sem-itens", metadataOnly=True)
            for record in original_records:
                index.add(record)
            if token.cancelled:
                scan_emit("scan-cancelled", phase="scan", files=stats.get("files", 0), dirs=stats.get("dirs", 0))
                return
            scan_emit(
                "scan-complete",
                files=stats["files"],
                dirs=stats["dirs"],
                bytes=stats["bytes"],
                indexed=stats["indexed"],
                errors=stats["errors"],
                originalsPrechecked=len(original_records),
                itemsNeedingCloudScan=len(unresolved_items),
                metadataOnly=True,
            )
            scan_emit("match-started", total=len(items))
            results: List[Dict[str, Any]] = []
            for position, item in enumerate(items, 1):
                if token.cancelled:
                    scan_emit("scan-cancelled", phase="match", processed=position - 1, total=len(items))
                    return
                result = match_one_item(item, index, stat_original=True)
                results.append(result)
                if result.get("match") == "missing":
                    scan_emit("match-missing", id=item.get("id"), name=item.get("name"), path=item.get("path"))
                else:
                    event_name = "match-found" if result.get("confidence") == "high" else "match-ambiguous"
                    scan_emit(
                        event_name,
                        id=item.get("id"),
                        name=item.get("name"),
                        target=result.get("target"),
                        score=result.get("score"),
                        margin=result.get("margin"),
                        confidence=result.get("confidence"),
                        matchKind=result.get("matchKind"),
                        candidates=result.get("candidates"),
                    )
                if position % 10 == 0 or position == len(items):
                    scan_emit("match-progress", done=position, total=len(items))
            scan_emit("match-complete", items=results, counts=match_counts(results))
        except Exception as exc:
            scan_emit("error", code="scanmatch-failed", error=str(exc), errorType=exc.__class__.__name__, fatal=False)
        finally:
            with self.scan_lock:
                if self.scan_thread is threading.current_thread():
                    self.scan_thread = None
                    self.scan_token = None
                    self.scan_id = None

    def _cancel_scan(self, scan_id: Optional[Any], quiet_missing: bool = False) -> None:
        wanted = str(scan_id) if scan_id else None
        with self.scan_lock:
            token = self.scan_token
            active_id = self.scan_id
        if token is not None and (wanted is None or wanted == active_id):
            token.cancel()
            self.emit("scan-cancel-requested", scanId=active_id)
        elif not quiet_missing:
            self.emit("error", code="no-active-scan", scanId=wanted, error="não há varredura ativa para cancelar", fatal=False)

    def _cancel_hydration(self, command: Dict[str, Any]) -> None:
        job_id = command.get("id") or command.get("jobId") or command.get("job_id")
        batch_id = command.get("batchId") or command.get("batch_id")
        include_active = not bool(command.get("pendingOnly") or command.get("queueOnly"))
        result = self.hydration.cancel(
            job_id=str(job_id) if job_id is not None else None,
            batch_id=str(batch_id) if batch_id is not None else None,
            include_active=include_active,
        )
        self.emit("hydrate-cancel-complete", jobId=job_id, batchId=batch_id, includeActive=include_active, **result)

    def shutdown(self) -> None:
        if not self.shutdown_requested:
            self.shutdown_requested = True
            self.emit("shutdown-requested")
        with self.scan_lock:
            if self.scan_token is not None:
                self.scan_token.cancel()
        self.hydration.shutdown()


def main() -> int:
    # stdout/stdin em UTF-8: caminhos com acentos nao podem depender da
    # codepage do Windows (cp1252). errors=replace evita que um surrogate
    # inválido raro em nome de arquivo derrube o worker inteiro.
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", newline="\n")
    except Exception:
        pass
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    core = RelinkerCore()
    core.emit("ready", protocolVersion=PROTOCOL_VERSION, coreVersion=CORE_VERSION, metadataOnlyScan=True, shellUsed=False)
    try:
        for line in sys.stdin:
            core.handle_line(line)
            if core.shutdown_requested:
                break
    except KeyboardInterrupt:
        pass
    finally:
        core.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
