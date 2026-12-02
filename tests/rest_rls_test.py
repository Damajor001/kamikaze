"""REST/RLS + live pg_cron test against the live project, as real users with real JWTs.
Run with no proxy (env -u HTTPS_PROXY ...) so no sandbox credential is injected.
Needs test users A/B and the e2e run (for existing proofs). SQL steps go through the
Management API via scripts/sql.sh (separate step, see run in BUILD.md)."""
import json, sys, time, urllib.request, urllib.error
URL = "https://usqytwityfysqaezpsok.supabase.co"
KEY = "sb_publishable_n7hwnHHg2NG7YWKcJpQ0ig_-Z40MGvj"
res = []
def chk(n, ok, d=""):
    res.append({"name": n, "ok": bool(ok), "detail": str(d)[:200]}); print("PASS" if ok else "FAIL", n, "::", str(d)[:160])
def req(method, path, tok=None, body=None, raw=None, ctype="application/json", extra=None):
    h = {"apikey": KEY, "Content-Type": ctype}
    if tok: h["Authorization"] = "Bearer " + tok
    if extra: h.update(extra)
    data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
    r = urllib.request.Request(URL + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=40) as resp: t = resp.read().decode(); return resp.status, (json.loads(t) if t and t[0] in "[{" else t)
    except urllib.error.HTTPError as e:
        t = e.read().decode(); 
        try: return e.code, json.loads(t)
        except Exception: return e.code, t
def login(email, pw):
    s, d = req("POST", "/auth/v1/token?grant_type=password", body={"email": email, "password": pw}); return d["access_token"], d["user"]["id"]
mode = sys.argv[1]
A, Aid = login("kmz-test-a@example.com", "TestPass-a-9182")
B, Bid = login("kmz-test-b@example.com", "TestPass-b-9182")
if mode == "light":
    s, f = req("POST", "/rest/v1/rpc/light_fuse", A, {"p_title": "Cron burn test", "p_deadline": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3600)), "p_stake": 10, "p_forfeit": "cron forfeit"})
    print(json.dumps({"fuse": f["id"]})); sys.exit()
if mode == "check":
    fid = sys.argv[2]
    s, rows = req("GET", f"/rest/v1/fuses?id=eq.{fid}&select=status,resolved_by", A)
    chk("pg_cron burned the expired fuse (no client call)", rows and rows[0]["status"] == "burned" and rows[0]["resolved_by"] == "burn", rows)
    s, p = req("POST", "/rest/v1/rpc/get_public_profile", B, {"p_user": Aid})
    chk("burned forfeit visible on A's public profile (to B)", any(x["forfeit_note"] == "cron forfeit" for x in p["forfeits"]), p.get("forfeits"))
    s, rows = req("GET", f"/rest/v1/fuses?user_id=eq.{Aid}&witness_id=is.null&select=id", B)
    chk("B cannot read A's fuses", s == 200 and rows == [], (s, rows))
    s, rows = req("GET", f"/rest/v1/fuses?user_id=eq.{Aid}&select=id", None)
    chk("anon cannot read fuses", rows == [] or s in (401, 403), (s, rows))
    s, rows = req("GET", f"/rest/v1/proofs?user_id=eq.{Aid}&witness_status=eq.none&select=id,storage_path", B)
    chk("B cannot read A's non-witness proofs", rows == [], (s, rows))
    s, rows = req("GET", f"/rest/v1/proofs?witness_status=eq.none&select=storage_path", A)
    path = rows[0]["storage_path"] if rows else None
    s, d = req("POST", f"/storage/v1/object/sign/proofs/{path}", A, {"expiresIn": 60})
    chk("owner can sign/read own proof photo", s == 200 and "signedURL" in d, s)
    s, d = req("POST", f"/storage/v1/object/sign/proofs/{path}", B, {"expiresIn": 60})
    chk("B cannot read A's private proof photo", s >= 400, (s, d))
    s, d = req("GET", f"/storage/v1/object/proofs/{path}", None)
    chk("anon cannot read proof photo", s >= 400, s)
    s, d = req("POST", f"/storage/v1/object/proofs/{Aid}/{fid}/evil.jpg", B, raw=b"\xff\xd8\xff", ctype="image/jpeg")
    chk("B cannot upload into A's folder", s >= 400, (s, d))
    s, d = req("PATCH", f"/rest/v1/profiles?id=eq.{Bid}", B, {"nerve": 9999}, extra={"Prefer": "return=representation"})
    chk("B cannot update own Nerve directly", s >= 400, (s, d))
    s, d = req("PATCH", f"/rest/v1/fuses?id=eq.{fid}", A, {"status": "survived"}, extra={"Prefer": "return=representation"})
    chk("A cannot update fuse status directly", s >= 400, (s, d))
    s, d = req("POST", "/rest/v1/fuses", B, {"user_id": Bid, "title": "x", "deadline": "2030-01-01T00:00:00Z", "stake": 5, "code": "X-00"})
    chk("direct insert into fuses blocked", s >= 400, (s, d))
    for fn, body in [("apply_ai_verdict", {"p_proof": fid, "p_verdict": "pass", "p_reason": "x"}),
                     ("submit_proof_internal", {"p_user": Bid, "p_fuse": fid, "p_path": "x"}),
                     ("burn_expired", {}), ("_survive", {"p_fuse": fid, "p_by": "ai", "p_bonus": True})]:
        s, d = req("POST", f"/rest/v1/rpc/{fn}", B, body)
        chk(f"client cannot call internal {fn}", s >= 400, (s, d.get("message") if isinstance(d, dict) else d))
    s, d = req("POST", "/rest/v1/rpc/light_fuse", B, {"p_title": "too big", "p_deadline": "2026-12-03T12:00:00Z", "p_stake": 100000})
    chk("REST: stake above balance rejected", s >= 400 and "more than your Nerve" in str(d), d.get("message") if isinstance(d, dict) else d)
    s, d = req("POST", "/functions/v1/check-proof", None, {"fuse_id": fid, "path": "x"})
    chk("check-proof refuses unauthenticated calls", s == 401, (s, d))
    s, d = req("POST", "/functions/v1/check-proof", B, {"fuse_id": fid, "path": f"{Bid}/{fid}/x.jpg"})
    chk("check-proof refuses another user's fuse", s == 400 and "not found" in str(d).lower(), (s, d))
    s, d = req("POST", "/rest/v1/rpc/witness_review", B, {"p_proof": fid, "p_approve": True})
    chk("witness_review on non-proof refused", s >= 400, (s, d.get("message") if isinstance(d, dict) else d))
    json.dump(res, open("tests/last_rest_results.json", "w"), indent=2)
    print(sum(r["ok"] for r in res), "/", len(res))
