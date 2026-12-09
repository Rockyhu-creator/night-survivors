import { RECIPES, ARTIFACTS, WEAPONS, PASSIVES, unlockInCollection } from './data.js';

// 返回当前「所有」可进化配方（满级武器 + 持有被动 + 尚未拥有该神器），按 RECIPES 顺序。
// 多路线武器（blade: storm/crimson/edgefall、lightning: stormcall/tempest/skywrath）会同时返回同武器多条路线，
// 由调用方决定是逐件合成还是弹选择，不再由数组顺序替玩家选死。
export function findEvolvableRecipes(player, weaponSystem) {
  return RECIPES.filter((r) => {
    if (weaponSystem.weaponLevel(r.weapon) < WEAPONS[r.weapon].maxLevel) return false;
    if (!player.passives.has(r.passive)) return false;
    if (weaponSystem.hasArtifact(r.artifact)) return false;
    return true;
  });
}

// 向后兼容：原语义为「第一条可进化配方」，内部改为取新函数结果首项（hasEvolvable 等调用点不变）
export function findEvolvableRecipe(player, weaponSystem) {
  return findEvolvableRecipes(player, weaponSystem)[0] || null;
}

// 玩家是否已有任何可进化配方
export function hasEvolvable(player, weaponSystem) {
  return findEvolvableRecipe(player, weaponSystem) !== null;
}

// 执行进化：移除满级原武器，注入神器，解锁图鉴，返回神器定义
export function performEvolution(player, weaponSystem, recipe) {
  weaponSystem.removeWeapon(recipe.weapon);
  weaponSystem.addArtifact(recipe.artifact);
  unlockInCollection(recipe.artifact);
  unlockInCollection(recipe.weapon);
  unlockInCollection(recipe.passive);
  return ARTIFACTS[recipe.artifact];
}

// 组装图鉴页数据
export function buildCollectionData(unlocked) {
  const has = (id) => unlocked.includes(id);
  const weapons = Object.values(WEAPONS).map((d) => ({ id: d.id, name: d.name, icon: d.icon, kind: 'weapon', unlocked: has(d.id), desc: d.desc }));
  const passives = Object.values(PASSIVES).map((d) => {
    const recipes = RECIPES.filter((r) => r.passive === d.id)
      .map((r) => ({ weapon: WEAPONS[r.weapon].name, artifact: ARTIFACTS[r.artifact].name }));
    return { id: d.id, name: d.name, icon: d.icon, kind: 'passive', unlocked: has(d.id), desc: d.desc, recipes };
  });
  const artifacts = Object.values(ARTIFACTS).map((d) => {
    const recipe = RECIPES.find((r) => r.artifact === d.id);
    const hint = d.rarity === 'hidden' && !has(d.id)
      ? '???（隐藏配方，自行探索）'
      : `${WEAPONS[recipe.weapon].name}(满级) + ${PASSIVES[recipe.passive].name}`;
    return { id: d.id, name: has(d.id) ? d.name : '???', icon: d.icon, kind: 'artifact', rarity: d.rarity, unlocked: has(d.id), desc: d.desc, hint };
  });
  return { weapons, passives, artifacts };
}
