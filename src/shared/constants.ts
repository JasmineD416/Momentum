// Definitions shared by the server and the screens.

export const DIVISIONS = [
  { id: 'office', name: 'Office' },
  { id: 'jdco', name: 'JD Law' },
  { id: 'marketing', name: 'Marketing' },
  { id: 'lawgirl', name: 'Law Girl' },
  { id: 'plstack', name: 'The Private Lenders Stack' },
  { id: 'cbpla', name: 'CBPLA' },
  { id: 'publishing', name: 'JD Publishing' },
  { id: 'kitchen', name: 'JD in the Kitchen' },
  { id: 'accounting', name: 'Accounting' },
  { id: 'properties', name: 'Properties' },
  { id: 'ea', name: 'JD (EA Access)' },
  { id: 'personal', name: 'JD Personal' },
] as const;
export type DivisionId = (typeof DIVISIONS)[number]['id'];
export const DIVISION_IDS = DIVISIONS.map(d => d.id) as readonly DivisionId[];
export const divisionName = (id: string) => DIVISIONS.find(d => d.id === id)?.name ?? id;

/** Divisions only the Owner can grant: all of them. Administrators manage people but never hand out access. */
export const RESTRICTED: readonly DivisionId[] = DIVISION_IDS;

export const ROLES = ['Owner', 'Administrator', 'Member'] as const;
export type Role = (typeof ROLES)[number];

/** Document folders, each inside a division (the Office folders need the Office division). */
export const FOLDERS = [
  { id: 'hr', name: 'Human Resources', area: 'Office', division: 'office', about: 'Policies, forms and staff documents.' },
  { id: 'sops', name: 'SOPs & Templates', area: 'Office', division: 'office', about: 'Standard operating procedures and reusable templates.' },
  { id: 'pl-series', name: 'The Private Lenders Series', area: 'JD Publishing', division: 'publishing', about: 'Manuscripts, drafts and production files for the series.' },
  { id: 'lg-series', name: 'Law Girl Series', area: 'JD Publishing', division: 'publishing', about: 'Manuscripts, drafts and production files for the series.' },
  { id: 'cookbooks', name: 'JD in the Kitchen Cookbooks', area: 'JD Publishing', division: 'publishing', about: 'Recipes, manuscripts and photography for the cookbooks.' },
] as const satisfies readonly { id: string; name: string; area: string; division: DivisionId | null; about: string }[];
export type FolderId = (typeof FOLDERS)[number]['id'];
export const FOLDER_KINDS = ['Document', 'Template', 'Policy', 'Form', 'Manuscript', 'Image', 'Link', 'Note'] as const;
export const ITEM_STATUSES = ['Draft', 'In review', 'Final'] as const;

export const CHECKLIST_ITEMS = [
  ['Conflicts', 'Conflict review recorded'],
  ['Retainer', 'Signed retainer and scope reviewed'],
  ['Client details', 'Client contact and identity details reviewed'],
  ['Responsibility', 'File number, lawyer and staff assigned'],
  ['Dates', 'Key dates reviewed by responsible lawyer'],
  ['Notices', 'Notice requirements reviewed by responsible lawyer'],
  ['Documents', 'File folder and document access prepared'],
  ['Next steps', 'Initial records requests and next steps planned'],
] as const;
export const CHECKLIST_STATUSES = ['Not started', 'In progress', 'Complete', 'Not applicable'] as const;

export const MATTER_STATUSES = ['Open', 'Transferred', 'Closed'] as const;
export const CASE_TYPES = ['Motor vehicle accident', 'Personal injury', 'Slip and fall', 'Long-term disability', 'Accident benefits', 'Medical malpractice', 'Elder abuse', 'Assault', 'Vaccine injury (VISP)', 'Property insurance claim', 'Mortgage or lending dispute', 'Cross-border private lending', 'Real estate', 'Employment', 'Breach of contract', 'Other'] as const;

/** JD (EA Access) › Contacts – Kiddies: the children a contact can be for. */
export const EA_KIDS = ['Gabriel', 'Serena', 'Sariah', 'Anthony Jr.', 'Bella', 'Vince'] as const;
/** How a JD Law settlement or referral fee was paid to us. */
export const SETTLEMENT_METHODS = ['Cheque', 'EFT/Wire', 'E-transfer'] as const;
/** How a File chart file ended (counted on the PNC dashboard). */
export const FILE_OUTCOMES = ['Settled', 'Closed without monetary settlement', 'Transferred out'] as const;
export const PNC_STATUSES = ['New', 'Contacting', 'Consult booked', 'Retained', 'Referred', 'Not retained', 'Closed'] as const;
/** Statuses staff can choose directly; Retained and Referred come from their own workflows. */
export const PNC_EDITABLE_STATUSES = ['New', 'Contacting', 'Consult booked', 'Not retained', 'Closed'] as const;
export const URGENCIES = ['Low', 'Normal', 'High', 'Urgent'] as const;
/** How a potential new client first reached the firm. */
export const PNC_CONTACT_METHODS = ['Phone', 'Email', 'Website form', 'Social media', 'Other'] as const;
export const ATTEMPT_METHODS = ['Call', 'Email', 'Voicemail', 'Text', 'Meeting', 'Other'] as const;
export const ATTEMPT_OUTCOMES = ['Reached', 'No answer', 'Left message', 'Wrong number', 'Consult booked', 'Other'] as const;

/** Intake fields stored in pncs.data (allow-list). */
export const PNC_DATA_FIELDS = [
  'dob', 'address', 'preferredContact', 'source', 'referrer', 'lossDate', 'firstContact', 'contactMethod', 'contactMethodOther', 'intakeStaffId', 'summary', 'opposingParty',
  'jurisdiction', 'propertyAddress', 'lendingCompany', 'loanAmountCents', 'lenderOrBorrower', 'closingDate', 'licenceType',
  'limitationDate', 'noticeDate', 'verifiedBy', 'verifiedBasis', 'nonRetainerSent', 'letterLink', 'closingReason',
  'receivingLawyerId', 'consentDate', 'consentLawyerId', 'consentEvidence', 'referralOutcome', 'referralReason', 'feeNotes',
  'retainerDate', 'responsibleLawyerId',
  'createdFrom',          // set when Momentum created the PNC itself, e.g. "Phone: voicemail on Momentum Ontario"
] as const;

export const CURRENCIES = ['CAD', 'USD'] as const;
export const PAY_STATUSES = ['Unpaid', 'Paid', 'Reimbursed', 'Unknown'] as const;
export const BOOK_STATUSES = ['Not submitted', 'Submitted', 'Reconciled'] as const;
export const EXPENSE_CATEGORIES = ['Court and filing fees', 'Medical and other records', 'Process server', 'Expert report', 'Transcripts', 'Searches', 'Courier and postage', 'Mediation', 'Travel', 'Other'] as const;

export const IMPORT_TARGETS = {
  clients: { label: 'Clients', division: 'jdco', columns: ['lastName', 'firstName', 'dob', 'email', 'phone', 'address', 'instructions'] },
  matters: { label: 'Matters', division: 'jdco', columns: ['client', 'dob', 'fileNumber', 'caseType', 'lawyer', 'lossDate', 'status', 'opened', 'closed', 'notes'] },
  clientExpenses: { label: 'Client expenses', division: 'jdco', columns: ['fileNumber', 'date', 'provider', 'description', 'category', 'reference', 'currency', 'amount', 'hst', 'payStatus', 'paidDate', 'receipt', 'notes'] },
  pncs: { label: 'PNC intake', division: 'jdco', columns: ['name', 'phone', 'email', 'source', 'caseType', 'lossDate', 'nextAction', 'followUp'] },
  divisionContacts: { label: 'Division contacts', division: null, columns: ['name', 'organization', 'role', 'email', 'phone', 'notes'] },
} as const;
export type ImportTarget = keyof typeof IMPORT_TARGETS;
export const IMPORT_LIMITS = { rows: 100, columns: 60, bytes: 300 * 1024 } as const;

/* ---------------- Phase 2: marketing, team work, reports and reminders ---------------- */

/** Business brands that marketing records, team work and expenses belong to. */
export const BRANDS = ['JD Law', 'Law Girl', 'The Private Lenders Stack', 'CBPLA', 'JD Publishing', 'JD in the Kitchen'] as const;

export const CONTACT_SOURCES = ['Website', 'Referral', 'Event', 'Social', 'Podcast', 'Email', 'Import', 'Other'] as const;
/** Email permission is recorded, never acted on: Momentum doesn’t send campaigns. */
export const EMAIL_PERMISSIONS = ['Unknown', 'Granted', 'Declined', 'Unsubscribed'] as const;

/** Each pipeline defines its own stages; every pipeline ends in Won or Lost. */
export const PIPELINES = {
  'Software sales': { about: 'Product inquiries and sales opportunities', stages: ['Inquiry', 'Demo', 'Proposal', 'Negotiation', 'Won', 'Lost'] },
  'CBPLA memberships': { about: 'Membership interest and conversion', stages: ['Interested', 'Application', 'Payment pending', 'Won', 'Lost'] },
  Sponsorships: { about: 'Prospective sponsor relationships', stages: ['Prospect', 'Pitched', 'Proposal', 'Negotiation', 'Won', 'Lost'] },
  Partnerships: { about: 'Commercial and professional partnerships', stages: ['Exploring', 'In discussion', 'Agreement drafting', 'Won', 'Lost'] },
  'Podcast and media': { about: 'Guests, coverage and media opportunities', stages: ['Idea', 'Pitched', 'Scheduled', 'Recorded', 'Won', 'Lost'] },
  Speaking: { about: 'Speaking and teaching opportunities', stages: ['Lead', 'Submitted', 'Confirmed', 'Won', 'Lost'] },
} as const satisfies Record<string, { about: string; stages: readonly string[] }>;
export type Pipeline = keyof typeof PIPELINES;
export const PIPELINE_NAMES = Object.keys(PIPELINES) as Pipeline[];
export const isClosedStage = (stage: string) => stage === 'Won' || stage === 'Lost';

export const ACTIVITY_METHODS = ['Call', 'Email', 'Meeting', 'Video call', 'Text', 'Social message', 'Event', 'Other'] as const;
export const ACTIVITY_DIRECTIONS = ['Outbound', 'Inbound'] as const;
export const ACTIVITY_OUTCOMES = ['Reached', 'No answer', 'Left message', 'Replied', 'Meeting booked', 'Not interested', 'Other'] as const;

export const CAMPAIGN_STATUSES = ['Planned', 'Active', 'Paused', 'Completed', 'Cancelled'] as const;
export const MARKETING_EXPENSE_CATEGORIES = ['Advertising', 'Sponsorship', 'Events', 'Software', 'Design and creative', 'Printing', 'Contractors', 'Gifts and swag', 'Travel', 'Other'] as const;

export const PROGRAM_STATUSES = ['Active', 'Trial', 'Paused', 'Cancelled'] as const;
export const BILLING_CYCLES = ['Monthly', 'Annual', 'One-time', 'Free', 'Other'] as const;
/** Who can see a program entry: all marketing staff, JD Law staff only, or administrators only. */
export const PROGRAM_VISIBILITY = [['general', 'Everyone in Marketing'], ['firm', 'JD Law only'], ['admin', 'Administrators only']] as const;

export const WORK_TYPES = ['Social post', 'Blog or article', 'Email newsletter', 'Video', 'Podcast', 'Design', 'Event', 'Website', 'Admin', 'Other'] as const;
export const PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'] as const;
export const TASK_STATUSES = ['Planned', 'In progress', 'Ready for review', 'Needs revisions', 'Approved', 'Published', 'Completed'] as const;
/** Statuses only an administrator can set, or move a task out of. */
export const ADMIN_TASK_STATUSES: readonly string[] = ['Approved', 'Published'];
/** Team › Task trackers: each person's own task list. */
export const TRACKER_STATUSES = ['Not started', 'In progress', 'Completed'] as const;
export const DONE_TASK_STATUSES: readonly string[] = ['Published', 'Completed'];

export const REPORT_KINDS = ['daily', 'weekly'] as const;
export const REPORT_SCOPES = ['general', 'firm'] as const;
export const REPORT_FIELDS = [
  ['completed', 'Completed work'], ['inProgress', 'Work in progress'], ['blockers', 'Blockers'], ['decisions', 'Decisions needed from Jasmine'], ['nextPriorities', 'Next priorities'],
] as const;

/** Add UTM parameters to a landing URL. Momentum builds the link only; it doesn’t install tracking or read analytics. */
export function utmUrl(landing: string, p: { source?: string; medium?: string; campaign?: string; content?: string; term?: string }) {
  if (!landing) return '';
  let u: URL;
  try { u = new URL(landing); } catch { return ''; }
  for (const [k, v] of Object.entries(p)) {
    const val = (v ?? '').trim();
    if (val) u.searchParams.set(`utm_${k}`, val); else u.searchParams.delete(`utm_${k}`);
  }
  return u.toString();
}

/* Team › Expense claims */
export const CLAIM_PAY_METHODS = ['Credit card', 'E-transfer'] as const;
export const CARD_TYPES = ['Visa', 'Mastercard', 'American Express', 'Other'] as const;
export const CLAIM_STATUSES = ['Submitted', 'Approved', 'Declined', 'Reimbursed'] as const;

/** Team › Team documents and Team › Letterhead & logos ('brand'). */
export const TEAM_DOC_SECTIONS = [
  { id: 'handbook', name: 'Employee handbook' },
  { id: 'policies', name: 'Policies' },
  { id: 'documents', name: 'Other team documents' },
  { id: 'brand', name: 'Letterhead & logos' },
] as const;
export const BRAND_FILE_KINDS = ['Letterhead', 'Logo', 'Email signature', 'Brand guide', 'Template', 'Other'] as const;

/* ---------------- JD Publishing › Publishing Studio ---------------- */
/** Workflow statuses, in order, and whose action each one waits on by default ('author' or 'production'; null = no one). */
export const PUB_STATUSES = [
  ['To confirm', null], ['In development', null], ['Concept / Planned', 'author'], ['Manuscript in Progress', 'author'], ['Manuscript Submitted', 'production'],
  ['Formatting in Progress', 'production'], ['Awaiting Author Review', 'author'], ['Revisions Requested', 'production'], ['Final Approval Required', 'author'],
  ['Approved for Publication', 'production'], ['Submitted to KDP', 'production'], ['Published', null], ['On Hold', null], ['Discontinued', null], ['Superseded', null],
] as const satisfies readonly (readonly [string, 'author' | 'production' | null])[];
export type PubStatus = (typeof PUB_STATUSES)[number][0];
export const PUB_STATUS_NAMES = PUB_STATUSES.map(s => s[0]) as PubStatus[];
/** Hidden from the production tracker by default (still searchable). */
export const PUB_CLOSED: readonly string[] = ['Published', 'Discontinued', 'Superseded'];
/** Statuses with no workflow yet, or paused: no next-action owner is required. */
export const PUB_UNASSIGNED_OK: readonly string[] = ['To confirm', 'In development', 'On Hold', ...PUB_CLOSED];
export const PUB_PRIORITIES = ['Low', 'Normal', 'High', 'Urgent'] as const;
/** File categories. The manuscript ones count as revisions (V01, V02…) and can be approved. */
export const PUB_FILE_CATEGORIES = [
  ['original', 'Original manuscript', true], ['working', 'Working manuscript', true], ['print', 'Print interior', true], ['ebook', 'Ebook interior', true],
  ['cover', 'Cover', false], ['proof', 'Proof', false], ['promo', 'Promotional asset', false], ['other', 'Other production file', false],
] as const;
export const PUB_MANUSCRIPT_CATEGORIES: readonly string[] = PUB_FILE_CATEGORIES.filter(c => c[2]).map(c => c[0]);
export const PUB_FORMATS = ['Kindle eBook', 'Paperback', 'Hardcover', 'Audiobook', 'Other'] as const;
export const PUB_FORMAT_STATUSES = ['Planned', 'Submitted', 'Live', 'Not planned', 'Unpublished'] as const;
export const PUB_MARKETPLACES = ['Amazon.com', 'Amazon.ca', 'Amazon.co.uk', 'Other'] as const;
export const PUB_COUNTRIES = [['', 'General (no jurisdiction)'], ['CA', 'Canada'], ['US', 'United States']] as const;
/** The standard KDP readiness checklist for a new edition. */
export const PUB_CHECKLIST: readonly (readonly [string, 'pre' | 'post'])[] = [
  ['Manuscript complete', 'pre'], ['Copyright and disclaimer pages approved', 'pre'], ['Interior formatting complete', 'pre'], ['Cover approved', 'pre'],
  ['Author bio and book description approved', 'pre'], ['Keywords and categories selected', 'pre'], ['ISBN assigned (where applicable)', 'pre'],
  ['Digital preview and print proof reviewed (where applicable)', 'pre'], ['Pricing approved', 'pre'], ['Final author approval', 'pre'],
  ['KDP upload', 'post'], ['Publication verified', 'post'], ['Amazon listing and identifiers recorded', 'post'], ['Marketing notified', 'post'],
];

/* ---------------- Accounting › Corporations ---------------- */
/** Active; Inactive once its asset is sold; Closed once the corporation is shut down. */
export const CORP_STATUSES = [['active', 'Active'], ['inactive', 'Inactive'], ['closed', 'Closed']] as const;
export const TAX_STATUSES = ['Not started', 'Gathering records', 'With accountant', 'Ready for review', 'Extension filed', 'Filed', 'Assessed', 'Not required'] as const;
/** Filings that need nothing more (not shown as due or overdue). Filed returns still wait for the notice of assessment. */
export const TAX_DONE: readonly string[] = ['Filed', 'Assessed', 'Not required'];
export const TAX_FORMS = { CRA: ['T2', 'T2 (final return)', 'T106', 'T5', 'T4'], IRS: ['1120', '1120 (final return)', '5472', '1120-S', '1065', '7004 (extension)'] } as const;

/* Message tracker: incoming calls, voicemails and emails that aren't PNCs. */
export const MESSAGE_CHANNELS = ['Phone call', 'Voicemail', 'Email', 'Text message', 'In person', 'Other'] as const;
export const MESSAGE_FROM_TYPES = ['Client', 'Opposing counsel', 'Other lawyer or law firm', 'Court or tribunal', 'Insurance company', 'Lender or bank', 'Government', 'Vendor or supplier', 'Other'] as const;
export const MESSAGE_STATUSES = ['Open', 'In progress', 'Responded', 'No response needed'] as const;
export const MESSAGE_OPEN = ['Open', 'In progress'] as const;
export const MESSAGE_RESPONSE_METHODS = ['Phone call', 'Email', 'Voicemail left', 'Text message', 'In person', 'Letter', 'Other'] as const;

/** Where a corporation can be incorporated: Canadian provinces and territories (plus federal), and US states. */
export const CA_JURISDICTIONS: readonly [string, string][] = [
  ['CA-FED', 'Federal (Canada Business Corporations Act)'], ['AB', 'Alberta'], ['BC', 'British Columbia'], ['MB', 'Manitoba'], ['NB', 'New Brunswick'],
  ['NL', 'Newfoundland and Labrador'], ['NS', 'Nova Scotia'], ['NT', 'Northwest Territories'], ['NU', 'Nunavut'], ['ON', 'Ontario'], ['PE', 'Prince Edward Island'],
  ['QC', 'Quebec'], ['SK', 'Saskatchewan'], ['YT', 'Yukon'],
];
export const US_JURISDICTIONS: readonly [string, string][] = [
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'], ['CA', 'California'], ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'],
  ['DC', 'District of Columbia'], ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'], ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'],
  ['KS', 'Kansas'], ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'], ['MD', 'Maryland'], ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'],
  ['MS', 'Mississippi'], ['MO', 'Missouri'], ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'], ['NH', 'New Hampshire'], ['NJ', 'New Jersey'], ['NM', 'New Mexico'],
  ['NY', 'New York'], ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'], ['OK', 'Oklahoma'], ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'],
  ['SC', 'South Carolina'], ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'], ['VT', 'Vermont'], ['VA', 'Virginia'], ['WA', 'Washington'],
  ['WV', 'West Virginia'], ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
];
export const jurisdictionName = (country: string, code: string) => (country === 'US' ? US_JURISDICTIONS : CA_JURISDICTIONS).find(j => j[0] === code)?.[1] ?? code;
