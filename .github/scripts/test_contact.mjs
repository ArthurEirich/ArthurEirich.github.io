import assert from "node:assert/strict";
import {test} from "node:test";
import {onRequest} from "../../functions/api/contact.js";

const origin = "https://eiricha.com";
const recipient = "kontakt@eiricha.com";
const env = {
    CONTACT_BACKEND_ENABLED: "true", CF_PAGES_BRANCH: "main",
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_EMAIL_API_TOKEN: "mock-api-token", CONTACT_EMAIL_FROM: "anfragen@eiricha.com", CONTACT_EMAIL_TO: recipient,
    TURNSTILE_SITE_KEY: "isolatedMockSiteKey", TURNSTILE_SECRET_KEY: "isolatedMockSecret"
};
const valid = {
    name: "Example", contact: "reply@example.test", service: "wifi", message: "Please call\nThank you",
    language: "en", privacy: "yes", honeypot: "", token: "isolated-mock-token"
};

function send({
    url = origin + "/api/contact", method = "POST", options = {},
    headers = {}, body = JSON.stringify(valid), waitUntil
} = {}) {
    return onRequest({
        waitUntil,
        env: {...env, ...options}, request: new Request(url, {
            method,
            headers: {Origin: origin, "Content-Type": "application/json", ...headers},
            ...(method === "POST" ? {body, duplex: "half"} : {})
        })
    });
}

function mock(t, {
    verify = () => Response.json({success: true, hostname: "eiricha.com", action: "contact"}),
    email = () => Response.json({success: true, result: {message_id: "mock-id", queued: [recipient]}})
} = {}) {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, request) => {
        calls.push({url, request});
        if (url === "https://challenges.cloudflare.com/turnstile/v0/siteverify") return verify();
        assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/email/sending/send`);
        return email();
    });
    return calls;
}

test("isolates preview and disabled contact and rejects unsafe routing and content types", async (t) => {
    const calls = mock(t);
    const warn = t.mock.method(console, "warn", () => {});
    for (const [options, status] of [
        [{url: "https://preview.pages.dev/api/contact"}, 404],
        [{options: {CF_PAGES_BRANCH: "feature"}}, 404],
        [{options: {CONTACT_BACKEND_ENABLED: undefined}}, 404],
        [{url: origin + "/api/contact?token=foo"}, 404],
        [{method: "GET"}, 405], [{method: "OPTIONS"}, 405],
        [{headers: {Origin: "null"}}, 403],
        [{headers: {Origin: "https://example.test"}}, 403],
        [{headers: {"Sec-Fetch-Site": "cross-site"}}, 403],
        [{headers: {"Content-Type": "multipart/form-data; boundary=abc"}}, 415]
    ]) {
        const response = await send({...options, options: {CONTACT_EMAIL_TO: undefined, ...options.options}});
        assert.equal(response.status, status);
        assert.equal(response.headers.get("Cache-Control"), "no-store");
        assert.equal(response.headers.has("Access-Control-Allow-Origin"), false);
    }
    assert.equal(calls.length, 0);
    assert.equal(warn.mock.callCount(), 0);
});

test("identifies missing runtime variables before outbound requests", async (t) => {
    const calls = mock(t);
    const warn = t.mock.method(console, "warn", () => {});
    for (const name of ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_EMAIL_API_TOKEN",
        "CONTACT_EMAIL_FROM", "CONTACT_EMAIL_TO", "TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"]) {
        const response = await send({options: {[name]: undefined}, body: "{}"});
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), {success: false, error: "unavailable"});
        assert.deepEqual(warn.mock.calls.at(-1).arguments, [`[contact] Invalid runtime configuration: ${name} (missing)`]);
    }
    const validConfigurationProbe = await send({body: "{}"});
    assert.equal(validConfigurationProbe.status, 400);
    assert.deepEqual(await validConfigurationProbe.json(), {success: false, error: "invalid_request"});
    assert.equal(warn.mock.callCount(), 6);
    assert.equal(calls.length, 0);
});

test("classifies empty, malformed, unexpected and test values without logging input or making requests", async (t) => {
    const calls = mock(t);
    const warn = t.mock.method(console, "warn", () => {});
    const otherLogs = ["log", "info", "debug", "error"].map((level) => t.mock.method(console, level, () => {}));
    const response = await send({
        options: {
            CLOUDFLARE_ACCOUNT_ID: "account-id-value",
            CLOUDFLARE_EMAIL_API_TOKEN: "  \t ",
            TURNSTILE_SITE_KEY: "site-key-value/invalid",
            TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
            CONTACT_EMAIL_FROM: "unexpected-from@example.test",
            CONTACT_EMAIL_TO: "arthur.eirich.88@gmail.com"
        },
        headers: {"X-Private-Test": "private-header-value"}
    });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {success: false, error: "unavailable"});
    assert.deepEqual(warn.mock.calls.map(({arguments: args}) => args), [
        ["[contact] Invalid runtime configuration: CLOUDFLARE_ACCOUNT_ID (invalid_format)"],
        ["[contact] Invalid runtime configuration: CLOUDFLARE_EMAIL_API_TOKEN (empty)"],
        ["[contact] Invalid runtime configuration: TURNSTILE_SITE_KEY (invalid_format)"],
        ["[contact] Invalid runtime configuration: TURNSTILE_SECRET_KEY (prohibited_test_credentials)"],
        ["[contact] Invalid runtime configuration: CONTACT_EMAIL_FROM (unexpected_value)"],
        ["[contact] Invalid runtime configuration: CONTACT_EMAIL_TO (unexpected_value)"]
    ]);
    assert(otherLogs.every((entry) => entry.mock.callCount() === 0));
    assert.equal(calls.length, 0);
});

test("rejects invalid destinations and test site keys with safe reasons", async (t) => {
    const calls = mock(t);
    const warn = t.mock.method(console, "warn", () => {});
    for (const [name, value, reason] of [
        ["CONTACT_EMAIL_TO", "", "empty"],
        ["CONTACT_EMAIL_TO", "not-an-address", "invalid_format"],
        ["CONTACT_EMAIL_TO", "info@eiricha.com", "unexpected_value"],
        ["CONTACT_EMAIL_TO", "kontakt@eiricha.com ", "invalid_format"],
        ["CONTACT_EMAIL_TO", "kontakt@eiricha.com,copy@example.test", "invalid_format"],
        ["TURNSTILE_SITE_KEY", "1x00000000000000000000AA", "prohibited_test_credentials"],
        ["TURNSTILE_SECRET_KEY", "", "empty"]
    ]) {
        const response = await send({options: {[name]: value}});
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), {success: false, error: "unavailable"});
        assert.deepEqual(warn.mock.calls.at(-1).arguments, [`[contact] Invalid runtime configuration: ${name} (${reason})`]);
    }
    assert.equal(warn.mock.callCount(), 7);
    assert.equal(calls.length, 0);
});

test("does not report acceptance when Email Sending returns only the legacy recipient", async (t) => {
    const calls = mock(t, {email: () => Response.json({
        success: true, result: {message_id: "mock-id", delivered: ["arthur.eirich.88@gmail.com"]}
    })});
    const response = await send();
    assert.equal(response.status, 502);
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(calls[1].request.body).to, recipient);
});

test("rejects malformed, injected, oversized and unexpected form input", async (t) => {
    const calls = mock(t);
    for (const data of [
        {...valid, attachments: []}, {...valid, from: "fake@example.test"},
        {...valid, to: recipient}, {...valid, recipient},
        {...valid, language: "fr"}, {...valid, service: "<script>"}, {...valid, service: "__proto__"},
        {...valid, contact: "reply@example.test\r\nBcc: evil@example.test"},
        {...valid, contact: "Doe <reply@example.test>"}, {...valid, contact: "a..b@example.test"},
        {...valid, name: "Example\nCc: extra@example.test"}, {...valid, name: " "},
        {...valid, token: ""}, {...valid, token: "t".repeat(2049)},
        {...valid, message: "x".repeat(3001)}, {...valid, message: "x\u0000"},
        {...valid, privacy: "no"}, {...valid, honeypot: "bot"}, [], null
    ]) {
        assert.equal((await send({body: JSON.stringify(data)})).status, 400);
    }
    assert.equal((await send({body: "{"})).status, 400);
    assert.equal((await send({headers: {"Content-Length": "16385"}})).status, 413);
    assert.equal((await send({body: new ReadableStream({
        start(controller) {
            controller.enqueue(new Uint8Array(10_000));
            controller.enqueue(new Uint8Array(6_500));
            controller.close();
        }
    })})).status, 413);
    assert.equal(calls.length, 0);
});

test("validates Turnstile hostname, action and token before delivery", async (t) => {
    let verification;
    const calls = mock(t, {verify: () => verification});
    for (const [result, status] of [
        [Response.json({success: false, "error-codes": ["timeout-or-duplicate"]}), 400],
        [Response.json({success: true, hostname: "preview.pages.dev", action: "contact"}), 400],
        [Response.json({success: true, hostname: "eiricha.com", action: "other"}), 400],
        [Response.json({success: false, "error-codes": ["internal-error"]}), 503],
        [new Response("", {status: 503}), 503]
    ]) {
        verification = result;
        assert.equal((await send()).status, status);
    }
    assert.equal(calls.length, 5);
    assert(calls.every(({request}) => request.body.get("response") === valid.token && !request.body.has("remoteip")));
});

test("sends plain text to a fixed verified recipient and reports queued acceptance", async (t) => {
    const messages = ["log", "warn", "error"].map((level) => t.mock.method(console, level, () => {}));
    const calls = mock(t);
    const response = await send({body: JSON.stringify({...valid, message: "<script>alert(1)</script>\nHelp"})});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {success: true});
    const {request} = calls[1];
    assert.equal(request.redirect, "manual");
    assert.equal(request.headers.Authorization, "Bearer mock-api-token");
    assert.deepEqual(JSON.parse(request.body), {
        from: {address: "anfragen@eiricha.com", name: "Eirich IT-Service"},
        to: recipient, subject: "New customer enquiry | Wi-Fi", reply_to: "reply@example.test",
        text: "Name: Example\nContact: reply@example.test\nService: Wi-Fi\nLanguage: EN\n\n<script>alert(1)</script>\nHelp"
    });
    assert(messages.every((entry) => entry.mock.callCount() === 0));
});

test("preserves phone-only enquiries and uses a German subject without Reply-To", async (t) => {
    const calls = mock(t, {email: () => Response.json({
        success: true, result: {message_id: "mock-id", delivered: [recipient]}
    })});
    assert.equal((await send({body: JSON.stringify({
        ...valid, contact: "+41 (0)76 123 45 67", language: "de", service: "other"
    })})).status, 200);
    const data = JSON.parse(calls[1].request.body);
    assert.equal(data.to, recipient);
    assert.equal(data.reply_to, undefined);
    assert.equal(data.subject, "Neue Kundenanfrage | Sonstiges");
    assert.match(data.text, /Kontakt: \+41/);
});

test("does not resend when delivery is ambiguous or rejected", async (t) => {
    let attempts = 0;
    mock(t, {email() {
        attempts++;
        if (attempts === 1) throw new Error("connection lost after submission");
        if (attempts === 2) return new Response("provider details", {status: 500});
        return Response.json({
            success: true, result: {message_id: "mock-id", suppressed_recipients: [recipient]}
        });
    }});
    for (let i = 1; i <= 3; i++) {
        const response = await send();
        assert.equal(response.status, 502);
        assert.deepEqual(await response.json(), {success: false, error: "delivery_unconfirmed"});
        assert.equal(attempts, i);
    }
});

test("relies on single-use Turnstile verification to reject a repeated token", async (t) => {
    let consumed = false;
    const calls = mock(t, {verify() {
        if (consumed) return Response.json({success: false, "error-codes": ["timeout-or-duplicate"]});
        consumed = true;
        return Response.json({success: true, hostname: "eiricha.com", action: "contact"});
    }});
    const responses = await Promise.all([send(), send()]);
    assert.deepEqual(responses.map(({status}) => status).sort(), [200, 400]);
    assert.equal(calls.filter(({url}) => url.startsWith("https://api.cloudflare.com/")).length, 1);
});

test("rejects redirects from both providers before reading bodies", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    let target;
    let response;
    const calls = mock(t, {
        verify: () => target === "turnstile" ? response
            : Response.json({success: true, hostname: "eiricha.com", action: "contact"}),
        email: () => response
    });
    for (const [provider, expectedStatus, error, count] of [
        ["turnstile", 503, "verification_unavailable", 1],
        ["email_sending", 502, "delivery_unconfirmed", 2]
    ]) {
        target = provider;
        for (const status of [301, 302, 303, 307, 308]) {
            calls.length = 0;
            response = new Response("sensitive response content", {status, headers: {
                Location: "https://redirect.invalid/private-location"
            }});
            const actual = await send();
            assert.equal(actual.status, expectedStatus);
            assert.deepEqual(await actual.json(), {success: false, error});
            assert.equal(response.bodyUsed, false);
            assert.equal(calls.length, count);
            assert(calls.every(({request}) => request.redirect === "manual"));
            assert.deepEqual(warnings.mock.calls.at(-1).arguments, [
                `[contact] ${provider}: unexpected_redirect (${status})`
            ]);
        }
    }
});

test("logs only predefined transport and response failures for either provider", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    let target;
    let failure;
    let abort;
    const timeouts = t.mock.method(AbortSignal, "timeout", () => {
        abort = new AbortController();
        return abort.signal;
    });
    const calls = mock(t, {
        verify: () => target === "turnstile" ? failure()
            : Response.json({success: true, hostname: "eiricha.com", action: "contact"}),
        email: () => failure()
    });
    for (const [provider, status, error, durations] of [
        ["turnstile", 503, "verification_unavailable", [8000]],
        ["email_sending", 502, "delivery_unconfirmed", [8000, 12000]]
    ]) {
        target = provider;
        for (const [reason, action, parsedInvalid] of [
            ["network_failure", () => { throw new Error("private network error"); }],
            ["timeout", () => { abort.abort(); throw new Error("private timeout error"); }],
            ["http_failure (418)", () => new Response("private non-success body", {status: 418})],
            ["invalid_provider_response", () => new Response("private invalid JSON")],
            ["invalid_provider_response", () => Response.json({unexpected: "private field"}), true]
        ]) {
            calls.length = 0;
            timeouts.mock.resetCalls();
            failure = action;
            const warningCount = warnings.mock.callCount();
            const actual = await send();
            // A parsed, structurally invalid Siteverify reply continues to fail verification with HTTP 400.
            const invalidSiteverifyObject = provider === "turnstile" && parsedInvalid;
            assert.equal(actual.status, invalidSiteverifyObject ? 400 : status);
            assert.deepEqual(await actual.json(), {success: false, error: invalidSiteverifyObject ? "verification" : error});
            assert.equal(calls.length, durations.length);
            assert.deepEqual(timeouts.mock.calls.map(({arguments: args}) => args[0]), durations);
            assert.deepEqual(warnings.mock.calls.slice(warningCount).map(({arguments: args}) => args), [
                [`[contact] ${provider}: ${reason}`]
            ]);
        }
    }
});

test("logs only recognized Siteverify codes and never sends after rejection", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    const calls = mock(t, {verify: () => Response.json({
        success: false, "error-codes": ["invalid-input-response", "unapproved value", "internal-error"]
    })});
    const response = await send();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {success: false, error: "verification_unavailable"});
    assert.equal(calls.length, 1);
    assert.deepEqual(warnings.mock.calls.map(({arguments: args}) => args), [
        ["[contact] turnstile: siteverify_error (internal-error)"],
        ["[contact] turnstile: siteverify_error (invalid-input-response)"]
    ]);
});

const notificationRecipient = "arthur.eirich.88@gmail.com";
const notificationOptions = {CONTACT_NOTIFICATION_ENABLED: "true", CONTACT_NOTIFICATION_TO: notificationRecipient};

test("queues exactly one static notification with the bound Pages context after STRATO acceptance", async (t) => {
    const tasks = [];
    const pendingPrimary = Promise.withResolvers();
    const pendingNotification = Promise.withResolvers();
    const primaryStarted = Promise.withResolvers();
    let emails = 0;
    const calls = mock(t, {email: () => {
        if (++emails !== 1) return pendingNotification.promise;
        primaryStarted.resolve();
        return pendingPrimary.promise;
    }});
    const responsePromise = send({options: notificationOptions, waitUntil(task) {
        assert.equal(this.env.CONTACT_NOTIFICATION_ENABLED, "true");
        assert.equal(this.request.method, "POST");
        tasks.push(task);
    }});
    // Hold the primary response until the request has reached Email Sending.
    await Promise.race([
        primaryStarted.promise,
        responsePromise.then(() => assert.fail("Contact responded without attempting primary delivery"))
    ]);
    assert.equal(tasks.length, 0);
    pendingPrimary.resolve(Response.json({
        success: true, result: {message_id: "primary-id", queued: [recipient]}
    }));
    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {success: true});
    assert.equal(tasks.length, 1);
    assert.equal(calls.length, 3);
    const primary = JSON.parse(calls[1].request.body);
    assert.equal(primary.to, recipient);
    assert.equal(primary.reply_to, valid.contact);
    const notice = calls[2].request;
    assert.equal(notice.redirect, "manual");
    assert.deepEqual(JSON.parse(notice.body), {
        from: {address: "anfragen@eiricha.com", name: "Eirich IT-Service"},
        to: notificationRecipient,
        subject: "🔔 Neue Kundenanfrage – Eirich IT-Service",
        text: `Eine neue Kundenanfrage wurde über das Kontaktformular auf eiricha.com angenommen.

Die vollständige Anfrage findest du in deinem Geschäftspostfach:

kontakt@eiricha.com

STRATO Webmail öffnen:
https://webmail.strato.de/`
    });
    pendingNotification.resolve(Response.json({
        success: true, result: {message_id: "notification-id", delivered: [notificationRecipient]}
    }));
    await tasks[0];
    assert.equal(emails, 2);
});

test("invalid or disabled notification settings do not interfere with the primary enquiry", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    const calls = mock(t);
    for (const [options, expectWarning] of [
        [{}, false],
        [{...notificationOptions, CONTACT_NOTIFICATION_ENABLED: "false"}, false],
        [{CONTACT_NOTIFICATION_ENABLED: "true"}, true],
        [{...notificationOptions, CONTACT_NOTIFICATION_TO: recipient}, true],
        [{...notificationOptions, CONTACT_NOTIFICATION_TO: notificationRecipient + " "}, true]
    ]) {
        calls.length = 0;
        warnings.mock.resetCalls();
        const waitUntil = t.mock.fn();
        assert.equal((await send({options, waitUntil})).status, 200);
        assert.equal(waitUntil.mock.callCount(), 0);
        assert.equal(calls.length, 2);
        assert.equal(JSON.parse(calls[1].request.body).to, recipient);
        assert.deepEqual(warnings.mock.calls.map(({arguments: args}) => args),
            expectWarning ? [["[contact] email_notification: invalid_configuration"]] : []);
    }
});

test("invalid, blocked or unconfirmed primary submissions never schedule notifications", async (t) => {
    t.mock.method(console, "warn", () => {});
    let turnstileAccepted = true;
    let emailReply = () => new Response("private provider body", {status: 502});
    const calls = mock(t, {
        verify: () => turnstileAccepted ? Response.json({success: true, hostname: "eiricha.com", action: "contact"})
            : Response.json({success: false, "error-codes": ["invalid-input-response"]}),
        email: () => emailReply()
    });
    const waitUntil = t.mock.fn();
    const submit = (params = {}) => send({options: notificationOptions, waitUntil, ...params});
    assert.equal((await submit({body: JSON.stringify({...valid, CONTACT_NOTIFICATION_TO: notificationRecipient})})).status, 400);
    assert.equal((await submit({url: "https://preview.pages.dev/api/contact"})).status, 404);
    assert.equal((await submit({options: {...notificationOptions, CONTACT_BACKEND_ENABLED: "false"}})).status, 404);
    assert.equal(calls.length, 0);

    turnstileAccepted = false;
    assert.equal((await submit()).status, 400);
    assert.equal(calls.length, 1);

    turnstileAccepted = true;
    assert.equal((await submit()).status, 502);
    emailReply = () => Response.json({success: true, result: {message_id: "wrong-destination", queued: [notificationRecipient]}});
    assert.equal((await submit()).status, 502);
    assert.equal(calls.length, 5);
    assert.equal(waitUntil.mock.callCount(), 0);
});

test("notification failures and exceptions preserve primary success without retries", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    let failure;
    let abort;
    const timeouts = t.mock.method(AbortSignal, "timeout", () => {
        abort = new AbortController();
        return abort.signal;
    });
    let emailAttempts = 0;
    const calls = mock(t, {email: () => ++emailAttempts % 2 === 1
        ? Response.json({success: true, result: {message_id: "primary-id", delivered: [recipient]}})
        : failure()});
    for (const [reason, action] of [
        ["network_failure", () => { throw new Error("private network error"); }],
        ["timeout", () => { abort.abort(); throw new Error("private timeout error"); }],
        ["unexpected_redirect (302)", () => new Response("private body", {
            status: 302, headers: {Location: "https://redirect.invalid/private"}
        })],
        ["http_failure (500)", () => new Response("private body", {status: 500})],
        ["invalid_provider_response", () => new Response("private invalid JSON")],
        ["provider_rejected", () => Response.json({
            success: true, result: {message_id: "notification-id", suppressed_recipients: [notificationRecipient]}
        })]
    ]) {
        const tasks = [];
        calls.length = 0;
        warnings.mock.resetCalls();
        timeouts.mock.resetCalls();
        failure = action;
        const response = await send({options: notificationOptions, waitUntil(task) { tasks.push(task); }});
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {success: true});
        assert.equal(tasks.length, 1);
        await tasks[0];
        assert.equal(calls.length, 3);
        assert.deepEqual(timeouts.mock.calls.map(({arguments: args}) => args[0]), [8000, 12000, 12000]);
        assert.deepEqual(warnings.mock.calls.map(({arguments: args}) => args), [
            [`[contact] email_notification: ${reason}`]
        ]);
    }
});

test("a failed waitUntil registration preserves success and does not start an untracked send", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {});
    const calls = mock(t);
    const response = await send({options: notificationOptions, waitUntil() {
        throw new Error("private scheduling failure");
    }});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {success: true});
    assert.equal(calls.length, 2);
    assert.deepEqual(warnings.mock.calls.map(({arguments: args}) => args), [
        ["[contact] email_notification: scheduling_failure"]
    ]);
});
