# Momentum Email Campaigns — Developer Specification

**Status:** Draft for review · **Date:** 10 December 2026 · **Owner:** Jasmine Daya
**Scope:** Turn Momentum's existing email module into a multi-brand email marketing platform, with Amazon SES as the delivery service. No Sender, Mailchimp or HubSpot subscription.

---

## 0. Read this first: what already exists

Momentum already sends brand email through Amazon SES. This spec **extends** that module; it does not start over. A developer should read these before changing anything:

| Area | Where | What it does today |
|---|---|---|
| Sending identities | `email_senders` (`migrations/0004_email.sql:5`) | One row per brand: from name/address, reply-to, postal address, daily limit, logo, accent colour, footer note |
| Contacts | `subscribers` (0004:21) | One row per email address, shared by all brands |
| Per-brand consent | `subscriptions` (0004:36) | Subscribed/Unsubscribed, Express/Implied, consent date, free-text source, implied-consent expiry, per brand |
| Suppression | `suppressions` (0004:54) | Global: hard bounces, complaints, manual blocks |
| Imports | `subscriber_imports` (0004:62), `Email.tsx:219` | CSV import with consent attestation (express / purchase 24 mo / inquiry 6 mo), dedupe, chunked and retry-safe |
| Mailings | `mailings`, `mailing_recipients` (0004:82,110) | Draft → Scheduled → Sending → Sent/Paused/Cancelled; whole-brand audience; counters |
| Composer | `src/shared/email.ts` | Markdown or pasted HTML, merge tags, fixed brand layout, forced footer with postal address and unsubscribe, deliverability checks |
| Delivery | `src/worker/email/mail.ts:84`, `scheduler.ts:43` | Raw MIME to SES API v2 via SigV4 (`aws4fetch`), `ca-central-1`; once-a-minute queue; per-brand daily limit; auto-pause on >5% bounces or >0.3% complaints |
| Unsubscribe | `src/worker/email/public.ts:37-56` | HMAC-signed links, one-click (`List-Unsubscribe-Post`), per brand |
| Bounces/complaints | `POST /hooks/ses` (`public.ts:95`) | SNS notifications → global suppression |
| Planning | `campaigns` (0003), Marketing Command Centre `mc_*` (0023–0026) | Campaign records, brand hierarchy (`mc_brands`), approvals for campaigns/deliverables, tasks, metrics |
| Setup guide | `GO-LIVE.md` §13 | DKIM, SPF, DMARC, SES production access, SNS topic, configuration set `momentum`, IAM |
| Tests | `test/email.test.ts`, `test/mcc*.test.ts` | Access rules, import, sending, unsubscribe, SES events, auto-pause, rendering |

### Defects to fix in Phase 1 (found while writing this spec)

1. **SES webhook trusts unsigned messages.** `/hooks/ses` checks a token in the URL and a `TopicArn` taken from the request body, but never verifies the SNS signature. Anyone who learns the URL can forge bounces/complaints and suppress real contacts. → Verify SNS `SignatureVersion 2` (SHA-256) against the signing certificate, fetched only from `https://sns.<region>.amazonaws.com/…pem` and cached.
2. **Suppression list isn't brand-scoped for viewing.** `GET /api/email/suppressions` and the overview count show every brand's blocked addresses to any Marketing user (`routes/email.ts:187-198`). → Show only addresses that are on a list the user can access; global count for admins only.
3. **Wrong consent type on "Add from marketing contacts".** Always records `Express` (`routes/email.ts:177`) although `mk_contacts` has no express/implied distinction. → Require the user to choose the consent basis, as the CSV import does.
4. **Unsubscribes don't flow back** to `mk_contacts.email_permission`. → Update it when the subscriber is linked.
5. **`mailings.campaign_id` isn't checked against the mailing's brand.**
6. Smaller: `send_counts` counts failed sends; cancelling doesn't stop rows already claimed as Sending; a throttled batch still uses the run's allowance; unsubscribe tokens can't survive secret rotation (add a key id).

---

## 1. Goals and non-goals

**Goals**
- The team creates, approves, sends and measures every brand's email inside Momentum.
- One contact database, with **consent recorded per brand**: subscribing to Law Girl never makes someone a JD Law marketing contact.
- Momentum refuses to send to anyone without a documented, unexpired consent basis for that brand. This is enforced on the server, not by convention.
- Marketing data stays separate from privileged client records.
- Delivery cost stays at Amazon SES usage rates.

**Non-goals (for now)**
- Selling Momentum to other companies (multi-tenant). The design is brand-scoped so this stays possible, but tenancy, billing and tenant isolation are out of scope.
- Transactional mail for the law practice (client correspondence stays in the firm's existing email system).
- SMS marketing.

---

## 2. Architecture

```
Momentum (Toronto server, ca-central)                         Amazon SES (ca-central-1)
┌───────────────────────────────────────────────┐             ┌──────────────────────────┐
│ Marketing Command Centre › Email Campaigns     │             │ Verified domain per brand │
│  Contacts & directories  Segments  Templates   │  SendEmail  │ (marketing subdomain,     │
│  Campaigns  Approvals  Calendar  Automations   │ ──────────► │  DKIM 2048, custom        │
│  Compliance Centre  Analytics  Email settings  │  (SigV4)    │  MAIL FROM)               │
│                                                │             │ Configuration set per     │
│ Queue + scheduler (every minute, per brand)    │             │  brand → SNS topic        │
│ Compliance gate (per recipient, at send time)  │ ◄────────── │ Events: Send, Delivery,   │
│ Event store (email_events)                     │  SNS HTTPS  │  Bounce, Complaint, Reject│
│ Public: /u/:token, /p/:token, /f/:form, /hooks │  (signed)   │  DeliveryDelay, Click,    │
└───────────────────────────────────────────────┘             │  Open*, Subscription      │
                                                               └──────────────────────────┘
                                                                         │
                                                                         ▼
                                                                    Recipients
```

- Keep **SES API v2 over SigV4** (no AWS SDK dependency), raw MIME, region `ca-central-1` (already configured; keeps processing in Canada).
- One **configuration set per brand** (`momentum-<brand>`), each publishing events to the brand's SNS topic, so reputation and metrics can be separated. Tag every message with `brand`, `mailing`, `recipient` message tags.
- Momentum remains the system of record: SES holds no contact lists. Don't use SES contact lists or SES-managed subscription pages; consent and unsubscribes must live with the consent evidence.

---

## 3. Brands and sending identities

### 3.1 Make brands data, not code
`EMAIL_BRANDS` (`src/shared/email.ts:5`) hard-codes six brands. Replace it with a table and link each to the Command Centre brand hierarchy so there is one brand list.

```sql
CREATE TABLE email_brands (
  id TEXT PRIMARY KEY,                       -- keep existing ids: jdco, lawgirl, plstack, cbpla, publishing, kitchen
  mc_brand_id TEXT REFERENCES mc_brands(id), -- the Command Centre brand this list belongs to
  name TEXT NOT NULL,
  division TEXT NOT NULL,                    -- access: Marketing + this division (as today)
  status TEXT NOT NULL DEFAULT 'Setting up', -- Setting up | Active | Paused | Retired
  legal_name TEXT NOT NULL DEFAULT '',       -- identified as the sender (CASL)
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
```
`email_senders` keeps its role (one row per brand) and gains:

```sql
ALTER TABLE email_senders ADD COLUMN sending_domain TEXT NOT NULL DEFAULT '';     -- e.g. news.<brand-domain>
ALTER TABLE email_senders ADD COLUMN mail_from_domain TEXT NOT NULL DEFAULT '';   -- e.g. bounce.news.<brand-domain>
ALTER TABLE email_senders ADD COLUMN configuration_set TEXT NOT NULL DEFAULT '';
ALTER TABLE email_senders ADD COLUMN contact_line TEXT NOT NULL DEFAULT '';       -- phone, email or web address (CASL)
ALTER TABLE email_senders ADD COLUMN privacy_url TEXT NOT NULL DEFAULT '';
ALTER TABLE email_senders ADD COLUMN click_tracking INTEGER NOT NULL DEFAULT 1;
ALTER TABLE email_senders ADD COLUMN open_tracking INTEGER NOT NULL DEFAULT 0;    -- off by default (see §9.3)
ALTER TABLE email_senders ADD COLUMN requires_licensee_approval INTEGER NOT NULL DEFAULT 0; -- 1 for JD Law
ALTER TABLE email_senders ADD COLUMN identity_status TEXT NOT NULL DEFAULT '';    -- from SES: DKIM / MAIL FROM status
ALTER TABLE email_senders ADD COLUMN warmup_plan TEXT NOT NULL DEFAULT '';        -- JSON: daily limits by week
```

### 3.2 Brands to set up

| Brand | Existing id | Status |
|---|---|---|
| JD Law (JD&Co Law Firm) | `jdco` | exists; `requires_licensee_approval = 1` |
| Law Girl | `lawgirl` | exists |
| The Private Lender Stack | `plstack` | exists (named "The Private Lenders Stack"; confirm spelling) |
| Cross-Border Private Lenders Association | `cbpla` | exists |
| JD Publishing Inc. | `publishing` | exists |
| JD in the Kitchen | `kitchen` | exists |
| Mitigate Insurance Risk | new | add |
| Regulate Licensing | new | add (needs a division or a mapping to one) |
| Solterra Foundation | new | add (exists in `mc_brands`) |
| JD Holdings Corp. | new | add (exists in `mc_brands`) |

Each brand needs its own sending subdomain (for example `news.<brand-domain>`), DKIM, custom MAIL FROM, SPF and DMARC before it can send (§7). A brand without a verified identity can draft but not send.

---

## 4. Database changes

All in new migrations from `0035`. Conventions as elsewhere: TEXT ids from `newId()`, ISO timestamps, `rev` for optimistic locking, append-only logs protected with `BEFORE UPDATE/DELETE … RAISE(ABORT)` triggers (as `pub_activity` and `fax_audit_logs` are).

### 4.1 Contacts and directories
Keep `subscribers` (identity) and `subscriptions` (per-brand consent). Add:

```sql
ALTER TABLE subscribers ADD COLUMN job_title TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN organization_type TEXT NOT NULL DEFAULT '';  -- e.g. insurer, broker, adjuster, municipality
ALTER TABLE subscribers ADD COLUMN industry TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN province TEXT NOT NULL DEFAULT '';           -- ISO 3166-2 short code: ON, AB, … or US state
ALTER TABLE subscribers ADD COLUMN country TEXT NOT NULL DEFAULT 'CA';
ALTER TABLE subscribers ADD COLUMN city TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN website TEXT NOT NULL DEFAULT '';
ALTER TABLE subscribers ADD COLUMN email_status TEXT NOT NULL DEFAULT 'Unchecked'; -- Unchecked | Valid | Risky | Invalid
ALTER TABLE subscribers ADD COLUMN email_checked_at TEXT;
ALTER TABLE subscribers ADD COLUMN custom TEXT NOT NULL DEFAULT '{}';           -- JSON, keys defined in email_fields

-- Directories: named source collections ("Ontario adjusters 2026", "Alberta brokers"), per brand.
CREATE TABLE email_directories (
  id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES email_brands(id), name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', source_summary TEXT NOT NULL DEFAULT '',
  created_by TEXT REFERENCES members(id), created_at TEXT NOT NULL, archived_at TEXT
);
CREATE TABLE email_directory_members (
  directory_id TEXT NOT NULL REFERENCES email_directories(id), subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
  added_at TEXT NOT NULL, import_id TEXT REFERENCES subscriber_imports(id),
  PRIMARY KEY (directory_id, subscriber_id)
);

-- Tags (static lists), per brand.
CREATE TABLE email_tags (id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES email_brands(id), name TEXT NOT NULL, UNIQUE (brand, name));
CREATE TABLE email_subscriber_tags (tag_id TEXT NOT NULL REFERENCES email_tags(id), subscriber_id TEXT NOT NULL REFERENCES subscribers(id), PRIMARY KEY (tag_id, subscriber_id));

-- Custom fields, defined once per brand.
CREATE TABLE email_fields (brand TEXT NOT NULL REFERENCES email_brands(id), key TEXT NOT NULL, label TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text','number','date','choice')), choices TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (brand, key));
```
A directory is **not** consent. Being in "Ontario adjusters" says where a contact came from; whether they can be emailed is decided only by `subscriptions` and the evidence below.

### 4.2 Consent and evidence (the compliance core)
Replace the free-text `consent_source` with structured evidence while keeping the existing columns working.

```sql
ALTER TABLE subscriptions ADD COLUMN consent_basis TEXT NOT NULL DEFAULT '';
  -- express_written | express_oral | implied_ebr_purchase | implied_ebr_inquiry | implied_nbr (charity/association member)
  -- implied_published | implied_disclosed (business card etc.) | none
ALTER TABLE subscriptions ADD COLUMN consent_review TEXT NOT NULL DEFAULT 'Not needed'; -- Not needed | Needs review | Approved | Rejected
ALTER TABLE subscriptions ADD COLUMN reviewed_by TEXT REFERENCES members(id);
ALTER TABLE subscriptions ADD COLUMN reviewed_at TEXT;
ALTER TABLE subscriptions ADD COLUMN latest_evidence_id TEXT;

CREATE TABLE consent_evidence (                    -- append-only
  id TEXT PRIMARY KEY,
  subscriber_id TEXT NOT NULL REFERENCES subscribers(id),
  brand TEXT NOT NULL REFERENCES email_brands(id),
  basis TEXT NOT NULL,
  obtained_at TEXT NOT NULL,                        -- when consent was given / address obtained
  obtained_by TEXT REFERENCES members(id),          -- NULL for web forms
  method TEXT NOT NULL,                             -- web_form | double_opt_in | import | manual | event | purchase | inquiry | publication
  source_url TEXT NOT NULL DEFAULT '',              -- where the address was published, or the form's URL
  snapshot_file_id TEXT,                            -- stored screenshot/PDF of the published page or signed form
  request_wording TEXT NOT NULL DEFAULT '',         -- exact consent request shown (express consent)
  wording_version TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '', user_agent TEXT NOT NULL DEFAULT '',
  relevance_note TEXT NOT NULL DEFAULT '',          -- implied_published / implied_disclosed: how the message relates to their role
  no_solicitation_checked INTEGER NOT NULL DEFAULT 0, -- 1 = checked the page has no "no unsolicited email" statement
  expires_at TEXT,                                  -- implied bases only
  import_id TEXT REFERENCES subscriber_imports(id),
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX consent_evidence_sub ON consent_evidence(subscriber_id, brand, created_at);

CREATE TABLE consent_log (                          -- append-only history of every status change
  id TEXT PRIMARY KEY, subscriber_id TEXT NOT NULL, brand TEXT NOT NULL,
  change TEXT NOT NULL,                             -- subscribed | unsubscribed | resubscribed | basis_changed | reviewed | expired | suppressed
  from_value TEXT NOT NULL DEFAULT '', to_value TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,                             -- link | one_click | preference_centre | staff | import | ses | system
  actor_id TEXT REFERENCES members(id), mailing_id TEXT, at TEXT NOT NULL
);
```
Existing rows migrate as: `consent_type = 'Express'` → `express_written` with `consent_review = 'Not needed'`; `Implied` with `implied_until` → `implied_ebr_purchase` or `implied_ebr_inquiry` depending on the import's `consent_basis`; `consent_source` text is copied into a `consent_evidence.notes` row.

### 4.3 Suppression
Keep the global `suppressions` table for hard bounces and complaints (these must apply to every brand). Add brand-specific blocks:
```sql
ALTER TABLE suppressions ADD COLUMN brand TEXT;   -- NULL = every brand (bounces, complaints, legal); else one brand only
-- primary key becomes (email, COALESCE(brand,'')) via a rebuilt table
```

### 4.4 Segments
```sql
CREATE TABLE email_segments (
  id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES email_brands(id), name TEXT NOT NULL,
  rules TEXT NOT NULL,          -- JSON rule tree (§6.2)
  created_by TEXT REFERENCES members(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1
);
```

### 4.5 Templates and assets
```sql
CREATE TABLE email_templates (
  id TEXT PRIMARY KEY, brand TEXT REFERENCES email_brands(id), -- NULL = shared layout available to all brands
  name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'campaign',     -- campaign | automation | confirmation
  blocks TEXT NOT NULL,                                          -- JSON block list (§6.3)
  status TEXT NOT NULL DEFAULT 'Draft',                          -- Draft | Approved | Archived
  approved_by TEXT REFERENCES members(id), approved_at TEXT,
  created_by TEXT REFERENCES members(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE email_template_versions (template_id TEXT NOT NULL REFERENCES email_templates(id), version INTEGER NOT NULL,
  blocks TEXT NOT NULL, saved_by TEXT REFERENCES members(id), saved_at TEXT NOT NULL, PRIMARY KEY (template_id, version));

CREATE TABLE email_assets (      -- images used in emails; served publicly, so marketing images only
  id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES email_brands(id), name TEXT NOT NULL,
  content_type TEXT NOT NULL, width INTEGER, height INTEGER, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  data BLOB NOT NULL, alt TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT 'upload', -- upload | canva | mc_asset
  created_by TEXT REFERENCES members(id), created_at TEXT NOT NULL
);
```

### 4.6 Mailings (campaign sends)
Extend `mailings`:
```sql
ALTER TABLE mailings ADD COLUMN template_id TEXT REFERENCES email_templates(id);
ALTER TABLE mailings ADD COLUMN blocks TEXT;                         -- JSON; NULL = legacy markdown/html body
ALTER TABLE mailings ADD COLUMN audience TEXT NOT NULL DEFAULT '{}'; -- JSON: {segments:[], tags:[], directories:[], exclude:{segments:[],tags:[]}, all:false}
ALTER TABLE mailings ADD COLUMN purpose TEXT NOT NULL DEFAULT 'marketing'; -- marketing | service (no commercial content; still has unsubscribe)
ALTER TABLE mailings ADD COLUMN utm TEXT NOT NULL DEFAULT '{}';      -- defaults from the campaign
ALTER TABLE mailings ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'Not submitted'; -- Not submitted | In review | Approved | Changes requested
ALTER TABLE mailings ADD COLUMN approved_rev INTEGER;                 -- approval is tied to this exact revision
ALTER TABLE mailings ADD COLUMN variant_of TEXT REFERENCES mailings(id); -- A/B (Phase 4)
ALTER TABLE mailings ADD COLUMN eligible_count INTEGER; ALTER TABLE mailings ADD COLUMN blocked_count INTEGER;
ALTER TABLE mailings ADD COLUMN delivered_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mailings ADD COLUMN click_count INTEGER NOT NULL DEFAULT 0;  -- unique clickers
ALTER TABLE mailings ADD COLUMN open_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE mailing_recipients ADD COLUMN basis TEXT NOT NULL DEFAULT '';        -- consent basis snapshot at send
ALTER TABLE mailing_recipients ADD COLUMN evidence_id TEXT;                       -- consent_evidence relied on
ALTER TABLE mailing_recipients ADD COLUMN skip_reason TEXT NOT NULL DEFAULT '';  -- why Skipped (gate result)
ALTER TABLE mailing_recipients ADD COLUMN delivered_at TEXT;
ALTER TABLE mailing_recipients ADD COLUMN first_click_at TEXT;
ALTER TABLE mailing_recipients ADD COLUMN first_open_at TEXT;

CREATE TABLE mailing_approvals (     -- append-only
  id TEXT PRIMARY KEY, mailing_id TEXT NOT NULL REFERENCES mailings(id), rev INTEGER NOT NULL,
  action TEXT NOT NULL,               -- submitted | approved | changes_requested | withdrawn
  actor_id TEXT NOT NULL REFERENCES members(id), role TEXT NOT NULL, -- reviewer | licensee | owner
  comment TEXT NOT NULL DEFAULT '', at TEXT NOT NULL
);
```

### 4.7 Delivery events
```sql
CREATE TABLE email_events (          -- append-only; one row per SES event
  id TEXT PRIMARY KEY,                -- SNS MessageId (dedupe)
  provider_id TEXT NOT NULL,          -- SES MessageId → mailing_recipients.provider_id
  mailing_id TEXT, subscriber_id TEXT, brand TEXT,
  type TEXT NOT NULL,                 -- send | delivery | bounce | complaint | reject | delay | open | click | rendering_failure | unsubscribe
  subtype TEXT NOT NULL DEFAULT '',   -- e.g. Permanent/General, Transient/MailboxFull
  url TEXT NOT NULL DEFAULT '',       -- clicks only (stripped of merge data)
  at TEXT NOT NULL, received_at TEXT NOT NULL
);
CREATE INDEX email_events_mailing ON email_events(mailing_id, type);
CREATE INDEX email_events_provider ON email_events(provider_id);
```

### 4.8 Forms, automations, replies (Phases 2–3)
```sql
CREATE TABLE email_forms (            -- public sign-up forms (express consent)
  id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES email_brands(id), name TEXT NOT NULL,
  fields TEXT NOT NULL, consent_wording TEXT NOT NULL, wording_version TEXT NOT NULL,
  double_opt_in INTEGER NOT NULL DEFAULT 1, tags TEXT NOT NULL DEFAULT '[]', redirect_url TEXT NOT NULL DEFAULT '',
  allowed_origins TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'Active', created_at TEXT NOT NULL
);
CREATE TABLE email_pending_optins (token_hash TEXT PRIMARY KEY, form_id TEXT NOT NULL, email TEXT NOT NULL, data TEXT NOT NULL,
  ip TEXT NOT NULL, user_agent TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);

CREATE TABLE email_automations (
  id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES email_brands(id), name TEXT NOT NULL,
  trigger TEXT NOT NULL,               -- JSON: {type:'subscribed'|'tag_added'|'form_submitted'|'clicked'|'date_field', …}
  steps TEXT NOT NULL,                 -- JSON: [{type:'wait',days}, {type:'send',template_id}, {type:'branch',if:'clicked'}, {type:'tag'}, {type:'task'}]
  status TEXT NOT NULL DEFAULT 'Draft', approved_rev INTEGER, rev INTEGER NOT NULL DEFAULT 1,
  created_by TEXT REFERENCES members(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE email_automation_runs (id TEXT PRIMARY KEY, automation_id TEXT NOT NULL REFERENCES email_automations(id),
  subscriber_id TEXT NOT NULL REFERENCES subscribers(id), step INTEGER NOT NULL DEFAULT 0, next_at TEXT,
  status TEXT NOT NULL DEFAULT 'Active', started_at TEXT NOT NULL, ended_at TEXT, UNIQUE (automation_id, subscriber_id));

CREATE TABLE email_replies (           -- Phase 3: replies linked to contact and mailing
  id TEXT PRIMARY KEY, brand TEXT NOT NULL, subscriber_id TEXT, mailing_id TEXT,
  from_email TEXT NOT NULL, subject TEXT NOT NULL, received_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'New', handled_by TEXT REFERENCES members(id), pnc_id TEXT -- set only by an explicit "Create PNC"
);
```

---

## 5. Compliance logic (CASL)

This section is the specification for the server-side rules. It is not legal advice; Jasmine (or counsel) signs off on the bases, wording and retention periods before launch.

### 5.1 Consent bases Momentum supports

| Basis (`consent_basis`) | When it applies | Expires | Evidence Momentum requires |
|---|---|---|---|
| `express_written` | Person agreed (form, signed card, email reply) after a consent request that named the brand, its contact details, and said they can unsubscribe | No (until withdrawn) | Method, date, wording + version, form URL or document, IP/user agent for web |
| `express_oral` | Agreed by phone/in person | No | Date, who obtained it, script used, notes (audio if available) |
| `implied_ebr_purchase` | Bought/contracted with the brand | 2 years from the transaction | Transaction date and reference |
| `implied_ebr_inquiry` | Asked the brand about its products/services | 6 months from the inquiry | Inquiry date and channel |
| `implied_nbr` | Volunteer/member of a registered charity, club or association (e.g. CBPLA members) | 2 years from membership end/donation | Membership record |
| `implied_published` | Business address conspicuously published by the person, no "no solicitation" statement, and the message is relevant to their business role | While the publication conditions continue; Momentum re-checks every 12 months | **Source URL, stored snapshot, date captured, relevance note, no-solicitation check, reviewer approval** |
| `implied_disclosed` | Person gave the brand their business address (e.g. business card), without saying they don't want messages, and the message is relevant to their role | Momentum re-confirms every 12 months | Date, how disclosed, relevance note, reviewer approval |

**Directories built from published addresses are the highest-risk source.** The CRTC has rejected conspicuous publication as blanket permission (the *Blackstone* decision, CRTC 2016-428), and the sender carries the burden of proving consent. So for `implied_published` and `implied_disclosed`, Momentum:
- requires every evidence field in the table above, per contact (an import can supply a shared source URL and snapshot per directory page);
- sets `consent_review = 'Needs review'` and **won't send until a reviewer approves**, individually or by reviewing a directory page batch;
- requires the mailing's content to be tagged with the relevant business roles/industries, and only sends to contacts whose recorded role/industry matches (the "relevance" requirement).

**Momentum must not send "may we email you?" requests to people without consent.** A request for consent sent by email is itself a commercial electronic message under CASL. To convert implied contacts to express consent, use channels that don't need it (website forms, events, phone) or email only those whose implied consent is still valid.

### 5.2 The send-time gate
Run for every recipient when the audience is built **and again immediately before each message is sent** (the scheduler already re-checks at `scheduler.ts:78`). A recipient is eligible only if all are true:

1. Brand sender is Active and its identity is verified (DKIM + MAIL FROM); postal address and contact line are filled in.
2. Mailing is `Approved` and `approved_rev = rev` (any edit after approval drops it back to Draft).
3. `subscriptions.status = 'Subscribed'` for this brand.
4. `consent_basis` is set and not `none`; if implied, `implied_until` (or evidence `expires_at`) is in the future.
5. For `implied_published` / `implied_disclosed`: `consent_review = 'Approved'` **and** the contact's role/industry matches the mailing's declared relevance.
6. Not suppressed globally (bounce, complaint, legal) or for this brand.
7. `email_status <> 'Invalid'`.
8. Not already sent this mailing (unique `(mailing_id, subscriber_id)`), and within the brand's frequency cap (default: no more than 1 marketing email per 3 days per brand per person; configurable).

Ineligible recipients are stored as `Skipped` with `skip_reason` so the team can see why. **There is no override button**, including for administrators. Fixing the evidence is the only way to send.

The snapshot of the basis and evidence id relied on is written to `mailing_recipients` at send time, so each message can be justified later even if consent later changes.

### 5.3 Message content requirements (enforced by the renderer)
- **Sender identification** in every message: brand legal name, postal address, and one of phone/email/web (`contact_line`). If a message is sent on behalf of another brand, both are identified.
- **Unsubscribe**: visible link in the body plus `List-Unsubscribe` (https **and** `mailto:`) and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058). The link must work for **at least 60 days** after sending (Momentum keeps it working for 3 years). Unsubscribes take effect immediately (CASL's outer limit is 10 business days; Gmail/Yahoo expect 2 days).
- The footer block is locked: templates can style it but not remove these elements.
- Subject lines can't be blank; `checkMailing` keeps blocking URL shorteners, scripts and forms.
- **JD Law only:** `requires_licensee_approval = 1` means a lawyer must approve each mailing as compliant with the Law Society's marketing rules (truthful, not misleading, no improper claims of specialization). Momentum records who approved and when.

### 5.4 Unsubscribe and preference centre
- `GET /u/:token` (exists): confirmation page; `POST /u/:token` and one-click POST unsubscribe from **that brand**.
- New `GET/POST /p/:token`: preference centre for the brand: unsubscribe, update name/organization, and (if the brand has topics) choose topics. It never shows other brands' subscriptions (that would reveal the person's relationship with other brands).
- Every change writes `consent_log`, sets `subscriptions.status`, updates the mailing counters, and syncs `mk_contacts.email_permission` where linked.
- Tokens: HMAC with a key id prefix (`k1.`), so the secret can be rotated while old links keep working.

### 5.5 Records and retention (confirm with counsel)
- Keep consent evidence, consent log, approvals and mailing recipient snapshots for **at least 3 years after the last message** sent on that consent.
- Keep raw delivery events for 25 months, then roll them up into per-mailing totals.
- Unsubscribed and suppressed addresses are kept (as suppression) indefinitely so they can't be re-imported and emailed.

---

## 6. Features and interface

The module lives in **Marketing Command Centre › Email Campaigns**. Every screen is filtered by the brands the user can access.

| Screen | Purpose |
|---|---|
| **Overview** | Per brand: list size by consent status, eligible now, needs review, expiring in 30 days; mailings in progress; last 30 days delivery/click/bounce/complaint rates against thresholds |
| **Contacts** | Search, filters, contact page (details, per-brand subscriptions with evidence, tags, directories, history of mailings and events, consent log) |
| **Directories** | Named source collections; import; review queue for published/disclosed contacts |
| **Segments** | Rule builder with live count and "eligible / blocked by reason" breakdown |
| **Templates** | Block editor, brand styles, versions, approve |
| **Campaigns** | List and calendar of mailings by brand and status; create; review; schedule |
| **Approvals** | Queue of mailings, templates and automations waiting for the current user |
| **Automations** (Phase 3) | Trigger + steps builder; runs and results |
| **Forms** (Phase 2) | Sign-up forms with embed code; pending double opt-ins |
| **Compliance Centre** | Consent bases summary, needs-review queue, expiring consent, suppression list (brand-scoped), unsubscribes, complaints, audit export |
| **Analytics** | Per mailing, per brand, per campaign; trends; link clicks; domain breakdown (Gmail, Outlook…) |
| **Email settings** (admins) | Brand senders, domains and DNS status, warm-up plan, frequency cap, tracking switches, reviewers |

### 6.1 Contact import (extends the existing importer)
1. Choose brand and directory (or create one).
2. Upload CSV/XLSX. Map columns (existing alias mapping, plus job title, organization type, industry, province, city, website, source URL, consent date, custom fields).
3. Choose the consent basis for the file, or map a per-row basis column. For `implied_published`, require a source URL per row or per page, and allow attaching snapshots (PDF/PNG) per source URL.
4. Dry run: counts of new / updated / duplicate / suppressed / previously unsubscribed / invalid syntax / missing evidence. Nothing is written until confirmed.
5. Import (chunked, idempotent: as today). Published/disclosed contacts land as `Needs review`.
6. Address checks run in the background (§6.6).

### 6.2 Segments
Rules are a JSON tree of `{all:[…]}` / `{any:[…]}` with leaf conditions on a **whitelist** of fields: subscriber fields (province, country, city, job title, organization, organization type, industry, custom fields), tags, directories, consent basis, subscription date, engagement (clicked/delivered in last N days, never clicked), and membership in other segments of the same brand. Operators: `is`, `is not`, `in`, `contains`, `starts with`, `before/after/within days`, `is empty`. The server compiles rules to parameterised SQL; no raw SQL from the client. The consent gate is always applied on top: a segment can narrow an audience, never widen it past eligibility.

### 6.3 Template and campaign builder
- **Blocks**: header (logo), heading, text (Markdown, as today), image (from `email_assets`), button, divider, spacer, two columns, quote, social links, and a locked footer. Each block has light brand-styled options; HTML is generated by the server renderer (`renderEmail` grows a block renderer) using table-based, mobile-responsive layout tested in Gmail, Outlook (Windows/Mac/web), Apple Mail and iOS.
- **Raw HTML** stays available for admins, sanitised (no scripts, forms, iframes, external CSS); the locked footer is appended.
- **Personalisation**: existing merge tags plus `{{job_title}}`, `{{organization}}`, `{{province}}` and custom fields, each with a fallback; preview as any sample contact.
- **Canva**: Phase 2 imports approved Canva designs as images (PNG/JPG export, via upload, or via Canva's API if the Canva connector is set up). Rule: an email cannot be a single image; the checker requires real text and alt text on every image, and warns above 1 MB total image weight.
- **Checks before review**: existing `checkMailing` plus: missing alt text, image-to-text ratio, broken links (HEAD request), missing UTM, subject length, spam-trigger phrases (warning only), and a rendered plain-text part.
- **Test send**: to up to 10 internal addresses (staff only), clearly marked `[TEST]`, never counted in analytics.

### 6.4 Campaign workflow
```
Draft ──submit──► In review ──approve──► Approved ──schedule/send──► Scheduled ──► Sending ──► Sent
  ▲                  │                      │                           │            │
  └── changes requested / any edit ─────────┘                           └── pause/cancel ──► Paused / Cancelled
```
- **Author** (Contributor or above) drafts and submits.
- **Reviewer** (brand Manager or Reviewer in `mc_roles`; must not be the author) approves or requests changes. JD Law needs a lawyer's approval as well.
- **Send/schedule** is for brand Managers and administrators. Before the final confirm, Momentum shows the audience: eligible count, blocked count by reason, first send time, estimated finish time given the daily limit.
- Scheduling uses Toronto time; the calendar shows all brands' sends so two brands don't hit the same audience the same morning.
- **Auto-pause** stays (5% bounces / 0.3% complaints after 100 sends); add a brand-level circuit breaker: if a brand's 7-day complaint rate exceeds 0.1%, new mailings for that brand need Owner approval to start.

### 6.5 Sending engine changes
- **Fair queue**: replace the single global batch with round-robin per brand, so one large mailing doesn't block others; respect each brand's daily limit and warm-up plan, and SES's account send rate (read `GetAccount` hourly; never exceed `MaxSendRate`).
- Stop counting failed sends against the daily limit; cancel must also stop rows already claimed; requeue throttled rows without spending allowance.
- Use per-brand configuration sets and message tags (`brand`, `mailing`, `recipient`).
- Keep `EMAIL_PROVIDER=log` for development; tests use the outbox.

### 6.6 Address checks
Free checks, run on import and before a mailing's first send: syntax (RFC 5322 subset), domain has MX (or A) record via DNS (cached 24 h), known disposable domains (bundled list), role addresses (`info@`, `admin@`…; allowed for B2B but flagged), and previous hard bounces. Results set `email_status`. A paid validation service is optional later; adding one means another processor of contact data, so it needs a privacy review first.

### 6.7 Analytics
Per mailing: recipients, skipped by reason, sent, delivered, hard/soft bounces, complaints, unsubscribes, unique clicks, click rate (on delivered), clicks by link, and opens only if the brand has open tracking on (shown as "approximate"). Per brand and per campaign: the same over time. Feed totals into the Command Centre (`mc_metrics`) automatically, replacing manual entry for email.

### 6.8 Replies and CRM (Phase 3)
Reply-to goes to a monitored brand mailbox. Phase 3 links replies to contacts and mailings by forwarding that mailbox to a Momentum inbound address (SES email receiving if available in `ca-central-1`; otherwise a forwarding rule plus the mailbox's API). Staff can mark replies handled or click **Create PNC** (JD Law) / **Create marketing contact or opportunity** (other brands). The marketing side never reads client, matter or PNC data; creating a PNC copies only the name, email and message, as an explicit staff action.

### 6.9 Automations (Phase 3)
Triggers: subscribed to brand, tag added, form submitted, link clicked, date field (e.g. renewal date). Steps: wait N days, send template, branch on clicked/not clicked, add/remove tag, create a Command Centre task. Each send step goes through the full gate (§5.2) at the moment of sending; an automation is approved like a mailing, and any edit needs re-approval. A person leaves an automation when they unsubscribe or their consent expires.

### 6.10 Marketing intelligence (Phase 4)
- **A/B tests**: 2–3 subject or content variants to a random sample (default 20%), winner by unique clicks after N hours sent to the rest.
- **AI drafting**: generate subject lines and drafts with the Claude API (latest Claude model), from the brand's style notes and approved past mailings only. Drafts are suggestions; the approval workflow is unchanged. No contact data or client information is sent to the AI service.
- **Conversion tracking**: UTM-tagged landing page visits → form submissions → PNCs/opportunities, reported by mailing and campaign.

---

## 7. Amazon SES setup and integration

### 7.1 Account (Jasmine)
- Region `ca-central-1` (already in use). SES production access is requested once per region with a description of the use case: opt-in/implied-consent lists, unsubscribe and bounce handling.
- **Pricing changed in July 2026**: AWS introduced Essentials/Pro/Enterprise plans and removed the free tier for new customers; the pay-as-you-go rate is listed at US$0.10 per 1,000 messages. Check which applies to the account before budgeting (§11).
- No dedicated IP at current volumes; shared SES IPs are generally fine at tens of thousands of emails a month. Revisit if sending grows.

### 7.2 Per brand (developer + Jasmine)
1. Choose a marketing subdomain (e.g. `news.<brand-domain>`) so firm correspondence on the main domain is unaffected by marketing reputation.
2. In SES: create the domain identity with **Easy DKIM, 2048-bit**; set a **custom MAIL FROM** (`bounce.news.<brand-domain>`) for SPF alignment; create configuration set `momentum-<brand>` with an SNS event destination for: Send, Reject, Bounce, Complaint, Delivery, DeliveryDelay, RenderingFailure, Subscription, Click and (if enabled) Open; set a **custom redirect domain over HTTPS** for click tracking (`click.news.<brand-domain>`).
3. DNS: DKIM CNAMEs, MAIL FROM MX + SPF `v=spf1 include:amazonses.com ~all`, DMARC on the organisational domain starting `p=none; rua=…`, moving to `p=quarantine` after 4 weeks of clean reports.
4. Momentum's **Email settings › Check DNS** calls `GetEmailIdentity` and shows DKIM/MAIL FROM status; the brand can't send until both are verified.
5. Warm-up: start at the existing default daily limit (500), roughly doubling weekly while bounce < 2% and complaints < 0.1%, sending to the most engaged/most recent-consent contacts first.

### 7.3 Events webhook
- Keep `POST /hooks/ses?token=…` but **verify the SNS signature** (§0 defect 1), confirm subscriptions only for expected topic ARNs (one per brand, configured in Email settings), and dedupe by SNS `MessageId`.
- Store every event in `email_events`; update `mailing_recipients` (delivered/clicked/opened/bounced/complained) and mailing counters.
- Permanent bounce → global suppression; complaint → global suppression + `consent_log` unsubscribe for that brand; transient bounces → count, suppress after 3 consecutive soft bounces over 15 days; `Subscription` events (from mail providers' one-click) → unsubscribe.

### 7.4 IAM
Least privilege for Momentum's access key: `ses:SendEmail`, `ses:SendRawEmail` on the brand identities and configuration sets; `ses:GetEmailIdentity`, `ses:GetAccount`. Nothing else. Keys live only in `/opt/momentum/.env`.

### 7.5 Mailbox-provider requirements (Gmail and Yahoo)
Senders of roughly 5,000+ messages a day to Gmail are "bulk senders" and need SPF, DKIM and DMARC alignment, RFC 8058 one-click unsubscribe for marketing mail, unsubscribes honoured within 2 days, and a reported spam rate under 0.3% (aim for under 0.1%, monitored in Google Postmaster Tools). Momentum meets these for every brand regardless of volume.

---

## 8. API endpoints

All under `/api/email` (signed-in, Marketing division + brand access, as today) unless marked public. JSON in/out; `rev` for edits; `audit()` on every change.

**Brands and settings**
| Method | Path | Who |
|---|---|---|
| GET | `/brands` | staff (own brands) |
| POST / PUT | `/brands`, `/brands/:id` | admin |
| GET / PUT | `/senders/:brand` (exists) | admin |
| POST | `/senders/:brand/check-dns` | admin |
| PUT | `/senders/:brand/reviewers` | admin |

**Contacts, directories, tags, fields**
| Method | Path |
|---|---|
| GET | `/subscribers?brand=&q=&status=&basis=&review=&tag=&directory=&segment=&page=` (exists, extended) |
| GET / PUT | `/subscribers/:id` (brand-scoped view) |
| POST | `/subscribers/:id/subscriptions/:brand` (add/change basis + evidence) |
| POST | `/subscribers/:id/subscriptions/:brand/unsubscribe` (exists) |
| GET | `/subscribers/:id/history?brand=` (consent log + events) |
| GET / POST / PUT | `/directories`, `/directories/:id` |
| POST | `/imports`, `/imports/:id/dry-run`, `/imports/:id/chunks` (exists), `/imports/:id/finish` |
| POST | `/evidence/:id/snapshot` (upload; UPLOADS allowlist) |
| GET / POST | `/review?brand=` · `/review/approve` · `/review/reject` (bulk by ids or directory page) |
| GET / POST / DELETE | `/tags`, `/subscribers/:id/tags` |
| GET / PUT | `/fields/:brand` |

**Segments, templates, assets**
| Method | Path |
|---|---|
| GET / POST / PUT / DELETE | `/segments`, `/segments/:id` |
| POST | `/segments/preview` (rules → counts: matched, eligible, blocked by reason) |
| GET / POST / PUT | `/templates`, `/templates/:id`, `/templates/:id/versions` |
| POST | `/templates/:id/approve` |
| GET / POST | `/assets?brand=` (upload; UPLOADS allowlist), `/assets/:id` |

**Mailings**
| Method | Path |
|---|---|
| GET / POST / PUT | `/mailings`, `/mailings/:id` (exists, extended) |
| POST | `/mailings/:id/preview` (render for a sample contact) · `/mailings/:id/check` · `/mailings/:id/test` (exists) |
| POST | `/mailings/:id/audience` (eligible/blocked counts and samples) |
| POST | `/mailings/:id/submit` · `/approve` · `/request-changes` · `/withdraw` |
| POST | `/mailings/:id/send` · `/schedule` · `/pause` · `/resume` · `/cancel` (exist; now require Approved) |
| GET | `/mailings/:id/report` · `/mailings/:id/recipients?status=&reason=` · `/mailings/:id/links` |
| GET | `/calendar?from=&to=&brand=` |

**Compliance, analytics, automations, forms, replies**
| Method | Path |
|---|---|
| GET | `/compliance?brand=` (summary) · `/compliance/expiring` · `/compliance/export?brand=` (Owner only; CSV of evidence and log) |
| GET / POST / DELETE | `/suppressions` (exists; brand-scoped) |
| GET | `/analytics?brand=&from=&to=` · `/analytics/campaign/:id` |
| GET / POST / PUT | `/automations`, `/automations/:id`, `/automations/:id/approve`, `/automations/:id/runs` |
| GET / POST / PUT | `/forms`, `/forms/:id` |
| GET / PUT | `/replies`, `/replies/:id` · POST `/replies/:id/create-pnc` (JD&Co staff only) |

**Public (no sign-in; rate-limited per IP)**
| Method | Path | Notes |
|---|---|---|
| GET / POST | `/u/:token` | exists |
| GET / POST | `/p/:token` | preference centre |
| POST | `/f/:formId` | sign-up; checks `Origin` against `allowed_origins`, honeypot + time check, rate limit; sends confirmation |
| GET | `/f/confirm/:token` | double opt-in confirmation → `express_written` with full evidence |
| GET | `/e/a/:assetId/:hash` | email images; immutable caching |
| POST | `/hooks/ses?token=` | SNS, signature-verified |

---

## 9. Security and privacy

### 9.1 Separation from client records
- Marketing tables never reference `clients`, `matters`, `pncs` or files, except `email_replies.pnc_id`, which is set only by an explicit "Create PNC" action by JD&Co staff.
- Marketing-only users (no JD&Co division) never see firm data, and JD Law's marketing list is visible only to users with Marketing **and** JD&Co access (as today).
- Client lists are never imported into marketing lists automatically. Importing clients as marketing contacts requires an explicit import with a consent basis, like any other.

### 9.2 Access control
- Roles per brand from `mc_roles`: Viewer (read reports), Contributor (draft), Reviewer (approve), Manager (approve + send + settings for that brand). Administrators: all brands. Owner: compliance export, deletion, overrides of the circuit breaker.
- Approver ≠ author, enforced on the server.
- Exports of contact data: Owner only, logged in `audit` with the count and filter.

### 9.3 Tracking and personal information
Click and open tracking are personal information. Click tracking is on by default (needed to measure campaigns). Open tracking is **off by default** (it's unreliable since Apple Mail Privacy Protection, and it's more intrusive); brands can turn it on. The privacy policy linked in each footer must mention tracking.

### 9.4 Public endpoints
- Tokens: HMAC-SHA256 with key ids; preference/unsubscribe tokens bind subscriber + brand (+ mailing). Double-opt-in tokens are random, stored hashed, expire in 7 days.
- Rate limits on `/u`, `/p`, `/f` (per IP and per token); no account enumeration (same response whether or not an email exists).
- Forms: `Origin` allowlist, honeypot field, minimum fill time; never auto-subscribe without confirmation when `double_opt_in = 1`.
- Images served from `/e/a/…` are public by design: Momentum refuses to attach marketing assets that came from client files, and strips EXIF data on upload.

### 9.5 Integrity and audit
- `consent_evidence`, `consent_log`, `mailing_approvals`, `email_events` are append-only (triggers).
- Every change to brands, senders, mailings, templates, segments, automations, suppressions and subscriptions writes to `audit`.
- Permanent delete of a contact (Owner) removes personal data but keeps a suppression hash (SHA-256 of the normalised address) so they aren't re-imported and emailed.

### 9.6 Data location
SES `ca-central-1`, server in Toronto. Note: database backups are currently in Akamai Chicago (to be moved to Canada); marketing contact data will be included in those backups.

---

## 10. Phases and acceptance criteria

### Phase 1 — Email Campaign MVP (target: winter campaign)
Build:
- Fix the six defects in §0.
- `email_brands` (add the four new brands), per-brand domains/configuration sets, DNS check.
- Consent bases and evidence (§4.2, §5.1), review queue for published/disclosed contacts, consent log.
- Directories, extended import with dry run, address checks.
- Segments (province, job title, organization type, industry, tags, directories).
- Block templates (header, text, image, button, divider, footer) + existing Markdown/HTML.
- Approval workflow (submit / approve / changes) incl. JD Law licensee approval.
- Send-time gate with skip reasons; fair per-brand queue.
- `email_events` for delivery, bounce, complaint, click; mailing report.
- Preference centre; `mailto:` unsubscribe; key-id tokens.

Done when:
- A JD Law mailing can't be sent until a reviewer and a lawyer approve it, and editing it afterwards requires re-approval.
- A contact with only a directory listing and no approved evidence is skipped with the reason shown.
- A one-click unsubscribe from Gmail's button stops the next mailing to that person for that brand only.
- A forged SNS message is rejected; a real one is recorded once even if delivered twice.
- Unsubscribe from Law Girl leaves the person's JD Law subscription unchanged.
- Tests cover each gate rule, the approval state machine, SNS signature verification, segment compilation (including injection attempts), and rendering of every block in the email clients listed in §6.3 (via a rendering test service or manual checklist).

### Phase 2 — Professional platform
Canva image import, template library with versions and approval, campaign calendar across brands, personalisation with custom fields, sign-up forms with double opt-in, brand-level analytics and Command Centre metrics feed, warm-up plans.

### Phase 3 — Automation
Automations (welcome series, follow-ups, re-engagement), reply capture and "Create PNC/opportunity", website enquiry integration with the existing web intake (`webintake.ts`), consent-expiry reminders to staff.

### Phase 4 — Intelligence
A/B tests, AI-assisted drafting (drafts only), conversion tracking, send-time optimisation, deliverability dashboard (Postmaster/SES reputation).

---

## 11. Winter campaign: "Before Disaster Strikes"

| Component | Status | Needed before sending |
|---|---|---|
| Ontario and Alberta directories | Built | Import into Momentum as directories with source URLs and snapshots |
| Campaign copy | Written | Into a JD Law block template; lawyer approval (Law Society marketing rules) |
| Canva design | Created | Export images; email must keep live text, not only images |
| Landing page, sub-pages, resources | Published | UTM-tagged links |
| Momentum Phase 1 | To build | §10 |
| JD Law marketing subdomain + SES identity | To configure | DKIM, MAIL FROM, DMARC; warm-up |
| **Consent reconciliation** | Required | Every contact needs a basis + evidence; published-address contacts need relevance notes and review |
| Unsubscribe and delivery testing | Required | Seed-list tests to Gmail, Outlook, Apple, Yahoo; one-click unsubscribe tested |

**Key risk:** if most directory contacts were collected from published web pages, many may not qualify for implied consent (relevance and "no solicitation" checks), and CASL penalties are significant. Recommendation: send the first wave only to contacts with express consent or a current business relationship, plus published-address contacts that pass review with clearly role-relevant content; grow express consent through the landing page sign-up form.

**Warm-up:** a new marketing subdomain shouldn't send thousands of messages on day one. Plan 2–4 weeks of gradual volume before the bulk of the directories.

---

## 12. Costs

Illustrative, using AWS's listed pay-as-you-go rate (check the account's plan, since new accounts may default to a paid plan with different per-message rates):

| Contacts | Campaigns/month | Emails/month | At US$0.10/1,000 | Annual |
|---|---|---|---|---|
| 10,000 | 4 | 40,000 | US$4 | US$48 |
| 25,000 | 4 | 100,000 | US$10 | US$120 |

Plus: attachments (not recommended; link instead), optional Virtual Deliverability Manager (listed at about US$0.07/1,000 extra), and no dedicated IP at this volume. The main cost is building and maintaining the module.

Sources: [Amazon SES pricing](https://aws.amazon.com/ses/pricing/), [Amazon SES pricing plans announcement (July 2026)](https://aws.amazon.com/about-aws/whats-new/2026/07/amazon-ses-pricing-plans/), [CRTC: CASL guidance on implied consent](https://crtc.gc.ca/eng/com500/guide.htm), [Bennett Jones on the Blackstone decision](https://www.bennettjones.com/Insights/Blogs/2016/11/CRTC-Assesses-Conspicuous-Publication-Basis-of-Implied-Consent-in-CASL-Enforcement-Decision), [Google: Email sender guidelines FAQ](https://support.google.com/a/answer/14229414), [AWS: bulk sender changes at Gmail and Yahoo](https://aws.amazon.com/blogs/messaging-and-targeting/an-overview-of-bulk-sender-changes-at-yahoo-gmail/).

---

## 13. Decisions needed from Jasmine

1. **Brands**: confirm the ten brands, the exact names (e.g. "The Private Lender Stack" vs "Lenders"), and which division each belongs to (Regulate Licensing and Mitigate Insurance Risk have none yet).
2. **Sending domains**: which domain each brand sends from, and approval to create `news.` subdomains in DNS.
3. **Reviewers**: who can approve mailings for each brand; which lawyers approve JD Law mailings.
4. **Implied consent policy**: whether Momentum may use `implied_published` at all, and who reviews those contacts.
5. **Tracking**: confirm click tracking on and open tracking off by default.
6. **Retention**: confirm the periods in §5.5.
7. **Frequency cap**: default 1 marketing email per person per brand every 3 days?
