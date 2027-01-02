-- Affiliate referral attribution safeguards.
-- One public lead can be attributed to at most one affiliate.
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_referrals_unique_lead
ON affiliate_referrals(lead_id)
WHERE lead_id IS NOT NULL;

-- Case-insensitive lookup for public referral codes.
CREATE INDEX IF NOT EXISTS idx_affiliates_referral_code_upper
ON affiliates(upper(referral_code));
