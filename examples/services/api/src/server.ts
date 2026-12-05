Bun.serve({
  port: Number(process.env['PORT'] ?? 3000),
  fetch: () =>
    Response.json({
      service: 'api',
      urls: { API_URL: process.env['API_URL'], WEB_URL: process.env['WEB_URL'] },
    }),
});
