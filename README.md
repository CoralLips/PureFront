<p align="center">
  <img src="docs/purefront-mark.svg" alt="PureFront" width="72" height="72" />
</p>

<h1 align="center">PureFront</h1>

<p align="center">
  <strong>Minimalist Spatial-Flow Territory Strategy</strong>
</p>

<p align="center">
  <a href="./README.md"><img src="https://img.shields.io/badge/Language-English-1fa7f0?style=for-the-badge" alt="English" /></a>
  <a href="./README.zh-CN.md"><img src="https://img.shields.io/badge/%E8%AF%AD%E8%A8%80-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-182738?style=for-the-badge" alt="简体中文" /></a>
</p>

<p align="center">
  <a href="https://purefront.thoughtlink.co"><img src="https://img.shields.io/badge/%E2%96%B6%20Play%20Now-purefront.thoughtlink.co-1fa7f0?style=for-the-badge" alt="Play PureFront in Browser" /></a>
  <a href="https://poqlin.itch.io/purefront"><img src="https://img.shields.io/badge/itch.io-poqlin.itch.io%2Fpurefront-fa5c5c?style=for-the-badge&logo=itchdotio&logoColor=white" alt="Play on itch.io" /></a>
</p>

<p align="center">
  An unofficial minimalist fork of <a href="https://github.com/openfrontio/OpenFrontIO">OpenFrontIO</a> stripped down to pure territory strategy — no buildings, nukes, or diplomacy menus — powered by a rewritten <strong>spatial troop-flow combat engine</strong> where armies rally, focus, sever supply lines, and swallow encircled pockets like fluid.
</p>

> **Archive Note:** This repository is frozen as the **V1 public prototype archive** of PureFront. Ongoing development has moved to a separate repository; you can always play the latest live build at [purefront.thoughtlink.co](https://purefront.thoughtlink.co).

---

## What's Different

| Mechanic | How It Works |
|---|---|
| **Spatial Troop Flow (`FlowV3`)** | Troops live physically across your territory instead of a global pool. Cut a rival's land bridge and reinforcements stop flowing immediately — local superiority actually matters. |
| **Seamless Click-to-Rally** | Single-click anywhere inside your territory to fortify a position. Nearby clicks fuse smoothly into a continuous defensive ridge rendered with a crisp **4×4 orthogonal shield grid**. |
| **Gravity-Pulled Focus (`0%–100%`)** | Dial attack focus continuously from `0%` (even frontline sweep) up to `100%` (gravity-pulled spearhead & two-wing pincers that punch straight through weak points). |
| **Cut-Off Weakness & 360° Swallow** | Isolated enemy pockets render subtle **45° pale diagonal hatching** relative to your strength. Fully enclose an enemy pocket 360° with enough troops to swallow it whole in one burst. |
| **100% Client-Side & Bilingual** | 16 curated maps, instant `中 / EN` switching on both the home screen and in-game settings, running entirely inside a local Web Worker with zero backend required. |

---

## Controls

| Action | Input |
|---|---|
| Expand into open land / Attack neighboring rival | **Left-click** target territory |
| Rally & fortify defensive line (multi-clicks merge) | **Single-click** your own territory |
| Adjust next send ratio | **`Shift` + Mouse Wheel** |
| Adjust attack focus (`20%` per step) | **`Ctrl` + Mouse Wheel** |
| Pause / Adjust match speed | **`Space`** / **`,` `.`** |
| Zoom & pan map | **Mouse Wheel** / **Drag** |

---

## Development & Static Build

Requires **Node.js 24** (`npm >= 12`).

```bash
# Install dependencies
npm run inst

# Local dev server (http://localhost:9000/)
npm run start:client

# Pure-static production bundle (dist-purefront/, ~74 MB, 575 files, zero backend)
# Ready to deploy directly to Cloudflare Pages / Vercel
npm run build:purefront

# Build + package POSIX zip for itch.io HTML5 embed (dist-purefront-itch.zip, ~23 MB)
npm run build:itch
```

The rewritten spatial troop-flow combat kernel lives in [`packages/engine/src/flow/`](packages/engine/src/flow/).

---

## Credits & Licensing

- **PureFront** is an **unofficial, independent derivative work** based on [OpenFrontIO](https://github.com/openfrontio/OpenFrontIO) and is not affiliated with or endorsed by OpenFront Inc.
- **Source Code**: Licensed under **GNU AGPL v3.0** (preserving upstream Section 7 attribution terms) — see [`LICENSE`](LICENSE) and [`LICENSING.md`](LICENSING.md).
- **Open Assets (`/resources`)**: Licensed under **Creative Commons BY-SA 4.0** — see [`LICENSE-ASSETS`](LICENSE-ASSETS).
- **Proprietary Assets Excluded**: All upstream `proprietary/` files (OpenFront logos, fonts, and music tracks) have been removed from this repository and are never included in `dist-purefront/` builds.
