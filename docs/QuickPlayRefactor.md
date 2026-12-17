# 快速对局工程重构与回归记录

基线是 `4288fb3`，包括当时工作区已有的玩法、局域网和资源变动。对照以这份工作区为准。分支 `codex/quick-play-architecture`，原 `main` 停在 `cf23f4e`。本轮未发布、未推送，未提交 `.openfront-local` 文件。

## 提交顺序

| 阶段 | 提交           | 改动                                                  | 当步通过的测试数 |
| ---- | -------------- | ----------------------------------------------------- | ---------------: |
| 0    | `4288fb3`      | 先冻结原有 252 个文件的工作区，作为回滚点             |            1,373 |
| 0    | `241199f`      | 固定 10 种战况的逐回合数据，增加 `npm run test:quick` |              637 |
| 1    | `c9d36b3`      | 抽离兵力守恒账本、驻防切换、陆地遍历和密度编码        |              637 |
| 1    | `fb5ceba`      | 抽离战线、节奏、占地结算与快照定义                    |              637 |
| 2    | `95aae18`      | 按回合读取集中度，配置保留旧读写入口                  |         640 + 24 |
| 2    | `df9148e`      | 分开发令、逐回合推进和战斗结算                        |              735 |
| 3    | `35f1765`      | 抽离长按手势，注入对话框状态，过滤键位时保留原配置    |              277 |
| 3    | `1b17687`      | 统一模式能力，抽离地面命令与 HUD 状态                 |              590 |
| 4    | 本记录所在提交 | 补齐指针到发令的联测，以及旧版存档与续局校验          |            7,325 |

各阶段均已运行完整类型检查和本地生产构建。表内测试组有重叠，不能相加。初始 WIP 根据要求先提交、再验证。

## 模块边界

源码行数含空行和注释，按 Git 基线与最终工作树统计。

| 文件                | 原行数 | 现行数 | 职责                                 |
| ------------------- | -----: | -----: | ------------------------------------ |
| QuickTroopFlow.ts   |  1,480 |    248 | 对外调用、回合顺序、快照与恢复       |
| GuardField.ts       |    290 |    290 | 保留涂抹、衰减和重分布               |
| AttackExecution.ts  |    950 |    771 | 攻击生命周期、扣费、结算与旧快照迁移 |
| EngineConfig.ts     |    906 |    913 | 规则和兼容访问器，战斗公式不变       |
| InputHandler.ts     |  1,758 |  1,693 | 键盘、指针与事件分发                 |
| ClientGameRunner.ts |  1,808 |  1,761 | 客户端启动和对局协调                 |
| ControlPanel.ts     |  1,050 |    966 | 原有控件与渲染                       |

- 兵力只由 `QuickMassField`（274 行）记账。`QuickDefenseOrders`（191）按玩家管理 `QuickRallies`（347）和原 `GuardField`。第一次有效涂抹停止该玩家的旧集结。驻防存续期间再单击按原来的脉冲处理。
- `QuickFrontTracker`（354）管理战线合并和碰撞，保留同一处的几何计算。`QuickPaceRegistry`（180）管理节奏实例。`QuickOccupation`（130）管理占地和包围结算消息。`QuickLandTraversal`（124）复用遍历缓冲区。`QuickDensityView`（40）只处理脏标记与显示编码。
- `QuickTroopFlowSchema`（41）从原路径继续导出，原字段名、顺序、可选项不变。`QuickPlayRuntimeState`（20）由游戏直接持有。正常新局和恢复各自构造配置。为兼容旧调用，刻意复用同一配置对象的两个游戏也会共享输入。兼容入口支持读写和赋 `undefined`，已由实例字段变成原型访问器，枚举或 `delete` 的语义不同，未见游戏代码依赖这两种用法。
- `AttackOrders`（124）处理发令、调兵和接敌。`AttackAdvance`（241）每条指令每回合创建一次，集中处理队列、荒野推进与时间预算。
- `PointerHold`（115）管理长按和笔画，`UIState` 提供实时弹窗状态。`ModeCapabilities`（29）描述模式能力，观战、回放和本地权限仍独立判断。`GroundOrders`（85）处理地块检查与发令。`QuickPlayHudModel`（108）保存占地、包围和集结提示的状态。

## 验收与复跑

使用 Node 24.24.0 和本机已有的 npm 10.9.0，未安装或更新依赖。仓库要求 npm 12.1 至 13 之前的版本，本次验证沿用了本机版本。以下命令在仓库根目录执行。

```powershell
npm run typecheck
npm run test:quick
npm run build-prod
```

- `test:quick` 覆盖 25 个文件、644 项。固定对照位于 [QuickBaseline](../tests/QuickBaseline.test.ts) 和 [QuickRuntime](../tests/QuickRuntime.test.ts)。不要用更新快照来放行重构。
- 完整类型检查覆盖 7 个 TypeScript 项目。扩展回归覆盖 495 个测试文件，7,325 项通过。唯一跳过的是显式设置 `UPDATE_SNAPSHOT_FIXTURES` 才会写入样本的维护任务。33 个改动的 TypeScript 文件通过 oxfmt 和 oxlint。生产构建在本地执行，源码路径和内容参与 `core-version` 哈希，哈希会随重构变化。
- 下面的扩展回归包含所有客户端、核心、快局、攻击、相关模式及局域网测试。未运行部署、发布或外部平台流程。

<details>
<summary>复跑扩展回归（PowerShell）</summary>

```powershell
$filters = @'
tests/Quick tests/LayerBoundaries.test.ts tests/server/Lan tests/Attack
tests/TerritoryCapture tests/Nation tests/EngineConfig.test.ts tests/zbin tests/Boat
tests/GameRightSidebar tests/Aftergame tests/Disconn tests/Tribe tests/Tile tests/Focus
tests/Player tests/AutoUpgrade.test.ts tests/DoomsdayClockExecution.test.ts
tests/FindAndUpgradeNearestBuilding.test.ts tests/GameLeftSidebar.test.ts
tests/GameModeSelectorRestart.test.ts tests/ImpassableTerrain.test.ts
tests/NeighborIteration.test.ts tests/nukes/NukeMotionPlan.test.ts tests/NukeSpeed.test.ts
tests/PackedPlayerUpdates.test.ts tests/StatsAlliances.test.ts
tests/TradeTrainGolden.test.ts tests/TradeTrainScenarios.test.ts
tests/UnitMemoInvalidation.test.ts tests/server/Singleplayer tests/Map tests/Ai
tests/Warship tests/Config tests/client/ tests/ClientUtils.test.ts
tests/ClientVersionSchemas.test.ts tests/Bot tests/Allianc tests/InputHandler tests/core
'@ -split '\s+'
node ./node_modules/vitest/vitest.mjs run --maxWorkers=4 --silent=true @filters
```

</details>

### 新旧版本对照

额外从 Git 读取 `4288fb3` 的源码，在内存中加载两套引擎，逐回合比较完整编码存档和客户端更新（含兵力密度与地块变化，排除运行耗时）。不替换工作区。相同指令下未发现新旧差异，置信度高。

- 15 个固定场景，492 回合。每个场景交换存档，两个方向均成功重新编码。交叉读档后再比 283 回合。另跑 8 组固定种子（917、6871、8000、13833、377150、915002、24024、5432），613 条指令、640 回合的新旧结果一致。
- 使用 `quickBoard` 的 200 × 200 平原，各方显示兵力 20,000，关闭补兵与自主决策。下表只对照同一场景重构前后。格数为进攻方在初始 20,000 格以外新增的净面积，派兵回合之后开始计数。

| 场景                             | 第 10 回合，旧 / 新 | 第 25 回合，旧 / 新 |
| -------------------------------- | ------------------: | ------------------: |
| 普通进攻、定向突破、经典模式各自 |           436 / 436 |           831 / 831 |
| 定点驻防受攻                     |           167 / 167 |           388 / 388 |
| 拖画防线受攻                     |           196 / 196 |           462 / 462 |
| 驻防后反攻                       |           467 / 467 |           866 / 866 |
| 分两线进攻                       |           396 / 396 |           839 / 839 |
| 小兵力荒野推进                   |             83 / 83 |           229 / 229 |
| 大兵力荒野，均匀                 |       2,082 / 2,082 |       4,343 / 4,343 |
| 大兵力荒野，定向                 |           183 / 183 |       1,097 / 1,097 |

- 空地和敌占地的封口场景都从 43 格增至 144 格，消耗 1,616 内部兵力单位（显示 161.6）。[指针联测](../tests/client/ClientGameRunnerActions.test.ts) 覆盖点击时锁定集中度、399 毫秒移动 10 像素拖图、400 毫秒布防、100 毫秒采样及松手补末点。另用两版客户端各跑 91 项，包括下述重复初始化探针。
- 比较依据为实际引擎和 jsdom 合成指针事件。未做真人盲测、真实屏幕逐像素或不同设备帧率对照。结果支持已测场景行为等价，不能证明所有输入和环境都完全一致。

## 发现但未修改的基线风险

1. **受攻驻防读档**。旧版和新版均可复现。东侧在 x=103、y=25 至 65 连画 30 回合，西侧再以 100,000 内部单位点 (170,45)。总第 39 回合末保存。第 40 回合两版各自的连续运行与读档分支在 `mass[100]` 上约为 8.29731 和 8.26472。定点驻防也能复现。两版互读结果相同。疑因 `GuardField.lose` 设置的 `eroded` 没有写入存档，次回合重新分布的条件不同。未改格式。
2. **跨岸集结**。隔河地图在 (50,150) 单击集结，20 回合后在 (50,50) 开始涂抹。旧集结数从 1 变为 0，另一岸原点密度约从 27.85 回落到 10.05。切换按整个玩家生效，是否符合设计待定。
3. **起笔失效**。上一笔停在 (30,30)，新起点 (95,150) 在执行前被占领，随后发送到 (90,150) 的 `move` 可能接续旧笔画。中点 (60,90) 密度从 8 变成约 20.76，换成 `resume` 或 `start` 约为 8。
4. **重复初始化面板**。同一面板、同一事件总线执行两次 `init()`，出兵比例从 20% 收到一次 +10 的事件后变成 40%。两版都可复现，仅确认重复初始化路径，未确认正常重开会走到此路径。
5. **工具侧快照引用**。`snapshotGameData()` 未编码的 `mass` 数组与模拟共享内存。后续失地会改写工具暂存的数组。常规 `snapshotGame()` 立即编码，已输出的字节不受此引用影响。

## 许可与资源备忘

`cf23f4e..4288fb3` 之间已删除 `LICENSE`、`LICENSE-ASSETS`、`LICENSING.md`、`CREDITS.md`、`proprietary/LICENSE`、`resources/LICENSE`、`map-generator/assets/LICENSE`。`proprietary/` 仍跟踪 14 个文件，含 1 个字体、8 个图像和 5 个音频。基线之后未变更这些文件，保留给项目负责人决定后续处置。
