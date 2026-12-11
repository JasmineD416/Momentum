# Taking Momentum live (GitHub + Akamai)

## Current setup (live since 2026-11-24)

- **Address:** https://www.momentumjd.com (domain registered at GoDaddy, DNS in Cloudflare: `A` records for `@` and `www` to `172.105.0.58`, **DNS only**, so Caddy issues the certificate). `momentumjd.com` and the old https://172-105-0-58.sslip.io forward to it (`MOMENTUM_REDIRECT_FROM` in `/opt/momentum/.env`). To change the address: point DNS at the server, change `MOMENTUM_DOMAIN`, `PUBLIC_BASE_URL` and `MOMENTUM_REDIRECT_FROM` in `/opt/momentum/.env`, add the new `/auth/callback` address to the Google client, and redeploy.
- **Server:** Akamai Linode `momentum`, Toronto, `172.105.0.58`. Root can't sign in over SSH; use **LISH Console** in Cloud Manager.
- **Deploying:** from this computer, `bash scripts/deploy.sh`. It copies the committed code to the server, which builds and restarts it. It uses the key `~/.ssh/momentum-deploy`. GitHub keeps the code and runs the tests; it doesn't deploy.
- **Sign-in:** Google client "Momentum" in Google Cloud project `momentum-514719`, Internal (only @jdlawyers.ca). To replace its secret, run `deploy/set-google.ps1` in Windows PowerShell.
- **Backups:** nightly Akamai Backups are on. Continuous backups (Litestream) to the Chicago bucket `jdco-momentum-backups` start once `BACKUP_ACCESS_KEY` and `BACKUP_SECRET_KEY` are filled in on the server, with `COMPOSE_PROFILES=backup` added.
- **Email:** off until section 13 is done.

The steps below are the original full guide. Steps 1–10 are done, except the DNS name (step 6) and the backup key (step 4).

The code lives on **GitHub**. Each time a change reaches the `main` branch, GitHub Actions tests it, builds a server image and updates your **Akamai (Linode)** server. Staff sign in with Google, through sign-in built into Momentum.

Steps marked **You** need your own accounts and passwords, so only you can do them. Everything else is a command you can run, or Claude can run for you.

Plan for about two hours. Costs, roughly:
- Server: Linode Shared CPU 2 GB, about US$12 a month.
- Akamai Backups: about US$3 a month.
- Object Storage: about US$5 a month for backups.
- GitHub and Google sign-in: free.

```
GitHub (code) ──push to main──▶ GitHub Actions: test → build image → update the server
                                                                     │
Staff ──HTTPS──▶ Akamai server in Toronto: Caddy (HTTPS) → Momentum (Node) → SQLite file
                                                                     └─▶ Litestream → Akamai Object Storage (backups)
```

---

## Before you start: where the data is stored

Run the server in Akamai's **Toronto (ca-central)** region, and the database stays on a disk in Canada. Email addresses also go to Amazon SES in Canada (`ca-central-1`) when mail is sent. Backups go wherever you create the Object Storage bucket in step 4. Confirm this fits the firm's privacy and Law Society obligations before importing real client records.

---

## 1. GitHub repository (You, or Claude with your go-ahead)

1. In your GitHub organization, create a **private** repository named `momentum`, and don't add a README.
2. Push this folder to it (Claude can do this once you say which organization):

   ```bash
   git remote add origin https://github.com/YOUR-ORG/momentum.git
   ```

   ```bash
   git push -u origin main
   ```

3. Turn on two-factor authentication for everyone with access: **Organization › Settings › Authentication security**.
4. Protect `main`: **Repository › Settings › Rules** › require a pull request and the **Test** check before merging.

## 2. Akamai server (You)

1. Sign in to **cloud.linode.com** (Akamai Cloud Manager).
2. **Create › Linode**:
   - Image: **Ubuntu 24.04 LTS**.
   - Region: **Toronto, CA**.
   - Plan: **Shared CPU › Linode 2 GB**.
   - Label: `momentum`.
   - Use a long root password, and add **your own** SSH key.
   - Turn on **Backups**.
3. **Create › Cloud Firewall** named `momentum`. Inbound policy: drop, with rules allowing **SSH (22)**, **HTTP (80)** and **HTTPS (443)**. Attach it to the Linode.
4. Note the Linode's **IPv4 address**.

## 3. Prepare the server (one command each)

Make a key that GitHub will use to deploy. Run it on your computer, in this folder:

```bash
ssh-keygen -t ed25519 -N "" -C github-deploy -f momentum-deploy
```

This creates `momentum-deploy` (private) and `momentum-deploy.pub` (public). Never commit the private file; you'll paste it into GitHub in step 8, then delete it.

Copy the setup script to the server and run it. It installs Docker, firewall rules and automatic security updates, and creates a `deploy` user:

```bash
scp deploy/setup-server.sh root@SERVER-IP:
```

```bash
ssh root@SERVER-IP "bash setup-server.sh '$(cat momentum-deploy.pub)'"
```

## 4. Backup storage (You)

1. **Cloud Manager › Object Storage › Create bucket**, named for example `jdco-momentum-backups`. Pick **Toronto** if it's offered for Object Storage. If not, choose the nearest region; your backups then sit outside Canada.
2. **Access keys › Create access key**, limited to that bucket with **Read/Write**. Keep the access key and secret for step 7.
3. Note the bucket's **endpoint**, for example `https://REGION.linodeobjects.com`.

## 5. Google sign-in (You)

1. Go to **console.cloud.google.com**, signed in with the firm's Google Workspace admin account, and create a project named `Momentum`.
2. **Google Auth Platform › Branding:**
   - App name: Momentum.
   - Support email: yours.
   - Authorized domain: `jdlawyers.ca`.
3. **Audience:**
   - Choose **Internal** if every staff member signs in with an `@jdlawyers.ca` Google Workspace account.
   - Otherwise choose **External** and publish the app.
4. **Clients › Create client › Web application:**
   - Name: Momentum.
   - **Authorized redirect URI:** `https://momentum.jdlawyers.ca/auth/callback`.
5. Copy the **Client ID** and **Client secret** for step 7.

## 6. Web address (You)

Wherever `jdlawyers.ca`'s DNS is managed (Akamai Edge DNS, Linode DNS Manager, or your registrar), add:

```
momentum.jdlawyers.ca   A      SERVER-IPv4
momentum.jdlawyers.ca   AAAA   SERVER-IPv6   (optional)
```

The server gets its HTTPS certificate automatically on first start, once this record points at it.

## 7. Server settings (You)

Sign in to the server as `deploy` and create the settings file from the template `deploy/server.env.example`:

```bash
ssh -i momentum-deploy deploy@SERVER-IP
```

```bash
nano /opt/momentum/.env
```

Fill in:
- `MOMENTUM_IMAGE=ghcr.io/YOUR-ORG/momentum`, in lower case.
- The web address.
- `OWNER_EMAIL=jasmine@jdlawyers.ca`.
- The Google client ID and secret.
- The backup bucket, endpoint and keys.
- A `SESSION_SECRET`. Generate one on the server with `openssl rand -base64 48`.

Leave the email settings until section 13. Then lock the file:

```bash
chmod 600 /opt/momentum/.env
```

## 8. Connect GitHub to the server (You)

In the repository: **Settings › Environments › New environment** `production`. Optionally add yourself as a required reviewer, so every deploy waits for your click. Add these to the environment:

| Kind | Name | Value |
|---|---|---|
| Secret | `DEPLOY_HOST` | the server IP |
| Secret | `DEPLOY_SSH_KEY` | the whole contents of `momentum-deploy` (the private file) |
| Secret | `DEPLOY_KNOWN_HOSTS` | the output of `ssh-keyscan SERVER-IP` |
| Variable | `PUBLIC_URL` | `https://momentum.jdlawyers.ca` |

Then delete the local `momentum-deploy` private key file. If you ever need a new one, repeat step 3's key command and update the secret.

## 9. First deploy

Push to `main`, or open **Actions › Deploy › Run workflow**. The workflow:
1. Runs the tests.
2. Builds the image and stores it privately in GitHub's container registry.
3. Copies `deploy/compose.yml`, `Caddyfile` and `litestream.yml` to `/opt/momentum`.
4. Starts the app, Caddy and the backup streamer.
5. Waits for `https://momentum.jdlawyers.ca/healthz` to answer.

The database tables are created automatically on first start.

## 10. First sign-in (You)

1. Open the site and choose **Sign in with Google** with `jasmine@jdlawyers.ca`. You'll land on the Overview as Owner.
2. Check that it's locked: in a private window, sign in with a Google account that isn't a member. Momentum should say it isn't a Momentum member and show nothing else.

## 11. Add staff

**People and access › Add staff member.** Use each person's exact Google sign-in email, then tick their divisions. Only you can grant JD&Co Law Firm, Accounting and JD Publishing. That's the only list: anyone not on it, or turned off, can't get in. Have each person sign in once; their row then shows **Signed in: Yes**.

## 12. Import your client records

The import files are in Box: **#Clients - JD&Co › Momentum import - live app (2026-10-26)**.

In **Administration › Import records**, import them in this order. For each one: choose the type, choose the file, **Preview**, check the rows, then **Commit**.

1. Clients: `1-clients.csv` (30)
2. Matters: `2-matters.csv` (30: 28 Open and 2 Transferred)
3. Client expenses: `3-client-expenses-part-1.csv` (64)
4. Client expenses: `4-client-expenses-part-2.csv` (64)

Expected totals afterwards: **$20,990.79 CAD** and **$39.57 USD**. Four expenses with no date or amount were left out:
- two MTO searches
- LAWPRO for J1164
- the Ontario Courts portal fee for J1165

Add them by hand once you have the details.

## Backups (check before relying on it)

There are three layers:
- **Litestream:** streams every database change to Object Storage within about a second, and keeps 30 days.
- **Akamai Backups:** a nightly copy of the whole server.
- **Your own export:** a copy you download yourself, described below.

Make an offline copy (weekly, for example), and keep it in a restricted Box folder:

```bash
ssh deploy@SERVER-IP "cd /opt/momentum && docker compose run --rm -v /tmp:/out backup restore -o /out/momentum-backup.db /data/momentum.db"
```

```bash
scp deploy@SERVER-IP:/tmp/momentum-backup.db .
```

Rehearse a restore once before importing more data. Open the downloaded copy with any SQLite viewer and check the client count.

## 13. Email sending (replaces Sender and HubSpot email)

Momentum sends mass email through **Amazon SES**, which costs about **US$0.10 per 1,000 emails**. Momentum handles the lists, consent, unsubscribes, bounces and the send queue; SES delivers the mail. Plan for an afternoon, plus about a day waiting for Amazon to approve production sending.

No software can guarantee the inbox. What keeps mail out of spam is:
- an authenticated domain (DKIM, SPF, DMARC)
- only emailing people who agreed to it
- one-click unsubscribe
- removing bounces and complainers
- warming up new domains slowly

Momentum enforces the parts it can; the DNS records and warm-up below are yours.

### 13.1 Amazon account and domains (You)

1. Sign up at **aws.amazon.com** with the firm's email and turn on two-factor authentication for the root user.
2. Switch the region (top right) to **Canada (Central) ca-central-1**.
3. **Amazon SES › Identities › Create identity › Domain**, once per sending domain (for example `lawgirl.ca`, `cbpla.ca`, `jdlawyers.ca`).
   - Choose **Easy DKIM, RSA 2048**.
   - Under **Custom MAIL FROM domain**, use `mail.<domain>`.
4. SES shows DNS records: three DKIM `CNAME`s, plus an `MX` and a `TXT` (SPF) for the MAIL FROM domain. Add them wherever each domain's DNS is hosted. Also add a DMARC record:

   ```
   _dmarc.<domain>   TXT   v=DMARC1; p=none; rua=mailto:dmarc@<domain>
   ```

   Once mail has gone out cleanly for a month, change `p=none` to `p=quarantine`.
5. Wait until each identity shows **Verified**, usually under an hour. In Momentum, **Email lists › Check domain** shows the same status.
6. **SES › Account dashboard › Request production access.**
   - Mail type: Marketing.
   - Describe how you work: people opt in or are recent clients and inquirers, every email has one-click unsubscribe and a postal address, and bounces and complaints are suppressed automatically.
   - Until this is approved, SES only sends to addresses you verified yourself.

### 13.2 Bounces and complaints back to Momentum (You)

1. On the server, run `openssl rand -hex 32` and keep the result as your **SES_WEBHOOK_TOKEN**.
2. **Amazon SNS › Topics › Create topic** (Standard), named `momentum-ses-events`. Copy its ARN.
3. Create a subscription on the topic:
   - Protocol: **HTTPS**.
   - Endpoint: `https://momentum.jdlawyers.ca/hooks/ses?token=<SES_WEBHOOK_TOKEN>`.
   - It confirms itself once step 13.4 is done.
4. **SES › Configuration sets › Create set** named `momentum`. Add an **event destination**:
   - Event types: **Hard bounces**, **Complaints**, **Deliveries** and **Clicks** (add **Opens** only for a brand that turns on open tracking).
   - Momentum checks Amazon's signature on every notification and ignores anything older than a day or sent twice.
   - Destination: **Amazon SNS**, using the topic above.

The unsubscribe page (`/u/…`) and this notification address (`/hooks/ses`) are open to the public by design; everything else needs a Momentum sign-in.

### 13.3 Sending key (You)

**IAM › Users › Create user** `momentum-mailer`, with no console access and only this inline policy:

```json
{ "Version": "2012-10-17", "Statement": [{ "Effect": "Allow", "Action": ["ses:SendRawEmail", "ses:SendEmail", "ses:GetEmailIdentity"], "Resource": "*" }] }
```

Create an **access key** for it (use case: application running outside AWS). Never paste it into chat, GitHub or a committed file.

### 13.4 Connect Momentum

In `/opt/momentum/.env` on the server, fill in:
- `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`
- `SES_TOPIC_ARN`
- `SES_WEBHOOK_TOKEN`
- `EMAIL_SIGNING_SECRET`: generate it with `openssl rand -base64 48`. It signs unsubscribe links, and changing it later breaks links in emails already sent.

Then restart:

```bash
ssh deploy@SERVER-IP "cd /opt/momentum && docker compose up -d"
```

The server sends queued mail once a minute, `SEND_BATCH_SIZE` messages at a time. The default is 100 a minute, about 144,000 a day.

### 13.5 Set up each business and move lists over

1. **Email lists › Sender** for each business:
   - from name, and a from address on its verified domain
   - reply-to: someone must read it, because people can also unsubscribe by emailing it, and that must be acted on within 2 days
   - postal address, **contact line** (phone, email or web address; required by law) and logo
   - a **daily limit of 200** to start
   Then **Check domain**. A brand only sends once its domain shows **Verified** (DKIM and the MAIL FROM domain) and its **Brand settings** status is **Active**. For JD Law, every mailing also needs a lawyer's approval; add lawyers under Brand settings.
2. Export **subscribed contacts only** from Sender (Subscribers › Export) and HubSpot (Contacts › Export). Leave out unsubscribed, bounced and spam-complaint contacts. If you have those lists, import them into **Blocked addresses** so they're never emailed.
3. **Import contacts** per business. Choose the consent that applies, and where it came from:
   - express: they signed up
   - implied: a purchase within 2 years, or an inquiry within 6 months
   - published or disclosed business addresses: these wait in the **Review queue** until a reviewer checks the source page and the relevance note
4. Every mailing is approved by someone other than its author before it can be sent; editing it afterwards needs a fresh approval. Send each new mailing to yourself first (**Send me a test**) and check it in Gmail and Outlook.
5. **Warm up** each new domain:
   - About 200 a day the first week, then roughly double each week (400, 800, 1,600 …) while bounces stay under 2% and spam reports under 0.1%. Raise the daily limit as you go.
   - Momentum queues anything over the limit for the next day.
   - It pauses a mailing on its own if bounces pass 5% or spam reports pass 0.3%.
6. Register each domain with **Google Postmaster Tools** (postmaster.google.com) to watch your Gmail reputation.
7. Keep Sender and HubSpot until each business has sent a few clean mailings from Momentum, then cancel them.

### 13.6 Sign-up forms, images and warm-up

- **Warm-up:** under **Sender**, tick **Warm-up** for each new domain. Momentum starts at the first-week number (200 is usual) and multiplies it each week, never above the daily limit. The overview shows "(warming up)" until it reaches the limit.
- **Sign-up forms** (**Email lists › Sign-up forms**, administrators):
  - The wording must name the brand and say people can unsubscribe at any time. Never pre-tick the box.
  - Add every website the form will sit on (for example `https://lawgirl.ca`). Sign-ups from other sites are refused.
  - Paste the **embed code** into an HTML block on the site, or share the form's own link.
  - People are added only after they click the link in the confirmation email, which comes from the brand's sender. So the brand's domain must show **Verified** before a form will send anything.
- **Images** (**Email lists › Images**): for Canva designs, use Share › Download as PNG or JPG and upload them here. Images are served publicly at `/e/a/…` because email apps fetch them without signing in, so upload marketing images only.
- **Command Centre:** each brand's monthly email totals appear in the Command Centre's results every hour, with the source "Momentum email". The Email Analytics page has a button to update them right away.
- **Spam complaints over 0.1%** across a brand's last 7 days block that brand's new mailings until Jasmine allows each one on the mailing page.

### 13.7 Automations, replies and website enquiries

- **Automations** (**Email lists › Automations**): build the steps, send for review (someone other than the author; a lawyer too for JD Law), then an administrator or marketing manager clicks **Switch on**.
  - Every email template it uses must be approved first. Approval fixes those template versions; any change to the automation needs approving again, and it must be paused to change it.
  - Only people who meet the trigger after it's switched on are started. Each email still goes through the consent checks, the daily limit and the frequency cap. An email the cap holds back waits up to 14 days.
  - People leave as soon as they unsubscribe or their consent ends. A brand whose spam complaints pass 0.1% pauses its automations, and you get an alert.
- **Replies** (**Email lists › Replies**):
  - Set each brand's **Reply-to** under Sender to a mailbox someone reads.
  - An administrator creates a link under **Replies › Reply forwarding**, and the mailbox forwards a copy of each message to it (Power Automate, Zapier or a Mailgun route). Momentum files each reply under the brand, contact and mailing.
  - Replies that land elsewhere can be added with **Log a reply**. Use **Unsubscribe them** for anyone asking to stop (CASL: within 10 business days).
- **Website enquiries:** in **PNCs › Website contact form**, **Email list** can also add enquirers to a brand's list. Choose either only people who tick an unticked box (express consent, with the box's exact wording pasted in) or everyone who enquires (implied consent for 6 months).
- **Reminders:** reviewers and managers get an alert when a brand's implied consent ends for contacts within 30 days, and when published or disclosed addresses were approved over a year ago.

## 14. Fax Centre (Telnyx)

Momentum's Fax Centre (sidebar › Fax Centre) sends and receives faxes through Telnyx Programmable Fax. Until the steps below are done it works in **draft-only** mode: staff can prepare faxes, but nothing is sent. Don't publish the number until the acceptance tests in the developer brief (section 25) have passed.

### 14.1 Telnyx account and number (You)

1. Create a Telnyx account in the firm's name (the firm owns the account and the number). Before buying, confirm with Telnyx: a Toronto (416) number with inbound and outbound fax, Canadian per-page rates, where documents are processed and stored, and their data processing agreement and subprocessors.
2. In Mission Control: **Programmable Fax › Fax applications › Add**. Set the webhook URL to `https://<your Momentum address>/hooks/fax/telnyx` (Fax Centre › Settings shows the exact address). Turn off Telnyx's own email delivery and media storage.
3. Buy the number and assign it to that fax application.
4. **API keys › Create API key** (this is a secret). **Keys & credentials › Public key**: copy the public key (not secret).
5. Set a daily spending limit on the outbound profile as a backstop.

### 14.2 Connect Momentum (You or a developer)

Add to `/opt/momentum/.env` on the server, then restart (`docker compose up -d`):

```
FAX_PROVIDER=telnyx
TELNYX_API_KEY=<API key>
TELNYX_CONNECTION_ID=<fax application id>
TELNYX_PUBLIC_KEY=<public key, base64>
FAX_MEDIA_SECRET=<generate: openssl rand -base64 48>
```

Telnyx fetches each outgoing fax from a signed Momentum link that expires after two hours; incoming faxes are downloaded straight away (Telnyx's own link lasts about ten minutes). Webhooks are checked with the public key and refused if they're more than five minutes old.

### 14.3 Settings in Momentum (You)

Fax Centre › Settings › Edit settings: the fax number, cover sheet details, management emails, intake staff, the "Send notices from" address (on a domain verified in Amazon SES, section 13), retries, the Box correspondence folder name and the rates. Upload the approved JD&Co logo for the cover sheet and check **Preview cover sheet**.

### 14.4 Box filing (optional)

Without it, staff file faxes in Box themselves and paste the link. To let Momentum file them: in the Box Developer Console create a **Custom App** with **Server Authentication (Client Credentials Grant)**, scope *Write all files and folders*, have a Box admin authorize it, and make its service account a collaborator (Editor) on the client folders. Then add `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET` and `BOX_ENTERPRISE_ID` to the server's .env. Each matter needs its Box folder link, with a subfolder named as in Settings (default "Correspondence").

### 14.5 Test before publishing the number

Send single- and multi-page faxes to a Canadian and a US fax machine; receive from a fax machine and an online fax service; send to a busy line and a wrong number; check the cover sheet, the confirmation PDF, emails, the daily report and Box filing. Record the results.

### 14.6 Virus scanning (optional; needs a bigger server)

Momentum can scan every uploaded file and every received fax with ClamAV before using it. ClamAV needs about 1.2 GB of memory and the server has 2 GB, so first resize the Linode to 4 GB (Akamai Cloud Manager › the Linode › Resize; a few minutes of downtime). Then in `/opt/momentum/.env` set `COMPOSE_PROFILES=antivirus` (add it to any existing profiles, e.g. `backup,antivirus`) and `CLAMAV_HOST=clamav`, and run `docker compose up -d`. The first start downloads virus definitions (a few minutes); they update themselves after that. While scanning is on, a file that can't be scanned is refused, an infected upload is refused, and an infected received fax is kept but can't be opened. Fax Centre › Settings shows whether scanning is on.

## 15. Phone system (Telnyx, replaces RingCentral)

Momentum answers the Ontario and Alberta lines through a Telnyx TeXML application: it decides who rings (Phone settings), records every call, takes voicemails, turns new callers into PNCs and sends the nightly and weekly emails. Staff answer on a SIP softphone app. Menu names in the Telnyx portal change from time to time: if a step looks different, look for the closest match.

The order matters: set everything up on **new Telnyx test numbers**, test with real calls (15.8), and only then port the RingCentral numbers (15.9). **Keep RingCentral active until Telnyx confirms the port is complete**, or the numbers can be lost.

### 15.1 Server setting (You)

Make the webhook secret and add it to `/opt/momentum/.env` on the server, then run `docker compose up -d` in `/opt/momentum`:

```
openssl rand -hex 32
```
```
PHONE_WEBHOOK_TOKEN=<the 64 characters it printed>
```

`TELNYX_API_KEY` and `TELNYX_PUBLIC_KEY` are already there from the Fax Centre (section 14.2); the phone system uses the same ones (the key lets Momentum copy voicemail audio; the public key checks Telnyx's signatures). Phone settings › Connection to Telnyx should then say **Ready**, and shows the exact web addresses for the steps below. The token is a secret: it's in those addresses, so don't paste them anywhere but Telnyx.

### 15.2 Test numbers (You)

**Numbers › Search & Buy**: one Ontario number (416, 647 or 437) and one Alberta number (403, 587 or 825 for Calgary, 780 for Edmonton), voice enabled. In Momentum, Phone settings › Lines › Edit: put each in **Telnyx number**.

### 15.3 The TeXML application (You)

1. **Voice › Programmable Voice › TeXML Applications › Add**. Name: **Momentum Phones**.
2. **Voice URL** (POST): the TeXML Voice URL from Phone settings, `https://www.momentumjd.com/hooks/phone/<token>/inbound`.
3. **Status callback** (POST): `https://www.momentumjd.com/hooks/phone/<token>/call-status`.
4. **Fallback URL**: see 15.6.
5. Assign the outbound voice profile (the fax one is fine) and save.
6. **Numbers › My Numbers**: set both test numbers' connection to **Momentum Phones**.

### 15.4 A phone login for each person (You)

For Nerissa, Jomel and Rachelle:

1. **Voice › SIP Trunking › Add**, type **Credentials**. Username: `momentumnerissa` (and so on); a strong password, kept by that person (it's their phone login; Momentum never sees it).
2. **Outbound**: the outbound voice profile, and the **caller ID number** of the line they usually call from, so clients see Momentum's number.
3. In Momentum, Phone settings › People › Edit: link each person to their staff member and type the same SIP username.

Each person installs a softphone on their computer and cell and signs in with their username, password and server `sip.telnyx.com`. Zoiper is free on desktop; on a cell, choose an app with **push notifications** (Zoiper's paid version or Groundwire), or the phone can miss calls while the app is in the background. In every app: **call waiting OFF** (a second caller then rolls over to the backup instead of beeping in), ringtone and notifications **ON**, allowed to run in the background. Incoming calls show **Momentum Ontario** or **Momentum Alberta**, so staff know which greeting to use.

### 15.5 After-hours AI assistant (You)

1. **AI › AI Assistants › Create**. Paste the greeting and instructions from `deploy/phone-ai-assistant.md`, and add its `save_message` webhook tool.
2. Pick a natural voice and test it with the portal's **Call** button.
3. Copy the assistant ID (starts with `assistant-`) into Phone settings › General › **After-hours AI assistant ID**. Until it's set, after-hours callers reach the line's general voicemail instead.

### 15.6 Safety net: forward to a cell phone if Momentum can't answer (You)

If Momentum doesn't answer Telnyx (server down, or slow to respond), Telnyx uses the TeXML application's **Fallback URL**. Point it at an instruction kept at Telnyx, not on Momentum's server, that forwards the call to a cell phone:

1. In Telnyx, create a **TeXML Bin** with (the cell number in place of the 10 digits):
   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <Response><Dial timeout="25"><Number>+14165550123</Number></Dial></Response>
   ```
2. Copy its address into the TeXML application's **Fallback URL** and save.
3. If the portal has no TeXML Bins, use each number's **call forwarding › on failure** setting (Numbers › My Numbers › the number › Voice) to the same cell number, and tell Claude, which can add the fallback another way.

Deploys don't need the fallback: `scripts/deploy.sh` builds the new version first, waits until no call is ringing or leaving a voicemail, then switches over in a few seconds while Caddy holds Telnyx's requests. Answered calls stay connected through a deploy.

### 15.7 Settings in Momentum (You)

Phone settings: shifts and backups (already the brief's schedule), ring time (20 seconds), each line's voicemail greeting, holidays for each province, the **intake person** and alert sender address (**Intake alerts**; an address on a domain verified in Amazon SES, like the Fax Centre's), and the **report recipients** and times (**Nightly and weekly emails**).

### 15.8 Test with real calls before porting (You and the team)

With everyone's app signed in, on the test numbers. Times are Eastern; Phone calls (Phone Centre › Calls) shows each call as it happens.

- [ ] **Morning (8–11):** call Ontario. Nerissa rings. Hang up without answering: after 20 seconds it goes to the Ontario greeting; leave a voicemail.
- [ ] **Morning, Alberta:** call Alberta. Nerissa rings, then Rachelle after 20 seconds.
- [ ] **On a call:** while Nerissa is on a call, call Alberta: Rachelle rings straight away. Call Ontario: it goes straight to voicemail.
- [ ] **Midday (11–5):** call Ontario while Jomel is on a call: Nerissa rings. After 5 pm: Rachelle rings instead.
- [ ] **Nobody free:** with the primary and backup both busy or not answering, the caller hears the general voicemail greeting.
- [ ] **Voicemail:** in Momentum, the voicemail plays on the Phone calls page and on the PNC; the transcript appears within a few minutes.
- [ ] **New caller:** from a cell that isn't on any PNC or client, leave a voicemail. A New PNC appears, assigned to intake, and intake gets the attention-centre alert and email (caller and number only).
- [ ] **Hang-up:** call, let it ring, hang up before voicemail. A missed call shows under Needs a call back, and intake is alerted.
- [ ] **Known caller:** call from a number on an existing PNC. The call appears in that PNC's contact history; its status doesn't change.
- [ ] **Answered unknown caller:** answer a call from an unknown number. It shows in PNC tracker › Unmatched calls (Create PNC or Not a client), and no PNC is made on its own.
- [ ] **After hours (after 8 pm, or a weekend):** the AI assistant answers and takes a message. The message shows on the call, a New PNC is made for a new caller, intake is alerted.
- [ ] **Holiday:** add today as an Alberta holiday, call Alberta: the AI assistant answers. Remove it again.
- [ ] **Safety net:** in the TeXML application, briefly change the Voice URL to end in `/wrong`, call: the cell phone rings. Put the Voice URL back and call again to check.
- [ ] **Deploy during a call:** while on an answered call, run a deploy. The call stays up, and the next call routes normally.
- [ ] **Signatures:** Phone settings › General › tick **Require Telnyx signatures**, make a call. If it routes normally, leave it on. If callers reach the cell-phone fallback instead, untick it and tell Claude.
- [ ] **Emails:** at 9 pm the nightly call log arrives (or use **Send today's call log now**); the next Monday at 7 am, the weekly numbers.
- [ ] **Outgoing:** each person calls their own cell from the app. The cell shows the Momentum number.

Record the results and fix anything before porting.

### 15.9 Port the RingCentral numbers (You)

1. **Numbers › Port Numbers**: the Ontario and Alberta RingCentral numbers. You'll need a recent RingCentral bill and the account PIN. **Don't cancel RingCentral**: the port moves the numbers away when it completes.
2. Before the port date, add each RingCentral number to its line in Phone settings › Lines › Edit › **Other numbers for this line**. From the moment a number arrives at Telnyx, its calls ring exactly like the test number's.
3. When Telnyx confirms the port is complete: set both ported numbers' connection to **Momentum Phones** (15.3 step 6), call each one to check, and update each person's outbound caller ID (15.4 step 2) to the ported number.
4. Then, optionally, make the ported number the line's **Telnyx number** and remove the test number (release it in Telnyx to stop paying for it). Only then cancel RingCentral.

### 15.10 Costs (Telnyx list prices, December 2026; check current pricing)

About $1 a month per number; incoming and outgoing calls well under 1¢ a minute; the AI assistant about 5–6¢ a minute, only after hours. Set a monthly spending limit on the outbound voice profile as a backstop.

## 15A. Phone system on Twilio (instead of Telnyx)

Momentum also works with Twilio. It recognises a Twilio call by Twilio's signature, so both can be set up at once. On Twilio:

- Each call rings the **cell** of whoever is on shift. When they pick up they hear "Momentum Ontario call. Press 1 to answer". If they don't press 1, or their own voicemail answers, the next person rings, then the line's voicemail.
- Who rings when, busy skipping, call records, voicemail recordings and transcripts, PNCs for new callers, alerts and the nightly and weekly emails all work as on Telnyx.
- The after-hours AI assistant is Telnyx only: on Twilio, after-hours callers reach voicemail.

### 15A.1 Server settings (You)

From the **Twilio Console** home page, copy the **Account SID** (starts with `AC`) and the **Auth Token** (select Show). The Auth Token is a password for the whole Twilio account: keep it out of email and chat.

Sign in to the server and open the settings file:

```
ssh deploy@172.105.0.58
nano /opt/momentum/.env
```

Add these lines (and `PHONE_WEBHOOK_TOKEN` from 15.1 if it isn't there yet), save, then restart:

```
TWILIO_ACCOUNT_SID=<Account SID>
TWILIO_AUTH_TOKEN=<Auth Token>
```
```
cd /opt/momentum && docker compose up -d
```

In Momentum, **Phone settings › Connection to the phone company** should now show **Twilio: Ready**.

### 15A.2 The Twilio number (You)

1. Twilio Console › **Phone Numbers › Manage › Active numbers** › your number.
2. Under **Voice Configuration**: **Configure with** Webhook; **A call comes in**: Webhook, the address shown in Phone settings as *Twilio "A call comes in"*, **HTTP POST**.
3. **Call status changes**: the address shown as *Twilio "Call status changes"*. Save.
4. In Momentum, **Phone settings › Lines › Ontario › Edit**: put the Twilio number in **Other numbers for this line**, so it rings like the Ontario line without changing the main number. (Use Alberta instead to test that line.)

### 15A.3 Cell numbers (You)

1. **Phone settings › People › Edit**: type each person's **Cell number (Twilio)**. Anyone without one is skipped.
2. **Trial accounts only**: Twilio will only ring numbers you've verified. Twilio Console › **Phone Numbers › Manage › Verified Caller IDs** › add each of those cells (Twilio calls or texts a code to confirm).

### 15A.4 Test calls (You and the team)

Call the Twilio number during a shift (Eastern time; outside shifts it goes straight to voicemail). On a trial account, callers first hear Twilio's trial message and press a key to continue; if Twilio won't put the call through, verify the number you're calling from as well.

1. The person on shift's cell rings; they press 1 and are connected. The call appears in the Phone Centre as answered by them.
2. Call again and don't press 1 (or let it go to their voicemail): the backup rings, then the line's voicemail plays.
3. Leave a voicemail: within a few minutes the recording plays from the call record, with Twilio's transcript (messages up to 2 minutes).
4. A new caller who leaves a voicemail becomes a New PNC for the intake person.

### 15A.5 Outgoing calls (You and the team)

**Make a call** on the Phone page, **Call** next to a PNC's or client's phone number, or **Call back** on any call record:

1. Momentum asks Twilio to ring your own cell: the cell in Phone settings › People, or else your **Mobile** in the Staff directory (Edit my details).
2. Answer and press 1. Twilio calls the number from the line's Twilio number (the one you put in the line's numbers in 15A.2), so they see the firm's number, not yours.
3. The call shows under **Outgoing calls** on the Phone page (staff see their own; administrators see everyone's), and on the PNC's contact attempts as Reached or No answer.

On a trial account, both your cell and the number you call must be in Twilio's **Verified Caller IDs**; if one isn't, Momentum shows Twilio's reason.

Upgrading the Twilio account removes the trial message and the verified-numbers limit. Set a usage alert in Twilio Console › Billing as a backstop.

## Updating the app later

Make changes on a branch and open a pull request; the **Test** workflow runs on it. Merge to `main` and **Deploy** does the rest.

New database changes go in new numbered files in `migrations/`. They apply automatically when the new version starts, and Litestream has the moment before.

To go back to an earlier version, set `MOMENTUM_TAG=<commit sha>` in `/opt/momentum/.env` and run `docker compose up -d`.

## Retiring the Cloudflare trial

Momentum briefly ran on Cloudflare. The `momentum` Worker (momentum.jdco.workers.dev) and its D1 database hold no client data. Delete both from the Cloudflare dashboard (**Workers & Pages** and **D1**) once the Akamai server is up.
