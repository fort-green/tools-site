# WhatsApp notifications: setup

Every notification email from tools.fortgreen.co.uk also goes out as a short WhatsApp, to anyone who gave a mobile and ticked "Send me notifications on WhatsApp" on their profile. Email stays the main record. Staff Check-In shift reminders use the same Meta number (see `WHATSAPP-SETUP.md` in fort-green/staff-checkin).

**Status: dry run.** Everything is logged, nothing is sent, until the token is saved and dry run is switched off.

Done (5 Dec 2026): Meta app "Fort Green Reminders" (1682924030144820), messaging account FORT GREEN (WABA 2710105719448598, payment method added), number +44 20 8050 8509 connected (phone number ID 1485156928015842, saved in both projects), system user FGNotifications with a never-expiring token (whatsapp_business_messaging + management), and the 4 Staff Check-In templates submitted as Utility, en_GB. fg_update and fg_team_alert were deleted (5 Dec) after Meta moved them to Marketing, so tools-site WhatsApp stays in dry run until new, more specific Utility templates replace them and wa_notify is pointed at those.

## How it works

- **Profiles:** everyone (Fort Green staff too) must give a mobile on first sign-in; existing users are asked on their next visit. Stored as +44… in `hub_profiles.phone`, opt-in in `whatsapp_ok` (with `whatsapp_ok_at`). People change it with "Mobile & WhatsApp" next to their email on the hub.
- **Sending:** each n8n notification workflow has a **WhatsApp copy** node next to its Gmail node. It posts to `rpc/wa_notify` on FORT GREEN PROJECT1 with `p_secret` (vault `wa_n8n_secret`), the email's recipients, its subject and a link. `wa_notify` looks each email up in `hub_profiles`; emails to tools@ / info@ / accounts@ go to the admins (`hub_admins`) instead. Talent Match passes the artist's roster number in `p_phones`. A failed WhatsApp never stops the email.
- **Workflows with a WhatsApp copy:** client portal notifications, end of shift overview, equipment, wind warnings, Talent bookings, new sign-up alert, Martyn's Law review request, quote request, and the report emails for capacity, staffing, power, welfare, event plan, licensing, risk assessment and Martyn's Law (these send a link to My Results).
- **Not on WhatsApp:** sign-in codes (email only), guest passes (guests have no mobile), staff invoices to accounts@ (Resend, Staff Check-In).
- **Log:** `wa_private.log` (kept 180 days). Same message to the same mobile within 10 minutes is skipped.

```sql
select created_at, source, to_email, to_mobile, template, params, dry_run, skipped, status_code, error
from wa_private.log order by created_at desc limit 50;
```

## Meta setup (about 30 min, then waiting for approval)

1. developers.facebook.com > My Apps > Create app > **Business**, linked to the Fort Green business portfolio. Add the **WhatsApp** product.
2. **Sending number: 020 8050 8509** (+44 20 8050 8509, a landline). Add it under WhatsApp > Phone numbers > Add phone number and choose **voice call** to verify: someone has to answer that line and note the 6-digit code (no phone menu or voicemail in the way). The number must not already be on WhatsApp or the WhatsApp Business app. Complete **Business verification**. 020 8050 8509 is the staff and clients number. +44 7399 232855 is the new business number and stays on the WhatsApp Business app.
3. Copy the **Phone number ID** (WhatsApp > API Setup).
4. Permanent token: business.facebook.com > Settings > Users > **System users** > Add (Admin) > assign the app > **Generate token** with `whatsapp_business_messaging` and `whatsapp_business_management`.
5. Create the templates below in WhatsApp Manager > Message templates: Category **Utility**, Language **English (UK)**. Plus the four Staff Check-In templates in its `WHATSAPP-SETUP.md`.

## Templates

**fg_update** (clients, users, artists)
> Hi {{1}}, you have a new update from Fort Green: {{2}}. View it here: {{3}} Thanks, Fort Green.

Samples: `Amy` · `Extra staff confirmed: The Crown` · `https://tools.fortgreen.co.uk/portal/`

**fg_team_alert** (Fort Green admins)
> Fort Green Tools alert for the team: {{1}}. Please open it here to see the details: {{2}} Thank you.

Samples: `New booking request: The Crown` · `https://tools.fortgreen.co.uk/portal/`

## Switch on

Run in both projects' SQL editors (FORT GREEN PROJECT1 and Staff Check-In), with the same token and phone number ID:

```sql
-- FORT GREEN PROJECT1
select vault.create_secret('PASTE_TOKEN', 'whatsapp_token');
update wa_private.settings set phone_number_id = 'PASTE_ID', test_numbers = array['+447…'], dry_run = false;
-- When the pilot works:
update wa_private.settings set test_numbers = null;
-- Stop everything:
update wa_private.settings set enabled = false;
```
