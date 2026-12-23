# 推演校准账本（最小闭环）

目标：不先攒「大数据」，让正常打的对局自动留下一对可验证的记录——**战斗开始前定稿阵容的第一次推演预测**，以及**这一回合的真实结算**。它只做记录与描述统计，不改推演算法、不改现有 UI。

## 已实现

- `src/main/sim-calibration-ledger.ts`：追加式 JSONL 账本、幂等去重、Wilson 95% 区间与只针对成对样本的汇总。
- `src/main/sim-service.ts`：在实时监听链路接入冻结与结算回调；回放实例不传账本，因此回放、未来回合预演、队友视角和手动深算不会污染校准样本。
- `src/main/main.ts`：仅给实时 `SimService` 配置账本；`match-start` 时用本次对局 `stamp` 绑定 `matchId`（`live:<stamp>`）。
- `scripts/sim-calibration-report.mjs`：读取账本，输出预测数、已配对回合数、实际通关率、Brier、相对基线的 Brier skill 和按 20 个百分点分箱的描述统计。
- `scripts/test-sim-calibration-ledger.mjs`：不依赖真实录包或 Electron 的单元 + `SimService` 集成测试。

## 记录口径

1. 监听会话进入 `battle` 时，`noteBattleStart()` 抓取开战定稿快照，并记下冻结时间、快照 SHA-256 摘要和版本信息。
2. 只有这份定稿快照对应的**第一条**推演结果会写一条 `sim-calibration/prediction`。同回合摆位时的自动刷新、缓存重发、手动重算和最后结算后的深算都不会成为新样本。
3. 真实结算从 `recordBattleResult()` / `onEngineUpdate()` 进入，写一条 `sim-calibration/outcome`，与 prediction 共用确定性的 `predictionId`（`matchId + 回合 + 座位` 的 SHA-256 截断）。
4. 若结算比推演结果先到：内存里先排队，等 prediction 落盘后再按 **prediction → outcome** 的顺序追加。文件里不写孤立 outcome。
5. `cleared = (leaks === 0)`，与现有 `clearProb` 的口径一致。记录的 `clearCount / seeds` 是模型在若干伪随机种子下的比例，**不是现实世界的真实通过率**。

`matchId` 只含捕获时间戳；`snapshotDigest` 是状态摘要；不写昵称、UID、账号或原始录包。账本默认只在本机，`.gitignore` 已加入 `sim-calibration*.jsonl`。

## 启用方式与存储位置

账本**默认关闭，不创建也不写入文件**。仅在显式设置以下环境变量之一时，实时 `SimService` 才启用记录：

- `AK_SIM_CALIBRATION=1`：启用，写到默认路径。打包/发行态为 `<userData>/sim-calibration.jsonl`（通常 `%APPDATA%\arknights-live\sim-calibration.jsonl`），开发态为 `<repo>/sim-calibration.jsonl`。
- `AK_SIM_CALIBRATION_FILE=<path>`：启用并写到指定路径（优先于 `AK_SIM_CALIBRATION=1`）。

回放实例始终不挂账本。查看已有账本可使用 `--file`，不会改变记录开关。

每条 prediction 的主要字段：

```json
{
  "type": "sim-calibration/prediction",
  "schemaVersion": 1,
  "predictionId": "p_<stable-id>",
  "matchId": "live:<stamp>",
  "round": 3,
  "seat": 1,
  "recordedAt": "ISO-8601",
  "frozenAt": "ISO-8601（开战抓快照时）",
  "gameVersion": "V3_1_1",
  "modeId": "mode_multi_normal",
  "mapId": "...",
  "snapshotDigest": "<64 hex>",
  "hasLoadouts": true,
  "model": { "appVersion": "0.2.6", "simVersion": "0.4.2", "simCommit": "fde0305e" },
  "result": {
    "seeds": 10,
    "clearCount": 8,
    "clearProbability": 0.8,
    "wilson95": { "method": "wilson", "level": 0.95, "low": 0.4902, "high": 0.9433 },
    "meanLeaks": 0.4,
    "medianLeaks": 0,
    "minLeaks": 0,
    "maxLeaks": 2,
    "diagnosisKind": "leak",
    "simErrors": 0
  }
}
```

对应的 outcome 是 `sim-calibration/outcome`，含同一 `predictionId`、`observedAt/recordedAt` 和 `actual: { cleared, leaks, kills, loss }`。

## 运行与查看

```powershell
# 只编译主进程 TS 并运行账本测试（无需 Electron / 真实录包）
npm run test:sim-calibration

# 全量构建
npm run build

# 读取账本；默认会尝试源码根目录和 %APPDATA%/arknights-live
npm run sim:calibration -- --file D:\path\to\sim-calibration.jsonl
npm run sim:calibration -- --json --file D:\path\to\sim-calibration.jsonl
```

## 当前样本门槛

- **1 条成对样本**：验证管线；本账本的自动测试已用合成样本验证。
- **30 条**：看明显异常案例，不做正式校准结论。
- **至少约 60 条独立回合**：第一次粗略校准的起点。报告在这种样本下会显示「流程验证/错题排查阶段」提示；60 条也仍然很粗。
- 一条样本 = 回合，不是一次自动刷新、不是一张截图；同一局的回合相关，结论先只适用于当前版本与当前打法。**0 条真实样本时，不报告准确率结论。**
