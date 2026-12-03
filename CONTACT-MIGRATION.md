# Migrate the contact form to Cloudflare Email Sending

The default build retains FormSubmit as an independent rollback option. The owner confirmed first-party production delivery for German and English email enquiries and a German phone-only enquiry on 1 December 2026. The first-party endpoint and bilingual form are switched together only in a new production build with `CONTACT_BACKEND_ENABLED=true`. The flag is independent of consent and the conversion-analytics flag. Contact works with analytics rejected. There is no automatic provider fallback or delivery retry.

## What the platform supports

[Cloudflare’s announcement](https://developers.cloudflare.com/changelog/post/2026-11-24-email-sending-workers-free/) and [current pricing](https://developers.cloudflare.com/email-service/platform/pricing/) describe outbound sending on Workers Free to verified destination addresses in the same Cloudflare account. The pricing table lists free, unlimited sends to those addresses, subject to platform throttling and anti-abuse controls. Sending to unverified destinations requires Workers Paid. The first-party backend uses the verified STRATO mailbox `kontakt@eiricha.com` and sends no automatic replies.

The [Pages Functions binding list](https://developers.cloudflare.com/pages/functions/bindings/) does not list the native `send_email` binding. The [send binding configuration](https://developers.cloudflare.com/email-service/configuration/send-bindings/) and [Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) document it for Workers. Native availability in this project's Pages account was not verified. Keep the existing Python Pages build and use the documented [Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/) from the Function. There is no `EMAIL` binding to configure for this implementation.

## Owner-verified infrastructure

- The owner confirmed Cloudflare Email Sending on Workers Free accepts the verified destination `kontakt@eiricha.com` and the sender `anfragen@eiricha.com`. A real REST request returned HTTP 200 and `success: true`, arrived in the STRATO inbox, and preserved Reply-To. The owner also confirmed Cloudflare sending passed SPF, DKIM and DMARC in previous tests.
- STRATO inbound and outbound mail worked. STRATO outbound SPF and DMARC passed, and the STRATO DKIM DNS records resolve. Verify a test message's headers for an actual outbound STRATO DKIM signature and pass result. Published records alone do not establish signing. The reported DMARC policy remains `p=reject`.
- The production Turnstile widget and existing credentials are configured per the owner. Keep STRATO apex MX records, existing mail authentication records and the current DMARC policy unchanged. Inbound Cloudflare Email Routing is outside this migration.
- STRATO GmbH, Otto-Ostrowski-Straße 7, 10249 Berlin, Germany, provides the mailbox. The owner confirmed the STRATO processing agreement (AVV), version 3.6, concluded on 1 April 2025. Annex 1 covers email, contacts and log files. Processing generally takes place within the EU/EEA, subject to permitted international transfers under section 4.3. The provider's deadlines are at most 30 days after contract termination for email service data and six months after creation for log files. These deadlines do not set the controller's enquiry retention period.

## Prepare production variables while leaving FormSubmit active

1. In **Compute → Email Service → Email Sending**, confirm that `anfragen@eiricha.com` remains an eligible sender and `kontakt@eiricha.com` remains a verified destination in the same account. The existing REST token should have only the [required account Email Sending permission](https://developers.cloudflare.com/api/resources/email_sending/methods/send/). The function enforces the configured sender and recipient server-side. A validated submitter email becomes Reply-To. Phone-only enquiries omit Reply-To.
2. Verify that the existing [Managed Turnstile widget](https://developers.cloudflare.com/turnstile/get-started/) uses `eiricha.com` and that the form's `contact` action matches [Siteverify](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/) validation. Automated checks mock Turnstile and delivery.
3. In **Workers & Pages → eirich-it-services → Settings → Variables and Secrets**, prepare the following in **Production only**. Keep the activation flag unset at this stage and leave all of these out of Preview. Cloudflare branch previews show the form with delivery disabled and use neither provider.

| Name | Type | Value and use |
| --- | --- | --- |
| `CONTACT_BACKEND_ENABLED` | Build and runtime variable | Unset initially. Set exactly `true` only for an approved cutover. |
| `TURNSTILE_SITE_KEY` | Public build and runtime variable | The production widget's public site key. It is staged only in the two contact pages. |
| `TURNSTILE_SECRET_KEY` | Runtime secret | Secret paired with the production site key. |
| `CLOUDFLARE_ACCOUNT_ID` | Runtime variable | Account that owns Email Sending. |
| `CLOUDFLARE_EMAIL_API_TOKEN` | Runtime secret | Restricted Email Sending token. |
| `CONTACT_EMAIL_FROM` | Runtime variable | Exactly `anfragen@eiricha.com`. The backend rejects any other sender. |
| `CONTACT_EMAIL_TO` | Runtime variable | Exactly `kontakt@eiricha.com`. Missing or unapproved values return HTTP 503 before verification or sending. |

Keep the existing `ANALYTICS` binding and analytics settings independent. Leave `CONVERSION_ANALYTICS_ENABLED` and `WEB_ANALYTICS_BEACON_TOKEN` unset as part of this migration. `/api/contact` returns 404 when disabled or accessed through a preview hostname. A missing public key blocks the enabled build. Incomplete runtime configuration prevents delivery.

## Diagnose HTTP 503 with Pages Functions live logs

HTTP 503 with `{"success":false,"error":"unavailable"}` means the contact Function rejected its runtime configuration before reading the form or calling either provider. The build can stage the contact form and its public Turnstile site key successfully even when the running deployment is missing a binding. Check **Production** rather than **Preview**, and check the exact deployment serving `eiricha.com`. Settings visible in the dashboard can differ from the bindings applied when that deployment was built. Cloudflare requires secrets to be set before a deployment can use them. The app reports runtime configuration errors only in deployments containing these diagnostics. [Pages Functions variables and secrets](https://developers.cloudflare.com/pages/functions/bindings/#environment-variables)

1. In Cloudflare, open **Workers & Pages → eirich-it-services → Deployments**, select the active Production deployment, then open **View details → Functions** and start the live stream. Alternatively, use `npx wrangler pages deployment tail <deployment-id-or-url> --project-name eirich-it-services` with access to that project. [Cloudflare Pages debugging and logging](https://developers.cloudflare.com/pages/functions/debugging-and-logging/)
2. With the stream open, run this probe. It contains no customer data or Turnstile token.

   ```sh
   curl -i https://eiricha.com/api/contact \
     -H 'Origin: https://eiricha.com' \
     -H 'Content-Type: application/json' \
     --data '{}'
   ```

   The same 503 still indicates a configuration problem. Once the bindings pass validation, this probe returns HTTP 400 with `invalid_request`. The empty object never reaches Turnstile or Email Sending.
3. Look for `[contact] Invalid runtime configuration: CONTACT_EMAIL_TO (missing)` or other messages with that prefix. Each failing binding gets one warning per request. `missing` means absent at runtime. `empty` includes whitespace-only values. `invalid_format` indicates a malformed value for that binding. `unexpected_value` indicates a well-formed address other than the approved one. `prohibited_test_credentials` means the production guard recognized a Turnstile test credential. Check the corresponding Production variable or secret entry. The app messages include only binding names and these reason codes. Share those specific messages instead of a full log stream.

## Verify provider fetch compatibility

The production Pages compatibility date is `2026-11-24`. A local workerd test at that date, with no compatibility flags, reproduces a `TypeError` when `fetch()` uses `redirect: "error"`. The request fails before it reaches the outbound transport. Cloudflare documents support through the `fetch_redirect_error` flag or compatibility dates from `2026-12-22`. The contact Function uses `redirect: "manual"` for Siteverify and Email Sending and rejects every non-success HTTP status before reading the response. Redirects are never followed. This fix requires no change to the Pages compatibility date or flags. [Cloudflare changelog](https://developers.cloudflare.com/changelog/post/2026-11-28-fetch-redirect-error/) · [Compatibility flags](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)

After an approved release, tail the active production deployment and run the empty-object probe above. A 400 `invalid_request` confirms the runtime configuration guard passed. To test Siteverify without sending mail, use the same URL and headers with the following synthetic JSON. The deliberately invalid nonempty token should return HTTP 400 with `verification` and log only the approved `invalid-input-response` code. A failed Siteverify check prevents Email Sending.

```json
{"name":"Synthetic smoke test","contact":"noreply@example.test","service":"","message":"Siteverify probe","language":"en","privacy":"yes","honeypot":"","token":"deliberately-invalid-siteverify-token"}
```

Next, complete Turnstile and submit one controlled enquiry from the live form. Expect HTTP 200 with `success: true`, then verify the message in STRATO. If the request returns 503 `verification_unavailable` or 502 `delivery_unconfirmed`, inspect the corresponding `turnstile` or `email_sending` warning. Warnings use fixed reason codes for network failures, timeouts, redirects, non-success status, invalid responses and provider rejections. Only numeric statuses and allowlisted Siteverify codes are included as details. For an ambiguous Email Sending failure, check Activity Log and the inbox before any manual resubmission.

## Verification, rollout and rollback

1. Review the bilingual contact disclosures, the Email Service logging settings, and the unresolved items below. Turn off Email preview for this domain if content in Activity Log is unnecessary. Make sure Pages, Workers and external log configuration do not capture request bodies, credentials or the Turnstile token.
2. Use the owner-confirmed REST delivery as the baseline before activating the form. If credentials or routing have changed, repeat the controlled send from `anfragen@eiricha.com` to the verified STRATO mailbox and verify the message ID, Activity Log delivery status, inbox placement, authentication results and Reply-To. Update STRATO filters if needed. Keep the legacy Gmail inbox and its FormSubmit filters in place for rollback.
3. For the approved canary, confirm both address variables are present, set `CONTACT_BACKEND_ENABLED=true` in Production, redeploy the approved main commit and immediately test both form languages on the canonical host. Confirm service preselection, an actual Turnstile challenge and same-origin POST, and one email for each controlled submission. Test with analytics rejected. Check the actual STRATO inbox, sender, language, topic, body and Reply-To. Include a phone-only test. The UI confirms provider acceptance (delivered or queued), which can precede inbox arrival. Confirm the previous working FormSubmit deployment is available for rollback.
4. With browser Network tools, block the widget script and verify the contact alternatives remain available. Test an expired token and provider failure in the isolated mock setup. Inputs must remain intact, and retrying an ambiguous send is a manual decision. The browser locks the current submission and the single-use Turnstile token blocks replay; a new valid token can represent a new submission. There is no cross-request enquiry store.
5. If cutover fails, unset the flag and redeploy. Verify both languages restore the existing FormSubmit endpoint and personal Gmail disclosure, while direct email remains `kontakt@eiricha.com`. An urgent rollback can use the previous successful Pages deployment; turn off the runtime flag or block the first-party route if necessary until the rollback is live. Never forward a failed first-party submission automatically to FormSubmit.
6. After successful delivery verification and monitoring, remove the legacy FormSubmit form configuration and current-processing text in a separate approved change. Keep an appropriate legacy retention notice while applicable. Revoke any obsolete configuration only after the rollback window closes.

## Optional Gmail owner notification

Leave notifications disabled until explicitly approved. Verify that both Email Sending recipients are verified in the same Cloudflare account. The owner confirmed `kontakt@eiricha.com` for primary delivery and `arthur.eirich.88@gmail.com` for the optional notice. To enable the notice, set these **Production runtime variables** on the Pages project and use an approved deployment.

| Name | Value |
| --- | --- |
| `CONTACT_NOTIFICATION_ENABLED` | `true` enables notifications. Unset or any other value leaves them disabled. |
| `CONTACT_NOTIFICATION_TO` | Exactly `arthur.eirich.88@gmail.com`. A missing or mismatched value skips the notice while primary delivery continues. |

Keep `CONTACT_EMAIL_FROM=anfragen@eiricha.com` and `CONTACT_EMAIL_TO=kontakt@eiricha.com`. No new secret or binding is needed. Preview stays disabled. This setting is independent of backend activation and both analytics flags.

After Email Sending confirms STRATO acceptance, the Function schedules a separate email with Pages Functions `waitUntil()`. The notice contains only fixed text and the STRATO Webmail link. It carries no enquiry content, customer contact details, attachments or customer Reply-To. Google can process delivery metadata. An accepted notice can still be filtered or fail to arrive in Gmail. Notifications are best effort and a failure leaves the successful primary response intact. The Function never retries either send automatically.

For the approved production smoke test, submit one controlled enquiry. Confirm HTTP 200 and the complete message in STRATO, then look for exactly one generic notice in Gmail. Confirm the fixed German subject and body, absence of customer data and absence of customer Reply-To. If the notice fails, tail the active deployment and look for `[contact] email_notification`. The warnings contain only fixed reason codes and numeric statuses where applicable. Check the inbox, spam and Activity Log before repeating the form test.

To roll back only notices, unset `CONTACT_NOTIFICATION_ENABLED` and deploy the approved configuration. The primary contact backend can remain enabled. FormSubmit is still available via its separate backend rollback procedure. A notice already accepted by Email Sending can still arrive after rollback.

## Abuse and privacy

The documented analytics WAF rule applies to `POST /api/analytics` if deployed. The live rule and account entitlement were not verified here. Do not assume another free WAF rate-limit rule. The contact route uses managed Turnstile, bounded JSON, a honeypot, strict origin checks, single-use tokens and a fixed destination. Monitor contact automation and quotas after activation. If abuse warrants a Cloudflare rule, check available entitlement first. A shared rule that includes both endpoints can share a bucket and affect legitimate traffic, so review the current rule, counters and mitigation behavior before replacing it.

Cloudflare's [Activity Log documentation](https://developers.cloudflare.com/email-service/observability/logs/) confirms delivery and authentication details and says Email preview can expose text, HTML, headers, attachments and raw source for about seven days. New sending domains have preview enabled by default. The dashboard's time-range selector does not establish a guaranteed deletion time for every log. Verify account-specific log retention, access, queue and bounce processing, Cloudflare terms and transfer safeguards, Turnstile processing, and the active WAF configuration and retention of security events. Confirm the controller’s enquiry deletion schedule for the STRATO mailbox and backups and any remaining account-specific transfer details. While FormSubmit remains active, confirm the legacy Gmail account type, retention and transfer safeguards. FormSubmit's [documentation](https://formsubmit.co/documentation) describes 30-day submission retention. Its exact locations, terms and transfer safeguards remain to be confirmed.

## Local checks

Run `node --test .github/scripts/test_analytics.mjs .github/scripts/test_consent.mjs .github/scripts/test_contact.mjs` plus the existing IndexNow tests. For an active-shape staging check with no provider access, run:

```bash
CF_PAGES_BRANCH=main CONTACT_BACKEND_ENABLED=true TURNSTILE_SITE_KEY=isolatedMockSiteKey python3 .github/scripts/build_pages.py
python3 .github/scripts/validate_pages.py
```

This dummy build exercises markup only. Do not deploy it.

The local Workers integration tests run the actual Pages Function in a pinned workerd process at compatibility date `2026-11-24` with no compatibility flags. A mock outbound service handles all subrequests while the runtime's native fetch implementation handles redirect behavior. All bindings and submissions contain test data and no requests can reach the live providers.

```bash
npm ci --ignore-scripts --prefix .github/scripts/workers-deps
node --test .github/scripts/test_contact_workers.mjs
```
