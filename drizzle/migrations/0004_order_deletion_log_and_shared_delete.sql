-- Keep deletion log rows after the order is gone: replace the cascading FK with triggers.
ALTER TABLE public.order_events DROP CONSTRAINT IF EXISTS order_events_order_id_fkey;

CREATE OR REPLACE FUNCTION public.order_events_require_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.orders WHERE id = NEW.order_id) THEN
    RAISE EXCEPTION 'Рейс % не існує', NEW.order_id USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER order_events_require_order_trg
BEFORE INSERT OR UPDATE OF order_id ON public.order_events
FOR EACH ROW EXECUTE FUNCTION public.order_events_require_order();

CREATE OR REPLACE FUNCTION public.log_order_deletion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_source text := COALESCE(NULLIF(current_setting('app.order_delete_source', true), ''), 'crm');
  v_actor text := NULLIF(current_setting('app.order_delete_actor', true), '');
  v_sync text := NULLIF(current_setting('app.order_delete_sheet_sync', true), '');
  v_sync_json jsonb := CASE WHEN v_sync IS NULL THEN NULL ELSE v_sync::jsonb END;
BEGIN
  IF v_actor IS NULL AND auth.uid() IS NOT NULL THEN
    SELECT COALESCE(NULLIF(p.full_name, ''), u.email) INTO v_actor
    FROM auth.users u
    LEFT JOIN public.profiles p ON p.user_id = u.id
    WHERE u.id = auth.uid();
  END IF;

  IF v_sync_json IS NOT NULL AND COALESCE((v_sync_json ->> 'ok')::boolean, false) = false THEN
    INSERT INTO public.order_events (order_id, user_id, event_type, description, metadata)
    VALUES (
      OLD.id, auth.uid(), 'sheet_sync_failed',
      'Не вдалося видалити рядок у Google-таблиці для рейсу ' || OLD.order_number,
      jsonb_build_object('order_number', OLD.order_number, 'source', v_source, 'actor_name', v_actor, 'sheet_sync', v_sync_json)
    );
  END IF;

  INSERT INTO public.order_events (order_id, user_id, event_type, description, metadata)
  VALUES (
    OLD.id, auth.uid(), 'order_deleted',
    CASE WHEN v_source = 'sheet'
      THEN 'Рейс ' || OLD.order_number || ' видалено з Google-таблиці'
      ELSE 'Рейс ' || OLD.order_number || ' видалено в CRM'
    END,
    jsonb_build_object(
      'order_number', OLD.order_number,
      'source', v_source,
      'actor_name', v_actor,
      'deleted_at', now(),
      'client_name', OLD.client_name,
      'route', OLD.route,
      'sheet_sync', v_sync_json
    )
  );
  RETURN OLD;
END;
$$;

CREATE TRIGGER orders_log_deletion_trg
BEFORE DELETE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.log_order_deletion();

CREATE OR REPLACE FUNCTION public.cleanup_deleted_order_events()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
BEGIN
  DELETE FROM public.order_events
  WHERE order_id = OLD.id
    AND event_type NOT IN ('order_deleted', 'sheet_sync_failed');
  RETURN OLD;
END;
$$;

CREATE TRIGGER orders_cleanup_events_trg
AFTER DELETE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.cleanup_deleted_order_events();

-- Shared deletion used by the CRM (admin) and the Sheet bot (service role).
CREATE OR REPLACE FUNCTION public.delete_order(
  p_order_id uuid,
  p_source text,
  p_actor_name text DEFAULT NULL,
  p_sheet_sync jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_user_id uuid := auth.uid();
  v_jwt_role text := COALESCE(auth.jwt() ->> 'role', '');
BEGIN
  IF p_source NOT IN ('crm', 'sheet') THEN
    RAISE EXCEPTION 'Недопустиме джерело видалення';
  END IF;

  IF v_user_id IS NOT NULL THEN
    IF NOT public.has_role(v_user_id, 'admin') THEN
      RAISE EXCEPTION 'Видаляти рейси може лише адміністратор';
    END IF;
    IF p_source <> 'crm' THEN
      RAISE EXCEPTION 'Адміністратор видаляє рейси лише з CRM';
    END IF;
  ELSIF v_jwt_role = 'service_role' THEN
    IF p_source <> 'sheet' THEN
      RAISE EXCEPTION 'Сервісне видалення дозволене лише з Google-таблиці';
    END IF;
  ELSE
    RAISE EXCEPTION 'Потрібна авторизація для видалення рейсу';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('already_deleted', true);
  END IF;

  IF p_source = 'sheet' AND (COALESCE(v_order.paid_amount, 0) > 0 OR v_order.payment_status <> 'unpaid') THEN
    RETURN jsonb_build_object('blocked', true, 'order_number', v_order.order_number);
  END IF;

  PERFORM set_config('app.order_delete_source', p_source, true);
  PERFORM set_config('app.order_delete_actor', COALESCE(p_actor_name, ''), true);
  PERFORM set_config('app.order_delete_sheet_sync', COALESCE(p_sheet_sync::text, ''), true);

  DELETE FROM public.orders WHERE id = p_order_id;

  PERFORM set_config('app.order_delete_source', '', true);
  PERFORM set_config('app.order_delete_actor', '', true);
  PERFORM set_config('app.order_delete_sheet_sync', '', true);

  RETURN jsonb_build_object('deleted', true, 'order_number', v_order.order_number);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_order(uuid, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_order(uuid, text, text, jsonb) TO authenticated, service_role;