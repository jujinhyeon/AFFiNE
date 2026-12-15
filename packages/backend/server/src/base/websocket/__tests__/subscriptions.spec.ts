import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import test from 'ava';
import { Server } from 'socket.io';
import { io } from 'socket.io-client';

import { limitSubscriptions } from '../subscriptions';

test('subscription work is bounded per socket and only pending identical checks share a reply', async t => {
  const http = createServer();
  const server = new Server(http);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.teardown(async () => {
    await server.close();
  });
  const pending: Array<(response: unknown) => void> = [];
  server.on('connection', socket => {
    limitSubscriptions(socket);
    socket.on('realtime:subscribe', (_input, reply) => pending.push(reply));
    socket.on('barrier', reply => reply());
  });
  const port = (http.address() as AddressInfo).port;
  const connect = () => {
    const socket = io('http://127.0.0.1:' + port, {
      forceNew: true,
      transports: ['websocket'],
      ackTimeout: 5000,
    });
    t.teardown(() => {
      socket.close();
    });
    return socket;
  };
  const a = connect(),
    b = connect();
  await Promise.all(
    [a, b].map(
      socket =>
        new Promise<void>((resolve, reject) => {
          socket.once('connect', resolve);
          socket.once('connect_error', reject);
        })
    )
  );
  const input = {
    topic: 'doc.grants.changed',
    input: { workspaceId: 'w', docId: 'd' },
    clientVersion: '0.27.4',
  };
  const first = a.emitWithAck('realtime:subscribe', input);
  const second = a.emitWithAck('realtime:subscribe', input);
  const other = a.emitWithAck('realtime:subscribe', {
    ...input,
    input: { ...input.input, docId: 'b' },
  });
  await a.emitWithAck('barrier');
  t.is(pending.length, 2);
  const separate = b.emitWithAck('realtime:subscribe', input);
  await b.emitWithAck('barrier');
  t.is(pending.length, 3);
  const denied = { error: { status: 403 } };
  const allowed = { data: { subscriptionId: 'ok' } };
  pending.shift()!(denied);
  pending.shift()!(allowed);
  pending.shift()!(allowed);
  t.deepEqual(await Promise.all([first, second, other, separate]), [
    denied,
    denied,
    allowed,
    allowed,
  ]);
  const burst = Array.from({ length: 1000 }, () =>
    a.emitWithAck('realtime:subscribe', input)
  );
  await a.emitWithAck('barrier');
  t.is(pending.length, 1);
  pending.shift()!(allowed);
  const results = await Promise.all(burst);
  t.is(results.filter(r => r.error?.status === 429).length, 872);
  t.is(results.filter(r => r.data?.subscriptionId === 'ok').length, 128);
  const after = a.emitWithAck('realtime:subscribe', input);
  await a.emitWithAck('barrier');
  t.is(pending.length, 1);
  pending.shift()!(denied);
  t.deepEqual(await after, denied);
});
