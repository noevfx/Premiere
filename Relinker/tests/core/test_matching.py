# Testes puros do motor de matching — sem filesystem de nuvem, sem downloads.
import sys, os, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', '..', 'extension', 'core'))
import relinker_core as rc

BS = chr(92)  # backslash sem depender de escape em arquivo gerado


def win(p):
    return p.replace('/', BS)


def entry(path, provider='Dropbox', kind='cloudfiles'):
    path = win(path)
    return rc.FileEntry(path, os.path.basename(path), 1000, 0, 0x80, provider, kind)


def build(paths):
    idx = rc.Index()
    for p in paths:
        idx.add(entry(p))
    return idx


class MatchingTest(unittest.TestCase):
    def test_exact_unique(self):
        idx = build(['E:/db/projetoA/cartao1/clipe_unico_xyz.mp4'])
        r = rc.match_item({'id': '1', 'name': 'clipe_unico_xyz', 'path': win('E:/old/clipe_unico_xyz.mp4'), 'canChange': True}, idx)
        self.assertEqual(r['match'], 'exact')
        self.assertEqual(r['confidence'], 'high')
        self.assertIn('projetoA', r['target'])

    def test_repeated_camera_names_context_wins(self):
        # C0001.MP4 existe em dois cartoes de projetos diferentes;
        # o contexto do caminho original deve desempatar com margem.
        idx = build([
            'E:/db/2024_ALAGOAS/Cartao_03/C0001.MP4',
            'E:/db/2022_OUTRO_CLIENTE/Cartao_03/C0001.MP4',
        ])
        r = rc.match_item({'id': '1', 'name': 'C0001', 'path': win('E:/db_old/2024_ALAGOAS/Cartao_03/C0001.MP4'), 'canChange': True}, idx)
        self.assertEqual(r['match'], 'exact')
        self.assertEqual(r['confidence'], 'high', 'contexto deveria desempatar com margem: %r' % r)
        self.assertIn('2024_ALAGOAS', r['target'])
        self.assertEqual(len(r['candidates']), 2)

    def test_repeated_names_no_context_is_ambiguous(self):
        idx = build([
            'E:/db/aaa/x/C0002.MP4',
            'E:/db/bbb/y/C0002.MP4',
        ])
        r = rc.match_item({'id': '1', 'name': 'C0002', 'path': win('E:/zzz/nada/a_ver/C0002.MP4'), 'canChange': True}, idx)
        self.assertEqual(r['confidence'], 'ambiguous', 'sem contexto tem que ser ambiguo: %r' % r)
        self.assertTrue(len(r['candidates']) >= 2)

    def test_missing(self):
        idx = build(['E:/db/x/outro.mp4'])
        r = rc.match_item({'id': '1', 'name': 'naoexiste', 'path': win('E:/x/naoexiste.mp4'), 'canChange': True}, idx)
        self.assertEqual(r['match'], 'missing')

    def test_unsupported(self):
        idx = build([])
        r = rc.match_item({'id': '1', 'name': 'x', 'path': win('E:/x.mp4'), 'canChange': False}, idx)
        self.assertEqual(r['match'], 'unsupported')

    def test_sequence_first_frame(self):
        idx = build([
            'E:/db/shots/cena_0001.exr',
            'E:/db/shots/cena_0002.exr',
            'E:/db/shots/cena_0003.exr',
        ])
        r = rc.match_item({'id': '1', 'name': 'cena_0002', 'path': win('E:/old/shots/cena_0002.exr'), 'canChange': True}, idx)
        self.assertEqual(r['match'], 'exact', 'nome exato unico ganha: %r' % r)
        # quando o frame exato nao existe, a sequencia deve ser proposta pelo primeiro frame
        idx2 = build([
            'E:/db/shots/cena_0001.exr',
            'E:/db/shots/cena_0003.exr',
        ])
        r2 = rc.match_item({'id': '1', 'name': 'cena_0002', 'path': win('E:/old/shots/cena_0002.exr'), 'canChange': True}, idx2)
        self.assertEqual(r2['match'], 'sequence')
        self.assertIn('cena_0001.exr', r2['target'], 'deve propor o primeiro frame: %r' % r2['target'])

    def test_unicode_casefold(self):
        idx = build(['E:/db/Pasta Acentuada/Vídeo Final Ção.mp4'])
        r = rc.match_item({'id': '1', 'name': 'x', 'path': win('E:/old/VÍDEO FINAL ÇÃO.mp4'), 'canChange': True}, idx)
        self.assertEqual(r['confidence'], 'high')
        self.assertIn('Vídeo Final Ção.mp4', r['target'], 'caminho original preservado com acentos')

    def test_stem_other_extension_is_manual(self):
        idx = build(['E:/db/proj/clipe_abc.mp4'])
        r = rc.match_item({'id': '1', 'name': 'clipe_abc', 'path': win('E:/old/clipe_abc.mov'), 'canChange': True}, idx)
        self.assertEqual(r['match'], 'stem')
        self.assertEqual(r['confidence'], 'manual', 'extensao diferente nao pode ser automatica')


if __name__ == '__main__':
    unittest.main()
