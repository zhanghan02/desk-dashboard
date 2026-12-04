/* Desk Dashboard · 渲染
   数据来自同源 server.py：/api/state 是它每 5 秒采样的 Glances 缓存（30 分钟窗口），
   /api/kuma/ 转发 Uptime Kuma 状态页。version.txt 变化即整页刷新（iPad 引导式访问下免手动） */
"use strict";

const KUMA_SLUG = "home";

const WINDOW = 30 * 60e3;
const POLL = 5000, KUMA = 30000;
const ACTIVE_BPS = 1024;    // 设备上下行合计 ≥ 1 KB/s 算「在用」
const LIMIT = { cpu: [85, 95], mem: [90, 95], temp: [85, 95], disk: [85, 95] };   // [偏高, 过高]
const COLOR = { s1: "#2a78d6", s2: "#eb6834", good: "#0ca30c", warn: "#fab219", crit: "#d03b3b", idle: "#c3c2b7" };
// 监控项显示名与检测对象的别名，按自己的环境在 web/labels.js 里改；没列出的显示原值
const SVC_NAME = (window.LABELS || {}).names || {};
const SVC_TARGET = (window.LABELS || {}).targets || {};
const SVC_KIND = { ping: "Ping ", dns: "DNS " };   // 其余类型都是 HTTP

const SVGNS = "http://www.w3.org/2000/svg";
const $ = (sel, root = document) => root.querySelector(sel);

/* ---------- 工具 ---------- */

function svgEl(tag, attrs, parent) {
  const n = document.createElementNS(SVGNS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(n);
  return n;
}

async function getJSON(url, ms = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { cache: "no-store", signal: ctl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

// Kuma 心跳时间是不带时区的 UTC
const kumaTime = s => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(" ", "T") + "Z");

const pad2 = n => String(n).padStart(2, "0");
const hhmm = t => { const d = new Date(t); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); };
const trim0 = s => s.replace(/\.0$/, "");

function fmtRate(b) {
  for (const [d, unit] of [[1e9, "GB/s"], [1e6, "MB/s"], [1e3, "KB/s"]]) {
    if (b >= d) { const v = b / d; return { num: v < 10 ? trim0(v.toFixed(1)) : String(Math.round(v)), unit }; }
  }
  return { num: String(Math.round(b)), unit: "B/s" };
}
const rateText = b => { const r = fmtRate(b); return r.num + " " + r.unit; };

function fmtBytes(b) {
  if (b >= 1e12) return trim0((b / 1e12).toFixed(2)) + " TB";
  if (b >= 1e9) return Math.round(b / 1e9) + " GB";
  return Math.round(b / 1e6) + " MB";
}

function niceCeil(v) {
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * e >= v * 1.05) return m * e;
  return 10 * e;
}

function since(t) {
  const m = Math.max(0, Math.round((Date.now() - t) / 60e3));
  if (m < 1) return "不到 1 分钟";
  if (m < 60) return m + " 分钟";
  const h = Math.floor(m / 60);
  return h < 24 ? h + " 小时" + (m % 60 ? " " + (m % 60) + " 分" : "") : Math.floor(h / 24) + " 天";
}

function uptimeText(s) {     // Glances："2 days, 17:50:35" / "17:50:35"
  const m = String(s || "").match(/(?:(\d+) days?, )?(\d+):(\d+):\d+/);
  if (!m) return "";
  const d = +(m[1] || 0), h = +m[2];
  return d ? `${d} 天 ${h} 小时` : h ? `${h} 小时 ${+m[3]} 分` : `${+m[3]} 分钟`;
}

/* ---------- 数据 ---------- */

class Series {
  constructor() { this.pts = []; }
  push(t, v) {
    const p = this.pts;
    if (v == null || !isFinite(v) || (p.length && t <= p[p.length - 1][0])) return;
    p.push([t, v]);
    const cut = Date.now() - WINDOW - 120e3;
    while (p.length && p[0][0] < cut) p.shift();
  }
  get last() { return this.pts.length ? this.pts[this.pts.length - 1][1] : null; }
}

const S = { rx: new Series(), tx: new Series(), rd: new Series(), wr: new Series(), wrx: new Series(), wtx: new Series() };
const state = { glancesAt: 0, kumaAt: 0, devAt: 0, devices: null, devError: "", latest: null, monitors: [], beats: {}, uptime24: {}, extra: {} };
let cursor = 0, skew = 0;     // skew：NAS 与 iPad 时钟差，序列时间统一换算到本机

async function pollState() {
  try {
    const r = await getJSON("api/state?since=" + cursor);
    state.serverAt = Date.now(); state.upstreamError = r.error;
    skew = Date.now() - r.now;
    for (const k in S) for (const [t, v] of r.series[k] || []) { S[k].push(t + skew, v); cursor = Math.max(cursor, t); }
    if (r.at) Object.assign(state, { latest: r.latest, glancesAt: r.at + skew });
  } catch (e) { /* 由 stale 判定处理 */ }
  render();
}

async function pollKuma() {
  try {
    const [page, hb, extra] = await Promise.all([
      getJSON("api/kuma/status-page/" + KUMA_SLUG), getJSON("api/kuma/status-page/heartbeat/" + KUMA_SLUG),
      getJSON("api/kuma-extra").catch(() => state.extra)]);
    Object.assign(state, {
      monitors: page.publicGroupList.flatMap(g => g.monitorList),
      beats: hb.heartbeatList, uptime24: hb.uptimeList, extra, kumaAt: Date.now(),
    });
  } catch (e) {}
  render();
}

/* ---------- 图形 ---------- */

// 对齐绝对时间的等宽分桶：每桶取样本时间与值的均值，空桶为 null
function bucket(pts, n) {
  const now = Date.now(), w = WINDOW / n, end = Math.floor(now / w) * w + w, start = end - n * w;
  const acc = Array.from({ length: n }, () => [0, 0, 0]);
  for (const [t, v] of pts) {
    if (t < start || t < now - WINDOW) continue;
    const a = acc[Math.min(n - 1, Math.floor((t - start) / w))];
    a[0] += t; a[1] += v; a[2]++;
  }
  return acc.map(a => (a[2] ? [a[0] / a[2], a[1] / a[2]] : null));
}

// 非空点按 >90s 的间隔断开，避免把采集中断画成平滑过渡
function segments(data, x, y) {
  const out = [];
  let cur = [], prevT = null;
  for (const p of data) {
    if (!p) continue;
    if (prevT !== null && p[0] - prevT > 90e3) { if (cur.length) out.push(cur); cur = []; }
    cur.push([x(p[0]), y(p[1])]);
    prevT = p[0];
  }
  if (cur.length) out.push(cur);
  return out;
}

// 单调三次插值（Fritsch–Carlson），曲线不越过数据极值
function smoothPath(pts) {
  const f = v => v.toFixed(1), n = pts.length;
  if (n < 3) return pts.map((p, i) => (i ? "L" : "M") + f(p[0]) + "," + f(p[1])).join("");
  const dx = [], m = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1][0] - pts[i][0]; m[i] = (pts[i + 1][1] - pts[i][1]) / (dx[i] || 1); }
  const t = [m[0]];
  for (let i = 1; i < n - 1; i++) {
    if (m[i - 1] * m[i] <= 0) t[i] = 0;
    else { const a = 2 * dx[i] + dx[i - 1], b = dx[i] + 2 * dx[i - 1]; t[i] = (a + b) / (a / m[i - 1] + b / m[i]); }
  }
  t[n - 1] = m[n - 2];
  let d = "M" + f(pts[0][0]) + "," + f(pts[0][1]);
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += "C" + f(pts[i][0] + h) + "," + f(pts[i][1] + h * t[i]) + " " + f(pts[i + 1][0] - h) + "," + f(pts[i + 1][1] - h * t[i + 1]) + " " + f(pts[i + 1][0]) + "," + f(pts[i + 1][1]);
  }
  return d;
}

function drawSeries(svg, segs, color, baseY, fillOpacity) {
  for (const seg of segs) {
    const line = smoothPath(seg);
    if (fillOpacity && seg.length > 1) {
      svgEl("path", { d: line + "L" + seg[seg.length - 1][0].toFixed(1) + "," + baseY + "L" + seg[0][0].toFixed(1) + "," + baseY + "Z", fill: color, "fill-opacity": fillOpacity, stroke: "none" }, svg);
    }
  }
  for (const seg of segs) svgEl("path", { d: smoothPath(seg), class: "series", stroke: color }, svg);
}

function endDot(svg, segs, color) {
  const seg = segs[segs.length - 1];
  if (!seg) return;
  const [x, y] = seg[seg.length - 1];
  svgEl("circle", { cx: x, cy: y, r: 4, fill: color, class: "enddot" }, svg);
}

/* ---------- 曲线卡（网络 / 磁盘） ---------- */

const CHARTS = [
  // 全屋上网 = 路由器 WAN（S.rx/tx 仍采 NAS 网口，暂不画）；底噪几十 KB/s，下限 64 KB/s 防把背景流量画满
  { root: $("#chart-net"), floor: 64e3, series: [{ s: S.wrx, name: "下载", color: COLOR.s1 }, { s: S.wtx, name: "上传", color: COLOR.s2 }] },
  { root: $("#chart-disk"), floor: 8e3, series: [{ s: S.rd, name: "读取", color: COLOR.s1 }, { s: S.wr, name: "写入", color: COLOR.s2 }] },
];

function buildLegend(c) {
  const ul = $(".legend", c.root);
  c.legend = c.series.map(s => {
    const li = document.createElement("li");
    const name = document.createElement("span"); name.className = "lg-name";
    const key = document.createElement("i"); key.className = "lg-key"; key.style.background = s.color;
    name.append(key, document.createTextNode(s.name));
    const val = document.createElement("span"); val.className = "lg-val";
    const peak = document.createElement("span"); peak.className = "lg-peak";
    li.append(name, val, peak);
    ul.appendChild(li);
    return { val, peak };
  });
}

function renderChart(c) {
  const plot = $(".plot", c.root), svg = $("svg", plot);
  const w = plot.clientWidth, h = plot.clientHeight;
  if (!w || !h) return;
  const N = 90, AX = 22, PT = 6, R = 7;          // 20 秒一桶，平均掉 5 秒采样的毛刺
  const data = c.series.map(s => bucket(s.s.pts, N));
  const values = data.flat().filter(Boolean).map(p => p[1]);
  const top = niceCeil(Math.max(c.floor, ...values));
  const now = Date.now(), t0 = now - WINDOW, ih = h - AX - PT;
  const x = t => (t - t0) / WINDOW * (w - R), y = v => PT + ih - v / top * ih;

  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.textContent = "";
  for (const v of [top, top / 2]) {
    svgEl("line", { class: "gridline", x1: 0, x2: w - R, y1: y(v), y2: y(v) }, svg);
  }
  svgEl("line", { class: "baseline", x1: 0, x2: w - R, y1: y(0), y2: y(0) }, svg);
  for (let t = Math.ceil(t0 / 600e3) * 600e3; t <= now; t += 600e3) {
    const px = x(t), anchor = px < 24 ? "start" : px > w - R - 24 ? "end" : "middle";
    svgEl("text", { class: "axis-label", x: px, y: h - 5, "text-anchor": anchor }, svg).textContent = hhmm(t);
  }
  const segs = data.map(d => segments(d, x, y));
  segs.forEach((sg, k) => drawSeries(svg, sg, c.series[k].color, y(0), 0.08));
  segs.forEach((sg, k) => endDot(svg, sg, c.series[k].color));
  for (const v of [top, top / 2]) {          // 刻度字压在曲线之上，带底色描边保证可读
    svgEl("text", { class: "axis-label", x: 0, y: y(v) - 5 }, svg).textContent = rateText(v);
  }

  c.series.forEach((s, k) => {
    const cur = s.s.last, peak = Math.max(0, ...data[k].filter(Boolean).map(p => p[1]));
    const r = cur == null ? { num: "--", unit: "" } : fmtRate(cur);
    c.legend[k].val.textContent = r.num;
    const unit = document.createElement("small"); unit.textContent = r.unit;
    c.legend[k].val.appendChild(unit);
    c.legend[k].peak.textContent = "峰值 " + rateText(peak);
  });
  c.view = { data, x, w, h, AX };
}

// 触摸 / 悬停：十字线吸附最近的时间桶，提示框列出该时刻全部系列
function attachHover(c) {
  const plot = $(".plot", c.root), xh = $(".xhair", plot), tip = $(".tip", plot);
  let timer = 0;
  const hide = () => { xh.hidden = true; tip.hidden = true; c.hover = false; };
  const show = ev => {
    const v = c.view;
    if (!v) return;
    const px = ev.clientX - plot.getBoundingClientRect().left;
    let best = -1, bd = Infinity;
    v.data[0].forEach((p, i) => { if (p && Math.abs(v.x(p[0]) - px) < bd) { bd = Math.abs(v.x(p[0]) - px); best = i; } });
    if (best < 0) return;
    const X = v.x(v.data[0][best][0]);
    xh.hidden = false; xh.style.left = X + "px"; xh.style.height = (v.h - v.AX - 4) + "px";
    tip.hidden = false; tip.textContent = "";
    const head = document.createElement("div"); head.textContent = hhmm(v.data[0][best][0]);
    tip.appendChild(head);
    c.series.forEach((s, k) => {
      const p = v.data[k][best], row = document.createElement("div"); row.className = "tip-row";
      const key = document.createElement("i"); key.style.background = s.color;
      const b = document.createElement("b"); b.textContent = p ? rateText(p[1]) : "–";
      const name = document.createElement("span"); name.textContent = s.name;
      row.append(key, b, name); tip.appendChild(row);
    });
    const tw = tip.offsetWidth;
    tip.style.left = (X + 12 + tw <= v.w ? X + 12 : Math.max(0, X - 12 - tw)) + "px";
    clearTimeout(timer); timer = setTimeout(hide, 4000);
  };
  plot.addEventListener("pointerdown", show);
  plot.addEventListener("pointermove", show);
  plot.addEventListener("pointerleave", () => { clearTimeout(timer); timer = setTimeout(hide, 1500); });
}

/* ---------- 指标卡 ---------- */

const ICON = {
  good: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="11" fill="#0ca30c"/><path d="M7 12.4l3.2 3.1L17 8.8" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warn: '<svg viewBox="0 0 24 24"><path d="M12 2.2L23 21.4H1z" fill="#fab219" stroke="#fab219" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 9v5.6" stroke="#0b0b0b" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="17.9" r="1.3" fill="#0b0b0b"/></svg>',
  crit: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="11" fill="#d03b3b"/><path d="M8.3 8.3l7.4 7.4M15.7 8.3l-7.4 7.4" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/></svg>',
  idle: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="none" stroke="#c3c2b7" stroke-width="2"/><circle cx="12" cy="12" r="2" fill="#c3c2b7"/></svg>',
};
const LEVEL = ["good", "warn", "crit"];
const level = (v, [w, c]) => (v == null ? 0 : v >= c ? 2 : v >= w ? 1 : 0);

// 指标卡：大号读数 + 进度条（占容量 / 占上限的比例，固定刻度，颜色随级别）
function setTile(id, num, sub, pct, lv) {
  const tile = $("#" + id);
  $(".num", tile).textContent = num;
  $(".tile-sub", tile).textContent = sub || " ";
  const fill = $(".meter-fill", tile);
  fill.style.width = Math.min(100, Math.max(0, pct || 0)) + "%";
  fill.className = "meter-fill" + (lv ? " " + LEVEL[lv] : "") + (pct == null ? " empty" : "");
  const chip = $(".chip", tile);
  chip.hidden = !lv;
  if (lv) {
    chip.className = "chip " + LEVEL[lv];
    chip.innerHTML = ICON[LEVEL[lv]];
    chip.appendChild(document.createTextNode(lv === 2 ? "过高" : "偏高"));
  }
  return lv;
}

function renderTiles() {
  const warns = [], L = state.latest || {};
  const mem = L.mem, fs = L.fs, temp = L.temp;
  const note = (lv, what) => { if (lv) warns.push(what + (lv === 2 ? "过高" : "偏高")); };
  const gb = b => (b / 2 ** 30).toFixed(1);

  const load = L.load && L.load.min1 != null ? `负载 ${L.load.min1.toFixed(2)} · ${L.load.cores} 线程` : "";
  note(setTile("tile-cpu", L.cpu != null ? Math.round(L.cpu) : "--", load, L.cpu, level(L.cpu, LIMIT.cpu)), "CPU 占用");
  note(setTile("tile-mem", mem ? Math.round(mem.percent) : "--", mem ? `已用 ${gb(mem.used)} / ${gb(mem.total)} GB` : "", mem && mem.percent, level(mem && mem.percent, LIMIT.mem)), "内存占用");
  // 温度条按 0–100°C（Glances 给的严重阈值）
  note(setTile("tile-temp", temp == null ? "--" : Math.round(temp), L.ssdTemp != null ? `固态硬盘 ${Math.round(L.ssdTemp)}°C · 上限 100°C` : "", temp, level(temp, LIMIT.temp)), "CPU 温度");
  note(setTile("tile-disk", fs ? (fs.free / 1e12).toFixed(2) : "--", fs ? `已用 ${fmtBytes(fs.used)} · 共 ${fmtBytes(fs.size)}` : "", fs && fs.percent, level(fs && fs.percent, LIMIT.disk)), "存储占用");
  return warns;
}

/* ---------- 服务（Uptime Kuma） ---------- */

const lastBeat = list => (list && list.length ? list[list.length - 1] : null);
const svcName = m => SVC_NAME[m.name] || m.name;

function downSince(list) {
  let t = null;
  for (let i = list.length - 1; i >= 0 && list[i].status !== 1; i--) t = kumaTime(list[i].time);
  return t;
}

const pct = v => (v == null ? "–" : v >= 0.99995 ? "100%" : (v * 100).toFixed(v >= 0.999 ? 2 : 1) + "%");
const ms = v => (v == null ? "–" : (v < 10 ? v.toFixed(1) : Math.round(v)) + " ms");

// 最近一次离线：从心跳里找最后一段非正常区间，返回 [开始, 结束|null]
function lastOutage(list) {
  let end = null;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].status !== 1) {
      const stop = i; let start = i;
      while (start > 0 && list[start - 1].status !== 1) start--;
      return [kumaTime(list[start].time), stop === list.length - 1 ? null : kumaTime(list[stop + 1].time)];
    }
  }
  return null;
}

function stateText(st, list) {
  if (st === 0) return "离线 " + since(downSince(list));
  if (st === 2) return "重试中";
  if (st === 3) return "维护中";
  if (st !== 1) return "暂无数据";
  const o = lastOutage(list);
  return o ? "在线 · " + since(o[1]) + "前恢复" : "在线";
}

function renderServices() {
  const box = $("#svc-list"), mons = state.monitors;
  const ids = mons.map(m => m.id).join() || "none";
  if (box.dataset.ids !== ids) {
    box.textContent = "";
    if (!mons.length) {
      const empty = document.createElement("div"); empty.className = "svc-empty";
      empty.textContent = "服务监控暂无数据";
      box.appendChild(empty);
    }
    for (const m of mons) {
      const row = document.createElement("div"); row.className = "svc-row"; row.dataset.id = m.id;
      row.innerHTML = '<span class="svc-name"><span class="svc-icon"></span><b></b></span><span class="svc-target"></span>' +
        '<span class="svc-state"></span><span class="num-cell svc-ping"></span><span class="num-cell svc-up24"></span>' +
        '<span class="num-cell svc-up7"></span><svg class="svc-beats" aria-hidden="true"></svg>';
      $(".svc-name b", row).textContent = svcName(m);
      box.appendChild(row);
    }
    box.dataset.ids = ids;
  }

  let oldest = null;
  for (const m of mons) {
    const row = $(`.svc-row[data-id="${m.id}"]`, box), list = state.beats[m.id] || [], last = lastBeat(list);
    const st = last ? last.status : -1, ex = state.extra[m.id] || {};
    row.classList.toggle("down", st === 0);
    $(".svc-icon", row).innerHTML = ICON[st === 1 ? "good" : st === 0 ? "crit" : st === 2 ? "warn" : "idle"];
    $(".svc-target", row).textContent = (SVC_KIND[m.type] || "HTTP ") + (SVC_TARGET[ex.target] || ex.target || "");
    $(".svc-state", row).textContent = stateText(st, list);
    $(".svc-ping", row).textContent = st === 1 && last ? ms(last.ping) : "–";
    $(".svc-up24", row).textContent = pct(state.uptime24[m.id + "_24"]);
    $(".svc-up7", row).textContent = pct(ex.uptime7d);
    if (list.length) oldest = Math.min(oldest ?? Infinity, kumaTime(list[0].time));

    // 心跳条：每格一次检测，正常为浅绿、异常为实色；格数按宽度取最近 N 次
    const svg = $(".svc-beats", row), w = svg.clientWidth, h = svg.clientHeight;
    if (!w || !h) continue;
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.textContent = "";
    const bw = 3, gap = 2, n = Math.floor((w + gap) / (bw + gap)), shown = list.slice(-n);
    row.dataset.span = shown.length ? kumaTime(shown[0].time) : "";
    shown.forEach((b, i) => {
      const fill = b.status === 1 ? COLOR.good : b.status === 0 ? COLOR.crit : b.status === 2 ? COLOR.warn : COLOR.idle;
      svgEl("rect", { x: w - (shown.length - i) * (bw + gap) + gap, y: 0, width: bw, height: h, rx: 1.5, fill, "fill-opacity": b.status === 1 ? 0.32 : 1 }, svg);
    });
  }
  // 表头写明心跳条覆盖的时间范围，和更新时间
  const firstRow = $(".svc-row", box), spanStart = firstRow && +firstRow.dataset.span;
  $("#svc-window").textContent = spanStart ? "最近 " + since(spanStart).replace(/ \d+ 分$/, "") : "最近心跳";
  $("#svc-updated").textContent = state.kumaAt ? hhmm(state.kumaAt) + " 更新" : "";
}

/* ---------- 设备（路由器） ---------- */

async function pollDevices() {
  try {
    const r = await getJSON("api/devices");
    state.devError = r.error;
    state.devReached = true;
    if (r.at) Object.assign(state, { devices: r.devices, devAt: r.at + (Date.now() - r.now) });
  } catch (e) { state.devError = "中控服务未提供路由器数据（" + e.message + "）"; }
  renderDevices();
}

function ageText(sec) {
  const m = Math.floor((+sec || 0) / 60);
  if (m < 60) return m + " 分";
  const h = Math.floor(m / 60);
  return h < 24 ? h + " 时" : Math.floor(h / 24) + " 天";
}

function renderDevices() {
  const box = $("#dev-list"), devs = state.devices;
  if (!devs) {
    $("#dev-online").textContent = "--";
    box.innerHTML = '<div class="dev-more"></div>';
    $(".dev-more", box).textContent = state.devError || "正在读取路由器…";
    return;
  }
  const list = devs.map(d => ({ ...d, bps: d.down + d.up })).sort((a, b) => b.bps - a.bps || a.name.localeCompare(b.name));
  $("#dev-online").textContent = list.length;
  $("#dev-sub").textContent = "路由器 · " + hhmm(state.devAt) + " 更新";
  const fit = Math.max(1, Math.floor(box.clientHeight / 24));
  const active = list.filter(d => d.bps >= ACTIVE_BPS), idle = list.filter(d => d.bps < ACTIVE_BPS);
  // 放得下就全列；放不下时在用的全列，空闲的折成一行名字
  const shown = list.length <= fit ? list : [...active, ...idle.slice(0, Math.max(0, fit - 1 - active.length))];
  const folded = list.filter(d => !shown.includes(d));
  box.textContent = "";
  for (const d of shown) {
    const row = document.createElement("div");
    row.className = "dev-row" + (d.bps >= ACTIVE_BPS ? " active" : "");
    row.innerHTML = '<span class="dev-name"><i class="dev-dot"></i><b></b></span><span class="dev-link"></span>' +
      '<span class="dev-age num-cell"></span><span class="num-cell"></span><span class="num-cell"></span>';
    const c = row.children;
    $("b", c[0]).textContent = d.name;
    c[1].textContent = d.link; c[2].textContent = ageText(d.onlineSec);
    c[3].textContent = rateText(d.down); c[4].textContent = rateText(d.up);
    box.appendChild(row);
  }
  if (folded.length) {
    const more = document.createElement("div"); more.className = "dev-more";
    more.textContent = `另有 ${folded.length} 台空闲：` + folded.map(d => d.name).join("、");
    box.appendChild(more);
  }
}

/* ---------- 顶栏 ---------- */

function renderSummary(gOk, kOk, warns) {
  const mons = state.monitors, st = m => (lastBeat(state.beats[m.id]) || {}).status;
  const down = mons.filter(m => st(m) === 0), pend = mons.filter(m => st(m) === 2);
  let lv, title, sub;
  if (!state.glancesAt && !state.kumaAt) {
    const waited = Date.now() - bootAt > 20e3;
    lv = waited ? "warn" : "idle";
    title = !waited ? "正在连接…" : state.serverAt ? "NAS 数据无响应" : "连接不上中控服务";
    sub = !waited ? "读取 NAS 与监控数据" : state.serverAt ? "检查 glances 与 uptime-kuma 容器" : "检查 NAS 上 desk-dashboard 容器是否在运行";
  } else if (down.length) {
    const first = Math.min(...down.map(m => downSince(state.beats[m.id])));
    lv = "crit"; title = `${down.length} 项服务离线`; sub = down.map(svcName).join("、") + " · 已离线 " + since(first);
  } else if (!gOk || !kOk) {
    const at = !gOk ? state.glancesAt : state.kumaAt;
    lv = "warn"; title = "数据中断"; sub = (!gOk ? "NAS 性能数据" : "服务监控") + "无响应" + (at ? " · 最后更新 " + hhmm(at) : "");
  } else if (pend.length || warns.length) {
    lv = "warn"; title = "需要留意"; sub = [...pend.map(m => svcName(m) + "重试中"), ...warns].join(" · ");
  } else {
    lv = "good"; title = "一切正常"; sub = `${mons.length} 项服务在线` + (state.latest && state.latest.uptime ? " · NAS 已运行 " + uptimeText(state.latest.uptime) : "");
  }
  const icon = $("#summary-icon");
  if (icon.dataset.lv !== lv) { icon.innerHTML = ICON[lv]; icon.dataset.lv = lv; }
  $("#summary-title").textContent = title;
  $("#summary-sub").textContent = sub;
}

/* ---------- 主循环 ---------- */

const app = $("#app");
const bootAt = Date.now();

function render() {
  const now = Date.now();
  const gOk = state.glancesAt && now - state.glancesAt < 20e3;
  const kOk = state.kumaAt && now - state.kumaAt < 120e3;
  app.dataset.glances = !state.glancesAt ? "loading" : gOk ? "ok" : "stale";
  app.dataset.kuma = !state.kumaAt ? "loading" : kOk ? "ok" : "stale";
  app.dataset.dev = !state.devAt ? "loading" : now - state.devAt < 30e3 ? "ok" : "stale";
  const warns = renderTiles();
  // 路由器数据缺失不能静默：开机 20 秒后仍无数据、或超过 30 秒未更新，都进顶栏「需要留意」
  if ((!state.devAt && now - bootAt > 20e3 && !/未配置/.test(state.devError)) || (state.devAt && now - state.devAt > 30e3)) warns.push("路由器数据不可用");
  for (const c of CHARTS) renderChart(c);
  renderServices();
  renderSummary(gOk, kOk, warns);
}

function tick() {
  const d = new Date();
  $("#clock-time").textContent = hhmm(d);
  $("#clock-date").textContent = `${d.getMonth() + 1}月${d.getDate()}日 星期${"日一二三四五六"[d.getDay()]}`;
}

// 部署时写 version.txt；内容变了就整页刷新。另每天 4 点兜底刷新一次，防长期驻留积累状态
let version = null;
async function checkVersion() {
  try {
    const r = await fetch("version.txt", { cache: "no-store" });
    if (r.ok) {
      const v = (await r.text()).trim();
      if (version === null) version = v;
      else if (v !== version) location.reload();
    }
  } catch (e) {}
  if (new Date().getHours() === 4 && Date.now() - bootAt > 2 * 3600e3) location.reload();
}

(function init() {
  tick(); setInterval(tick, 1000);
  CHARTS.forEach(c => { buildLegend(c); attachHover(c); });
  window.addEventListener("resize", () => { render(); renderDevices(); });
  checkVersion(); setInterval(checkVersion, 60e3);
  pollKuma(); setInterval(pollKuma, KUMA);
  pollState(); setInterval(pollState, POLL);
  pollDevices(); setInterval(pollDevices, POLL);
})();
