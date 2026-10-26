# Thumbtack owner area

The owner console has a dedicated Thumbtack view at **Growth → Thumbtack**. It stores lead summaries and message previews from inbound Thumbtack webhooks, tracks lead charges separately from refunds and courtesy credits, and links a Thumbtack lead to an AAE booking for completed-job return reporting.

## Data and money boundaries

- Thumbtack events never create or change AAE bookings, Stripe payments, customer messages, dispatch, or Easer payouts.
- Lead price is taken from the lead event when Thumbtack supplies it. Unknown cost remains unknown until the owner records it.
- Thumbtack does not send lead refund/credit webhook events. Verify those in Thumbtack and enter refunds and courtesy credits separately in the owner view.
- Completed-job return is read from the existing AAE finance projection for a linked, completed Thumbtack booking. It shows platform gross after the existing AAE job economics, then subtracts net Thumbtack lead cost for the selected set of leads.
- The webhook stores only the lead ID, service/location summary, status, lead price, event timestamps, and a bounded latest-message excerpt. It does not persist raw event payloads or customer phone/email.

## Deployment configuration

1. Apply `api/migrations/121_thumbtack_owner_area.sql` to the production database before deploying the application code.
2. Set `THUMBTACK_WEBHOOK_USERNAME` and `THUMBTACK_WEBHOOK_PASSWORD` in the target Vercel environment. Use unique high-entropy credentials and never put them in source control or a public URL.
3. Configure a Thumbtack webhook to `https://www.assembleatease.com/api/webhooks/thumbtack` for lead/negotiation and message events, using HTTP Basic authentication with the same credentials. If the self-serve Thumbtack screen does not offer webhook authentication, do not enable an unauthenticated receiver; use Thumbtack's supported authenticated webhook setup or obtain their guidance first.
4. Send a test lead/message event and confirm it appears in the owner area before relying on it. The receiver is idempotent by provider event ID (or a payload digest when an event ID is absent).

Thumbtack documents self-serve webhooks for one business and separately documents Basic-authenticated API-created webhooks. If authenticated delivery is unavailable in the account's self-serve setup, the remaining step depends on Thumbtack granting the required integration path; this application does not silently fall back to an unauthenticated endpoint.
