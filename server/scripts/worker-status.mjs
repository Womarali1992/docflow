import pg from 'pg';
import { databaseUrl } from './lib.mjs';

const client = new pg.Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 5000 });
await client.connect();
try {
  const { rows: [worker] } = await client.query(
    'SELECT host, version, started_at AS "startedAt" FROM worker_heartbeats ORDER BY last_seen_at DESC LIMIT 1'
  );
  console.log(JSON.stringify(worker ?? null));
} finally {
  await client.end();
}
