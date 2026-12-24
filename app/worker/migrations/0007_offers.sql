-- One-time products next to the subscriptions, plans that can be deleted, and the December 2026 offers.

-- Set = a one-time purchase at this price (cents); NULL = a subscription.
ALTER TABLE pricing_plans ADD COLUMN once_cents INTEGER;
-- Deleted in the Pricing tab. The row stays, so a payment already under way when it was deleted still works.
ALTER TABLE pricing_plans ADD COLUMN deleted_at TEXT;

-- The plans already there are left alone: delete them in the Pricing tab when ready.
INSERT OR IGNORE INTO pricing_plans (id, name, blurb, courses, monthly_cents, trial_days, sort, once_cents, updated_at) VALUES
  ('one', 'One Course', 'Any one course, with a 30-day free trial', 1, 500, 30, 10, NULL, '2026-12-23T00:00:00.000Z'),
  ('two', 'Two Courses', 'Any two courses', 2, 800, 0, 11, NULL, '2026-12-23T00:00:00.000Z'),
  ('study', 'Study Material', 'Printable textbooks, flashcards and practice exams', NULL, 0, 0, 12, 1000, '2026-12-23T00:00:00.000Z');

-- One-time purchases that were paid (one row per Stripe Checkout session).
CREATE TABLE purchases (
  id TEXT PRIMARY KEY,                        -- Stripe Checkout session id
  user_sub TEXT NOT NULL,
  product TEXT NOT NULL,                      -- pricing_plans id
  amount INTEGER NOT NULL,                    -- cents
  currency TEXT NOT NULL,
  payment_intent TEXT,
  paid_at TEXT NOT NULL,
  refunded_at TEXT                            -- set when Stripe says it was refunded in full
);
CREATE INDEX purchases_user ON purchases(user_sub);
CREATE INDEX purchases_intent ON purchases(payment_intent);
