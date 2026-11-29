-- Properties contacts record which property or properties each service provider works on.
CREATE TABLE contact_properties (
  contact_id TEXT NOT NULL REFERENCES div_contacts(id) ON DELETE CASCADE,
  property_id TEXT NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
  PRIMARY KEY (contact_id, property_id)
);
CREATE INDEX contact_properties_property ON contact_properties (property_id);

-- Contacts copied from the old per-property service providers (migration 0007 kept their ids) start linked to that property.
INSERT OR IGNORE INTO contact_properties (contact_id, property_id)
  SELECT s.id, s.property_id FROM property_providers s
  WHERE s.id IN (SELECT id FROM div_contacts WHERE division = 'properties') AND s.property_id IN (SELECT id FROM properties);
