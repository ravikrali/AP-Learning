-- The 30-day trial on One Course replaces the free plan (it can be added again in the Pricing tab).
UPDATE pricing_plans SET deleted_at = '2026-12-24T00:00:00.000Z', updated_at = '2026-12-24T00:00:00.000Z' WHERE id = 'free';
UPDATE pricing_plans SET blurb = 'Any one course, with a 30-day free trial, no card needed' WHERE id = 'one';
