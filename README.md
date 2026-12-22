[![Megaphone](https://dghilardi.github.io/megaphone-website/brand/v1/readme.png)](https://dghilardi.github.io/megaphone-website/)

# Megaphone for JavaScript and TypeScript

Read live updates from a [Megaphone broker](https://github.com/dghilardi/megaphone) in Node.js or the browser. The client turns HTTP long polls into RxJS Observables and handles reconnects between polls.

[Client guide](https://dghilardi.github.io/megaphone-website/docs/#sdk-js) · [npm](https://www.npmjs.com/package/megaphone-client) · [Source](https://github.com/dghilardi/megaphone-js) · [Issues](https://github.com/dghilardi/megaphone-js/issues)

## Read your first event in Node.js

Use Docker and Node.js 24 for this example. Start the broker in one terminal.

```sh
docker run --rm -p 127.0.0.1:3000:3000 \
  -e MEGAPHONE_AGENT=main \
  -e MEGAPHONE_AGENT_WARMUP_SECS=0 \
  -e MEGAPHONE_ALLOW_CONSUMER_WRITE=false \
  dghila/megaphone:0.11.5
```

In a second terminal, install the packages in an empty directory.

```sh
npm install megaphone-client rxjs
```

Save this as [first-event.mjs](https://github.com/dghilardi/megaphone-js/blob/main/examples/first-event.mjs). It plays both sides of a job progress update so you can try the client before building a backend.

```js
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
```

Run `node first-event.mjs`. You should see `progress: 42%` and the process should exit.

## Connect a browser

Keep channel creation and writes on your backend. Authorize the user before handing out a consumer address. The SDK's `producer` field carries a reuse ID back to your app on later subscriptions. Keep the actual producer address on the server.

Serve `/read/` through a same-origin proxy with response buffering disabled. Use `new MegaphonePoller(location.origin, 100)` and return the consumer address and reuse ID from your [handshake](https://dghilardi.github.io/megaphone-website/docs/#integration).

## Keep listening

Use `updates.subscribe({ next, error })` for continuous progress. Unsubscribe when the view closes. One poller can listen to several stream IDs on the same channel. Give each independent reader its own channel.

If a channel expires, ask your backend for a new one and refresh the job status. Megaphone buffers recent updates in memory and has no replay API. See [channel lifetime](https://dghilardi.github.io/megaphone-website/docs/#channels) and [error recovery](https://dghilardi.github.io/megaphone-website/docs/#sdk-js).

See [megaphone-demo](https://github.com/dghilardi/megaphone-demo) for a complete application.

## Channel reuse

A poller reads one channel at a time and shares it among its subscriptions. The reader starts on the first `subscribe`, not when `newUnboundedStream` resolves.

- While a channel is being read, the next factory call receives its `producer` value. Otherwise the argument is `undefined`.
- To share the reader, return the same `consumer` address or omit `channelAddress`.
- A different `consumer` address fails with `CHANNEL_CONFLICT`. Use a second poller to read two channels.
- Each Observable keeps the result of its handshake. Subscribing again does not call the factory.
- If the factory omitted `channelAddress` and that reader has closed, subscribing fails with `CHANNEL_CHANGED`. Call `newUnboundedStream` again.

The second constructor argument is the number of recent event IDs the poller remembers to drop duplicates. Listeners added later do not receive earlier events.

## TypeScript

Pass the body type to `newUnboundedStream` or `newDelayedResponse`. Each value is a `Chunk<T>` with `sid`, `eid`, `ts` and `body`. The body is parsed JSON and is not validated against `T`.

```ts
import { MegaphonePoller, type ChannelFactory, type Chunk } from 'megaphone-client';

const join: ChannelFactory = async reuseId => {
    const response = await fetch('/api/jobs/subscribe', {
        method: 'POST',
        headers: reuseId ? { 'use-channel': reuseId } : {},
    });
    if (!response.ok) throw new Error(`Could not subscribe: ${response.status}`);
    const { consumerAddress, reuseId: producer } = await response.json();
    return { channelAddress: { consumer: consumerAddress, producer }, streamIds: ['progress'] };
};

const poller = new MegaphonePoller(location.origin, 100);
const updates = await poller.newUnboundedStream<{ percent: number }>(join);
updates.subscribe((chunk: Chunk<{ percent: number }>) => console.log(chunk.body.percent));
```

Use `newDelayedResponse` for a single result. It completes after one event from each requested stream.

## Errors

A rejected factory rejects the call that ran it. Read failures reach the `error` callback. Errors raised by the client are `MegaphoneError` instances.

| `code` | Meaning |
| --- | --- |
| `HTTP` | The broker answered with the error in `status`. `409`, `429` and `5xx` are retried up to three times first. |
| `EMPTY_RESPONSE` | The read response had no body. |
| `CHANNEL_CONFLICT` | The poller is reading a different channel. |
| `CHANNEL_CHANGED` | The channel to reuse is gone. |
| `MISSING_CHANNEL` | No channel address was returned and there is none to reuse. |

Network failures that outlast the retries, and invalid JSON, arrive as the original error.

## Runtimes

- CI tests Node.js 22, 24 and 26.
- The client needs `fetch`, `ReadableStream`, `TextDecoderStream` and `AbortController`, built into Node.js 18 and later and current browsers.
- The package ships ES modules and CommonJS with type declarations. Browser bundlers can use the native ES module. Node.js resolves both `import` and `require` to the same CommonJS implementation, so they share the same classes. Prefer named imports.
- The client depends on RxJS 7.

## License

[MIT](https://github.com/dghilardi/megaphone-js/blob/main/LICENSE)
