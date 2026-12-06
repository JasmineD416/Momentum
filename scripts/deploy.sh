#!/usr/bin/env bash
# Deploy the committed code (HEAD) to the Akamai server: copy it over, build the image there, then switch over.
#   bash scripts/deploy.sh            (uses ~/.ssh/momentum-deploy and the server below)
# Phones: the switch waits (up to PHONE_DEPLOY_WAIT seconds, default 300) until no call is ringing or leaving a
# voicemail. Answered calls stay connected through a deploy, and Caddy holds Telnyx's requests while the new version
# starts (a few seconds), so callers aren't dropped.
set -euo pipefail

HOST="${MOMENTUM_HOST:-172.105.0.58}"
KEY="${MOMENTUM_KEY:-$HOME/.ssh/momentum-deploy}"
SSH="ssh -i $KEY -o BatchMode=yes deploy@$HOST"

cd "$(git rev-parse --show-toplevel)"
if [ -n "$(git status --porcelain -- src migrations public index.html package.json package-lock.json Dockerfile deploy)" ]; then
  echo "Commit your changes first: only committed code is deployed." >&2
  exit 1
fi

echo "Deploying $(git rev-parse --short HEAD) to $HOST"
$SSH "rm -rf /opt/momentum/src.new && mkdir -p /opt/momentum/src.new"
git archive --format=tar HEAD | $SSH "tar -x -C /opt/momentum/src.new"
$SSH "cd /opt/momentum && rm -rf src && mv src.new src && cp src/deploy/compose.yml src/deploy/Caddyfile src/deploy/litestream.yml . && docker compose build app"

WAIT="${PHONE_DEPLOY_WAIT:-300}"
for ((i = 0; ; i += 5)); do
  n=$($SSH "cd /opt/momentum && docker compose exec -T app node --no-warnings --input-type=module - < src/deploy/phone-quiet.mjs" 2>/dev/null || echo 0)
  n=$(echo "$n" | tr -dc '0-9'); n=${n:-0}
  [ "$n" = "0" ] && break
  if [ "$i" -ge "$WAIT" ]; then echo "Still $n call(s) ringing after ${WAIT}s; switching over anyway."; break; fi
  echo "Waiting for $n phone call(s) to finish ringing or leaving a voicemail..."
  sleep 5
done

$SSH "cd /opt/momentum && docker compose up -d --remove-orphans && docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile && docker image prune -f >/dev/null"
echo "Deployed. Checking health..."
$SSH "for i in \$(seq 1 30); do docker compose -f /opt/momentum/compose.yml exec -T app wget -qO- http://127.0.0.1:8787/healthz && exit 0; sleep 2; done; exit 1"
echo