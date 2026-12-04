"""Desk Dashboard：静态页 + Glances 采样缓存 + Uptime Kuma 反代（Python 3.9+，只用标准库）

Glances 的 Web 模式只在被请求时刷新，没人看就没有历史。这里每 5 秒采一次、在内存里保留 30 分钟，
打开页面就有完整曲线。

路由：/api/state[?since=毫秒]  采样快照 + 增量序列
      /api/kuma/status-page/…  转发 Uptime Kuma 公开状态页接口
      /api/kuma-extra          各监控项检测对象与 7 天在线率（只读 Kuma 的 SQLite，每 5 分钟刷新）
      /api/devices             路由器在线设备（可选，目前支持小米路由器）
      其余                      web/ 下静态文件

配置全部来自环境变量，见 .env.example。
离线演示：python3 server.py --demo → http://127.0.0.1:8080/
"""
import hashlib
import http.server
import random
import re
import json
import os
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from pathlib import Path

import demo

GLANCES = os.environ.get("GLANCES_URL", "http://127.0.0.1:61208/api/4/")
KUMA = os.environ.get("KUMA_URL", "http://127.0.0.1:3001/api/")
HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8080"))
WEB = Path(os.environ.get("WEB_DIR", Path(__file__).resolve().parent / "web"))
KUMA_DB = Path(os.environ.get("KUMA_DB", Path(__file__).resolve().parent.parent / "uptime-kuma" / "kuma.db"))

# 设备名因机器而异，用 Glances 的 /api/4/network、diskio、fs、sensors 核对
NIC = os.environ.get("NIC", "eth0")
DISK = os.environ.get("DISK", "sda")
VOLUME = os.environ.get("VOLUME", "/")
CPU_SENSOR = os.environ.get("CPU_SENSOR", "Package id 0")
SSD_SENSOR = os.environ.get("SSD_SENSOR", "Composite")

STEP = 5            # 秒
WINDOW = 30 * 60    # 秒
SLOW_EVERY = 12     # fs / uptime 每 12 次（1 分钟）采一次
SERIES = ("rx", "tx", "rd", "wr", "wrx", "wtx")   # 只有流量画曲线；wrx/wtx = 路由器 WAN

MIWIFI_HOST = os.environ.get("MIWIFI_HOST", "192.168.31.1")   # 小米路由器出厂地址
MIWIFI_PASSWORD = os.environ.get("MIWIFI_PASSWORD", "")
MIWIFI_KEY = "a2ffa5c9be07488bbb04a3a47d3c5f6a"   # 路由器登录页里的公开常量，所有设备相同
LINK = {0: "有线", 1: "2.4G", 2: "5G", 3: "访客"}
DEMO = "--demo" in sys.argv[1:]
SPEED_MAX = 1.25e9   # B/s，10 Gbps；路由器计数回绕时会报负值或几 GB/s，超出即丢弃


def _speed(v):
    """路由器给的速率，异常值返回 None。"""
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    return v if 0 <= v <= SPEED_MAX else None


class Store:
    def __init__(self):
        self.lock = threading.Lock()
        self.series = {k: deque(maxlen=WINDOW // STEP + 12) for k in SERIES}
        self.latest = {}
        self.at = 0          # 最近一次成功采样（毫秒）
        self.error = ""
        self.devices = []
        self.dev_at = 0      # 最近一次成功取到路由器数据（毫秒）
        self.dev_error = "" if MIWIFI_PASSWORD or "--demo" in sys.argv[1:] else "未配置路由器（可选）"

    def snapshot(self, since):
        with self.lock:
            return {
                "now": int(time.time() * 1000),
                "at": self.at,
                "error": self.error,
                "devAt": self.dev_at,
                "latest": self.latest,
                "series": {k: [p for p in d if p[0] > since] for k, d in self.series.items()},
            }


store = Store()

KUMA_EXTRA_TTL = 300
_kuma_extra = {"at": 0, "data": {}}
_kuma_lock = threading.Lock()


def kuma_extra():
    """{monitor_id: {"target": 主机或 URL, "uptime7d": 0–1 或 None}}；Kuma 公开接口不给这两项，只读打开它的 SQLite"""
    with _kuma_lock:
        if time.time() - _kuma_extra["at"] < KUMA_EXTRA_TTL:
            return _kuma_extra["data"]
        data = {}
        try:
            # 库是 WAL 模式、挂载为只读：mode=ro 需要写 -shm 打不开，改用 immutable=1 直接读主库文件。
            # 代价是看不到 WAL 里未合并的最近心跳（Kuma 会定期 checkpoint），7 天在线率可接受这点滞后
            con = sqlite3.connect(f"file:{KUMA_DB}?immutable=1", uri=True, timeout=3)
            try:
                for mid, host, url in con.execute("select id, hostname, url from monitor"):
                    data[str(mid)] = {"target": host or url, "uptime7d": None}
                since = time.time() - 7 * 86400
                rows = con.execute(
                    "select monitor_id, sum(case when status = 1 then 1 else 0 end), count(*) "
                    "from heartbeat where time >= datetime(?, 'unixepoch') group by monitor_id", (since,))
                for mid, up, total in rows:
                    if str(mid) in data and total:
                        data[str(mid)]["uptime7d"] = up / total
            finally:
                con.close()
        except sqlite3.Error:
            data = _kuma_extra["data"]   # 读失败沿用上次，避免一次锁冲突让两列闪空
        _kuma_extra.update(at=time.time(), data=data)
        return data


def fetch(url, timeout=6):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.load(r)


def find(items, key, value):
    return next((x for x in items if x.get(key) == value), None)


def sample(tick):
    g = lambda p: fetch(GLANCES + p)
    cpu, mem, load, net, dio, sensors = g("cpu"), g("mem"), g("load"), g("network"), g("diskio"), g("sensors")
    t = int(time.time() * 1000)
    n, d = find(net, "interface_name", NIC) or {}, find(dio, "disk_name", DISK) or {}
    st, ss = find(sensors, "label", CPU_SENSOR), find(sensors, "label", SSD_SENSOR)
    latest = {
        "cpu": cpu.get("total"),
        "mem": {k: mem.get(k) for k in ("percent", "used", "total")},
        "load": {"min1": load.get("min1"), "cores": load.get("cpucore")},
        "temp": st and st.get("value"),
        "ssdTemp": ss and ss.get("value"),
        "rx": n.get("bytes_recv_rate_per_sec"), "tx": n.get("bytes_sent_rate_per_sec"),
        "rd": d.get("read_bytes_rate_per_sec"), "wr": d.get("write_bytes_rate_per_sec"),
    }
    if tick % SLOW_EVERY == 0 or "fs" not in store.latest:
        fs = find(g("fs"), "mnt_point", VOLUME) or {}
        latest["fs"] = {k: fs.get(k) for k in ("free", "used", "size", "percent")}
        latest["uptime"] = g("uptime")
    with store.lock:
        latest = {**store.latest, **latest}
        for k in SERIES:
            v = latest.get(k)
            if isinstance(v, (int, float)):
                store.series[k].append((t, v))
        store.latest, store.at, store.error = latest, t, ""


class Router:
    """小米路由器只读：登录拿 stok，失效（401 / 非 JSON）重登一次。
    连错 4 次密码路由器会锁登录，所以登录被拒后停止尝试，直到容器重启（改密码后重启即可）。"""

    def __init__(self):
        self.base = f"http://{MIWIFI_HOST}/cgi-bin/luci"
        self.token = None
        self.locked = ""

    def login(self):
        if self.locked:
            raise RuntimeError(self.locked)
        info = fetch(f"{self.base}/api/xqsystem/init_info")
        with urllib.request.urlopen(f"{self.base}/web", timeout=6) as r:
            m = re.search(r"deviceId = '([0-9a-fA-F:]{17})'", r.read().decode("utf-8", "replace"))
        dev = m.group(1) if m else "00:00:00:00:00:00"
        nonce = f"0_{dev}_{int(time.time())}_{random.randint(0, 9999)}"
        h = hashlib.sha256 if str(info.get("newEncryptMode")) == "1" else hashlib.sha1
        pwd = h((nonce + h((MIWIFI_PASSWORD + MIWIFI_KEY).encode()).hexdigest()).encode()).hexdigest()
        body = urllib.parse.urlencode({"username": "admin", "password": pwd, "logtype": "2", "nonce": nonce}).encode()
        with urllib.request.urlopen(urllib.request.Request(f"{self.base}/api/xqsystem/login", data=body), timeout=6) as r:
            rsp = json.load(r)
        if rsp.get("code") != 0 or not rsp.get("token"):
            self.locked = f"路由器拒绝登录（code={rsp.get('code')}），已停止重试，改密码后重启容器"
            raise RuntimeError(self.locked)
        self.token = rsp["token"]

    def api(self, path):
        for attempt in range(2):
            if not self.token:
                self.login()
            try:
                rsp = fetch(f"{self.base}/;stok={self.token}/api/{path}")
            except ValueError:
                rsp = None
            if isinstance(rsp, dict) and rsp.get("code") == 0:
                return rsp
            self.token = None
        raise RuntimeError(f"路由器接口 {path} 无有效返回")


def sample_router(router):
    dl, st = router.api("misystem/devicelist"), router.api("misystem/status")
    t = int(time.time() * 1000)
    traffic = {d.get("mac", "").upper(): d for d in st.get("dev", [])}
    devices = []
    for d in dl.get("list", []):
        mac = d.get("mac", "").upper()
        ips, tr, stats = d.get("ip") or [{}], traffic.get(mac, {}), d.get("statistics") or {}
        devices.append({
            "name": d.get("name") or d.get("oname") or mac,
            "link": LINK.get(d.get("type"), "?"),
            "onlineSec": int(float((ips[0] if ips else {}).get("online") or stats.get("online") or 0)),
            "down": _speed(tr.get("downspeed", stats.get("downspeed"))) or 0.0,
            "up": _speed(tr.get("upspeed", stats.get("upspeed"))) or 0.0,
        })
    wan = st.get("wan") or {}
    with store.lock:
        for k, v in (("wrx", _speed(wan.get("downspeed"))), ("wtx", _speed(wan.get("upspeed")))):
            if v is not None:
                store.series[k].append((t, v))
        store.devices, store.dev_at, store.dev_error = devices, t, ""


def router_sampler():
    router = Router()
    while True:
        started = time.time()
        try:
            sample_router(router)
        except Exception as e:  # 路由器重启 / 令牌失效：保留旧数据，页面据 devAt 判断中断
            with store.lock:
                store.dev_error = f"{type(e).__name__}: {e}"[:200]
        time.sleep(max(0.5, STEP - (time.time() - started)))


def sampler():
    tick = 0
    while True:
        started = time.time()
        try:
            sample(tick)
        except Exception as e:  # Glances 重启 / 网络抖动：保留旧数据，页面据 at 判断中断
            with store.lock:
                store.error = f"{type(e).__name__}: {e}"[:200]
        tick += 1
        time.sleep(max(0.5, STEP - (time.time() - started)))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB), **kwargs)

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.path == "/api/state":
            since = urllib.parse.parse_qs(url.query).get("since", ["0"])[0]
            return self.reply(200, json.dumps(store.snapshot(int(since) if since.isdigit() else 0)).encode())
        if url.path == "/api/devices":
            with store.lock:
                body = {"at": store.dev_at, "now": int(time.time() * 1000), "error": store.dev_error, "devices": store.devices}
            return self.reply(200, json.dumps(body, ensure_ascii=False).encode())
        if url.path == "/api/kuma-extra":
            return self.reply(200, json.dumps(demo.kuma_extra() if DEMO else kuma_extra(), ensure_ascii=False).encode())
        if re.fullmatch(r"/api/kuma/status-page/(heartbeat/)?[A-Za-z0-9_-]+", url.path):
            if DEMO:
                return self.reply(200, json.dumps(demo.kuma(url.path), ensure_ascii=False).encode())
            return self.proxy(KUMA + url.path[len("/api/kuma/"):])
        if url.path.startswith("/api/"):
            return self.reply(404, b'{"error":"not found"}')
        return super().do_GET()

    def proxy(self, target):
        try:
            with urllib.request.urlopen(target, timeout=10) as r:
                return self.reply(r.status, r.read())
        except urllib.error.HTTPError as e:
            return self.reply(e.code, e.read())
        except Exception as e:
            return self.reply(502, json.dumps({"error": str(e)}).encode())

    def reply(self, code, body, ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    if DEMO:
        threading.Thread(target=demo.run, args=(store, STEP, WINDOW), daemon=True).start()
    else:
        threading.Thread(target=sampler, daemon=True).start()
        if MIWIFI_PASSWORD:
            threading.Thread(target=router_sampler, daemon=True).start()
    mode = "demo" if DEMO else f"glances={GLANCES}  kuma={KUMA}  router={'on' if MIWIFI_PASSWORD else 'off'}"
    print(f"desk-dashboard → http://{HOST}:{PORT}/  {mode}", flush=True)
    http.server.ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
