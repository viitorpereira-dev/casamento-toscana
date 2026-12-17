BEGIN;

CREATE FUNCTION public.guard_gift_price_change() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.gift_claims
    WHERE gift_id = OLD.id
      AND (status IN ('payment_reported', 'confirmed') OR (status = 'reserved' AND expires_at > now()))
  ) THEN
    RAISE EXCEPTION 'GIFT_PRICE_CHANGE_BLOCKED' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_gift_price_change() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.guard_gift_price_change() TO service_role;

-- Claim creation locks this same gift row before granting a reservation.
CREATE TRIGGER gifts_guard_price_change
BEFORE UPDATE OF price ON public.gifts
FOR EACH ROW WHEN (OLD.price IS DISTINCT FROM NEW.price)
EXECUTE FUNCTION public.guard_gift_price_change();

COMMIT;
