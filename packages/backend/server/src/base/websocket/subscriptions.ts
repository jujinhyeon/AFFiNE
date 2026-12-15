import type { Socket } from 'socket.io';

const MAX_PENDING_SUBSCRIPTIONS = 128;
type Reply = (response: unknown) => void;

function subscriptionKey(envelope: unknown) {
  if (!envelope || typeof envelope !== 'object') return Symbol();
  const { topic, input, clientVersion } = envelope as Record<string, unknown>;
  if (
    typeof topic !== 'string' ||
    typeof clientVersion !== 'string' ||
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !Object.values(input).every(value => typeof value === 'string')
  )
    return Symbol();
  return JSON.stringify([topic, input, clientVersion]);
}

export function limitSubscriptions(socket: Socket) {
  const pending = new Map<string | symbol, Reply[]>();
  let waiting = 0;

  socket.use((packet, next) => {
    if (packet[0] !== 'realtime:subscribe') return next();

    const [, envelope, reply] = packet;
    if (packet.length !== 3 || typeof reply !== 'function') return;

    if (waiting >= MAX_PENDING_SUBSCRIPTIONS) {
      reply({
        error: {
          status: 429,
          code: 'TOO_MANY_REQUESTS',
          type: 'TOO_MANY_REQUESTS',
          name: 'TOO_MANY_REQUESTS',
          message: 'Too many pending realtime subscriptions',
        },
      });
      return;
    }

    waiting++;
    const key = subscriptionKey(envelope);
    const existing = pending.get(key);
    if (existing) {
      existing.push(reply);
      return;
    }

    const replies: Reply[] = [reply];
    pending.set(key, replies);
    packet[2] = (response: unknown) => {
      if (!pending.delete(key)) return;
      waiting -= replies.length;
      for (const send of replies) send(response);
    };
    next();
  });
}
