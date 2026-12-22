// Installs the packed tarball in an empty project and uses it the way a consumer would.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
let project;

const write = (name, content) => writeFile(join(project, name), content);

before(async () => {
    project = await mkdtemp(join(tmpdir(), "megaphone-client-"));
    // npm 12 keys the JSON by package name, older versions return an array.
    const { stdout } = await run("npm", ["pack", "--json", "--pack-destination", project], { cwd: root });
    await write("package.json", '{ "private": true }');
    await run("npm", ["install", "--no-audit", "--no-fund", join(project, Object.values(JSON.parse(stdout))[0].filename)], { cwd: project });
}, { timeout: 120000 });

after(() => rm(project, { recursive: true, force: true }));

test("Node imports share constructors with require and preserve the default import", async () => {
    await write("esm.mjs", `
        import assert from "node:assert/strict";
        import { createRequire } from "node:module";
        import sdk, { MegaphoneError, MegaphonePoller } from "megaphone-client";
        import * as esm from "megaphone-client/dist/index.mjs";
        const cjs = createRequire(import.meta.url)("megaphone-client");
        assert.equal(sdk, cjs);
        assert.equal(MegaphonePoller, cjs.MegaphonePoller);
        assert.ok(new MegaphoneError("failed", "HTTP", 404) instanceof cjs.MegaphoneError);
        assert.equal(typeof esm.MegaphonePoller, "function");
        assert.equal(typeof MegaphonePoller, "function");
        assert.equal(typeof MegaphoneError, "function");
    `);
    await write("cjs.cjs", `
        const assert = require("node:assert/strict");
        const { MegaphoneError, MegaphonePoller } = require("megaphone-client");
        assert.match(require.resolve("megaphone-client"), /dist[\\\\/]index\\.js$/);
        assert.equal(typeof MegaphonePoller, "function");
        assert.equal(typeof MegaphoneError, "function");
        require("megaphone-client/dist/index");
        require("megaphone-client/dist/index.js");
        require("megaphone-client/package.json");
    `);
    await run(process.execPath, ["esm.mjs"], { cwd: project });
    await run(process.execPath, ["cjs.cjs"], { cwd: project });
});

test("declarations type-check under each module resolution", { timeout: 60000 }, async () => {
    const source = `
        import { MegaphoneError, MegaphonePoller, type ChannelFactory, type Chunk } from "megaphone-client";
        import type { Observable } from "rxjs";

        const factory: ChannelFactory = async producer => ({ streamIds: [producer ?? "a"] });

        export async function use(poller: MegaphonePoller, error: unknown) {
            const stream: Observable<Chunk<{ percent: number }>> =
                await poller.newUnboundedStream<{ percent: number }>(factory);
            stream.subscribe(chunk => {
                const percent: number = chunk.body.percent;
                // @ts-expect-error body is typed, not any
                chunk.body.missing;
            });
            if (error instanceof MegaphoneError && error.code === "HTTP") {
                const status: number | undefined = error.status;
            }
        }
    `;
    await Promise.all(["use.ts", "use.mts", "use.cts"].map(name => write(name, source)));
    const check = (files, ...options) => run(process.execPath,
        [tsc, "--noEmit", "--strict", "--target", "es2020", ...options, ...files], { cwd: project })
        .catch(error => assert.fail(`${options.join(" ")}\n${error.stdout}`));

    await check(["use.mts", "use.cts"], "--module", "nodenext");
    await check(["use.ts"], "--module", "esnext", "--moduleResolution", "bundler");
    await check(["use.ts"], "--module", "commonjs", "--moduleResolution", "node10");
});

test("the first-event example prints the update and exits", { timeout: 30000 }, async t => {
    let written;
    const broker = createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        if (request.url === "/create") {
            response.end(JSON.stringify({ consumerAddress: "consumer", producerAddress: "producer" }));
        } else if (request.url === "/write/producer/progress") {
            written = JSON.parse(body);
            response.end("{}");
        } else if (request.url === "/read/consumer") {
            response.end(JSON.stringify({ sid: "progress", eid: "1", ts: "2026-01-01T00:00:00Z", body: written }) + "\n");
        } else {
            response.writeHead(404).end();
        }
    });
    await new Promise(resolve => broker.listen(0, "127.0.0.1", resolve));
    t.after(() => broker.close());

    await copyFile(join(root, "examples/first-event.mjs"), join(project, "first-event.mjs"));
    const { stdout } = await run(process.execPath, ["first-event.mjs"], {
        cwd: project,
        env: { ...process.env, MEGAPHONE_URL: `http://127.0.0.1:${broker.address().port}` },
        timeout: 20000,
    });
    assert.equal(stdout, "progress: 42%\n");
});
