#!/usr/bin/env python3
import subprocess
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core.webcams import list_webcams

class WebcamsTest(unittest.TestCase):
    @patch('core.webcams.subprocess.run')
    def test_emulator_reported_ids(self, run):
        run.return_value = SimpleNamespace(returncode=0, stdout="Camera 'webcam0' is connected\nCamera 'webcam3' is connected", stderr='')
        self.assertEqual(list_webcams(), (['webcam0', 'webcam3'], None))
        self.assertEqual(run.call_args.args[0][-1], '-webcam-list')
    @patch('core.webcams.subprocess.run')
    def test_error_not_a_fake_webcam(self, run):
        run.return_value = SimpleNamespace(returncode=1, stdout='', stderr='cannot start')
        cams, err = list_webcams()
        self.assertEqual(cams, [])
        self.assertIn('cannot start', err)
    @patch('core.webcams.subprocess.run', side_effect=subprocess.TimeoutExpired('emulator', 10))
    def test_timeout(self, run):
        cams, err = list_webcams()
        self.assertEqual(cams, [])
        self.assertTrue(err)

if __name__ == '__main__': unittest.main()
