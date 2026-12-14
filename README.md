# Megaphone Client

Typescript and Javascript library to subscribe to [Megaphone](https://github.com/dghilardi/megaphone) channels.

## Usage

Example usage:

```ts
import { MegaphonePoller } from 'megaphone-client';
import { firstValueFrom } from 'rxjs';

const poller = new MegaphonePoller('http://localhost:3000', 100);
const o = await poller.newUnboundedStream<{ message: string, sender: string }>(async channel => {
    let res = await fetch('http://localhost:3040/room/test', {
        method: 'POST',
        headers: {
            ...(channel ? { 'use-channel': channel } : {}),
        },
    }).then(res => res.json());

    return {
        channelAddress: { consumer: res.channelUuid, producer: '' },
        streamIds: ['new-message'],
    }
});

const chunk = await firstValueFrom(o);
console.log(chunk.body.message);
```

See [Megaphone demo](https://github.com/dghilardi/megaphone-demo) for more complete examples.

## Polling and recovery

The poller keeps incomplete NDJSON lines across reads of the same HTTP response.
It starts another request after a normal poll ends. Transport failures and HTTP
409, 429 and 5xx are retried up to three consecutive times with exponential
backoff. HTTP 404 and other terminal failures end the current subscriptions with
an error. To recover an expired channel, run the application's channel handshake
again. Unsubscribing the last listener aborts the active request.

Each poller reads one channel at a time. A subscription that supplies a different
channel address while the poller is active receives an error. Use a separate
poller to read another channel in parallel.

A factory can omit `channelAddress` to reuse its active reader. If that reader
changes or closes before subscription, the Observable reports an error. Create
a new Observable to run the channel handshake again.
