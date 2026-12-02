#!/bin/bash
# Set the Groq key as an edge-function secret. Free key: https://console.groq.com/keys
# Easiest: Supabase dashboard > Edge Functions > Secrets > add GROQ_API_KEY.
# CLI way: SUPABASE_ACCESS_TOKEN=sbp_... scripts/set-groq-key.sh   (prompts for the key, hidden)
REF=${SUPABASE_REF:-usqytwityfysqaezpsok}
read -r -s -p "Groq API key: " K; echo
printf '[{"name":"GROQ_API_KEY","value":"%s"}]' "$K" | curl -s -X POST "https://api.supabase.com/v1/projects/$REF/secrets" \
  -H 'content-type: application/json' ${SUPABASE_ACCESS_TOKEN:+-H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN"} --data-binary @-
echo
