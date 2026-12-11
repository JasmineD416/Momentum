import type { Database } from './db';

export interface Env {
  DB: Database;
  /** Serves the built web app (dist/client); absent in tests. */
  ASSETS?: { fetch(req: Request): Promise<Response> };
  ENVIRONMENT: string;
  /** Google sign-in (OAuth client of type "Web application"). */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Optional: only accept Google Workspace accounts on this domain, e.g. "jdlawyers.ca". */
  GOOGLE_HOSTED_DOMAIN?: string;
  /** Secret (at least 32 characters): signs session cookies. Changing it signs everyone out. */
  SESSION_SECRET?: string;
  /** How long a sign-in lasts, in hours (default 12). */
  SESSION_HOURS?: string;
  /** Secret (64 hex characters): encrypts stored passwords, such as service provider logins. Never change it once used. */
  DATA_ENCRYPTION_KEY?: string;
  /** Google account that becomes the Owner on first sign-in when no Owner exists yet. */
  OWNER_EMAIL: string;
  /** Development only: who requests are treated as when no x-dev-user header is sent. */
  DEV_USER_EMAIL?: string;

  /* ---------- Email (see GO-LIVE.md, "Email sending") ---------- */
  /** "ses" sends through Amazon SES; "log" records sends without delivering (development and tests only). */
  EMAIL_PROVIDER?: string;
  AWS_REGION?: string;
  /** Secrets: an IAM user allowed only ses:SendRawEmail / ses:SendEmail and ses:GetEmailIdentity. */
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  /** SES configuration set that publishes bounces and complaints to the SNS topic below. */
  SES_CONFIGURATION_SET?: string;
  /** Secret: signs unsubscribe links. */
  EMAIL_SIGNING_SECRET?: string;
  /** Secret: must appear in the SNS subscription URL (/hooks/ses?token=…). */
  SES_WEBHOOK_TOKEN?: string;
  /** Id of the current EMAIL_SIGNING_SECRET (default k1), and retired keys still accepted: "k1:<secret>,k2:<secret>". */
  EMAIL_SIGNING_KEY_ID?: string;
  EMAIL_SIGNING_OLD_KEYS?: string;
  /** Optional: only accept notifications from this SNS topic. */
  SES_TOPIC_ARN?: string;
  /** Public address of this site, used in unsubscribe links, e.g. https://momentum.jdlawyers.ca */
  PUBLIC_BASE_URL?: string;
  /** Messages sent per scheduler run (once a minute). Default 100. */
  SEND_BATCH_SIZE?: string;

  /* ---------- Fax Centre (see GO-LIVE.md, "Fax Centre") ---------- */
  /** "telnyx" sends real faxes; "simulated" pretends to (development and tests only). Unset = Fax Centre can't send yet. */
  FAX_PROVIDER?: string;
  /** Secret: Telnyx API v2 key (Mission Control › API keys). */
  TELNYX_API_KEY?: string;
  /** The Telnyx fax application (connection) id used to send. */
  TELNYX_CONNECTION_ID?: string;
  /** Telnyx webhook signing public key (Mission Control › Keys & credentials › Public key), base64. */
  TELNYX_PUBLIC_KEY?: string;
  /** Secret (at least 32 characters): signs the short-lived links Telnyx uses to fetch a fax document. */
  FAX_MEDIA_SECRET?: string;
  /** Optional Box filing: a Box Custom App using Client Credentials Grant, with access to the matter folders. */
  BOX_CLIENT_ID?: string;
  BOX_CLIENT_SECRET?: string;
  BOX_ENTERPRISE_ID?: string;
  /** Optional virus scanning: the ClamAV (clamd) service, e.g. "clamav" in Docker. When set, files that can't be scanned are refused. */
  CLAMAV_HOST?: string;
  CLAMAV_PORT?: string;
  /** The LibreOffice command used to convert Office files to PDF (default "soffice"). */
  OFFICE_CONVERTER?: string;

  /* ---------- Phone system (see GO-LIVE.md, "Phone system") ---------- */
  /** Secret (at least 32 characters): must appear in every Telnyx phone webhook address (/hooks/phone/<token>/…). Uses TELNYX_API_KEY and TELNYX_PUBLIC_KEY above. */
  PHONE_WEBHOOK_TOKEN?: string;
  /** Twilio (optional, instead of or alongside Telnyx): the account SID (AC…) and Auth Token. The token checks Twilio's webhook signatures; both copy voicemail audio. */
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
}

export interface Member {
  id: string;
  email: string;
  name: string;
  title: string;
  role: 'Owner' | 'Administrator' | 'Member';
  divisions: string[];
  /** A fun nickname shown in the staff directory and messages instead of the real name ('' = none). */
  codeName?: string;
  /** Which daily horoscope the Overview shows ('' = not chosen). */
  starSign?: string;
  active: boolean;
}

export type AppEnv = { Bindings: Env; Variables: { member: Member } };
