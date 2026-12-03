#!/usr/bin/env python3
"""App Store screenshot frames for the iPhone apps (owner, 2026-11-06; v2 2026-11-21; v3 2026-12-03).

v3 (owner: "i want the picture looks alive and vibrant. not just showing the dry
screenshots but look at other competitors"). Built after reading the TaskRabbit,
Thumbtack and Angi listings:
  - a real job photo across the top, cut by a sweeping curve into the brand blue;
    the first two frames can share one photo as a panorama ("pano": [index, count])
  - the real screen in a tilted phone
  - pieces of that same screen lifted out of the phone ("lift"), larger, so the
    one thing each frame is about (the price, the arrival window) reads at a glance
  - short true promises as white pills or one card ("pills", "trust")
  - a frame of real finished jobs as a stack of photos ("stack")
  - English and Spanish; per-language placement in "override" when a capture differs

Photos come from images/real-* (already public on the website), never stock and
never a person. A photo appears once in a set, except across the frames of one
panorama.

    python3 scripts/app-store-frames.py --raw DIR --out DIR [--captions FILE] [--lang en|es|all]

DIR/<lang>/<name>.png are the raw screens. Writes OUT/<lang>/NN-<name>.png at
1320 x 2868 (the 6.9-inch size) and OUT/<lang>-6.3/NN-<name>.png at 1206 x 2622
(the 6.3-inch size App Store Connect requires in its first slot). Run by the
screenshot workflows in codemagic.yaml. Needs Pillow.
"""
import argparse
import json
import math
import pathlib
import sys

from PIL import Image, ImageChops, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps

WIDTH, HEIGHT = 1320, 2868
SMALL = (1206, 2622)
# Brand tokens (assets/css/marketing.css :root): --cyan, --cyan-dark, --ink.
SKY = (0x00, 0xBF, 0xFF)
SKY_DARK = (0x00, 0x99, 0xCC)
INK = (0x0D, 0x11, 0x17)
WHITE = (255, 255, 255)
SHADOW = (3, 34, 56)

# The iPhone's own typeface on the Codemagic Mac (a variable font: the weight is
# picked by name); Segoe UI or Arial for a preview on Windows.
FONTS = {
    'Bold': ['/System/Library/Fonts/SFNS.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
             'C:/Windows/Fonts/segoeuib.ttf', 'C:/Windows/Fonts/arialbd.ttf',
             '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'],
    'Semibold': ['/System/Library/Fonts/SFNS.ttf', '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
                 'C:/Windows/Fonts/seguisb.ttf', 'C:/Windows/Fonts/arialbd.ttf',
                 '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'],
}
HEADLINE_SIZE = 124
SUBLINE_SIZE = 56
SIDE_MARGIN = 92
TOP_MARGIN = 196
REPO = pathlib.Path(__file__).resolve().parent.parent
_fonts = {}


def font(weight, size):
    key = (weight, size)
    if key not in _fonts:
        for path in FONTS[weight]:
            if pathlib.Path(path).exists():
                loaded = ImageFont.truetype(path, size)
                if path.endswith('SFNS.ttf'):
                    try:
                        loaded.set_variation_by_name(weight)
                    except Exception:
                        pass
                _fonts[key] = loaded
                break
        else:
            sys.exit('No usable font found: ' + ', '.join(FONTS[weight]))
    return _fonts[key]


def vertical(size, top, bottom, top_alpha=255, bottom_alpha=255):
    w, h = size
    column = Image.new('RGBA', (1, h))
    column.putdata([tuple(round(top[i] + (bottom[i] - top[i]) * y / max(1, h - 1)) for i in range(3))
                    + (round(top_alpha + (bottom_alpha - top_alpha) * y / max(1, h - 1)),) for y in range(h)])
    return column.resize(size)


def rounded_mask(size, radius):
    mask = Image.new('L', size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size[0] - 1, size[1] - 1), radius=radius, fill=255)
    return mask


def cover(path, size, fx=0.5, fy=0.5):
    """The photo filling `size`, cropped around a focus point."""
    photo = ImageOps.exif_transpose(Image.open(REPO / path)).convert('RGB')
    scale = max(size[0] / photo.width, size[1] / photo.height)
    resized = photo.resize((round(photo.width * scale), round(photo.height * scale)), Image.LANCZOS)
    left = int((resized.width - size[0]) * fx)
    top = int((resized.height - size[1]) * fy)
    return resized.crop((left, top, left + size[0], top + size[1]))


def drop_shadow(canvas, layer, pos, blur, offset, opacity):
    alpha = layer.getchannel('A').point(lambda v: v * opacity // 255)
    pad = blur * 3
    shade = Image.new('L', (layer.width + 2 * pad, layer.height + 2 * pad), 0)
    shade.paste(alpha, (pad, pad))
    tinted = Image.new('RGBA', shade.size, SHADOW + (0,))
    tinted.putalpha(shade.filter(ImageFilter.GaussianBlur(blur)))
    canvas.alpha_composite(tinted, (pos[0] - pad + offset[0], pos[1] - pad + offset[1]))


def place(canvas, layer, center, angle=0, blur=40, offset=(0, 34), opacity=120):
    """Put a layer on the canvas around its centre, turned and with a soft shadow."""
    if angle:
        layer = layer.rotate(angle, resample=Image.BICUBIC, expand=True)
    pos = (round(center[0] - layer.width / 2), round(center[1] - layer.height / 2))
    drop_shadow(canvas, layer, pos, blur, offset, opacity)
    canvas.alpha_composite(layer, pos)


class Phone:
    """The raw screen in an iPhone body, and where any screen point lands on the canvas."""

    def __init__(self, screen, width, center, angle):
        self.width, self.center, self.angle = width, center, angle
        self.bezel = round(width * 0.024)
        corner = round(width * 0.135)
        inner_w = width - 2 * self.bezel
        self.scale = inner_w / screen.width
        shot = screen.resize((inner_w, round(screen.height * self.scale)), Image.LANCZOS)
        self.height = shot.height + 2 * self.bezel
        body = Image.new('RGBA', (width, self.height), (0, 0, 0, 0))
        draw = ImageDraw.Draw(body)
        draw.rounded_rectangle((0, 0, width - 1, self.height - 1), radius=corner, fill=(70, 76, 86, 255))
        draw.rounded_rectangle((5, 5, width - 6, self.height - 6), radius=corner - 5, fill=INK + (255,))
        body.paste(shot, (self.bezel, self.bezel), rounded_mask(shot.size, corner - self.bezel))
        island_w, island_h = round(inner_w * 0.30), round(inner_w * 0.088)
        ix, iy = (width - island_w) // 2, self.bezel + round(inner_w * 0.03)
        draw.rounded_rectangle((ix, iy, ix + island_w, iy + island_h), radius=island_h // 2, fill=(0, 0, 0, 255))
        self.image = body

    def to_canvas(self, rx, ry):
        """Where a point of the raw screen lands on the canvas, the phone turned."""
        dx = self.bezel + rx * self.scale - self.width / 2
        dy = self.bezel + ry * self.scale - self.height / 2
        a = math.radians(self.angle)
        return (self.center[0] + dx * math.cos(a) + dy * math.sin(a),
                self.center[1] - dx * math.sin(a) + dy * math.cos(a))


def whitened(crop):
    """A capture under a dimmed sheet: lift its grey to white and drop the blurred rows behind it."""
    corner = crop.getpixel((6, 6))
    table = []
    for channel in range(3):
        top = max(1, corner[channel])
        table += [min(255, round(v * 255 / top)) for v in range(256)]
    crop = crop.point(table)
    red, green, blue = (band.point(lambda v: 255 if v > 172 else 0) for band in crop.split())
    light = ImageChops.darker(ImageChops.darker(red, green), blue)
    return Image.composite(Image.new('RGB', crop.size, WHITE), crop, light)


def ui_card(screen, box, width, radius, clean):
    crop = screen.crop(tuple(box)).convert('RGB')
    if clean:
        crop = whitened(crop)
    crop = crop.resize((round(width), round(crop.height * width / crop.width)), Image.LANCZOS)
    card = Image.new('RGBA', crop.size, (0, 0, 0, 0))
    card.paste(crop, (0, 0), rounded_mask(crop.size, radius))
    return card


def check_icon(size):
    big = size * 4
    icon = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(icon)
    draw.ellipse((0, 0, big - 1, big - 1), fill=SKY + (255,))
    draw.line([(big * 0.28, big * 0.52), (big * 0.44, big * 0.68), (big * 0.73, big * 0.36)],
              fill=WHITE + (255,), width=round(big * 0.09), joint='curve')
    return icon.resize((size, size), Image.LANCZOS)


def pill(text, size=46):
    face = font('Bold', size)
    text_w = ImageDraw.Draw(Image.new('L', (1, 1))).textlength(text, font=face)
    h = round(size * 2.15)
    icon = check_icon(round(h * 0.58))
    w = round(h * 0.26 + icon.width + h * 0.2 + text_w + h * 0.42)
    layer = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    draw.rounded_rectangle((0, 0, w - 1, h - 1), radius=h // 2, fill=WHITE + (255,))
    x = round(h * 0.26)
    layer.alpha_composite(icon, (x, (h - icon.height) // 2))
    draw.text((x + icon.width + round(h * 0.2), h / 2), text, font=face, fill=INK, anchor='lm')
    return layer


def trust_card(lines, size=46, min_w=0, min_h=0):
    """One white card of short, true promises, each with a check."""
    face = font('Bold', size)
    measure = ImageDraw.Draw(Image.new('L', (1, 1)))
    row = round(size * 1.95)
    icon = check_icon(round(size * 1.15))
    pad = round(size * 0.85)
    content_h = row * len(lines) - round(row - size * 1.3)
    w = max(round(pad * 2 + icon.width + size * 0.45 + max(measure.textlength(t, font=face) for t in lines)), min_w)
    h = max(pad * 2 + content_h, min_h)
    layer = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer)
    draw.rounded_rectangle((0, 0, w - 1, h - 1), radius=round(size * 0.9), fill=WHITE + (255,))
    y = (h - content_h) // 2
    for text in lines:
        layer.alpha_composite(icon, (pad, y))
        draw.text((pad + icon.width + round(size * 0.45), y + icon.height / 2), text, font=face, fill=INK, anchor='lm')
        y += row
    return layer


def balanced(draw, text, face, max_width):
    """The fewest lines that fit, then as even as they can be."""
    def greedy(limit):
        lines, line = [], ''
        for word in text.split():
            trial = (line + ' ' + word).strip()
            if draw.textlength(trial, font=face) <= limit or not line:
                line = trial
            else:
                lines.append(line)
                line = word
        return lines + ([line] if line else [])
    fewest = len(greedy(max_width))
    low, high = max_width * 0.4, max_width
    while high - low > 4:
        middle = (low + high) / 2
        if len(greedy(middle)) <= fewest:
            high = middle
        else:
            low = middle
    return greedy(high)


def write_words(canvas, headline, subline, size=HEADLINE_SIZE):
    draw = ImageDraw.Draw(canvas)
    max_width = WIDTH - 2 * SIDE_MARGIN
    # Two lines at most: a long Spanish headline steps down a little instead.
    while size > 100 and len(balanced(draw, headline, font('Bold', size), max_width)) > 2:
        size -= 4
    lines, y = [], TOP_MARGIN
    for line in balanced(draw, headline, font('Bold', size), max_width):
        lines.append((y, line, font('Bold', size), WHITE))
        y += round(size * 1.08)
    if subline:
        y += 30
        for line in balanced(draw, subline, font('Semibold', SUBLINE_SIZE), max_width):
            lines.append((y, line, font('Semibold', SUBLINE_SIZE), (226, 246, 255)))
            y += round(SUBLINE_SIZE * 1.3)
    # A soft shadow keeps the words readable over any photo.
    halo = Image.new('L', canvas.size, 0)
    halo_draw = ImageDraw.Draw(halo)
    for top, line, face, _ in lines:
        halo_draw.text((SIDE_MARGIN, top + 4), line, font=face, fill=150)
    shade = Image.new('RGBA', canvas.size, INK + (0,))
    shade.putalpha(halo.filter(ImageFilter.GaussianBlur(14)))
    canvas.alpha_composite(shade)
    draw = ImageDraw.Draw(canvas)
    for top, line, face, color in lines:
        draw.text((SIDE_MARGIN, top), line, font=face, fill=color)


def curve_y(x, curve, index, count):
    left, right, bulge = curve
    u = (x + WIDTH * index) / (WIDTH * count)
    return left + (right - left) * u - bulge * math.sin(math.pi * u)


def background(frame):
    canvas = vertical((WIDTH, HEIGHT), SKY, SKY_DARK)
    glow = Image.new('L', (WIDTH, HEIGHT), 0)
    ImageDraw.Draw(glow).ellipse((-300, 1700, WIDTH + 300, 3500), fill=70)
    canvas.alpha_composite(Image.merge('RGBA', (Image.new('L', (WIDTH, HEIGHT), 255),) * 3
                                       + (glow.filter(ImageFilter.GaussianBlur(180)),)))
    if not frame.get('photo'):
        return canvas
    index, count = frame.get('pano', [0, 1])
    curve = frame.get('curve', [1380, 1240, 90])
    band = int(max(curve_y(x, curve, index, count) for x in range(0, WIDTH + 1, 8))) + 40
    photo = cover(frame['photo'], (WIDTH * count, band), frame.get('fx', 0.5), frame.get('fy', 0.5))
    photo = photo.crop((WIDTH * index, 0, WIDTH * (index + 1), band))
    if frame.get('blur', 1.0):
        photo = photo.filter(ImageFilter.GaussianBlur(frame.get('blur', 1.0)))
    photo = ImageEnhance.Contrast(ImageEnhance.Color(photo).enhance(1.12)).enhance(1.04).convert('RGBA')
    photo.alpha_composite(vertical((WIDTH, min(band, 1050)), INK, INK, 178, 0))
    # Photo above the curve, brand blue below; drawn at twice the size for a clean edge.
    points = [(x * 2, curve_y(x, curve, index, count) * 2) for x in range(0, WIDTH + 1, 4)]
    mask = Image.new('L', (WIDTH * 2, band * 2), 0)
    ImageDraw.Draw(mask).polygon([(0, 0)] + points + [(WIDTH * 2, 0)], fill=255)
    photo.putalpha(mask.resize((WIDTH, band), Image.LANCZOS))
    canvas.alpha_composite(photo)
    edge = Image.new('L', (WIDTH * 2, band * 2), 0)
    ImageDraw.Draw(edge).line(points, fill=150, width=10)
    canvas.alpha_composite(Image.merge('RGBA', (Image.new('L', (WIDTH, band), 255),) * 3
                                       + (edge.resize((WIDTH, band), Image.LANCZOS),)))
    return canvas


def photo_stack_card(item, lang):
    image = cover(item['photo'], tuple(item['size']), item.get('fx', 0.5), item.get('fy', 0.5))
    image = ImageEnhance.Color(image).enhance(1.1)
    card = Image.new('RGBA', (image.width + 28, image.height + 28), (0, 0, 0, 0))
    ImageDraw.Draw(card).rounded_rectangle((0, 0, card.width - 1, card.height - 1), radius=42, fill=WHITE + (255,))
    card.paste(image, (14, 14), rounded_mask(image.size, 30))
    if item.get('label'):
        label = pill(item['label'][lang], 38)
        card.alpha_composite(label, (34, card.height - label.height - 34))
    return card


def render(frame, screens, lang):
    frame = {**frame, **frame.get('override', {}).get(lang, {})}
    canvas = background(frame)
    words = frame[lang]
    write_words(canvas, words['headline'], words.get('subline', ''), frame.get('size', HEADLINE_SIZE))
    stack = frame.get('stack', [])
    # A photo card sits behind the phone unless it is marked "over".
    for item in [item for item in stack if not item.get('over')]:
        place(canvas, photo_stack_card(item, lang), item['at'], item.get('angle', 0), blur=40, offset=(0, 36))
    phone = None
    if frame.get('phone'):
        spec = frame['phone']
        phone = Phone(screens(spec['screen']), spec['width'], spec['at'], spec.get('angle', 0))
        place(canvas, phone.image, spec['at'], phone.angle, blur=60, offset=(0, 60), opacity=150)
    for lift in frame.get('lift', []):
        x0, y0, x1, y1 = lift['box']
        width = (x1 - x0) * phone.scale * lift.get('zoom', 1.28)
        card = ui_card(screens(lift.get('screen', frame['phone']['screen'])), lift['box'], width,
                       lift.get('radius', 34), lift.get('clean', False))
        cx, cy = phone.to_canvas((x0 + x1) / 2, (y0 + y1) / 2)
        dx, dy = lift.get('shift', [0, 0])
        place(canvas, card, (cx + dx, cy + dy), phone.angle + lift.get('turn', 0), blur=34, offset=(0, 30), opacity=135)
    for item in [item for item in stack if item.get('over')]:
        place(canvas, photo_stack_card(item, lang), item['at'], item.get('angle', 0), blur=40, offset=(0, 36))
    if frame.get('trust'):
        spec = frame['trust']
        card = trust_card(spec[lang], spec.get('size', 46), spec.get('min_w', 0), spec.get('min_h', 0))
        if 'anchor' in spec:
            center, angle = phone.to_canvas(*spec['anchor']), phone.angle + spec.get('turn', 0)
        else:
            center, angle = spec['at'], spec.get('angle', 0)
        place(canvas, card, center, angle, blur=36, offset=(0, 30), opacity=130)
    for spec in frame.get('pills', []):
        layer = pill(spec[lang])
        center = spec['at'] if 'left' not in spec else (spec['left'] + layer.width / 2, spec['at'][1])
        place(canvas, layer, center, spec.get('angle', 0), blur=26, offset=(0, 20), opacity=90)
    return canvas.convert('RGB')


def screens_used(frame):
    names = set()
    for variant in [frame] + list(frame.get('override', {}).values()):
        if variant.get('phone'):
            names.add(variant['phone']['screen'])
        names.update(lift['screen'] for lift in variant.get('lift', []) if lift.get('screen'))
    return names


def check_photos(spec):
    """Each photo once, except across the frames of one panorama, which sit side by side."""
    uses = {}
    for position, name in enumerate(spec['order']):
        frame = spec['frames'][name]
        if frame.get('photo'):
            uses.setdefault(frame['photo'], []).append((position, frame.get('pano')))
        for item in frame.get('stack', []):
            uses.setdefault(item['photo'], []).append((position, None))
    for path, where in uses.items():
        if len(where) == 1:
            continue
        panos = [pano for _, pano in where]
        positions = [position for position, _ in where]
        if (None in panos or len({pano[1] for pano in panos}) != 1 or len(where) != panos[0][1]
                or sorted(pano[0] for pano in panos) != list(range(len(where)))
                or positions != list(range(positions[0], positions[0] + len(where)))):
            sys.exit(f'{path} is used twice in this set, outside one panorama.')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--raw', required=True, help='folder of raw screens: <lang>/<name>.png')
    parser.add_argument('--out', required=True, help='folder for the framed screens')
    parser.add_argument('--captions', default=str(REPO / 'mobile/ios/Customer/UITests/store-captions.json'))
    parser.add_argument('--lang', default='all', choices=['en', 'es', 'all'])
    args = parser.parse_args()

    spec = json.loads(pathlib.Path(args.captions).read_text(encoding='utf-8'))
    check_photos(spec)
    raw, out = pathlib.Path(args.raw), pathlib.Path(args.out)
    langs = ['en', 'es'] if args.lang == 'all' else [args.lang]

    made, missing = 0, []
    for lang in langs:
        cache = {}

        def screens(name):
            if name not in cache:
                cache[name] = Image.open(raw / lang / (name + '.png')).convert('RGB')
            return cache[name]

        for folder in (out / lang, out / (lang + '-6.3')):
            folder.mkdir(parents=True, exist_ok=True)
        for position, name in enumerate(spec['order'], start=1):
            frame = spec['frames'][name]
            absent = [s for s in sorted(screens_used(frame)) if not (raw / lang / (s + '.png')).exists()]
            if absent:
                missing.append(f'{lang}/{name} (no {", ".join(absent)})')
                continue
            image = render(frame, screens, lang)
            file_name = f'{position:02d}-{name}.png'
            image.save(out / lang / file_name, optimize=True)
            image.resize(SMALL, Image.LANCZOS).save(out / (lang + '-6.3') / file_name, optimize=True)
            made += 1
            print(f'{lang}/{file_name}', flush=True)
    if missing:
        print('Skipped, raw screen missing: ' + ', '.join(missing))
    if not made:
        sys.exit('No frames were made.')


if __name__ == '__main__':
    main()
