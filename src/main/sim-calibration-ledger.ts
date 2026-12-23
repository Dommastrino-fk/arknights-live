import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * 本地「推演预测 → 实际结算」校准账本。
 *
 * 设计约束：
 * - 只记录本机、当前回合、战斗开始前冻结的最终阵容所对应的第一条预测；
 * - 一轮只算一条样本，摆位过程中的自动刷新、手动深算不重复计数；
 * - 事件只追加，不改写历史：prediction 先落盘，实际结算后追加 outcome；
 * - 不保存昵称、UID、对局 ID 或原始录包，仅保存校验所需的摘要和统计。
 *
 * 这里的 clearCount / seeds 只描述「该模型、该组种子」的预测，不代表真实通过率。
 * 真实准确度只能由后续 outcome 校准。
 */

export const SIM_CALIBRATION_SCHEMA_VERSION = 1;
export const SIM_CALIBRATION_PREDICTION = 'sim-calibration/prediction';
export const SIM_CALIBRATION_OUTCOME = 'sim-calibration/outcome';

export interface SimCalibrationModelInfo {
  appVersion: string;
  simVersion: string;
  simCommit: string | null;
}

export interface WilsonInterval {
  method: 'wilson';
  level: number;
  low: number;
  high: number;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/** 二项比例的 Wilson 区间；小样本比正态近似稳，0/0 返回 null。 */
export function wilsonInterval(successes: number, total: number, z = 1.959963984540054): WilsonInterval | null {
  if (!Number.isFinite(successes) || !Number.isFinite(total) || total <= 0 || successes < 0 || successes > total) {
    return null;
  }
  const p = successes / total;
  const z2 = z * z;
  const denominator = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denominator;
  return {
    method: 'wilson',
    level: 0.95,
    low: round4(Math.max(0, center - half)),
    high: round4(Math.min(1, center + half)),
  };
}

export interface SimCalibrationPredictionInput {
  matchId: string;
  round: number;
  seat: number;
  gameVersion: string | null;
  modeId: string | null;
  mapId: string | null;
  snapshotDigest: string;
  hasLoadouts: boolean;
  frozenAt: string;
  seeds: number;
  clearCount: number;
  meanLeaks: number;
  medianLeaks: number;
  minLeaks: number;
  maxLeaks: number;
  diagnosisKind?: string | null;
  simErrors?: number;
}

export interface SimCalibrationPredictionResult {
  seeds: number;
  clearCount: number;
  clearProbability: number;
  wilson95: WilsonInterval | null;
  meanLeaks: number;
  medianLeaks: number;
  minLeaks: number;
  maxLeaks: number;
  diagnosisKind: string | null;
  simErrors: number;
}

export interface SimCalibrationPredictionEvent extends Omit<
  SimCalibrationPredictionInput,
  'diagnosisKind' | 'simErrors' | 'meanLeaks' | 'medianLeaks' | 'minLeaks' | 'maxLeaks' | 'seeds' | 'clearCount'
> {
  type: typeof SIM_CALIBRATION_PREDICTION;
  schemaVersion: typeof SIM_CALIBRATION_SCHEMA_VERSION;
  predictionId: string;
  recordedAt: string;
  model: SimCalibrationModelInfo;
  result: SimCalibrationPredictionResult;
}

export interface SimCalibrationOutcomeInput {
  matchId: string;
  round: number;
  seat: number;
  observedAt: string;
  leaks: number;
  kills: number;
  loss: number;
}

export interface SimCalibrationOutcomeEvent {
  type: typeof SIM_CALIBRATION_OUTCOME;
  schemaVersion: typeof SIM_CALIBRATION_SCHEMA_VERSION;
  predictionId: string;
  matchId: string;
  round: number;
  seat: number;
  observedAt: string;
  recordedAt: string;
  actual: {
    cleared: boolean;
    leaks: number;
    kills: number;
    loss: number;
  };
}

export type SimCalibrationEvent = SimCalibrationPredictionEvent | SimCalibrationOutcomeEvent;

/** 以 matchId + 回合 + 座位生成稳定 ID；同一回合的重复计算会落到同一个 ID。 */
export function calibrationPredictionId(matchId: string, round: number, seat: number): string {
  return 'p_' + crypto
    .createHash('sha256')
    .update(`${matchId}\u0000${round}\u0000${seat}`)
    .digest('hex')
    .slice(0, 24);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function isCalibrationEvent(value: unknown): value is SimCalibrationEvent {
  if (!isObject(value) || value.schemaVersion !== SIM_CALIBRATION_SCHEMA_VERSION) return false;
  if (value.type === SIM_CALIBRATION_PREDICTION) return typeof value.predictionId === 'string';
  if (value.type === SIM_CALIBRATION_OUTCOME) return typeof value.predictionId === 'string';
  return false;
}

export function readCalibrationEvents(filePath: string): { events: SimCalibrationEvent[]; invalidLines: number } {
  if (!fs.existsSync(filePath)) return { events: [], invalidLines: 0 };
  const text = fs.readFileSync(filePath, 'utf8');
  const events: SimCalibrationEvent[] = [];
  let invalidLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isCalibrationEvent(parsed)) events.push(parsed);
      else invalidLines++;
    } catch {
      invalidLines++;
    }
  }
  return { events, invalidLines };
}

export interface SimCalibrationLedgerWriteResult {
  recorded: boolean;
  predictionId: string;
  queued?: boolean;
  flushedOutcome?: boolean;
}

/**
 * 单文件追加式账本。写盘失败不会抛出到推演线程，而是记录在 lastError 中，
 * 让账本本身的问题绝不打断正在进行的游戏与推演。
 */
export class SimCalibrationLedger {
  private readonly predictionIds = new Set<string>();
  private readonly outcomeIds = new Set<string>();
  private readonly queuedOutcomes = new Map<string, SimCalibrationOutcomeEvent>();
  public lastError: string | null = null;

  constructor(readonly filePath: string, readonly model: SimCalibrationModelInfo) {
    try {
      const existing = readCalibrationEvents(filePath);
      for (const event of existing.events) {
        if (event.type === SIM_CALIBRATION_PREDICTION) this.predictionIds.add(event.predictionId);
        else this.outcomeIds.add(event.predictionId);
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  private append(event: SimCalibrationEvent): boolean {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, 'utf8');
      this.lastError = null;
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  recordPrediction(input: SimCalibrationPredictionInput): SimCalibrationLedgerWriteResult {
    const seeds = Math.trunc(Number(input.seeds));
    const clearCount = Math.trunc(Number(input.clearCount));
    const matchId = typeof input.matchId === 'string' ? input.matchId.trim() : '';
    const round = Math.trunc(Number(input.round));
    const seat = Math.trunc(Number(input.seat));
    const predictionId = calibrationPredictionId(matchId, round, seat);
    if (!matchId || !Number.isFinite(seeds) || seeds < 1 || !Number.isFinite(clearCount)
      || clearCount < 0 || clearCount > seeds || !Number.isFinite(round) || round < 1 || round > 13 || !Number.isFinite(seat) || seat < 1) {
      this.lastError = 'invalid prediction payload';
      return { recorded: false, predictionId };
    }
    if (this.predictionIds.has(predictionId)) return { recorded: false, predictionId };

    const event: SimCalibrationPredictionEvent = {
      type: SIM_CALIBRATION_PREDICTION,
      schemaVersion: SIM_CALIBRATION_SCHEMA_VERSION,
      predictionId,
      matchId,
      round,
      seat,
      recordedAt: new Date().toISOString(),
      frozenAt: input.frozenAt,
      gameVersion: input.gameVersion,
      modeId: input.modeId,
      mapId: input.mapId,
      snapshotDigest: input.snapshotDigest,
      hasLoadouts: Boolean(input.hasLoadouts),
      model: { ...this.model },
      result: {
        seeds,
        clearCount,
        clearProbability: clearCount / seeds,
        wilson95: wilsonInterval(clearCount, seeds),
        meanLeaks: Number(input.meanLeaks) || 0,
        medianLeaks: Number(input.medianLeaks) || 0,
        minLeaks: Number(input.minLeaks) || 0,
        maxLeaks: Number(input.maxLeaks) || 0,
        diagnosisKind: input.diagnosisKind ?? null,
        simErrors: Math.max(0, Math.trunc(Number(input.simErrors) || 0)),
      },
    };
    if (!this.append(event)) return { recorded: false, predictionId };
    this.predictionIds.add(predictionId);

    let flushedOutcome = false;
    const queued = this.queuedOutcomes.get(predictionId);
    if (queued) {
      if (this.append(queued)) {
        this.outcomeIds.add(predictionId);
        this.queuedOutcomes.delete(predictionId);
        flushedOutcome = true;
      }
    }
    return { recorded: true, predictionId, flushedOutcome };
  }

  recordOutcome(input: SimCalibrationOutcomeInput): SimCalibrationLedgerWriteResult {
    const matchId = typeof input.matchId === 'string' ? input.matchId.trim() : '';
    const round = Math.trunc(Number(input.round));
    const seat = Math.trunc(Number(input.seat));
    const predictionId = calibrationPredictionId(matchId, round, seat);
    if (!matchId || !Number.isFinite(round) || round < 1 || round > 13 || !Number.isFinite(seat) || seat < 1) {
      this.lastError = 'invalid outcome payload';
      return { recorded: false, predictionId };
    }
    if (this.outcomeIds.has(predictionId)) return { recorded: false, predictionId };

    const leaks = Math.max(0, Math.trunc(Number(input.leaks) || 0));
    const event: SimCalibrationOutcomeEvent = {
      type: SIM_CALIBRATION_OUTCOME,
      schemaVersion: SIM_CALIBRATION_SCHEMA_VERSION,
      predictionId,
      matchId,
      round,
      seat,
      observedAt: input.observedAt,
      recordedAt: new Date().toISOString(),
      actual: {
        cleared: leaks === 0,
        leaks,
        kills: Math.max(0, Math.trunc(Number(input.kills) || 0)),
        loss: Math.trunc(Number(input.loss) || 0),
      },
    };
    if (!this.predictionIds.has(predictionId)) {
      // 结算可能早于推演返回到达；先放内存，等同一轮的 prediction 落盘后再按顺序追加。
      this.queuedOutcomes.set(predictionId, event);
      return { recorded: false, predictionId, queued: true };
    }
    if (!this.append(event)) return { recorded: false, predictionId };
    this.outcomeIds.add(predictionId);
    return { recorded: true, predictionId };
  }
}

export interface SimCalibrationBin {
  label: string;
  lower: number;
  upper: number;
  predictions: number;
  meanPredicted: number | null;
  cleared: number;
  observedRate: number | null;
}

export interface SimCalibrationSummary {
  predictions: number;
  paired: number;
  pending: number;
  orphanOutcomes: number;
  simErrorPredictions: number;
  matches: number;
  meanPredictedClearProbability: number | null;
  cleared: number;
  observedClearRate: number | null;
  observedWilson95: WilsonInterval | null;
  brierScore: number | null;
  baselineBrierScore: number | null;
  brierSkillScore: number | null;
  bins: SimCalibrationBin[];
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function round6(value: number): number {
  return Math.round(value * 1000000) / 1000000;
}

/**
 * 仅汇总已成对的「预测 → 实绩」。样本单位是回合，不是对局，也不是自动刷新次数；
 * 同一局内各回合仍然相关，小样本下不要把 Brier 小数位当作精确结论。
 */
export function summarizeCalibration(events: SimCalibrationEvent[]): SimCalibrationSummary {
  const predictions = new Map<string, SimCalibrationPredictionEvent>();
  const outcomes = new Map<string, SimCalibrationOutcomeEvent>();
  for (const event of events) {
    if (event.type === SIM_CALIBRATION_PREDICTION) {
      if (!predictions.has(event.predictionId)) predictions.set(event.predictionId, event);
    } else if (!outcomes.has(event.predictionId)) {
      outcomes.set(event.predictionId, event);
    }
  }

  const paired: Array<{ prediction: SimCalibrationPredictionEvent; outcome: SimCalibrationOutcomeEvent }> = [];
  for (const [predictionId, prediction] of predictions) {
    const outcome = outcomes.get(predictionId);
    if (outcome) paired.push({ prediction, outcome });
  }
  const orphanOutcomes = [...outcomes.keys()].filter((predictionId) => !predictions.has(predictionId)).length;

  const labels: number[] = paired.map(({ outcome }) => (outcome.actual.cleared ? 1 : 0));
  const probabilities = paired.map(({ prediction }) => prediction.result.clearCount / prediction.result.seeds);
  const meanPredicted = mean(probabilities);
  const cleared = labels.reduce((sum, value) => sum + value, 0);
  const observedRate = paired.length ? cleared / paired.length : null;
  const brierScore = paired.length
    ? probabilities.reduce((sum, probability, index) => sum + (probability - labels[index]) ** 2, 0) / paired.length
    : null;
  const baselineBrierScore = observedRate == null ? null : observedRate * (1 - observedRate);
  const brierSkillScore = brierScore != null && baselineBrierScore != null && baselineBrierScore > 0
    ? 1 - brierScore / baselineBrierScore
    : null;

  const edges = [0, 0.2, 0.4, 0.6, 0.8, 1];
  const bins: SimCalibrationBin[] = [];
  for (let index = 0; index < edges.length - 1; index++) {
    const lower = edges[index];
    const upper = edges[index + 1];
    const inBin = paired.filter(({ prediction }) => {
      const probability = prediction.result.clearCount / prediction.result.seeds;
      return index === edges.length - 2 ? probability >= lower && probability <= upper : probability >= lower && probability < upper;
    });
    const binProbabilities = inBin.map(({ prediction }) => prediction.result.clearCount / prediction.result.seeds);
    const binCleared = inBin.filter(({ outcome }) => outcome.actual.cleared).length;
    bins.push({
      label: `${Math.round(lower * 100)}–${Math.round(upper * 100)}%`,
      lower,
      upper,
      predictions: inBin.length,
      meanPredicted: mean(binProbabilities),
      cleared: binCleared,
      observedRate: inBin.length ? binCleared / inBin.length : null,
    });
  }

  return {
    predictions: predictions.size,
    paired: paired.length,
    pending: [...predictions.keys()].filter((predictionId) => !outcomes.has(predictionId)).length,
    orphanOutcomes,
    simErrorPredictions: [...predictions.values()].filter((prediction) => prediction.result.simErrors > 0).length,
    matches: new Set([...predictions.values()].map((prediction) => prediction.matchId)).size,
    meanPredictedClearProbability: meanPredicted,
    cleared,
    observedClearRate: observedRate,
    observedWilson95: wilsonInterval(cleared, paired.length),
    brierScore: brierScore == null ? null : round6(brierScore),
    baselineBrierScore: baselineBrierScore == null ? null : round6(baselineBrierScore),
    brierSkillScore: brierSkillScore == null ? null : round6(brierSkillScore),
    bins,
  };
}
