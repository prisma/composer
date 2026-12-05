/** The api's release command: creates the table the api writes to. Safe to run on every deploy. */
import pg from 'pg';

const client = new pg.Client({ connectionString: process.env['DATABASE_URL'] });
await client.connect();
await client.query(
  'CREATE TABLE IF NOT EXISTS visits (id serial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())',
);
await client.end();
console.log('release: the visits table exists');
