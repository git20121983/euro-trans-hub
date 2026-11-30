ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS demurrage_started_at timestamptz;

COMMENT ON COLUMN public.orders.demurrage_started_at IS 'NULL = demurrage disabled; timestamp = explicit demurrage start from Telegram bot.';

CREATE OR REPLACE FUNCTION public.change_order_status(
  p_order_id uuid,
  p_new_status text,
  p_source text,
  p_action text DEFAULT NULL,
  p_actor_name text DEFAULT NULL,
  p_telegram_chat_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_user_id uuid := auth.uid();
  v_jwt_role text := COALESCE(auth.jwt() ->> 'role', '');
  v_is_admin boolean := false;
  v_is_manager boolean := false;
  v_is_driver boolean := false;
  v_driver_id uuid;
  v_driver_name text;
  v_driver_status text;
BEGIN
  IF p_new_status NOT IN ('new', 'planning', 'customs', 'in_transit', 'unloading', 'awaiting_payment', 'cancelled') THEN
    RAISE EXCEPTION 'Недопустимий або закритий статус рейсу: %', p_new_status;
  END IF;

  IF p_source NOT IN ('admin_panel', 'driver_app', 'telegram') THEN
    RAISE EXCEPTION 'Недопустиме джерело зміни статусу';
  END IF;

  IF p_action IS NOT NULL AND p_action NOT IN ('loading', 'delivered') THEN
    RAISE EXCEPTION 'Недопустима дія зміни статусу';
  END IF;

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Рейс не знайдено';
  END IF;

  IF v_user_id IS NOT NULL THEN
    v_is_admin := public.has_role(v_user_id, 'admin');
    v_is_manager := public.has_role(v_user_id, 'manager')
      AND v_order.manager_id = v_user_id;

    SELECT d.id, d.full_name INTO v_driver_id, v_driver_name
    FROM public.drivers d
    WHERE d.user_id = v_user_id
      AND d.id = v_order.driver_id
    LIMIT 1;
    v_is_driver := v_driver_id IS NOT NULL;

    IF NOT (v_is_admin OR v_is_manager OR v_is_driver) THEN
      RAISE EXCEPTION 'Недостатньо прав для зміни статусу цього рейсу';
    END IF;

    IF v_is_driver AND NOT (v_is_admin OR v_is_manager) THEN
      IF p_source <> 'driver_app' THEN
        RAISE EXCEPTION 'Водій може змінювати статус лише зі свого застосунку';
      END IF;
      IF v_order.status IN ('completed', 'cancelled') THEN
        RAISE EXCEPTION 'Водій не може змінювати завершений або скасований рейс';
      END IF;
      IF p_new_status IN ('new', 'cancelled') THEN
        RAISE EXCEPTION 'Ця зміна статусу недоступна водієві';
      END IF;
    ELSE
      IF p_source <> 'admin_panel' THEN
        RAISE EXCEPTION 'Невірне джерело зміни статусу для працівника';
      END IF;
    END IF;
  ELSIF v_jwt_role = 'service_role' THEN
    IF p_source <> 'telegram' THEN
      RAISE EXCEPTION 'Сервісний виклик дозволений лише для Telegram-бота';
    END IF;
  ELSE
    RAISE EXCEPTION 'Потрібна авторизація для зміни статусу';
  END IF;

  IF v_order.status = p_new_status THEN
    RETURN jsonb_build_object('already', true, 'order', to_jsonb(v_order));
  END IF;

  PERFORM set_config('app.order_status_source', p_source, true);
  PERFORM set_config('app.order_status_action', COALESCE(p_action, ''), true);
  PERFORM set_config('app.order_status_actor', COALESCE(p_actor_name, v_driver_name, ''), true);
  PERFORM set_config('app.order_status_telegram_chat_id', COALESCE(p_telegram_chat_id, ''), true);

  UPDATE public.orders
  SET
    status = p_new_status,
    loading_arrived_at = CASE
      WHEN p_action = 'loading' AND loading_arrived_at IS NULL THEN now()
      ELSE loading_arrived_at
    END,
    loading_finished_at = CASE
      WHEN p_new_status = 'in_transit'
        AND v_order.status = 'planning'
        AND loading_arrived_at IS NOT NULL
        AND loading_finished_at IS NULL THEN now()
      ELSE loading_finished_at
    END,
    unloading_arrived_at = CASE
      WHEN p_new_status = 'unloading' AND unloading_arrived_at IS NULL THEN now()
      ELSE unloading_arrived_at
    END,
    unloading_finished_at = CASE
      WHEN p_action = 'delivered' AND unloading_finished_at IS NULL THEN now()
      ELSE unloading_finished_at
    END
  WHERE id = p_order_id
  RETURNING * INTO v_order;

  v_driver_status := CASE
    WHEN p_action = 'loading' THEN 'loading'
    WHEN p_new_status = 'in_transit' THEN 'in_transit'
    WHEN p_new_status = 'customs' THEN 'customs'
    WHEN p_new_status = 'unloading' THEN 'loading'
    WHEN p_new_status = 'cancelled' THEN 'available'
    ELSE NULL
  END;

  IF v_driver_status IS NOT NULL AND v_order.driver_id IS NOT NULL THEN
    UPDATE public.drivers
    SET status = v_driver_status
    WHERE id = v_order.driver_id;
  END IF;

  RETURN jsonb_build_object('already', false, 'order', to_jsonb(v_order));
END;
$$;

REVOKE ALL ON FUNCTION public.change_order_status(uuid, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.change_order_status(uuid, text, text, text, text, text) TO authenticated, service_role;