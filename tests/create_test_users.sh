#!/bin/bash
# Create the two e2e test users via the Auth admin API. Needs the secret/service-role key.
# usage: SUPABASE_SECRET_KEY=... tests/create_test_users.sh      (delete afterwards: see BUILD.md)
URL=https://usqytwityfysqaezpsok.supabase.co
for u in a b; do
  curl -s -X POST $URL/auth/v1/admin/users -H 'content-type: application/json' \
    ${SUPABASE_SECRET_KEY:+-H "apikey: $SUPABASE_SECRET_KEY"} \
    -d "{\"email\":\"kmz-test-$u@example.com\",\"password\":\"TestPass-$u-9182\",\"email_confirm\":true,\"user_metadata\":{\"display_name\":\"Tester $u\"}}"
  echo
done
