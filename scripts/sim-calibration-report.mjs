/**
 * 读取本地「推演预测 → 实际结算」校准账本并输出描述性统计。
 *
 * 用法：
 *   node scripts/sim-calibration-report.mjs
 *   node scripts/sim-calibration-report.mjs --file <path>
 *   node scripts/sim-calibration-report.mjs --json
 *
 * 默认依次尝试：AK_SIM_CALIBRATION_FILE、源码工作区根目录、%APPDATA%/arknights-live。
 * 样本单位是回合；同一局内回合相关，本报告只是描述统计，不是准确率认证。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { readCalibrationEvents, summarizeCalibration } = require(path.join(ROOT, 'dist/main/sim-calibration-ledger.js'));

function parseArgs(argv) {
  const out = { json: false, file: '' };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--json') out.json = true;
    else if (arg === '--file' || arg === '-f') out.file = argv[++index] ?? '';
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (!arg.startsWith('-') && !out.file) out.file = arg;
    else throw new Error(`不认识的参数：${arg}`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('用法：node scripts/sim-calibration-report.mjs [--file <账本.jsonl>] [--json]');
  process.exit(0);
}

const candidates = [
  args.file,
  process.env.AK_SIM_CALIBRATION_FILE,
  path.join(ROOT, 'sim-calibration.jsonl'),
  process.env.APPDATA ? path.join(process.env.APPDATA, 'arknights-live', 'sim-calibration.jsonl') : '',
].filter(Boolean).map((file) => path.resolve(file));
const file = candidates.find((candidate) => fs.existsSync(candidate));
if (!file) {
  console.error('还没有校准账本。请先用带账本的构建监听一局，或用 --file 指定路径。');
  console.error('尝试过：');
  for (const candidate of [...new Set(candidates)]) console.error(`  ${candidate}`);
  process.exit(1);
}

const { events, invalidLines } = readCalibrationEvents(file);
const summary = summarizeCalibration(events);
if (args.json) {
  console.log(JSON.stringify({ file, invalidLines, events: events.length, ...summary }, null, 2));
  process.exit(0);
}

function pct(value) {
  return value == null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function num(value, digits = 4) {
  return value == null ? '—' : Number(value).toFixed(digits);
}

console.log('推演校准账本（描述性统计）');
console.log(`账本：${file}`);
console.log(`原始事件：${events.length}${invalidLines ? `；坏行已跳过：${invalidLines}` : ''}`);
console.log(`预测：${summary.predictions} 条，覆盖 ${summary.matches} 局；已绑定实绩：${summary.paired}；待结算：${summary.pending}；孤立实绩：${summary.orphanOutcomes}`);
if (summary.simErrorPredictions) console.log(`含模拟错误标记的预测：${summary.simErrorPredictions} 条（看结果时请单独留意）`);
if (!summary.paired) {
  console.log('还没有成对样本：先正常打并等待回合结算，账本会自动补齐 outcome。');
  process.exit(0);
}

console.log('');
console.log(`预测平均通关率：${pct(summary.meanPredictedClearProbability)}`);
console.log(`实际通关：${summary.cleared}/${summary.paired} = ${pct(summary.observedClearRate)}（Wilson 95%：${pct(summary.observedWilson95?.low)}–${pct(summary.observedWilson95?.high)}）`);
console.log(`Brier（越低越好）：${num(summary.brierScore)}；基线 Brier（每回合只猜整体实际通关率）：${num(summary.baselineBrierScore)}`);
console.log(`Brier skill（相对基线）：${summary.brierSkillScore == null ? '—' : summary.brierSkillScore.toFixed(3)}`);
console.log('');
console.log('预测区间         配对数   平均预测   实际通过   实际通关率');
for (const bin of summary.bins) {
  console.log(`${bin.label.padEnd(15)} ${String(bin.predictions).padStart(6)}   ${pct(bin.meanPredicted).padStart(8)}   ${String(bin.cleared).padStart(8)}   ${pct(bin.observedRate).padStart(10)}`);
}
console.log('');
if (summary.paired < 60) {
  console.log(`样本量提示：已绑定 ${summary.paired} 个回合，仍在流程验证/错题排查阶段；60 个也只是第一次粗略校准的起点。`);
} else {
  console.log(`样本量提示：已绑定 ${summary.paired} 个回合，可以开始第一次粗略校准；细分区间、稀有事件和尾部概率仍会很稀。`);
}
console.log('注意：同一局内的回合并不独立；这些数字只描述当前模型、当前版本、当前打法下的样本，不能当精确准确率。');
