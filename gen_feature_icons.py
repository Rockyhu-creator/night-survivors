#!/usr/bin/env python3
# 血裔主动技「奥义」图标后处理（AI PNG -> 80x80 像素 sprite）
# 输入：.ai_ult_raw/<id>/*.png
#   - 常规 4 个（wanderer/berserker/thunder/bloodthirsty）：2×2 contact sheet 切片后
#     每 id 目录仅保留一张 raw.png（切片见本文件顶部 slice_sheet 注释）。
#   - saint / apostle：单独出图，每 id 目录一张。
# 输出：public/assets/ult_<id>.png（80x80 RGBA，1px 暗描边 (8,4,14)，compress_level=9）
#
# 管线：键控 -> 去水印 -> 裁 bbox -> LANCZOS 缩到 GRID(40) -> 贴 GRID 画布 ->
#       NEAREST 2x 到 FINAL(80) -> 描边 -> 质心居中 -> 亮度兜底。
# 与 gen_passive_pixels.py 的差异：passive 是「主体占一半 + 1:1 贴 FINAL 画布」（覆盖率
#   仅 ~11%）；奥义图标按 team-lead 规格走「GRID 填满 -> NEAREST 2x」(同 gen_monster_pixels)
#   以达成 ≥45% 覆盖率与 chunky 2px 块。
#
# 键控分流：saint 为白袍/浅色概念（暗底+亮点 prompt），必须用 flood_key_bg 边缘泛洪，
#   否则众数色键控会把金色主体当背景吃掉；其余走 key_bg 众数色键控（纯白底）。
# 复用已验证函数：key_bg/remove_watermark/add_outline/recenter_com/auto_brighten
#   (gen_passive_pixels) + flood_key_bg (gen_portrait_pixels)。
# 陈旧源防护：每 id 目录只保留一张选定源图；取 sorted(...)[-1]（最新），
#   不要在多源目录里让 sorted[0] 误取旧图。
import os, sys, glob
from PIL import Image

from gen_passive_pixels import (
    has_real_alpha, key_bg, remove_watermark, add_outline, recenter_com, auto_brighten,
    GRID, FINAL, OUTLINE,
)
from gen_portrait_pixels import flood_key_bg

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, 'public', 'assets')
RAW = os.path.join(ROOT, '.ai_ult_raw')

IDS = ['wanderer', 'berserker', 'thunder', 'bloodthirsty', 'saint', 'apostle',
       # 命运抉择事件图标（8）
       'event_bloodpact', 'event_soultrade', 'event_forbidden', 'event_nightgift',
       'event_slaughter', 'event_swiftblade', 'event_ironwill', 'event_harvest',
       # 里程碑徽章图标（8）
       'badge_firstblood', 'badge_survivor', 'badge_bosslayer', 'badge_evolved',
       'badge_flawless', 'badge_slayer1000', 'badge_nightfall', 'badge_ultimate']
FLOOD_IDS = {'saint'}          # 白袍/浅色概念 -> 边缘泛洪，众数色会抠穿主体
MIN_AREA_RATIO = 0.008         # 去水印阈值下调，保留环形/多部件图标的分离组件


def coverage(im):
    a = list(im.getchannel('A').getdata())
    return sum(1 for v in a if v > 16) / len(a) * 100


def process(id_):
    src_glob = sorted(glob.glob(os.path.join(RAW, id_, '*.png')))
    if not src_glob:
        print(f'SKIP {id_}: {os.path.join(RAW, id_)} 下无源图')
        return None
    src = src_glob[-1]  # 每目录一张；多张时取最新，避 sorted[0] 陈旧源陷阱

    im = Image.open(src).convert('RGBA')
    if id_ in FLOOD_IDS:
        im = flood_key_bg(im)                       # 边缘泛洪保浅色主体
    elif not has_real_alpha(im):
        im = key_bg(im)                             # 众数色键控（纯白底 -> 透明）
    im = remove_watermark(im, min_area_ratio=MIN_AREA_RATIO)  # 去 ImageGen 水印/角标噪点

    bbox = im.getbbox()
    if not bbox:
        print(f'FAIL {id_}: 键控后全透明（背景色判定过宽？）')
        return None
    im = im.crop(bbox)

    bw, bh = im.size
    if bw == 0 or bh == 0:
        print(f'SKIP {id_}: empty')
        return None

    # 填满 GRID 网格，仅留 1 格描边余量（同 gen_monster_pixels 策略）
    target = max(1, GRID - 2)
    scale = min(target / bw, target / bh)
    nw, nh = max(1, round(bw * scale)), max(1, round(bh * scale))
    grid = im.resize((nw, nh), Image.LANCZOS)

    gcanvas = Image.new('RGBA', (GRID, GRID), (0, 0, 0, 0))
    gcanvas.paste(grid, ((GRID - nw) // 2, (GRID - nh) // 2), grid)

    mult = max(1, round(FINAL / GRID))              # 2x
    out = gcanvas.resize((GRID * mult, GRID * mult), Image.NEAREST)
    if out.size != (FINAL, FINAL):                  # 兜底
        canvas = Image.new('RGBA', (FINAL, FINAL), (0, 0, 0, 0))
        canvas.paste(out, ((FINAL - out.size[0]) // 2, (FINAL - out.size[1]) // 2), out)
        out = canvas

    out = add_outline(out)
    out = recenter_com(out)
    out = auto_brighten(out)

    # 输出文件名：event_*/badge_* 保留自身前缀，其余（血裔奥义）用 ult_ 前缀
    out_name = id_ + '.png' if id_.startswith(('event_', 'badge_')) else f'ult_{id_}.png'
    dst = os.path.join(OUT, out_name)
    out.save(dst, compress_level=9)
    cov = coverage(out)
    flag = 'OK ' if cov >= 45 else 'LOW'
    print(f'{flag} {out_name}  {out.size}  coverage={cov:.1f}%  src={os.path.basename(src)}')
    return cov


if __name__ == '__main__':
    only = sys.argv[1:] or IDS
    results = {}
    for i in only:
        if i not in IDS:
            print(f'SKIP {i}: 未知奥义 id')
            continue
        results[i] = process(i)
    print('---- done ----')
    for i, c in results.items():
        print(f'  {i:14s} {c if c is not None else "FAIL"}')
