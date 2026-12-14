# Megaphone Client

TypeScript and JavaScript client to read [Megaphone](https://github.com/dghilardi/megaphone) channels in the browser and Node.js.

**[Documentation](https://dghilardi.github.io/megaphone-website/docs/#sdk-js)**

## Installation

```sh
npm install megaphone-client rxjs
```

## Usage

```ts
import { MegaphonePoller } from 'megaphone-client';

const poller = new MegaphonePoller('http://localhost:3000', 100);

// Ask your backend for a channel, then return its consumer address.
const stream$ = await poller.newUnboundedStream<{ user: string, text: string }>(async reuseId => {
    const res = await fetch('http://localhost:8080/api/chat/join', {
        method: 'POST',
        headers: reuseId ? { 'use-channel': reuseId } : {},
    }).then(res => res.json() as Promise<{ consumerAddress: string, reuseId: string }>);

    return {
        channelAddress: { consumer: res.consumerAddress, producer: res.reuseId },
        streamIds: ['main-chat'],
    };
});

stream$.subscribe(chunk => console.log(chunk.body.user, chunk.body.text));
```

The broker does not send CORS headers. In a browser, serve its `/read` path from your application's origin, for example through a reverse proxy.

The [documentation](https://dghilardi.github.io/megaphone-website/docs/#sdk-js) covers the channel handshake, single responses and error recovery. See [megaphone-demo](https://github.com/dghilardi/megaphone-demo) for a complete application.
