Bun.serve({
  port: Number(process.env['PORT'] ?? 3000),
  fetch: async () => {
    const apiUrl = process.env['API_URL'];
    const api = apiUrl === undefined ? undefined : await (await fetch(apiUrl)).json();
    return Response.json({
      service: 'web',
      urls: { API_URL: apiUrl, WEB_URL: process.env['WEB_URL'] },
      api,
    });
  },
});
