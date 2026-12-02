#!/bin/bash
# Deploy the check-proof edge function through the Management API (no Docker / CLI needed).
# usage: SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh
REF=${SUPABASE_REF:-usqytwityfysqaezpsok}
cd "$(dirname "$0")/../supabase/functions/check-proof"
curl -s -X POST "https://api.supabase.com/v1/projects/$REF/functions/deploy?slug=check-proof" \
  ${SUPABASE_ACCESS_TOKEN:+-H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"} \
  -F 'metadata={"entrypoint_path":"index.ts","name":"check-proof","verify_jwt":false};type=application/json' \
  -F "file=@index.ts;filename=index.ts"
echo
