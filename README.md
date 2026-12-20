<p align="center">
  <img src="docs/purefront-mark.svg" alt="PureFront · 极简战线" width="72" height="72" />
</p>

<h1 align="center">PureFront · 极简战线</h1>

<p align="center">
  <strong>极简实时像素领土策略 · Minimalist Spatial-Flow Territory Strategy</strong>
</p>

<p align="center">
  基于 <a href="https://github.com/openfrontio/OpenFrontIO">OpenFrontIO</a> 深度魔改的纯前端极简分支：去掉繁杂建筑/核弹/外交外设，重写了一套真正的<strong>空间兵力流战斗内核</strong>，让兵力像流体一样集结、合围、断流与吞并。
</p>

<p align="center">
  An unofficial minimalist fork of <a href="https://github.com/openfrontio/OpenFrontIO">OpenFrontIO</a> featuring a rewritten <strong>spatial troop-flow combat engine</strong> — click to rally continuous defensive ridges, focus breakthroughs, sever supply lines, and swallow 360° encircled pockets.
</p>

---

## 核心玩法改动 / What's Different

| 机制 / Mechanic | 说明（中文） | Description (EN) |
|---|---|---|
| **空间兵力流 (`FlowV3`)** | 兵力真实分布在地图上，不再全图共享；陆路被切断即自然断流，局部多打少立竿见影。 | Troops live spatially on the map instead of a global pool; severing land links cuts off reinforcements immediately. |
| **单击连片集结** | 单击自家领土即可集结重兵，多点点击通过连续场平滑融合为整片防线，带 **4×4 正交盾格** 视觉提示。 | Single-click own land to rally; nearby clicks fuse seamlessly into a continuous fortified ridge rendered with a crisp **4×4 orthogonal shield grid**. |
| **引力集中突破** | 自由调节 `0%–100%` 集中度：低集中均匀平推，高集中产生引力聚拢，精准撕开口子或双翼绕后。 | Tune attack focus (`0%–100%`) from even frontline sweeps to sharp gravity-pulled breakthroughs and two-wing pincers. |
| **断流虚弱 & 360° 吞并** | 切断敌军陆路后孤立区呈现 **45° 发白斜纹** 虚弱提示；360° 完全围死且兵力充足时瞬间整块吞并。 | Cut-off enemy pockets display subtle **45° pale diagonal hatching** relative to your strength; fully enclosing a pocket 360° with enough troops swallows it whole. |
| **纯静态零后端 + 双语** | 16 张精选地图 + 中英文一键免刷新秒切（首页 & 局内），纯浏览器本地 Worker 运行，开箱即玩。 | 16 curated maps, instant `中 / EN` switching (home & in-game), 100% client-side Web Worker execution with zero backend required. |

---

## 操作速查 / Controls

- **左键点空地 / 敌方** (`Click`): 扩张空地或进攻敌方领土
- **单击自家领土** (`Click own land`): 集结重兵防线（多点自动连片）
- **`Shift + 滚轮`** (`Shift + Wheel`): 调节下次出兵比例
- **`Ctrl + 滚轮`** (`Ctrl + Wheel`): 调节进攻集中度（每格 20%）
- **`空格 / , .`** (`Space / , .`): 暂停与调节对局倍速
- **滚轮 / 拖动** (`Wheel / Drag`): 缩放与平移地图

---

## 本地运行与纯静态打包 / Development & Static Build

Requires Node.js 24 (`npm >= 12`).

```bash
# Install exact dependencies / 安装依赖
npm run inst

# Local dev server (http://localhost:9000/) / 本地开发
npm run start:client

# Pure-static production bundle (dist-purefront/, ~74 MB, 575 files, zero backend)
# 打纯静态发布包（可直接拖入 Cloudflare Pages / Vercel）
npm run build:purefront

# Build + package POSIX zip for itch.io HTML5 embed (dist-purefront-itch.zip, ~23 MB)
# 一键打出 itch.io HTML5 直玩 zip 包
npm run build:itch
```

Core spatial-flow engine source lives in [`packages/engine/src/flow/`](packages/engine/src/flow/).

---

## 致谢与协议 / Credits & Licensing

- **PureFront** is an **unofficial, independent derivative work** based on [OpenFrontIO](https://github.com/openfrontio/OpenFrontIO) and is not affiliated with or endorsed by OpenFront Inc.
- **Source Code**: Licensed under **GNU AGPL v3.0** (with upstream Section 7 attribution terms preserved) — see [`LICENSE`](LICENSE) and [`LICENSING.md`](LICENSING.md).
- **Open Assets (`/resources`)**: Licensed under **Creative Commons BY-SA 4.0** — see [`LICENSE-ASSETS`](LICENSE-ASSETS).
- **Proprietary Assets Excluded**: All upstream `proprietary/` files (OpenFront logos, fonts, and music tracks) have been removed from this repository and are never included in `dist-purefront/` builds.
