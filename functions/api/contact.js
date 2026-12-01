import {productionOrigin, services} from "../../analytics-schema.mjs";

const sender = "anfragen@eiricha.com";
const approvedRecipient = "kontakt@eiricha.com";
const approvedNotificationRecipient = "arthur.eirich.88@gmail.com";
const notification = {
    from: {address: sender, name: "Eirich IT-Service"},
    to: approvedNotificationRecipient,
    subject: "🔔 Neue Kundenanfrage – Eirich IT-Service",
    text: "Eine neue Kundenanfrage wurde über das Kontaktformular auf eiricha.com angenommen.\n\n" +
        "Die vollständige Anfrage findest du in deinem Geschäftspostfach:\n\n" +
        "kontakt@eiricha.com\n\n" +
        "STRATO Webmail öffnen:\nhttps://webmail.strato.de/"
};
const action = "contact";
const maxBytes = 16_384;
const fields = ["name", "contact", "service", "message", "language", "privacy", "honeypot", "token"];
const emailPattern = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const singleLine = /^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/u;
const topics = {
    de: {pc: "PC & Windows", mac: "Mac & Apple", wifi: "WLAN", mobile: "Smartphone & Tablet",
        backup: "Datensicherung", printer: "Drucker & Scanner", seniors: "Hilfe für Senioren",
        web: "Webseiten", software: "Individualsoftware", other: "Sonstiges", "": "Ohne Thema"},
    en: {pc: "PC & Windows", mac: "Mac & Apple", wifi: "Wi-Fi", mobile: "Mobile & tablet",
        backup: "Data backup", printer: "Printers & scanners", seniors: "Help for seniors",
        web: "Websites", software: "Custom software", other: "Other", "": "Unspecified"}
};

function reply(status, error, headers) {
    return Response.json(error ? {success: false, error} : {success: true}, {
        status, headers: {"Cache-Control": "no-store", ...headers}
    });
}

async function readBody(request) {
    const reader = request.body?.getReader();
    if (!reader) return {};
    const bytes = new Uint8Array(maxBytes);
    let size = 0;
    try {
        for (;;) {
            const {value, done} = await reader.read();
            if (done) break;
            if (size + value.byteLength > maxBytes) {
                void reader.cancel().catch(() => {});
                return {oversized: true};
            }
            bytes.set(value, size);
            size += value.byteLength;
        }
        return {data: JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(0, size)))};
    } finally {
        reader.releaseLock();
    }
}

function validate(data) {
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        Object.keys(data).length !== fields.length ||
        !fields.every((field) => Object.hasOwn(data, field) && typeof data[field] === "string")) return null;
    const {language, privacy, honeypot, service, token} = data;
    if ((language !== "de" && language !== "en") || privacy !== "yes" || honeypot !== "" ||
        (!services.has(service) && service !== "other")) return null;
    const {name, contact, message} = data;
    if (name.length > 100 || contact.length > 100 || message.length > 3000 ||
        !singleLine.test(name) || !singleLine.test(contact) ||
        !name.trim() || !message.trim() ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(message)) return null;
    const address = contact.trim();
    const isEmail = emailPattern.test(address) && !address.startsWith(".") &&
        !address.includes("..") && !address.includes(".@") && address.indexOf("@") <= 64;
    const digits = address.replace(/\D/g, "");
    const isPhone = /^\+?[\d ()/.-]+$/.test(address) && digits.length >= 7 && digits.length <= 20;
    if (!isEmail && !isPhone) return null;
    return {
        name: name.trim(), contact: address, message: message.trim(), service, language,
        email: isEmail ? address : "", token
    };
}

const siteverifyUnavailableCodes = ["internal-error", "missing-input-secret", "invalid-input-secret"];
const siteverifyRejectedCodes = ["missing-input-response", "invalid-input-response", "bad-request", "timeout-or-duplicate"];

function warnProvider(provider, reason, detail) {
    const suffix = detail === undefined ? "" : ` (${detail})`;
    console.warn(`[contact] ${provider}: ${reason}${suffix}`);
}

async function requestProvider(provider, url, options, timeout) {
    const signal = AbortSignal.timeout(timeout);
    let body;
    try {
        // Pages compatibility dates before 2026-12-22 may not support redirect: "error".
        const response = await fetch(url, {...options, signal, redirect: "manual"});
        if (!response.ok) {
            const redirected = response.status >= 300 && response.status < 400;
            warnProvider(provider, redirected ? "unexpected_redirect" : "http_failure", response.status);
            return undefined;
        }
        body = await response.text();
    } catch {
        warnProvider(provider, signal.aborted ? "timeout" : "network_failure");
        return undefined;
    }
    try {
        return JSON.parse(body);
    } catch {
        warnProvider(provider, "invalid_provider_response");
        return undefined;
    }
}

async function verify(token, secret) {
    if (!token || token.length > 2048 || !singleLine.test(token)) return false;
    const result = await requestProvider("turnstile", "https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: new URLSearchParams({secret, response: token})
    }, 8000);
    if (result === undefined) throw new Error("Turnstile unavailable");

    const codes = result?.["error-codes"];
    if (codes != null && !Array.isArray(codes)) {
        warnProvider("turnstile", "invalid_provider_response");
        throw new Error("Turnstile unavailable");
    }
    // Only log values drawn from the fixed allowlist, never values copied from Siteverify.
    const recognized = [...siteverifyUnavailableCodes, ...siteverifyRejectedCodes]
        .filter((code) => codes?.includes(code));
    for (const code of recognized) warnProvider("turnstile", "siteverify_error", code);
    if (siteverifyUnavailableCodes.some((code) => recognized.includes(code))) throw new Error("Turnstile unavailable");

    if (result?.success === true && result.hostname === "eiricha.com" && result.action === action) return true;
    if (result?.success !== false || !recognized.length) warnProvider("turnstile", "invalid_provider_response");
    return false;
}

async function deliver(form, env, recipient) {
    const topic = topics[form.language][form.service];
    const english = form.language === "en";
    const data = {
        from: {address: sender, name: "Eirich IT-Service"},
        to: recipient,
        subject: (english ? "New customer enquiry | " : "Neue Kundenanfrage | ") + topic,
        text: [
            `Name: ${form.name}`,
            `${english ? "Contact" : "Kontakt"}: ${form.contact}`,
            `${english ? "Service" : "Dienstleistung"}: ${topic}`,
            `${english ? "Language" : "Sprache"}: ${form.language.toUpperCase()}`,
            "", form.message
        ].join("\n")
    };
    if (form.email) data.reply_to = form.email;
    return sendEmail(env, data, "email_sending");
}

async function sendEmail(env, data, provider) {
    const response = await requestProvider(
        provider,
        `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/email/sending/send`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${env.CLOUDFLARE_EMAIL_API_TOKEN}`,
                "Content-Type": "application/json"
            },
            body: JSON.stringify(data)
        },
        12000
    );
    if (response === undefined) return false;
    const {success, result} = response ?? {};
    const acceptedDestinations = [result?.delivered, result?.queued].filter(Array.isArray);
    if (success === true && Boolean(result?.message_id) &&
        acceptedDestinations.some((addresses) => addresses.includes(data.to))) return true;
    const rejected = success === false || (success === true && Boolean(result?.message_id) &&
        [result.delivered, result.queued, result.permanent_bounces, result.suppressed_recipients].some(Array.isArray));
    warnProvider(provider, rejected ? "provider_rejected" : "invalid_provider_response");
    return false;
}

function scheduleNotification(context) {
    const {env} = context;
    if (env.CONTACT_NOTIFICATION_ENABLED !== "true") return;
    if (env.CONTACT_NOTIFICATION_TO !== approvedNotificationRecipient) {
        warnProvider("email_notification", "invalid_configuration");
        return;
    }
    // Start only after the platform takes ownership of the background promise.
    let registered = false;
    const task = Promise.resolve()
        .then(() => {
            if (registered) return sendEmail(env, notification, "email_notification");
        })
        .catch(() => warnProvider("email_notification", "task_failure"));
    try {
        context.waitUntil(task);
        registered = true;
    } catch {
        warnProvider("email_notification", "scheduling_failure");
    }
}

const testCredential = /^[123]x0{8}/;
const configurationChecks = {
    CLOUDFLARE_ACCOUNT_ID: (value) => /^[a-f\d]{32}$/i.test(value) ? null : "invalid_format",
    CLOUDFLARE_EMAIL_API_TOKEN: () => null,
    TURNSTILE_SITE_KEY: (value) => {
        if (!/^[a-zA-Z0-9_-]{10,100}$/.test(value)) return "invalid_format";
        return testCredential.test(value) ? "prohibited_test_credentials" : null;
    },
    TURNSTILE_SECRET_KEY: (value) => testCredential.test(value) ? "prohibited_test_credentials" : null,
    CONTACT_EMAIL_FROM: (value) => addressError(value, sender),
    CONTACT_EMAIL_TO: (value) => addressError(value, approvedRecipient)
};

function addressError(value, expected) {
    if (value === expected) return null;
    return emailPattern.test(value) ? "unexpected_value" : "invalid_format";
}

function hasValidConfiguration(env) {
    let valid = true;
    for (const [name, check] of Object.entries(configurationChecks)) {
        const value = env[name];
        let reason;
        if (value == null) reason = "missing";
        else if (typeof value !== "string") reason = "invalid_format";
        else if (!value.trim()) reason = "empty";
        else reason = check(value);
        if (reason) {
            console.warn(`[contact] Invalid runtime configuration: ${name} (${reason})`);
            valid = false;
        }
    }
    return valid;
}

export async function onRequest(context) {
    const {request, env} = context;
    const url = new URL(request.url);
    if (url.origin !== productionOrigin || url.pathname !== "/api/contact" || url.search ||
        env.CONTACT_BACKEND_ENABLED !== "true" || (env.CF_PAGES_BRANCH && env.CF_PAGES_BRANCH !== "main")) {
        return reply(404, "not_found");
    }
    if (request.method !== "POST") return reply(405, "method", {Allow: "POST"});
    if (request.headers.get("Origin") !== productionOrigin ||
        ![null, "same-origin"].includes(request.headers.get("Sec-Fetch-Site"))) return reply(403, "origin");
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("Content-Type") ?? "")) {
        return reply(415, "content_type");
    }
    const length = request.headers.get("Content-Length");
    if (length !== null && !/^\d+$/.test(length)) return reply(400, "invalid_request");
    if (length !== null && Number(length) > maxBytes) return reply(413, "too_large");
    if (!hasValidConfiguration(env)) return reply(503, "unavailable");

    let form;
    try {
        const body = await readBody(request);
        if (body.oversized) return reply(413, "too_large");
        form = validate(body.data);
    } catch {
        return reply(400, "invalid_request");
    }
    if (!form) return reply(400, "invalid_request");

    try {
        if (!await verify(form.token, env.TURNSTILE_SECRET_KEY)) return reply(400, "verification");
    } catch {
        return reply(503, "verification_unavailable");
    }
    try {
        if (await deliver(form, env, env.CONTACT_EMAIL_TO)) {
            scheduleNotification(context);
            return reply(200);
        }
    } catch {
        // The provider may already have accepted the message. Never retry here.
    }
    return reply(502, "delivery_unconfirmed");
}
