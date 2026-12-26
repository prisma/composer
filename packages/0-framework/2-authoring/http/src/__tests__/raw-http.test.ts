import { describe, expect, test } from 'bun:test';
import { type AddressInfo, createServer } from 'node:net';
import { isNode, Load, module, string } from '@internal/core';
import { rawHttp, rawHttpContract } from '../raw-http.ts';
import { consumer, otherContract, provider } from './fixtures.ts';

const BODY = 'the-whole-body';

/** Answers the first request on each connection, and drops the connection when a second one arrives on it. */
async function serverThatDropsReusedConnections() {
  let connections = 0;
  const connectionOfEachRequest: number[] = [];
  const server = createServer((socket) => {
    const connection = ++connections;
    let received = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      received += chunk.toString();
      if (!received.includes(BODY)) return;
      received = '';
      const reused = connectionOfEachRequest.includes(connection);
      connectionOfEachRequest.push(connection);
      if (reused) socket.destroy();
      else socket.write('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connectionOfEachRequest,
    [Symbol.dispose]: () => void server.close(),
  };
}

describe('rawHttpContract', () => {
  test('has kind http and declares no style', () => {
    expect(rawHttpContract.kind).toBe('http');
    expect(rawHttpContract.style).toBeUndefined();
    expect(Object.isFrozen(rawHttpContract)).toBe(true);
  });

  test('compares by kind, so an independent copy satisfies it and another kind does not', () => {
    expect(rawHttpContract.satisfies({ ...rawHttpContract })).toBe(true);
    expect(rawHttpContract.satisfies(otherContract as never)).toBe(false);
  });
});

describe('rawHttp()', () => {
  test('is an http dependency requiring rawHttpContract with a url param', () => {
    const end = rawHttp();

    expect(isNode(end)).toBe(true);
    expect(end.type).toBe('http');
    expect(end.required).toBe(rawHttpContract);
    expect(end.connection.params).toEqual({ url: string() });
  });

  test('hydrates a client whose fetch resolves the path against the url', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (request) => new Response(new URL(request.url).pathname + new URL(request.url).search),
    });
    try {
      const client = await rawHttp().connection.hydrate({ url: `${server.url.origin}/base/` });

      expect(client.url).toBe(`${server.url.origin}/base/`);
      expect(await (await client.fetch('items?a=1')).text()).toBe('/base/items?a=1');
      expect(await (await client.fetch('/root')).text()).toBe('/root');
    } finally {
      server.stop(true);
    }
  });

  test('returns a redirect to another host instead of following it, unless the caller opts in', async () => {
    const other = Bun.serve({ port: 0, fetch: () => new Response('other host') });
    const provider = Bun.serve({
      port: 0,
      fetch: () => Response.redirect(`${other.url.origin}/landing`, 302),
    });
    try {
      const client = await rawHttp().connection.hydrate({ url: provider.url.origin });

      const returned = await client.fetch('/login');
      expect(returned.status).toBe(302);
      expect(returned.headers.get('location')).toBe(`${other.url.origin}/landing`);

      const followed = await client.fetch('/login', { redirect: 'follow' });
      expect(followed.status).toBe(200);
      expect(await followed.text()).toBe('other host');
    } finally {
      provider.stop(true);
      other.stop(true);
    }
  });

  test('a POST arrives once, on a connection of its own, so a dead one cannot fail or repeat it', async () => {
    using server = await serverThatDropsReusedConnections();
    const client = await rawHttp().connection.hydrate({ url: server.url });
    const post = async () => (await client.fetch('/orders', { method: 'POST', body: BODY })).text();

    expect(await post()).toBe('ok');
    expect(await post()).toBe('ok');
    expect(server.connectionOfEachRequest).toEqual([1, 2]);
  });

  test('a caller can still ask to reuse the connection', async () => {
    using server = await serverThatDropsReusedConnections();
    const client = await rawHttp().connection.hydrate({ url: server.url });
    const post = async () =>
      (await client.fetch('/orders', { method: 'POST', body: BODY, keepalive: true })).text();

    expect(await post()).toBe('ok');
    await post().catch(() => {});
    expect(server.connectionOfEachRequest.slice(0, 2)).toEqual([1, 1]);
  });

  test("refuses a protocol-relative path or an absolute URL that leaves the provider's origin", async () => {
    const client = await rawHttp().connection.hydrate({ url: 'https://docs.internal' });

    await expect(client.fetch('//evil.example/x')).rejects.toThrow(
      'rawHttp(): path "//evil.example/x" resolves to https://evil.example, not the provider\'s origin https://docs.internal.',
    );
    await expect(client.fetch('https://other.example/x')).rejects.toThrow(
      "not the provider's origin https://docs.internal",
    );
  });
});

describe('Load', () => {
  test('wires an http port into a rawHttp() slot as a dependency edge', () => {
    const graph = Load(
      module('web', ({ provision }) => {
        const docs = provision(provider('docs', { http: rawHttpContract }));
        provision(consumer('gateway', { docs: rawHttp() }), { deps: { docs: docs.http } });
      }),
    );

    expect(graph.edges).toContainEqual({
      from: 'web.docs',
      to: 'web.gateway',
      input: 'docs',
      kind: 'dependency',
    });
  });

  test('rejects a bare service ref', () => {
    expect(() =>
      Load(
        module('bad', ({ provision }) => {
          const backend = provision(provider('backend'));
          provision(consumer('gateway', { backend: rawHttp() }), {
            deps: { backend: backend as never },
          });
        }),
      ),
    ).toThrow('do not satisfy');
  });

  test('rejects a port of another kind', () => {
    expect(() =>
      Load(
        module('bad', ({ provision }) => {
          const backend = provision(provider('backend', { db: otherContract }));
          provision(consumer('gateway', { backend: rawHttp() }), {
            deps: { backend: backend.db as never },
          });
        }),
      ),
    ).toThrow('do not satisfy');
  });

  test('keeps the edge when a module forwards an http port', () => {
    const website = module('website', { expose: { http: rawHttpContract } }, ({ provision }) => ({
      http: provision(provider('server', { http: rawHttpContract })).http,
    }));
    const graph = Load(
      module('web', ({ provision }) => {
        const docs = provision(website, { id: 'docs' });
        provision(consumer('gateway', { docs: rawHttp() }), { deps: { docs: docs.http } });
      }),
    );

    expect(graph.edges).toContainEqual({
      from: 'web.docs.server',
      to: 'web.gateway',
      input: 'docs',
      kind: 'dependency',
    });
    expect(graph.authoredEdges).toEqual([
      {
        from: { node: 'web.docs.server', direction: 'out', name: 'http' },
        to: { node: 'web.docs', direction: 'out', name: 'http' },
      },
      {
        from: { node: 'web.docs', direction: 'out', name: 'http' },
        to: { node: 'web.gateway', direction: 'in', name: 'docs' },
      },
    ]);
  });
});
