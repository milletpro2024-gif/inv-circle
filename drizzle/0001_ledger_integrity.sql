-- Ledger integrity: line shape, balanced entries per currency, append-only posted records.

ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_one_side_chk"
  CHECK (("debit" >= 0 AND "credit" >= 0) AND (("debit" > 0 AND "credit" = 0) OR ("credit" > 0 AND "debit" = 0)));
--> statement-breakpoint
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_positive_chk" CHECK ("amount" > 0);
--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_amounts_chk" CHECK ("cash_amount" >= 0 AND "tds_amount" >= 0 AND "gross_amount" = "cash_amount" + "tds_amount");
--> statement-breakpoint
ALTER TABLE "disbursements" ADD CONSTRAINT "disbursements_amounts_chk" CHECK ("gross_amount" > 0 AND "discount_amount" >= 0 AND "net_amount" = "gross_amount" - "discount_amount");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION ic_check_entry_balanced() RETURNS trigger AS $$
DECLARE
  bad record;
  target uuid;
BEGIN
  target := COALESCE(NEW.entry_id, OLD.entry_id);
  SELECT currency, SUM(debit) AS d, SUM(credit) AS c INTO bad
    FROM journal_lines WHERE entry_id = target
    GROUP BY currency HAVING SUM(debit) <> SUM(credit) LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Journal entry % is unbalanced in % (debits %, credits %)', target, bad.currency, bad.d, bad.c
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_lines_balanced
  AFTER INSERT ON journal_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ic_check_entry_balanced();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION ic_forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% on % is not permitted: posted records are immutable (use a reversal or adjustment entry)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER journal_lines_immutable BEFORE UPDATE OR DELETE ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION ic_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION ic_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER approval_actions_immutable BEFORE UPDATE OR DELETE ON approval_actions
  FOR EACH ROW EXECUTE FUNCTION ic_forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER accruals_immutable BEFORE DELETE ON accruals
  FOR EACH ROW EXECUTE FUNCTION ic_forbid_mutation();
--> statement-breakpoint
-- Journal entries: only the reversal link and reconciliation status may change after posting.
CREATE OR REPLACE FUNCTION ic_journal_entry_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Deleting journal entries is not permitted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (NEW.posting_key, NEW.entity_id, NEW.agreement_id, NEW.investor_id, NEW.currency, NEW.category,
      NEW.effective_date, NEW.posting_date, NEW.description, NEW.reference, NEW.reversal_of_id, NEW.initiator_id, NEW.checker_id)
     IS DISTINCT FROM
     (OLD.posting_key, OLD.entity_id, OLD.agreement_id, OLD.investor_id, OLD.currency, OLD.category,
      OLD.effective_date, OLD.posting_date, OLD.description, OLD.reference, OLD.reversal_of_id, OLD.initiator_id, OLD.checker_id) THEN
    RAISE EXCEPTION 'Posted journal entries are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.reversed_by_id IS NOT NULL AND NEW.reversed_by_id IS DISTINCT FROM OLD.reversed_by_id THEN
    RAISE EXCEPTION 'Journal entry already reversed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER journal_entries_guard BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION ic_journal_entry_guard();
