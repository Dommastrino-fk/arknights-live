/**
 * 「推演预测 → 实际结算」账本自测（纯本地、无 Electron、无真实录包依赖）：
 *   1. Wilson 区间与 JSONL 去重/追加
 *   2. 实际结算早于推演返回时，prediction 仍先于 outcome 落盘
 *   3. SimService 只冻结开战定稿快照的第一条预测，不记录中间摆位/手动深算
 *   4. 汇总只使用成对样本，待结算与孤立实绩不混入 Brier
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const {
  SimCalibrationLedger,
  readCalibrationEvents,
  summarizeCalibration,
  wilsonInterval,
  SIM_CALIBRATION_PREDICTION,
  SIM_CALIBRATION_OUTCOME,
} = require(path.join(ROOT, 'dist/main/sim-calibration-ledger.js'));
const { SimService } = require(path.join(ROOT, 'dist/main/sim-service.js'));

const MODEL = { appVersion: '0.2.6-test', simVersion: '0.4.2-test', simCommit: 'fde0305e' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-calibration-'));

function prediction(round = 1, overrides = {}) {
  return {
    matchId: 'live:unit-a',
    round,
    seat: 1,
    gameVersion: 'V3_1_1',
    modeId: 'mode_multi_normal',
    mapId: 'act3autochess_m01',
    snapshotDigest: 'a'.repeat(64),
    hasLoadouts: true,
    frozenAt: '2026-12-21T03:00:00.000Z',
    seeds: 10,
    clearCount: 8,
    meanLeaks: 0.4,
    medianLeaks: 0,
    minLeaks: 0,
    maxLeaks: 2,
    diagnosisKind: 'leak',
    simErrors: 0,
    ...overrides,
  };
}

function outcome(round = 1, overrides = {}) {
  return {
    matchId: 'live:unit-a',
    round,
    seat: 1,
    observedAt: '2026-12-21T03:02:00.000Z',
    leaks: 0,
    kills: 12,
    loss: 0,
    ...overrides,
  };
}

try {
  // 1) Wilson + 写入去重 + 重开后仍能识别已写 ID
  {
    const w8 = wilsonInterval(8, 10);
    assert.ok(w8, '8/10 should have Wilson interval');
    assert.ok(Math.abs(w8.low - 0.4902) < 0.0002, `8/10 low got ${w8.low}`);
    assert.ok(Math.abs(w8.high - 0.9433) < 0.0002, `8/10 high got ${w8.high}`);
    assert.deepEqual(
      [wilsonInterval(0, 10).low, wilsonInterval(10, 10).high],
      [0, 1],
      'Wilson boundaries must stay in [0,1]',
    );
    assert.equal(wilsonInterval(0, 0), null);

    const file = path.join(tmp, 'unit.jsonl');
    const ledger = new SimCalibrationLedger(file, MODEL);
    const first = ledger.recordPrediction(prediction());
    assert.equal(first.recorded, true);
    assert.equal(ledger.recordPrediction(prediction({ clearCount: 3, meanLeaks: 9 })).recorded, false, '同一轮只能冻结第一条预测');
    assert.equal(ledger.recordOutcome(outcome()).recorded, true);
    assert.equal(ledger.recordOutcome(outcome({ leaks: 9 })).recorded, false, 'outcome 也必须幂等');

    const reread = readCalibrationEvents(file);
    assert.equal(reread.invalidLines, 0);
    assert.equal(reread.events.length, 2);
    assert.equal(reread.events[0].type, SIM_CALIBRATION_PREDICTION);
    assert.equal(reread.events[0].result.clearCount, 8);
    assert.equal(reread.events[1].type, SIM_CALIBRATION_OUTCOME);
    assert.equal(reread.events[1].predictionId, reread.events[0].predictionId);
    assert.equal(reread.events[1].actual.cleared, true);

    const reopened = new SimCalibrationLedger(file, MODEL);
    assert.equal(reopened.recordPrediction(prediction()).recorded, false, '重新打开后应识别旧记录');
    assert.equal(reopened.recordOutcome(outcome()).recorded, false, '重新打开后应识别旧 outcome');
    assert.equal(reopened.recordPrediction(prediction(14)).recorded, false, 'R14/R15 不在模拟范围，不能记 prediction');
    assert.equal(reopened.recordOutcome(outcome(14)).recorded, false, 'R14/R15 outcome 必须被拒绝');
    console.log('PASS 1: Wilson / prediction 唯一性 / outcome 幂等 / 重开去重');
  }

  // 2) outcome 先到：内存排队，prediction 到时先写 prediction 再补 outcome
  {
    const file = path.join(tmp, 'queued.jsonl');
    const ledger = new SimCalibrationLedger(file, MODEL);
    const early = ledger.recordOutcome(outcome(4, { matchId: 'live:unit-queue', leaks: 2, kills: 8, loss: 0 }));
    assert.equal(early.recorded, false);
    assert.equal(early.queued, true);
    assert.equal(fs.existsSync(file), false, '没有 prediction 之前不写孤立 outcome');

    const after = ledger.recordPrediction(prediction(4, { matchId: 'live:unit-queue' }));
    assert.equal(after.recorded, true);
    assert.equal(after.flushedOutcome, true);
    const { events } = readCalibrationEvents(file);
    assert.deepEqual(events.map((event) => event.type), [SIM_CALIBRATION_PREDICTION, SIM_CALIBRATION_OUTCOME]);
    assert.equal(events[1].actual.cleared, false);
    assert.equal(events[1].actual.leaks, 2);
    console.log('PASS 2: 结算早到排队，prediction 先落盘并补写 outcome');
  }

  // 3) SimService 集成：开战定稿才冻结；中间手动/自动结果不能进账本
  {
    const ledgerFile = path.join(tmp, 'service.jsonl');
    const host = {
      ready: true,
      seq: 0,
      lastJob: null,
      nextId() { return ++this.seq; },
      run(job) { this.lastJob = job; },
      cancel() { this.lastJob = null; },
      dispose() {},
      reply(result, raw) {
        const job = this.lastJob;
        this.lastJob = null;
        assert.ok(job, 'fake host should have a pending job');
        job.result(result, raw);
      },
    };
    const svc = new SimService({
      hostScript: path.join(ROOT, 'scripts', 'sim-worker-host.mjs'),
      spRoot: path.join(ROOT, 'vendor', 'stronghold-sim'),
      prefsFile: path.join(tmp, 'prefs.json'),
      sharedHost: host,
      calibration: { file: ledgerFile, model: MODEL },
      writePrefs: false,
      onChange: () => {},
    });

    const makeSnap = (round, overrides = {}) => ({
      gameVersion: 'V3_1_1',
      modeId: 'mode_multi_normal',
      mapId: 'act3autochess_m01',
      round,
      currentRound: round,
      isFutureWave: false,
      phase: 'battle',
      seat: 1,
      isSelf: true,
      hasLoadouts: true,
      funds: 20,
      shopLevel: 3,
      looseItems: 0,
      board: [],
      bench: [],
      summons: [],
      bonds: [],
      bandId: 'band_bldsk',
      commandEffectId: null,
      matchBands: ['band_bldsk'],
      teammateBands: [],
      teammateDeckCarriers: [],
      bounties: [],
      extraEnemies: [],
      hasExtraEnemiesSync: true,
      pickedBuffChoices: [],
      cmdUses: [],
      roundStats: { refreshes: 0, buys: 0, sells: 0, spent: 0, gainedChess: 0, arts: 0 },
      waveActions: [{ id: 'enemy_test', count: 1, index: 0 }],
      actualBattle: null,
      ...overrides,
    });
    const makeResult = (round, overrides = {}) => ({
      round,
      currentRound: round,
      isFutureWave: false,
      seat: 1,
      isSelf: true,
      seeds: 10,
      scheduledCount: 1,
      diagnosis: null,
      bountySummary: null,
      meanLeaks: 0.4,
      medianLeaks: 0,
      minLeaks: 0,
      maxLeaks: 2,
      clearProb: 0.8,
      leakProb: 0.2,
      meanLpr: 0.4,
      meanKills: 10,
      meanTime: 20,
      topLeaked: [],
      layerGains: [],
      unitStats: [],
      assumptions: [],
      errors: 0,
      elapsedMs: 5,
      actualBattle: null,
      ...overrides,
    });
    const makeEngine = (snap) => {
      const view = { round: snap.round, mapId: snap.mapId, phase: 'prep', viewingSeat: null, players: [{ seat: 1, hp: 20 }], battle: null };
      return {
        seatUsed: 1,
        current: view,
        buildSimSnapshot: () => snap,
      };
    };
    const battleView = (snap, battle = null) => ({
      round: snap.round,
      mapId: snap.mapId,
      phase: 'battle',
      viewingSeat: null,
      players: [{ seat: 1, hp: 20 }],
      battle,
    });

    // 3a) 普通自动推演（没有开战定稿标记）不记账。
    svc.setCalibrationMatchId('live:match-a');
    const snap1 = makeSnap(1);
    const eng1 = makeEngine(snap1);
    svc.runManual(eng1, { seeds: 10, force: true });
    host.reply(makeResult(1));
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 0, '休整期中间预测不得成为校准样本');

    // 3b) 开战定稿触发第一条结果：只记 prediction，不提前造 outcome。
    svc.reset();
    svc.setCalibrationMatchId('live:match-a');
    svc.noteBattleStart(eng1);
    svc.onEngineUpdate(eng1, battleView(snap1), { listening: true, playing: false });
    assert.ok(host.lastJob, 'battle-start simulation should be dispatched');
    host.reply(makeResult(1, { diagnosis: { summary: '漏怪', details: ['x'], kind: 'leak' } }));

    let { events } = readCalibrationEvents(ledgerFile);
    assert.equal(events.length, 1);
    let p = events[0];
    assert.equal(p.type, SIM_CALIBRATION_PREDICTION);
    assert.equal(p.matchId, 'live:match-a');
    assert.equal(p.round, 1);
    assert.equal(p.result.seeds, 10);
    assert.equal(p.result.clearCount, 8);
    assert.equal(p.result.clearProbability, 0.8);
    assert.equal(p.result.simErrors, 0);
    assert.equal(p.result.wilson95.low, 0.4902);
    assert.equal(p.result.diagnosisKind, 'leak');
    assert.equal(p.model.simCommit, 'fde0305e');
    assert.match(p.snapshotDigest, /^[0-9a-f]{64}$/);
    assert.equal(p.hasLoadouts, true);

    // 相同的已就绪状态再广播不会产生第二条 prediction。
    svc.onEngineUpdate(eng1, battleView(snap1), { listening: true, playing: false });
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 1, '重复广播不得增加样本');

    // 实际结算到来 → 只追加一条 outcome 并关联同一 predictionId。
    svc.recordBattleResult(1, { kills: 11, leaks: 1, loss: 0 });
    svc.recordBattleResult(1, { kills: 11, leaks: 1, loss: 0 });
    ({ events } = readCalibrationEvents(ledgerFile));
    assert.equal(events.length, 2);
    assert.equal(events[1].type, SIM_CALIBRATION_OUTCOME);
    assert.equal(events[1].predictionId, p.predictionId);
    assert.equal(events[1].actual.cleared, false);
    assert.equal(events[1].actual.leaks, 1);

    // 3c) 新一轮：先到结算，后到 prediction —— 文件顺序仍是 prediction → outcome。
    svc.reset();
    svc.setCalibrationMatchId('live:match-b');
    const snap2 = makeSnap(2, { funds: 30 });
    const eng2 = makeEngine(snap2);
    svc.noteBattleStart(eng2);
    svc.recordBattleResult(2, { kills: 9, leaks: 0, loss: 0 });
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 2, 'prediction 未到时先排队，不写孤立 outcome');
    svc.onEngineUpdate(eng2, battleView(snap2), { listening: true, playing: false });
    host.reply(makeResult(2, { clearProb: 0.5, meanLeaks: 1 }));
    ({ events } = readCalibrationEvents(ledgerFile));
    assert.equal(events.length, 4);
    assert.equal(events[2].type, SIM_CALIBRATION_PREDICTION);
    assert.equal(events[2].result.clearCount, 5);
    assert.equal(events[3].type, SIM_CALIBRATION_OUTCOME);
    assert.equal(events[3].predictionId, events[2].predictionId);
    assert.equal(events[3].actual.cleared, true);

    // 3d) 只结算一次；之后手动重算不再是“赛前”预测，不能改写结果。
    svc.runManual(eng2, { seeds: 10, force: true });
    host.reply(makeResult(2, { clearProb: 0.9 }));
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 4);

    // 3e) 真实自动链路常见的缓存路径：开战定稿的签名命中了休整期已算好的缓存。
    // emitCached 也必须把这份定稿预测记一次，不能漏掉。
    svc.reset();
    svc.setCalibrationMatchId('live:match-cache');
    const snap3 = makeSnap(3, { funds: 41 });
    const eng3 = makeEngine(snap3);
    svc.runManual(eng3, { seeds: 10, force: true });
    host.reply(makeResult(3));
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 4, '休整期缓存本身还不算校准样本');
    svc.noteBattleStart(eng3);
    const seqBeforeCacheHit = host.seq;
    svc.onEngineUpdate(eng3, battleView(snap3), { listening: true, playing: false });
    assert.equal(host.seq, seqBeforeCacheHit, '开战定稿应直接复用休整期缓存，不再派发新任务');
    ({ events } = readCalibrationEvents(ledgerFile));
    assert.equal(events.length, 5);
    assert.equal(events[4].type, SIM_CALIBRATION_PREDICTION);
    assert.equal(events[4].round, 3);
    svc.recordBattleResult(3, { kills: 8, leaks: 2, loss: 0 });
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 6);

    const summary = summarizeCalibration(readCalibrationEvents(ledgerFile).events);
    assert.equal(summary.predictions, 3);
    assert.equal(summary.paired, 3);
    assert.equal(summary.pending, 0);
    assert.equal(summary.matches, 3);
    assert.equal(summary.cleared, 1);
    assert.equal(summary.observedClearRate, 1 / 3);
    assert.ok(Math.abs(summary.brierScore - 0.51) < 1e-9, `brier got ${summary.brierScore}`);
    assert.ok(Math.abs(summary.meanPredictedClearProbability - 0.7) < 1e-9);
    assert.equal(summary.bins.find((bin) => bin.label === '80–100%').predictions, 2);
    assert.equal(summary.bins.find((bin) => bin.label === '40–60%').predictions, 1);
    assert.ok(summary.observedWilson95.low < 1 / 3 && summary.observedWilson95.high > 1 / 3);

    // 4) 报告脚本既能机读，也能给出样本量提示。
    const reportScript = path.join(ROOT, 'scripts', 'sim-calibration-report.mjs');
    const reportJson = spawnSync(process.execPath, [reportScript, '--json', '--file', ledgerFile], { encoding: 'utf8' });
    assert.equal(reportJson.status, 0, reportJson.stderr);
    const parsedReport = JSON.parse(reportJson.stdout);
    assert.equal(parsedReport.paired, 3);
    assert.equal(parsedReport.invalidLines, 0);
    assert.equal(parsedReport.brierScore, 0.51);
    const reportText = spawnSync(process.execPath, [reportScript, '--file', ledgerFile], { encoding: 'utf8' });
    assert.equal(reportText.status, 0, reportText.stderr);
    assert.match(reportText.stdout, /样本量提示/);
    assert.match(reportText.stdout, /预测区间/);

    // 3f) 定稿签名不一致（例如旧阵容结果迟到）不能入账；一致时即使缓存命中也能记。
    svc.reset();
    svc.setCalibrationMatchId('live:match-sig');
    const snapSigA = makeSnap(4, { funds: 1 });
    const snapSigB = makeSnap(4, { funds: 2 });
    const engSigA = makeEngine(snapSigA);
    const engSigB = makeEngine(snapSigB);
    svc.noteBattleStart(engSigA);
    svc.runManual(engSigB, { seeds: 10, force: true });
    host.reply(makeResult(4));
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 6, '定稿签名不匹配的结果不得成为校准预测');
    svc.noteBattleStart(engSigB);
    svc.onEngineUpdate(engSigB, battleView(snapSigB), { listening: true, playing: false });
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 7, '签名一致的开战缓存命中应入账');
    assert.equal(readCalibrationEvents(ledgerFile).events[6].hasLoadouts, true);

    // 3g) 定稿推演失败后清掉 pending，战中/战后手动重试不能顶替。
    svc.reset();
    svc.setCalibrationMatchId('live:match-fail');
    const snapFail = makeSnap(5, { funds: 3 });
    const engFail = makeEngine(snapFail);
    svc.noteBattleStart(engFail);
    svc.onEngineUpdate(engFail, battleView(snapFail), { listening: true, playing: false });
    assert.ok(host.lastJob, 'failed-calibration case should dispatch');
    const failedJob = host.lastJob;
    host.lastJob = null;
    failedJob.error('boom');
    svc.runManual(engFail, { seeds: 10, force: true });
    host.reply(makeResult(5));
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 7, '定稿失败后的手动重试不得入账');

    // 3h) 切回合清掉上一轮 pending。
    svc.reset();
    svc.setCalibrationMatchId('live:match-switch');
    const snapOld = makeSnap(6, { funds: 4 });
    const engOld = makeEngine(snapOld);
    svc.noteBattleStart(engOld);
    svc.onEngineUpdate(engOld, { ...battleView(snapOld), round: 7 }, { listening: true, playing: false });
    assert.equal(svc.pendingCalibration, null, '切回合后上一轮 pending 必须清空');
    assert.equal(readCalibrationEvents(ledgerFile).events.length, 7, '切回合后旧定稿不得入账');

    svc.dispose();
    console.log('PASS 3: SimService 定稿快照才冻结；out-of-order 绑定；汇总只取成对样本');
    console.log('PASS 4: 校准报告脚本的 JSON 与文本输出');
  }

  console.log(`ALL PASS (${path.basename(tmp)})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
