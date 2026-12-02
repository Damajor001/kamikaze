"""One real check-proof call: light a fuse as the live test user, photograph-like image of paper with the code, invoke.
usage: python3 tests/live_check_proof.py <email> <password>   (run with no proxy env)"""
import json, sys, time, uuid, urllib.request, urllib.error, random
from PIL import Image, ImageDraw, ImageFont, ImageFilter
URL = "https://usqytwityfysqaezpsok.supabase.co"; KEY = "sb_publishable_n7hwnHHg2NG7YWKcJpQ0ig_-Z40MGvj"
def req(method, path, tok=None, body=None, raw=None, ctype="application/json"):
    h = {"apikey": KEY, "Content-Type": ctype}
    if tok: h["Authorization"] = "Bearer " + tok
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(urllib.request.Request(URL + path, data=data, method=method, headers=h), timeout=90) as r:
            t = r.read().decode(); return r.status, (json.loads(t) if t and t[0] in "[{" else t)
    except urllib.error.HTTPError as e:
        t = e.read().decode()
        try: return e.code, json.loads(t)
        except Exception: return e.code, t
email, pw = sys.argv[1:3]
s, d = req("POST", "/auth/v1/token?grant_type=password", body={"email": email, "password": pw}); tok, uid = d["access_token"], d["user"]["id"]
title = "Write the fuse code on a sheet of paper"
s, f = req("POST", "/rest/v1/rpc/light_fuse", tok, {"p_title": title, "p_deadline": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600)), "p_stake": 10})
fid, code = f["id"], f["code"]; print("fuse", fid, code)
# paper on a wooden desk, code in big marker, slightly rotated + blurred like a phone photo
img = Image.new("RGB", (1280, 960), (120, 82, 50)); dr = ImageDraw.Draw(img)
for y in range(0, 960, 6): dr.line([(0, y), (1280, y + random.randint(-3, 3))], fill=(110 + random.randint(0, 25), 75 + random.randint(0, 15), 45), width=3)
paper = Image.new("RGB", (820, 640), (246, 244, 236)); pd = ImageDraw.Draw(paper)
for y in range(80, 640, 38): pd.line([(0, y), (820, y)], fill=(170, 195, 225), width=2)
fb = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
pd.text((60, 150), code, font=ImageFont.truetype(fb, 130), fill=(20, 20, 30))
pd.text((60, 380), "KAMIKAZE fuse code", font=ImageFont.truetype(fb, 44), fill=(40, 40, 120))
paper = paper.rotate(4, expand=True, fillcolor=(120, 82, 50)); img.paste(paper, (220, 130))
img = img.filter(ImageFilter.GaussianBlur(1.2)); img.save("/tmp/kmz_proof.jpg", quality=85)
path = f"{uid}/{fid}/{uuid.uuid4()}.jpg"
s, d = req("POST", f"/storage/v1/object/proofs/{path}", tok, raw=open("/tmp/kmz_proof.jpg", "rb").read(), ctype="image/jpeg"); print("upload", s, d)
t0 = time.time(); s, d = req("POST", "/functions/v1/check-proof", tok, {"fuse_id": fid, "path": path})
print("check-proof", s, round(time.time() - t0, 1), "s", json.dumps(d))
s2, rows = req("GET", f"/rest/v1/fuses?id=eq.{fid}&select=status,resolved_by,reward,attempts", tok); print("fuse after", rows)
json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "code": code, "status": s, "response": d, "fuse_after": rows}, open("tests/last_ai_check.json", "w"), indent=2)
