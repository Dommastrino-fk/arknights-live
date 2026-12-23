/* Electron 主进程。监听会话、Studio 视图源和窗口大小互相独立。 */

import { app, BrowserWindow, clipboard, globalShortcut, ipcMain, Menu, nativeImage, shell, screen, dialog, Tray } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadChessData, ChessData } from '../engine/chess';
import { detectVersionFromRecord } from '../engine/version';
import { LiveEngine, Step, Frame } from '../engine/engine';
import { listRecords, readRecord, MatchRecord } from '../engine/record';
import { LiveSession, LiveStatus } from '../live/session';
import { listWindows } from '../live/windows';
import {
  CaptureBackend,
  checkProcessElevated,
  etwAvailable,
  findCapturer,
  getLastEgressInfo,
  getLastNetEgress,
  listInterfaces,
  normalizeCaptureBackend,
  npcapPresent,
} from '../live/capture';
import { findFfmpeg } from '../live/video';
import { WindowGrabber } from '../live/windows';
import { VideoRecorder } from '../live/video';
import { watchWindow } from '../live/window-watch';
import { OverlayController } from './overlay-window';
import { pickAutoGameWindow } from './overlay-geometry';
import type { ReviewWindow } from './review-window';
import type { SklandClient } from './skland';
import { buildMatchReview, suggestRecordName, summarizeLocalHistory, type MatchReview } from '../engine/review';
import {
  DEFAULT_VIDEO_PREFERENCES,
  loadVideoPreferences,
  normalizeVideoPreferences,
  saveVideoPreferences,
  VideoPreferences,
} from '../live/video-prefs';
import { loadTerrainMap, loadRouteData } from './maps';
import { SimService, SimWorkerHostClient, type SimViewState } from './sim-service';
import { FrameStream, ReplayController } from './replay-controller';
import { inspectAssetsHealth, resolveAppPaths, type AppPaths } from './paths';
import { createAppLogger, type AppLogger } from './logger';
import { resolveBuildFeatures, type BuildFeatures } from './features';
import { collectRecordCleanupPlan, executeRecordFullDelete, formatBytes, isStrictlyInside } from './record-cleanup';

const ROOT = path.resolve(__dirname, '..', '..');
let appPaths: AppPaths = resolveAppPaths({
  isPackaged: Boolean(app.isPackaged),
  appRoot: ROOT,
  resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
  userDataDir: app.getPath('userData'),
  exeDir: process.execPath ? path.dirname(process.execPath) : undefined,
});
let appLogger: AppLogger = createAppLogger(appPaths.logsDir);
let lastNicLogSig = '';
let lastWinLogSig = '';
const isAutomatedShot = process.argv.includes('--shot');
// 自动化无头截图或显式指定 AK_DISABLE_GPU=1 时关闭硬件加速以保证 capturePage 稳定；
// 正常交互态保持开启，确保 Windows 下透明悬浮层（transparent + backdrop-filter）正常合成。
if (isAutomatedShot || process.env.AK_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration();
}
const gotSingleInstanceLock =
  isAutomatedShot || typeof app.requestSingleInstanceLock !== 'function'
    ? true
    : app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
}

function loadAppIcon(): Electron.NativeImage | undefined {
  if (!nativeImage || typeof nativeImage.createFromPath !== 'function') return undefined;
  const iconPath = path.join(appPaths.assetsDir, 'app-icon.png');
  if (!fs.existsSync(iconPath)) return undefined;
  const img = nativeImage.createFromPath(iconPath);
  return img.isEmpty() ? undefined : img;
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appPaths.appRoot, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch { /* ignore */ }
  return app.getVersion();
}

function readSimEngineMeta(): { source: 'builtin' | 'external' | 'none'; version: string | null; commit: string | null; date: string | null } {
  if (!appPaths.spRoot || !fs.existsSync(path.join(appPaths.spRoot, 'server', 'data.js'))) {
    return { source: 'none', version: null, commit: null, date: null };
  }
  const normalized = path.resolve(appPaths.spRoot).toLowerCase();
  const isBuiltin = normalized.endsWith(path.join('vendor', 'stronghold-sim').toLowerCase());
  let version: string | null = null;
  let commit: string | null = null;
  let date: string | null = null;
  try {
    const up = JSON.parse(fs.readFileSync(path.join(appPaths.spRoot, 'UPSTREAM.json'), 'utf8'));
    if (typeof up.version === 'string' && up.version.trim()) version = up.version.trim();
    if (typeof up.commit === 'string' && up.commit) commit = up.commit.slice(0, 8);
    if (typeof up.commitDate === 'string' && up.commitDate) date = up.commitDate.slice(0, 10);
  } catch { /* 外部完整仓库没有 UPSTREAM.json 属正常 */ }
  return { source: isBuiltin ? 'builtin' : 'external', version, commit, date };
}

function findRecordCompanionVideo(recordFile: string): string | null {
  const dir = path.dirname(recordFile);
  const base = path.basename(recordFile, path.extname(recordFile));
  const m = /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})/.exec(base);
  const stamp = m ? m[1] : null;
  const candidates = [
    path.join(dir, `${base}.mp4`),
    path.join(dir, `${base}.avi`),
    path.join(dir, 'videos', `${base}.mp4`),
    path.join(dir, 'videos', `${base}.avi`),
    ...(stamp
      ? [
          path.join(dir, 'live', stamp, 'match.mp4'),
          path.join(dir, 'live', stamp, 'match.avi'),
        ]
      : []),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  return null;
}

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let buildFeatures: BuildFeatures = resolveBuildFeatures({
  appRoot: ROOT,
  isPackaged: Boolean(app.isPackaged),
});
let forceQuit = false;
let studioMode: 'compact' | 'replay' = 'compact';
let compactBounds: { width: number; height: number } | null = null;
let replayBounds: { width: number; height: number } | null = null;
let overlayController: OverlayController | null = null;
let reviewWindow: ReviewWindow | null = null;
type StudioSource = 'live' | 'replay';
let studioSource: StudioSource = 'live';
let simHost: SimWorkerHostClient;
let liveSimService: SimService;
let replaySimService: SimService;
let chess: ChessData;
let replay: ReplayController;
let liveStream: FrameStream;
let liveTimer: NodeJS.Timeout | null = null;
let uiReady = false;

let live: LiveSession | null = null;
let liveStatus: LiveStatus | null = null;
let liveStartedAt = 0;
let liveStartTask: Promise<void> | null = null;
let liveGeneration = 0;
let closingConfirmed = false;
let closingInProgress = false;

async function stopLiveGracefully(): Promise<void> {
  if (!live) return;
  const session = live;
  try {
    await liveStartTask;
  } catch { /* ignore */ }
  if (live === session) {
    try {
      await Promise.race([
        session.stop(),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
    } catch { /* ignore */ }
  }
  if (live === session) finishLive();
}

function showMainWindow(): void {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function hideMainToTray(): void {
  if (isAutomatedShot || !win || win.isDestroyed()) return;
  if (tray) {
    win.hide();
  } else {
    win.minimize();
  }
}

async function stopCompanionAll(): Promise<void> {
  overlayController?.stop();
  if (live) {
    await stopLiveGracefully();
  }
  refreshTrayMenu();
}

function refreshTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return;
  const running = Boolean(live || overlayController?.isActive());
  const statusText = live
    ? liveStatus?.phase === 'playing'
      ? `Arknights Live · 对局监听中 (${liveStatus.frames} 帧)`
      : 'Arknights Live · 监听等待开局'
    : overlayController?.isActive()
      ? 'Arknights Live · 悬浮跟随中'
      : liveStatus?.phase === 'error'
        ? 'Arknights Live · 启动失败'
        : 'Arknights Live · 待机';
  tray.setToolTip(`${statusText}（点击打开主面板）`);
  const menu = Menu.buildFromTemplate([
    {
      label: '显示主面板',
      click: () => showMainWindow(),
    },
    ...(running
      ? [
          {
            label: '停止使用（结束监听与悬浮）',
            click: () => {
              void stopCompanionAll();
            },
          },
        ]
      : []),
    { type: 'separator' as const },
    {
      label: '退出程序',
      click: () => {
        forceQuit = true;
        if (live) {
          void stopLiveGracefully().finally(() => {
            closingConfirmed = true;
            overlayController?.dispose();
            app.quit();
          });
        } else {
          closingConfirmed = true;
          overlayController?.dispose();
          app.quit();
        }
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function ensureTray(appIcon?: Electron.NativeImage): void {
  if (isAutomatedShot || tray) return;
  const icon = appIcon && !appIcon.isEmpty() ? appIcon.resize({ width: 16, height: 16 }) : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
  refreshTrayMenu();
}

function applyStudioMode(next: 'compact' | 'replay'): 'compact' | 'replay' {
  if (!win || win.isDestroyed()) {
    studioMode = next;
    return studioMode;
  }
  const cur = win.getBounds();
  const display = screen.getDisplayMatching(cur);
  const work = display.workArea;
  if (studioMode === 'compact' && !win.isMaximized()) {
    compactBounds = { width: cur.width, height: cur.height };
  } else if (studioMode === 'replay' && !win.isMaximized()) {
    replayBounds = { width: cur.width, height: cur.height };
  }
  studioMode = next;
  if (win.isMaximized()) win.unmaximize();

  if (next === 'compact') {
    const minW = Math.min(420, work.width);
    const minH = Math.min(540, work.height);
    const w = Math.min(work.width, Math.max(minW, compactBounds?.width ?? 452));
    const h = Math.min(work.height, Math.max(minH, compactBounds?.height ?? Math.min(700, work.height - 40)));
    const x = Math.max(work.x, Math.min(cur.x, work.x + work.width - w));
    const y = Math.max(work.y, Math.min(cur.y, work.y + work.height - h));
    win.setMaximizable(false);
    win.setMinimumSize(minW, minH);
    win.setBounds({ x, y, width: w, height: h }, true);
  } else {
    const minW = Math.min(960, work.width);
    const minH = Math.min(640, work.height);
    const w = Math.min(work.width, Math.max(minW, replayBounds?.width ?? Math.min(1280, work.width - 40)));
    const h = Math.min(work.height, Math.max(minH, replayBounds?.height ?? Math.min(840, work.height - 40)));
    const x = Math.max(work.x, Math.min(Math.round(work.x + (work.width - w) / 2), work.x + work.width - w));
    const y = Math.max(work.y, Math.min(Math.round(work.y + (work.height - h) / 2), work.y + work.height - h));
    win.setMaximizable(true);
    win.setMinimumSize(minW, minH);
    win.setBounds({ x, y, width: w, height: h }, true);
  }
  return studioMode;
}

function createWindow(): void {
  const work = screen.getPrimaryDisplay().workArea;
  const appIcon = loadAppIcon();
  studioMode = 'compact';
  const initW = Math.min(452, work.width);
  const initH = Math.min(700, Math.max(540, work.height - 40));
  win = new BrowserWindow({
    width: initW,
    height: initH,
    minWidth: Math.min(420, work.width),
    minHeight: Math.min(540, work.height),
    maximizable: false,
    autoHideMenuBar: true,
    title: 'Arknights Live',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0e141e',
      symbolColor: '#cbd5e1',
      height: 36,
    },
    ...(appIcon ? { icon: appIcon } : {}),
    backgroundColor: '#0b0f16',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenu(null);
  win.webContents.on('render-process-gone', (_e, details) => {
    appLogger.error('studio', 'render-process-gone', { reason: details.reason, exitCode: details.exitCode });
  });
  win.loadFile(path.join(appPaths.uiDir, 'studio', 'index.html'));
  win.on('minimize', () => {
    if (isAutomatedShot || !tray || !win || win.isDestroyed()) return;
    // 未开始使用时保持常规最小化（留在任务栏正下方）；开始使用后再收到右下角托盘
    if (live || overlayController?.isActive()) {
      win.hide();
    }
  });
  win.on('close', (e) => {
    if (closingConfirmed || isAutomatedShot) return;
    // 运行伴侣（监听或悬浮跟随）时点关闭默认收进右下角系统托盘，不中断抓包
    if (!forceQuit && tray && (live || overlayController?.isActive())) {
      e.preventDefault();
      win?.hide();
      return;
    }
    if (!live) return;
    e.preventDefault();
    if (closingInProgress || !win || win.isDestroyed()) return;
    const isPlaying = liveStatus?.phase === 'playing';
    void dialog
      .showMessageBox(win, {
        type: 'question',
        buttons: ['停止监听并退出', '继续监听'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        title: '正在监听对局',
        message: '当前正在监听游戏对局，直接退出会中断抓包。',
        detail: isPlaying
          ? '选择「停止监听并退出」将自动保存当前进行中的对局记录并安全关闭抓包器。'
          : '选择「停止监听并退出」将安全关闭抓包器并退出程序。',
      })
      .then(async ({ response }) => {
        if (response !== 0) return;
        closingInProgress = true;
        try {
          await stopLiveGracefully();
          closingConfirmed = true;
          if (win && !win.isDestroyed()) win.close();
        } finally {
          closingInProgress = false;
        }
      });
  });
  win.on('closed', () => {
    overlayController?.dispose();
    reviewWindow?.dispose();
    disposePipelines();
    win = null;
  });
}

function disposePipelines(): void {
  if (liveTimer) clearInterval(liveTimer);
  replay?.stopTimer();
  replaySimService?.dispose();
  liveSimService?.dispose();
  simHost?.dispose();
}

function studioPipeline() {
  return studioSource === 'replay' ? replay : liveStream;
}

function pipelineFor(event?: Electron.IpcMainInvokeEvent) {
  if (live && event?.sender && win && !win.isDestroyed() && event.sender !== win.webContents) {
    return liveStream;
  }
  return studioPipeline();
}

function liveSummary() {
  return {
    listening: live !== null,
    live: liveStatus,
    liveMeta: live ? {
      phase: liveStatus?.phase ?? 'starting',
      round: liveStream.engine.current.round,
      frames: liveStatus?.frames ?? 0,
    } : null,
  };
}

function sendStudio(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function sendFrame(source: StudioSource, frame: object): void {
  if (source !== studioSource) return;
  sendStudio('frame', {
    ...frame, source, ...liveSummary(), activeRecordFile: replay.loaded?.file ?? null,
    simTarget: studioPipeline().sim.viewTarget,
  });
}

// 悬浮窗和窄栏共用缓存。必须在写入缓存前判源，不能依赖窗口是否可见。
function routeSim(source: StudioSource, state: SimViewState): void {
  if (source === studioSource) sendStudio('sim:state', state);
  const overlaySource = live ? 'live' : studioSource;
  if (source === overlaySource) overlayController?.updateSim(state);
}

function broadcastReplay(force = false, preserveView = false, full = false): void {
  if (studioSource !== 'replay') return;
  const frame = replay.takeFrame(force, full, preserveView);
  if (!frame) {
    sendStudio('progress', replay.progress);
    return;
  }
  if (!live) overlayController?.updateFrame({ state: frame.state, listening: false, live: null });
  sendFrame('replay', frame);
}

function resetLiveEngine(): void {
  liveStream = new FrameStream(new LiveEngine(chess, 4, false), liveSimService);
  liveSimService.reset();
}

let lastLiveSummary = '';
function sendLiveStatus(force = false): void {
  const summary = liveSummary();
  const signature = JSON.stringify(summary.liveMeta);
  if (force || signature !== lastLiveSummary) sendStudio('live:status', summary);
  lastLiveSummary = signature;
}

function broadcastLive(force = false, full = false): void {
  const { engine } = liveStream;
  liveStream.settle();
  const state = engine.snapshot();
  if (live || studioSource === 'live') {
    overlayController?.updateFrame({ state, listening: live !== null, live: liveStatus });
  }
  if (live) liveSimService.onEngineUpdate(engine, state, { listening: true, playing: false });
  if (studioSource !== 'live') {
    sendLiveStatus(force);
    return;
  }
  const delta = liveStream.takeFrame(state, force, full);
  if (!delta) {
    sendLiveStatus();
    return;
  }
  sendFrame('live', {
    ...delta, preserveView: false,
    progress: { t: liveStartedAt ? Date.now() - liveStartedAt : 0, duration: 0, cursor: 0, total: 0, packets: liveStatus?.frames ?? 0 },
    t0: liveStartedAt, playing: false, speed: 1, skipBattle: false, marks: [], info: null,
  });
}

function refreshStudio(): void {
  if (studioSource === 'live') broadcastLive(true, true);
  else broadcastReplay(true, false, true);
  const current = studioPipeline().sim.current;
  sendStudio('sim:state', current);
  if (!live) overlayController?.updateSim(current);
}

function setStudioSource(source: StudioSource): StudioSource {
  if (source === 'live' && live) {
    studioSource = 'live';
    replay.pause();
  } else if (source === 'replay' && replay.hasRecord()) {
    studioSource = 'replay';
  } else {
    return studioSource;
  }
  refreshStudio();
  return studioSource;
}

/** 调试用：--shot <png> [--at <秒>] [--replay] 自动打开第一条记录并截图后退出。 */
async function shotMode(out: string, atSec: number, playSec = 0, steps = 0): Promise<void> {
  if (!win) return;
  for (let i = 0; i < 60 && !uiReady; i++) await new Promise((r) => setTimeout(r, 50));
  const list = listRecords(appPaths.recordsDir);
  if (list.length) {
    const recIdx = process.argv.indexOf('--record');
    const recFilter = recIdx > 0 ? process.argv[recIdx + 1] : '';
    const chosen = (recFilter && list.find((r) => r.name.includes(recFilter))) || list[0];
    if (process.argv.includes('--replay')) {
      applyStudioMode('replay');
      // 走真实点击路径：等待历史列表渲染后点击对应对局条目，展开回放大窗并加载该记录
      const targetName = JSON.stringify(chosen.name);
      await win.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 40; i++) {
          const items = [...document.querySelectorAll('.st-rec-item')];
          if (items.length) {
            const hit = items.find((el) => el.textContent && el.textContent.includes(${targetName})) || items[0];
            hit.click();
            return;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        const b = document.querySelector('.st-l-head .st-btn.cyan');
        if (b) b.click();
      })()`);
      for (let i = 0; i < 40 && replay.loaded?.file !== chosen.file; i++) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
    if (replay.loaded?.file !== chosen.file) openRecordFile(chosen.file);
    replay.seek(atSec * 1000);
    if (playSec > 0) {
      replay.play();
      await new Promise((r) => setTimeout(r, playSec * 1000));
      replay.pause();
    }
    for (let i = 0; i < steps; i++) replay.step();
  }
  await new Promise((r) => setTimeout(r, 1200));
  const tabIdxArg = process.argv.indexOf('--tab');
  if (tabIdxArg > 0) {
    const idx = Number(process.argv[tabIdxArg + 1]);
    if (Number.isFinite(idx) && idx >= 0) {
      await win.webContents.executeJavaScript(`(() => {
        const tabs = [...document.querySelectorAll('.st-tabs .st-tab')];
        if (tabs[${idx}]) tabs[${idx}].click();
      })()`);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (process.argv.includes('--verify-seek')) {
    const res = await win.webContents.executeJavaScript(`(async () => {
      const readRound = () => document.querySelector('.st-hud-chip b')?.textContent || '';
      const before = readRound();
      const chips = [...document.querySelectorAll('.st-rounds .st-r-chip')];
      const targetChip = chips.find((c) => c.textContent === 'R8') || chips[0];
      if (targetChip) targetChip.click();
      await new Promise((r) => setTimeout(r, 700));
      const afterChip = readRound();
      const bar = document.querySelector('.st-scrubber');
      if (bar) {
        const rect = bar.getBoundingClientRect();
        bar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: rect.left + rect.width * 0.25, clientY: rect.top + 8, pointerId: 1 }));
        bar.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: rect.left + rect.width * 0.25, clientY: rect.top + 8, pointerId: 1 }));
      }
      await new Promise((r) => setTimeout(r, 700));
      const afterBar = readRound();
      const brokenImgs = [...document.querySelectorAll('img')].filter((i) => i.style.display !== 'none' && (!i.complete || i.naturalWidth === 0)).map((i) => i.src);
      const simAvs = document.querySelectorAll('.st-sim-av').length;
      return JSON.stringify({ before, afterChip, afterBar, brokenImgs, simAvs });
    })()`);
    console.log('VERIFY_SEEK', res);
  }
  if (process.argv.includes('--grab') || process.argv.includes('--rec')) {
    const dir = appPaths.selftestDir;
    fs.mkdirSync(dir, { recursive: true });
    const hwnd = win!.getNativeWindowHandle().readBigUInt64LE(0).toString();
    const g = await WindowGrabber.open(hwnd);
    try {
      if (process.argv.includes('--grab')) {
        const png = await g.grab();
        fs.writeFileSync(path.join(dir, 'grab.png'), png);
        console.log('GRAB', JSON.stringify({ method: g.method, bytes: png.length }));
      }
      if (process.argv.includes('--rec')) {
        const file = path.join(dir, findFfmpeg() ? 'rec.mp4' : 'rec.avi');
        const rec = new VideoRecorder(
          { file, width: 960, height: 540, fps: 5, quality: 70 },
          () => g.grab(),
        );
        await rec.start();
        await new Promise((r) => setTimeout(r, 2500));
        const st = await rec.stop();
        console.log('REC', JSON.stringify({ file, ...st }));
      }
    } finally {
      g.close();
    }
  }
  const img = await win.webContents.capturePage();
  fs.writeFileSync(out, img.toPNG());
  app.quit();
}

function openRecordFile(file: string) {
  replay.open(readRecord(file));
  setStudioSource('replay');
  return replay.info;
}

function finishLive(): void {
  live = null;
  liveStartTask = null;
  liveStartedAt = 0;
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = null;
  syncManagedHotkeys();
  resetLiveEngine();
  replay.setDeferAuto(false);
  if (studioSource === 'replay' && replay.hasRecord()) {
    sendLiveStatus(true);
    overlayController?.updateFrame({ state: replay.engine.snapshot(), listening: false, live: null });
    overlayController?.updateSim(replaySimService.current);
  } else {
    studioSource = 'live';
    refreshStudio();
  }
  refreshTrayMenu();
}

/**
 * 统一互斥托管 5 个快捷键（F8 / F9 / F10 / ` / Escape）：
 * - 提权抓包会话在线时：Electron 立即释放全部 globalShortcut 坑位，改由管理员态 ak-cap.exe
 *   纯事件驱动 RegisterHotKey 动态接管（游戏/悬浮前台才注册 F8/F9/F10/`，展开弹窗/解锁才注册 Esc，
 *   切回桌面立刻注销绝不吞键，且 100% 穿透管理员全屏游戏、零 GetAsyncKeyState 轮询）；
 * - 离线 / 仅预览态时：回退由 Electron globalShortcut 管理。
 */
function safeRegisterShortcut(accel: string, handler: () => void): boolean {
  try {
    if (globalShortcut.isRegistered(accel)) return true;
    return Boolean(globalShortcut.register(accel, handler));
  } catch {
    /* 被其它程序占用时忽略 */
    return false;
  }
}

function safeUnregisterShortcut(accel: string): void {
  try {
    if (globalShortcut.isRegistered(accel)) {
      globalShortcut.unregister(accel);
    }
  } catch {
    /* ignore */
  }
}

let hotkeyRetryTimer: NodeJS.Timeout | null = null;

function clearHotkeyRetry(): void {
  if (hotkeyRetryTimer) {
    clearTimeout(hotkeyRetryTimer);
    hotkeyRetryTimer = null;
  }
}

function syncManagedHotkeys(retryAttempt = 0): void {
  clearHotkeyRetry();
  const fgActive = overlayController?.isForegroundActive() ?? false;
  const escActive = overlayController?.isEscapeCaptureActive() ?? false;
  const inPreview = overlayController?.isPreviewMode?.() ?? false;
  const hasElevated = Boolean(live && live.hasElevatedHotkeys());
  const useElevated = hasElevated && !inPreview;

  if (useElevated) {
    safeUnregisterShortcut('F8');
    safeUnregisterShortcut('F9');
    safeUnregisterShortcut('F10');
    safeUnregisterShortcut('`');
    safeUnregisterShortcut('Escape');
    live!.setForegroundCapture?.(fgActive);
    live!.setEscapeCapture?.(escActive);
    return;
  }

  if (hasElevated && inPreview) {
    live!.setForegroundCapture?.(false);
    live!.setEscapeCapture?.(false);
  }

  let anyFailed = false;
  if (
    !safeRegisterShortcut('F8', () => {
      if (overlayController?.isActive()) {
        overlayController.triggerF8Mark('hotkey');
      } else {
        addMark('', true);
      }
    })
  ) {
    anyFailed = true;
  }

  if (fgActive) {
    if (
      !safeRegisterShortcut('F9', () => {
        overlayController?.toggleHotkeyUnlock('hotkey');
      })
    ) {
      anyFailed = true;
    }
    if (
      !safeRegisterShortcut('`', () => {
        overlayController?.toggleWavePlanExpand('hotkey');
      })
    ) {
      anyFailed = true;
    }
    if (
      !safeRegisterShortcut('F10', () => {
        overlayController?.toggleDrawer('hotkey');
      })
    ) {
      anyFailed = true;
    }
  } else {
    safeUnregisterShortcut('F9');
    safeUnregisterShortcut('`');
    safeUnregisterShortcut('F10');
  }

  if (escActive) {
    if (
      !safeRegisterShortcut('Escape', () => {
        overlayController?.handleEscape('hotkey');
      })
    ) {
      anyFailed = true;
    }
  } else {
    safeUnregisterShortcut('Escape');
  }

  // 监听中切入开发预览时，提权 ak-cap.exe 最多需 ~25ms 响应删旗标注销热键；若短暂撞坑则延迟重试接管
  if (anyFailed && hasElevated && inPreview && retryAttempt < 2) {
    const delayMs = retryAttempt === 0 ? 70 : 160;
    hotkeyRetryTimer = setTimeout(() => {
      hotkeyRetryTimer = null;
      syncManagedHotkeys(retryAttempt + 1);
    }, delayMs);
    hotkeyRetryTimer.unref?.();
  }
}

/**
 * 打点：把「此刻」记进日志，同时落一份 JSONL 方便事后核对。
 *
 * 记的不只是时间，还有能定位问题的上下文：
 *   - 监听中：会话标签、已监听时长、**pcap 当前字节数**（事后可以按偏移找回对应包）、已收帧数
 *   - 回放中：记录文件名与记录内时刻
 *   - 两种模式都带：回合、资金、终端等级、生命、阶段
 */
function addMark(note = '', hotkey = false): { index: number; file: string } {
  const record = studioSource === 'replay' && !(hotkey && live) ? replay.loaded : null;
  const inLive = !record && Boolean(live);
  const st = (record ? replay.engine : liveStream.engine).snapshot();
  const now = Date.now();
  const { at, t0 } = record ? replay.markTime : { at: now, t0: liveStartedAt };
  const phaseText = ({ prep: '休整期', battle: '作战中', waiting: '等待队友', assist: '协防中', result: '结算' } as Record<string, string>)[st.phase] ?? st.phase;

  // 打点落到哪个文件：监听 → 会话目录；回放 → records/markers/<记录名>.jsonl；都没加载 → records/
  let file = path.join(appPaths.recordsDir, 'markers.jsonl');
  if (inLive && liveStatus?.dir) file = path.join(liveStatus.dir, 'markers.jsonl');
  else if (record) file = path.join(appPaths.recordsDir, 'markers', `${path.basename(record.file).replace(/\.jsonl$/, '')}.jsonl`);

  // 序号按**文件内已有条数**算，这样多次运行也不会重号，事后按 #n 就能对上
  let seq = 0;
  try {
    seq = (fs.readFileSync(file, 'utf8').match(/\n/g) ?? []).length;
  } catch {
    seq = 0;
  }
  const index = seq + 1;

  const ctx: Record<string, unknown> = {
    index,
    at: new Date(now).toISOString(),
    mode: inLive ? 'live' : record ? 'replay' : 'idle',
    round: st.round ?? null,
    gold: st.gold ?? null,
    term: st.term ?? null,
    hp: st.hp ?? null,
    phase: st.phase ?? null,
    note,
  };
  if (inLive && liveStatus?.dir) {
    ctx.tag = path.basename(liveStatus.dir);
    ctx.elapsedMs = liveStartedAt ? now - liveStartedAt : 0;
    ctx.frames = liveStatus.frames;
    try {
      ctx.pcapBytes = fs.statSync(liveStatus.capture?.pcap ?? path.join(liveStatus.dir, 'battle.pcapng')).size;
    } catch {
      ctx.pcapBytes = 0;
    }
  } else if (record) {
    ctx.record = path.basename(record.file);
    ctx.recordAt = Math.round(at - t0);
  }

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(ctx)}\n`, 'utf8');
  } catch (e) {
    console.error('写打点文件失败', e);
  }

  const parts = [`R${st.round ?? '?'}`, `金${st.gold ?? '?'}`, phaseText];
  if (inLive && ctx.pcapBytes) parts.push(`pcap ${(Number(ctx.pcapBytes) / 1e6).toFixed(1)}MB`);
  if (!inLive && record) parts.push(`记录内 ${Math.floor((at - t0) / 60000)}:${String(Math.floor(((at - t0) % 60000) / 1000)).padStart(2, '0')}`);
  const detail = parts.join(' · ') + (note ? ` · ${note}` : '');
  const step = { at, kind: 'mark', label: `打点 #${index}`, detail } as Step;

  if (record) {
    replay.addMark(step);
  } else {
    liveStream.addStep(step);
    broadcastLive(true);
  }
  return { index, file };
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  appPaths = resolveAppPaths({
    isPackaged: Boolean(app.isPackaged),
    appRoot: ROOT,
    resourcesPath: (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    userDataDir: app.getPath('userData'),
    exeDir: process.execPath ? path.dirname(process.execPath) : undefined,
  });
  appLogger = createAppLogger(appPaths.logsDir);
  buildFeatures = resolveBuildFeatures({
    appRoot: appPaths.appRoot,
    isPackaged: appPaths.isPackaged,
  });
  const appIcon = loadAppIcon();
  chess = loadChessData(appPaths.appRoot);
  fs.mkdirSync(appPaths.recordsDir, { recursive: true });
  fs.mkdirSync(appPaths.logsDir, { recursive: true });

  const startupCap = findCapturer(appPaths.capturerExe);
  const startupSim = readSimEngineMeta();
  const startupAssets = inspectAssetsHealth(appPaths.assetsDir);
  appLogger.info('app', 'startup', {
    version: readPackageVersion(),
    packaged: appPaths.isPackaged,
    channel: buildFeatures.channel,
    platform: `${process.platform} ${os.release()} ${process.arch}`,
    node: process.versions.node,
    electron: process.versions.electron,
    npcap: npcapPresent(),
    etw: etwAvailable(),
    capturer: startupCap ? `${startupCap.kind}:${startupCap.exe}` : 'missing',
    winHelper: fs.existsSync(appPaths.winHelperExe) ? appPaths.winHelperExe : 'missing',
    simSource: startupSim.source,
    simRoot: appPaths.spRoot || null,
    simCommit: startupSim.commit?.slice(0, 7) ?? null,
    assetsDir: startupAssets.assetsDir,
    assetsOk: startupAssets.ok,
    enemyIcons: startupAssets.enemyIcons,
    operatorAvatars: startupAssets.operatorAvatars,
    covenantIcons: startupAssets.covenantIcons,
    appRoot: appPaths.appRoot,
    writableRoot: appPaths.writableRoot,
  });
  if (!startupAssets.ok) {
    appLogger.warn('app', 'assets missing or incomplete', {
      assetsDir: startupAssets.assetsDir,
      exists: startupAssets.exists,
      missingDirs: startupAssets.missingDirs,
      enemyIcons: startupAssets.enemyIcons,
      operatorAvatars: startupAssets.operatorAvatars,
      covenantIcons: startupAssets.covenantIcons,
    });
  }
  void checkProcessElevated(appPaths.capturerExe).then((elevated) => {
    appLogger.info('app', 'privilege check', { elevated });
  });
  process.on('uncaughtException', (err) => {
    appLogger.error('process', 'uncaughtException', {
      message: err?.message ?? String(err),
      stack: err?.stack?.split(/\r?\n/).slice(0, 8).join(' | '),
    });
  });
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : null;
    appLogger.error('process', 'unhandledRejection', {
      message: err ? err.message : String(reason),
      stack: err?.stack?.split(/\r?\n/).slice(0, 8).join(' | '),
    });
  });

  if (buildFeatures.devFeatures) {
    // 仅开发版/本地开发态加载复盘攻略工作台（用户发行包中已彻底剥离相关文件）
    const { ReviewWindow: ReviewWindowCtor } = require('./review-window') as typeof import('./review-window');
    reviewWindow = new ReviewWindowCtor({
      create: options => new BrowserWindow(appIcon ? { ...options, icon: appIcon } : options),
      workArea: () => win && !win.isDestroyed()
        ? screen.getDisplayMatching(win.getBounds()).workArea : screen.getPrimaryDisplay().workArea,
      renderer: path.join(appPaths.rendererDir, 'review.html'),
      exportHost: path.join(appPaths.rendererDir, 'export-card.html'),
      preload: path.join(__dirname, 'review-preload.js'),
      draftsDir: path.join(appPaths.recordsDir, 'drafts'),
      exportsDir: appPaths.exportsDir,
    });
  }

  overlayController = new OverlayController({
    createWindow: (options) => {
      const w = new BrowserWindow(appIcon ? { ...options, icon: appIcon } : options);
      w.webContents.on('render-process-gone', (_e, details) => {
        appLogger.error('overlay', 'render-process-gone', { title: options.title, reason: details.reason, exitCode: details.exitCode });
      });
      return w;
    },
    displays: screen,
    watch: (hwnd, sample, error, sidebarHwnd) =>
      watchWindow(appPaths.winHelperExe, hwnd, sample, error, sidebarHwnd),
    findWindows: () => listWindows(appPaths.winHelperExe),
    overlayHtml: path.join(appPaths.uiDir, 'overlay', 'index.html'),
    overlayPreload: path.join(__dirname, 'overlay-preload.js'),
    railHtml: path.join(appPaths.uiDir, 'rail', 'index.html'),
    railPreload: path.join(__dirname, 'rail-preload.js'),
    preferencesFile: path.join(app.getPath('userData'), 'overlay-preferences.json'),
    onLog: appLogger.scoped('overlay'),
    onStatusChanged: (st) => {
      if (win && !win.isDestroyed()) win.webContents.send('overlay:status', st);
      refreshTrayMenu();
    },
    onPreferencesChanged: (p) => {
      if (win && !win.isDestroyed()) win.webContents.send('overlay:prefs', p);
    },
    onF8Mark: () => {
      addMark('', true);
    },
    onEscapeCaptureChange: () => {
      syncManagedHotkeys();
    },
    onForegroundChange: () => {
      syncManagedHotkeys();
    },
  });
  const builtinRoot = path.join(appPaths.runtimeRoot, 'vendor', 'stronghold-sim');
  if (process.env.SP_ROOT?.trim() && (!appPaths.spRoot || path.relative(process.env.SP_ROOT.trim(), appPaths.spRoot))) {
    appLogger.warn('sim', 'invalid SP_ROOT ignored', { selected: appPaths.spRoot || null });
  }
  if (startupSim.source === 'none') appLogger.error('sim', 'no simulation engine found', { builtinRoot });
  const simBaseOptions = {
    hostScript: appPaths.simWorkerHostScript,
    spRoot: appPaths.spRoot,
    builtinRoot,
    onLog: appLogger.scoped('sim'),
    onFallback: (root: string) => {
      appPaths.spRoot = root;
      liveSimService.invalidateEngineResults();
      replaySimService.invalidateEngineResults();
      appLogger.info('sim', 'engine changed', { root, ...readSimEngineMeta() });
    },
    prefsFile: path.join(app.getPath('userData'), 'sim-preferences.json'),
  };
  const simEngineMeta = readSimEngineMeta();
  const calibrationEnv = process.env.AK_SIM_CALIBRATION_FILE?.trim();
  const calibrationEnabled = Boolean(calibrationEnv) || process.env.AK_SIM_CALIBRATION === '1';
  const calibrationFile = calibrationEnv
    ? path.resolve(calibrationEnv)
    : path.join(appPaths.writableRoot, 'sim-calibration.jsonl');
  simHost = new SimWorkerHostClient(simBaseOptions);
  liveSimService = new SimService({
    ...simBaseOptions, sharedHost: simHost, priority: 'high',
    ...(calibrationEnabled ? {
      calibration: {
        file: calibrationFile,
        model: {
          appVersion: readPackageVersion(),
          simVersion: simEngineMeta.version ?? 'unknown',
          simCommit: simEngineMeta.commit,
        },
      },
    } : {}),
    onChange: state => routeSim('live', state),
  });
  replaySimService = new SimService({
    ...simBaseOptions, sharedHost: simHost, priority: 'low', writePrefs: false,
    onChange: state => routeSim('replay', state),
  });
  liveStream = new FrameStream(new LiveEngine(chess, 4, false), liveSimService);
  replay = new ReplayController(chess, replaySimService, broadcastReplay);
  if (typeof ipcMain.on === 'function') {
    ipcMain.on('app:assets-base', (event) => {
      event.returnValue = appPaths.isPackaged ? '../../assets' : '../assets';
    });
    ipcMain.on('app:assets-url', (event) => {
      event.returnValue = pathToFileURL(appPaths.assetsDir).href.replace(/\/+$/, '');
    });
  }
  ensureTray(appIcon);
  createWindow();

  const shotIdx = process.argv.indexOf('--shot');
  if (shotIdx > 0) {
    const out = process.argv[shotIdx + 1];
    const atIdx = process.argv.indexOf('--at');
    const atSec = atIdx > 0 ? Number(process.argv[atIdx + 1]) : 100;
    const playIdx = process.argv.indexOf('--play');
    const playSec = playIdx > 0 ? Number(process.argv[playIdx + 1]) : 0;
    const stepIdx = process.argv.indexOf('--steps');
    const stepCount = stepIdx > 0 ? Number(process.argv[stepIdx + 1]) : 0;
    win!.webContents.once('did-finish-load', () => {
      setTimeout(() => shotMode(out, atSec, playSec, stepCount), 400);
    });
  }

  ipcMain.handle('studio:mode:set', (_e, next: unknown) => {
    const mode = next === 'replay' ? 'replay' : 'compact';
    return applyStudioMode(mode);
  });
  ipcMain.handle('records:list', () => listRecords(appPaths.recordsDir));
  ipcMain.handle('maps:get', (_e, levelId: unknown, stage: unknown) => loadTerrainMap(appPaths.assetsDir, levelId, stage));
  ipcMain.handle('maps:routes', () => loadRouteData(appPaths.appRoot));
  ipcMain.handle('studio:source:set', (_e, source: StudioSource) => setStudioSource(source));
  ipcMain.handle('sim:get', (e) => pipelineFor(e).sim.current);
  ipcMain.handle('sim:run', (e, req?: { seat?: number; targetRound?: number; seeds?: number; force?: boolean }) => {
    const { sim, engine } = pipelineFor(e);
    return sim.runManual(engine, req ?? {});
  });
  ipcMain.handle('sim:view', (e, req?: { seat?: number | null; futureRound?: number | null; run?: boolean }) => {
    const { sim, engine } = pipelineFor(e);
    return sim.setViewTarget(engine, req ?? {});
  });
  ipcMain.handle('sim:prefs:get', () => liveSimService.preferences);
  ipcMain.handle('sim:prefs:set', (_e, change: unknown) => {
    const prefs = liveSimService.setPreferences(change);
    replaySimService.setPreferences(prefs);
    return prefs;
  });
  ipcMain.handle('overlay:ready', () => overlayController?.overlayRendererReady());
  ipcMain.handle('rail:ready', () => overlayController?.railRendererReady());
  ipcMain.handle('overlay:status:get', () => overlayController?.getStatus() ?? null);
  ipcMain.handle('overlay:prefs:get', () => overlayController?.getPreferences() ?? null);
  ipcMain.handle('overlay:prefs:set', (_e, patch: unknown) => overlayController?.setPreferences(patch) ?? null);
  ipcMain.handle('overlay:layout:reset', () => overlayController?.resetLayout() ?? null);
  ipcMain.handle('overlay:start', (_e, hwnd?: string) => overlayController?.start(hwnd) ?? null);
  ipcMain.handle('window:minimize-to-tray', () => {
    hideMainToTray();
  });
  ipcMain.handle('overlay:preview', () => (buildFeatures.devFeatures ? overlayController?.startPreview() ?? null : null));
  ipcMain.handle('overlay:stop', () => { overlayController?.stop(); return overlayController?.getStatus() ?? null; });
  ipcMain.handle('overlay:unlock:toggle', () => overlayController?.toggleHotkeyUnlock('ui') ?? false);
  ipcMain.handle('overlay:widgets-hidden:toggle', () => overlayController?.toggleWidgetsHidden() ?? false);
  ipcMain.handle('overlay:hover-interactive', (_e, on: unknown) => { overlayController?.setHoverInteractive(Boolean(on)); });
  ipcMain.handle('overlay:drawer:state', (_e, on: unknown) => { overlayController?.setDrawerOpen(Boolean(on)); });
  ipcMain.handle('overlay:modal:open', (_e, tab: unknown) => { overlayController?.openModal(tab); });
  ipcMain.handle('overlay:wave-plan:toggle', () => { overlayController?.toggleWavePlanExpand('ui'); });
  ipcMain.handle('overlay:calibrate:set', (_e, on: unknown) => { overlayController?.setCalibrating(Boolean(on)); });
  ipcMain.handle('overlay:open-studio', () => {
    showMainWindow();
  });

  if (buildFeatures.devFeatures) {
    const { extractVideoFrame, getVideoMeta, localImageToFileUrl } = require('./video-frames') as typeof import('./video-frames');
    const { SklandClient: SklandClientCtor } = require('./skland') as typeof import('./skland');
    const sklandClient: SklandClient = new SklandClientCtor(app.getPath('userData'));
    const reviewCache = new Map<string, { sig: string; review: MatchReview }>();
    const getCachedReview = (targetFile: string): MatchReview => {
      const resolved = path.resolve(targetFile);
      let sig = '';
      try {
        const st = fs.statSync(resolved);
        sig = `${st.mtimeMs}:${st.size}`;
      } catch { /* ignore */ }
      const hit = reviewCache.get(resolved);
      if (hit && sig && hit.sig === sig) return hit.review;
      const record = replay.loaded;
      const rec = record && path.resolve(record.file) === resolved ? record : readRecord(resolved);
      const rev = buildMatchReview(rec, chess, appPaths.assetsDir);
      if (sig) reviewCache.set(resolved, { sig, review: rev });
      return rev;
    };

    ipcMain.handle('review:open', (_e, file?: string) => {
      const target = typeof file === 'string' && file ? file : (replay.loaded?.file ?? null);
      reviewWindow?.open(target);
    });
    ipcMain.handle('review:ready', () => reviewWindow?.rendererReady() ?? null);
    ipcMain.handle('review:analyze', (_e, file: string) => {
      const target = typeof file === 'string' && file ? file : replay.loaded?.file;
      if (!target || !fs.existsSync(target)) throw new Error('找不到指定的对局记录');
      return getCachedReview(target);
    });
    ipcMain.handle('review:history-stats', (_e, file?: string) => {
      const target = typeof file === 'string' && file ? file : replay.loaded?.file;
      if (!target || !fs.existsSync(target)) throw new Error('找不到指定的对局记录');
      const rev = getCachedReview(target);
      return summarizeLocalHistory(appPaths.recordsDir, rev, chess);
    });
    ipcMain.handle('review:save-pasted-image', (_e, payload?: { recordName?: string; slotId?: string; dataUrl?: string }) => {
      let pngBuf: Buffer | null = null;
      if (payload?.dataUrl && typeof payload.dataUrl === 'string') {
        const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(payload.dataUrl);
        if (m) pngBuf = Buffer.from(m[2], 'base64');
      }
      if (!pngBuf || pngBuf.length < 32) {
        const img = (clipboard as unknown as { readImage(): Electron.NativeImage }).readImage();
        if (!img || img.isEmpty()) return null;
        pngBuf = img.toPNG();
      }
      if (!pngBuf || pngBuf.length < 32) return null;
      const safeSeg = (s: string, fallback: string) =>
        String(s || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 48) || fallback;
      const mediaDir = path.join(appPaths.recordsDir, 'drafts', 'media');
      fs.mkdirSync(mediaDir, { recursive: true });
      const fname = `${safeSeg(payload?.recordName || '', 'match')}_${safeSeg(payload?.slotId || '', 'clip')}_${Date.now()}.png`;
      const outPath = path.join(mediaDir, fname);
      fs.writeFileSync(outPath, pngBuf);
      return { path: outPath, url: localImageToFileUrl(outPath) };
    });
    ipcMain.handle('review:skland:status', () => sklandClient.getStatus());
    ipcMain.handle('review:skland:save-auth', (_e, cred: string, uid?: string) => sklandClient.saveAuth(cred, uid));
    ipcMain.handle('review:skland:clear-auth', () => sklandClient.clearAuth());
    ipcMain.handle('review:skland:fetch', (_e, seasonId?: string) => {
      const bondNames = new Map<string, string>();
      for (const [id, def] of chess.bonds.entries()) bondNames.set(id, def.name);
      return sklandClient.fetchGarrisonSummary(typeof seasonId === 'string' ? seasonId : '', bondNames);
    });
    ipcMain.handle('review:draft:load', (_e, recordName: string) => reviewWindow?.loadDraft(recordName) ?? null);
    ipcMain.handle('review:draft:save', (_e, recordName: string, draft: unknown) => reviewWindow?.saveDraft(recordName, draft) ?? null);
    const allowedReviewFolders = new Set<string>([appPaths.exportsDir, appPaths.recordsDir, appPaths.writableRoot]);
    const isAllowedPath = (target: string, roots: Iterable<string>) => {
      const resolved = path.resolve(target);
      for (const base of roots) {
        if (!base) continue;
        const resolvedBase = path.resolve(base);
        if (resolved === resolvedBase || isStrictlyInside(resolved, resolvedBase)) return true;
      }
      return false;
    };
    ipcMain.handle('review:pick-dir', async () => {
      const res = await dialog.showOpenDialog({
        title: '选择攻略导出目录',
        defaultPath: appPaths.exportsDir,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (res.canceled || !res.filePaths.length) return null;
      allowedReviewFolders.add(res.filePaths[0]);
      return res.filePaths[0];
    });
    ipcMain.handle('review:export', async (_e, payload: any) => {
      if (!reviewWindow) throw new Error('复盘窗口未初始化');
      const result = await reviewWindow.exportGuide(payload);
      if (result && typeof (result as any).outDir === 'string') {
        allowedReviewFolders.add((result as any).outDir);
      }
      return result;
    });
    ipcMain.handle('review:open-folder', (_e, dir: string) => {
      if (typeof dir === 'string' && dir && isAllowedPath(dir, allowedReviewFolders) && fs.existsSync(dir)) {
        return shell.openPath(dir);
      }
      return '';
    });
    ipcMain.handle('review:video-meta', (_e, videoFile: string | null) => getVideoMeta(videoFile));
    ipcMain.handle('review:video-frame', (_e, videoFile: string, absMs: number, fallbackT0?: number) =>
      extractVideoFrame(videoFile, absMs, fallbackT0));
    ipcMain.handle('review:pick-image', async () => {
      const res = await dialog.showOpenDialog({
        title: '选择实机截图文件',
        properties: ['openFile'],
        filters: [{ name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
      });
      if (res.canceled || !res.filePaths.length) return null;
      const filePath = res.filePaths[0];
      return { path: filePath, url: localImageToFileUrl(filePath) };
    });
    ipcMain.handle('review:image-url', (_e, filePath: string) => localImageToFileUrl(filePath));
  } else {
    ipcMain.handle('review:open', () => undefined);
  }
  ipcMain.handle('records:reveal', (_e, file: string) => {
    if (typeof file !== 'string' || !file) return;
    const resolved = path.resolve(file);
    const recordsRoot = path.resolve(appPaths.recordsDir);
    if ((resolved === recordsRoot || isStrictlyInside(resolved, recordsRoot)) && fs.existsSync(resolved)) {
      shell.showItemInFolder(resolved);
    }
  });

  ipcMain.handle('records:context-menu', (_e, file: string) => {
    if (!win || win.isDestroyed() || typeof file !== 'string' || !file) return;
    const companionVideo = findRecordCompanionVideo(file);
    const liveDir = path.join(appPaths.recordsDir, 'live');
    // 连续监听第二局起，原始 pcap 和当前录像可能位于两个不同的目录。
    const protectedPath = (target: string) => {
      if (!live) return false;
      const status = live.current;
      const pcap = status.capture?.pcap ?? liveStatus?.capture?.pcap;
      const dirs = [status.dir, liveStatus?.dir, pcap && path.dirname(pcap)];
      return dirs.some(dir => dir && (!path.relative(dir, target) ||
        isStrictlyInside(target, dir) || isStrictlyInside(dir, target)));
    };
    const canDelete = () => !path.relative(appPaths.recordsDir, path.dirname(file))
      && file.toLowerCase().endsWith('.jsonl') && fs.existsSync(file) && !protectedPath(file);
    const handleDeletedRecord = () => {
      if (replay.loaded && !path.relative(replay.loaded.file, file)) {
        replay.clear();
        if (studioSource === 'replay') {
          studioSource = 'live';
          refreshStudio();
        }
      }
      if (win && !win.isDestroyed()) win.webContents.send('records:changed', { deleted: file });
    };
    const showDeleteError = (err: unknown) => {
      if (win && !win.isDestroyed()) {
        void dialog.showMessageBox(win, {
          type: 'error',
          title: '删除失败',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    };
    const menu = Menu.buildFromTemplate([
      {
        label: '在资源管理器中定位记录 (.jsonl)',
        enabled: fs.existsSync(file),
        click: () => {
          shell.showItemInFolder(file);
        },
      },
      companionVideo
        ? {
            label: '在资源管理器中定位同期录像',
            click: () => {
              shell.showItemInFolder(companionVideo);
            },
          }
        : {
            label: '打开录像与抓包目录',
            click: () => {
              const target = fs.existsSync(liveDir) ? liveDir : appPaths.recordsDir;
              fs.mkdirSync(target, { recursive: true });
              void shell.openPath(target);
            },
          },
      { type: 'separator' },
      {
        label: '移至回收站（仅删记录）…',
        enabled: canDelete(),
        click: () => {
          if (!win || win.isDestroyed() || !canDelete()) return;
          void dialog
            .showMessageBox(win, {
              type: 'warning',
              buttons: ['移至回收站', '取消'],
              defaultId: 1,
              cancelId: 1,
              noLink: true,
              title: '删除对局记录',
              message: `确定将「${path.basename(file)}」移至回收站吗？`,
              detail: '仅删除该 .jsonl 对局记录文件（可从 Windows 回收站还原），不会删除 live/ 目录下的原始抓包与录像。',
            })
            .then(async ({ response }) => {
              if (response !== 0) return;
              try {
                if (!canDelete()) throw new Error('记录不存在或正在监听中使用');
                await shell.trashItem(file);
                handleDeletedRecord();
              } catch (err) {
                showDeleteError(err);
              }
            });
        },
      },
      {
        label: '完全删除（含抓包与录像）…',
        enabled: canDelete(),
        click: () => {
          if (!win || win.isDestroyed() || !canDelete()) return;
          const plan = collectRecordCleanupPlan(file, appPaths.recordsDir);
          const conflicts = () => plan.targets.some(target => protectedPath(target.path));
          if (conflicts()) {
            showDeleteError(new Error('该记录关联正在写入的抓包目录，请在停止监听后完全删除，或仅将记录移至回收站。'));
            return;
          }
          const itemLines = plan.targets.map((t) => `• ${t.label}（${formatBytes(t.bytes)}）`);
          const detailParts = [
            `将永久删除以下 ${plan.targets.length} 项（不可从回收站还原，共释放 ${formatBytes(plan.totalBytes)}）：`,
            ...itemLines,
          ];
          if (plan.preservedSharedPcaps.length) {
            detailParts.push(
              '',
              `注意：${plan.preservedSharedPcaps.join('、')} 仍被同批连续监听的其他对局共用，将予以保留；删除同批最后一局时会自动一并清理。`,
            );
          }
          void dialog
            .showMessageBox(win, {
              type: 'warning',
              buttons: ['完全删除', '取消'],
              defaultId: 1,
              cancelId: 1,
              noLink: true,
              title: '完全删除对局记录',
              message: `确定完全删除「${path.basename(file)}」及原始抓包与录像吗？`,
              detail: detailParts.join('\n'),
            })
            .then(({ response }) => {
              if (response !== 0) return;
              try {
                // 确认对话框打开期间可能已开始另一局。
                if (!canDelete() || conflicts()) throw new Error('记录不存在或关联目录正在监听中使用');
                executeRecordFullDelete(plan);
                handleDeletedRecord();
              } catch (err) {
                showDeleteError(err);
              }
            });
        },
      },
    ]);
    menu.popup({ window: win });
  });

  ipcMain.handle('app:info', () => {
    const sim = readSimEngineMeta();
    const assetsHealth = inspectAssetsHealth(appPaths.assetsDir);
    return {
      version: readPackageVersion(),
      isPackaged: appPaths.isPackaged,
      devFeatures: buildFeatures.devFeatures,
      channel: buildFeatures.channel,
      spSource: sim.source,
      spCommit: sim.commit,
      spDate: sim.date,
      spRoot: appPaths.spRoot,
      recordsDir: appPaths.recordsDir,
      writableRoot: appPaths.writableRoot,
      logsDir: appPaths.logsDir,
      assetsDir: appPaths.assetsDir,
      assetsHealth,
    };
  });

  ipcMain.handle('app:open-app-dir', async () => {
    const target = appPaths.isPackaged ? path.dirname(appPaths.runtimeRoot) : appPaths.appRoot;
    const err = await shell.openPath(target);
    if (err) throw new Error(err);
    return target;
  });

  ipcMain.handle('app:open-data-dir', async () => {
    fs.mkdirSync(appPaths.writableRoot, { recursive: true });
    const err = await shell.openPath(appPaths.writableRoot);
    if (err) throw new Error(err);
    return appPaths.writableRoot;
  });

  ipcMain.handle('app:open-logs-dir', async () => {
    appLogger.ensureDir();
    const err = await shell.openPath(appPaths.logsDir);
    if (err) throw new Error(err);
    return appPaths.logsDir;
  });

  ipcMain.handle('record:open', (_e, file: string) => openRecordFile(file));

  ipcMain.handle('replay:play', () => { if (studioSource === 'replay') replay.play(); });
  ipcMain.handle('replay:pause', () => replay.pause());
  ipcMain.handle('replay:speed', (_e, v: number) => replay.setSpeed(v));
  ipcMain.handle('replay:step', () => { if (studioSource === 'replay') replay.step(); });
  ipcMain.handle('replay:seek', (_e, ms: number) => { if (studioSource === 'replay') replay.seek(ms); });
  ipcMain.handle('replay:seekAt', (_e, abs: number) => { if (studioSource === 'replay') replay.seekAt(abs); });
  ipcMain.handle('replay:restart', () => { if (studioSource === 'replay') replay.restart(); });
  ipcMain.handle('replay:skipbattle', (_e, on: boolean) => replay.setSkipBattle(Boolean(on)));

  // ---------------------------------------------------------------- 监听游戏（阶段 3）
  ipcMain.handle('live:windows', async () => {
    const npcapReady = npcapPresent();
    const rawCap = findCapturer(appPaths.capturerExe);
    const cap =
      rawCap?.kind === 'dumpcap' && (!appPaths.liveCaptureScript || !fs.existsSync(appPaths.liveCaptureScript))
        ? null
        : rawCap;
    const capturerReady = Boolean(cap);
    const etwReady = etwAvailable() && cap?.kind === 'builtin';
    const canCapture = (npcapReady && capturerReady) || etwReady;
    const defaultBackend: 'npcap' | 'etw' | null =
      npcapReady && capturerReady ? 'npcap' : etwReady ? 'etw' : null;
    let windows: Awaited<ReturnType<typeof listWindows>> = [];
    try {
      windows = await listWindows(appPaths.winHelperExe);
    } catch (e) {
      appLogger.warn('live', 'enumerate windows failed', {
        error: e instanceof Error ? e.message : String(e),
      });
    }
    const autoWin = pickAutoGameWindow(windows);
    const gameWins = windows
      .filter((w) => /明日方舟|arknights|unitywndclass/i.test(`${w.title} ${w.className}`))
      .slice(0, 6)
      .map((w) => ({ hwnd: w.hwnd, cls: w.className, title: w.title }));
    const winSig = JSON.stringify({ npcapReady, etwReady, capturer: cap?.kind ?? null, picked: autoWin?.hwnd ?? null, gameWins });
    if (winSig !== lastWinLogSig) {
      lastWinLogSig = winSig;
      appLogger.info('live', 'enumerate windows', {
        total: windows.length,
        npcapReady,
        etwReady,
        defaultBackend,
        capturer: cap?.kind ?? null,
        autoPicked: autoWin ? { hwnd: autoWin.hwnd, cls: autoWin.className, title: autoWin.title } : null,
        candidates: gameWins,
      });
    }
    return {
      windows,
      canCapture,
      npcapReady,
      etwReady,
      defaultBackend,
      capturerReady,
      capturerKind: cap?.kind ?? null,
      encoder: findFfmpeg() ? 'ffmpeg' : 'mjpeg-avi',
    };
  });

  ipcMain.handle('live:open-npcap', () => shell.openExternal('https://npcap.com/#download'));

  ipcMain.handle('live:open-video-dir', async () => {
    const liveDir = path.join(appPaths.recordsDir, 'live');
    const target = fs.existsSync(liveDir) ? liveDir : appPaths.recordsDir;
    fs.mkdirSync(target, { recursive: true });
    const err = await shell.openPath(target);
    if (err) throw new Error(err);
    return target;
  });

  // 网卡枚举要起外部进程，单独一个通道，别把窗口列表也拖慢
  ipcMain.handle('live:interfaces', async (_e, rawBackend?: unknown, rawForce?: unknown) => {
    const backend = normalizeCaptureBackend(rawBackend);
    const force = Boolean(rawForce);
    const list = await listInterfaces(force, appPaths.capturerExe, backend);
    const summary = list.map((n) => ({
      i: n.index,
      name: n.name,
      desc: n.desc,
      ip: n.ip,
      virt: n.virtual,
      rec: n.recommended,
      backend: n.backend,
    }));
    const egress = getLastNetEgress();
    const egressAdapter = getLastEgressInfo();
    const nicSig = JSON.stringify({ backend, egress, egressAdapter, summary });
    if (nicSig !== lastNicLogSig) {
      lastNicLogSig = nicSig;
      appLogger.info('live', 'enumerate interfaces', { backend, egress, egressAdapter, count: list.length, list: summary });
    }
    return list;
  });

  const videoPrefsFile = path.join(app.getPath('userData'), 'video-preferences.json');
  let videoPrefs: VideoPreferences = loadVideoPreferences(videoPrefsFile);
  ipcMain.handle('live:video-prefs:get', () => ({ ...videoPrefs }));
  ipcMain.handle('live:video-prefs:set', (_e, change: unknown) => {
    videoPrefs = saveVideoPreferences(videoPrefsFile, normalizeVideoPreferences(change, videoPrefs));
    return { ...videoPrefs };
  });

  ipcMain.handle('live:start', (_e, opts: {
    hwnd?: string;
    title?: string;
    captureMethod?: string;
    recordVideo?: boolean;
    continuous?: boolean;
    preset?: string;
    fps?: number;
    bitrateKbps?: number;
    quality?: number;
    width?: number;
    height?: number;
    seat?: number;
    ifIndex?: number;
    ifName?: string;
    captureBackend?: CaptureBackend;
  }) => {
    if (live) throw new Error('已经在监听中');
    appLogger.info('live', 'live:start requested', {
      hwnd: opts.hwnd ?? 'auto',
      captureBackend: opts.captureBackend ?? 'auto',
      ifIndex: opts.ifIndex ?? null,
      ifName: opts.ifName ?? null,
      recordVideo: opts.recordVideo ?? null,
      continuous: opts.continuous ?? true,
    });
    const browsing = studioMode === 'replay' && studioSource === 'replay' && replay.hasRecord();
    liveStatus = null;
    liveStartedAt = Date.now();
    const session = new LiveSession(appPaths.liveCaptureScript, appPaths.capturerExe);
    const generation = ++liveGeneration;
    live = session;
    if (!browsing) {
      studioSource = 'live';
      replay.pause();
    }
    // start 会重发悬浮窗缓存，先将离线预览的帧和推演一起换掉。
    resetLiveEngine();
    broadcastLive(true, true);
    if (!isAutomatedShot) overlayController?.start(opts.hwnd);
    liveTimer = setInterval(() => broadcastLive(), 60);
    session.on('prematch', ({ frames: pmFrames }: { frames?: Frame[] }) => {
      if (live !== session || !Array.isArray(pmFrames) || !pmFrames.length) return;
      if (liveStream.engine.current.round > 0) return;
      resetLiveEngine();
      for (const pf of pmFrames) liveStream.pushFrame(pf);
      broadcastLive(true);
    });
    session.on('prematch-clear', () => {
      if (live !== session || liveStream.engine.current.round > 0) return;
      resetLiveEngine();
      broadcastLive(true);
    });
    session.on('match-start', (info?: { prematchFrames?: Frame[]; stamp?: string; dir?: string; matchIndex?: number }) => {
      if (live !== session) return;
      liveStartedAt = Date.now();
      resetLiveEngine();
      const matchStamp = typeof info?.stamp === 'string' && info.stamp.trim()
        ? info.stamp.trim()
        : info?.dir ? path.basename(info.dir) : '';
      liveSimService.setCalibrationMatchId(matchStamp
        ? `live:${matchStamp}`
        : info?.matchIndex != null ? `live:${info.matchIndex}-${Date.now()}` : null);
      if (Array.isArray(info?.prematchFrames)) {
        for (const pf of info.prematchFrames) liveStream.pushFrame(pf);
      }
      broadcastLive(true);
    });
    session.on('match-end', () => {
      if (live !== session) return;
      // 单局结束回到等待下一局时，立即清空侧栏上一场详情（HUD/棋盘/盟约/敌情/日志/推演）
      liveStatus = session.current;
      replay.setDeferAuto(liveStatus.phase === 'playing');
      liveStartedAt = Date.now();
      resetLiveEngine();
      broadcastLive(true);
    });
    session.on('status', (st: LiveStatus) => {
      if (live !== session) return;
      liveStatus = st;
      replay.setDeferAuto(st.phase === 'playing');
      syncManagedHotkeys();
      refreshTrayMenu();
      broadcastLive(true);
    });
    session.on('frames', (batch: Frame[]) => {
      if (live !== session) return;
      liveStatus = session.current;
      for (const f of batch) liveStream.pushFrame(f);
      broadcastLive();
    });
    session.on('hotkey', (ev: { key: string; fg: string }) => {
      if (live !== session) return;
      if (overlayController?.isActive()) {
        overlayController.handleElevatedHotkey(ev.key, ev.fg);
      } else if (ev.key === 'F8') {
        addMark('', true);
      }
    });
    session.on('saved', ({ file, dir: matchDir, continuing }: { file: string; dir?: string; continuing?: boolean }) => {
      if (live !== session) return;
      // 监听期间打的点跟着记录走一份，之后按记录名就能找到
      const dir = matchDir || liveStatus?.dir;
      if (dir) {
        const src = path.join(dir, 'markers.jsonl');
        const dst = path.join(appPaths.recordsDir, 'markers', `${path.basename(file).replace(/\.jsonl$/, '')}.jsonl`);
        try {
          if (fs.existsSync(src)) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst);
          }
        } catch {
          /* 拷贝失败不影响主流程 */
        }
      }
      // 包括停止监听时落盘的最后一局，保存事件只刷新列表。
      sendStudio('live:saved', { file: path.basename(file), continuing: Boolean(continuing) });
    });
    session.on('finished', (st: LiveStatus) => {
      if (live !== session) return;
      liveStatus = st;
      const capLog = session.captureLogFile();
      if (capLog) appLogger.mirrorFileTail('capture', capLog);
      if (st.phase === 'error') {
        appLogger.error('live', 'session finished with error', { message: st.message, error: st.error });
        overlayController?.stop();
        if (!isAutomatedShot) showMainWindow();
      } else {
        appLogger.info('live', 'session finished', { phase: st.phase, savedCount: st.savedCount, message: st.message });
      }
      finishLive();
    });
    const effVideo = normalizeVideoPreferences(
      {
        ...(opts.recordVideo != null ? { enabled: Boolean(opts.recordVideo) } : {}),
        ...(opts.preset != null ? { preset: opts.preset as VideoPreferences['preset'] } : {}),
        ...(opts.width != null ? { width: opts.width } : {}),
        ...(opts.height != null ? { height: opts.height } : {}),
        ...(opts.fps != null ? { fps: opts.fps } : {}),
        ...(opts.bitrateKbps != null ? { bitrateKbps: opts.bitrateKbps } : {}),
        ...(opts.quality != null ? { quality: opts.quality } : {}),
      },
      videoPrefs ?? DEFAULT_VIDEO_PREFERENCES,
    );
    const studioParentHwnd = (() => {
      if (!win || win.isDestroyed() || typeof win.getNativeWindowHandle !== 'function') return undefined;
      try {
        const h = win.getNativeWindowHandle();
        return h.length >= 8 ? h.readBigUInt64LE().toString() : String(h.readUInt32LE());
      } catch {
        return undefined;
      }
    })();
    liveStartTask = session
      .start({
        ...opts,
        parentHwnd: studioParentHwnd,
        resolveWindow: async () => {
          const attached = overlayController?.getTargetWindow();
          if (attached) return attached;
          const wins = await listWindows(appPaths.winHelperExe);
          const hit = pickAutoGameWindow(wins);
          return hit ? { hwnd: hit.hwnd, title: hit.title } : null;
        },
        recordVideo: effVideo.enabled,
        captureMethod: opts.captureMethod ?? (effVideo.captureMethod && effVideo.captureMethod !== 'auto' ? effVideo.captureMethod : undefined),
        continuous: opts.continuous ?? true,
        preset: effVideo.preset,
        width: effVideo.width,
        height: effVideo.height,
        fps: effVideo.fps,
        bitrateKbps: effVideo.bitrateKbps,
        quality: effVideo.quality,
        nameForRecord: (frames, seat, stamp) => {
          const fakeRec: MatchRecord = {
            header: {
              type: 'header',
              schema: 1,
              createdAt: new Date().toISOString(),
              seat,
              source: 'battle.pcapng',
              app: 'arknights-live/0.1',
            },
            frames,
            duration: frames.length ? frames[frames.length - 1].t - frames[0].t : 0,
            file: path.join(appPaths.recordsDir, `${stamp}_live.jsonl`),
          };
          return suggestRecordName(buildMatchReview(fakeRec, chess), stamp);
        },
        versionForRecord: (frames) => detectVersionFromRecord({ frames }, chess),
        onLog: appLogger.scoped('live'),
        dataDir: appPaths.dataDir,
        recordsDir: appPaths.recordsDir,
        scriptDir: appPaths.scriptsDir,
      })
      .then(() => {
        if (live !== session || generation !== liveGeneration) return;
        appLogger.info('live', 'session started successfully');
        syncManagedHotkeys();
        refreshTrayMenu();
        // 监听启动成功后，自动将紧凑主面板收进右下角系统托盘，让玩家无缝切回游戏
        if (!isAutomatedShot && tray && studioMode === 'compact') {
          hideMainToTray();
        }
      })
      .catch(async (e: unknown) => {
        if (live !== session) return;
        const msg = e instanceof Error ? e.message : String(e);
        appLogger.error('live', 'session start failed', { error: msg });
        // 启动失败也要关掉已连接的窗口/抓包与悬浮跟随资源；主面板保持可见以展示报错
        overlayController?.stop();
        await session.stop();
        const capLog = session.captureLogFile();
        if (capLog) appLogger.mirrorFileTail('capture', capLog);
        if (generation !== liveGeneration) return;
        liveStatus = { ...session.current, phase: 'error', message: `启动失败：${msg}`, error: msg };
        if (live === session) {
          finishLive();
        } else {
          if (studioSource === 'live') broadcastLive(true);
          sendLiveStatus(true);
        }
        if (!isAutomatedShot) showMainWindow();
        refreshTrayMenu();
      });
    refreshTrayMenu();
    return true;
  });

  ipcMain.handle('mark:add', (_e, note?: string) => addMark(typeof note === 'string' ? note : ''));

  ipcMain.handle('live:stop', async () => {
    appLogger.info('live', 'live:stop requested', { hasLive: Boolean(live), phase: liveStatus?.phase ?? null });
    overlayController?.stop();
    if (!live) {
      refreshTrayMenu();
      return null;
    }
    const session = live;
    // 不让仍在初始化的旧 start 在 stop 之后重新创建抓包定时器。
    await liveStartTask;
    if (live !== session) return liveStatus;
    const st = await session.stop();
    if (live !== session) return st;
    liveStatus = st;
    finishLive();
    refreshTrayMenu();
    return st;
  });

  // 渲染进程就绪：把当前状态推一次（首次加载、以及截图模式的时序都靠它兜底）
  ipcMain.handle('ui:ready', () => {
    uiReady = true;
    refreshStudio();
  });

  // 初始化热键托管（离线态由 Electron globalShortcut 管理；监听中自动无缝交接给提权 ak-cap.exe RegisterHotKey）
  syncManagedHotkeys();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showMainWindow();
  });
});

app.on('before-quit', (e) => {
  forceQuit = true;
  if (!live || closingConfirmed || isAutomatedShot) return;
  e.preventDefault();
  if (closingInProgress) return;
  closingInProgress = true;
  void stopLiveGracefully().finally(() => {
    closingConfirmed = true;
    closingInProgress = false;
    app.quit();
  });
});

app.on('will-quit', () => {
  clearHotkeyRetry();
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
  overlayController?.dispose();
  reviewWindow?.dispose();
  disposePipelines();
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
