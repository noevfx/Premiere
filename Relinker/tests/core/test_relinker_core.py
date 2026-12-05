"""Testes unitários das partes puras do relinker_core.

Nenhum teste abre Dropbox/nuvem, baixa mídia ou depende de arquivos reais.
"""
from __future__ import annotations

import importlib.util
import io
import json
import sys
import threading
import time
import unicodedata
import unittest
from pathlib import Path

CORE_PATH = Path(__file__).resolve().parents[2] / "extension" / "core" / "relinker_core.py"
SPEC = importlib.util.spec_from_file_location("relinker_core_under_test", str(CORE_PATH))
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("não foi possível carregar relinker_core.py")
rc = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = rc
SPEC.loader.exec_module(rc)


def record(path, size=1000, attrs=0, provider="teste", mtime=100.0):
    return {
        "path": path,
        "name": rc.basename_windows(path),
        "size": size,
        "mtime": mtime,
        "attrs": attrs,
        "state": rc.cloud_state(attrs, provider),
        "provider": provider,
        "root": "D:\\cloud",
        "kind": "cloud-files",
    }


def index_with(*records):
    index = rc.ScanIndex()
    for item in records:
        assert index.add(item)
    return index


def item_for(path, item_id="item-1", **extra):
    data = {"id": item_id, "name": rc.basename_windows(path), "path": path}
    data.update(extra)
    return data


class NormalizationTests(unittest.TestCase):
    def test_normalize_text_nfc_and_casefold(self):
        nfc = "Ação ÉÉ.PNG"
        decomposed = unicodedata.normalize("NFD", nfc)
        self.assertEqual(rc.normalize_text(nfc), rc.normalize_text(decomposed.lower()))
        self.assertEqual(rc.normalize_text(nfc), "ação éé.png")

    def test_path_key_ignores_case_separators_and_unicode_form(self):
        a = r"D:\Mídia\Projeto\CLAPE.MOV"
        b = "D:/" + unicodedata.normalize("NFD", "Mídia") + "/projeto/clape.mov"
        self.assertEqual(rc.normalize_path_key(a), rc.normalize_path_key(b))

    def test_extended_path_roundtrip_drive(self):
        original = r"D:\Mídia\arquivo.mov"
        extended = rc.to_extended_path(original)
        self.assertTrue(extended.startswith("\\\\?\\"))
        self.assertEqual(rc.strip_extended_prefix(extended), original)

    def test_extended_path_roundtrip_unc(self):
        original = r"\\servidor\share\pasta\arquivo.mov"
        extended = rc.to_extended_path(original)
        self.assertTrue(extended.startswith("\\\\?\\UNC\\"))
        self.assertEqual(rc.strip_extended_prefix(extended), original)

    def test_root_context_uses_longest_matching_root_with_boundary(self):
        roots = [
            {"path": "G:\\", "provider": "Google Drive", "kind": "google-drive-volume"},
            {"path": r"E:\Dropbox\Projeto", "provider": "Dropbox", "kind": "cloud-files"},
        ]
        self.assertTrue(rc.path_within_root(r"G:\pasta\arquivo.mov", "G:\\"))
        self.assertFalse(rc.path_within_root(r"E:\Dropbox\Projeto2\a.mov", r"E:\Dropbox\Projeto"))
        provider, kind, root = rc.root_context_for_path(r"E:\Dropbox\Projeto\midia\a.mov", roots)
        self.assertEqual((provider, kind, root), ("Dropbox", "cloud-files", r"E:\Dropbox\Projeto"))

    def test_cloud_state_is_honest_for_google_drive(self):
        self.assertEqual(rc.cloud_state(rc.FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS, "Dropbox"), "cloud")
        self.assertEqual(rc.cloud_state(0, "Google Drive"), "unknown")
        self.assertEqual(rc.cloud_state(0, "OneDrive"), "local")


class SequenceTests(unittest.TestCase):
    def test_parse_sequence_pattern(self):
        pattern = rc.parse_sequence_pattern(r"D:\shots\shot_A_0001.exr")
        self.assertIsNotNone(pattern)
        self.assertEqual(pattern.prefix, "shot_A_")
        self.assertEqual(pattern.number, 1)
        self.assertEqual(pattern.padding, 4)
        self.assertEqual(pattern.ext, ".exr")

    def test_parse_sequence_rejects_video_and_plain_name(self):
        self.assertIsNone(rc.parse_sequence_pattern(r"D:\mídia\shot_0001.mov"))
        self.assertIsNone(rc.parse_sequence_pattern(r"D:\mídia\placa.png"))

    def test_sequence_groups_and_representative(self):
        records = [
            record(r"E:\cloud\shots\shot_0001.exr"),
            record(r"E:\cloud\shots\shot_0002.exr"),
            record(r"E:\cloud\shots\shot_0003.exr"),
            record(r"E:\cloud\outra\shot_0001.exr"),
        ]
        groups = rc.sequence_groups(records)
        self.assertEqual(len(groups), 2)
        principal = groups[0]
        self.assertEqual(principal["count"], 3)
        self.assertEqual(principal["firstFrame"], 1)
        self.assertEqual(principal["lastFrame"], 3)

        index = index_with(*records)
        pattern = rc.parse_sequence_pattern("shot_0002.exr")
        reps = rc.sequence_match_candidates(index, pattern)
        rep_principal = next(rep for rep in reps if int(rep.get("sequenceCount")) == 3)
        self.assertTrue(rep_principal["sequenceExactFrame"])
        self.assertEqual(rep_principal["name"], "shot_0002.exr")

    def test_sequence_representative_falls_back_to_first_frame(self):
        records = [
            record(r"E:\cloud\shots\shot_0001.exr"),
            record(r"E:\cloud\shots\shot_0002.exr"),
            record(r"E:\cloud\shots\shot_0003.exr"),
        ]
        index = index_with(*records)
        pattern = rc.parse_sequence_pattern("shot_0009.exr")
        reps = rc.sequence_match_candidates(index, pattern)
        self.assertEqual(len(reps), 1)
        self.assertEqual(reps[0]["name"], "shot_0001.exr")
        self.assertFalse(reps[0]["sequenceExactFrame"])


class ScoreTests(unittest.TestCase):
    def test_folder_context_prefers_same_parent(self):
        original = r"D:\projeto\footage\clip.mov"
        same_parent = r"D:\projeto\footage\clip.mov"
        partial = r"D:\backup\projeto\footage\clip.mov"
        unrelated = r"D:\downloads\x\clip.mov"
        self.assertGreater(rc.folder_context_score(original, same_parent), rc.folder_context_score(original, partial))
        self.assertGreater(rc.folder_context_score(original, partial), rc.folder_context_score(original, unrelated))

    def test_folder_context_is_case_and_unicode_insensitive(self):
        original = r"D:\Projeto\Mídia\clip.mov"
        candidate = "D:\\projeto\\" + unicodedata.normalize("NFD", "Mídia") + "\\clip.mov"
        self.assertEqual(rc.folder_context_score(original, candidate), 100)

    def test_size_bonus_is_small_and_optional(self):
        item = item_for(r"D:\p\clip.mov", size=1000)
        candidate = record(r"D:\p\clip.mov", size=1000)
        exact = rc.score_candidate(item["path"], candidate, "exact-name", item)
        candidate["size"] = 2000
        different = rc.score_candidate(item["path"], candidate, "exact-name", item)
        self.assertEqual(exact["sizeScore"], 12.0)
        self.assertEqual(different["sizeScore"], 0.0)


class MatchingTests(unittest.TestCase):
    def test_exact_name_unique_match(self):
        index = index_with(record(r"E:\cloud\media\clip.mov", attrs=rc.FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS))
        item = item_for(r"D:\old\media\clip.mov")
        result = rc.match_one_item(item, index, stat_original=False)
        self.assertEqual(result["match"], "found")
        self.assertEqual(result["confidence"], "high")
        self.assertEqual(result["target"], r"E:\cloud\media\clip.mov")
        self.assertIn("exact-name", result["matchKinds"])
        self.assertTrue(result["hydrationRecommended"])

    def test_equal_candidates_are_ambiguous(self):
        index = index_with(
            record(r"E:\cloud\a\clip.mov"),
            record(r"E:\cloud\b\clip.mov"),
        )
        result = rc.match_one_item(item_for(r"D:\old\x\clip.mov"), index, stat_original=False)
        self.assertEqual(result["confidence"], "ambiguous")
        self.assertEqual(result["margin"], 0.0)
        self.assertEqual(len(result["candidates"]), 2)
        self.assertFalse(result["hydrationRecommended"])

    def test_folder_context_disambiguates_exact_names(self):
        good = record(r"E:\cloud\footage\shots\clip.mov")
        bad = record(r"E:\cloud\other\clip.mov")
        index = index_with(good, bad)
        result = rc.match_one_item(item_for(r"D:\proj\footage\shots\clip.mov"), index, stat_original=False)
        self.assertEqual(result["target"], good["path"])
        self.assertEqual(result["confidence"], "high")
        self.assertGreaterEqual(result["margin"], rc.HIGH_CONFIDENCE_MARGIN)

    def test_original_path_wins_over_other_candidates(self):
        original = record(r"D:\old\media\clip.mov", provider="local")
        elsewhere = record(r"E:\cloud\media\clip.mov")
        index = index_with(original, elsewhere)
        result = rc.match_one_item(item_for(original["path"]), index, stat_original=False)
        self.assertEqual(result["target"], original["path"])
        self.assertEqual(result["matchKind"], "original-path")
        self.assertEqual(result["confidence"], "high")

    def test_alternate_extension_same_media_category(self):
        candidate = record(r"E:\cloud\footage\voice.mp3")
        index = index_with(candidate)
        result = rc.match_one_item(item_for(r"D:\proj\footage\voice.wav"), index, stat_original=False)
        self.assertEqual(result["match"], "found")
        self.assertEqual(result["target"], candidate["path"])
        self.assertEqual(result["matchKind"], "alternate-extension")
        self.assertEqual(result["confidence"], "manual")

    def test_alternate_extension_rejects_other_media_category(self):
        index = index_with(record(r"E:\cloud\footage\voice.mp4"))
        result = rc.match_one_item(item_for(r"D:\proj\footage\voice.wav"), index, stat_original=False)
        self.assertEqual(result["match"], "missing")

    def test_weak_alternate_extension_is_not_high_confidence(self):
        index = index_with(record(r"E:\random\unrelated\clip.mp4"))
        result = rc.match_one_item(item_for(r"D:\project\footage\clip.mov"), index, stat_original=False)
        self.assertEqual(result["match"], "found")
        self.assertEqual(result["confidence"], "ambiguous")
        self.assertLess(result["score"], rc.MIN_USEFUL_SCORE)

    def test_image_sequence_match(self):
        frames = [
            record(r"E:\cloud\shots\shot_0001.exr"),
            record(r"E:\cloud\shots\shot_0002.exr"),
            record(r"E:\cloud\shots\shot_0003.exr"),
        ]
        index = index_with(*frames)
        result = rc.match_one_item(item_for(r"D:\proj\shots\shot_0001.exr"), index, stat_original=False)
        self.assertEqual(result["match"], "found")
        self.assertEqual(result["target"], frames[0]["path"])
        self.assertEqual(result["matchKind"], "image-sequence")
        self.assertEqual(result["sequenceCount"], 3)
        self.assertTrue(result["sequenceExactFrame"])

    def test_image_sequence_alternate_extension_requires_manual_choice(self):
        frames = [
            record(r"E:\cloud\shots\shot_0001.png"),
            record(r"E:\cloud\shots\shot_0002.png"),
            record(r"E:\cloud\shots\shot_0003.png"),
        ]
        index = index_with(*frames)
        result = rc.match_one_item(item_for(r"D:\proj\shots\shot_0001.exr"), index, stat_original=False)
        self.assertEqual(result["match"], "found")
        self.assertEqual(result["matchKind"], "image-sequence")
        self.assertEqual(result["target"], frames[0]["path"])
        self.assertIn("alternate-extension", result["matchKinds"])
        self.assertEqual(result["confidence"], "manual")

    def test_candidates_are_paths_and_details_are_json_safe(self):
        index = index_with(record(r"E:\cloud\a\clip.mov"), record(r"E:\cloud\b\clip.mov"))
        result = rc.match_one_item(item_for(r"D:\old\x\clip.mov"), index, stat_original=False)
        self.assertTrue(all(isinstance(path, str) for path in result["candidates"]))
        json.dumps(result["candidateDetails"], ensure_ascii=False)


class IndexAndNeededTests(unittest.TestCase):
    def test_index_deduplicates_normalized_paths(self):
        index = rc.ScanIndex()
        first = record(r"D:\Cloud\Mídia\clip.mov")
        second = record("d:/cloud/" + unicodedata.normalize("NFD", "mídia") + "/CLIP.MOV")
        self.assertTrue(index.add(first))
        self.assertFalse(index.add(second))
        self.assertEqual(len(index), 1)

    def test_needed_matcher_covers_exact_stem_and_sequence(self):
        matcher = rc.NeededMatcher([item_for(r"D:\old\shot_0001.exr"), item_for(r"D:\old\voice.wav")])
        self.assertTrue(matcher.matches(record(r"E:\any\shot_0007.exr")))
        self.assertTrue(matcher.matches(record(r"E:\any\shot_0007.png")), "sequência com extensão alternativa também entra no índice")
        self.assertTrue(matcher.matches(record(r"E:\any\voice.mp3")))
        self.assertFalse(matcher.matches(record(r"E:\any\other.mp3")))

    def test_original_precheck_is_metadata_only_and_infers_provider(self):
        calls = []
        original_stat = rc.stat_file_metadata

        def fake_stat(path, provider="", root="", kind=""):
            calls.append((path, provider, root, kind))
            if "existe" not in path:
                return None
            return record(path, provider=provider)

        rc.stat_file_metadata = fake_stat
        try:
            roots = [{"path": "G:\\", "provider": "Google Drive", "kind": "google-drive-volume"}]
            missing, found = rc.precheck_original_paths(
                [item_for("G:\\nuvem\\existe.mov"), item_for("G:\\nuvem\\falta.mov")],
                roots=roots,
            )
        finally:
            rc.stat_file_metadata = original_stat
        self.assertEqual(len(missing), 1)
        self.assertEqual(len(found), 1)
        self.assertEqual(calls[0][1], "Google Drive")
        self.assertEqual(calls[0][2], "G:\\")

    def test_protocol_emit_writes_one_json_line(self):
        stream = io.StringIO()
        protocol = rc.JsonLineProtocol(stream)
        protocol.emit("teste", texto="ação", numero=3)
        output = stream.getvalue()
        self.assertEqual(len(output.splitlines()), 1)
        payload = json.loads(output)
        self.assertEqual(payload["type"], "teste")
        self.assertEqual(payload["texto"], "ação")


class HydrationManagerTests(unittest.TestCase):
    def test_two_concurrent_workers_and_queue_cancellation_without_downloads(self):
        """Usa hydrate_file falso em memória: valida fila/cancelamento sem mídia."""
        stream = io.StringIO()
        protocol = rc.JsonLineProtocol(stream)
        manager = rc.HydrationManager(protocol.emit, max_workers=2)
        release = threading.Event()
        started = []
        lock = threading.Lock()
        active = 0
        max_active = 0

        def fake_hydrate(job, token, progress):
            nonlocal active, max_active
            with lock:
                started.append(job.id)
                active += 1
                max_active = max(max_active, active)
            try:
                while not release.wait(0.005):
                    if token.cancelled:
                        raise rc.HydrationCancelled("cancelado no teste")
                token.throw_if_cancelled()
                return {"method": "fake", "bytes": job.size, "size": job.size}
            finally:
                with lock:
                    active -= 1

        original_hydrate = rc.hydrate_file
        rc.hydrate_file = fake_hydrate
        try:
            jobs = [
                {"id": "j1", "path": "D:\\nao-existe\\1.mov", "size": 1},
                {"id": "j2", "path": "D:\\nao-existe\\2.mov", "size": 1},
                {"id": "j3", "path": "D:\\nao-existe\\3.mov", "size": 1},
                {"id": "j4", "path": "D:\\nao-existe\\4.mov", "size": 1},
            ]
            accepted = manager.enqueue(jobs, batch_id="lote-teste")
            self.assertEqual(accepted["accepted"], 4)

            deadline = time.time() + 2.0
            while len(started) < 2 and time.time() < deadline:
                time.sleep(0.005)
            self.assertEqual(len(started), 2, "dois jobs devem estar ativos ao mesmo tempo")
            self.assertEqual(max_active, 2)

            cancel_result = manager.cancel(batch_id="lote-teste", include_active=True)
            self.assertEqual(cancel_result["queuedCancelled"], 2)
            self.assertEqual(cancel_result["activeCancelRequested"], 2)
            release.set()

            deadline = time.time() + 2.0
            while time.time() < deadline:
                lines = [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]
                if any(line.get("type") == "hydrate-complete" and line.get("batchId") == "lote-teste" for line in lines):
                    break
                time.sleep(0.01)
            lines = [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]
            complete = next((line for line in lines if line.get("type") == "hydrate-complete"), None)
            self.assertIsNotNone(complete, "lote deveria terminar com hydrate-complete: %r" % lines)
            self.assertEqual(complete["cancelled"], 4)
            self.assertEqual(sum(1 for line in lines if line.get("type") == "download-cancelled"), 4)
        finally:
            release.set()
            manager.shutdown()
            rc.hydrate_file = original_hydrate

    def test_jsonl_cancel_hydrate_command_reaches_queue(self):
        stream = io.StringIO()
        core = rc.RelinkerCore(stream)
        release = threading.Event()
        started = []
        lock = threading.Lock()

        def fake_hydrate(job, token, progress):
            with lock:
                started.append(job.id)
            while not release.wait(0.005):
                if token.cancelled:
                    raise rc.HydrationCancelled("cancelado no teste")
            token.throw_if_cancelled()
            return {"method": "fake", "bytes": job.size, "size": job.size}

        original_hydrate = rc.hydrate_file
        rc.hydrate_file = fake_hydrate
        try:
            jobs = [
                {"id": "a", "path": "D:\\nao-existe\\a.mov", "size": 1},
                {"id": "b", "path": "D:\\nao-existe\\b.mov", "size": 1},
                {"id": "c", "path": "D:\\nao-existe\\c.mov", "size": 1},
                {"id": "d", "path": "D:\\nao-existe\\d.mov", "size": 1},
            ]
            core.handle_line(json.dumps({"cmd": "hydrate", "batchId": "cancelamento", "jobs": jobs}))
            deadline = time.time() + 2.0
            while len(started) < 3 and time.time() < deadline:
                time.sleep(0.005)
            self.assertEqual(len(started), 3)
            core.handle_line(json.dumps({"cmd": "cancel-hydrate", "batchId": "cancelamento"}))
            release.set()

            deadline = time.time() + 2.0
            while time.time() < deadline:
                lines = [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]
                if any(line.get("type") == "hydrate-complete" for line in lines):
                    break
                time.sleep(0.01)
            lines = [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]
            self.assertTrue(any(line.get("type") == "hydrate-cancel-complete" for line in lines))
            self.assertTrue(any(line.get("type") == "download-cancel-requested" for line in lines))
            complete = next((line for line in lines if line.get("type") == "hydrate-complete"), None)
            self.assertIsNotNone(complete)
            self.assertEqual(complete["cancelled"], 4)
        finally:
            release.set()
            core.shutdown()
            rc.hydrate_file = original_hydrate

    def test_invalid_jobs_are_rejected_without_touching_filesystem(self):
        stream = io.StringIO()
        protocol = rc.JsonLineProtocol(stream)
        manager = rc.HydrationManager(protocol.emit, max_workers=2)
        result = manager.enqueue([{"id": "sem-caminho"}, {"path": "D:\\x.mov"}], batch_id="invalidos")
        self.assertEqual(result["accepted"], 0)
        self.assertEqual(result["rejected"], 2)
        lines = [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]
        self.assertTrue(any(line.get("type") == "hydrate-rejected" for line in lines))
        manager.shutdown()


if __name__ == "__main__":
    unittest.main()
