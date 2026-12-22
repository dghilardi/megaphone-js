import { MegaphonePoller } from 'megaphone-client';
import { firstValueFrom, timeout } from 'rxjs';

const broker = process.env.MEGAPHONE_URL ?? 'http://127.0.0.1:3000';

async function post(path, body) {
  const response = await fetch(broker + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Broker returned HTTP ${response.status}`);
  return response.json();
}

// Backend. The broker buffers this update until the client starts reading.
const { consumerAddress, producerAddress } = await post('/create');
await post(`/write/${producerAddress}/progress`, { percent: 42 });

// Client. Only the consumer address and an app-defined identifier cross the boundary.
const poller = new MegaphonePoller(broker, 100);
const updates = await poller.newUnboundedStream(async () => ({
  channelAddress: { consumer: consumerAddress, producer: 'job-7' },
  streamIds: ['progress'],
}));

// Take one update and close the subscription.
const event = await firstValueFrom(updates.pipe(timeout(5000)));
console.log(`${event.sid}: ${event.body.percent}%`);
