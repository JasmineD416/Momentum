-- Publishing Studio: "The Home Owner's Insurance Handbook" is now "The Property Owner's Insurance Handbook" (HOI-001), and its
-- Practitioner's Guide (HOI-002) follows. Only titles still worded the original way are changed.
UPDATE pub_books SET title = replace(title, 'The Home Owner’s Insurance Handbook', 'The Property Owner’s Insurance Handbook')
  WHERE id IN ('pb-hoi-001', 'pb-hoi-002') AND title LIKE 'The Home Owner’s Insurance Handbook%';
