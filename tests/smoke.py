"""启动演示模式，核对各接口与静态页；再核对指标来源不可用时仍能响应。运行：python3 tests/smoke.py"""
import json
import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def start(*args, **env):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    proc = subprocess.Popen([sys.executable, str(ROOT / "server.py"), *args], stdout=subprocess.DEVNULL,
                            env={**os.environ, "HOST": "127.0.0.1", "PORT": str(port), **env})
    base = f"http://127.0.0.1:{port}"
    for _ in range(50):
        try:
            urllib.request.urlopen(base + "/api/state", timeout=1).close()
            return proc, base
        except OSError:
            time.sleep(0.1)
    proc.kill()
    raise RuntimeError("server did not start")


def get(url):
    with urllib.request.urlopen(url, timeout=5) as r:
        return r.read().decode("utf-8")


class Demo(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.proc, cls.base = start("--demo")
        time.sleep(0.3)

    @classmethod
    def tearDownClass(cls):
        cls.proc.kill()
        cls.proc.wait()

    def test_state_has_full_window(self):
        state = json.loads(get(self.base + "/api/state"))
        for key in ("wrx", "wtx", "rd", "wr"):
            self.assertGreaterEqual(len(state["series"][key]), 360)
        self.assertEqual(state["error"], "")

    def test_since_returns_only_newer_points(self):
        first = json.loads(get(self.base + "/api/state"))
        cut = first["series"]["rd"][-10][0]
        points = json.loads(get(f"{self.base}/api/state?since={cut}"))["series"]["rd"]
        self.assertTrue(points)
        self.assertTrue(all(p[0] > cut for p in points))

    def test_monitors_and_devices(self):
        page = json.loads(get(self.base + "/api/kuma/status-page/home"))
        ids = [str(m["id"]) for m in page["publicGroupList"][0]["monitorList"]]
        beats = json.loads(get(self.base + "/api/kuma/status-page/heartbeat/home"))["heartbeatList"]
        extra = json.loads(get(self.base + "/api/kuma-extra"))
        self.assertEqual(ids, list(beats))
        self.assertEqual(ids, list(extra))
        self.assertEqual(len(json.loads(get(self.base + "/api/devices"))["devices"]), 3)

    def test_proxy_rejects_other_paths(self):
        for path in ("/api/kuma/status-page/../settings", "/api/kuma/status-page/a%2F..", "/api/unknown"):
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                get(self.base + path)
            self.assertEqual(ctx.exception.code, 404)
            ctx.exception.close()

    def test_static_page(self):
        self.assertIn("app.js", get(self.base + "/"))


class UpstreamDown(unittest.TestCase):
    def test_reports_error_and_keeps_serving(self):
        dead = "http://127.0.0.1:9/api/"
        proc, base = start(GLANCES_URL=dead, KUMA_URL=dead, MIWIFI_PASSWORD="")
        try:
            time.sleep(0.5)
            state = json.loads(get(base + "/api/state"))
            self.assertEqual(state["at"], 0)
            self.assertTrue(state["error"])
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                get(base + "/api/kuma/status-page/home")
            self.assertEqual(ctx.exception.code, 502)
            ctx.exception.close()
        finally:
            proc.kill()
            proc.wait()


if __name__ == "__main__":
    unittest.main(verbosity=2)
