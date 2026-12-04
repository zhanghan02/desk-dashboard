"""离线演示数据：固定公式生成，不含任何真实设备或网络信息。"""
import math
import time
from datetime import datetime, timedelta, timezone

GIB = 2 ** 30
CHECKS = [   # 名称, 类型, 检测对象, 延迟 ms
    ("网关", "ping", "示例网关", 1.3),
    ("文件服务", "http", "示例服务 A", 8.5),
    ("DNS", "dns", "示例解析器", 3.2),
    ("性能采集", "http", "示例采集器", 5.9),
]
OUTAGE = range(8, 11)   # 文件服务在 8–10 分钟前离线过 3 次检测


def _rates(t):
    """t 为秒。两个周期性的传输峰叠加少量波动。"""
    phase = t % 1800
    burst = lambda center, width: math.exp(-((phase - center) / width) ** 2)
    ripple = 1 + 0.13 * math.sin(t * 0.34) + 0.05 * math.cos(t * 0.09)
    return {
        "wrx": (1.5e5 + 2.7e6 * burst(540, 130) + 1.4e6 * burst(1260, 160)) * ripple,
        "wtx": (7e4 + 5e5 * burst(615, 155) + 7e5 * burst(1340, 90)) * ripple,
        "rd": (1.9e5 + 9e6 * burst(465, 100) + 1.7e6 * burst(1410, 65)) * ripple,
        "wr": (3e5 + 4.5e6 * burst(675, 115) + 3.3e6 * burst(1310, 130)) * ripple,
        "rx": 2e5 * ripple, "tx": 1e5 * ripple,
    }


def _fill(store, t):
    rates = _rates(t)
    with store.lock:
        for key, value in rates.items():
            store.series[key].append((int(t * 1000), value))
        store.latest = {
            "cpu": 24 + 4 * math.sin(t / 40), "temp": 48, "ssdTemp": 36,
            "load": {"min1": 1.18, "cores": 8},
            "mem": {"percent": 38, "used": 6 * GIB, "total": 16 * GIB},
            "fs": {"size": 5e12, "free": 3.25e12, "used": 1.75e12, "percent": 35},
            "uptime": "3 days, 06:25:00", **rates,
        }
        store.devices = [
            {"name": "示例终端 A", "link": "有线", "onlineSec": 12540, "down": rates["wrx"] * 0.7, "up": rates["wtx"] * 0.6},
            {"name": "示例终端 B", "link": "5G", "onlineSec": 4560, "down": rates["wrx"] * 0.2, "up": rates["wtx"] * 0.3},
            {"name": "示例终端 C", "link": "2.4G", "onlineSec": 1200, "down": 300, "up": 100},
        ]
        store.at = store.dev_at = int(t * 1000)


def run(store, step, window):
    now = time.time()
    for back in range(window, 0, -step):
        _fill(store, now - back)
    while True:
        _fill(store, time.time())
        time.sleep(step)


def kuma(path):
    if "/heartbeat/" not in path:
        monitors = [{"id": i, "name": c[0], "type": c[1]} for i, c in enumerate(CHECKS, 1)]
        return {"publicGroupList": [{"name": "服务", "monitorList": monitors}]}
    now = datetime.now(timezone.utc)
    beats, uptime = {}, {}
    for i, (_, _, _, ping) in enumerate(CHECKS, 1):
        down = OUTAGE if i == 2 else ()
        beats[str(i)] = [{
            "time": (now - timedelta(minutes=m)).strftime("%Y-%m-%d %H:%M:%S"),
            "status": 0 if m in down else 1, "ping": ping,
        } for m in range(59, -1, -1)]
        uptime[f"{i}_24"] = 1 - len(down) / 1440
    return {"heartbeatList": beats, "uptimeList": uptime}


def kuma_extra():
    return {str(i): {"target": c[2], "uptime7d": 1 - (len(OUTAGE) if i == 2 else 0) / 10080}
            for i, c in enumerate(CHECKS, 1)}
