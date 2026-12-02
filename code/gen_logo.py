"""生成插件图标（原创设计，不使用任何第三方商标图样）。

图样：深蓝渐变圆角底 + 白色放大镜 + 镜片内「GitLab」字样，
表达「搜索 GitLab 项目」；不包含 GitLab tanuki 或其他官方图形。
用法：python3 gen_logo.py
"""

import math
import os

from PIL import Image, ImageDraw, ImageFont

OUT_SIZE = 256
S = OUT_SIZE * 4  # 4 倍超采样后缩放，获得平滑边缘

WHITE = (255, 255, 255, 255)

FONT_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",  # macOS
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",  # Linux
    "C:/Windows/Fonts/arialbd.ttf",  # Windows
]


def load_font(size):
    for candidate in FONT_CANDIDATES:
        if os.path.exists(candidate):
            return ImageFont.truetype(candidate, size)
    return ImageFont.load_default()


# 1) 深蓝渐变背景
grad = Image.new("RGBA", (S, S))
gp = grad.load()
c1 = (37, 99, 235)    # #2563EB 蓝
c2 = (11, 18, 32)     # #0B1220 深海军蓝
for y in range(S):
    for x in range(S):
        t = (x + y) / (2 * (S - 1))
        gp[x, y] = (
            int(c1[0] + (c2[0] - c1[0]) * t),
            int(c1[1] + (c2[1] - c1[1]) * t),
            int(c1[2] + (c2[2] - c1[2]) * t),
            255,
        )

img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle(
    [0, 0, S - 1, S - 1], radius=int(S * 56 / 256), fill=255
)
img.paste(grad, (0, 0), mask)

# 2) 放大镜
cx, cy = int(S * 0.42), int(S * 0.42)
r_out = int(S * 0.255)
ring_w = int(S * 0.060)
r_in = r_out - ring_w

# 镜片淡淡的玻璃质感（用 alpha 叠加，避免覆盖掉底部的渐变）
tint = Image.new("RGBA", (S, S), (0, 0, 0, 0))
ImageDraw.Draw(tint).ellipse(
    [cx - r_in, cy - r_in, cx + r_in, cy + r_in],
    fill=(255, 255, 255, 34),
)
img = Image.alpha_composite(img, tint)

# 镜片内「GitLab」字样（通用字体，非官方 wordmark）
draw = ImageDraw.Draw(img)
font = load_font(int(S * 0.115))
draw.text((cx, cy), "GitLab", font=font, fill=WHITE, anchor="mm")

# 3) 放大镜圆环 + 把手（覆盖在镜片内容之上）
ring = Image.new("RGBA", (S, S), (0, 0, 0, 0))
rd = ImageDraw.Draw(ring)
rd.ellipse([cx - r_out, cy - r_out, cx + r_out, cy + r_out], fill=WHITE)
rd.ellipse([cx - r_in, cy - r_in, cx + r_in, cy + r_in], fill=(0, 0, 0, 0))

handle_w = int(S * 0.078)
angle = math.radians(45)
sx = cx + int(math.cos(angle) * (r_out - ring_w // 2))
sy = cy + int(math.sin(angle) * (r_out - ring_w // 2))
ex = cx + int(math.cos(angle) * (r_out + int(S * 0.185)))
ey = cy + int(math.sin(angle) * (r_out + int(S * 0.185)))
rd.line([(sx, sy), (ex, ey)], fill=WHITE, width=handle_w)
cap = handle_w // 2
rd.ellipse([sx - cap, sy - cap, sx + cap, sy + cap], fill=WHITE)
rd.ellipse([ex - cap, ey - cap, ex + cap, ey + cap], fill=WHITE)

img = Image.alpha_composite(img, ring)

# 4) 缩小到目标尺寸
img = img.resize((OUT_SIZE, OUT_SIZE), Image.LANCZOS)

out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "logo.png")
img.save(out_path, "PNG")
print("logo saved:", out_path, img.size)
