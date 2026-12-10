import { createServer } from 'node:http';

createServer(async (_request, response) => {
  const apiUrl = process.env['API_URL'];
  response.setHeader('content-type', 'application/json');
  let api: unknown;
  if (apiUrl !== undefined) {
    try {
      api = await (await fetch(apiUrl)).json();
    } catch (error) {
      response.statusCode = 502;
      response.end(
        JSON.stringify({ service: 'web', error: `API_URL did not answer: ${String(error)}` }),
      );
      return;
    }
  }
  response.end(
    JSON.stringify({
      service: 'web',
      urls: { API_URL: apiUrl, WEB_URL: process.env['WEB_URL'] },
      api,
    }),
  );
}).listen(Number(process.env['PORT'] ?? 3000));
