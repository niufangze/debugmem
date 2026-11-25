"""生成扩展图标（128x128 PNG），零依赖。

为什么自己画而不是找个图：
  1. 仓库里塞一个来路不明的 PNG，许可证上说不清楚；
  2. 4 倍超采样再降采样就能得到干净边缘，几十行足够，不需要图形库。

图案含义：蓝色底 + 白色"数据库柱"（= 记忆/沉淀）+ 右下绿色对勾（= 经校验的修复）。
底部那条细线是"第二层"，暗示分层记忆，而不是随便一个数据库图标。

用法：
  python tools/make-icon.py            # 写 extension/icon.png
  python tools/make-icon.py --out x.png
"""

import os
import struct
import sys
import zlib

SIZE = 128
SS = 4  # 超采样倍数
N = SIZE * SS

BG_TOP = (31, 111, 235)     # #1F6FEB
BG_BOT = (11, 79, 168)      # #0B4FA8
WHITE = (255, 255, 255)
GREEN = (52, 199, 123)      # #34C77B


def rounded_alpha(x, y, w, h, r):
    """点 (x,y) 在圆角矩形内的覆盖：返回 0/1（超采样时不需要软边）"""
    if x < 0 or y < 0 or x >= w or y >= h:
        return 0
    # 四个角
    for cx, cy in ((r, r), (w - r, r), (r, h - r), (w - r, h - r)):
        inside_x = (x < r and cx == r) or (x >= w - r and cx == w - r)
        inside_y = (y < r and cy == r) or (y >= h - r and cy == h - r)
        if inside_x and inside_y:
            dx, dy = x - cx + 0.5, y - cy + 0.5
            return 1 if dx * dx + dy * dy <= r * r else 0
    return 1


def ellipse(x, y, cx, cy, rx, ry):
    dx, dy = (x - cx) / rx, (y - cy) / ry
    return dx * dx + dy * dy <= 1.0


def draw():
    """返回 SIZE*SIZE 的 RGBA 像素（超采样后降采样）"""
    buf = [[(0, 0, 0, 0)] * SIZE for _ in range(SIZE)]
    acc = [[[0, 0, 0, 0] for _ in range(SIZE)] for _ in range(SIZE)]

    for py in range(N):
        for px in range(N):
            # —— 底：圆角矩形 + 垂直渐变 ——
            if not rounded_alpha(px, py, N, N, 26 * SS):
                continue
            t = py / (N - 1)
            r = round(BG_TOP[0] + (BG_BOT[0] - BG_TOP[0]) * t)
            g = round(BG_TOP[1] + (BG_BOT[1] - BG_TOP[1]) * t)
            b = round(BG_TOP[2] + (BG_BOT[2] - BG_TOP[2]) * t)
            col = (r, g, b, 255)

            # —— 数据库柱：顶椭圆 + 柱身 + 底弧 ——
            cx, cy_top = 64 * SS, 44 * SS
            rx, ry = 26 * SS, 10 * SS
            body_top, body_bot = cy_top, 82 * SS

            in_body = abs(px + 0.5 - cx) <= rx and body_top <= py + 0.5 <= body_bot
            in_top = ellipse(px + 0.5, py + 0.5, cx, cy_top, rx, ry)
            in_bot = ellipse(px + 0.5, py + 0.5, cx, body_bot, rx, ry)
            in_cyl = in_body or in_top or in_bot

            # 柱内的"两道分隔线"：留白，体现分层
            band1 = abs(py + 0.5 - (cy_top + 16 * SS)) <= 1.6 * SS
            band2 = abs(py + 0.5 - (cy_top + 30 * SS)) <= 1.6 * SS
            ring_top = ellipse(px + 0.5, py + 0.5, cx, cy_top, rx * 0.78, ry * 0.62)

            if in_cyl:
                if (band1 or band2) and abs(px + 0.5 - cx) <= rx * 0.92:
                    # 分隔线画成"底色"（挖空），看起来像记忆的层与层
                    col = (col[0] // 2 + 20, col[1] // 2 + 30, col[2] // 2 + 60, 255)
                else:
                    col = (255, 255, 255, 255)
                if ring_top and abs(px + 0.5 - cx) <= rx * 0.78 and py < cy_top + 2 * SS:
                    col = (235, 242, 255, 255)

            # —— 右下角对勾：白圈内一个绿色勾 ——
            ccx, ccy, cr = 96 * SS, 96 * SS, 22 * SS
            if ellipse(px + 0.5, py + 0.5, ccx, ccy, cr, cr):
                col = (255, 255, 255, 255)
            # 勾：两段粗线
            d1 = seg_dist(px + 0.5, py + 0.5, ccx - 9 * SS, ccy + 1 * SS, ccx - 2 * SS, ccy + 8 * SS)
            d2 = seg_dist(px + 0.5, py + 0.5, ccx - 2 * SS, ccy + 8 * SS, ccx + 9 * SS, ccy - 8 * SS)
            if min(d1, d2) <= 3.2 * SS:
                col = (GREEN[0], GREEN[1], GREEN[2], 255)

            # 累加到降采样后的像素
            tx, ty = px // SS, py // SS
            a = acc[ty][tx]
            a[0] += col[0]
            a[1] += col[1]
            a[2] += col[2]
            a[3] += col[3]

    total = SS * SS
    for y in range(SIZE):
        for x in range(SIZE):
            a = acc[y][x]
            if a[3] == 0:
                continue
            # 半透明的角：按覆盖率还原
            alpha = a[3] / total
            buf[y][x] = (
                round(a[0] / total),
                round(a[1] / total),
                round(a[2] / total),
                round(alpha),
            )
    return buf


def seg_dist(px, py, x1, y1, x2, y2):
    vx, vy = x2 - x1, y2 - y1
    wx, wy = px - x1, py - y1
    denom = vx * vx + vy * vy
    if denom == 0:
        return ((px - x1) ** 2 + (py - y1) ** 2) ** 0.5
    t = max(0.0, min(1.0, (wx * vx + wy * vy) / denom))
    dx, dy = px - (x1 + t * vx), py - (y1 + t * vy)
    return (dx * dx + dy * dy) ** 0.5


def write_png(path, buf):
    raw = bytearray()
    for row in buf:
        raw.append(0)  # filter: none
        for (r, g, b, a) in row:
            raw += bytes((r, g, b, a))

    def chunk(tag, data):
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)
    return len(png)


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(here)
    out = os.path.join(root, "extension", "icon.png")
    if "--out" in sys.argv:
        out = os.path.abspath(sys.argv[sys.argv.index("--out") + 1])
    buf = draw()
    n = write_png(out, buf)
    print(f"写入 {out}（{SIZE}x{SIZE}, {n} 字节）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
