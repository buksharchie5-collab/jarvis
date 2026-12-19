"""Screenshots (mss) with optional labelled grid overlay for vision-based clicking."""
import base64
import io
import string

import mss
from PIL import Image, ImageDraw, ImageFont

LETTERS = string.ascii_uppercase


def _primary(sct):
    return sct.monitors[1] if len(sct.monitors) > 1 else sct.monitors[0]


def size(_p=None):
    with mss.mss() as sct:
        m = _primary(sct)
        return {"width": m["width"], "height": m["height"], "left": m["left"], "top": m["top"], "monitors": len(sct.monitors) - 1}


def _font(px):
    for name in ("arialbd.ttf", "arial.ttf", "segoeuib.ttf", "DejaVuSans-Bold.ttf", "Helvetica.ttc", "/System/Library/Fonts/Helvetica.ttc"):
        try:
            return ImageFont.truetype(name, px)
        except Exception:
            continue
    return ImageFont.load_default()


def _draw_grid(img, cols, rows):
    """Draw a high-contrast labelled grid. Cell labels like 'C4' sit in each top-left corner."""
    overlay = Image.new("RGBA", img.size, (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    w, h = img.size
    cw, ch = w / cols, h / rows
    line = (255, 40, 200, 150)
    for c in range(1, cols):
        x = round(c * cw)
        d.line([(x, 0), (x, h)], fill=line, width=1)
    for r in range(1, rows):
        y = round(r * ch)
        d.line([(0, y), (w, y)], fill=line, width=1)
    font = _font(max(10, int(min(cw, ch) * 0.22)))
    for r in range(rows):
        for c in range(cols):
            label = f"{LETTERS[c]}{r + 1}"
            x, y = round(c * cw) + 2, round(r * ch) + 2
            bbox = d.textbbox((x, y), label, font=font)
            d.rectangle([bbox[0] - 2, bbox[1] - 1, bbox[2] + 2, bbox[3] + 1], fill=(0, 0, 0, 170))
            d.text((x, y), label, fill=(255, 255, 0, 255), font=font)
    return Image.alpha_composite(img.convert("RGBA"), overlay).convert("RGB")


def capture(p):
    """
    params: region [x, y, w, h] in screen pixels (default: primary monitor),
            max_width, grid {cols, rows}, quality
    returns: image (base64 JPEG), mime, width, height, region, cols, rows
    """
    region = p.get("region")
    max_width = int(p.get("max_width") or 1400)
    quality = int(p.get("quality") or 80)
    grid = p.get("grid")
    with mss.mss() as sct:
        if region:
            x, y, w, h = [int(v) for v in region]
            mon = {"left": x, "top": y, "width": max(1, w), "height": max(1, h)}
        else:
            m = _primary(sct)
            mon = {"left": m["left"], "top": m["top"], "width": m["width"], "height": m["height"]}
        shot = sct.grab(mon)
        img = Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")

    # Zoomed crops get upscaled so small UI stays legible to the model.
    scale = min(max_width / img.width, 3.0) if region else min(1.0, max_width / img.width)
    if abs(scale - 1.0) > 0.01:
        img = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))), Image.LANCZOS)

    cols = rows = None
    if grid:
        cols = max(2, min(26, int(grid.get("cols", 12))))
        rows = max(2, min(26, int(grid.get("rows", 9))))
        img = _draw_grid(img, cols, rows)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality, optimize=True)
    return {
        "image": base64.b64encode(buf.getvalue()).decode("ascii"),
        "mime": "image/jpeg",
        "width": img.width,
        "height": img.height,
        "region": [mon["left"], mon["top"], mon["width"], mon["height"]],
        "cols": cols,
        "rows": rows,
    }
