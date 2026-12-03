import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {cp, mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {createInterface} from "node:readline";
import {after, before, test} from "node:test";

const dependencyDir = resolve(".github/scripts/workers-deps/node_modules");
const platform = process.platform === "win32" ? "windows" : process.platform;
const architecture = process.arch === "x64" ? "64" : process.arch;
const executable = join(dependencyDir, "@cloudflare", `workerd-${platform}-${architecture}`,
    "bin", process.platform === "win32" ? "workerd.exe" : "workerd");
const compatibilityDate = "2026-11-24";
const account = "0123456789abcdef0123456789abcdef";
const bindings = {
    CONTACT_BACKEND_ENABLED: "true",
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_EMAIL_API_TOKEN: "test-email-credential",
    TURNSTILE_SITE_KEY: "mockWorkerSiteKey",
    TURNSTILE_SECRET_KEY: "test-turnstile-credential",
    CONTACT_EMAIL_FROM: "anfragen@eiricha.com",
    CONTACT_EMAIL_TO: "kontakt@eiricha.com",
    CONTACT_NOTIFICATION_ENABLED: "true",
    CONTACT_NOTIFICATION_TO: "arthur.eirich.88@gmail.com"
};

let dir, runtime, exit, origin;
before(async () => {
    dir = await mkdtemp(join(tmpdir(), "eiricha-workerd-"));
    await mkdir(join(dir, "functions", "api"), {recursive: true});
    await cp("functions/api/contact.js", join(dir, "functions/api/contact.js"));
    await cp("analytics-schema.mjs", join(dir, "analytics-schema.mjs"));
    await writeFile(join(dir, "entry.mjs"), `
        import {onRequest} from "./functions/api/contact.js";
        export default {fetch(request, env, ctx) {
            const {pathname} = new URL(request.url);
            if (["/calls", "/notification", "/release"].includes(pathname)) {
                return env.MOCK.fetch("https://mock.invalid" + pathname);
            }
            if (pathname === "/unsupported-mode") {
                return fetch("https://mock.invalid/unsupported-mode", {redirect: "error"})
                    .then(() => Response.json({rejected: false}))
                    .catch((error) => Response.json({rejected: error instanceof TypeError}));
            }
            const notify = pathname === "/notify";
            return onRequest({
                request: new Request("https://eiricha.com" + (notify ? "/api/contact" : pathname), request),
                env: notify ? env : {...env, CONTACT_NOTIFICATION_ENABLED: "false"},
                waitUntil: ctx.waitUntil.bind(ctx)
            });
        }};
    `);
    await writeFile(join(dir, "transport.mjs"), `
        const calls = [];
        const release = Promise.withResolvers();
        let notification = null;
        let completed = false;
        export default {async fetch(request) {
            const {hostname, pathname} = new URL(request.url);
            if (hostname === "mock.invalid" && pathname === "/calls") {
                return Response.json(calls.splice(0));
            }
            if (hostname === "mock.invalid" && pathname === "/notification") {
                return Response.json({notification, completed});
            }
            if (hostname === "mock.invalid" && pathname === "/release") {
                release.resolve();
                return new Response(null, {status: 204});
            }
            calls.push(hostname);
            if (hostname === "challenges.cloudflare.com" && pathname === "/turnstile/v0/siteverify") {
                const params = new URLSearchParams(await request.text());
                if (params.get("secret") !== "test-turnstile-credential") return new Response("", {status: 403});
                const token = params.get("response");
                if (token === "invalid") return Response.json({success: false, "error-codes": ["invalid-input-response"]});
                if (token.startsWith("redirect-")) {
                    return new Response("untrusted response body", {
                        status: Number(token.slice(9)), headers: {Location: "https://redirect.invalid/"}
                    });
                }
                return Response.json({success: true, hostname: "eiricha.com", action: "contact"});
            }
            if (hostname === "api.cloudflare.com" && pathname === "/client/v4/accounts/${account}/email/sending/send") {
                const payload = await request.json();
                if (request.headers.get("Authorization") !== "Bearer test-email-credential") {
                    return new Response("", {status: 403});
                }
                if (payload.to === "arthur.eirich.88@gmail.com") {
                    notification = payload;
                    await Promise.race([release.promise, scheduler.wait(2000)]);
                    completed = true;
                    return Response.json({success: true, result: {message_id: "notice-id", queued: [payload.to]}});
                }
                if (payload.to !== "kontakt@eiricha.com") return new Response("", {status: 403});
                const redirect = /^Name: redirect-(\\d+)\\n/.exec(payload.text);
                if (redirect) return new Response("untrusted response body", {
                    status: Number(redirect[1]), headers: {Location: "https://redirect.invalid/"}
                });
                return Response.json({success: true, result: {message_id: "mock-id", queued: [payload.to]}});
            }
            return new Response("", {status: 418});
        }};
    `);
    const configBindings = Object.entries(bindings)
        .map(([name, value]) => `(name = "${name}", text = "${value}")`).join(",\n");
    await writeFile(join(dir, "test.capnp"), `
        using Workerd = import "/workerd.capnp";
        const config :Workerd.Config = (
          services = [
            (name = "contact", worker = (
              compatibilityDate = "${compatibilityDate}",
              modules = [
                (name = "entry.mjs", esModule = embed "entry.mjs"),
                (name = "functions/api/contact.js", esModule = embed "functions/api/contact.js"),
                (name = "analytics-schema.mjs", esModule = embed "analytics-schema.mjs")
              ],
              bindings = [(name = "MOCK", service = "mock"), ${configBindings}],
              globalOutbound = "mock"
            )),
            (name = "mock", worker = (
              compatibilityDate = "${compatibilityDate}",
              modules = [(name = "transport.mjs", esModule = embed "transport.mjs")]
            ))
          ],
          sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "contact")]
        );
    `);
    runtime = spawn(executable, [
        "serve", "--control-fd", "3", "-I", join(dependencyDir, "workerd"), join(dir, "test.capnp")
    ], {stdio: ["ignore", "pipe", "pipe", "pipe"]});
    exit = once(runtime, "exit");
    runtime.stdout.resume();
    let stderr = "";
    runtime.stderr.on("data", (data) => { stderr += data; });
    const control = createInterface({input: runtime.stdio[3]});
    const [line] = await Promise.race([
        once(control, "line", {signal: AbortSignal.timeout(8000)}),
        exit.then(([code]) => { throw new Error(`workerd exited during setup (${code}): ${stderr}`); })
    ]);
    control.close();
    origin = `http://127.0.0.1:${JSON.parse(line).port}`;
});

after(async () => {
    if (runtime && runtime.exitCode === null) runtime.kill("SIGKILL");
    await exit;
    if (dir) await rm(dir, {recursive: true, force: true});
});

async function submit(options = {}, path = "/api/contact") {
    const response = await fetch(origin + path, {
        method: "POST",
        headers: {Origin: "https://eiricha.com", "Content-Type": "application/json"},
        body: JSON.stringify({
            name: "Integration test", contact: "customer@example.test", service: "",
            message: "Test data", language: "en", privacy: "yes", honeypot: "", token: "valid", ...options
        })
    });
    return [response.status, await response.json()];
}

async function calls() {
    return (await fetch(origin + "/calls")).json();
}

test("the compatibility date rejects redirect:error before outbound transport", async () => {
    assert.deepEqual(await (await fetch(origin + "/unsupported-mode")).json(), {rejected: true});
    assert.deepEqual(await calls(), []);
});

test("manual mode reaches both mocked providers without the compatibility flag", async () => {
    assert.deepEqual(await submit(), [200, {success: true}]);
    assert.deepEqual(await calls(), ["challenges.cloudflare.com", "api.cloudflare.com"]);
});

test("real runtime blocks every redirect status from Siteverify and never attempts email", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
        assert.deepEqual(await submit({token: `redirect-${status}`}), [503, {
            success: false, error: "verification_unavailable"
        }], `HTTP ${status}`);
        assert.deepEqual(await calls(), ["challenges.cloudflare.com"]);
    }
    assert.deepEqual(await submit({token: "invalid"}), [400, {success: false, error: "verification"}]);
    assert.deepEqual(await calls(), ["challenges.cloudflare.com"]);
});

test("real runtime blocks every redirect status from Email Sending without another request", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
        assert.deepEqual(await submit({name: `redirect-${status}`}), [502, {
            success: false, error: "delivery_unconfirmed"
        }], `HTTP ${status}`);
        assert.deepEqual(await calls(), ["challenges.cloudflare.com", "api.cloudflare.com"]);
    }
});

test("workerd keeps the notification alive after the contact response has finished", async () => {
    assert.deepEqual(await submit({token: "invalid"}, "/notify"), [400, {
        success: false, error: "verification"
    }]);
    assert.deepEqual(await calls(), ["challenges.cloudflare.com"]);
    assert.deepEqual(await submit({}, "/notify"), [200, {success: true}]);
    async function waitFor(predicate) {
        for (let attempt = 0; attempt < 100; attempt++) {
            const state = await (await fetch(origin + "/notification")).json();
            if (predicate(state)) return state;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.fail("The mock transport did not reach the expected notification state");
    }
    const pending = await waitFor(({notification}) => notification !== null);
    assert.equal(pending.completed, false);
    assert.deepEqual(Object.keys(pending.notification).sort(), ["from", "subject", "text", "to"]);
    assert.equal(pending.notification.to, "arthur.eirich.88@gmail.com");
    assert.equal(pending.notification.subject, "🔔 Neue Kundenanfrage – Eirich IT-Service");
    assert(!pending.notification.text.includes("customer@example.test"));
    assert(!pending.notification.text.includes("Integration test"));
    assert(!pending.notification.text.includes("Test data"));
    assert.equal((await fetch(origin + "/release", {method: "POST"})).status, 204);
    await waitFor(({completed}) => completed);
    assert.deepEqual(await calls(), ["challenges.cloudflare.com", "api.cloudflare.com", "api.cloudflare.com"]);
});
