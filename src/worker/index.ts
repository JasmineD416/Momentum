import { Hono } from 'hono';
import { ZodError } from 'zod';
import { requireMember, sameOriginJson } from './auth';
import { publicEmail } from './email/public';
import { signupPublic } from './email/signup';
import type { AppEnv } from './env';
import { signIn } from './google';
import { announcements } from './routes/announcements';
import { attention } from './routes/attention';
import { chat } from './routes/chat';
import { library } from './routes/library';
import { claims } from './routes/claims';
import { corporations } from './routes/corporations';
import { campaigns } from './routes/campaigns';
import { directory } from './routes/directory';
import { email } from './routes/email';
import { emailCampaigns } from './routes/emailcampaigns';
import { emailPlatform } from './routes/emailplatform';
import { emailAutomations } from './routes/emailautomations';
import { emailReplies, emailReplyHooks } from './routes/emailreplies';
import { expenses } from './routes/expenses';
import { fax } from './routes/fax';
import { faxHooks } from './fax/public';
import { webIntake, webIntakeHooks } from './routes/webintake';
import { phoneHooks } from './phone/hooks';
import { phone } from './routes/phone';
import { fileChart } from './routes/filechart';
import { firm } from './routes/firm';
import { imports } from './routes/imports';
import { marketing } from './routes/marketing';
import { mcc } from './routes/mcc';
import { mccOps } from './routes/mccops';
import { mccReports } from './routes/mccreports';
import { mccInt } from './routes/mccintegrations';
import { people } from './routes/people';
import { records } from './routes/records';
import { properties } from './routes/properties';
import { payables } from './routes/payables';
import { pncs } from './routes/pncs';
import { pncDashboard } from './routes/pncdashboard';
import { settlements } from './routes/settlements';
import { messageLog } from './routes/messagelog';
import { reports } from './routes/reports';
import { studio } from './routes/studio';
import { team } from './routes/team';
import { trackers } from './routes/trackers';
import { HttpError } from './util';

export const app = new Hono<AppEnv>();

// Private data: never cache, never frame, send nothing to other sites.
app.use('/api/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  // Fax PDFs may be shown inside Momentum's own pages (the preview before sending); nothing else may be framed.
  c.header('X-Frame-Options', c.res.headers.get('x-frame-options') === 'SAMEORIGIN' ? 'SAMEORIGIN' : 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
});
app.use('/api/*', sameOriginJson, requireMember);

// Signing in, health checks, unsubscribe links, Amazon SES notifications, the fax carrier (signed webhooks, signed document links)
// the website contact form (secret link) and the Telnyx phone webhooks (secret link, signature checked): the only routes that don't require a member.
app.route('/auth', signIn);
app.get('/healthz', c => c.text('ok'));
app.route('/', publicEmail);
app.route('/', signupPublic);
app.route('/', faxHooks);
app.route('/', webIntakeHooks);
app.route('/', emailReplyHooks);
app.route('/', phoneHooks);

app.route('/api/records', records);
app.route('/api', people);
app.route('/api', firm);
app.route('/api/web-intake', webIntake);
app.route('/api/phone', phone);
app.route('/api/pnc-dashboard', pncDashboard);
app.route('/api/pncs', pncs);
app.route('/api/message-log', messageLog);
app.route('/api/file-chart', fileChart);
app.route('/api/studio', studio);
app.route('/api/accounting/settlements', settlements);
app.route('/api/accounting', corporations);
app.route('/api/expenses', expenses);
app.route('/api', directory);
app.route('/api/imports', imports);
app.route('/api/marketing', marketing);
app.route('/api/marketing', campaigns);
app.route('/api/mcc', mcc);
app.route('/api/mcc', mccOps);
app.route('/api/mcc', mccReports);
app.route('/api/mcc', mccInt);
app.route('/api', team);
app.route('/api/trackers', trackers);
app.route('/api/reports', reports);
app.route('/api', attention);
app.route('/api/email', email);
app.route('/api/email', emailCampaigns);
app.route('/api/email', emailPlatform);
app.route('/api/email', emailAutomations);
app.route('/api/email', emailReplies);
app.route('/api/properties', properties);
app.route('/api/payables', payables);
app.route('/api/announcements', announcements);
app.route('/api/claims', claims);
app.route('/api/chat', chat);
app.route('/api/library', library);
app.route('/api', fax);

app.notFound(c => (c.req.path.startsWith('/api/') ? c.json({ error: 'Not found.' }, 404) : c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.text('Not found.', 404)));

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  if (err instanceof ZodError) return c.json({ error: err.issues[0]?.message ?? 'Invalid request.' }, 400);
  if (/UNIQUE constraint failed: matters\.file_number/.test(String(err))) return c.json({ error: 'That file number is already in use.' }, 409);
  console.error('Unhandled error', err);
  return c.json({ error: 'Something went wrong on the server. Nothing was saved; please try again.' }, 500);
});
