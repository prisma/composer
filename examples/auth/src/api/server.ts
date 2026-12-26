// The api service's entrypoint (the build adapter's `entry`).
import { createApiApp } from './app.ts';
import service from './service.ts';

const { authProxy, verifier, session } = service.load();
const port = service.port();

process.on('uncaughtException', (err) => console.error('uncaughtException', err));
process.on('unhandledRejection', (err) => console.error('unhandledRejection', err));

Bun.serve({ port, hostname: '0.0.0.0', fetch: createApiApp({ authProxy, verifier, session }) });
