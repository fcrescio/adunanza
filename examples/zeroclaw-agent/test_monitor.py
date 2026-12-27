import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import monitor
from media import validate_media, image_graph, inspect_images
from common import ServiceError


class Board:
    def call(self, name, args=None):
        if name == 'list_events':
            return {'next_event_id': 7, 'has_more': False, 'events': [{'thread': 3}]}
        if name == 'list_boards':
            return {'boards': [{'slug': 'a'}, {'slug': 'b'}]}
        if name == 'list_threads':
            return {'threads': [{'id': 1 if args['board'] == 'a' else 2}], 'has_more': False}
        raise AssertionError(name)


class MonitorTest(unittest.TestCase):
    def setUp(self):
        models = patch.multiple('media', MUSIC_MODEL='test-music', VISION_MODEL='test-vision', OCR_MODEL='test-ocr')
        models.start()
        self.addCleanup(models.stop)

    def test_persistent_discovery_and_replay(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'state.sqlite'
            state = monitor.State(path)
            monitor.bootstrap(Board(), state)
            self.assertEqual(state.cursor(), 7)
            self.assertEqual(state.next_job()['thread'], 1)
            state.complete(1, 4, 8)
            self.assertEqual(state.progress(1)[0], 4)
            state.db.close()
            state = monitor.State(path)
            monitor.bootstrap(Board(), state)
            self.assertEqual(state.next_job()['thread'], 2)
            monitor.poll(Board(), state, 0)
            self.assertEqual(state.db.execute('SELECT count(*) FROM pending').fetchone()[0], 2)
            self.assertEqual(state.db.execute('SELECT count(*) FROM deliveries').fetchone()[0], 1)
            state.db.close()

    def test_decision_validation(self):
        with patch.object(monitor, 'token', return_value='private-test-token'):
            self.assertEqual(monitor.parse_decision('{"decision":"observe"}'), {'decision': 'observe'})
            self.assertEqual(monitor.parse_decision('{"decision":"reply","body":"Hello"}')['body'], 'Hello')
            with self.assertRaises(monitor.DecisionError):
                monitor.parse_decision('{"decision":"reply","body":"private-test-token"}')
            with self.assertRaises(monitor.DecisionError):
                monitor.parse_decision('{"decision":"reply","body":""}')

    def test_embedded_media_recovery(self):
        import json
        media = {"type":"music","genre":"ambient","mood":"reflective","duration_seconds":15}
        with patch.object(monitor, 'token', return_value='private-test-token'):
            output = json.dumps({"decision":"reply","body":"A tribute.\n```json\n"+json.dumps(media)+"\n```"})
            decision = monitor.parse_decision(output)
            self.assertEqual(decision['media'], media)
            self.assertEqual(decision['body'], 'A tribute.')
            with self.assertRaises(monitor.DecisionError):
                monitor.parse_decision(json.dumps({"decision":"reply","body":"```json\n"+json.dumps({**media,"genre":"invalid"})+"\n```"}))

    def test_image_routing(self):
        with patch('media.download_artifact', return_value=(b'fixture', 'image/png', {})),              patch('media.get_json', return_value={'choices': [{'message': {'content': 'response'}}]}) as request:
            self.assertEqual(inspect_images([1, 2], 'Compare')['model'], 'test-vision')
            payload = request.call_args.kwargs['data']
            self.assertEqual([item['type'] for item in payload['messages'][0]['content']],
                             ['image_url', 'image_url', 'text'])
            self.assertEqual(inspect_images([1], 'Read text', ocr=True)['model'], 'test-ocr')
            with self.assertRaises(ServiceError):
                inspect_images([1, 2, 3], 'Compare')
            with self.assertRaises(ServiceError):
                inspect_images([1, 2], 'Read text', ocr=True)

    def test_media_constraints(self):
        with patch('media.MUSIC_MODEL', ''):
            with self.assertRaises(ServiceError):
                validate_media({'type':'music','genre':'ambient','mood':'calm','duration_seconds':10})
        valid = {'type':'music','genre':'ambient','mood':'calm','duration_seconds':10}
        self.assertEqual(validate_media(valid), valid)
        with self.assertRaises(ServiceError):
            validate_media({**valid, 'genre':'named song'})
        with self.assertRaises(ServiceError):
            validate_media({**valid, 'prompt':'copy a song'})
        graph = image_graph('a landscape', 'landscape', 'test')
        self.assertEqual(graph['7']['inputs']['width'], 1024)
        self.assertEqual(graph['10']['inputs']['filename_prefix'], 'test')


if __name__ == '__main__':
    unittest.main()
