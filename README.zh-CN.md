<p align="center">
  <img src="docs/purefront-mark.svg" alt="极简战线 · PureFront" width="72" height="72" />
</p>

<h1 align="center">极简战线 · PureFront</h1>

<p align="center">
  <strong>极简实时像素领土策略 · 空间兵力流战斗内核</strong>
</p>

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/Language-English-182738?style=for-the-badge" alt="English" /></a>
  <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/%E8%AF%AD%E8%A8%80-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-1fa7f0?style=for-the-badge" alt="简体中文" /></a>
</p>

<p align="center">
  <a href="https://purefront.thoughtlink.co"><img src="https://img.shields.io/badge/%E2%96%B6%20%E5%9C%A8%E7%BA%BF%E7%9B%B4%E7%8E%A9-purefront.thoughtlink.co-1fa7f0?style=for-the-badge" alt="在线试玩 PureFront" /></a>
  <a href="https://poqlin.itch.io/purefront"><img src="https://img.shields.io/badge/itch.io-poqlin.itch.io%2Fpurefront-fa5c5c?style=for-the-badge&logo=itchdotio&logoColor=white" alt="itch.io 在线试玩" /></a>
</p>

<p align="center">
  基于 <a href="https://github.com/openfrontio/OpenFrontIO">OpenFrontIO</a> 深度魔改的非官方极简分支：去掉繁杂建筑、核弹与外交面板，专注纯粹的像素领土博弈，并重写了一套真正的<strong>空间兵力流战斗内核</strong>——让兵力像流体一样连片集结、引力突破、断流围剿与整块吞并。
</p>

> **归档说明：** 本仓库作为 **PureFront V1 公开原型归档版** 封存，不再推送新代码；最新在线版本请直接访问 [purefront.thoughtlink.co](https://purefront.thoughtlink.co)。

---

## 核心玩法改动

| 机制 | 说明 |
|---|---|
| **空间兵力流（`FlowV3`）** | 兵力真实分布在地图每一片领土上，不再全图瞬间共享；切断敌军陆路连接即自然断流，局部多打少立竿见影。 |
| **单击连片集结** | 单击自家领土即可抽兵重兵把守，附近多次点击通过连续场平滑融合为整片防线，呈现清晰的 **4×4 正交盾格** 视觉提示。 |
| **引力集中突破（`0%–100%`）** | 自由调节进攻集中度：`0%` 均匀平推，调高至 `100%` 产生引力聚拢，精准单点撕开口子或双翼合围。 |
| **断流虚弱 & 360° 吞并** | 切断敌军陆路后，孤立区域按相对我方强弱呈现 **45° 发白斜纹** 虚弱提示；360° 完全围死且兵力充足时瞬间整块吞并。 |
| **纯静态零后端 + 实时双语** | 内置 16 张精选地图，首页与局内设置均支持 `中 / EN` 无刷新秒切；全部逻辑在浏览器本地 Web Worker 运行，无需任何后端服务器。 |

---

## 操作速查

| 操作 | 按键 / 鼠标 |
|---|---|
| 扩张空地 / 进攻接壤敌方 | **左键单击** 目标领土 |
| 集结重兵防线（多次点击自动连片） | **左键单击** 自家领土 |
| 调节下次出兵比例 | **`Shift` + 滚轮** |
| 调节进攻集中度（每格 `20%`） | **`Ctrl` + 滚轮** |
| 暂停 / 调节对局倍速 | **`空格`** / **`,` `.`** |
| 缩放与平移地图 | **滚轮** / **按住拖动** |

---

## 本地运行与纯静态打包

运行环境需要 **Node.js 24**（`npm >= 12`）。

```bash
# 安装依赖
npm run inst

# 启动本地开发服务（http://localhost:9000/）
npm run start:client

# 打纯静态生产包（dist-purefront/，约 74 MB、575 个文件、零后端）
# 可直接部署到 Cloudflare Pages / Vercel
npm run build:purefront

# 一键构建并打出 itch.io HTML5 直玩 zip 包（dist-purefront-itch.zip，约 23 MB）
npm run build:itch
```

重写的空间兵力流战斗内核源码位于 [`packages/engine/src/flow/`](packages/engine/src/flow/)。

---

## 致谢与开源协议

- **PureFront（极简战线）** 是基于 [OpenFrontIO](https://github.com/openfrontio/OpenFrontIO) 的**非官方独立衍生作品**，与 OpenFront Inc. 无任何官方关联或背书。
- **源代码**：遵循 **GNU AGPL v3.0** 协议（完整保留上游第 7 条署名条款），详见 [`LICENSE`](LICENSE) 与 [`LICENSING.md`](LICENSING.md)。
- **开放素材（`/resources`）**：遵循 **Creative Commons BY-SA 4.0** 协议，详见 [`LICENSE-ASSETS`](LICENSE-ASSETS)。
- **已剥离闭源专有资产**：原仓库 `proprietary/` 目录下的专有 Logo、字体与音轨已全部移除，不会进入本仓库或 `dist-purefront/` 构建产物。
