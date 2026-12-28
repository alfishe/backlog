"""Tests for the backup handling in server.py. Run: python3 -m unittest discover -s server"""

import json
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from http.client import HTTPConnection
from http.server import HTTPServer
from pathlib import Path

import server

HOUR, DAY = server.HOUR, server.DAY


def name(t: float) -> str:
    return datetime.fromtimestamp(t, tz=timezone.utc).strftime("backlog_%Y-%m-%d_%H-%M-%S-000.md")


class Backups(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        server.CONFIG = server.Config(Path(tmp.name), 0)
        server.CONFIG.ensure_dirs()
        self.dir = server.CONFIG.backups_dir

    def test_s4_rotation(self):
        now = 20000 * DAY + 12 * HOUR
        for i in range(40 * 24 * 6):  # every 10 minutes for 40 days
            (self.dir / name(now - i * 600)).write_text("x")
        for other in ("backlog_mine.md", "notes.txt"):
            (self.dir / other).write_text("x")
        server.rotate_backups(now)
        ages = [now - t for t, _ in server.scan_backups()]
        # The same numbers as in the test of the desktop app.
        self.assertEqual(sum(a <= HOUR for a in ages), 7)
        self.assertIn(sum(HOUR < a <= 7 * DAY for a in ages), range(166, 169))
        self.assertIn(sum(a > 7 * DAY for a in ages), range(33, 35))
        self.assertTrue((self.dir / "backlog_mine.md").exists() and (self.dir / "notes.txt").exists())
        server.rotate_backups(now + 400 * DAY)
        days = [int(t // DAY) for t, _ in server.scan_backups()]
        self.assertEqual(days, list(range(days[0], days[-1] - 1, -1)), "one of each day stays forever")
        self.assertIn(len(days), (40, 41))

    def test_s4_list(self):
        content = server.build_markdown("- [ ] Task", "")
        server.write_master(content)
        (self.dir / name(0)).write_text("cut off")
        (self.dir / "backlog_2024-02-29-12-34-56.md").write_text("x" * 5000 + content)
        listed = server.list_backups()
        self.assertEqual([b["valid"] for b in listed], [True, True, False])
        self.assertEqual(listed[1]["timestamp"], "2024-02-29T12:34:56+00:00")
        self.assertEqual(listed[2]["size"], 7)

    def test_only_backups_can_be_read(self):
        (server.CONFIG.dir / "secret.txt").write_text("secret")
        (self.dir / name(0)).write_text("a backup")
        httpd = HTTPServer(("127.0.0.1", 0), server.Handler)
        self.addCleanup(httpd.server_close)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.shutdown)

        def get(path):
            connection = HTTPConnection("127.0.0.1", httpd.server_port)
            connection.request("GET", "/api/backups/" + path)
            response = connection.getresponse()
            body = response.read()
            connection.close()
            return response.status, body

        self.assertEqual(get(name(0)), (200, b"a backup"))
        for bad in ("../secret.txt", "../../etc/passwd", "/etc/passwd", "backlog_../../secret.txt"):
            self.assertEqual(get(bad)[0], 404, bad)
            self.assertFalse(server.restore_backup(bad)["ok"], bad)

    def test_view(self):
        httpd = HTTPServer(("127.0.0.1", 0), server.Handler)
        self.addCleanup(httpd.server_close)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.shutdown)

        def call(method, body=None):
            connection = HTTPConnection("127.0.0.1", httpd.server_port)
            connection.request(method, "/api/view", body and json.dumps(body))
            response = connection.getresponse()
            answer = json.loads(response.read())
            connection.close()
            return response.status, answer

        file = server.CONFIG.dir / "view.json"
        self.assertEqual(call("GET"), (200, {"content": None}))
        text = '{"collapsed": ["i-1"], "new": "поле"}\n'
        self.assertEqual(call("POST", {"content": text})[0], 200)
        self.assertEqual(file.read_bytes(), text.encode())
        self.assertEqual(call("GET"), (200, {"content": text}))
        for bad in ("", "[]", '{"cut', None, 5):
            self.assertEqual(call("POST", {"content": bad})[0], 400, bad)
        self.assertEqual(file.read_bytes(), text.encode())
        file.write_bytes(b"\xff\xfe")
        self.assertEqual(call("GET"), (200, {"content": ""}))
        self.assertEqual([p.name for p in server.CONFIG.dir.iterdir() if p.is_file()], ["view.json"])


if __name__ == "__main__":
    unittest.main()
