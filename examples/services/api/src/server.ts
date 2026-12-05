import { createServer } from 'node:http';

createServer((_request, response) => {
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      service: 'api',
      urls: { API_URL: process.env['API_URL'], WEB_URL: process.env['WEB_URL'] },
    }),
  );
}).listen(Number(process.env['PORT'] ?? 3000));
