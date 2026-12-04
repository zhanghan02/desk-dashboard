"""初始化 Uptime Kuma：首次建管理员、按 monitors.json 添加监控项、建状态页

可重复运行：监控项按名称判重，已存在的跳过。凭据文件不存在时生成随机密码写入。

用法：python3 kuma_setup.py --url http://127.0.0.1:3001 --monitors monitors.json
依赖：pip install "python-socketio[client]"
"""
import argparse
import json
import secrets
import sys
import time
from pathlib import Path

import socketio

STATUS_SLUG = "home"
STATUS_TITLE = "Home"


def load_cred(path: Path) -> dict:
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"KUMA_USER=admin\nKUMA_PASS={secrets.token_urlsafe(18)}\n", encoding="utf-8")
        print(f"生成凭据 → {path}")
    kv = dict(line.split("=", 1) for line in path.read_text(encoding="utf-8").splitlines() if "=" in line)
    return {"user": kv["KUMA_USER"].strip(), "pass": kv["KUMA_PASS"].strip()}


def monitor_payload(name: str, kind: str, target: str) -> dict:
    m = {
        "type": kind, "name": name, "active": True, "description": "",
        "interval": 60, "retryInterval": 60, "resendInterval": 0, "maxretries": 2,
        "notificationIDList": {}, "accepted_statuscodes": ["200-299"],
        "upsideDown": False, "ignoreTls": True, "expiryNotification": False,
        "maxredirects": 10, "method": "GET", "httpBodyEncoding": "json",
        "packetSize": 56, "dns_resolve_type": "A", "dns_resolve_server": "1.1.1.1",
        "kafkaProducerBrokers": [], "kafkaProducerSaslOptions": {"mechanism": "None"},
        "kafkaProducerSsl": False, "kafkaProducerAllowAutoTopicCreation": False,
        "rabbitmqNodes": [], "conditions": [],
    }
    if kind == "ping":
        m.update(hostname=target, timeout=10)
    elif kind == "dns":
        host, server = target.split("@", 1)
        m.update(hostname=host, dns_resolve_server=server, port=53, timeout=10)
    else:
        m.update(url=target, timeout=48)
    return m


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--url", default="http://127.0.0.1:3001")
    ap.add_argument("--cred", default="uptime-kuma.env", help="管理员凭据文件，已在 .gitignore 中")
    ap.add_argument("--monitors", default="monitors.json", help="[[名称, ping|http|dns, 目标], …]")
    args = ap.parse_args()
    cred = load_cred(Path(args.cred))
    wanted = json.loads(Path(args.monitors).read_text(encoding="utf-8"))

    monitors: dict = {}
    sio = socketio.Client()
    sio.on("monitorList", lambda data: monitors.update(data))
    sio.connect(args.url, transports=["websocket"], wait_timeout=10)

    if sio.call("needSetup", timeout=10):
        r = sio.call("setup", (cred["user"], cred["pass"]), timeout=20)
        print("建管理员:", r.get("ok"), r.get("msg", ""))
        if not r.get("ok"):
            return 1

    r = sio.call("login", {"username": cred["user"], "password": cred["pass"], "token": ""}, timeout=20)
    if not r.get("ok"):
        print("登录失败:", r.get("msg"))
        return 1
    print("登录成功")
    time.sleep(2)  # 等 monitorList 推送

    existing = {m["name"]: int(mid) for mid, m in monitors.items()}
    ids = []
    for name, kind, target in wanted:
        if name in existing:
            print(f"跳过 {name}（已存在 id={existing[name]}）")
            ids.append(existing[name])
            continue
        r = sio.call("add", monitor_payload(name, kind, target), timeout=20)
        print(f"添加 {name}:", r.get("ok"), r.get("msg", ""), r.get("monitorID", ""))
        if not r.get("ok"):
            return 1
        ids.append(r["monitorID"])

    r = sio.call("addStatusPage", (STATUS_TITLE, STATUS_SLUG), timeout=20)
    print("建状态页:", r.get("ok"), r.get("msg", ""))  # 已存在时 ok=False，继续保存即可
    config = {
        "slug": STATUS_SLUG, "title": STATUS_TITLE, "description": "Desk Dashboard", "icon": "/icon.svg",
        "theme": "dark", "showTags": False, "footerText": "", "customCSS": "",
        "showPoweredBy": False, "showCertificateExpiry": False, "autoRefreshInterval": 60,
        "domainNameList": [], "analyticsType": None, "analyticsId": None, "analyticsScriptUrl": None,
    }
    groups = [{"name": "服务", "monitorList": [{"id": i} for i in ids]}]
    r = sio.call("saveStatusPage", (STATUS_SLUG, config, "/icon.svg", groups), timeout=20)
    print("保存状态页:", r.get("ok"), r.get("msg", ""))
    sio.disconnect()
    return 0 if r.get("ok") else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(main())
