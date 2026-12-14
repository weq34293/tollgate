#!/usr/bin/env python3
"""Render docs/assets/tollgate-demo.mp4 from PIL frames + ffmpeg.

Judge-view audit (visual-design-laws): one accent focus per scene
(Von Restorff), no overflow or half-cut lines (Aesthetic-Usability,
asserted below), strongest frame first and a conclusion last
(Serial Position / Peak-End), <=8 policy cards (Miller), secondary
items deleted rather than shrunk (Occam). Numbers/txs are the live
5-agent fleet from README.md + demo/vaults.json: 9 spends landed,
7 denials, 1 owner-approved, 0 pending.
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
def check(d, text, f, maxw):
    w = d.textlength(text, font=f)
    assert w <= maxw, f"text overflow ({w:.0f}px > {maxw}px): {text!r}"
def caption(d, text):
    d.rectangle([0, H - 92, W, H], fill=(8, 11, 22))
    size = 34
    while size > 26 and d.textlength(text, font=B(size)) > W - 80:
        size -= 2
    check(d, text, B(size), W - 80)
    center(d, H - 68, text, B(size), ACC)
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

# 3 vault: 8 policy cards; velocity/expiry dropped (Occam) for the
# approval queue, merchant sub-budget, self-dealing block, key rotation
im, d = canvas()
center(d, 56, "The vault holds the money", B(58))
center(d, 134, "Soroban policy vault — the agent can only call spend()", R(34), MUT)
items = ["per-tx cap", "rolling window budget",
         "allowlist (default-deny)", "merchant sub-budget (#14)",
         "human approval queue (#15)", "self-dealing block (#13)",
         "agent key rotation", "one-way revoke"]
y = 206
for i, t in enumerate(items):
    x = 90 + (i % 2) * 570; yy = y + (i // 2) * 102
    d.rounded_rectangle([x, yy, x + 530, yy + 84], 14, fill=CARD)
    check(d, t, B(28), 530 - 48)
    d.text((x + 24, yy + 25), t, font=B(28), fill=FG)
caption(d, "Checked by the contract before any token moves.")
scenes.append((im, 9))

# 4 live fleet transcript (real txs, README.md + demo/vaults.json):
# capped-agent #14 sub-budget denial, approval-agent #15 -> queue ->
# owner approve, second request owner-rejected
im, d = canvas()
d.rounded_rectangle([70, 48, W - 70, H - 124], 18, fill=(8, 11, 22), outline=(52, 64, 102), width=2)
lines = [
    ("$ 5-agent fleet live on Stellar testnet", MUT),
    ("capped-agent CDJZHIIK...BHJK  merchant cap 2 XLM", FG),
    ("  spends 1.5 XLM -> landed        tx 2a28c840...", GRN),
    ("  next 1 XLM (global window only 2.5/5 XLM)", FG),
    ("  -> DENIED #14 MERCHANT_CAP_EXCEEDED  tx 98aadaf0...", RED),
    ("approval-agent CBSPPWJ4...HDF7  threshold 1 XLM", FG),
    ("  spends 0.5 XLM -> landed        tx 6ce1a7ac...", GRN),
    ("  direct 2 XLM -> DENIED #15 APPROVAL_REQUIRED", RED),
    ("  request_spend queued            tx fbdfb963...", FG),
    ("  owner approve_spend -> executed tx 806b3efe...", GRN),
    ("  second request -> owner rejected tx cb5e92b6...", FG),
]
y = 84
for t, c in lines:
    f = MB(26) if ("DENIED" in t or "landed" in t or "executed" in t) else M(26)
    check(d, t, f, W - 210)
    d.text((105, y), t, font=f, fill=c); y += 46
caption(d, "Real testnet txs. Denials are typed codes agents can act on.")
scenes.append((im, 12))

# 5 dashboard: crop ends between rows (no half-cut line), scaled
# proportionally and centred above the caption
dash = Image.open("docs/assets/dashboard-fleet.png").convert("RGB")
dash = dash.crop((0, 0, dash.width, 490))
dash = dash.resize((W, round(dash.height * W / dash.width)))
im, d = canvas()
im.paste(dash, (0, (H - 92 - dash.height) // 2))
caption(d, "5 agents live: 9 spends, 7 denials, 1 owner-approved.")
scenes.append((im, 9))

# 6 x402 + notifier + verify
im, d = canvas()
center(d, 84, "Agents pay APIs. Owners get paged.", B(52))
y = 204
for t in ["x402 quote -> policy-checked spend -> resource",
          "USDC vault via SEP-41, same policy engine",
          "approval notifier: Slack / Discord push to owner",
          "policy simulator: backtest limits before funding",
          "verify-live + 46 contract / 61 JS tests, no keys"]:
    check(d, "•  " + t, R(35), W - 240)
    d.text((150, y), "•  " + t, font=R(35), fill=FG); y += 68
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
# -t caps the total: the concat demuxer otherwise repeats the final
# still for its full duration again (59s of scenes -> 65s file)
subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0",
                "-i", "/tmp/tg-video/list.txt", "-vf", "fps=30,format=yuv420p",
                "-c:v", "libx264", "-r", "30",
                "-t", str(sum(s for _, s in scenes)),
                "docs/assets/tollgate-demo.mp4"], check=True)
print("wrote docs/assets/tollgate-demo.mp4",
      os.path.getsize("docs/assets/tollgate-demo.mp4"), "bytes,",
      sum(s for _, s in scenes), "s")
