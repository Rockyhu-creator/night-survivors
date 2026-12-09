import { CONFIG, DIFFICULTIES, expForLevel, expScaleForTime, unlockInCollection, SOUL_REWARDS, ALTAR, SKILL_TREE, BLOODLINES, FATE_EVENTS, RUN_MILESTONES, ENDGAME_BOSS_TIME, GAME_HARD_CAP, loadSouls, saveSouls, addSouls, isUnlocked, getSelectedBloodline, setSelectedBloodline, isBloodlineUnlocked, grantAchievement, computeAutoThreat, threatTier, TL_SOUL_MUL_PER_LEVEL, TL_EXP_MUL_PER_LEVEL, getSelectedPet } from './data.js';
import { loadAssets, loadAssetsLazy, sprite } from './assets.js';
import { Input, Camera } from './engine.js';
import { Player, EnemyManager } from './entities.js';
import { WeaponSystem } from './weapons.js';
import { PickupSystem, FXSystem } from './systems.js';
import { PetSystem } from './pet.js';
import { UpgradeSystem } from './upgrade.js';
import { fireUlt } from './ultimates.js';
import { UIManager } from './ui.js';
import { findEvolvableRecipes, performEvolution } from './evolution.js';
import { AudioManager } from './audio.js';

const STEP = 1 / 60;

// v4.0 P4-2 连杀 Combo：窗口内连续击杀累加计数，超时或受击断连；经验分段乘区
const COMBO = {
  WINDOW: 3, // 连杀窗口（秒）：窗口内无新击杀则断连
  // 经验乘区，按 combo 阈值从高到低匹配（命中第一个满足的）
  MULS: [
    { at: 50, mul: 1.5 },
    { at: 25, mul: 1.25 },
    { at: 10, mul: 1.1 },
  ],
};

// v4.0 P5-2 移动端真机门禁：单帧主线程耗时仪表（EMA 平滑）+ 预算常量
const PERF_BUDGET = {
  touch: 12,    // 触屏设备：单帧预算 ≤12ms（60fps 留余量给合成/输入）
  desktop: 16.6, // 桌面设备：单帧预算 ≤16.6ms（标准 60fps 帧时）
};

// 首屏加载幕进度回调：驱动 #load-bar-fill 宽度 / #load-pct 文本 / aria-valuenow
function setLoadingProgress(p) {
  const pct = Math.max(0, Math.min(100, Math.round(p * 100)));
  const fill = document.getElementById('load-bar-fill');
  const label = document.getElementById('load-pct');
  const loading = document.getElementById('loading');
  if (fill) fill.style.width = `${pct}%`;
  if (label) label.textContent = `${pct}%`;
  if (loading) loading.setAttribute('aria-valuenow', String(pct));
}

export class Game {
  constructor() {
    this.canvas = null;
    this.ctx = null;
    this.state = 'loading';
    this.time = 0;
    this.kills = 0;
    this.tookDamage = false;
    this.expQueue = 0;
    this.accumulator = 0;
    this.lastTs = 0;
    this._perfEMA = 0;        // v4.0 P5-2 单帧耗时 EMA（ms）
    this._perfOverWarned = false;
    this.rerollsLeft = 3;
    this.banishesLeft = 3;
    this.bossKills = 0;
    this.soulGainMul = 1;
    this.runSouls = 0;
    this.totalSouls = 0;
    this.combo = 0;          // v4.0 P4-2 连杀计数（startRun 重置）
    this.comboTimer = 0;     // 连杀窗口倒计时（秒）
    // ===== P0 新增：奥义 / 命运抉择 / Build 复盘（startRun 统一重置）=====
    this.ultReadyAt = 0;     // 奥义就绪时刻（固定 CD：time >= ultReadyAt 即可释放）
    this.ultCount = 0;       // 本局奥义释放次数（里程碑 badge_ultimate 用）
    this.fateTimer = 0;      // 命运抉择倒计时（首发 ≈150s，之后 2~3min 随机重掷）
    this.damageDealt = 0;    // 本局总伤害（weapons.hitEnemy 埋点累加）
    this.dpsPeak = 0;        // DPS 峰值（step 内 1s 滚动窗口采样）
    this._dpsSampleTimer = 1;
    this._dpsWindowBase = 0; // 上个采样窗口的 damageDealt 基线
    this.runMilestones = []; // 本局获得的里程碑徽章 id 列表（结算展示）
    this._milestoneFired = new Set(); // 已触发里程碑（防重复，仿 bossSpawned）
    this.difficulty = DIFFICULTIES.normal;
    this.bloodline = 'wanderer';
    // v4.0 P1 威胁等级 TL：threatAuto=局外投入折算(只读)，threatWager=玩家开局偏移(可负=下调兜底)，
    // threatLevel=最终生效值（statScale / effSpawnMul / 灵魂经验回报统一读它）。
    this.threatAuto = 0;
    this.threatWager = 0;
    this.threatLevel = 0;
    // 相机纵向锚点：0.5=居中；竖屏下由 resize() 改为 0.42（玩家偏上，避免手指遮挡下方视野）
    this.cameraAnchorY = 0.5;
    this.groundPattern = null;
    this._vignetteCanvas = null; // 暗角离屏缓存：避免每帧 createRadialGradient
    this.decals = [];
    this.generateDecals();
  }

  generateDecals() {
    // 预生成一片 3000x3000 区域内的环境装饰（墓碑/枯木/碎石），相机移动时只画视野内的
    this.decals.length = 0;
    let seed = 12345;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    // 装饰密度 [PLACEHOLDER]：260→150 约降 42%，整体更通透；真机可微调 120~180
    const COUNT = 150;
    // 加权随机：大件(墓碑/枯木/碎石)少、小件(枯骨/十字架)多，呈现自然散落墓园
    const weights = [2, 2, 3, 5, 4]; // tomb, wood, rubble, bone, cross
    const wsum = weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < COUNT; i += 1) {
      let r = rand() * wsum;
      let kind = 0;
      for (let k = 0; k < weights.length; k += 1) {
        if (r < weights[k]) { kind = k; break; }
        r -= weights[k];
      }
      // 大件缩放偏大、小件(枯骨/十字架)偏小，强化“散落点缀”观感
      let sBase, sVar;
      if (kind === 3) { sBase = 0.5; sVar = 0.45; }       // 枯骨：小
      else if (kind === 4) { sBase = 0.6; sVar = 0.4; }   // 十字架：中小
      else { sBase = 0.8; sVar = 0.5; }                   // 墓碑/枯木/碎石
      this.decals.push({
        x: (rand() - 0.5) * 3000,
        y: (rand() - 0.5) * 3000,
        kind,
        s: sBase + rand() * sVar,
        flip: rand() > 0.5,
      });
    }
  }

  init() {
    this.canvas = document.getElementById('game-canvas');
    this.ctx = this.canvas.getContext('2d');
    // DPR 去虚：backing store 按设备像素比放大（封顶 2x，避免 3x 手机内存爆炸），
    // 再用 setTransform 把绘制坐标缩回逻辑分辨率，CSS 尺寸保持逻辑像素 → 高 DPI 屏锐利不糊。
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.floor(CONFIG.LOGICAL_WIDTH * this.dpr);
    this.canvas.height = Math.floor(CONFIG.LOGICAL_HEIGHT * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.imageSmoothingEnabled = false;

    this.input = new Input();
    this.camera = new Camera();
    this.player = new Player();
    this.player.game = this;  // 注入 game 引用，供玩家渲染按血裔切换精灵
    this.enemies = new EnemyManager(this);
    this.weapons = new WeaponSystem(this);
    this.pickups = new PickupSystem(this);
    this.fx = new FXSystem();
    this.pets = new PetSystem(this);  // v4.4 宠物系统
    this.upgrade = new UpgradeSystem(this);
    this.ui = new UIManager(this);
    this.audio = new AudioManager();

    window.addEventListener('resize', () => this.resize());
    window.addEventListener('keydown', (e) => this.onKey(e));
    // 切后台/切 App 自动进暂停：避免 rAF 停止期间 dt 被截断后敌人瞬移偷袭
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.state === 'playing') this.togglePause();
    });
    this.resize();

    loadAssets((p) => setLoadingProgress(p)).then(() => {
      this.regenerateGroundPattern();
      if (this.state === 'loading') this.state = 'title';
      setLoadingProgress(1);
      const loading = document.getElementById('loading');
      if (loading) loading.hidden = true;
      loadAssetsLazy(); // 关键集完即进标题，懒加载后台跑
    });

    requestAnimationFrame((ts) => this.frame(ts));
  }

  // 重新生成地面 pattern（canvas 重建后调用）
  regenerateGroundPattern() {
    const ground = sprite('ground');
    if (!ground || !this.ctx) return;
    const tile = document.createElement('canvas');
    tile.width = 128;
    tile.height = 128;
    const tctx = tile.getContext('2d');
    tctx.drawImage(ground, 0, 0, 128, 128);
    tctx.fillStyle = 'rgba(46, 36, 72, 0.45)';
    tctx.fillRect(0, 0, 128, 128);
    this.groundPattern = this.ctx.createPattern(tile, 'repeat');
  }

  resize() {
    // 仅触屏设备启用竖屏模式（桌面端缩窗口不触发）
    const isTouchDevice = document.documentElement.classList.contains('touch-device');
    // 手机端锁定竖屏：只要是触屏设备就按竖屏逻辑分辨率渲染，横持时等比缩放居中留黑边，
    // 不再切换横屏布局（产品决定：不支持手机横屏游玩）
    const isPortrait = isTouchDevice;
    // 动态逻辑分辨率：竖屏下保持宽 540，高度按屏幕实际比例计算，铺满全屏无黑边
    // 高度范围 [960, 1400]：下限保证至少和原来一样的视野，上限避免极端狭长手机看到过多内容
    if (isPortrait) {
      // 横持时 innerWidth>innerHeight，用倒数比例保证高度仍在 [960,1400] 竖屏区间
      const rawRatio = window.innerHeight / window.innerWidth;
      const ratio = rawRatio < 1 ? 1 / rawRatio : rawRatio;
      CONFIG.LOGICAL_WIDTH = 540;
      CONFIG.LOGICAL_HEIGHT = Math.max(960, Math.min(1400, Math.round(540 * ratio)));
      document.documentElement.classList.add('portrait');
    } else {
      CONFIG.LOGICAL_WIDTH = 960;
      CONFIG.LOGICAL_HEIGHT = 540;
      document.documentElement.classList.remove('portrait');
    }
    // 竖屏时相机锚点上移：玩家显示在画面 42% 高度处，下方多留视野（手指操作区在下半屏）
    this.cameraAnchorY = isPortrait ? 0.42 : 0.5;
    // DPR 去虚：backing store 随 DPR 放大，setTransform 缩回逻辑分辨率（resize 时重设，避免叠加）
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.floor(CONFIG.LOGICAL_WIDTH * this.dpr);
    this.canvas.height = Math.floor(CONFIG.LOGICAL_HEIGHT * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.ctx.imageSmoothingEnabled = false;
    // 重新生成地面 pattern（canvas 尺寸变化后 pattern 可能失效）
    this.regenerateGroundPattern();
    // 等比缩放居中
    const scale = Math.min(
      window.innerWidth / CONFIG.LOGICAL_WIDTH,
      window.innerHeight / CONFIG.LOGICAL_HEIGHT,
    );
    const w = Math.floor(CONFIG.LOGICAL_WIDTH * scale);
    const h = Math.floor(CONFIG.LOGICAL_HEIGHT * scale);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.canvas.style.left = `${Math.floor((window.innerWidth - w) / 2)}px`;
    this.canvas.style.top = `${Math.floor((window.innerHeight - h) / 2)}px`;
    // 相机重新跟随玩家（避免方向切换后画面错位）
    if (this.player && this.player.x !== undefined) {
      this.camera.x = this.player.x - CONFIG.LOGICAL_WIDTH / 2;
      this.camera.y = this.player.y - CONFIG.LOGICAL_HEIGHT * this.cameraAnchorY;
    }
  }

  showTitle() {
    this.state = 'title';
    this.refreshThreat();
    this.ui.showTitle();
  }

  setDifficulty(id) {
    this.difficulty = DIFFICULTIES[id] || DIFFICULTIES.normal;
    this.refreshThreat(); // tlMax/wagerMax 随难度变 → 重新折算并夹紧玩家偏移
  }

  // ---------- v4.0 P1 威胁等级 TL ----------
  // 重算 TL_auto（读 localStorage 技能树投入）并把玩家偏移夹回合法区间。
  // 下界 -threatAuto（可完全下调回 0 = 新手保护兜底，玩家永不因买技能而卡关）；
  // 上界 +wagerMax（主动加码换灵魂/经验回报）。
  refreshThreat() {
    this.threatAuto = computeAutoThreat(this.difficulty, loadSouls());
    const lo = -this.threatAuto;
    const hi = this.difficulty.wagerMax || 0;
    this.threatWager = Math.max(lo, Math.min(hi, this.threatWager | 0));
    this.threatLevel = Math.max(0, this.threatAuto + this.threatWager);
    return this.threatLevel;
  }

  // 开局面板 ±1 调整：返回调整后的最终 TL
  adjustThreat(delta) {
    this.threatWager = (this.threatWager | 0) + delta;
    return this.refreshThreat();
  }

  // TL 回报乘区（design §1.2「把惩罚变成交易」）：与难度代价 1:1 线性对应，
  // 避免 wager 成为主导策略（§8.5 红线）。下调 TL 时同比例衰减，天然满足"按 实际TL/满TL 衰减"。
  threatSoulMul() { return 1 + TL_SOUL_MUL_PER_LEVEL * this.threatLevel; }
  threatExpMul() { return 1 + TL_EXP_MUL_PER_LEVEL * this.threatLevel; }
  // v4.0 P2 尾：难度感知（design §1.2「终焉 仅 hard 可达」）；normal/easy 即使 TL 拉满也只到 永夜
  threatTierName() { return threatTier(this.threatLevel, this.difficulty?.id).name; }

  // 选择血裔（仅在已解锁时生效）。返回是否成功
  setBloodline(id) {
    if (!isBloodlineUnlocked(id)) return false;
    this.bloodline = id;
    setSelectedBloodline(id);
    return true;
  }

  startRun() {
    this.time = 0;
    this.kills = 0;
    this.tookDamage = false;
    this.expQueue = 0;
    this.accumulator = 0;
    this.rerollsLeft = 3;
    this.banishesLeft = 3;
    this.player.reset();
    this.enemies.reset();
    this.weapons.reset();
    this.pickups.reset();
    this.fx.reset();
    this.pets.reset();  // v4.4 宠物：读 getSelectedPet 初始化出战宠物
    this.upgrade.reset();
    this.camera.x = -CONFIG.LOGICAL_WIDTH / 2;
    this.camera.y = -CONFIG.LOGICAL_HEIGHT * this.cameraAnchorY;
    this.camera.trauma = 0;
    this.audio.uiClick();
    // 注入选定血裔：起始武器 + 属性偏向（S2 开局差异）
    const bl = BLOODLINES.find((b) => b.id === getSelectedBloodline()) || BLOODLINES[0];
    this.bloodline = bl.id;
    if (bl.weapon) {
      this.weapons.addWeapon(bl.weapon, 1, bl.innate);
      unlockInCollection(bl.weapon);
    }
    bl.apply(this);
    // 注入已解锁的祭坛永久增益（灵魂货币长期循环）
    this.soulGainMul = 1;
    for (const a of ALTAR) {
      if (isUnlocked(a.id)) a.apply(this);
    }
    // 注入技能树 v1 已购节点（独立数组，与祭坛并列，不污染 ALTAR 循环；不碰 startRun 其余逻辑）
    const soulsNow = loadSouls();
    for (const n of SKILL_TREE) {
      if (soulsNow.tree.includes(n.id)) n.apply(this);
    }
    // v4.0 P1：本局 TL 定档（局外投入折算 + 玩家开局偏移），供 statScale / effSpawnMul / 回报读取。
    // 放在技能树注入之后：TL 反制的正是这一批局外增益，两者同源同帧敲定。
    this.refreshThreat();
    // 增益可能抬高 maxHp，同步回满血避免开局残血
    this.player.hp = this.player.maxHp;
    this.ui.startGame();
    this.killsByType = {};   // v4.0 P3b-5a：本局击杀计数（落盘在 gameOver/gameWin）
    this.runBountySouls = 0; // v4.0 P4-1：本局精英悬赏累计灵魂（结算时并入奖励）
    this.combo = 0;          // v4.0 P4-2 连杀计数
    this.comboTimer = 0;     // 连杀窗口倒计时（秒）
    // P0 新增：奥义 / 命运抉择 / Build 复盘 每局重置
    this.ultReadyAt = 0;
    this.ultCount = 0;
    this.fateTimer = 150;         // 命运抉择首发 ≈150s [校准]
    this.damageDealt = 0;
    this.dpsPeak = 0;
    this._dpsSampleTimer = 1;
    this._dpsWindowBase = 0;
    this.runMilestones = [];
    this._milestoneFired = new Set();
    this.state = 'playing';
  }

  frame(ts) {
    requestAnimationFrame((t) => this.frame(t));
    const t0 = (typeof performance !== 'undefined') ? performance.now() : 0;
    if (!this.lastTs) this.lastTs = ts;
    let dt = (ts - this.lastTs) / 1000;
    this.lastTs = ts;
    if (dt > 0.25) dt = 0.25;

    if (this.state === 'playing') {
      this.accumulator += dt;
      while (this.accumulator >= STEP) {
        this.accumulator -= STEP;
        this.step(STEP);
      }
      this.render();
      this.ui.update(dt);
    } else if (this.state === 'title' || this.state === 'gameover') {
      this.renderBackdropOnly(dt);
    } else if (this.state === 'upgrading' || this.state === 'paused' || this.state === 'choice') {
      // paused / 升级三选一 / 命运抉择：停 sim；lastTs 持续重置，恢复时 dt 从零起步不累加快进
      this.lastTs = 0;
      this.render();
    }

    // v4.0 P5-2 单帧主线程耗时仪表：测量本帧 JS 工作量（不含 rAF 调度），
    // EMA 平滑 + 预算软告警（不改玩法），结果挂 window.__perfDebug 供真机/QA 读取。
    const cost = (typeof performance !== 'undefined') ? performance.now() - t0 : 0;
    this._recordFrameCost(cost);
  }

  _recordFrameCost(cost) {
    // EMA 平滑单帧耗时，避免单帧抖动造成误告警
    if (this._perfEMA === 0) this._perfEMA = cost;
    else this._perfEMA = this._perfEMA * 0.9 + cost * 0.1;
    const touch = (typeof document !== 'undefined')
      && document.documentElement.classList.contains('touch-device');
    const budget = touch ? PERF_BUDGET.touch : PERF_BUDGET.desktop;
    const over = this._perfEMA > budget;
    if (typeof window !== 'undefined') {
      if (!window.__perfDebug) window.__perfDebug = {};
      const d = window.__perfDebug;
      d.lastFrameMs = cost;
      d.emaMs = this._perfEMA;
      d.budgetMs = budget;
      d.touch = touch;
      d.overBudget = over;
      // 软告警：仅在越界时打一次 console.warn（不计入 console error，不会让 e2e 红），
      // 越界解除后复位；绝不影响任何玩法逻辑。
      if (over && !this._perfOverWarned) {
        this._perfOverWarned = true;
        console.warn(`[perf] 单帧均值 ${this._perfEMA.toFixed(1)}ms 超预算 ${budget}ms（${touch ? '触屏' : '桌面'}）`);
      } else if (!over) {
        this._perfOverWarned = false;
      }
    }
  }

  onKey(e) {
    if (e.code === 'Escape' || e.code === 'KeyP') {
      this.togglePause();
    } else if (e.code === 'KeyM') {
      this.toggleMute();
    } else if (e.code === 'KeyQ') {
      // P0 奥义：仅 playing 态触发（triggerUlt 内部再做就绪校验）
      if (this.state === 'playing') this.triggerUlt();
    } else if (e.code === 'Tab' || e.code === 'KeyC') {
      // S 档属性面板：仅暂停态下可开关；state 保持 paused
      if (this.state === 'paused') {
        e.preventDefault(); // Tab 防浏览器焦点跳转
        if (this.ui.statsPanel.classList.contains('hidden')) this.ui.showStatsPanel();
        else this.ui.hideStatsPanel();
      }
    }
  }

  // 声音开关（右上角按钮与 M 键共用），同步更新按钮图标
  toggleMute() {
    const on = this.audio.toggle();
    const btn = document.getElementById('btn-mute');
    if (btn) btn.textContent = on ? '🔊' : '🔇';
    if (on) this.audio.uiClick();
  }

  togglePause() {
    if (this.state === 'playing') {
      this.state = 'paused';
      document.getElementById('pause-overlay').classList.remove('hidden');
    } else if (this.state === 'paused') {
      this.state = 'playing';
      this.lastTs = 0;
      document.getElementById('pause-overlay').classList.add('hidden');
      this.ui.hideStatsPanel(); // 兜底：解除暂停同时隐藏属性面板
    }
  }

  step(dt) {
    this.time += dt;
    this.player.update(dt, this.input);
    this.camera.follow(this.player, CONFIG.LOGICAL_WIDTH, CONFIG.LOGICAL_HEIGHT, dt, this.cameraAnchorY);
    this.enemies.update(dt);
    this.weapons.update(dt);
    this.pickups.update(dt);
    this.pets.update(dt);  // v4.4 宠物跟随+攻击状态机
    this.fx.update(dt);
    // v4.0 P4-2 连杀窗口倒计时：超时归零断连
    if (this.combo > 0) {
      this.comboTimer -= dt;
      if (this.comboTimer <= 0) { this.comboTimer = 0; this.combo = 0; }
    }
    this._updateRunSystems(dt);
    this.processLevelUps();
    if (this.player.hp <= 0) this.gameOver();
    // 15 分钟硬上限：终局 Boss 已降临且到点仍未击败 → 超时失败
    if (this.state === 'playing' && this.time >= GAME_HARD_CAP
        && !this.avatarDefeated && this.enemies.bossSpawned?.has('avatar')) {
      this.gameOver('timeout');
    }
  }

  processLevelUps() {
    const player = this.player;
    let needed = expForLevel(player.level);
    let leveled = false;
    while (player.exp >= needed) {
      player.exp -= needed;
      player.level += 1;
      this.expQueue += 1;
      leveled = true;
      needed = expForLevel(player.level);
    }
    // 升级回满血（对齐官方吸血鬼幸存者机制）
    if (leveled) player.hp = player.maxHp;
    // 只在 playing 态弹升级卡：非 playing（进化抉择/命运抉择/已 upgrading）时
    // 不替换已有弹窗、不改 state，expQueue 保留到恢复 playing 后由下一帧 step() 消费。
    // 这样同帧「开箱进化 + 升级」不会再被升级三选一覆盖吞掉玩家的进化选择。
    if (this.state === 'playing' && this.expQueue > 0) {
      const options = this.upgrade.rollOptions();
      if (options.length > 0) {
        this.expQueue -= 1;
        this.state = 'upgrading';
        this.audio.levelup();
        this.upgrade.open(options);
      } else {
        this.expQueue = 0;
      }
    }
  }

  resumeFromUpgrade() {
    this.state = 'playing';
    this.lastTs = 0;
  }

  // ===== P0 新增：奥义 / 命运抉择 / DPS 采样 / 里程碑 =====
  // 每固定步统一驱动（仅 playing 态经 step() 调用）
  _updateRunSystems(dt) {
    // DPS 采样：1s 滚动窗口，窗口伤害差值 = 过去 1s DPS，记录峰值（结算 Build 复盘用）
    this._dpsSampleTimer -= dt;
    if (this._dpsSampleTimer <= 0) {
      this._dpsSampleTimer += 1;
      const dps = (this.damageDealt || 0) - (this._dpsWindowBase || 0);
      this._dpsWindowBase = this.damageDealt || 0;
      if (dps > this.dpsPeak) this.dpsPeak = dps;
    }
    // 命运抉择定时：到点弹三选一（state 置 'choice' 停 sim，选完 applyFateEvent 恢复）。
    // 递减与触发分离：若同帧被升级三选一顶掉，fateTimer 已 ≤0，恢复 playing 后仍会补弹（不吞事件）。
    if (this.fateTimer > 0) this.fateTimer -= dt;
    if (this.fateTimer <= 0 && this.state === 'playing') this.openFateChoice();
    // 局内里程碑：阈值一次性触发（Set 防重复，仿 bossSpawned），toast 提示 + 结算展示
    for (const m of RUN_MILESTONES) {
      if (this._milestoneFired.has(m.id)) continue;
      let ok = false;
      try { ok = m.check(this); } catch { ok = false; }
      if (ok) {
        this._milestoneFired.add(m.id);
        this.runMilestones.push(m.id);
        this.ui.showToast(`徽章达成 · ${m.name}`);
      }
    }
  }

  // 释放当前血裔奥义。返回是否成功释放（供 HUD/测试断言）
  triggerUlt() {
    if (this.state !== 'playing') return false;
    const bl = BLOODLINES.find((b) => b.id === this.bloodline) || BLOODLINES[0];
    const ult = bl && bl.ult;
    if (!ult) return false;                       // 无奥义血裔（理论不存在，防御）
    if (this.time < this.ultReadyAt) return false; // 固定 CD 未就绪（不乘 cooldownMul）
    fireUlt(this, bl.id);
    this.ultReadyAt = this.time + ult.cd;
    this.ultCount += 1;
    this.ui.showToast(`${ult.name}!`);
    this.camera.addShake(0.5);
    this.audio.evolve(); // 奥义反馈音（复用进化音效，避免新增音频资产）
    return true;
  }

  // 命运抉择：抽 3 个事件打开 UI（复用升级三选一渲染器，mode='fate'）
  openFateChoice() {
    const pool = [...FATE_EVENTS];
    const picked = [];
    while (picked.length < 3 && pool.length > 0) {
      const i = Math.floor(Math.random() * pool.length);
      picked.push(pool.splice(i, 1)[0]);
    }
    if (picked.length === 0) { this.fateTimer = 150; return; }
    this.state = 'choice';
    this.upgrade.openFate(picked);
  }

  // 选中命运事件：apply（永久小幅乘区）→ 重置计时 → 恢复 playing
  applyFateEvent(ev) {
    if (!ev) return;
    try { ev.apply(this); } catch { /* 事件异常不中断对局 */ }
    this.fateTimer = 120 + Math.random() * 60; // 之后 2~3min 随机重掷 [校准]
    this.audio.uiClick();
    this.resumeFromUpgrade();
  }

  gainExp(amount) {
    // 经验缩放：难度补偿(expMul) × 时间缩放(expScaleForTime) × 玩家 expMul(祭坛等) × TL 回报(v4.0 P1)
    // × 连杀乘区(v4.0 P4-2：combo 越高经验越多)
    const mul = (this.player.expMul || 1) * expScaleForTime(this.time) * this.difficulty.expMul * this.threatExpMul();
    this.player.exp += amount * mul * this.comboMul();
  }

  // v4.0 P4-2：连杀经验乘区（combo 越高，经验加成越大）
  comboMul() {
    const c = this.combo || 0;
    for (const tier of COMBO.MULS) {
      if (c >= tier.at) return tier.mul;
    }
    return 1;
  }

  onEnemyKilled(enemy) {
    this.kills += 1;
    this.pickups.drop(enemy.x, enemy.y, enemy.expValue, enemy.type);
    // v4.0 P4-1 精英悬赏：精英击杀累加赏金灵魂（局外结算），飘字 + toast 反馈
    if (enemy.type && enemy.type.isElite) {
      const b = enemy.bounty || 0;
      this.runBountySouls += b;
      this.fx.spawnDamageNumber(enemy.x, enemy.y - 18, b, '#d4af37', true);
      this.ui.showToast(`精英悬赏 +${b} 灵魂`);
    }
    // 血瓶续航掉落：约 3.5% 概率（v3.1 校准：原 2.5% 偏紧、原 7% 过高）。解决"掉血不可逆"。Boss 由专属宝箱覆盖，不重复掉
    if (!enemy.isBoss && Math.random() < 0.035) {
      this.pickups.dropPotion(enemy.x, enemy.y, 20);
    }
    // v4.0 P4-2 连杀：每次击杀刷新窗口并累加（受击在 onPlayerHit 断连）
    this.combo = (this.combo || 0) + 1;
    this.comboTimer = COMBO.WINDOW;
    this.fx.spawnSparks(enemy.x, enemy.y, '#e74c3c', 6);
    this.audio.kill();
  }

  onBossSpawn(def) {
    this.ui.showBossWarning(def.name);
    this.camera.addShake(0.8);
    this.audio.bossWarning();
  }

  onBossKilled(e) {
    this.bossKills += 1;
    this.ui.hideBossBar();
    this.pickups.dropBossChest(e.x, e.y);
    this.fx.spawnSparks(e.x, e.y, '#d4af37', 40);
    this.camera.addShake(1);
    // 终局 Boss 击杀 = 通关
    if (e.type && e.type.isEndgame) {
      this.avatarDefeated = true;
      this.gameWin();
    }
  }

  // 开箱进化：同一武器有多条可进化路线时弹「进化抉择」由玩家定，
  // 不再由 RECIPES 数组顺序替玩家选（blade: storm/crimson/edgefall；lightning: stormcall/tempest/skywrath）。
  // 不同武器各有 1 条路时仍按序逐件合成，不弹窗（避免一次开箱弹多次）。
  onChestOpened(chest = {}) {
    const recipes = findEvolvableRecipes(this.player, this.weapons);
    if (recipes.length === 0) {
      if (chest.boss) {
        this.gainExp(40);
        this.player.hp = this.player.maxHp;
        this.ui.showToast('Boss 宝箱: +40 经验,生命回满');
      } else {
        this.gainExp(25);
        this.ui.showToast('宝箱: +25 经验');
      }
      this.audio.chest();
      return;
    }

    const applyEvolution = (recipe) => {
      const artifact = performEvolution(this.player, this.weapons, recipe);
      this.ui.showEvolutionBanner(artifact);
      this.ui.refreshLoadout();
      this.fx.spawnSparks(this.player.x, this.player.y, '#d4af37', 30);
      this.audio.evolve();
    };

    // 按武器分组，保持 RECIPES 首次出现顺序
    const groups = [];
    const byWeapon = new Map();
    for (const r of recipes) {
      let g = byWeapon.get(r.weapon);
      if (!g) {
        g = { weapon: r.weapon, recipes: [] };
        byWeapon.set(r.weapon, g);
        groups.push(g);
      }
      g.recipes.push(r);
    }

    const process = (i) => {
      if (i >= groups.length) return;
      const group = groups[i];
      if (group.recipes.length === 1) {
        applyEvolution(group.recipes[0]);
        process(i + 1);
        return;
      }
      // 同武器多路线：复用 'choice' 停 sim（frame() 已有分支），不引入新 state
      this.state = 'choice';
      this.upgrade.openEvolutionChoice(group.recipes, (idx) => {
        applyEvolution(group.recipes[idx]);
        this.resumeFromUpgrade();
        process(i + 1); // 罕见：另一把武器也有多条路时，接着弹下一组
      });
    };
    process(0);
  }

  onPlayerHit() {
    this.combo = 0;          // v4.0 P4-2 受击断连
    this.comboTimer = 0;
    this.camera.addShake(0.55);
    this.ui.flashVignette();
    this.audio.hit();
  }

  // 结算灵魂：按坚持时间进度与等级。（坚持时间/硬上限）×500 + 等级×1
  // 通关时 time≈GAME_HARD_CAP(900) → 约 500 + 等级；中途阵亡按实际存活时间折算。
  // 保留难度倍率 soulMul 与祭坛投资 soulGainMul 乘区；首通收敛为一次性奖励。
  // v4.0 P1 追加 TL 回报乘区（×1.05/级）：TL 越高夜越深，灵魂回报越厚。
  computeSoulReward(_win = false) {
    const r = SOUL_REWARDS;
    let reward = Math.floor((this.time / GAME_HARD_CAP) * 500) + this.player.level * 1;
    // 难度首通（一次性，收敛奖励）：写入 cleared 并持久化
    const souls = loadSouls();
    if (!souls.cleared.includes(this.difficulty.id)) {
      souls.cleared.push(this.difficulty.id);
      reward += r.firstClear[this.difficulty.id] || 0;
      saveSouls(souls);
    }
    return Math.floor(reward * (this.soulGainMul || 1) * this.difficulty.soulMul * this.threatSoulMul());
  }

  // v4.0 P3b-5a：把本局 killsByType 合并进持久化存档（与既有 saveSouls 调用独立，互不覆盖）
  _persistKillsByType() {
    const s = loadSouls();
    s.killsByType = Object.assign({}, s.killsByType, this.killsByType || {});
    saveSouls(s);
  }

  // v4.0 P4-1 结算合并：基础灵魂奖励 + 本局精英悬赏累计。无副作用，便于测试断言
  pendingRewardSouls(_win = false) {
    return this.computeSoulReward(_win) + (this.runBountySouls || 0);
  }

  gameOver(reason = 'defeat') {
    this.state = 'gameover';
    this._persistKillsByType();
    const reward = this.pendingRewardSouls();
    addSouls(reward);
    this.runSouls = reward;
    this.totalSouls = loadSouls().balance;
    this.ui.showGameOver(reason);
    this.audio.gameover();
  }

  // 终局通关：击杀永夜化身后结算
  gameWin() {
    this.state = 'victory';
    this._persistKillsByType();
    const reward = this.pendingRewardSouls(true);
    addSouls(reward);
    this.runSouls = reward;
    this.totalSouls = loadSouls().balance;
    // 首次通关解锁隐藏血裔「永夜使徒」（apostle 此前因缺触发而永久死锁）
    const souls = loadSouls();
    if (!souls.bloodlines.includes('apostle')) {
      souls.bloodlines.push('apostle');
      saveSouls(souls);
      this.ui.showAchievement('成就解锁 · 永夜使徒', '你直面了永夜的尽头,隐藏血裔「永夜使徒」现已可选');
    }
    this.recordAchievements();
    this.ui.showVictory();
    this.audio.gameover();
  }

  // G3 成就记录：仅在终局通关（gameWin）时调用，按成就枚举幂等写入
  recordAchievements() {
    const diff = this.difficulty?.id;
    if (diff) grantAchievement('clear_' + diff);
    grantAchievement('beat_endgame_any');
    if (diff === 'hard') grantAchievement('beat_hard_endgame');
    if (!this.tookDamage) grantAchievement('no_hit_clear');
  }

  renderBackdropOnly() {
    this.ctx.fillStyle = '#0d0a1a';
    this.ctx.fillRect(0, 0, CONFIG.LOGICAL_WIDTH, CONFIG.LOGICAL_HEIGHT);
  }

  renderDecals(ctx, cam) {
    const w = CONFIG.LOGICAL_WIDTH;
    const h = CONFIG.LOGICAL_HEIGHT;
    // 各装饰以底部为锚点的绘制高度（像素），乘以随机缩放 d.s
    const BASE_H = [30, 34, 16, 12, 18];
    const KEYS = ['tomb', 'wood', 'rubble', 'bone', 'cross'];
    ctx.save();
    for (const d of this.decals) {
      const sx = d.x - cam.ox;
      const sy = d.y - cam.oy;
      if (sx < -60 || sy < -60 || sx > w + 60 || sy > h + 60) continue;
      const img = sprite(KEYS[d.kind]);
      ctx.save();
      ctx.translate(sx, sy);
      if (d.flip) ctx.scale(-1, 1);
      if (img) {
        // 带体积光的 PNG 精灵：底部锚定、按 d.s 缩放
        const dh = BASE_H[d.kind] * d.s;
        const dw = dh * img.width / img.height;
        ctx.drawImage(img, -dw / 2, -dh, dw, dh);
      } else {
        // 素材未加载时的兜底（保持旧纯色程序化绘制，避免空白）
        ctx.scale(d.s, d.s);
        ctx.fillStyle = 'rgba(16, 11, 28, 0.9)';
        if (d.kind === 0) {
          ctx.fillRect(-7, -16, 14, 18);
          ctx.beginPath();
          ctx.arc(0, -16, 7, Math.PI, 0);
          ctx.fill();
          ctx.fillRect(-2, -22, 4, 6);
        } else if (d.kind === 1) {
          ctx.fillRect(-2, -22, 4, 24);
          ctx.fillRect(-9, -18, 8, 3);
          ctx.fillRect(1, -26, 9, 3);
        } else if (d.kind === 2) {
          ctx.beginPath();
          ctx.arc(-5, 0, 4, 0, Math.PI * 2);
          ctx.arc(3, -2, 5, 0, Math.PI * 2);
          ctx.arc(8, 1, 3, 0, Math.PI * 2);
          ctx.fill();
        } else if (d.kind === 3) {
          // 枯骨兜底（素材未加载时）
          ctx.fillRect(-8, -2, 16, 2);
          ctx.fillRect(-6, 1, 12, 2);
        } else {
          // 小十字架兜底
          ctx.fillRect(-1, -10, 2, 12);
          ctx.fillRect(-4, -4, 8, 2);
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }

  render() {
    const ctx = this.ctx;
    const cam = this.camera;
    ctx.fillStyle = '#0d0a1a';
    ctx.fillRect(0, 0, CONFIG.LOGICAL_WIDTH, CONFIG.LOGICAL_HEIGHT);

    // 地面
    if (this.groundPattern) {
      ctx.save();
      ctx.translate(-cam.ox % CONFIG.TILE, -cam.oy % CONFIG.TILE);
      ctx.fillStyle = this.groundPattern;
      ctx.fillRect(-CONFIG.TILE, -CONFIG.TILE,
        CONFIG.LOGICAL_WIDTH + CONFIG.TILE * 2, CONFIG.LOGICAL_HEIGHT + CONFIG.TILE * 2);
      ctx.restore();
    }

    this.renderDecals(ctx, cam);
    // v4.0 P3a-S 地面危害区：层级必须夹在贴花之上、拾取物之下 ——
    // 放到 pickups 之后会盖住宝箱与经验宝石（半透明填充仍会明显压暗）。
    this.enemies.renderHazards(ctx, cam);
    this.pickups.render(ctx, cam);
    this.weapons.render(ctx, cam);
    this.enemies.render(ctx, cam);
    this.player.render(ctx, cam);
    this.pets.drawPet(ctx, cam);  // v4.4 宠物猫本体（暗角之前）
    this.fx.render(ctx, cam);

    // 暗夜氛围边缘暗角（离屏缓存，避免每帧 createRadialGradient）
    if (!this._vignetteCanvas) {
      const vc = document.createElement('canvas');
      vc.width = CONFIG.LOGICAL_WIDTH;
      vc.height = CONFIG.LOGICAL_HEIGHT;
      const vctx = vc.getContext('2d');
      const grad = vctx.createRadialGradient(
        CONFIG.LOGICAL_WIDTH / 2, CONFIG.LOGICAL_HEIGHT / 2, CONFIG.LOGICAL_HEIGHT * 0.42,
        CONFIG.LOGICAL_WIDTH / 2, CONFIG.LOGICAL_HEIGHT / 2, CONFIG.LOGICAL_HEIGHT * 0.95,
      );
      grad.addColorStop(0, 'rgba(6,4,16,0)');
      grad.addColorStop(1, 'rgba(6,4,16,0.55)');
      vctx.fillStyle = grad;
      vctx.fillRect(0, 0, vc.width, vc.height);
      this._vignetteCanvas = vc;
    }
    ctx.drawImage(this._vignetteCanvas, 0, 0);

    // v5.6 尿液危害层：放在暗角之后，确保飞行抛物线与地面不规则尿渍始终清晰可见
    this.pets.drawHazards(ctx, cam);
  }
}
