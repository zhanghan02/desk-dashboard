# Desk Dashboard

给旧平板用的家庭网络与 NAS 状态屏。一屏看完服务是否在线、网络和磁盘在忙什么、NAS 还剩多少空间。

A read-only, single-screen home-lab dashboard for a spare tablet, built on Glances and Uptime Kuma. The server uses only the Python standard library. The interface is in Chinese.

![演示模式截图：指标卡、流量曲线、设备列表和服务心跳](docs/screenshot.png)

## 先看效果

需要 Python 3.9 以上，不用安装依赖，也不用准备 NAS：

```sh
git clone https://github.com/zhanghan02/desk-dashboard.git
cd desk-dashboard
python3 server.py --demo
```

打开 <http://127.0.0.1:8080/>。演示数据由 [`demo.py`](demo.py) 里的公式生成。

## 接上自己的机器

1. 复制 `.env.example` 为 `.env`，填网卡、磁盘和卷的名称。可以在 Glances 的 `/api/4/network`、`/api/4/diskio`、`/api/4/fs` 里查到。
2. 运行 `docker compose up -d`，它会启动看板、Glances 和 Uptime Kuma。
3. 首次打开 `http://<主机>:3001`，为 Uptime Kuma 选择 SQLite。
4. 复制 `monitors.example.json` 为 `monitors.json`，改成要检测的服务，然后运行：

   ```sh
   pip install "python-socketio[client]"
   python3 kuma_setup.py --url http://<主机>:3001
   ```

5. 用平板打开 `http://<主机>:3000`。

小米路由器用户可以在 `.env` 里填 `MIWIFI_PASSWORD`，页面会多出全屋流量和设备列表。其他路由器留空即可。

看板没有登录功能，请只在内网使用。

## 几个设计决定

- **没人看时也要采样。** Glances 的 Web 模式只在收到请求时刷新，直接画它的历史会有大段空洞。`server.py` 每 5 秒采一次，在内存里保留 30 分钟。重启后曲线从头积累。
- **区分“服务坏了”和“监控断了”。** 采样超过 20 秒没更新时，顶栏显示“数据中断”，不会继续显示“一切正常”。
- **低负载指标不画曲线。** 家用 NAS 的 CPU 常年只有个位数，自动缩放的曲线会夸大波动，所以用读数加固定刻度。
- **误触不会离开页面。** 页面没有任何链接和操作按钮，只有曲线可以触摸读数。
- **更新时不用碰平板。** 改动 `web/version.txt` 后，页面会在一分钟内自动刷新。
- **7 天在线率有少量滞后。** 看板以 `immutable=1` 只读打开 Uptime Kuma 的数据库，看不到 WAL 里尚未合并的最近几次心跳。

## 测试

```sh
python3 tests/smoke.py
```

测试会启动演示模式并检查各个接口，也会检查指标来源全部不可用时服务仍能响应。

## 来源

这个仓库整理自我家里正在用的看板。内网地址、设备名和监控清单已换成配置项或示例。

[MIT License](LICENSE)
