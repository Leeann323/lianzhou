"""生成莲舟的图标：极简莲瓣，深底圆角。
输出：assets/icon.png (512)、assets/icon.ico（多尺寸）、assets/logo.svg
"""
import math, os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS = os.path.join(ROOT, "assets")
os.makedirs(ASSETS, exist_ok=True)

S = 1024          # 超采样画布
BG = (18, 19, 26, 255)
PETAL = (242, 175, 200, 255)
PETAL_DIM = (242, 175, 200, 190)
RADIUS = int(S * 0.22)


def petal_points(cx, cy0, height, halfw, n=160):
    """一枚莲瓣：底部交汇，向上收尖，两侧对称外鼓。"""
    right, left = [], []
    for i in range(n + 1):
        t = i / n
        y = cy0 - height * t
        w = halfw * (math.sin(math.pi * t) ** 0.85)
        right.append((cx + w, y))
        left.append((cx - w, y))
    return right + left[::-1][1:]


def rotate(pts, cx, cy, deg):
    a = math.radians(deg)
    ca, sa = math.cos(a), math.sin(a)
    out = []
    for x, y in pts:
        dx, dy = x - cx, y - cy
        out.append((cx + dx * ca - dy * sa, cy + dx * sa + dy * ca))
    return out


def build(size, transparent_bg=False):
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    if not transparent_bg:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=RADIUS, fill=BG)

    cx, cy0 = S / 2, S * 0.815
    h, w = S * 0.60, S * 0.105

    # 外层先画（矮、略暗），内层后画（高、更亮），叠出层次
    layers = [
        (-58, 0.62, 1.28, (242, 175, 200, 150)),
        (58, 0.62, 1.28, (242, 175, 200, 150)),
        (-29, 0.82, 1.10, (242, 175, 200, 205)),
        (29, 0.82, 1.10, (242, 175, 200, 205)),
        (0, 1.00, 1.00, PETAL),
    ]
    for deg, hs, ws, color in layers:
        pts = rotate(petal_points(cx, cy0, h * hs, w * ws), cx, cy0, deg)
        d.polygon(pts, fill=color)

    # 底部一点点水线，收住重心
    d.line([(S * 0.415, S * 0.868), (S * 0.585, S * 0.868)], fill=(242, 175, 200, 120), width=16)

    return img.resize((size, size), Image.LANCZOS)


icon512 = build(512)
icon512.save(os.path.join(ASSETS, "icon.png"))

sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)]
build(256).save(os.path.join(ASSETS, "icon.ico"), sizes=sizes)

svg = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none"
  stroke="#F2AFC8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
  <g>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(-27 24 41)"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(27 24 41)"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(-54 24 41)" opacity=".75"/>
    <path d="M24 41C18.2 33.4 18.8 19.6 24 9.5c5.2 10.1 5.8 23.9 0 31.5Z" transform="rotate(54 24 41)" opacity=".75"/>
  </g>
</svg>
"""
open(os.path.join(ASSETS, "logo.svg"), "w", encoding="utf-8").write(svg)

print("ok:", os.path.join(ASSETS, "icon.png"), os.path.join(ASSETS, "icon.ico"))
