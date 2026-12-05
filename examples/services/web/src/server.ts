import { createServer } from 'node:http';

createServer(async (_request, response) => {
  const apiUrl = process.env['API_URL'];
  const api = apiUrl === undefined ? undefined : await (await fetch(apiUrl)).json();
  response.setHeader('content-type', 'application/json');
  response.end(
    JSON.stringify({
      service: 'web',
      urls: { API_URL: apiUrl, WEB_URL: process.env['WEB_URL'] },
      api,
    }),
  );
}).listen(Number(process.env['PORT'] ?? 3000));
