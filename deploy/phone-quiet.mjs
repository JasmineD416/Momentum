// Used by scripts/deploy.sh, run inside the app container: prints how many phone calls are ringing or leaving a
// voicemail right now, so a deploy can wait for them. Answered calls aren't counted: Telnyx keeps them connected, and
// Momentum is only asked what to do next when they end. Prints 0 if the phone tables don't exist yet.
import { DatabaseSync } from 'node:sqlite';

let n = 0;
try {
  const db = new DatabaseSync(process.env.DATABASE_PATH || '/data/momentum.db', { readOnly: true });
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  n = Number(db.prepare("SELECT COUNT(*) AS n FROM calls WHERE ended_at IS NULL AND answered_at IS NULL AND (outcome IS NULL OR outcome = 'voicemail') AND started_at > ?").get(since).n);
  db.close();
} catch {
  n = 0;
}
console.log(n);
