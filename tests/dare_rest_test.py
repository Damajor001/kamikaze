"""Stage 2 Dare: REST / RLS / storage / edge-function / live pg_cron tests as real users with real JWTs.
usage: python3 tests/dare_rest_test.py setup   ->  (wait ~70 s for pg_cron)  ->  python3 tests/dare_rest_test.py check
Direct REST calls bypass the sandbox proxy (no credential injection); SQL fixtures go through scripts/sql.sh."""
import json, sys, time, uuid, random, subprocess, urllib.request, urllib.error
from PIL import Image, ImageDraw, ImageFont, ImageFilter
URL = "https://usqytwityfysqaezpsok.supabase.co"; KEY = "sb_publishable_n7hwnHHg2NG7YWKcJpQ0ig_-Z40MGvj"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
STATE = "/tmp/kmz_dare_rest_state.json"; OUT = "tests/last_dare_rest_results.json"
res = []
def chk(n, ok, d=""):
    res.append({"name": n, "ok": bool(ok), "detail": str(d)[:240]}); print("PASS" if ok else "FAIL", n, "::", str(d)[:180])
def req(method, path, tok=None, body=None, raw=None, ctype="application/json", extra=None, timeout=90):
    h = {"apikey": KEY, "Content-Type": ctype}
    if tok: h["Authorization"] = "Bearer " + tok
    if extra: h.update(extra)
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    try:
        with opener.open(urllib.request.Request(URL + path, data=data, method=method, headers=h), timeout=timeout) as r:
            t = r.read().decode(); return r.status, (json.loads(t) if t and t[0] in "[{" else t)
    except urllib.error.HTTPError as e:
        t = e.read().decode()
        try: return e.code, json.loads(t)
        except Exception: return e.code, t
def sql(q): return json.loads(subprocess.run(["scripts/sql.sh", "-"], input=q, capture_output=True, text=True).stdout or "[]")
def login(u):
    s, d = req("POST", "/auth/v1/token?grant_type=password", body={"email": f"kmz-test-{u}@example.com", "password": f"TestPass-{u}-9182"})
    return d["access_token"], d["user"]["id"]
msg = lambda d: d.get("message") if isinstance(d, dict) else d
iso = lambda secs: time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + secs))
def paper_photo(code, path):
    img = Image.new("RGB", (1280, 960), (120, 82, 50)); dr = ImageDraw.Draw(img)
    for y in range(0, 960, 6): dr.line([(0, y), (1280, y + random.randint(-3, 3))], fill=(110 + random.randint(0, 25), 75, 45), width=3)
    paper = Image.new("RGB", (820, 640), (246, 244, 236)); pd = ImageDraw.Draw(paper)
    for y in range(80, 640, 38): pd.line([(0, y), (820, y)], fill=(170, 195, 225), width=2)
    fb = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    pd.text((60, 150), code, font=ImageFont.truetype(fb, 130), fill=(20, 20, 30))
    pd.text((60, 380), "KAMIKAZE dare code", font=ImageFont.truetype(fb, 44), fill=(40, 40, 120))
    paper = paper.rotate(4, expand=True, fillcolor=(120, 82, 50)); img.paste(paper, (220, 130))
    img.filter(ImageFilter.GaussianBlur(1.2)).save(path, quality=85)
    return open(path, "rb").read()

mode = sys.argv[1]
A, Aid = login("a"); B, Bid = login("b"); C, Cid = login("c")
if mode == "setup":
    sql(open("tests/reset_test_users.sql").read())
    # REST validation
    s, d = req("POST", "/rest/v1/rpc/send_dare", A, {"p_target": Aid, "p_task": "x", "p_deadline": iso(3600), "p_stake": 5, "p_target_stake": 5})
    chk("REST: self-dare blocked", s >= 400 and "yourself" in str(d), msg(d))
    s, d = req("POST", "/rest/v1/rpc/send_dare", A, {"p_target": Bid, "p_task": "x", "p_deadline": iso(3600), "p_stake": 500, "p_target_stake": 5})
    chk("REST: over-balance stake blocked", s >= 400 and "more than your Nerve" in str(d), msg(d))
    s, d = req("POST", "/rest/v1/rpc/send_dare", None, {"p_target": Bid, "p_task": "x", "p_deadline": iso(3600), "p_stake": 5, "p_target_stake": 5})
    chk("REST: anon cannot send a dare", s >= 400, (s, msg(d)))
    s, d = req("POST", "/rest/v1/rpc/find_players", None, {"p_query": "Tester"})
    chk("REST: anon cannot search players", s >= 400, (s, msg(d)))
    s, d = req("POST", "/rest/v1/rpc/find_players", C, {"p_query": "kmz-test-a@example.com"})
    chk("REST: email search returns the player, never the email", s == 200 and len(d) == 1 and d[0]["id"] == Aid and "email" not in json.dumps(d), d)
    # main dare A -> B, accepted, one shot with a real paper photo, real AI advisory
    s, d1 = req("POST", "/rest/v1/rpc/send_dare", A, {"p_target": Bid, "p_task": "Write the dare code on a sheet of paper", "p_deadline": iso(3600), "p_stake": 10, "p_target_stake": 10})
    s, d = req("POST", "/rest/v1/rpc/respond_dare", B, {"p_dare": d1["id"], "p_accept": True})
    chk("REST: B accepts", s == 200 and d["status"] == "accepted", d.get("status"))
    s, d = req("POST", "/functions/v1/dare-proof", None, {"dare_id": d1["id"], "path": "x"})
    chk("dare-proof refuses unauthenticated calls", s == 401, (s, d))
    photo = paper_photo(d1["code"], "/tmp/kmz_dare_proof.jpg")
    s, d = req("POST", f"/storage/v1/object/dare-proofs/{Cid}/{d1['id']}/{uuid.uuid4()}.jpg", C, raw=photo, ctype="image/jpeg")
    chk("C (not the target) cannot upload a proof for the dare", s >= 400, (s, d))
    s, d = req("POST", f"/storage/v1/object/dare-proofs/{Bid}/{d1['id']}/{uuid.uuid4()}.jpg", C, raw=photo, ctype="image/jpeg")
    chk("C cannot upload into B's folder", s >= 400, (s, d))
    path = f"{Bid}/{d1['id']}/{uuid.uuid4()}.jpg"
    s, d = req("POST", f"/storage/v1/object/dare-proofs/{path}", B, raw=photo, ctype="image/jpeg")
    chk("B uploads the one proof photo", s == 200, (s, d))
    s, d = req("POST", f"/storage/v1/object/dare-proofs/{Bid}/{d1['id']}/{uuid.uuid4()}.jpg", B, raw=photo, ctype="image/jpeg")
    chk("B's second upload refused (one shot)", s >= 400, (s, d))
    s, d = req("POST", "/functions/v1/dare-proof", C, {"dare_id": d1["id"], "path": path})
    chk("dare-proof refuses a non-target caller", s == 400 and "not found" in str(d).lower(), (s, d))
    t0 = time.time(); s, d = req("POST", "/functions/v1/dare-proof", B, {"dare_id": d1["id"], "path": path})
    ai = {"verdict": d.get("ai_verdict"), "reason": d.get("ai_reason"), "secs": round(time.time() - t0, 1)}
    chk("dare-proof records proof -> review; AI advisory stored", s == 200 and d.get("status") == "review" and d.get("ai_verdict") in ("pass", "fail", "unavailable"), ai)
    chk("real AI advisory on a paper photo with the code = pass", d.get("ai_verdict") == "pass", ai)
    s, d = req("POST", "/functions/v1/dare-proof", B, {"dare_id": d1["id"], "path": path})
    chk("second dare-proof submission blocked", s == 400 and "One shot" in str(d), (s, d))
    s, d = req("POST", f"/storage/v1/object/sign/dare-proofs/{path}", A, {"expiresIn": 60})
    chk("challenger can open the proof photo", s == 200 and "signedURL" in d, s)
    s, d = req("POST", f"/storage/v1/object/sign/dare-proofs/{path}", C, {"expiresIn": 60})
    chk("third party cannot open the proof photo", s >= 400, (s, d))
    s, d = req("GET", f"/storage/v1/object/dare-proofs/{path}", None)
    chk("anon cannot open the proof photo", s >= 400, s)
    s, rows = req("GET", f"/rest/v1/dares?id=eq.{d1['id']}&select=id,task", C)
    chk("third party cannot read the dare row", s == 200 and rows == [], (s, rows))
    s, rows = req("GET", "/rest/v1/dares?select=id", None)
    chk("anon cannot read dares", rows == [] or s in (401, 403), (s, rows))
    s, d = req("PATCH", f"/rest/v1/dares?id=eq.{d1['id']}", B, {"status": "survived"}, extra={"Prefer": "return=representation"})
    chk("target cannot PATCH the dare", s >= 400, (s, msg(d)))
    s, d = req("PATCH", f"/rest/v1/profiles?id=eq.{Bid}", B, {"dares_survived": 99, "kia": 0}, extra={"Prefer": "return=representation"})
    chk("player cannot PATCH own counters", s >= 400, (s, msg(d)))
    for fn, body in [("submit_dare_proof_internal", {"p_user": Bid, "p_dare": d1["id"], "p_path": path}),
                     ("set_dare_ai", {"p_dare": d1["id"], "p_verdict": "pass", "p_reason": "x"}),
                     ("dare_sweep", {}), ("_dare_survive", {"p_dare": d1["id"], "p_by": "approved"}),
                     ("_dare_kia", {"p_dare": d1["id"], "p_by": "rejected"})]:
        s, d = req("POST", f"/rest/v1/rpc/{fn}", C, body)
        chk(f"client cannot call internal {fn}", s >= 400, (s, msg(d)))
    s, d = req("POST", "/rest/v1/rpc/review_dare", B, {"p_dare": d1["id"], "p_approve": True})
    chk("target cannot approve own proof (REST)", s >= 400, msg(d))
    s, d = req("POST", "/rest/v1/rpc/review_dare", A, {"p_dare": d1["id"], "p_approve": False, "p_reason": ""})
    chk("REST: reject without a reason blocked", s >= 400 and "needs a reason" in str(d), msg(d))
    # leave d1 in review and age it, for the cron auto-approve check
    s, d2 = req("POST", "/rest/v1/rpc/send_dare", A, {"p_target": Cid, "p_task": "Cron expire test", "p_deadline": iso(3600), "p_stake": 7, "p_target_stake": 5})
    s, d3 = req("POST", "/rest/v1/rpc/send_dare", A, {"p_target": Bid, "p_task": "Cron no-proof test", "p_deadline": iso(3600), "p_stake": 6, "p_target_stake": 8})
    req("POST", "/rest/v1/rpc/respond_dare", B, {"p_dare": d3["id"], "p_accept": True})
    sql(f"""update public.dares set submitted_at = now() - interval '24 hours 1 minute' where id = '{d1['id']}';
            update public.dares set deadline = now() - interval '5 seconds' where id in ('{d2['id']}', '{d3['id']}');""")
    s, lb = req("POST", "/rest/v1/rpc/get_leaderboard", C, {})
    chk("leaderboard readable by any signed-in player", s == 200 and {Aid, Bid, Cid} <= {r["id"] for r in lb}, len(lb) if isinstance(lb, list) else lb)
    s, lb = req("POST", "/rest/v1/rpc/get_leaderboard", None, {})
    chk("leaderboard not readable signed-out", s >= 400 or lb == [], (s, str(lb)[:80]))
    json.dump({"d1": d1["id"], "d2": d2["id"], "d3": d3["id"], "ai": ai, "res": res}, open(STATE, "w"))
    print(sum(r["ok"] for r in res), "/", len(res), "(setup) - now wait ~70 s for pg_cron, then run: check")
    sys.exit()
if mode == "check":
    st = json.load(open(STATE)); res.extend(st["res"])
    s, r1 = req("GET", f"/rest/v1/dares?id=eq.{st['d1']}&select=status,resolved_by,payout", B)
    chk("pg_cron: 24 h unreviewed proof auto-approved", r1 and r1[0]["status"] == "survived" and r1[0]["resolved_by"] == "auto_approved", r1)
    s, r2 = req("GET", f"/rest/v1/dares?id=eq.{st['d2']}&select=status,resolved_by", A)
    chk("pg_cron: unanswered dare expired", r2 and r2[0]["status"] == "expired", r2)
    s, r3 = req("GET", f"/rest/v1/dares?id=eq.{st['d3']}&select=status,resolved_by", A)
    chk("pg_cron: accepted dare with no proof -> KIA", r3 and r3[0]["status"] == "kia" and r3[0]["resolved_by"] == "no_proof", r3)
    s, pa = req("GET", f"/rest/v1/profiles?id=eq.{Aid}&select=nerve", A); s, pb = req("GET", f"/rest/v1/profiles?id=eq.{Bid}&select=nerve,streak,dares_survived,kia", A)
    # A: 100 -10 -7 -6 +7 (refund) +14 (KIA pot) = 98 ; B: 100 -10 -8 +20 (auto-approve pot) = 102
    chk("Nerve after cron outcomes (A 98, B 102, survived 1, KIA 1)", pa[0]["nerve"] == 98 and pb[0] == {"nerve": 102, "streak": 1, "dares_survived": 1, "kia": 1}, (pa, pb))
    s, p = req("POST", "/rest/v1/rpc/get_public_profile", C, {"p_user": Bid})
    chk("Wall of KIA visible to a third party, task + challenger only", p["kia_wall"] and p["kia_wall"][0]["task"] == "Cron no-proof test" and set(p["kia_wall"][0]) == {"task", "challenger", "at"}, p["kia_wall"])
    json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "ai_advisory": st["ai"], "results": res}, open(OUT, "w"), indent=2)
    print(sum(r["ok"] for r in res), "/", len(res))
