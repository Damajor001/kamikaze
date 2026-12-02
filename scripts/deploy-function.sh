#!/bin/bash
# Deploy an edge function through the Management API (no Docker / CLI needed).
# usage: SUPABASE_ACCESS_TOKEN=sbp_... scripts/deploy-function.sh [check-proof|dare-proof]
REF=${SUPABASE_REF:-usqytwityfysqaezpsok}
SLUG=${1:-check-proof}
cd "$(dirname "$0")/../supabase/functions/$SLUG" || exit 1
curl -s -X POST "https://api.supabase.com/v1/projects/$REF/functions/deploy?slug=$SLUG" \
  ${SUPABASE_ACCESS_TOKEN:+-H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"} \
  -F "metadata={\"entrypoint_path\":\"index.ts\",\"name\":\"$SLUG\",\"verify_jwt\":false};type=application/json" \
  -F "file=@index.ts;filename=index.ts"
echo
