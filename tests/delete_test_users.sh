#!/bin/bash
# Remove every kmz-test-* user and all their data (storage objects first, then auth users; rows cascade).
cd "$(dirname "$0")/.."
URL=https://usqytwityfysqaezpsok.supabase.co
SUPABASE_SECRET_KEY=${SUPABASE_SECRET_KEY:-$(curl -s "https://api.supabase.com/v1/projects/usqytwityfysqaezpsok/api-keys?reveal=true" \
  ${SUPABASE_ACCESS_TOKEN:+-H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"} |
  python3 -c "import json,sys; print([k['api_key'] for k in json.load(sys.stdin) if k.get('type')=='secret'][0])")}
scripts/sql.sh tests/reset_test_users.sql >/dev/null
IDS=$(echo "select coalesce(string_agg(id::text, ' '), '') as ids from auth.users where email like 'kmz-test-%@example.com';" | scripts/sql.sh - |
  python3 -c "import json,sys; print(json.load(sys.stdin)[0]['ids'])")
for id in $IDS; do
  curl -s -o /dev/null -w "delete $id %{http_code}\n" -X DELETE "$URL/auth/v1/admin/users/$id" \
    -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY"
done
echo "select (select count(*) from auth.users where email like 'kmz-test-%') users, (select count(*) from public.profiles) profiles,
 (select count(*) from public.fuses) fuses, (select count(*) from public.proofs) proofs, (select count(*) from public.dares) dares,
 (select count(*) from public.teams t join auth.users u on u.id = t.owner_id where u.email like 'kmz-test-%') test_teams,
 (select count(*) from public.task_assignments a join auth.users u on u.id = a.user_id where u.email like 'kmz-test-%') test_assignments,
 (select count(*) from storage.objects where bucket_id in ('proofs','dare-proofs','team-proofs')) objects;" | scripts/sql.sh -
