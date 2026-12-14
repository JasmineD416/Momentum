-- JD&Co is now JD Law (Dec 13, 2026). Renames the firm wherever Momentum stores it as a name or brand: brand fields and lists,
-- the email brand, the Fax Centre sender name and team document titles. Notes people wrote, the activity log and the
-- tamper-proof consent and email-event records are left as written.
-- The legal name "Jasmine Daya & Co." is unchanged.
UPDATE expenses SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE campaigns SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE mk_companies SET brands = REPLACE(REPLACE(brands, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brands LIKE '%JD&Co%';
UPDATE mk_contacts SET brands = REPLACE(REPLACE(brands, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brands LIKE '%JD&Co%';
UPDATE mk_opportunities SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE programs SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE email_senders SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE subscriptions SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE subscriber_imports SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE mailings SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE send_counts SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE tasks SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE personal_tasks SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE mc_brands SET legacy_brand = REPLACE(REPLACE(legacy_brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE legacy_brand LIKE '%JD&Co%';
UPDATE email_brands SET name = REPLACE(REPLACE(name, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE name LIKE '%JD&Co%';
UPDATE email_brands SET campaign_brand = REPLACE(REPLACE(campaign_brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE campaign_brand LIKE '%JD&Co%';
UPDATE email_directories SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE email_tags SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE suppressions SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE email_segments SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE email_templates SET brand = REPLACE(REPLACE(brand, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE brand LIKE '%JD&Co%';
UPDATE fax_settings SET data = REPLACE(REPLACE(data, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE data LIKE '%JD&Co%';
UPDATE team_docs SET title = REPLACE(REPLACE(title, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE title LIKE '%JD&Co%';
UPDATE calendar_entries SET title = REPLACE(REPLACE(title, 'JD&Co Law Firm', 'JD Law'), 'JD&Co', 'JD Law') WHERE title LIKE '%JD&Co%';
