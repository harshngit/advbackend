-- Sample limitation rules for the calculator. NOT legal advice: every saved calculation requires
-- reviewedAck from the advocate. Have a practising advocate verify periods before launch.
-- `days` or `months` (calendar months; 3 years = 36). Idempotent on `code`.
INSERT INTO limitation_rules (code, title, statute_ref, days, months, start_event, copy_time_excludable, notes)
VALUES
  ('LA-ART-116A', 'Appeal to a High Court under the CPC',                      'Limitation Act 1963, Art. 116(a)', 90,   NULL, 'Date of the decree or order', true,  NULL),
  ('LA-ART-116B', 'Appeal to any other court under the CPC',                   'Limitation Act 1963, Art. 116(b)', 30,   NULL, 'Date of the decree or order', true,  NULL),
  ('LA-ART-117',  'Appeal from a decree or order of a High Court to the same court', 'Limitation Act 1963, Art. 117', 30, NULL, 'Date of the decree or order', true, NULL),
  ('LA-ART-123',  'Set aside an ex parte decree',                              'Limitation Act 1963, Art. 123',    30,   NULL, 'Date of the decree, or of knowledge where summons was not duly served', false, NULL),
  ('LA-ART-124',  'Review of judgment by a court other than the Supreme Court','Limitation Act 1963, Art. 124',    30,   NULL, 'Date of the decree or order', true,  NULL),
  ('LA-ART-131',  'Revision under the CPC or criminal procedure code',         'Limitation Act 1963, Art. 131',    90,   NULL, 'Date of the decree, order or sentence', true, 'Applies to revisions under BNSS as well; confirm against current rules.'),
  ('LA-ART-113',  'Suit for which no period is provided elsewhere',            'Limitation Act 1963, Art. 113',    NULL, 36,   'When the right to sue accrues', false, NULL),
  ('LA-ART-55',   'Compensation for breach of contract',                       'Limitation Act 1963, Art. 55',     NULL, 36,   'When the contract is broken', false, NULL),
  ('LA-ART-58',   'Suit to obtain any other declaration',                      'Limitation Act 1963, Art. 58',     NULL, 36,   'When the right to sue first accrues', false, NULL),
  ('LA-ART-65',   'Possession of immovable property based on title',          'Limitation Act 1963, Art. 65',     NULL, 144,  'When possession of the defendant becomes adverse', false, NULL),
  ('LA-ART-136',  'Execution of a decree (other than mandatory injunction)',   'Limitation Act 1963, Art. 136',    NULL, 144,  'When the decree becomes enforceable', false, NULL),
  ('LA-ART-137',  'Any other application for which no period is provided',     'Limitation Act 1963, Art. 137',    NULL, 36,   'When the right to apply accrues', false, NULL),
  ('NI-142',      'Complaint for dishonour of cheque',                         'Negotiable Instruments Act 1881, s.142(1)(b)', NULL, 1, 'Date the cause of action arises under s.138(c)', false, 'Court may condone delay on sufficient cause.'),
  ('CPA-69',      'Consumer complaint',                                        'Consumer Protection Act 2019, s.69(1)', NULL, 24, 'Date on which the cause of action arose', false, 'Commission may condone delay on sufficient cause.'),
  ('AC-34',       'Application to set aside an arbitral award',                'Arbitration and Conciliation Act 1996, s.34(3)', NULL, 3, 'Date of receipt of the award', false, 'Further 30 days only on sufficient cause; not beyond.'),
  ('SC-SLP-CIVIL','Special leave petition (civil) against a High Court judgment', 'Supreme Court Rules 2013, Order XXI r.1', 90, NULL, 'Date of the judgment or order', true, 'Refusal of certificate of fitness: 60 days from refusal.')
ON CONFLICT (code) DO UPDATE
SET title = EXCLUDED.title, statute_ref = EXCLUDED.statute_ref, days = EXCLUDED.days, months = EXCLUDED.months,
    start_event = EXCLUDED.start_event, copy_time_excludable = EXCLUDED.copy_time_excludable, notes = EXCLUDED.notes;
