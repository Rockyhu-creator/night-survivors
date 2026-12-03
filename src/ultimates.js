// ---------- 血裔主动技「奥义」效果实现（P0 新增）----------
// 数据定义挂在 src/data.js BLOODLINES[i].ult；本模块只负责效果执行。
// 硬约束（见调研报告 D2）：
//   · 全部伤害走 WeaponSystem.hitEnemy（自动吃暴击 + 伤害飘字 + damageDealt 埋点）
//   · 固定 CD（由 game.triggerUlt 写 ultReadyAt），不乘 player.cooldownMul
//   · 不读 statScale —— 玩家侧能力不随敌人时间缩放通胀，口径与 15 把武器一致
//   · 实体全部进 WeaponSystem 既有桶（projectiles / shockwaves / bursts），受 enforceCaps 上限保护
// 数值口径：单次总伤 ≈ 常规 10~20s 输出，CD 60~90s，等效 DPS 占比 <20%。全部 [校准] 待真机验证。

// 血刃风暴（流浪者）：以最近敌人为准星，向四周掷出环形血刃 + 中心爆发收尾
function ultWanderer(game, ult) {
  const ws = game.weapons;
  const player = game.player;
  const target = ws.pickTarget(0);
  const base = target
    ? Math.atan2(target.y - player.y, target.x - player.x)
    : Math.random() * Math.PI * 2;
  const n = 16;                       // [校准] 血刃数量
  const dmg = 30;                     // [校准] 单刃伤害（×player.damageMul）
  for (let i = 0; i < n; i += 1) {
    const ang = base + (i / n) * Math.PI * 2;
    ws.projectiles.push({
      kind: 'blade', x: player.x, y: player.y,
      vx: Math.cos(ang) * 400, vy: Math.sin(ang) * 400,
      damage: dmg * player.damageMul, pierce: 2, life: 1.4, spin: 0, hitSet: new Set(),
      tint: '#c060a0', // 血裔绯红，区别于基础红飞刀
    });
  }
  // 中心爆发收尾（复用瞬时 AOE 原语：enemiesNear 扫描 + hitEnemy + 扩张环）
  ws.spawnBurst(player.x, player.y, 150, 80 * player.damageMul, '#c060a0'); // [校准]
  game.fx.spawnExplosion(player.x, player.y, 150, '#c060a0');
}

// 圣钟震荡（圣徒）：大范围冲击环 + 少量回血
function ultSaint(game, ult) {
  const ws = game.weapons;
  const player = game.player;
  const radius = 280;                 // [校准] 圣域半径
  ws.spawnBurst(player.x, player.y, radius, 55 * player.damageMul, '#7fd8ff');
  game.fx.spawnExplosion(player.x, player.y, radius, '#7fd8ff');
  // 少量回血（上限封顶 maxHp）
  const heal = Math.min(player.maxHp - player.hp, 15);
  if (heal > 0) {
    player.hp += heal;
    game.fx.spawnDamageNumber(player.x, player.y - 18, `+${Math.round(heal)}`, '#7dff9a');
  }
}

// 血怒冲刺（狂战）：向最近敌人突进 + 落点爆发 + 短时血怒移速（复用 Player.haste 通道）
function ultBerserker(game, ult) {
  const ws = game.weapons;
  const player = game.player;
  const target = game.enemies.nearestTo(player.x, player.y, 500);
  const ang = target
    ? Math.atan2(target.y - player.y, target.x - player.x)
    : Math.atan2(0, player.facing >= 0 ? 1 : -1);
  // 突进：沿突进方向位移 150 世界单位（不做碰撞检测，世界无墙）
  const dash = 150;                   // [校准]
  player.x += Math.cos(ang) * dash;
  player.y += Math.sin(ang) * dash;
  ws.spawnBurst(player.x, player.y, 170, 80 * player.damageMul, '#e74c3c');
  game.fx.spawnExplosion(player.x, player.y, 170, '#e74c3c');
  // 血怒：短时移速提升（Player.update 中倒计时，到期自动复位）
  player.hasteTimer = 4;              // [校准] 持续秒数
  player.hasteMul = 1.35;             // [校准] 移速乘区
}

// 雷霆审判（雷巫）：对最近的多个敌人连续降下落雷（复用链式落雷原语）
function ultThunder(game, ult) {
  const ws = game.weapons;
  const player = game.player;
  const strikes = 5;                  // [校准] 落雷目标数
  const s = { damage: 60, chains: 4, chainRange: 220, color: '#7fb2ff' }; // [校准]
  const hit = new Set();
  for (let i = 0; i < strikes; i += 1) {
    const target = ws.pickTarget(i);
    if (!target || hit.has(target)) continue;
    hit.add(target);
    ws.strikeLightning(target, s, new Set());
  }
}

// 血色鞭舞（嗜血者）：X 形四向长鞭横扫 + 按命中数吸血
function ultBloodthirsty(game, ult) {
  const ws = game.weapons;
  const player = game.player;
  const target = ws.pickTarget(0);
  const base = target
    ? Math.atan2(target.y - player.y, target.x - player.x)
    : 0;
  const s = { damage: 45, length: 320, width: 70 }; // [校准]
  const hitSet = new Set();           // 四向共享 hitSet，同敌只吃一刀
  for (const off of [0, Math.PI, Math.PI / 2, -Math.PI / 2]) {
    ws.applyWhip(player, base + off, s, hitSet, null);
  }
  // 血舞汲取：每命中一个敌人回复 2 HP（与 lifesteal 字段独立，按 hitSet 计数）
  const heal = Math.min(player.maxHp - player.hp, hitSet.size * 2); // [校准]
  if (heal > 0) {
    player.hp += heal;
    game.fx.spawnDamageNumber(player.x, player.y - 18, `+${Math.round(heal)}`, '#7dff9a');
  }
}

// 永夜星爆（永夜使徒）：扩张暗星冲击波爆发 + 群体减速（复用 shockwave 桶与 applyDebuff）
function ultApostle(game, ult) {
  const ws = game.weapons;
  const player = game.player;
  // 复用碎甲重锤扩张波（visual:'maul' 供 _preset 取色；awakened=false 无觉醒层）
  ws.fireShockwave({ visual: 'maul', id: 'ult_apostle' }, {
    damage: 90, radius: 260, width: 60, expand: 0.7, knock: 70, // [校准]
  }, false);
  game.fx.spawnExplosion(player.x, player.y, 260, '#b07cff');
  // 永夜迟缓：大范围群体减速（statusAmp 放大口径与光环一致）
  for (const e of game.enemies.enemiesNear(player.x, player.y, 320)) {
    if (e.hp > 0 && Math.hypot(e.x - player.x, e.y - player.y) < 320) {
      game.enemies.applyDebuff(e, { type: 'slow', value: 0.4, duration: 3 }); // [校准]
    }
  }
}

// 血裔 id → 效果分发表（数据仍挂 BLOODLINES[i].ult，本表只映射执行函数）
const ULT_EFFECTS = {
  wanderer: ultWanderer,
  saint: ultSaint,
  berserker: ultBerserker,
  thunder: ultThunder,
  bloodthirsty: ultBloodthirsty,
  apostle: ultApostle,
};

export function fireUlt(game, bloodlineId) {
  const fn = ULT_EFFECTS[bloodlineId];
  if (fn) fn(game);
}
