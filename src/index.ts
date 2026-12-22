import { Observable, Subscriber } from "rxjs";

/** One event read from a channel. */
export type Chunk<T> = {
    /** Stream ID the event was written to. */
    sid: string;
    /** Event ID, used to drop duplicates. */
    eid: string;
    /** Timestamp set by the broker. */
    ts: string;
    /** Payload as parsed from JSON. `T` is not validated at runtime. */
    body: T;
};

interface StreamSpec {
    stream: string;
    subscriber: Subscriber<Chunk<unknown>>;
    finalizer: (msg: Chunk<unknown>) => boolean;
}

export interface ChannelAddress {
    /** Passed to the next factory call while this channel is being read. Can be any app-defined ID. */
    producer: string;
    /** Address the poller reads from. */
    consumer: string;
}

export interface ChannelHandshake {
    /** Omit to reuse the channel whose `producer` value the factory received. */
    channelAddress?: ChannelAddress;
    streamIds: string[];
}

/** `producerAddress` is defined only while the poller is reading a channel. */
export type ChannelFactory = (producerAddress?: string) => Promise<ChannelHandshake>;

export type MegaphoneErrorCode =
    | "HTTP"
    | "EMPTY_RESPONSE"
    | "CHANNEL_CONFLICT"
    | "CHANNEL_CHANGED"
    | "MISSING_CHANNEL";

export class MegaphoneError extends Error {
    constructor(
        message: string,
        readonly code: MegaphoneErrorCode,
        /** HTTP status, set when `code` is `"HTTP"`. */
        readonly status?: number,
    ) {
        super(message);
        this.name = "MegaphoneError";
    }
}

interface Reader {
    address: ChannelAddress;
    controller: AbortController;
    completion: Promise<void>;
}

const MAX_RETRIES = 3;
const INITIAL_RETRY_DELAY = 250;

function retryDelay(retry: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        return Promise.resolve();
    }
    return new Promise(resolve => {
        const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
        };
        const timer = setTimeout(finish, INITIAL_RETRY_DELAY * 2 ** retry);
        signal.addEventListener("abort", finish, { once: true });
    });
}

/** Reads one channel at a time and shares it among its subscriptions. */
export class MegaphonePoller {
    private reader?: Reader;
    private streams: StreamSpec[] = [];
    private eventIdBufferIdx = 0;
    private eventIdBuffer: string[];

    /** `bufferLength` is how many recent event IDs are remembered to drop duplicates. */
    constructor(
        private baseUrl: string,
        bufferLength: number,
    ) {
        this.eventIdBuffer = new Array(bufferLength);
    }

    async spawnReader(channelAddress: ChannelAddress): Promise<void> {
        if (this.reader) {
            if (this.reader.address.consumer !== channelAddress.consumer) {
                throw new MegaphoneError("A different channel is already being read", "CHANNEL_CONFLICT");
            }
            return this.reader.completion;
        }
        if (this.streams.length === 0) {
            return;
        }

        const controller = new AbortController();
        const completion = Promise.resolve().then(async () => {
            try {
                await this.poll(channelAddress, controller.signal);
            } catch (error) {
                if (this.reader?.controller === controller) {
                    const activeStreams = this.streams;
                    this.streams = [];
                    this.reader = undefined;
                    for (const { subscriber } of activeStreams) {
                        subscriber.error(error);
                    }
                }
            } finally {
                if (this.reader?.controller === controller) {
                    this.reader = undefined;
                }
            }
        });
        this.reader = { address: channelAddress, controller, completion };
        return completion;
    }

    private async poll(address: ChannelAddress, signal: AbortSignal): Promise<void> {
        const url = `${this.baseUrl.replace(/\/+$/, "")}/read/${address.consumer}`;
        let retries = 0;
        while (!signal.aborted) {
            let response: Response;
            try {
                response = await fetch(url, { signal });
            } catch (error) {
                if (signal.aborted) return;
                if (retries >= MAX_RETRIES) throw error;
                await retryDelay(retries++, signal);
                continue;
            }

            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined);
                const status = response.status;
                const retryable = status === 409 || status === 429 || status >= 500;
                if (!retryable || retries >= MAX_RETRIES) {
                    throw new MegaphoneError("HTTP status code: " + status, "HTTP", status);
                }
                await retryDelay(retries++, signal);
                continue;
            }

            const interruption = await this.readEvents(response.body, signal);
            if (signal.aborted) return;
            if (interruption) {
                if (retries >= MAX_RETRIES) throw interruption.error;
                await retryDelay(retries++, signal);
            } else {
                retries = 0;
            }
        }
    }

    private async readEvents(
        body: ReadableStream<Uint8Array> | null,
        signal: AbortSignal,
    ): Promise<{ error: unknown } | undefined> {
        if (!body) {
            throw new MegaphoneError("Channel response has no body", "EMPTY_RESPONSE");
        }
        const reader = body.pipeThrough(new TextDecoderStream()).getReader();
        const abort = () => { void reader.cancel().catch(() => undefined); };
        signal.addEventListener("abort", abort, { once: true });

        let pending = "";
        try {
            while (!signal.aborted) {
                let chunk: ReadableStreamReadResult<string>;
                try {
                    chunk = await reader.read();
                } catch (error) {
                    return { error };
                }
                if (chunk.done || signal.aborted) break;
                const lines = (pending + chunk.value).split("\n");
                pending = lines.pop()!;
                for (const line of lines) {
                    if (signal.aborted) break;
                    if (line.trim()) this.deliver(JSON.parse(line));
                }
            }
        } finally {
            signal.removeEventListener("abort", abort);
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    }

    private deliver(event: Chunk<unknown>): void {
        if (this.eventIdBuffer.includes(event.eid)) {
            return;
        }
        if (this.eventIdBuffer.length > 0) {
            this.eventIdBuffer[this.eventIdBufferIdx] = event.eid;
            this.eventIdBufferIdx = (this.eventIdBufferIdx + 1) % this.eventIdBuffer.length;
        }
        for (const spec of this.streams) {
            const { stream, subscriber, finalizer } = spec;
            if (stream !== event.sid || subscriber.closed) continue;
            subscriber.next(event);
            if (!subscriber.closed && !finalizer(event)) {
                this.streams = this.streams.filter(active => active !== spec);
                if (!this.streams.some(active => active.subscriber === subscriber)) {
                    subscriber.complete();
                }
            }
        }
    }

    /**
     * Runs the handshake and returns an Observable of the requested streams.
     * `finalizer` runs after each event; return `false` to stop listening to that stream.
     * The Observable completes when every stream has stopped.
     */
    async newStream<T>(
        factory: ChannelFactory,
        finalizer: (streamId: string, message: Chunk<T>) => boolean,
    ): Promise<Observable<Chunk<T>>> {
        const readerAtHandshake = this.reader;
        const { channelAddress, streamIds } = await factory(readerAtHandshake?.address.producer);
        return new Observable<Chunk<T>>(subscriber => {
            if (!channelAddress && this.reader !== readerAtHandshake) {
                subscriber.error(new MegaphoneError("The active channel changed; run the channel handshake again", "CHANNEL_CHANGED"));
                return;
            }
            const activeAddress = this.reader?.address;
            if (channelAddress && activeAddress && channelAddress.consumer !== activeAddress.consumer) {
                subscriber.error(new MegaphoneError("A different channel is already being read", "CHANNEL_CONFLICT"));
                return;
            }
            const address = channelAddress ?? activeAddress;
            if (!address) {
                subscriber.error(new MegaphoneError("The subscription needs a channel address", "MISSING_CHANNEL"));
                return;
            }

            const subscriptions = [...new Set(streamIds)].map(stream => ({
                stream,
                subscriber: subscriber as Subscriber<Chunk<unknown>>,
                finalizer: (msg: Chunk<unknown>) => finalizer(stream, msg as Chunk<T>),
            }));
            this.streams.push(...subscriptions);
            if (!this.reader && subscriptions.length > 0) {
                void this.spawnReader(address);
            }
            return () => {
                this.streams = this.streams.filter(spec => spec.subscriber !== subscriber);
                if (this.streams.length === 0) {
                    const reader = this.reader;
                    this.reader = undefined;
                    reader?.controller.abort();
                }
            };
        });
    }

    /** Listens until unsubscribed or the channel fails. */
    async newUnboundedStream<T>(
        factory: ChannelFactory,
    ): Promise<Observable<Chunk<T>>> {
        return this.newStream(factory, () => true);
    }

    /** Completes after one event from each requested stream. */
    async newDelayedResponse<T>(
        factory: ChannelFactory,
    ): Promise<Observable<Chunk<T>>> {
        return this.newStream(factory, () => false);
    }
}
