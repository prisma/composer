import { createServer } from 'node:http';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import pg from 'pg';

const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
const endpoint = process.env['UPLOADS_ENDPOINT'];
const s3 = new S3Client({
  ...(endpoint !== undefined ? { endpoint } : {}),
  region: 'auto',
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env['UPLOADS_ACCESS_KEY_ID'] ?? '',
    secretAccessKey: process.env['UPLOADS_SECRET_ACCESS_KEY'] ?? '',
  },
});
const bucket = process.env['UPLOADS_BUCKET'];

/** Writes a row through DATABASE_URL, to the table the migration created, and an object through the UPLOADS_ variables, and reads both back. */
async function roundTrip(): Promise<{ readonly visits: number; readonly object: string }> {
  await pool.query('INSERT INTO visits (id) VALUES (gen_random_uuid()::text)');
  const { rows } = await pool.query<{ count: string }>('SELECT count(*) FROM visits');
  await s3.send(new PutObjectCommand({ Bucket: bucket, Key: 'hello.txt', Body: 'hello' }));
  const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: 'hello.txt' }));
  return {
    visits: Number(rows[0]?.count ?? 0),
    object: (await object.Body?.transformToString()) ?? '',
  };
}

createServer((_request, response) => {
  response.setHeader('content-type', 'application/json');
  roundTrip().then(
    (data) =>
      response.end(
        JSON.stringify({
          service: 'api',
          urls: { API_URL: process.env['API_URL'], WEB_URL: process.env['WEB_URL'] },
          greeting: process.env['GREETING'],
          data,
        }),
      ),
    (error: unknown) => {
      response.statusCode = 500;
      response.end(JSON.stringify({ service: 'api', error: String(error) }));
    },
  );
}).listen(Number(process.env['PORT'] ?? 3000));
