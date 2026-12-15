"""Maakt verkleinde kopieën van de avatarafbeeldingen.

De originelen in public/avatars/ blijven onaangeroerd. De kopieën komen in
public/avatars-small/ (zelfde mappen- en bestandsnamen). Zet daarna in
public/avatar.js:  const AVATAR_BASE = "/avatars-small";

Gebruik (vanuit de projectroot):
    pip install pillow
    python tools/resize_avatars.py
"""
from pathlib import Path
from PIL import Image

SRC = Path("public/avatars")
DST = Path("public/avatars-small")
MAX_SIZE = (600, 800)   # 3:4, passend bij de portretkaart

count = 0
for gender in ("male", "female"):
    (DST / gender).mkdir(parents=True, exist_ok=True)
    for src in sorted((SRC / gender).glob("*.jpg")):
        with Image.open(src) as im:
            im = im.convert("RGB")
            im.thumbnail(MAX_SIZE, Image.LANCZOS)
            im.save(DST / gender / src.name, "JPEG", quality=82, optimize=True, progressive=True)
        count += 1
print(f"{count} afbeeldingen verkleind naar {DST}/")
