#!/usr/bin/env python3
"""Render docs/assets/tollgate-demo.mp4 from PIL frames + ffmpeg.

Judge-view audit fixes vs v1: no tiny text, no duplicate slides, real
enforcement transcript from a fresh testnet deploy, dashboard shown
full-frame, one idea per scene with a large caption.
"""
import subprocess, os
from PIL import Image, ImageDraw, ImageFont

W, H = 1280, 720
BG = (13, 17, 32); CARD = (24, 31, 54); FG = (238, 242, 255)
MUT = (150, 163, 196); ACC = (245, 166, 35); GRN = (74, 222, 128); RED = (248, 113, 113)
FD = "/usr/share/fonts/truetype/dejavu/"
def font(name, size): return ImageFont.truetype(FD + name, size)
B = lambda s: font("DejaVuSans-Bold.ttf", s)
R = lambda s: font("DejaVuSans.ttf", s)
M = lambda s: font("DejaVuSansMono.ttf", s)
MB = lambda s: font("DejaVuSansMono-Bold.ttf", s)

def canvas():
    im = Image.new("RGB", (W, H), BG); return im, ImageDraw.Draw(im)
def center(d, y, text, f, fill=FG):
    w = d.textlength(text, font=f); d.text(((W - w) / 2, y), text, font=f, fill=fill)
def caption(d, text):
    d.rectangle([0, H - 92, W, H], fill=(8, 11, 22))
    center(d, H - 68, text, B(34), ACC)
def wrap(d, x, y, text, f, fill, width, lh):
    words, line = text.split(), ""
    for w_ in words:
        t = (line + " " + w_).strip()
        if d.textlength(t, font=f) > width:
            d.text((x, y), line, font=f, fill=fill); y += lh; line = w_
        else: line = t
    if line: d.text((x, y), line, font=f, fill=fill); y += lh
    return y

scenes = []  # (image, seconds)

# 1 title
im, d = canvas()
center(d, 210, "TOLLGATE", B(110))
center(d, 345, "policy-bound wallets for AI agents on Stellar", R(38), MUT)
center(d, 420, "Agents can pay now. Owners have no brakes.", B(40), ACC)
caption(d, "Tollgate is the brake.")
scenes.append((im, 6))

# 2 problem
im, d = canvas()
center(d, 90, "A JS guard is a gentleman's agreement", B(52))
rows = [("agent holds the key", "bypass the check, drain the wallet"),
        ("parallel payments", "race the daily budget, both pass"),
        ("process restart", "counters zero out, budget resets")]
y = 210
for a, b in rows:
    d.rounded_rectangle([140, y, W - 140, y + 96], 16, fill=CARD)
    d.text((180, y + 14), a, font=B(36), fill=RED)
    d.text((180, y + 56), b, font=R(30), fill=MUT); y += 122
caption(d, "Enforcement must live where the money lives.")
scenes.append((im, 8))

# 3 vault
im, d = canvas()
center(d, 80, "The vault holds the money", B(58))
center(d, 160, "Soroban policy vault — the agent can only call spend()", R(34), MUT)
items = ["per-tx cap", "rolling window budget", "merchant allowlist (default-deny)",
         "velocity limit", "expiry", "one-way revoke"]
y = 250
for i, t in enumerate(items):
    x = 150 + (i % 2) * 520; yy = y + (i // 2) * 104
    d.rounded_rectangle([x, yy, x + 470, yy + 84], 14, fill=CARD)
    d.text((x + 28, yy + 22), t, font=B(30), fill=FG)
caption(d, "Checked by the contract before any token moves.")
scenes.append((im, 8))

# 4 live enforcement transcript (fresh deploy, real)
im, d = canvas()
d.rounded_rectangle([70, 60, W - 70, H - 130], 18, fill=(8, 11, 22), outline=(52, 64, 102), width=2)
lines = [
    ("$ bash scripts/deploy-testnet.sh   # fresh vault, 59s", MUT),
    ("vault CAC7WFIR...G4  funded 20 XLM, merchant allowlisted", FG),
    ("agent spends 1.5 XLM to merchant", FG),
    ("  -> landed on-chain  tx eada1d8a...", GRN),
    ("agent tries 3 XLM (over per-tx cap)", FG),
    ("  -> DENIED  Error(Contract, #5) PER_TX_CAP_EXCEEDED", RED),
    ("agent pays a stranger", FG),
    ("  -> DENIED  Error(Contract, #6) MERCHANT_NOT_ALLOWED", RED),
    ("window filled to exactly 5 XLM, next stroop", FG),
    ("  -> DENIED  Error(Contract, #7) WINDOW_BUDGET_EXCEEDED", RED),
    ("owner revokes; agent spends 0.1 XLM", FG),
    ("  -> DENIED  Error(Contract, #1) REVOKED", RED),
]
y = 92
for t, c in lines:
    d.text((105, y), t, font=MB(27) if "DENIED" in t or "landed" in t else M(27), fill=c); y += 42
caption(d, "Real testnet run. Denials are typed codes agents can act on.")
scenes.append((im, 11))

# 5 dashboard full frame
dash = Image.open("docs/assets/dashboard-fleet.png").convert("RGB")
dash = dash.crop((0, 0, dash.width, int(dash.width * (H - 100) / W)))
dash = dash.resize((W, H - 100))
im, d = canvas()
im.paste(dash, ((W - dash.width) // 2, 0))
caption(d, "4 agents live: 9 spends landed, 4 denials stopped on-chain.")
scenes.append((im, 9))

# 6 x402 + verify
im, d = canvas()
center(d, 90, "Agents pay APIs through the vault", B(52))
y = 210
for t in ["x402 quote -> policy-checked on-chain spend -> resource",
          "USDC vault via SEP-41, same policy engine",
          "policy simulator: backtest limits before funding",
          "npm run verify-live — judges check enforcement in 3s,",
          "no keys, no toolchain, straight against testnet"]:
    d.text((150, y), "•  " + t, font=R(36), fill=FG); y += 66
caption(d, "Working product, verifiable by anyone.")
scenes.append((im, 9))

# 7 close
im, d = canvas()
center(d, 230, "Give your agent a budget,", B(64))
center(d, 315, "not your keys.", B(64), ACC)
center(d, 440, "github.com/weq34293/tollgate", M(36), MUT)
caption(d, "Tollgate — policy-bound wallets for AI agents.")
scenes.append((im, 6))

os.makedirs("/tmp/tg-video", exist_ok=True)
concat = []
for i, (im, secs) in enumerate(scenes):
    p = f"/tmp/tg-video/s{i}.png"; im.save(p)
    concat.append(f"file '{p}'\nduration {secs}")
concat.append(f"file '/tmp/tg-video/s{len(scenes)-1}.png'")
open("/tmp/tg-video/list.txt", "w").write("\n".join(concat))
subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                "-i", "/tmp/tg-video/list.txt", "-vf", "fps=30,format=yuv420p",
                "-c:v", "libx264", "-r", "30", "docs/assets/tollgate-demo.mp4"], check=True)
print("wrote docs/assets/tollgate-demo.mp4",
      os.path.getsize("docs/assets/tollgate-demo.mp4"), "bytes,",
      sum(s for _, s in scenes), "s")
