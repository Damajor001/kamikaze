#!/bin/bash
# Run SQL on the live project through the Supabase Management API.
# usage: SUPABASE_ACCESS_TOKEN=sbp_... scripts/sql.sh file.sql    |   echo "select 1" | scripts/sql.sh -
REF=${SUPABASE_REF:-usqytwityfysqaezpsok}
if [ "$1" = "-" ]; then Q=$(cat); else Q=$(cat "$1"); fi
python3 -c 'import json,sys;print(json.dumps({"query":sys.stdin.read()}))' <<<"$Q" > /tmp/kmz_q.json
curl -s -X POST "https://api.supabase.com/v1/projects/$REF/database/query" -H 'content-type: application/json' \
  ${SUPABASE_ACCESS_TOKEN:+-H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"} --data-binary @/tmp/kmz_q.json
echo
