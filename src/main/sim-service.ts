import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import type { LiveEngine, SimSnapshot, ViewState } from '../engine/engine';
import type { LogSink } from './logger';
import { SimCalibrationLedger, type SimCalibrationModelInfo } from './sim-calibration-ledger';

export interface SimPreferences {
  enabled: boolean;
  seeds: number;
}

export interface SimLeakedEnemy {
  id: string;
  name: string;
  avgCount: number;
  leakRate: number;
}

export interface SimLayerGain {
  id: string;
  name: string;
  avgLayers: number;
}

export interface SimUnitStat {
  uid: number;
  chessId: string;
  charId: string;
  name: string;
  elite: boolean;
  avgDmg: number;
  dmgShare: number;
  avgKills: number;
  avgHeal: number;
  avgTaken: number;
  endDeadRate: number;
}

export interface SimCapBoostSource {
  kind: 'bondstackmax' | 'extra' | 'command';
  name: string;
  charId: string;
  elite: boolean;
  delta: number;
  detail: string;
}

export interface SimUnitLayerStat {
  uid: number;
  name: string;
  elite: boolean;
  avgLayers: number;
  cap: number | null;
  baseCap?: number;
  capBoosts?: SimCapBoostSource[];
  capDetail?: string;
  trigger: string;
  warnText?: string;
  bonds: Array<{ id: string; name: string; avgLayers: number }>;
}

export interface SimBountyItem {
  id: string;
  kind: 'bounty' | 'perfect' | 'duck';
  name: string;
  enemyId: string;
  count: number;
  coin: number;
  collectProb: number;
}

export interface SimBountySummary {
  mode: 'bounty' | 'duck';
  allCollectProb: number;
  items: SimBountyItem[];
}

export interface SimDiagnosis {
  summary: string;
  details: string[];
  lane?: '上路' | '中路' | '下路' | null;
  kind: string;
}

interface BountyCounts {
  mode: SimBountySummary['mode'];
  allCollected: number;
  items: (Omit<SimBountyItem, 'collectProb'> & { collected: number })[];
}

export interface SimResult {
  bountySummary?: SimBountySummary | null;
  diagnosis?: SimDiagnosis | null;
  round: number;
  currentRound: number;
  isFutureWave: boolean;
  seat: number;
  isSelf: boolean;
  seeds: number;
  scheduledCount: number;
  meanLeaks: number;
  medianLeaks: number;
  minLeaks: number;
  maxLeaks: number;
  clearProb: number;
  leakProb: number;
  meanLpr: number;
  meanKills: number;
  meanTime: number;
  topLeaked: SimLeakedEnemy[];
  layerGains: SimLayerGain[];
  unitLayerStats?: SimUnitLayerStat[];
  unitStats: SimUnitStat[];
  assumptions: string[];
  errors: number;
  elapsedMs: number;
  actualBattle: { kills: number; leaks: number; loss: number } | null;
}

export type SimStatus = 'idle' | 'unavailable' | 'disabled' | 'unsupported' | 'running' | 'ready' | 'error';

export interface SimViewState {
  available: boolean;
  enabled: boolean;
  seeds: number;
  status: SimStatus;
  reason: string;
  round: number | null;
  currentRound: number | null;
  isFutureWave: boolean;
  seat: number | null;
  isSelf: boolean;
  result: SimResult | null;
  stale: boolean;
  error: string;
}

export const DEFAULT_SIM_PREFERENCES: SimPreferences = {
  enabled: true,
  seeds: 10,
};

const MAX_ACC_SEEDS = 200;
const MAX_CACHE_ENTRIES = 32;

interface CachedSimulation {
  result: SimResult;
  acc: SimAccumulator | null;
}

interface SimRawUnitAgg {
  uid: number;
  chessId: string;
  charId: string;
  name: string;
  elite: boolean;
  dmg: number;
  kills: number;
  heal: number;
  taken: number;
  endDead: number;
}

interface SimRawUnitLayerAgg {
  uid: number;
  name: string;
  elite: boolean;
  cap: number | null;
  baseCap?: number;
  capBoosts?: SimCapBoostSource[];
  capDetail?: string;
  trigger: string;
  warnText?: string;
  total: number;
  bonds: Array<{ id: string; name: string; total: number }>;
}

interface SimAccUnitLayer {
  uid: number;
  name: string;
  elite: boolean;
  cap: number | null;
  baseCap?: number;
  capBoosts?: SimCapBoostSource[];
  capDetail?: string;
  trigger: string;
  warnText?: string;
  total: number;
  bonds: Map<string, { id: string; name: string; total: number }>;
}

interface SimBatchRaw {
  seeds: number;
  leaksList: number[];
  bountyCounts?: BountyCounts | null;
  diagnosis?: SimDiagnosis | null;
  lprSum: number;
  killsSum: number;
  timeSum: number;
  errors: number;
  enemyLeaks: Array<{ id: string; name: string; total: number; seenSeeds: number }>;
  layerGains: Array<{ id: string; name: string; total: number }>;
  unitLayers?: SimRawUnitLayerAgg[];
  units: SimRawUnitAgg[];
}

interface SimAccumulator {
  sig: string;
  seedCursor: number;
  leaksList: number[];
  bountyCounts?: BountyCounts | null;
  diagnosis?: SimDiagnosis | null;
  lprSum: number;
  killsSum: number;
  timeSum: number;
  errors: number;
  enemyLeaks: Map<string, { id: string; name: string; total: number; seenSeeds: number }>;
  layerGains: Map<string, { id: string; name: string; total: number }>;
  unitLayers: Map<number, SimAccUnitLayer>;
  units: Map<number, SimRawUnitAgg>;
}

function toAccUnitLayer(ul: SimRawUnitLayerAgg): SimAccUnitLayer {
  const bm = new Map<string, { id: string; name: string; total: number }>();
  for (const b of ul.bonds || []) bm.set(b.id, { ...b });
  return {
    uid: ul.uid,
    name: ul.name,
    elite: ul.elite,
    cap: ul.cap,
    ...(ul.baseCap != null ? { baseCap: ul.baseCap } : {}),
    ...(ul.capBoosts?.length ? { capBoosts: ul.capBoosts.map((x) => ({ ...x })) } : {}),
    ...(ul.capDetail ? { capDetail: ul.capDetail } : {}),
    trigger: ul.trigger,
    ...(ul.warnText ? { warnText: ul.warnText } : {}),
    total: ul.total,
    bonds: bm,
  };
}

function createAccumulator(sig: string, seedCursor: number, raw: SimBatchRaw): SimAccumulator {
  const enemyLeaks = new Map<string, { id: string; name: string; total: number; seenSeeds: number }>();
  for (const e of raw.enemyLeaks || []) enemyLeaks.set(e.id, { ...e });
  const layerGains = new Map<string, { id: string; name: string; total: number }>();
  for (const g of raw.layerGains || []) layerGains.set(g.id, { ...g });
  const unitLayers = new Map<number, SimAccUnitLayer>();
  for (const ul of raw.unitLayers || []) {
    unitLayers.set(ul.uid, toAccUnitLayer(ul));
  }
  const units = new Map<number, SimRawUnitAgg>();
  for (const u of raw.units || []) units.set(u.uid, { ...u });
  return {
    sig,
    seedCursor,
    bountyCounts: raw.bountyCounts
      ? { ...raw.bountyCounts, items: raw.bountyCounts.items.map((item) => ({ ...item })) }
      : null,
    diagnosis: raw.diagnosis,
    leaksList: [...(raw.leaksList || [])],
    lprSum: Number(raw.lprSum) || 0,
    killsSum: Number(raw.killsSum) || 0,
    timeSum: Number(raw.timeSum) || 0,
    errors: Number(raw.errors) || 0,
    enemyLeaks,
    layerGains,
    unitLayers,
    units,
  };
}

function mergeAccumulator(acc: SimAccumulator, seedCursor: number, raw: SimBatchRaw): void {
  acc.seedCursor = seedCursor;
  const next = raw.bountyCounts;
  if (next && acc.bountyCounts) {
    if (next.allCollected < raw.seeds && raw.diagnosis) acc.diagnosis = raw.diagnosis;
    acc.bountyCounts.allCollected += next.allCollected;
    for (const item of acc.bountyCounts.items) {
      item.collected += next.items.find(b => b.id === item.id)?.collected ?? 0;
    }
  }
  acc.diagnosis ??= raw.diagnosis;
  acc.leaksList.push(...(raw.leaksList || []));
  acc.lprSum += Number(raw.lprSum) || 0;
  acc.killsSum += Number(raw.killsSum) || 0;
  acc.timeSum += Number(raw.timeSum) || 0;
  acc.errors += Number(raw.errors) || 0;
  for (const e of raw.enemyLeaks || []) {
    const prev = acc.enemyLeaks.get(e.id);
    if (prev) {
      prev.total += e.total;
      prev.seenSeeds += e.seenSeeds;
    } else {
      acc.enemyLeaks.set(e.id, { ...e });
    }
  }
  for (const g of raw.layerGains || []) {
    const prev = acc.layerGains.get(g.id);
    if (prev) prev.total += g.total;
    else acc.layerGains.set(g.id, { ...g });
  }
  for (const ul of raw.unitLayers || []) {
    const prev = acc.unitLayers.get(ul.uid);
    if (prev) {
      prev.total += ul.total;
      if (!prev.warnText && ul.warnText) prev.warnText = ul.warnText;
      if (prev.baseCap == null && ul.baseCap != null) prev.baseCap = ul.baseCap;
      if (!prev.capBoosts?.length && ul.capBoosts?.length) prev.capBoosts = ul.capBoosts.map((x) => ({ ...x }));
      if (!prev.capDetail && ul.capDetail) prev.capDetail = ul.capDetail;
      for (const b of ul.bonds || []) {
        const pb = prev.bonds.get(b.id);
        if (pb) pb.total += b.total;
        else prev.bonds.set(b.id, { ...b });
      }
    } else {
      acc.unitLayers.set(ul.uid, toAccUnitLayer(ul));
    }
  }
  for (const u of raw.units || []) {
    const prev = acc.units.get(u.uid);
    if (prev) {
      prev.dmg += u.dmg;
      prev.kills += u.kills;
      prev.heal += u.heal;
      prev.taken += u.taken;
      prev.endDead += u.endDead;
    } else {
      acc.units.set(u.uid, { ...u });
    }
  }
}

function buildResultFromAccumulator(acc: SimAccumulator, base: SimResult): SimResult {
  const seeds = Math.max(1, acc.leaksList.length);
  const sorted = [...acc.leaksList].sort((a, b) => a - b);
  const meanLeaks = acc.leaksList.reduce((a, b) => a + b, 0) / seeds;
  const medianLeaks = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const minLeaks = sorted[0] ?? 0;
  const maxLeaks = sorted[sorted.length - 1] ?? 0;
  const clearCount = acc.leaksList.filter((x) => x === 0).length;
  const clearProb = clearCount / seeds;
  const leakProb = 1 - clearProb;

  const topLeaked: SimLeakedEnemy[] = [...acc.enemyLeaks.values()]
    .sort((a, b) => b.total - a.total)
    .slice(0, 6)
    .map((e) => ({
      id: e.id,
      name: e.name,
      avgCount: Number((e.total / seeds).toFixed(2)),
      leakRate: Number((e.seenSeeds / seeds).toFixed(2)),
    }));

  const layerGains: SimLayerGain[] = [...acc.layerGains.values()]
    .sort((a, b) => b.total - a.total)
    .map((g) => ({
      id: g.id,
      name: g.name,
      avgLayers: Number((g.total / seeds).toFixed(1)),
    }))
    .filter((x) => x.avgLayers >= 0.5);

  const unitLayerStats: SimUnitLayerStat[] = [...acc.unitLayers.values()]
    .map((ul) => ({
      uid: ul.uid,
      name: ul.name,
      elite: ul.elite,
      avgLayers: Number((ul.total / seeds).toFixed(1)),
      cap: ul.cap,
      ...(ul.baseCap != null ? { baseCap: ul.baseCap } : {}),
      ...(ul.capBoosts?.length ? { capBoosts: ul.capBoosts.map((x) => ({ ...x })) } : {}),
      ...(ul.capDetail ? { capDetail: ul.capDetail } : {}),
      trigger: ul.trigger,
      ...(ul.warnText ? { warnText: ul.warnText } : {}),
      bonds: [...ul.bonds.values()]
        .sort((a, b) => b.total - a.total)
        .map((b) => ({ id: b.id, name: b.name, avgLayers: Number((b.total / seeds).toFixed(1)) })),
    }))
    .filter((u) => Boolean(u.warnText) || (u.cap != null && u.cap > 0) || u.avgLayers >= 0.5)
    .sort((a, b) => {
      const ra = a.warnText ? -1 : (a.cap ? a.avgLayers / a.cap : 2);
      const rb = b.warnText ? -1 : (b.cap ? b.avgLayers / b.cap : 2);
      if (ra !== rb) return ra - rb;
      const da = (a.cap ?? 0) - a.avgLayers;
      const db = (b.cap ?? 0) - b.avgLayers;
      if (da !== db) return db - da;
      return b.avgLayers - a.avgLayers;
    });

  const totalDmg = [...acc.units.values()].reduce((s, u) => s + u.dmg, 0);
  const unitStats: SimUnitStat[] = [...acc.units.values()]
    .map((u) => ({
      uid: u.uid,
      chessId: u.chessId,
      charId: u.charId,
      name: u.name,
      elite: u.elite,
      avgDmg: Math.round(u.dmg / seeds),
      dmgShare: totalDmg > 0 ? Number((u.dmg / totalDmg).toFixed(3)) : 0,
      avgKills: Number((u.kills / seeds).toFixed(1)),
      avgHeal: Math.round(u.heal / seeds),
      avgTaken: Math.round(u.taken / seeds),
      endDeadRate: Number((u.endDead / seeds).toFixed(2)),
    }))
    .sort((a, b) => b.avgDmg - a.avgDmg || b.avgHeal - a.avgHeal);

  return {
    ...base,
    seeds,
    meanLeaks: Number(meanLeaks.toFixed(2)),
    medianLeaks,
    minLeaks,
    maxLeaks,
    clearProb: Number(clearProb.toFixed(3)),
    leakProb: Number(leakProb.toFixed(3)),
    meanLpr: Number((acc.lprSum / seeds).toFixed(2)),
    meanKills: Number((acc.killsSum / seeds).toFixed(1)),
    meanTime: Number((acc.timeSum / seeds).toFixed(1)),
    topLeaked,
    layerGains,
    bountySummary: acc.bountyCounts ? {
      mode: acc.bountyCounts.mode,
      allCollectProb: acc.bountyCounts.allCollected / seeds,
      items: acc.bountyCounts.items.map(({ collected, ...item }) => ({ ...item, collectProb: collected / seeds })),
    } : null,
    diagnosis: clearCount < seeds || (acc.bountyCounts && acc.bountyCounts.allCollected < seeds)
      ? acc.diagnosis ?? null : null,
    unitLayerStats,
    unitStats,
    errors: acc.errors,
  };
}

export function normalizeSimPreferences(raw: unknown, base: SimPreferences = DEFAULT_SIM_PREFERENCES): SimPreferences {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : base.enabled;
  const rawSeeds = Number(obj.seeds);
  const seeds = Number.isFinite(rawSeeds) ? Math.max(4, Math.min(30, Math.round(rawSeeds))) : base.seeds;
  return { enabled, seeds };
}

export function loadSimPreferences(file: string): SimPreferences {
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_SIM_PREFERENCES };
    return normalizeSimPreferences(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return { ...DEFAULT_SIM_PREFERENCES };
  }
}

export function saveSimPreferences(file: string, prefs: SimPreferences): SimPreferences {
  const clean = normalizeSimPreferences(prefs);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(clean, null, 2), 'utf8');
  } catch {
    /* ignore disk write failures */
  }
  return clean;
}

function snapshotSig(s: SimSnapshot, seeds: number): string {
  return JSON.stringify({
    v: s.gameVersion,
    m: s.modeId,
    map: s.mapId,
    r: s.round,
    future: s.isFutureWave,
    self: s.isSelf,
    hasLd: s.hasLoadouts,
    funds: s.funds,
    carriers: s.teammateDeckCarriers?.map(c => [c.seat, c.chessId, c.charId]),
    matchBands: s.matchBands,
    teammateBands: s.teammateBands,
    seat: s.seat,
    seeds,
    shop: s.shopLevel,
    loose: s.looseItems,
    band: s.bandId,
    cmd: s.commandEffectId,
    bounties: s.bounties,
    extraEnemies: s.extraEnemies,
    hasExtraSync: s.hasExtraEnemiesSync,
    choices: s.pickedBuffChoices,
    uses: s.cmdUses,
    rs: s.roundStats,
    wave: s.waveActions,
    board: s.board.map((u) => [u.uid, u.chessId, u.x, u.y, u.dir, u.items, u.loadout?.skillIndex, u.loadout?.currentEquip, u.loadout?.potentialRank, u.loadout?.cultivateEffectId, u.loadout?.charId, u.loadout?.charType]),
    bench: s.bench.map((u) => [u.uid, u.chessId, u.slot, u.items, u.loadout?.charId, u.loadout?.charType]),
    summons: s.summons,
    bonds: s.bonds,
  });
}

function snapshotDigest(s: SimSnapshot): string {
  return crypto.createHash('sha256').update(snapshotSig(s, 0)).digest('hex');
}

export interface SimCalibrationOptions {
  file: string;
  model: SimCalibrationModelInfo;
}

export interface SimServiceOptions {
  hostScript: string;
  spRoot: string;
  builtinRoot?: string;
  onFallback?: (root: string) => void;
  onLog?: LogSink;
  prefsFile: string;
  nodeExecPath?: string;
  sharedHost?: SimWorkerHostClient;
  priority?: 'high' | 'low';
  writePrefs?: boolean;
  /** 可选时钟注入（供单测控制失败退避时间）。 */
  now?: () => number;
  /** 同签名连续失败后的自动重试退避序列（毫秒）；超过序列长度后停止自动重试，仅允许手动重试/换阵/切回合恢复。 */
  errorRetryBackoffMs?: number[];
  /** 只有实时监听用的 SimService 应传入，回放实例不得重复记账。 */
  calibration?: SimCalibrationOptions;
  onChange: (state: SimViewState) => void;
}

type HostOptions = Pick<SimServiceOptions, 'hostScript' | 'spRoot' | 'nodeExecPath' | 'builtinRoot' | 'onFallback' | 'onLog'>;
interface PendingCalibration {
  round: number;
  seat: number;
  gameVersion: string | null;
  modeId: string | null;
  mapId: string | null;
  snapshotDigest: string;
  sig: string;
  hasLoadouts: boolean;
  frozenAt: string;
}
interface SimJob {
  id: number;
  priority: 'high' | 'low';
  snapshot: SimSnapshot;
  seeds: number;
  seedOffset: number;
  result: (result: SimResult, raw?: SimBatchRaw) => void;
  error: (error: string) => void;
}

/** 逻辑请求 ID 不变，抢占后补跑分配新的协议 ID，丢弃迟到响应。 */
export class SimWorkerHostClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private childReady = false;
  private childCrashCount = 0;
  private disposed = false;
  private reqSeq = 0;
  private active: { job: SimJob; wireId: number } | null = null;
  private queue: SimJob[] = [];

  private root: string;

  constructor(private readonly opts: HostOptions) { this.root = opts.spRoot; }

  get ready(): boolean { return this.childReady; }

  nextId(): number { return ++this.reqSeq; }

  run(job: SimJob): void {
    if (this.disposed) return job.error('模拟后台已关闭');
    if (job.priority === 'high' && this.active?.job.priority === 'low') {
      this.queue.unshift(this.active.job);
      this.cancelActive();
    }
    this.queue.push(job);
    this.pump();
  }

  cancel(id: number): void {
    this.queue = this.queue.filter(job => job.id !== id);
    if (this.active?.job.id === id) {
      this.cancelActive();
      this.pump();
    }
  }

  private cancelActive(): void {
    if (!this.active) return;
    const { wireId } = this.active;
    this.active = null;
    this.sendToChild({ cmd: 'cancel', id: wireId });
  }

  private pump(): void {
    if (this.disposed || this.active || !this.queue.length) return;
    const high = this.queue.findIndex(job => job.priority === 'high');
    const [job] = this.queue.splice(Math.max(0, high), 1);
    if (this.childCrashCount >= 3) {
      job.error('模拟后台多次异常退出，已暂停自动拉起');
      this.pump();
      return;
    }
    const wireId = this.nextId();
    this.active = { job, wireId };
    if (!this.child) this.startChild();
    this.sendToChild({ cmd: 'run', id: wireId, snapshot: job.snapshot, seeds: job.seeds, seedOffset: job.seedOffset });
  }

  private startChild(): void {
    const execPath = this.opts.nodeExecPath || process.execPath;
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.ELECTRON_NO_ATTACH_CONSOLE;

    const root = this.root;
    const builtin = this.opts.builtinRoot;
    const canFallback = builtin && path.relative(root, builtin) !== '' &&
      fs.existsSync(path.join(builtin, 'server', 'data.js'));
    const child = spawn(execPath, [this.opts.hostScript, '--sp-root', root], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.childReady = false;
    this.opts.onLog?.('info', 'worker starting', { root, pid: child.pid });
    const killOnExit = () => {
      try { if (!child.killed) child.kill(); } catch { /* ignore */ }
    };
    process.once('exit', killOnExit);
    const startupTimer = setTimeout(() => fail('推演引擎启动超时'), 30000);
    startupTimer.unref();
    child.once('close', () => {
      clearTimeout(startupTimer);
      process.removeListener('exit', killOnExit);
    });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', line => {
      if (this.child !== child || this.disposed) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.type === 'ready') {
        clearTimeout(startupTimer);
        this.childReady = true;
        this.opts.onLog?.('info', 'worker ready', { root, poolSize: msg.poolSize });
        return;
      }
      if (msg?.type === 'error' && msg.id == null) return fail(String(msg.error || '推演引擎加载失败'));
      if (!this.active || msg?.id !== this.active.wireId || (msg.type !== 'result' && msg.type !== 'error')) return;
      const { job } = this.active;
      if (msg.type === 'error') {
        if (canFallback) return fail(String(msg.error || '外部引擎模拟失败'));
        this.opts.onLog?.('error', 'simulation failed', {
          root, round: job.snapshot.round, gameVersion: job.snapshot.gameVersion,
          error: String(msg.error).slice(0, 1500),
        });
      } else if (msg.result?.errors) {
        this.opts.onLog?.('warn', 'simulation sample errors', {
          root, round: job.snapshot.round, errors: msg.result.errors, seeds: job.seeds,
        });
      }
      this.active = null;
      this.childCrashCount = 0;
      if (msg.type === 'result') job.result(msg.result, msg.raw);
      else job.error(String(msg.error || '模拟失败'));
      this.pump();
    });

    let stderrBuf = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuf = (stderrBuf + chunk).slice(0, 2000);
    });
    const fail = (reason: string) => {
      if (this.child !== child) return;
      clearTimeout(startupTimer);
      const job = this.active?.job;
      this.opts.onLog?.('error', 'worker failed', {
        root, ready: this.childReady, round: job?.snapshot.round, gameVersion: job?.snapshot.gameVersion,
        reason: reason.slice(0, 2000),
      });
      this.child = null;
      this.childReady = false;
      this.active = null;
      killOnExit();
      // Only retry a still-active job. The builtin host cannot fall back again.
      if (canFallback && builtin) {
        this.root = builtin;
        this.childCrashCount = 0;
        this.opts.onLog?.('warn', 'falling back to builtin engine', { from: root, to: builtin });
        this.opts.onFallback?.(builtin);
        if (job) this.queue.unshift(job);
        this.pump();
        return;
      }
      this.childCrashCount++;
      if (this.childCrashCount === 3) {
        this.opts.onLog?.('error', 'worker restart limit reached', { root, round: job?.snapshot.round });
      }
      job?.error(reason);
      this.pump();
    };
    child.on('error', err => fail('启动模拟后台失败：' + err.message));
    child.stdin.on('error', err => fail('模拟后台通信失败：' + err.message));
    child.on('close', code => fail(stderrBuf.trim() || '模拟后台异常退出 (code ' + code + ')'));
  }

  private sendToChild(payload: object): void {
    if (!this.child || this.child.killed || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(JSON.stringify(payload) + '\n');
    } catch {
      /* ignore broken pipe */
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const jobs = this.queue.splice(0);
    if (this.active) jobs.push(this.active.job);
    this.active = null;
    const ch = this.child;
    if (ch && !ch.killed) {
      this.sendToChild({ cmd: 'shutdown' });
      const killer = setTimeout(() => {
        try { if (!ch.killed) ch.kill(); } catch { /* ignore */ }
      }, 500);
      killer.unref();
      ch.once('close', () => clearTimeout(killer));
    }
    this.child = null;
    this.childReady = false;
    for (const job of jobs) job.error('模拟后台已关闭');
  }
}

const DEFAULT_ERROR_RETRY_BACKOFF_MS = [10_000, 30_000];

export class SimService {
  private prefs: SimPreferences;
  private available: boolean;
  private readonly host: SimWorkerHostClient;
  private disposed = false;
  private deferAuto = false;
  private inflightManual = false;
  private inflightId: number | null = null;
  private inflightSig = '';
  private inflightAppend = false;
  private inflightSeedOffset = 0;
  private pendingSig = '';
  private lastDoneSig = '';
  private failedSig = '';
  private failedCount = 0;
  private failedNextAutoAt = 0;
  private acc: SimAccumulator | null = null;
  private readonly resultCache = new Map<string, CachedSimulation>();
  private lastListening = false;
  private debounceTimer: NodeJS.Timeout | null = null;

  private viewSeat: number | null = null;
  private viewFutureRound: number | null = null;
  private pendingBattleStart: SimSnapshot | null = null;
  private completedBattles = new Map<number, { kills: number; leaks: number; loss: number }>();
  private readonly calibrationLedger: SimCalibrationLedger | null;
  private calibrationMatchId: string | null = null;
  private pendingCalibration: PendingCalibration | null = null;

  private lastEngine: LiveEngine | null = null;
  private state: SimViewState;

  constructor(private readonly opts: SimServiceOptions) {
    this.host = opts.sharedHost ?? new SimWorkerHostClient(opts);
    this.calibrationLedger = opts.calibration
      ? new SimCalibrationLedger(opts.calibration.file, opts.calibration.model)
      : null;
    this.prefs = loadSimPreferences(opts.prefsFile);
    this.available = Boolean(opts.spRoot) && fs.existsSync(opts.hostScript) && fs.existsSync(path.join(opts.spRoot, 'server', 'data.js'));
    this.state = this.makeBaseState(this.available ? (this.prefs.enabled ? 'idle' : 'disabled') : 'unavailable');
  }

  private makeBaseState(status: SimStatus, reason = ''): SimViewState {
    return {
      available: this.available,
      enabled: this.prefs.enabled,
      seeds: this.prefs.seeds,
      status,
      reason,
      round: null,
      currentRound: null,
      isFutureWave: false,
      seat: null,
      isSelf: true,
      result: null,
      stale: false,
      error: '',
    };
  }

  get current(): SimViewState {
    return { ...this.state };
  }

  get viewTarget() {
    return { seat: this.viewSeat, futureRound: this.viewFutureRound };
  }

  get preferences(): SimPreferences {
    return { ...this.prefs };
  }

  setPreferences(change: unknown): SimPreferences {
    const prev = this.prefs;
    const next = normalizeSimPreferences(change, prev);
    this.prefs = this.opts.writePrefs === false ? next : saveSimPreferences(this.opts.prefsFile, next);
    if (!this.available) {
      this.emitState({ ...this.makeBaseState('unavailable', '未找到 Stronghold-Protocol 目录') });
      return { ...this.prefs };
    }
    const changed = prev.enabled !== this.prefs.enabled || prev.seeds !== this.prefs.seeds;
    if (changed || !this.prefs.enabled) this.clearResults();
    if (!this.prefs.enabled) {
      this.emitState(this.makeBaseState('disabled'));
      return { ...this.prefs };
    }
    if (changed) {
      if (this.lastEngine && this.deferAuto) {
        this.onEngineUpdate(this.lastEngine, this.lastEngine.current, { listening: false, playing: false, deferAuto: true });
      } else if (this.lastEngine) {
        this.runManual(this.lastEngine, { force: true });
      } else {
        this.emitState({ ...this.makeBaseState('idle') });
      }
    }
    return { ...this.prefs };
  }

  private clearResults(preserveCache = false): void {
    this.clearDebounce();
    this.cancelInflight();
    this.invalidateEngineResults(preserveCache);
    this.pendingBattleStart = null;
  }

  /** 外部引擎失败时保留排队任务，避免合并不同引擎的采样结果。 */
  invalidateEngineResults(preserveCache = false): void {
    this.lastDoneSig = '';
    this.clearFailureState();
    this.acc = null;
    if (!preserveCache) this.resultCache.clear();
  }

  private nowMs(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private clearFailureState(): void {
    this.failedSig = '';
    this.failedCount = 0;
    this.failedNextAutoAt = 0;
  }

  private shouldThrottleAutoRun(sig: string): boolean {
    if (!this.failedSig) return false;
    if (sig !== this.failedSig) {
      this.clearFailureState();
      return false;
    }
    return this.nowMs() < this.failedNextAutoAt;
  }

  private getCached(sig: string): CachedSimulation | undefined {
    const entry = this.resultCache.get(sig);
    if (entry) {
      this.resultCache.delete(sig);
      this.resultCache.set(sig, entry);
    }
    return entry;
  }

  private putCached(sig: string, result: SimResult, acc: SimAccumulator | null): void {
    this.resultCache.delete(sig);
    this.resultCache.set(sig, { result, acc });
    if (this.resultCache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.resultCache.keys().next();
      if (!oldest.done) this.resultCache.delete(oldest.value);
    }
  }

  private emitCached(sig: string, view: ViewState): boolean {
    const entry = this.getCached(sig);
    if (!entry) return false;
    this.clearDebounce();
    this.cancelInflight();
    this.clearFailureState();
    this.lastDoneSig = sig;
    this.acc = entry.acc;
    this.emitReady(this.enrich(entry.result, view), sig);
    return true;
  }

  /** 切换录包、跳转进度或开始新监听时清空旧状态；同局进度跳转可保留当前视角。 */
  reset(opts?: { preserveView?: boolean; preserveCache?: boolean }): void {
    this.clearResults(opts?.preserveCache);
    this.deferAuto = false;
    this.completedBattles.clear();
    this.pendingCalibration = null;
    this.calibrationMatchId = null;
    if (!opts?.preserveView) {
      this.viewSeat = null;
      this.viewFutureRound = null;
    }
    this.lastEngine = null;
    if (!this.available) {
      this.emitState(this.makeBaseState('unavailable', '未找到 Stronghold-Protocol 目录'));
    } else if (!this.prefs.enabled) {
      this.emitState(this.makeBaseState('disabled'));
    } else {
      this.emitState(this.makeBaseState('idle'));
    }
  }

  /** 由实时监听会话在 match-start 时绑定本局账本标识；每局唯一，只影响本地校准账本。 */
  setCalibrationMatchId(matchId: string | null): void {
    const clean = typeof matchId === 'string' ? matchId.trim() : '';
    this.calibrationMatchId = clean || null;
    this.pendingCalibration = null;
  }

  /** 记录已结束回合的本机真实战绩，供回放快进或异步完结时回填对照。 */
  recordBattleResult(round: number, battle: { kills: number; leaks: number; loss: number } | null): void {
    if (round >= 1 && battle) {
      this.completedBattles.set(round, { kills: battle.kills, leaks: battle.leaks, loss: battle.loss });
      this.recordCalibrationOutcome(round, battle);
    }
  }

  /** 记录界面当前选中的查看座位与预告回合（在步进/跳转/连播时沿用）。 */
  setViewTarget(
    engine: LiveEngine | null,
    req: { seat?: number | null; futureRound?: number | null; run?: boolean },
  ): SimViewState {
    if (engine) this.lastEngine = engine;
    const nextSeat = req.seat != null && Number.isFinite(Number(req.seat)) ? Number(req.seat) : null;
    const nextFuture = req.futureRound != null && Number.isFinite(Number(req.futureRound)) ? Number(req.futureRound) : null;
    const changed = nextSeat !== this.viewSeat || nextFuture !== this.viewFutureRound;
    this.viewSeat = nextSeat;
    this.viewFutureRound = nextFuture;
    if (req.run === false || !this.available || !this.prefs.enabled || !this.lastEngine) {
      return this.current;
    }
    if (!changed && this.state.status === 'ready') return this.current;
    return this.runManual(this.lastEngine, { force: false });
  }

  /** 在实时或回放进入作战的瞬间抓取开战定稿阵容，保证连播或倒计时末秒摆位也能触发模拟。 */
  noteBattleStart(engine: LiveEngine): void {
    this.lastEngine = engine;
    if (!this.available || !this.prefs.enabled) return;
    const view = engine.current;
    if (view.round < 1 || !view.mapId) return;
    // 定稿不跟随休整期自动观战，仍尊重 Studio 手动选中的座位。
    const target = this.resolveTarget(engine, view, false);
    if (target.effectiveRound < 1 || target.effectiveRound > 13) return;
    const snap = engine.buildSimSnapshot({ seat: target.seat, targetRound: target.targetRound });
    this.pendingBattleStart = snap;
    this.pendingCalibration = snap && snap.isSelf && !snap.isFutureWave && this.calibrationLedger && this.calibrationMatchId
      ? {
          round: snap.round,
          seat: snap.seat,
          gameVersion: snap.gameVersion,
          modeId: snap.modeId,
          mapId: snap.mapId,
          snapshotDigest: snapshotDigest(snap),
          sig: snapshotSig(snap, this.prefs.seeds),
          hasLoadouts: Boolean(snap.hasLoadouts),
          frozenAt: new Date().toISOString(),
        }
      : null;
  }

  private resolveTarget(
    engine: LiveEngine,
    view: ViewState,
    listening = this.lastListening,
  ): { seat: number | undefined; effectiveSeat: number; isSelf: boolean; targetRound: number | undefined; effectiveRound: number } {
    const mySeat = engine.seatUsed;
    let seat: number | undefined;
    if (this.viewSeat != null && this.viewSeat !== mySeat) {
      const picked = view.players.find((p) => p.seat === this.viewSeat);
      if (picked && !(view.round >= 1 && picked.hp === 0)) {
        seat = this.viewSeat;
      } else if (view.players.length > 0 && picked && view.round >= 1 && picked.hp === 0) {
        // 目标队友已淘汰，与界面 resolveSeatView 一致自动回退到本方
        this.viewSeat = null;
      }
    } else if (listening && view.phase === 'prep' && view.viewingSeat != null && view.viewingSeat !== mySeat) {
      const picked = view.players.find(p => p.seat === view.viewingSeat);
      if (!(view.round >= 1 && picked?.hp === 0)) seat = view.viewingSeat;
    }
    let targetRound: number | undefined;
    if (this.viewFutureRound != null) {
      if (this.viewFutureRound > view.round) {
        targetRound = this.viewFutureRound;
      } else if (view.round > 0) {
        // 进度已追上预告回合，自动切回当波视角
        this.viewFutureRound = null;
      }
    }
    const effectiveSeat = seat ?? mySeat;
    const effectiveRound = targetRound ?? view.round;
    return {
      seat,
      effectiveSeat,
      isSelf: effectiveSeat === mySeat,
      targetRound,
      effectiveRound,
    };
  }

  private showMissing(view: ViewState, seat: number, round: number, isSelf: boolean): void {
    this.clearDebounce();
    this.cancelInflight();
    const status = isSelf ? 'idle' : 'unsupported';
    const reason = isSelf ? '' : '暂无棋盘或波次数据';
    if (this.state.status === status && this.state.reason === reason && this.state.seat === seat
        && this.state.isSelf === isSelf && this.state.round === round && this.state.currentRound === view.round) return;
    this.emitState({
      ...this.makeBaseState(status, reason),
      currentRound: view.round,
      round,
      isFutureWave: round > view.round,
      seat,
      isSelf,
    });
  }

  /**
   * 随主进程 broadcast 调用：根据当前阶段决定是否自动触发防抖模拟、开战抓取模拟、进度跳转立即模拟，或冻结/更新战后实绩。
   */
  onEngineUpdate(
    engine: LiveEngine,
    view: ViewState,
    ctx: { listening: boolean; playing: boolean; immediate?: boolean; deferAuto?: boolean },
  ): void {
    this.lastEngine = engine;
    this.lastListening = ctx.listening;
    if (this.pendingCalibration && view.round !== this.pendingCalibration.round) this.pendingCalibration = null;
    const resumeAuto = this.deferAuto && !ctx.deferAuto;
    this.deferAuto = Boolean(ctx.deferAuto);
    if (view.round >= 1 && view.battle) {
      this.completedBattles.set(view.round, { kills: view.battle.kills, leaks: view.battle.leaks, loss: view.battle.loss });
      this.recordCalibrationOutcome(view.round, view.battle);
    }
    if (!this.available || !this.prefs.enabled) return;

    const target = this.resolveTarget(engine, view);

    // 1) 优先处理不可模拟状态（idle / R14-15 Boss / 无地图），连播切入 Boss 战也立即收起预测条
    if (view.round <= 0 || view.phase === 'idle') {
      this.pendingBattleStart = null;
      this.clearDebounce();
      this.cancelInflight();
      this.clearFailureState();
      if (this.state.status !== 'idle' || this.state.reason) this.emitState(this.makeBaseState('idle'));
      return;
    }
    if (target.effectiveRound > 13) {
      this.pendingBattleStart = null;
      this.clearDebounce();
      this.cancelInflight();
      if (this.state.status !== 'unsupported' || this.state.currentRound !== view.round) {
        this.emitState({
          ...this.makeBaseState('unsupported', 'R14/R15 首领战暂未开启模拟'),
          currentRound: view.round,
          round: target.effectiveRound,
          seat: target.effectiveSeat,
          isSelf: target.isSelf,
        });
      }
      return;
    }
    if (!view.mapId) {
      this.pendingBattleStart = null;
      this.clearDebounce();
      this.cancelInflight();
      if (this.state.status !== 'unsupported' || this.state.reason !== '中途采集缺少地图信息，无法模拟') {
        this.emitState({
          ...this.makeBaseState('unsupported', '中途采集缺少地图信息，无法模拟'),
          currentRound: view.round,
          round: target.effectiveRound,
          seat: target.effectiveSeat,
          isSelf: target.isSelf,
        });
      }
      return;
    }

    // 2–3) 跳转按当前视角立即推演，开战则优先恢复定稿阵容的缓存。
    if (ctx.deferAuto || resumeAuto || ctx.immediate || this.pendingBattleStart) {
      const snap = ctx.immediate || !this.pendingBattleStart
        ? engine.buildSimSnapshot({ seat: target.seat, targetRound: target.targetRound })
        : this.pendingBattleStart;
      this.pendingBattleStart = null;
      if (!snap) return this.showMissing(view, target.effectiveSeat, target.effectiveRound, target.isSelf);
      const sig = snapshotSig(snap, this.prefs.seeds);
      if (ctx.deferAuto) {
        this.clearDebounce();
        if (this.inflightManual && this.inflightSig === sig) return;
        if (this.lastDoneSig === sig && this.state.status === 'ready' &&
            this.state.currentRound === view.round && (!snap.isSelf || snap.isFutureWave ||
              JSON.stringify(this.state.result?.actualBattle) === JSON.stringify(this.completedBattles.get(snap.round) ?? null))) return;
        if (this.emitCached(sig, view)) return;
        this.cancelInflight();
        const reason = '实时对局中已暂停自动推演，点 ↻ 手动算';
        if (this.state.status !== 'idle' || this.state.reason !== reason ||
            this.state.seat !== snap.seat || this.state.round !== snap.round || this.state.currentRound !== view.round) {
          this.emitState({
            ...this.makeBaseState('idle', reason),
            seat: snap.seat, isSelf: snap.isSelf, round: snap.round,
            currentRound: view.round, isFutureWave: snap.isFutureWave,
          });
        }
        return;
      }
      this.clearDebounce();
      if (sig === this.inflightSig || this.emitCached(sig, view)) return;
      if (this.shouldThrottleAutoRun(sig)) return;
      this.scheduleRun(snap, sig, this.prefs.seeds, 0);
      return;
    }

    // 4) 战斗/等待/协防/结算阶段：若已有本回合当前视角的预测结果（或正在跑），保留冻结并同步最新实绩
    if (view.phase !== 'prep') {
      const res = this.state.result;
      if (
        res &&
        !res.isFutureWave &&
        res.round === target.effectiveRound &&
        res.seat === target.effectiveSeat
      ) {
        if (res.isSelf) {
          const nextBattle = this.completedBattles.get(res.round) ?? (view.battle ? { ...view.battle } : res.actualBattle);
          const changed = JSON.stringify(nextBattle) !== JSON.stringify(res.actualBattle) || this.state.currentRound !== view.round;
          if (changed) {
            this.emitState({
              ...this.state,
              currentRound: view.round,
              result: { ...res, actualBattle: nextBattle ?? null },
            });
          }
        }
        return;
      }
      if (this.inflightId != null && this.state.round === target.effectiveRound && this.state.seat === target.effectiveSeat) {
        return;
      }
      if (!ctx.listening && ctx.playing) return;
    }

    // 5) 回放连续播放的休整期：不逐次刷买/摆位重算（等到开战瞬间或暂停/步进/跳转再算），但同步 currentRound 与上波战绩
    if (!ctx.listening && ctx.playing) {
      const res = this.state.result;
      if (res) {
        const nextBattle = res.isSelf && !res.isFutureWave
          ? (this.completedBattles.get(res.round) ?? res.actualBattle)
          : res.actualBattle;
        if (this.state.currentRound !== view.round || JSON.stringify(nextBattle) !== JSON.stringify(res.actualBattle)) {
          this.emitState({
            ...this.state,
            currentRound: view.round,
            result: { ...res, actualBattle: nextBattle ?? null },
          });
        }
      }
      return;
    }

    // 6) 实时监听休整期 / 回放暂停或单步：按当前视角防抖触发模拟
    const snap = engine.buildSimSnapshot({ seat: target.seat, targetRound: target.targetRound });
    if (!snap) return this.showMissing(view, target.effectiveSeat, target.effectiveRound, target.isSelf);

    const sig = snapshotSig(snap, this.prefs.seeds);
    // 同签名心跳不重置防抖。摆阵又改回原样时，撤销中间阵容的排队任务。
    if (sig === this.pendingSig) return;
    if ((sig === this.lastDoneSig && this.state.status === 'ready') || sig === this.inflightSig) {
      this.clearDebounce();
      return;
    }
    if (this.emitCached(sig, view)) return;
    if (this.shouldThrottleAutoRun(sig)) {
      this.clearDebounce();
      return;
    }

    const delayMs = ctx.listening ? 420 : 180;
    this.scheduleRun(snap, sig, this.prefs.seeds, delayMs);
  }

  /** 手动触发模拟（支持指定队友座位、指定预告回合、或强制重算）。 */
  runManual(
    engine: LiveEngine,
    req: { seat?: number; targetRound?: number; seeds?: number; force?: boolean },
  ): SimViewState {
    this.lastEngine = engine;
    if (!this.available) {
      this.emitState(this.makeBaseState('unavailable', '未找到 Stronghold-Protocol 目录'));
      return this.current;
    }
    if (!this.prefs.enabled && !req.force) {
      this.emitState(this.makeBaseState('disabled'));
      return this.current;
    }
    const view = engine.current;
    const target = this.resolveTarget(engine, view);
    const seat = req.seat ?? target.effectiveSeat;
    const targetRound = req.targetRound ?? target.targetRound;
    const round = targetRound ?? view.round;
    if (!round || round < 1 || round > 13 || !view.mapId) {
      this.clearDebounce();
      this.cancelInflight();
      const reason = round > 13 ? 'R14/R15 首领战暂未开启模拟'
        : !round || round < 1 ? '等待对局开始' : '中途采集缺少地图信息，无法模拟';
      this.emitState({
        ...this.makeBaseState('unsupported', reason),
        currentRound: view.round || null,
        round: round || null,
        seat,
        isSelf: seat === engine.seatUsed,
      });
      return this.current;
    }

    const snap = engine.buildSimSnapshot({ seat, targetRound });
    if (!snap) {
      this.showMissing(view, seat, round, seat === engine.seatUsed);
      return this.current;
    }

    const seeds = req.seeds ? Math.max(4, Math.min(30, Math.round(req.seeds))) : this.prefs.seeds;
    const sig = snapshotSig(snap, seeds);
    this.clearFailureState();
    if (!req.force && this.emitCached(sig, view)) return this.current;
    // 返回先前视角时，沿用该签名自己的采样游标和原始计数。
    let batch = seeds;
    let append = false;
    let seedOffset = 0;
    if (req.force) {
      if (this.acc?.sig !== sig) this.acc = this.getCached(sig)?.acc ?? null;
      if (this.acc) {
        seedOffset = this.acc.seedCursor;
        const room = MAX_ACC_SEEDS - this.acc.leaksList.length;
        append = room > 0;
        if (append) batch = Math.min(batch, room);
      }
    }
    this.scheduleRun(snap, sig, batch, 0, { append, seedOffset, manual: true });
    return this.current;
  }

  private scheduleRun(
    snap: SimSnapshot,
    sig: string,
    seeds: number,
    delayMs: number,
    opts?: { append?: boolean; seedOffset?: number; manual?: boolean },
  ): void {
    if (delayMs > 0 && this.debounceTimer && this.pendingSig === sig) return;
    this.clearDebounce();
    const fire = () => {
      this.debounceTimer = null;
      this.pendingSig = '';
      this.dispatchRun(snap, sig, seeds, opts);
    };
    if (delayMs <= 0) {
      fire();
    } else {
      this.pendingSig = sig;
      this.debounceTimer = setTimeout(fire, delayMs);
      if (this.state.seat !== snap.seat || this.state.round !== snap.round || this.state.isFutureWave !== snap.isFutureWave) {
        this.cancelInflight();
        this.emitState({
          ...this.makeBaseState('running'),
          seat: snap.seat,
          isSelf: snap.isSelf,
          round: snap.round,
          currentRound: snap.currentRound,
          isFutureWave: snap.isFutureWave,
        });
      }
    }
  }

  private clearDebounce(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingSig = '';
  }

  private cancelInflight(): void {
    if (this.inflightId == null) return;
    const oldId = this.inflightId;
    this.inflightId = null;
    this.inflightSig = '';
    this.host.cancel(oldId);
  }

  private dispatchRun(
    snap: SimSnapshot,
    sig: string,
    seeds: number,
    opts?: { append?: boolean; seedOffset?: number; manual?: boolean },
  ): void {
    this.cancelInflight();
    if (this.disposed || !this.available) return;
    const id = this.host.nextId();
    this.inflightManual = Boolean(opts?.manual);
    this.inflightId = id;
    this.inflightSig = sig;
    this.inflightAppend = Boolean(opts?.append);
    this.inflightSeedOffset = Math.max(0, Math.trunc(opts?.seedOffset ?? 0));

    const keepOld = this.state.result && this.state.result.round === snap.round && this.state.result.seat === snap.seat
      && this.state.result.isFutureWave === snap.isFutureWave;
    this.emitState({
      ...this.state,
      available: this.available,
      enabled: this.prefs.enabled,
      seeds,
      status: 'running',
      reason: this.host.ready ? '' : '正在首次加载模拟器数据…',
      round: snap.round,
      currentRound: snap.currentRound,
      isFutureWave: snap.isFutureWave,
      seat: snap.seat,
      isSelf: snap.isSelf,
      result: keepOld ? this.state.result : null,
      stale: Boolean(keepOld),
      error: '',
    });

    if (this.inflightId !== id) return;
    this.host.run({
      id, priority: this.opts.priority ?? 'high', snapshot: snap, seeds, seedOffset: this.inflightSeedOffset,
      result: (result, raw) => this.onChildResult(id, result, raw),
      error: error => this.onChildError(id, error),
    });
  }

  private onChildResult(id: number, result: SimResult, raw?: SimBatchRaw): void {
    if (id !== this.inflightId) return;
    const doneSig = this.inflightSig;
    const append = this.inflightAppend;
    const seedOffset = this.inflightSeedOffset;
    this.lastDoneSig = doneSig;
    this.clearFailureState();
    this.inflightId = null;
    this.inflightSig = '';
    this.inflightAppend = false;
    this.inflightSeedOffset = 0;
    this.inflightManual = false;

    let finalResult = result;
    if (raw && Array.isArray(raw.leaksList) && raw.leaksList.length > 0) {
      const nextCursor = seedOffset + raw.seeds;
      if (append && this.acc && this.acc.sig === doneSig) {
        mergeAccumulator(this.acc, nextCursor, raw);
        finalResult = buildResultFromAccumulator(this.acc, result);
      } else {
        this.acc = createAccumulator(doneSig, nextCursor, raw);
        finalResult = buildResultFromAccumulator(this.acc, result);
      }
    } else {
      this.acc = null;
    }

    const enriched = this.enrich(finalResult, this.lastEngine?.current);
    // 跳转可复用预测；实绩只从当前播放位置重新关联，不能泄露未来结算。
    this.putCached(doneSig, { ...enriched, actualBattle: null }, this.acc);
    this.emitReady(enriched, doneSig);
  }

  private enrich(result: SimResult, view?: ViewState): SimResult {
    const actual = result.isSelf && !result.isFutureWave
      ? this.completedBattles.get(result.round) ?? (view?.round === result.round ? view.battle : null) ?? result.actualBattle
      : null;
    return { ...result, currentRound: view?.round || result.currentRound, actualBattle: actual ? { ...actual } : null };
  }

  private recordCalibrationOutcome(
    round: number,
    battle: { kills: number; leaks: number; loss: number },
  ): void {
    if (!this.calibrationLedger || !this.calibrationMatchId || round < 1 || round > 13) return;
    const seat = this.lastEngine?.seatUsed;
    if (!seat) return;
    this.calibrationLedger.recordOutcome({
      matchId: this.calibrationMatchId,
      round,
      seat,
      observedAt: new Date().toISOString(),
      leaks: battle.leaks,
      kills: battle.kills,
      loss: battle.loss,
    });
  }

  /**
   * 只在 noteBattleStart 定稿的快照所对应的第一条结果到达时记一次。
   * 摆位过程中的中间预测、未来回合、队友视角和手动追加都不会写进校准样本。
   */
  private recordCalibrationPrediction(result: SimResult, doneSig: string): void {
    const pending = this.pendingCalibration;
    const ledger = this.calibrationLedger;
    const matchId = this.calibrationMatchId;
    if (!pending || !ledger || !matchId) return;
    if (doneSig !== pending.sig) return;
    if (!result.isSelf || result.isFutureWave || result.round !== pending.round || result.seat !== pending.seat) return;
    this.pendingCalibration = null;

    const seeds = Math.trunc(Number(result.seeds));
    if (!Number.isFinite(seeds) || seeds < 1) return;
    const fromAcc = this.acc && this.acc.leaksList.length === seeds
      ? this.acc.leaksList.filter((leaks) => leaks === 0).length
      : null;
    const clearCount = Math.max(0, Math.min(seeds, fromAcc
      ?? Math.round(Number(result.clearProb) * seeds)));
    ledger.recordPrediction({
      matchId,
      round: pending.round,
      seat: pending.seat,
      gameVersion: pending.gameVersion,
      modeId: pending.modeId,
      mapId: pending.mapId,
      snapshotDigest: pending.snapshotDigest,
      hasLoadouts: pending.hasLoadouts,
      frozenAt: pending.frozenAt,
      seeds,
      clearCount,
      meanLeaks: result.meanLeaks,
      medianLeaks: result.medianLeaks,
      minLeaks: result.minLeaks,
      maxLeaks: result.maxLeaks,
      diagnosisKind: result.diagnosis?.kind ?? null,
      simErrors: result.errors,
    });

    // 推演可能晚于结算返回；此时 prediction 已先落盘，再把真实结果补成同一对。
    const actual = this.completedBattles.get(pending.round) ?? result.actualBattle;
    if (actual) {
      ledger.recordOutcome({
        matchId,
        round: pending.round,
        seat: pending.seat,
        observedAt: new Date().toISOString(),
        leaks: actual.leaks,
        kills: actual.kills,
        loss: actual.loss,
      });
    }
  }

  private emitReady(enriched: SimResult, doneSig: string): void {
    this.recordCalibrationPrediction(enriched, doneSig);
    this.emitState({
      available: this.available,
      enabled: this.prefs.enabled,
      seeds: enriched.seeds,
      status: 'ready',
      reason: '',
      round: enriched.round,
      currentRound: enriched.currentRound,
      isFutureWave: enriched.isFutureWave,
      seat: enriched.seat,
      isSelf: enriched.isSelf,
      result: enriched,
      stale: false,
      error: '',
    });
  }

  private onChildError(id: number | undefined, error: string): void {
    if (id != null && id !== this.inflightId) return;
    const failedSig = this.inflightSig;
    if (this.pendingCalibration?.sig === failedSig) this.pendingCalibration = null;
    const wasAppend = this.inflightAppend;
    this.inflightId = null;
    this.inflightSig = '';
    this.inflightAppend = false;
    this.inflightSeedOffset = 0;
    this.inflightManual = false;

    if (failedSig) {
      const nextCount = this.failedSig === failedSig ? this.failedCount + 1 : 1;
      this.failedSig = failedSig;
      this.failedCount = nextCount;
      const backoffs = this.opts.errorRetryBackoffMs ?? DEFAULT_ERROR_RETRY_BACKOFF_MS;
      const waitMs = nextCount <= backoffs.length ? backoffs[nextCount - 1] : Infinity;
      this.failedNextAutoAt = Number.isFinite(waitMs) ? this.nowMs() + waitMs : Infinity;
    }

    // 仅「同一阵容追加采样」失败时保留当前阵容已算出的有效结果；
    // 换阵、切换队友视角或首次推演失败时清空旧阵容结果，避免误导玩家。
    const keepCurrentResult = Boolean(
      wasAppend &&
      failedSig &&
      failedSig === this.lastDoneSig &&
      this.state.result &&
      this.state.result.round === this.state.round &&
      this.state.result.seat === this.state.seat &&
      this.state.result.isFutureWave === this.state.isFutureWave,
    );
    if (!keepCurrentResult) {
      this.lastDoneSig = '';
      this.acc = null;
    }
    this.emitState({
      ...this.state,
      status: 'error',
      reason: '',
      result: keepCurrentResult ? this.state.result : null,
      stale: false,
      error,
    });
  }

  private emitState(next: SimViewState): void {
    this.state = next;
    this.opts.onChange({ ...next });
  }

  dispose(): void {
    this.disposed = true;
    this.clearDebounce();
    this.cancelInflight();
    if (!this.opts.sharedHost) this.host.dispose();
  }
}
