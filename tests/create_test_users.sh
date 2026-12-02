#!/bin/bash
# Create the test users (a, b, c) via the Auth admin API. Fetches the secret key from the Management API
# (needs SUPABASE_ACCESS_TOKEN) unless SUPABASE_SECRET_KEY is set. Delete afterwards: tests/delete_test_users.sh
URL=https://usqytwityfysqaezpsok.supabase.co
if [ -z "$SUPABASE_SECRET_KEY" ]; then
  SUPABASE_SECRET_KEY=$(curl -s "https://api.supabase.com/v1/projects/usqytwityfysqaezpsok/api-keys?reveal=true" \
    ${SUPABASE_ACCESS_TOKEN:+-H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"} |
    python3 -c "import json,sys; print([k['api_key'] for k in json.load(sys.stdin) if k.get('type')=='secret'][0])")
fi
for u in ${@:-a b c}; do
  curl -s -X POST $URL/auth/v1/admin/users -H 'content-type: application/json' \
    -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" \
    -d "{\"email\":\"kmz-test-$u@example.com\",\"password\":\"TestPass-$u-9182\",\"email_confirm\":true,\"user_metadata\":{\"display_name\":\"Tester $u\"}}" | head -c 120
  echo
done
