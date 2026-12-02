"""Stage 3 Team Tasks: REST / RLS / storage / edge-function / live pg_cron tests as real users with real JWTs.
usage: python3 tests/team_rest_test.py setup   ->  (wait ~70 s for pg_cron)  ->  python3 tests/dare_rest_test.py check
Direct REST calls bypass the sandbox proxy (no credential injection); SQL fixtures go through scripts/sql.sh."""
import json, sys, time, uuid, random, subprocess, urllib.request, urllib.error
from PIL import Image, ImageDraw, ImageFont, ImageFilter
URL = "https://usqytwityfysqaezpsok.supabase.co"; KEY = "sb_publishable_n7hwnHHg2NG7YWKcJpQ0ig_-Z40MGvj"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
STATE = "/tmp/kmz_team_rest_state.json"; OUT = "tests/last_team_rest_results.json"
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
    pd.text((60, 380), "KAMIKAZE task code", font=ImageFont.truetype(fb, 44), fill=(40, 40, 120))
    paper = paper.rotate(4, expand=True, fillcolor=(120, 82, 50)); img.paste(paper, (220, 130))
    img.filter(ImageFilter.GaussianBlur(1.2)).save(path, quality=85)
    return open(path, "rb").read()


mode = sys.argv[1]
A, Aid = login("a"); B, Bid = login("b"); C, Cid = login("c"); D, Did = login("d")
rpc = lambda tok, fn, body: req("POST", f"/rest/v1/rpc/{fn}", tok, body)
if mode == "setup":
    sql(open("tests/reset_test_users.sql").read())
    s, d = rpc(None, "create_team", {"p_name": "Anon team"})
    chk("REST: anon cannot create a team", s >= 400, (s, msg(d)))
    s, team = rpc(A, "create_team", {"p_name": "REST Crew"})
    chk("REST: A creates a team", s == 200 and len(team["invite_code"]) == 8, team.get("invite_code") if isinstance(team, dict) else team)
    T = team["id"]
    for tok in (B, C): rpc(tok, "join_team", {"p_code": team["invite_code"]})
    s, d = rpc(A, "set_member_role", {"p_team": T, "p_user": Bid, "p_role": "manager"})
    chk("REST: admin promotes B to task manager", s == 200 and d["role"] == "manager", msg(d))
    s, d = rpc(C, "set_member_role", {"p_team": T, "p_user": Cid, "p_role": "manager"})
    chk("REST: member cannot promote self", s >= 400, msg(d))
    s, rows = req("GET", f"/rest/v1/teams?id=eq.{T}&select=id,invite_code", D)
    chk("REST: non-member cannot read the team", s == 200 and rows == [], rows)
    s, rows = req("GET", f"/rest/v1/team_members?team_id=eq.{T}&select=user_id", D)
    chk("REST: non-member cannot read members", s == 200 and rows == [], rows)
    s, rows = req("GET", f"/rest/v1/team_members?team_id=eq.{T}&select=user_id,role", C)
    chk("REST: member reads the 3 members", s == 200 and len(rows) == 3, rows)
    s, rows = req("GET", "/rest/v1/teams?select=id", None)
    chk("REST: anon reads no teams", rows == [] or s in (401, 403), (s, rows))
    s, d = req("POST", "/rest/v1/team_members", D, {"team_id": T, "user_id": Did, "role": "admin"})
    chk("REST: non-member cannot insert themselves as admin", s >= 400, (s, msg(d)))
    # main task: B assigns C, stake 10
    s, t1 = rpc(B, "create_team_task", {"p_team": T, "p_title": "Write the task code on a sheet of paper", "p_details": "Hold it up to the camera",
                                       "p_deadline": iso(3600), "p_stake": 10, "p_assignees": [Cid]})
    chk("REST: task manager assigns a staked task", s == 200 and t1["stake"] == 10, msg(t1) if s != 200 else t1["id"])
    s, rows = req("GET", f"/rest/v1/task_assignments?task_id=eq.{t1['id']}&select=id,code,status", C)
    a1 = rows[0]
    s, d = rpc(D, "respond_team_task", {"p_assignment": a1["id"], "p_accept": True})
    chk("REST: non-member cannot accept the task", s >= 400, msg(d))
    s, d = rpc(C, "respond_team_task", {"p_assignment": a1["id"], "p_accept": True})
    chk("REST: C accepts, stake held", s == 200 and d["status"] == "active" and d["stake_held"] == 10, msg(d))
    photo = paper_photo(a1["code"], "/tmp/kmz_team_proof.jpg")
    s, d = req("POST", f"/storage/v1/object/team-proofs/{Did}/{a1['id']}/{uuid.uuid4()}.jpg", D, raw=photo, ctype="image/jpeg")
    chk("storage: non-member cannot upload a proof for the task", s >= 400, (s, d))
    s, d = req("POST", f"/storage/v1/object/team-proofs/{Cid}/{a1['id']}/{uuid.uuid4()}.jpg", B, raw=photo, ctype="image/jpeg")
    chk("storage: reviewer cannot upload into the member's folder", s >= 400, (s, d))
    path = f"{Cid}/{a1['id']}/{uuid.uuid4()}.jpg"
    s, d = req("POST", f"/storage/v1/object/team-proofs/{path}", C, raw=photo, ctype="image/jpeg")
    chk("storage: C uploads the proof photo", s == 200, (s, d))
    s, d = req("POST", f"/storage/v1/object/team-proofs/{Cid}/{a1['id']}/{uuid.uuid4()}.jpg", C, raw=photo, ctype="image/jpeg")
    chk("storage: second upload refused (max 1 attempt = 1 object)", s >= 400, (s, d))
    s, d = req("POST", "/functions/v1/team-proof", None, {"assignment_id": a1["id"], "path": path})
    chk("team-proof refuses unauthenticated calls", s == 401, (s, d))
    s, d = req("POST", "/functions/v1/team-proof", D, {"assignment_id": a1["id"], "path": path})
    chk("team-proof refuses a non-assignee", s == 400 and "not found" in str(d).lower(), (s, d))
    t0 = time.time(); s, d = req("POST", "/functions/v1/team-proof", C, {"assignment_id": a1["id"], "path": path, "note": "Paper with the code"})
    secs = round(time.time() - t0, 1)
    chk("team-proof records the proof -> review", s == 200 and d.get("status") == "review" and d.get("proof_id"), (s, d))
    chk("team-proof response to the member carries no AI verdict", "ai_verdict" not in d and "ai_reason" not in d, list(d))
    proof_id = d.get("proof_id")
    s, q = rpc(B, "team_review_queue", {"p_team": T})
    item = (q or [{}])[0] if isinstance(q, list) else {}
    ai = {"verdict": item.get("ai_verdict"), "reason": item.get("ai_reason"), "secs": secs}
    chk("reviewer queue has the proof with note, age and the AI advisory", s == 200 and len(q) == 1 and item["note"] == "Paper with the code"
        and item["ai_verdict"] in ("pass", "fail", "unavailable") and item["age_seconds"] >= 0, ai)
    chk("real AI advisory on a paper photo with the code = pass", ai["verdict"] == "pass", ai)
    s, d = rpc(C, "team_review_queue", {"p_team": T})
    chk("member cannot open the reviewer queue", s >= 400, msg(d))
    s, d = req("GET", f"/rest/v1/task_proofs?id=eq.{proof_id}&select=id,ai_verdict,ai_reason", C)
    chk("member cannot read the AI columns of their own proof", s >= 400, (s, msg(d)))
    s, d = req("POST", "/functions/v1/team-proof", C, {"assignment_id": a1["id"], "path": path})
    chk("same photo cannot be submitted twice", s == 400 and "already" in str(d), (s, d))
    s, rows = req("GET", f"/rest/v1/task_assignments?id=eq.{a1['id']}&select=status,attempts", C)
    chk("assignment in review after 1 attempt", rows and rows[0] == {"status": "review", "attempts": 1}, rows)
    s, d = req("POST", f"/storage/v1/object/sign/team-proofs/{path}", B, {"expiresIn": 60})
    chk("storage: task manager can open the proof photo", s == 200 and "signedURL" in d, s)
    s, d = req("POST", f"/storage/v1/object/sign/team-proofs/{path}", C, {"expiresIn": 60})
    chk("storage: the member can open their own photo", s == 200 and "signedURL" in d, s)
    s, d = req("POST", f"/storage/v1/object/sign/team-proofs/{path}", D, {"expiresIn": 60})
    chk("storage: non-member cannot open the photo", s >= 400, (s, d))
    s, d = req("GET", f"/storage/v1/object/team-proofs/{path}", None)
    chk("storage: anon cannot open the photo", s >= 400, s)
    s, rows = req("GET", f"/rest/v1/task_proofs?id=eq.{proof_id}&select=id,note", D)
    chk("REST: non-member cannot read the proof row", s == 200 and rows == [], rows)
    s, rows = req("GET", f"/rest/v1/task_proofs?id=eq.{proof_id}&select=id,note,review_status", C)
    chk("REST: member reads own proof row (note, status)", s == 200 and rows and rows[0]["note"] == "Paper with the code", rows)
    s, d = rpc(C, "review_team_proof", {"p_proof": proof_id, "p_approve": True})
    chk("REST: member cannot approve", s >= 400 and "Only the admin or a task manager" in str(d), msg(d))
    s, d = req("PATCH", f"/rest/v1/task_assignments?id=eq.{a1['id']}", C, {"status": "approved"}, extra={"Prefer": "return=representation"})
    chk("REST: member cannot PATCH the assignment", s >= 400 or d == [], (s, msg(d)))
    s, d = req("PATCH", f"/rest/v1/team_members?team_id=eq.{T}&user_id=eq.{Cid}", C, {"score": 50}, extra={"Prefer": "return=representation"})
    chk("REST: member cannot PATCH their score", s >= 400 or d == [], (s, msg(d)))
    for fn, body in [("submit_team_proof_internal", {"p_user": Cid, "p_assignment": a1["id"], "p_path": path, "p_note": None}),
                     ("set_team_proof_ai", {"p_proof": proof_id, "p_verdict": "pass", "p_reason": "x"}), ("team_sweep", {}),
                     ("_ta_approve", {"p_assignment": a1["id"], "p_proof": proof_id, "p_by": Cid, "p_note": None})]:
        s, d = rpc(C, fn, body)
        chk(f"client cannot call internal {fn}", s >= 400, (s, msg(d)))
    s, d = rpc(B, "review_team_proof", {"p_proof": proof_id, "p_approve": True, "p_reason": "Clear"})
    chk("REST: task manager approves", s == 200 and d["status"] == "approved" and d["payout"] == 12, msg(d))
    s, p = req("GET", f"/rest/v1/profiles?id=eq.{Cid}&select=nerve", C)
    chk("C Nerve 102 after approve (90 + 12)", p[0]["nerve"] == 102, p)
    s, rows = rpc(B, "team_export_rows", {"p_team": T})
    chk("REST: reviewer export has the 1 row, approved", s == 200 and len(rows) == 1 and rows[0]["status"] == "approved" and rows[0]["member"] == "Tester c", rows)
    s, d = rpc(C, "team_export_rows", {"p_team": T})
    chk("REST: member cannot export", s >= 400, msg(d))
    # live pg_cron: missed deadline, unanswered offer, and a pending proof that must NOT auto-approve
    s, t2 = rpc(B, "create_team_task", {"p_team": T, "p_title": "Cron missed", "p_details": None, "p_deadline": iso(3600), "p_stake": 6, "p_assignees": [Cid]})
    s, t3 = rpc(B, "create_team_task", {"p_team": T, "p_title": "Cron unanswered", "p_details": None, "p_deadline": iso(3600), "p_stake": 5, "p_assignees": [Cid]})
    s, t4 = rpc(B, "create_team_task", {"p_team": T, "p_title": "Cron pending review", "p_details": None, "p_deadline": iso(3600), "p_stake": 0, "p_assignees": [Cid]})
    a2 = req("GET", f"/rest/v1/task_assignments?task_id=eq.{t2['id']}&select=id", C)[1][0]["id"]
    a3 = req("GET", f"/rest/v1/task_assignments?task_id=eq.{t3['id']}&select=id", C)[1][0]["id"]
    a4 = req("GET", f"/rest/v1/task_assignments?task_id=eq.{t4['id']}&select=id,code", C)[1][0]
    rpc(C, "respond_team_task", {"p_assignment": a2, "p_accept": True})   # C 102 -> 96
    p4 = f"{Cid}/{a4['id']}/{uuid.uuid4()}.jpg"
    req("POST", f"/storage/v1/object/team-proofs/{p4}", C, raw=paper_photo(a4["code"], "/tmp/kmz_team_p4.jpg"), ctype="image/jpeg")
    s, d = req("POST", "/functions/v1/team-proof", C, {"assignment_id": a4["id"], "path": p4})
    chk("pending-review task recorded", s == 200 and d.get("status") == "review", (s, d.get("error")))
    sql(f"""update public.team_tasks set deadline = now() - interval '5 seconds' where id in ('{t2['id']}', '{t3['id']}', '{t4['id']}');
            update public.task_proofs set submitted_at = now() - interval '2 days' where assignment_id = '{a4['id']}';""")
    json.dump({"T": T, "a2": a2, "a3": a3, "a4": a4["id"], "ai": ai, "res": res}, open(STATE, "w"))
    print(sum(r["ok"] for r in res), "/", len(res), "(setup) - now wait ~70 s for pg_cron, then run: check")
    sys.exit()
if mode == "check":
    st = json.load(open(STATE)); res.extend(st["res"])
    get = lambda a: req("GET", f"/rest/v1/task_assignments?id=eq.{a}&select=status,resolved_by,stake_held,payout", C)[1][0]
    r2, r3, r4 = get(st["a2"]), get(st["a3"]), get(st["a4"])
    chk("pg_cron: accepted task past the deadline with no proof -> failed (missed)", r2["status"] == "failed" and r2["resolved_by"] == "missed", r2)
    chk("pg_cron: unanswered staked task -> failed (not_accepted), nothing held", r3["status"] == "failed" and r3["resolved_by"] == "not_accepted" and r3["stake_held"] == 0, r3)
    chk("pg_cron: 2-day-old pending proof is NOT auto-approved (still review)", r4["status"] == "review", r4)
    s, p = req("GET", f"/rest/v1/profiles?id=eq.{Cid}&select=nerve", C)
    chk("C Nerve 96 after cron (102 - 6 stake lost; unanswered took nothing)", p[0]["nerve"] == 96, p)
    s, stats = rpc(A, "team_member_stats", {"p_team": st["T"]})
    c = [x for x in stats if x["user_id"] == Cid][0]
    chk("dashboard: C 1 completed / 2 failed / 1 pending, score 1", (c["completed"], c["failed"], c["pending"], c["score"]) == (1, 2, 1, 1), c)
    s, q = req("GET", f"/rest/v1/task_proofs?team_id=eq.{st['T']}&review_status=eq.pending&select=id,submitted_at", B)
    chk("reviewer queue lists the waiting proof", s == 200 and len(q) == 1, q)
    json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "ai_advisory": st["ai"], "results": res}, open(OUT, "w"), indent=2)
    print(sum(r["ok"] for r in res), "/", len(res))
