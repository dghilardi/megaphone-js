import assert from "node:assert/strict";
import { test } from "node:test";
import { firstValueFrom, lastValueFrom, take, toArray } from "rxjs";
import { MegaphoneError, MegaphonePoller } from "../dist/index.mjs";

const address = { consumer: "channel", producer: "producer" };
const initialize = async () => ({ channelAddress: address, streamIds: ["updates"] });
const encoder = new TextEncoder();
const event = (id, body, stream = "updates") => JSON.stringify({
    sid: stream,
    eid: id,
    ts: "2026-01-01T00:00:00Z",
    body,
}) + "\n";

test("retries a busy channel and reads split UTF-8, multiple events and blank lines", { timeout: 5000 }, async t => {
    const first = encoder.encode(event("1", "caffè"));
    const split = first.indexOf(195) + 1;
    const second = encoder.encode("\n" + event("1", "duplicate") + event("2", "second"));
    const calls = [];
    t.mock.method(globalThis, "fetch", async () => {
        calls.push(performance.now());
        if (calls.length === 1) return new Response(null, { status: 409 });

        return new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(first.slice(0, split));
                controller.enqueue(first.slice(split));
                controller.enqueue(second);
                controller.close();
            },
        }));
    });

    const poller = new MegaphonePoller("http://mock", 2);
    const stream = await poller.newUnboundedStream(initialize);
    const messages = await lastValueFrom(stream.pipe(take(2), toArray()));
    assert.deepEqual(messages.map(message => message.body), ["caffè", "second"]);
    assert.equal(calls.length, 2);
    assert.ok(calls[1] - calls[0] >= 200);
});

test("ends all subscriptions when the channel has expired", { timeout: 5000 }, async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
    const poller = new MegaphonePoller("http://mock", 2);
    const stream = await poller.newUnboundedStream(initialize);
    await assert.rejects(firstValueFrom(stream), error => {
        assert.ok(error instanceof MegaphoneError && error instanceof Error);
        assert.deepEqual(
            [error.name, error.code, error.status, error.message],
            ["MegaphoneError", "HTTP", 404, "HTTP status code: 404"],
        );
        return true;
    });
    assert.equal(fetch.mock.callCount(), 1);
});

test("unsubscribing leaves other listeners active and aborts the last idle poll", { timeout: 5000 }, async t => {
    let source;
    let signal;
    t.mock.method(globalThis, "fetch", async (_url, options) => {
        signal = options.signal;
        return new Response(new ReadableStream({
            start(controller) { source = controller; },
        }));
    });

    const poller = new MegaphonePoller("http://mock", 2);
    const stream = await poller.newUnboundedStream(initialize);
    const listener = stream.subscribe({ next: () => assert.fail("Unsubscribed listener received an event") });
    const stillActive = firstValueFrom(stream);
    listener.unsubscribe();
    await Promise.resolve();
    assert.equal(signal.aborted, false);
    source.enqueue(encoder.encode(event("1", "still active")));
    assert.equal((await stillActive).body, "still active");
    assert.equal(signal.aborted, true);
});

test("the first delayed response completes the subscription", { timeout: 5000 }, async t => {
    t.mock.method(globalThis, "fetch", async () => new Response(event("1", "result")));
    const poller = new MegaphonePoller("http://mock", 0);
    const stream = await poller.newDelayedResponse(initialize);
    assert.equal((await lastValueFrom(stream)).body, "result");
});

test("retries an interrupted response body", { timeout: 5000 }, async t => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
        if (calls++ === 0) {
            return new Response(new ReadableStream({
                start(controller) { controller.error(new Error("connection interrupted")); },
            }));
        }
        return new Response(event("1", "after reconnect"));
    });

    const poller = new MegaphonePoller("http://mock", 2);
    const stream = await poller.newUnboundedStream(initialize);
    assert.equal((await firstValueFrom(stream)).body, "after reconnect");
    assert.equal(calls, 2);
});

test("each stream in a delayed subscription delivers before it completes", { timeout: 5000 }, async t => {
    const body = event("1", "first", "a")
        + event("2", "ignored", "a")
        + event("3", "second", "b");
    t.mock.method(globalThis, "fetch", async () => new Response(body));

    const poller = new MegaphonePoller("http://mock", 2);
    const stream = await poller.newDelayedResponse(async () => ({
        channelAddress: address,
        streamIds: ["a", "b"],
    }));

    const messages = await lastValueFrom(stream.pipe(toArray()));
    assert.deepEqual(messages.map(({ sid, body }) => [sid, body]), [
        ["a", "first"],
        ["b", "second"],
    ]);
});

test("implicit reuse is tied to the reader seen by the factory", { timeout: 5000 }, async t => {
    let source;
    t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
        start(controller) { source = controller; },
    })));
    const poller = new MegaphonePoller("http://mock", 2);
    const original = (await poller.newUnboundedStream(initialize)).subscribe();
    const reused = await poller.newUnboundedStream(async producer => {
        assert.equal(producer, address.producer);
        return { streamIds: ["updates"] };
    });

    const received = firstValueFrom(reused);
    source.enqueue(encoder.encode(event("1", "from the original reader")));
    assert.equal((await received).body, "from the original reader");
    original.unsubscribe();

    const replacement = await poller.newUnboundedStream(async () => ({
        channelAddress: { consumer: "another-channel", producer: "another-producer" },
        streamIds: ["updates"],
    }));
    const receivedReplacement = Promise.withResolvers();
    const replacementListener = replacement.subscribe(event => receivedReplacement.resolve(event));
    t.after(() => replacementListener.unsubscribe());
    let reuseError;
    const stale = reused.subscribe({ error: error => { reuseError = error; } });
    t.after(() => stale.unsubscribe());
    assert.equal(stale.closed, true);
    assert.match(reuseError?.message, /active channel changed/);

    await Promise.resolve();
    source.enqueue(encoder.encode(event("2", "from the replacement reader")));
    assert.equal((await receivedReplacement.promise).body, "from the replacement reader");
});

test("handshake and response errors carry a code", { timeout: 5000 }, async t => {
    t.mock.method(globalThis, "fetch", async () => new Response(null));
    const poller = new MegaphonePoller("http://mock", 2);

    const missing = await poller.newUnboundedStream(async () => ({ streamIds: ["updates"] }));
    await assert.rejects(firstValueFrom(missing), { code: "MISSING_CHANNEL" });

    const empty = await poller.newUnboundedStream(initialize);
    await assert.rejects(firstValueFrom(empty), { code: "EMPTY_RESPONSE" });
});

test("a second channel is rejected without disturbing the active one", { timeout: 5000 }, async t => {
    let source;
    t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
        start(controller) { source = controller; },
    })));
    const poller = new MegaphonePoller("http://mock", 2);
    const first = await poller.newUnboundedStream(initialize);
    const received = firstValueFrom(first);
    const other = await poller.newUnboundedStream(async () => ({
        channelAddress: { consumer: "another-channel", producer: "another-producer" },
        streamIds: ["updates"],
    }));

    await assert.rejects(firstValueFrom(other), { code: "CHANNEL_CONFLICT" });
    await assert.rejects(
        poller.spawnReader({ consumer: "another-channel", producer: "another-producer" }),
        { code: "CHANNEL_CONFLICT" },
    );
    await Promise.resolve();
    source.enqueue(encoder.encode(event("1", "still here")));
    assert.equal((await received).body, "still here");
});
