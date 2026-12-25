import zlib, struct, pathlib, math

out_dir = pathlib.Path(__file__).resolve().parent.parent / "public" / "icons"
out_dir.mkdir(parents=True, exist_ok=True)

def png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    c = chunk_type + data
    return struct.pack("!I", len(data)) + c + struct.pack("!I", zlib.crc32(c) & 0xFFFFFFFF)

def render_icon(size: int) -> bytes:
    rows = []
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    r_outer = size * 0.44
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            nx = (x - cx) / max(1.0, size / 2.0)
            ny = (y - cy) / max(1.0, size / 2.0)
            # Rounded square background (#0d1421 -> #132238 gradient)
            ax = max(abs(x - cx) - size * 0.30, 0.0)
            ay = max(abs(y - cy) - size * 0.30, 0.0)
            dist = math.hypot(ax, ay)
            if dist > size * 0.19:
                row.extend((0, 0, 0, 0))
                continue
            alpha = 255
            if dist > size * 0.16:
                alpha = int(255 * max(0.0, 1.0 - (dist - size * 0.16) / (size * 0.03)))
            # Deep slate gradient
            br = int(12 + (1 - y / size) * 14)
            bg = int(20 + (1 - y / size) * 26)
            bb = int(34 + (1 - y / size) * 40)

            # Iron Condor payoff silhouette curve (emerald profit tent)
            # Shape: flat low wings for |nx| > 0.45, sloping up to flat high center for |nx| < 0.24
            axn = abs(nx)
            if axn <= 0.24:
                curve_y = -0.32
            elif axn >= 0.56:
                curve_y = 0.30
            else:
                t = (axn - 0.24) / (0.56 - 0.24)
                curve_y = -0.32 + t * 0.62

            # Zero reference line
            zero_d = abs(ny - 0.08)
            curve_d = abs(ny - curve_y)
            stroke = 0.11 if size >= 48 else 0.16
            if curve_d < stroke and axn < 0.78:
                # Emerald for upper zone, rose for lower wing
                if ny < 0.08:
                    br, bg, bb = 16, 217, 138
                else:
                    br, bg, bb = 248, 113, 113
            elif zero_d < (0.025 if size >= 48 else 0.05) and axn < 0.76:
                br, bg, bb = 100, 116, 139
            row.extend((br, bg, bb, alpha))
        rows.append(bytes(row))
    raw = b"".join(rows)
    ihdr = struct.pack("!IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", zlib.compress(raw, 9)) + png_chunk(b"IEND", b"")

for s in (16, 32, 48, 128):
    (out_dir / f"icon{s}.png").write_bytes(render_icon(s))
print("Icons generated:", sorted(p.name for p in out_dir.iterdir()))
