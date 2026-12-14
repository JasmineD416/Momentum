import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DIVISIONS, FOLDERS } from '../shared/constants';
import { api, ApiError, devUser } from './api';
import { href, useRoute } from './router';
import { hasDiv, isAdmin, SessionCtx, type Me, type MemberLite } from './session';
import { FormModal, PageHead, setUnreadTitle, ToastProvider, useLoad, useToast } from './ui';
import { Overview } from './pages/Overview';
import { Clients, ClientDetail } from './pages/Clients';
import { Checklist } from './pages/Checklist';
import { Pncs, PncDetail } from './pages/Pncs';
import { PhoneIcon, PhonePage, PhoneSettings } from './pages/Phone';
import { FileChart } from './pages/FileChart';
import { Counsel } from './pages/Counsel';
import { PncDashboard } from './pages/PncDashboard';
import { Settlements } from './pages/Settlements';
import { ClientExpenses } from './pages/Expenses';
import { DivisionContacts } from './pages/Contacts';
import { Folder } from './pages/Folder';
import { Imports } from './pages/Imports';
import { People } from './pages/People';
import { Announcements } from './pages/Announcements';
import { AttentionCentre } from './pages/Attention';
import { ExpenseClaims } from './pages/Claims';
import { Messages } from './pages/Messages';
import { BrandFiles, StaffDirectory, TeamDocuments } from './pages/TeamLibrary';
import { TeamCalendar } from './pages/Calendar';
import { AnalyticsPage, IntegrationsPage } from './pages/Analytics';
import { AssetLibrary, BudgetPage, ExecutiveDashboard, LaunchPage, LaunchTracker, REPORT_PAGES, ReportPage, Reports, SpecialistTrackers, TeamWorkload } from './pages/Reporting';
import { ApprovalCentre, CampaignManager, CampaignPage, CommandCentreSettings, ContentCalendar, ContentPage, ContentProduction, MyWork, OPS_PAGES } from './pages/Operations';
import { Companies, FollowUps, MarketingContactDetail, MarketingContacts } from './pages/Marketing';
import { MarketingExpenses } from './pages/MarketingExpenses';
import { BrandDetail, BrandDirectory, ChannelDetail, ChannelInventory, ChannelMatrix, MarketingRoles, MC_PAGES } from './pages/CommandCentre';
import { EmailHome, EmailImport, EmailList, EmailReview } from './pages/Email';
import { EmailSegments, EmailTemplates } from './pages/EmailBuild';
import { EmailAnalytics, EmailCalendar, EmailForms, EmailImages } from './pages/EmailMore';
import { EmailAutomation, EmailAutomations, EmailReplies } from './pages/EmailAuto';
import { MailingDetail, Mailings } from './pages/Mailings';
import { Opportunities } from './pages/Opportunities';
import { Programs } from './pages/Programs';
import { Payables } from './pages/Payables';
import { Properties, PropertyDetail } from './pages/Properties';
import { TeamWorkspace } from './pages/Team';
import { TaskTrackers } from './pages/Trackers';
import { FaxContacts, FaxDetail, FaxList, FaxOverview, FaxReports, FaxSend, FaxSettings, PrinterIcon, useFaxUnread } from './pages/Fax';
import { StaffUpdates } from './pages/Updates';
import { MessageLog } from './pages/MessageLog';
import { StudioActions, StudioCalendar, StudioDashboard, StudioDesk, StudioLibrary, StudioSettings, StudioShelf, StudioTracker } from './pages/Studio';
import { StudioBook } from './pages/StudioBook';
import { Corporations, TaxFilings } from './pages/Corporations';

type NavItem = { path: string; label: string; admin?: boolean; marketingOnly?: boolean } | { heading: string; marketingOnly?: boolean };
type NavGroup = { title: string; division?: string; admin?: boolean; icon?: ReactNode; items: NavItem[] };

const NAV_OPEN_KEY = 'momentum.nav.open';

const NAV: NavGroup[] = [
  { title: 'Team', items: [{ path: 'overview', label: 'Dashboard' }, { path: 'announcements', label: 'Announcements' }, { path: 'messages', label: 'Direct messages' }, { path: 'attention', label: 'Attention centre' },
    { path: 'team', label: 'Team workspace' }, { path: 'trackers', label: 'Task trackers' }, { path: 'calendar', label: 'Team calendar' }, { path: 'updates', label: 'EOD Report' },
    { path: 'directory', label: 'Staff directory' }, { path: 'documents', label: 'Team documents' }, { path: 'brand', label: 'Letterhead & logos' }, { path: 'claims', label: 'Expense claims' }] },
  { title: 'Phone Centre', division: 'jdco', icon: <PhoneIcon />, items: [{ path: 'phone', label: 'Calls' }, { path: 'phone-settings', label: 'Settings', admin: true }] },
  { title: 'Fax Centre', division: 'jdco', icon: <PrinterIcon />, items: [
    { path: 'fax', label: 'Overview' }, { path: 'fax-send', label: 'Send fax' }, { path: 'fax-list/inbox', label: 'Inbox' }, { path: 'fax-list/sent', label: 'Sent' },
    { path: 'fax-list/outbox', label: 'Outbox' }, { path: 'fax-list/failed', label: 'Failed' }, { path: 'fax-list/drafts', label: 'Drafts' }, { path: 'fax-contacts', label: 'Contacts' },
    { path: 'fax-reports', label: 'Reports', admin: true }, { path: 'fax-settings', label: 'Settings', admin: true },
  ] },
  { title: 'JD Law', division: 'jdco', items: [{ path: 'contacts/jdco', label: 'Contacts' }, { path: 'clients', label: 'Client directory' }, { path: 'pncs', label: 'PNC tracker' }, { path: 'pnc-dashboard', label: 'PNC dashboard' }, { path: 'message-log', label: 'Message tracker' }, { path: 'file-chart', label: 'File chart' }, { path: 'counsel', label: 'Lawyer directory' }, { path: 'expenses', label: 'Client expenses' }] },
  { title: 'Marketing Command Centre', division: 'marketing', items: [
    { heading: 'Oversight' }, { path: 'mc-dashboard', label: 'Executive dashboard' }, { path: 'mc-brands', label: 'Brand directory' }, { path: 'mc-matrix', label: 'Channel matrix' }, { path: 'mc-launches', label: 'Brand launch tracker' }, { path: 'mc-channels', label: 'Channel inventory' },
    { heading: 'Execution' }, { path: 'my-work', label: 'My work' }, { path: 'campaigns', label: 'Campaign manager' }, { path: 'mc-calendar', label: 'Content calendar' }, { path: 'mc-production', label: 'Content production' }, { path: 'approvals', label: 'Approval centre' },
    { heading: 'Specialist trackers' }, { path: 'mc-specialist', label: 'Specialist trackers' }, { path: 'email', label: 'Email lists' }, { path: 'mailings', label: 'Mailings' },
    { path: 'studio-calendar', label: 'Release calendar', marketingOnly: true }, { path: 'studio-library', label: 'Published library', marketingOnly: true },
    { heading: 'Relationships' }, { path: 'mk-contacts', label: 'Marketing contacts' }, { path: 'companies', label: 'Company directory' }, { path: 'opportunities', label: 'Opportunities' }, { path: 'follow-ups', label: 'Follow-ups' },
    { heading: 'Resources and reporting' }, { path: 'mc-assets', label: 'Brand asset library' }, { path: 'mc-workload', label: 'Team workload' }, { path: 'mc-reports', label: 'Monthly reports' }, { path: 'mc-analytics', label: 'Analytics and results' },
    { path: 'mc-budget', label: 'Budget and spend' }, { path: 'mk-expenses', label: 'Marketing expenses' }, { path: 'programs', label: 'Marketing programs' },
    { heading: 'Settings' }, { path: 'mc-roles', label: 'Marketing roles' }, { path: 'mc-settings', label: 'Command Centre settings' }, { path: 'mc-integrations', label: 'Integrations and automations' },
  ] },
  { title: 'JD Publishing', division: 'publishing', items: [
    { heading: 'Publishing Studio' }, { path: 'studio', label: 'Dashboard' }, { path: 'studio-shelf', label: 'The Bookshelf' }, { path: 'studio-tracker', label: 'Production tracker' },
    { path: 'studio-actions', label: 'My action items' }, { path: 'studio-desk', label: 'Editorial desk' }, { path: 'studio-calendar', label: 'Release calendar' },
    { path: 'studio-library', label: 'Published library' }, { path: 'studio-settings', label: 'Studio settings', admin: true },
    { heading: 'Files and contacts' }, { path: 'contacts/publishing', label: 'Contacts' }, ...FOLDERS.filter(f => f.division === 'publishing').map(f => ({ path: `folder/${f.id}`, label: f.name })),
  ] },
  ...DIVISIONS.filter(d => d.id !== 'jdco' && d.id !== 'marketing' && d.id !== 'properties' && d.id !== 'publishing' && d.id !== 'accounting' && d.id !== 'ea' && d.id !== 'personal').map(d => ({
    title: d.name, division: d.id,
    items: [{ path: `contacts/${d.id}`, label: 'Contacts' }, ...FOLDERS.filter(f => f.division === d.id).map(f => ({ path: `folder/${f.id}`, label: f.name }))],
  })),
  { title: 'Accounting', division: 'accounting', items: [{ path: 'corporations', label: 'Corporations' }, { path: 'jd-settlements', label: 'JD Law settlements' }, { path: 'tax-filings', label: 'Tax filing tracker' }, { path: 'contacts/accounting', label: 'Contacts' }] },
  { title: 'Properties', division: 'properties', items: [{ path: 'properties', label: 'Current' }, { path: 'properties/former', label: 'Former' }, { path: 'payables', label: 'Accounts payable' }, { path: 'contacts/properties', label: 'Contacts' }] },
  // JD (EA Access) and then JD Personal sit last, just above Administration.
  { title: 'JD (EA Access)', division: 'ea', items: [{ path: 'contacts/ea', label: 'Contacts – JD Personal' }, { path: 'contacts/ea/kids', label: 'Contacts – Kiddies' }] },
  { title: 'JD Personal', division: 'personal', items: [{ path: 'contacts/personal', label: 'Contacts' }] },
  { title: 'Administration', admin: true, items: [{ path: 'imports', label: 'Import records' }, { path: 'people', label: 'People and access' }] },
];

// Brand imagery shown as a banner across matching pages.
const HERO: Record<string, string> = { calendar: 'calendar', 'mk-expenses': 'marketing-expenses', campaigns: 'loops', overview: 'city', clients: 'client-archive', client: 'client-archive', expenses: 'client-expenses', contacts: 'loops', folder: 'office', people: 'office' };

const Denied = ({ admin }: { admin?: boolean }) => (
  <><PageHead title="Access denied" /><section className="card"><p style={{ margin: 0 }}>{admin ? 'This area is for administrators.' : 'This area needs access to a division you don’t have. Jasmine grants division access in People and access.'}</p></section></>
);

const MARKETING_PAGES = ['mk-contacts', 'mk-contact', 'companies', 'opportunities', 'follow-ups', 'campaigns', 'campaign', 'programs', 'mk-expenses', 'email', 'email-list', 'email-import', 'email-review', 'email-segments', 'email-templates', 'email-template', 'email-images', 'email-forms', 'email-calendar', 'email-analytics', 'email-automations', 'email-automation', 'email-replies', 'mailings', 'mailing'];

/** Screens mirror the server's rules so people never see a page they can't use (the server still checks every request). */
function allowed(me: Me, p: string, id: string) {
  if (['clients', 'client', 'checklist', 'pncs', 'pnc', 'file-chart', 'counsel', 'expenses', 'phone', 'message-log', 'message'].includes(p)) return hasDiv(me, 'jdco');
  if (p === 'fax-reports' || p === 'fax-settings' || p === 'phone-settings') return hasDiv(me, 'jdco') && isAdmin(me);
  if (p.startsWith('fax')) return hasDiv(me, 'jdco');
  if (MARKETING_PAGES.includes(p) || MC_PAGES.includes(p) || OPS_PAGES.includes(p) || REPORT_PAGES.includes(p)) return hasDiv(me, 'marketing');
  if (p === 'properties' || p === 'property' || p === 'payables') return hasDiv(me, 'properties');
  if (p === 'studio-calendar' || p === 'studio-library') return hasDiv(me, 'publishing') || hasDiv(me, 'marketing');
  if (p === 'studio-settings') return hasDiv(me, 'publishing') && isAdmin(me);
  if (p === 'studio' || p.startsWith('studio-')) return hasDiv(me, 'publishing');
  if (p === 'corporations' || p === 'tax-filings') return hasDiv(me, 'accounting');
  if (p === 'contacts') return hasDiv(me, id);
  if (p === 'folder') { const f = FOLDERS.find(x => x.id === id); return !f?.division || hasDiv(me, f.division); }
  if (p === 'imports' || p === 'people') return isAdmin(me);
  return true;
}

/** Marketing Command Centre pages: their tables become a card per record on phones. */
const MC_STACK = new Set(['mc-dashboard', 'mc-brands', 'mc-matrix', 'mc-launches', 'mc-channels', 'my-work', 'campaigns', 'mc-calendar', 'mc-production', 'approvals', 'mc-specialist',
  'mc-assets', 'mc-workload', 'mc-reports', 'mc-analytics', 'mc-budget', 'mc-roles', 'mc-settings', 'mc-integrations']);

function route(me: Me, parts: string[]): { active: string; page: ReactNode } {
  const [p = 'overview', id = ''] = parts;
  if (!allowed(me, p, id)) return { active: '', page: <Denied admin={p === 'imports' || p === 'people'} /> };
  switch (p) {
    case 'clients': return { active: 'clients', page: <Clients /> };
    case 'client': return { active: 'clients', page: <ClientDetail id={id} /> };
    case 'checklist': return { active: 'clients', page: <Checklist matterId={id} /> };
    case 'pncs': return { active: 'pncs', page: <Pncs /> };
    case 'pnc': return { active: 'pncs', page: <PncDetail id={id} /> };
    case 'message-log': return { active: 'message-log', page: <MessageLog /> };
    case 'message': return { active: 'message-log', page: <MessageLog openId={id} /> };
    case 'file-chart': return { active: 'file-chart', page: <FileChart /> };
    case 'counsel': return { active: 'counsel', page: <Counsel /> };
    case 'pnc-dashboard': return { active: 'pnc-dashboard', page: <PncDashboard /> };
    case 'expenses': return { active: 'expenses', page: <ClientExpenses /> };
    case 'contacts': return id === 'ea' && parts[2] === 'kids'
      ? { active: 'contacts/ea/kids', page: <DivisionContacts key="ea-kids" division="ea" list="kids" /> }
      : { active: `contacts/${id}`, page: <DivisionContacts key={id} division={id} /> };
    case 'folder': return { active: `folder/${id}`, page: <Folder key={id} folderId={id} /> };
    case 'attention': return { active: 'attention', page: <AttentionCentre /> };
    case 'announcements': return { active: 'announcements', page: <Announcements /> };
    case 'claims': return { active: 'claims', page: <ExpenseClaims /> };
    case 'messages': return { active: 'messages', page: <Messages chatId={id || undefined} /> };
    case 'directory': return { active: 'directory', page: <StaffDirectory /> };
    case 'documents': return { active: 'documents', page: <TeamDocuments /> };
    case 'brand': return { active: 'brand', page: <BrandFiles /> };
    case 'team': return { active: 'team', page: <TeamWorkspace /> };
    case 'trackers': return { active: 'trackers', page: <TaskTrackers /> };
    case 'calendar': return { active: 'calendar', page: <TeamCalendar /> };
    case 'updates': return { active: 'updates', page: <StaffUpdates key={id} id={id} /> };
    case 'mc-matrix': return { active: 'mc-matrix', page: <ChannelMatrix /> };
    case 'mc-brands': return { active: 'mc-brands', page: <BrandDirectory /> };
    case 'mc-brand': return { active: 'mc-brands', page: <BrandDetail key={id} id={id} /> };
    case 'mc-channels': return { active: 'mc-channels', page: <ChannelInventory /> };
    case 'mc-channel': return { active: 'mc-channels', page: <ChannelDetail key={id} id={id} /> };
    case 'mc-roles': return { active: 'mc-roles', page: <MarketingRoles /> };
    case 'mk-contacts': return { active: 'mk-contacts', page: <MarketingContacts /> };
    case 'mk-contact': return { active: 'mk-contacts', page: <MarketingContactDetail key={id} id={id} /> };
    case 'companies': return { active: 'companies', page: <Companies /> };
    case 'opportunities': return { active: 'opportunities', page: <Opportunities /> };
    case 'follow-ups': return { active: 'follow-ups', page: <FollowUps /> };
    case 'campaigns': return { active: 'campaigns', page: <CampaignManager /> };
    case 'campaign': return { active: 'campaigns', page: <CampaignPage key={id} id={id} /> };
    case 'mc-dashboard': return { active: 'mc-dashboard', page: <ExecutiveDashboard /> };
    case 'mc-launches': return { active: 'mc-launches', page: <LaunchTracker /> };
    case 'mc-launch': return { active: 'mc-launches', page: <LaunchPage key={id} id={id} /> };
    case 'mc-assets': return { active: 'mc-assets', page: <AssetLibrary /> };
    case 'mc-specialist': return { active: 'mc-specialist', page: <SpecialistTrackers /> };
    case 'mc-workload': return { active: 'mc-workload', page: <TeamWorkload /> };
    case 'mc-budget': return { active: 'mc-budget', page: <BudgetPage /> };
    case 'mc-reports': return { active: 'mc-reports', page: <Reports /> };
    case 'mc-report': return { active: 'mc-reports', page: <ReportPage key={id} id={id} /> };
    case 'my-work': return { active: 'my-work', page: <MyWork /> };
    case 'mc-production': return { active: 'mc-production', page: <ContentProduction /> };
    case 'mc-content': return { active: 'mc-production', page: <ContentPage key={id} id={id} /> };
    case 'mc-calendar': return { active: 'mc-calendar', page: <ContentCalendar /> };
    case 'approvals': return { active: 'approvals', page: <ApprovalCentre /> };
    case 'mc-settings': return { active: 'mc-settings', page: <CommandCentreSettings /> };
    case 'mc-analytics': return { active: 'mc-analytics', page: <AnalyticsPage /> };
    case 'mc-integrations': return { active: 'mc-integrations', page: <IntegrationsPage /> };
    case 'programs': return { active: 'programs', page: <Programs /> };
    case 'mk-expenses': return { active: 'mk-expenses', page: <MarketingExpenses /> };
    case 'email': return { active: 'email', page: <EmailHome /> };
    case 'email-list': return { active: 'email', page: <EmailList key={id} brand={id} /> };
    case 'email-import': return { active: 'email', page: <EmailImport key={id} brand={id || undefined} /> };
    case 'email-review': return { active: 'email', page: <EmailReview key={parts.join('/')} brand={id || undefined} directory={parts[2]} /> };
    case 'email-segments': return { active: 'email', page: <EmailSegments key={id} brand={id || undefined} /> };
    case 'email-templates': return { active: 'email', page: <EmailTemplates /> };
    case 'email-template': return { active: 'email', page: <EmailTemplates key={id} open={id} /> };
    case 'email-images': return { active: 'email', page: <EmailImages key={id} brand={id || undefined} /> };
    case 'email-forms': return { active: 'email', page: <EmailForms /> };
    case 'email-calendar': return { active: 'mailings', page: <EmailCalendar /> };
    case 'email-analytics': return { active: 'mailings', page: <EmailAnalytics /> };
    case 'email-automations': return { active: 'mailings', page: <EmailAutomations /> };
    case 'email-automation': return { active: 'mailings', page: <EmailAutomation key={id} id={id} /> };
    case 'email-replies': return { active: 'mailings', page: <EmailReplies /> };
    case 'mailings': return { active: 'mailings', page: <Mailings /> };
    case 'mailing': return { active: 'mailings', page: <MailingDetail key={id} id={id} /> };
    case 'properties': return id === 'former' ? { active: 'properties/former', page: <Properties key="former" former /> } : { active: 'properties', page: <Properties key="current" /> };
    case 'property': return { active: 'properties', page: <PropertyDetail key={id} id={id} /> };
    case 'payables': return { active: 'payables', page: <Payables /> };
    case 'fax': return id ? { active: 'fax', page: <FaxDetail key={id} id={id} /> } : { active: 'fax', page: <FaxOverview /> };
    case 'fax-send': return { active: 'fax-send', page: <FaxSend key={id || 'new'} id={id || undefined} /> };
    case 'fax-send-matter': return { active: 'fax-send', page: <FaxSend key={`m-${id}`} matterId={id} /> };
    case 'fax-list': return { active: `fax-list/${id || 'all'}`, page: <FaxList key={parts.join('/')} box={id || 'all'} preset={parts[2] ?? ''} /> };
    case 'fax-contacts': return { active: 'fax-contacts', page: <FaxContacts /> };
    case 'fax-reports': return { active: 'fax-reports', page: <FaxReports key={parts.join('/')} from={parts[1]} to={parts[2]} /> };
    case 'fax-settings': return { active: 'fax-settings', page: <FaxSettings /> };
    case 'phone': return { active: 'phone', page: <PhonePage /> };
    case 'phone-settings': return { active: 'phone-settings', page: <PhoneSettings /> };
    case 'studio': return { active: 'studio', page: <StudioDashboard /> };
    case 'studio-shelf': return { active: 'studio-shelf', page: <StudioShelf /> };
    case 'studio-tracker': return { active: 'studio-tracker', page: <StudioTracker key={id} preset={id} /> };
    case 'studio-actions': return { active: 'studio-actions', page: <StudioActions /> };
    case 'studio-desk': return { active: 'studio-desk', page: <StudioDesk /> };
    case 'studio-calendar': return { active: 'studio-calendar', page: <StudioCalendar /> };
    case 'studio-library': return { active: 'studio-library', page: <StudioLibrary /> };
    case 'studio-settings': return { active: 'studio-settings', page: <StudioSettings /> };
    case 'studio-book': return { active: 'studio-shelf', page: <StudioBook key={id} id={id} tab={parts[2] ?? ''} /> };
    case 'corporations': return { active: 'corporations', page: <Corporations /> };
    case 'jd-settlements': return { active: 'jd-settlements', page: <Settlements /> };
    case 'tax-filings': return { active: 'tax-filings', page: <TaxFilings /> };
    case 'imports': return { active: 'imports', page: <Imports /> };
    case 'people': return { active: 'people', page: <People /> };
    default: return { active: 'overview', page: <Overview /> };
  }
}

function Shell({ me, members }: { me: Me; members: MemberLite[] }) {
  const parts = useRoute();
  const { active, page } = route(me, parts);
  const [menuOpen, setMenuOpen] = useState(false);
  const [profile, setProfile] = useState(false);
  const toast = useToast();
  useEffect(() => setMenuOpen(false), [parts.join('/')]);
  const heroKey = allowed(me, parts[0] || 'overview', parts[1] || '') ? HERO[parts[0] || 'overview'] : undefined;
  const unread = useUnreadAnnouncements(parts.join('/'));
  const unreadMessages = useUnreadMessages(parts.join('/'));
  const unreadFaxes = useFaxUnread(hasDiv(me, 'jdco'), parts.join('/'));
  const studioUnread = useStudioUnread(hasDiv(me, 'publishing'), parts.join('/'));
  const badges: Record<string, number> = { announcements: unread, messages: unreadMessages, 'fax-list/inbox': unreadFaxes, 'studio-actions': studioUnread };
  const groups = NAV.filter(g => (!g.division || hasDiv(me, g.division)) && (!g.admin || isAdmin(me)));
  // Each heading opens and closes its group; the group with the current page opens by itself. Remembered on this device.
  const [openGroups, setOpenGroups] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(NAV_OPEN_KEY) || '[]'); } catch { return []; } });
  const keepOpen = (next: string[]) => { setOpenGroups(next); try { localStorage.setItem(NAV_OPEN_KEY, JSON.stringify(next)); } catch { /* private browsing */ } };
  const activeGroup = groups.find(g => g.items.some(i => 'path' in i && i.path === active))?.title;
  useEffect(() => { if (activeGroup && !openGroups.includes(activeGroup)) keepOpen([...openGroups, activeGroup]); }, [activeGroup]);
  const toggle = (t: string) => keepOpen(openGroups.includes(t) ? openGroups.filter(x => x !== t) : [...openGroups, t]);
  return (
    <>
      <div className="mbar"><button type="button" className="icon-btn" aria-label="Open menu" onClick={() => setMenuOpen(o => !o)}>☰</button><span className="wordmark">MOMENTUM</span><span /></div>
      <div className="shell">
        <nav className={`side${menuOpen ? ' open' : ''}`} aria-label="Main">
          <div className="brand"><div className="wordmark">MOMENTUM</div><div className="byline">By Jasmine Daya, Law Girl</div></div>
          {groups.map(g => {
            const open = openGroups.includes(g.title);
            const items = g.items.filter(i => (!('admin' in i && i.admin) || isAdmin(me)) && (!i.marketingOnly || !hasDiv(me, 'publishing')));
            const unreadIn = items.reduce((n, i) => n + ('path' in i ? badges[i.path] || 0 : 0), 0);
            const id = `nav-${g.title.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}`;
            return (
            <div className={`navg${open ? ' open' : ''}`} key={g.title}>
              <h4><button type="button" aria-expanded={open} aria-controls={id} onClick={() => toggle(g.title)}>
                {g.icon}<span className="navg-title">{g.title}</span>{!open && unreadIn > 0 && <span className="nav-badge" aria-label={`${unreadIn} unread`}>{unreadIn}</span>}<span className="navg-chev" aria-hidden="true">›</span>
              </button></h4>
              {open && <div id={id}>{items.map(i => 'heading' in i ? <div className="navsub" key={i.heading}>{i.heading}</div> : (
                <a key={i.path} href={href(i.path)} className={i.path === active ? 'on' : undefined} aria-current={i.path === active ? 'page' : undefined}><span>{i.label}</span>{badges[i.path] > 0 && <span className="nav-badge" aria-label={`${badges[i.path]} unread`}>{badges[i.path]}</span>}</a>
              ))}</div>}
            </div>
            );
          })}
          <div className="side-foot">
            <div className="me">{me.name}</div>
            <div className="muted" style={{ fontSize: 12 }}>{me.title || me.role}</div>
            <div className="row"><button type="button" className={`btn sm${me.title ? '' : ' accent'}`} onClick={() => setProfile(true)}>{me.title ? 'My profile' : 'Add my title'}</button>
              <button type="button" className="btn sm" onClick={signOut}>Sign out</button></div>
            {import.meta.env.DEV && <DevSwitcher members={members} />}
          </div>
        </nav>
        <div className={`scrim${menuOpen ? ' on' : ''}`} onClick={() => setMenuOpen(false)} />
        <main id="main" className={parts[0] === 'messages' ? 'wide' : MC_STACK.has(active) ? 'mc' : undefined}>
          {heroKey && <img className="hero-img" src={`/brand/${heroKey}.jpg`} alt="" />}
          {page}
        </main>
      </div>
      {profile && <FormModal title="My profile" size="narrow" fields={[{ k: 'title', l: 'Your title', req: true, full: true, help: 'For example Law Clerk or Marketing Coordinator.' }]} initial={{ title: me.title }}
        onClose={() => setProfile(false)} onSubmit={async v => { await api.patch('/api/me', { title: v.title }); toast('Title saved.'); location.reload(); }} />}
    </>
  );
}

/** Unread Publishing Studio notifications for the menu badge: every minute, on page changes, and when notifications are read. */
function useStudioUnread(on: boolean, page: string) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const check = () => api.get<{ unread: number }>('/api/studio/notices/unread').then(d => live && setN(d.unread), () => undefined);
    check();
    const t = setInterval(check, 60_000);
    window.addEventListener('momentum:studio', check);
    return () => { live = false; clearInterval(t); window.removeEventListener('momentum:studio', check); };
  }, [on, page]);
  return n;
}

/** Unread announcements for the menu badge: checked on every page change, every minute, and when announcements change. */
function useUnreadAnnouncements(page: string) {
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    const check = () => api.get<{ unread: number }>('/api/announcements/unread').then(d => live && setN(d.unread), () => undefined);
    check();
    const t = setInterval(check, 60_000);
    window.addEventListener('momentum:announcements', check);
    return () => { live = false; clearInterval(t); window.removeEventListener('momentum:announcements', check); };
  }, [page]);
  return n;
}

type Latest = { id: number; chatId: string; body: string; fromName: string | null; kind: string; chatName: string; hasFile: number };

/**
 * Unread direct messages for the menu count and the browser tab title, checked every 15 seconds. When desktop alerts are
 * on (Direct messages › Turn on desktop alerts) a new message pops up unless that conversation is already on screen.
 */
function useUnreadMessages(page: string) {
  const [n, setN] = useState(0);
  const seen = useRef<number | null>(null);
  useEffect(() => {
    let live = true;
    const check = () => api.get<{ unread: number; latest: Latest | null }>('/api/chat/unread').then(d => {
      if (!live) return;
      setN(d.unread);
      const l = d.latest;
      if (l && seen.current !== null && l.id > seen.current && 'Notification' in window && Notification.permission === 'granted'
        && (document.visibilityState !== 'visible' || location.hash !== `#/messages/${l.chatId}`)) {
        const note = new Notification(l.kind === 'channel' ? `${l.fromName ?? 'Someone'} in # ${l.chatName}` : l.fromName ?? 'New message',
          { body: l.body || (l.hasFile ? 'Sent a file' : ''), tag: `momentum-chat-${l.chatId}`});
        note.onclick = () => { window.focus(); location.hash = `#/messages/${l.chatId}`; note.close(); };
      }
      seen.current = Math.max(seen.current ?? 0, l?.id ?? 0);
    }, () => undefined);
    check();
    const t = setInterval(check, 15_000);
    window.addEventListener('momentum:chat', check);
    return () => { live = false; clearInterval(t); window.removeEventListener('momentum:chat', check); };
  }, [page]);
  useEffect(() => setUnreadTitle(n), [n]);
  return n;
}

async function signOut() {
  await fetch('/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => undefined);
  location.href = '/';
}

/** Local development only: act as another member to check what they can see. */
function DevSwitcher({ members }: { members: MemberLite[] }) {
  return (
    <label className="dev-switch">View as (local only)
      <select value={devUser.email} onChange={e => { sessionStorage.setItem('devUser', e.target.value); location.reload(); }}>
        <option value="">Default (.env)</option>
        {members.filter(m => m.email).map(m => <option key={m.id} value={m.email}>{m.name}</option>)}
      </select>
    </label>
  );
}

export function App() {
  if (import.meta.env.DEV) { try { devUser.email = sessionStorage.getItem('devUser') || ''; } catch { /* ignore */ } }
  const me = useLoad(() => api.get<{ member: Me }>('/api/me'), []);
  const members = useLoad(() => api.get<{ members: MemberLite[] }>('/api/members'), [me.data?.member.id]);
  if (me.error) {
    const e = me.error as ApiError;
    return (
      <div className="login"><main className="login-card">
        <img className="login-hero" src="/brand/staircase.jpg" alt="" />
        <h1 className="wordmark">MOMENTUM</h1><div className="byline">By Jasmine Daya, Law Girl</div>
        {e.status === 401 ? (
          <a className="btn accent" href={`/auth/login?next=${encodeURIComponent(location.pathname + location.search)}`}>Sign in with Google</a>
        ) : (
          <>
            <div className="qcard"><div className="lbl">{e.status === 403 ? 'No access yet' : 'Can’t open Momentum'}</div><p style={{ margin: '8px 0 0' }}>{e.message}</p></div>
            {e.status === 403 && <p><button type="button" className="btn sm" onClick={signOut}>Sign in with a different account</button></p>}
          </>
        )}
      </main></div>
    );
  }
  if (!me.data || !members.data) return <p className="muted" style={{ padding: 24 }}>Loading Momentum…</p>;
  return (
    <ToastProvider>
      <SessionCtx.Provider value={{ me: me.data.member, members: members.data.members, reloadMembers: members.reload, reloadMe: me.reload }}>
        <Shell me={me.data.member} members={members.data.members} />
      </SessionCtx.Provider>
    </ToastProvider>
  );
}
