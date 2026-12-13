-- No. on every list (house rule, see CLAUDE.md). Each row is numbered 1, 2, 3 … in the order it was added; the number
-- stays with it when the list is sorted, filtered, searched or edited, and new rows (by hand or imported) get the next one.
-- Lists that are reports, logs or parts of another record count their rows as shown instead.

-- Phone Centre call log
ALTER TABLE calls ADD COLUMN number INTEGER;
UPDATE calls SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM calls) x WHERE x.r = calls.rowid);
CREATE UNIQUE INDEX calls_number ON calls (number);
CREATE TRIGGER calls_number_added AFTER INSERT ON calls WHEN NEW.number IS NULL BEGIN
  UPDATE calls SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM calls) WHERE rowid = NEW.rowid;
END;

-- Phone Centre outgoing calls
ALTER TABLE outbound_calls ADD COLUMN number INTEGER;
UPDATE outbound_calls SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM outbound_calls) x WHERE x.r = outbound_calls.rowid);
CREATE UNIQUE INDEX outbound_calls_number ON outbound_calls (number);
CREATE TRIGGER outbound_calls_number_added AFTER INSERT ON outbound_calls WHEN NEW.number IS NULL BEGIN
  UPDATE outbound_calls SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM outbound_calls) WHERE rowid = NEW.rowid;
END;

-- Fax Centre faxes
ALTER TABLE fax_records ADD COLUMN number INTEGER;
UPDATE fax_records SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM fax_records) x WHERE x.r = fax_records.rowid);
CREATE UNIQUE INDEX fax_records_number ON fax_records (number);
CREATE TRIGGER fax_records_number_added AFTER INSERT ON fax_records WHEN NEW.number IS NULL BEGIN
  UPDATE fax_records SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM fax_records) WHERE rowid = NEW.rowid;
END;

-- PNC tracker
ALTER TABLE pncs ADD COLUMN number INTEGER;
UPDATE pncs SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM pncs) x WHERE x.r = pncs.rowid);
CREATE UNIQUE INDEX pncs_number ON pncs (number);
CREATE TRIGGER pncs_number_added AFTER INSERT ON pncs WHEN NEW.number IS NULL BEGIN
  UPDATE pncs SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM pncs) WHERE rowid = NEW.rowid;
END;

-- Message tracker
ALTER TABLE message_log ADD COLUMN number INTEGER;
UPDATE message_log SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM message_log) x WHERE x.r = message_log.rowid);
CREATE UNIQUE INDEX message_log_number ON message_log (number);
CREATE TRIGGER message_log_number_added AFTER INSERT ON message_log WHEN NEW.number IS NULL BEGIN
  UPDATE message_log SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM message_log) WHERE rowid = NEW.rowid;
END;

-- File chart
ALTER TABLE file_chart ADD COLUMN number INTEGER;
UPDATE file_chart SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM file_chart) x WHERE x.r = file_chart.rowid);
CREATE UNIQUE INDEX file_chart_number ON file_chart (number);
CREATE TRIGGER file_chart_number_added AFTER INSERT ON file_chart WHEN NEW.number IS NULL BEGIN
  UPDATE file_chart SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM file_chart) WHERE rowid = NEW.rowid;
END;

-- Client and marketing expenses
ALTER TABLE expenses ADD COLUMN number INTEGER;
UPDATE expenses SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM expenses) x WHERE x.r = expenses.rowid);
CREATE UNIQUE INDEX expenses_number ON expenses (number);
CREATE TRIGGER expenses_number_added AFTER INSERT ON expenses WHEN NEW.number IS NULL BEGIN
  UPDATE expenses SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM expenses) WHERE rowid = NEW.rowid;
END;

-- Expense claims
ALTER TABLE team_expenses ADD COLUMN number INTEGER;
UPDATE team_expenses SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM team_expenses) x WHERE x.r = team_expenses.rowid);
CREATE UNIQUE INDEX team_expenses_number ON team_expenses (number);
CREATE TRIGGER team_expenses_number_added AFTER INSERT ON team_expenses WHEN NEW.number IS NULL BEGIN
  UPDATE team_expenses SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM team_expenses) WHERE rowid = NEW.rowid;
END;

-- Team workspace
ALTER TABLE tasks ADD COLUMN number INTEGER;
UPDATE tasks SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM tasks) x WHERE x.r = tasks.rowid);
CREATE UNIQUE INDEX tasks_number ON tasks (number);
CREATE TRIGGER tasks_number_added AFTER INSERT ON tasks WHEN NEW.number IS NULL BEGIN
  UPDATE tasks SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks) WHERE rowid = NEW.rowid;
END;

-- People and access
ALTER TABLE members ADD COLUMN number INTEGER;
UPDATE members SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM members) x WHERE x.r = members.rowid);
CREATE UNIQUE INDEX members_number ON members (number);
CREATE TRIGGER members_number_added AFTER INSERT ON members WHEN NEW.number IS NULL BEGIN
  UPDATE members SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM members) WHERE rowid = NEW.rowid;
END;

-- Document folders (per folder)
ALTER TABLE folder_items ADD COLUMN number INTEGER;
UPDATE folder_items SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (PARTITION BY folder ORDER BY created_at, rowid) AS n FROM folder_items) x WHERE x.r = folder_items.rowid);
CREATE UNIQUE INDEX folder_items_number ON folder_items (folder, number);
CREATE TRIGGER folder_items_number_added AFTER INSERT ON folder_items WHEN NEW.number IS NULL BEGIN
  UPDATE folder_items SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM folder_items WHERE folder IS NEW.folder) WHERE rowid = NEW.rowid;
END;

-- Import records history
ALTER TABLE import_batches ADD COLUMN number INTEGER;
UPDATE import_batches SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM import_batches) x WHERE x.r = import_batches.rowid);
CREATE UNIQUE INDEX import_batches_number ON import_batches (number);
CREATE TRIGGER import_batches_number_added AFTER INSERT ON import_batches WHEN NEW.number IS NULL BEGIN
  UPDATE import_batches SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM import_batches) WHERE rowid = NEW.rowid;
END;

-- Corporations
ALTER TABLE corporations ADD COLUMN number INTEGER;
UPDATE corporations SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM corporations) x WHERE x.r = corporations.rowid);
CREATE UNIQUE INDEX corporations_number ON corporations (number);
CREATE TRIGGER corporations_number_added AFTER INSERT ON corporations WHEN NEW.number IS NULL BEGIN
  UPDATE corporations SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM corporations) WHERE rowid = NEW.rowid;
END;

-- Tax filing tracker
ALTER TABLE tax_filings ADD COLUMN number INTEGER;
UPDATE tax_filings SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM tax_filings) x WHERE x.r = tax_filings.rowid);
CREATE UNIQUE INDEX tax_filings_number ON tax_filings (number);
CREATE TRIGGER tax_filings_number_added AFTER INSERT ON tax_filings WHEN NEW.number IS NULL BEGIN
  UPDATE tax_filings SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM tax_filings) WHERE rowid = NEW.rowid;
END;

-- Properties (current and former)
ALTER TABLE properties ADD COLUMN number INTEGER;
UPDATE properties SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM properties) x WHERE x.r = properties.rowid);
CREATE UNIQUE INDEX properties_number ON properties (number);
CREATE TRIGGER properties_number_added AFTER INSERT ON properties WHEN NEW.number IS NULL BEGIN
  UPDATE properties SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM properties) WHERE rowid = NEW.rowid;
END;

-- Property tenants
ALTER TABLE property_tenants ADD COLUMN number INTEGER;
UPDATE property_tenants SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM property_tenants) x WHERE x.r = property_tenants.rowid);
CREATE UNIQUE INDEX property_tenants_number ON property_tenants (number);
CREATE TRIGGER property_tenants_number_added AFTER INSERT ON property_tenants WHEN NEW.number IS NULL BEGIN
  UPDATE property_tenants SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM property_tenants) WHERE rowid = NEW.rowid;
END;

-- Company directory
ALTER TABLE mk_companies ADD COLUMN number INTEGER;
UPDATE mk_companies SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mk_companies) x WHERE x.r = mk_companies.rowid);
CREATE UNIQUE INDEX mk_companies_number ON mk_companies (number);
CREATE TRIGGER mk_companies_number_added AFTER INSERT ON mk_companies WHEN NEW.number IS NULL BEGIN
  UPDATE mk_companies SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mk_companies) WHERE rowid = NEW.rowid;
END;

-- Opportunities
ALTER TABLE mk_opportunities ADD COLUMN number INTEGER;
UPDATE mk_opportunities SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mk_opportunities) x WHERE x.r = mk_opportunities.rowid);
CREATE UNIQUE INDEX mk_opportunities_number ON mk_opportunities (number);
CREATE TRIGGER mk_opportunities_number_added AFTER INSERT ON mk_opportunities WHEN NEW.number IS NULL BEGIN
  UPDATE mk_opportunities SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mk_opportunities) WHERE rowid = NEW.rowid;
END;

-- Marketing programs
ALTER TABLE programs ADD COLUMN number INTEGER;
UPDATE programs SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM programs) x WHERE x.r = programs.rowid);
CREATE UNIQUE INDEX programs_number ON programs (number);
CREATE TRIGGER programs_number_added AFTER INSERT ON programs WHEN NEW.number IS NULL BEGIN
  UPDATE programs SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM programs) WHERE rowid = NEW.rowid;
END;

-- Campaign manager and specialist trackers
ALTER TABLE campaigns ADD COLUMN number INTEGER;
UPDATE campaigns SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM campaigns) x WHERE x.r = campaigns.rowid);
CREATE UNIQUE INDEX campaigns_number ON campaigns (number);
CREATE TRIGGER campaigns_number_added AFTER INSERT ON campaigns WHEN NEW.number IS NULL BEGIN
  UPDATE campaigns SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM campaigns) WHERE rowid = NEW.rowid;
END;

-- Command Centre tasks
ALTER TABLE mc_tasks ADD COLUMN number INTEGER;
UPDATE mc_tasks SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_tasks) x WHERE x.r = mc_tasks.rowid);
CREATE UNIQUE INDEX mc_tasks_number ON mc_tasks (number);
CREATE TRIGGER mc_tasks_number_added AFTER INSERT ON mc_tasks WHEN NEW.number IS NULL BEGIN
  UPDATE mc_tasks SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_tasks) WHERE rowid = NEW.rowid;
END;

-- Command Centre deliverables
ALTER TABLE mc_deliverables ADD COLUMN number INTEGER;
UPDATE mc_deliverables SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_deliverables) x WHERE x.r = mc_deliverables.rowid);
CREATE UNIQUE INDEX mc_deliverables_number ON mc_deliverables (number);
CREATE TRIGGER mc_deliverables_number_added AFTER INSERT ON mc_deliverables WHEN NEW.number IS NULL BEGIN
  UPDATE mc_deliverables SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_deliverables) WHERE rowid = NEW.rowid;
END;

-- Content production
ALTER TABLE mc_content ADD COLUMN number INTEGER;
UPDATE mc_content SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_content) x WHERE x.r = mc_content.rowid);
CREATE UNIQUE INDEX mc_content_number ON mc_content (number);
CREATE TRIGGER mc_content_number_added AFTER INSERT ON mc_content WHEN NEW.number IS NULL BEGIN
  UPDATE mc_content SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_content) WHERE rowid = NEW.rowid;
END;

-- Channel inventory
ALTER TABLE mc_channels ADD COLUMN number INTEGER;
UPDATE mc_channels SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_channels) x WHERE x.r = mc_channels.rowid);
CREATE UNIQUE INDEX mc_channels_number ON mc_channels (number);
CREATE TRIGGER mc_channels_number_added AFTER INSERT ON mc_channels WHEN NEW.number IS NULL BEGIN
  UPDATE mc_channels SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_channels) WHERE rowid = NEW.rowid;
END;

-- Task templates
ALTER TABLE mc_templates ADD COLUMN number INTEGER;
UPDATE mc_templates SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_templates) x WHERE x.r = mc_templates.rowid);
CREATE UNIQUE INDEX mc_templates_number ON mc_templates (number);
CREATE TRIGGER mc_templates_number_added AFTER INSERT ON mc_templates WHEN NEW.number IS NULL BEGIN
  UPDATE mc_templates SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_templates) WHERE rowid = NEW.rowid;
END;

-- Brand asset library
ALTER TABLE mc_assets ADD COLUMN number INTEGER;
UPDATE mc_assets SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_assets) x WHERE x.r = mc_assets.rowid);
CREATE UNIQUE INDEX mc_assets_number ON mc_assets (number);
CREATE TRIGGER mc_assets_number_added AFTER INSERT ON mc_assets WHEN NEW.number IS NULL BEGIN
  UPDATE mc_assets SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_assets) WHERE rowid = NEW.rowid;
END;

-- Monthly reports
ALTER TABLE mc_reports ADD COLUMN number INTEGER;
UPDATE mc_reports SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_reports) x WHERE x.r = mc_reports.rowid);
CREATE UNIQUE INDEX mc_reports_number ON mc_reports (number);
CREATE TRIGGER mc_reports_number_added AFTER INSERT ON mc_reports WHEN NEW.number IS NULL BEGIN
  UPDATE mc_reports SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_reports) WHERE rowid = NEW.rowid;
END;

-- Command Centre imports
ALTER TABLE mc_imports ADD COLUMN number INTEGER;
UPDATE mc_imports SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_imports) x WHERE x.r = mc_imports.rowid);
CREATE UNIQUE INDEX mc_imports_number ON mc_imports (number);
CREATE TRIGGER mc_imports_number_added AFTER INSERT ON mc_imports WHEN NEW.number IS NULL BEGIN
  UPDATE mc_imports SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_imports) WHERE rowid = NEW.rowid;
END;

-- Mailings
ALTER TABLE mailings ADD COLUMN number INTEGER;
UPDATE mailings SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mailings) x WHERE x.r = mailings.rowid);
CREATE UNIQUE INDEX mailings_number ON mailings (number);
CREATE TRIGGER mailings_number_added AFTER INSERT ON mailings WHEN NEW.number IS NULL BEGIN
  UPDATE mailings SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mailings) WHERE rowid = NEW.rowid;
END;

-- Email list subscribers
ALTER TABLE subscribers ADD COLUMN number INTEGER;
UPDATE subscribers SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM subscribers) x WHERE x.r = subscribers.rowid);
CREATE UNIQUE INDEX subscribers_number ON subscribers (number);
CREATE TRIGGER subscribers_number_added AFTER INSERT ON subscribers WHEN NEW.number IS NULL BEGIN
  UPDATE subscribers SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM subscribers) WHERE rowid = NEW.rowid;
END;

-- Email suppressions
ALTER TABLE suppressions ADD COLUMN number INTEGER;
UPDATE suppressions SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM suppressions) x WHERE x.r = suppressions.rowid);
CREATE UNIQUE INDEX suppressions_number ON suppressions (number);
CREATE TRIGGER suppressions_number_added AFTER INSERT ON suppressions WHEN NEW.number IS NULL BEGIN
  UPDATE suppressions SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM suppressions) WHERE rowid = NEW.rowid;
END;

-- Email directories
ALTER TABLE email_directories ADD COLUMN number INTEGER;
UPDATE email_directories SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM email_directories) x WHERE x.r = email_directories.rowid);
CREATE UNIQUE INDEX email_directories_number ON email_directories (number);
CREATE TRIGGER email_directories_number_added AFTER INSERT ON email_directories WHEN NEW.number IS NULL BEGIN
  UPDATE email_directories SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM email_directories) WHERE rowid = NEW.rowid;
END;

-- Email segments
ALTER TABLE email_segments ADD COLUMN number INTEGER;
UPDATE email_segments SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM email_segments) x WHERE x.r = email_segments.rowid);
CREATE UNIQUE INDEX email_segments_number ON email_segments (number);
CREATE TRIGGER email_segments_number_added AFTER INSERT ON email_segments WHEN NEW.number IS NULL BEGIN
  UPDATE email_segments SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM email_segments) WHERE rowid = NEW.rowid;
END;

-- Email templates
ALTER TABLE email_templates ADD COLUMN number INTEGER;
UPDATE email_templates SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM email_templates) x WHERE x.r = email_templates.rowid);
CREATE UNIQUE INDEX email_templates_number ON email_templates (number);
CREATE TRIGGER email_templates_number_added AFTER INSERT ON email_templates WHEN NEW.number IS NULL BEGIN
  UPDATE email_templates SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM email_templates) WHERE rowid = NEW.rowid;
END;

-- Sign-up forms
ALTER TABLE email_forms ADD COLUMN number INTEGER;
UPDATE email_forms SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM email_forms) x WHERE x.r = email_forms.rowid);
CREATE UNIQUE INDEX email_forms_number ON email_forms (number);
CREATE TRIGGER email_forms_number_added AFTER INSERT ON email_forms WHEN NEW.number IS NULL BEGIN
  UPDATE email_forms SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM email_forms) WHERE rowid = NEW.rowid;
END;

-- Email automations
ALTER TABLE email_automations ADD COLUMN number INTEGER;
UPDATE email_automations SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM email_automations) x WHERE x.r = email_automations.rowid);
CREATE UNIQUE INDEX email_automations_number ON email_automations (number);
CREATE TRIGGER email_automations_number_added AFTER INSERT ON email_automations WHEN NEW.number IS NULL BEGIN
  UPDATE email_automations SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM email_automations) WHERE rowid = NEW.rowid;
END;

-- Email replies
ALTER TABLE email_replies ADD COLUMN number INTEGER;
UPDATE email_replies SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY received_at, rowid) AS n FROM email_replies) x WHERE x.r = email_replies.rowid);
CREATE UNIQUE INDEX email_replies_number ON email_replies (number);
CREATE TRIGGER email_replies_number_added AFTER INSERT ON email_replies WHEN NEW.number IS NULL BEGIN
  UPDATE email_replies SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM email_replies) WHERE rowid = NEW.rowid;
END;

-- Brand directory and channel matrix
ALTER TABLE mc_brands ADD COLUMN number INTEGER;
UPDATE mc_brands SET number = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM mc_brands) x WHERE x.r = mc_brands.rowid);
CREATE UNIQUE INDEX mc_brands_number ON mc_brands (number);
CREATE TRIGGER mc_brands_number_added AFTER INSERT ON mc_brands WHEN NEW.number IS NULL BEGIN
  UPDATE mc_brands SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM mc_brands) WHERE rowid = NEW.rowid;
END;

-- Publishing production tracker. Editions already use "number" for the edition (1st, 2nd …), so the list No. is list_no.
ALTER TABLE pub_editions ADD COLUMN list_no INTEGER;
UPDATE pub_editions SET list_no = (SELECT n FROM (SELECT rowid AS r, ROW_NUMBER() OVER (ORDER BY created_at, rowid) AS n FROM pub_editions) x WHERE x.r = pub_editions.rowid);
CREATE UNIQUE INDEX pub_editions_list_no ON pub_editions (list_no);
CREATE TRIGGER pub_editions_list_no_added AFTER INSERT ON pub_editions WHEN NEW.list_no IS NULL BEGIN
  UPDATE pub_editions SET list_no = (SELECT COALESCE(MAX(list_no), 0) + 1 FROM pub_editions) WHERE rowid = NEW.rowid;
END;
