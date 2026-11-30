CREATE UNIQUE INDEX IF NOT EXISTS drivers_telegram_chat_id_unique
  ON public.drivers (telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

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
      IF p_new_status IN ('new', 'cancelled') OR p_action = 'delivered' THEN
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

CREATE OR REPLACE FUNCTION public.log_order_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_name text;
  v_source text := NULLIF(current_setting('app.order_status_source', true), '');
  v_action text := NULLIF(current_setting('app.order_status_action', true), '');
  v_telegram_chat_id text := NULLIF(current_setting('app.order_status_telegram_chat_id', true), '');
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    v_actor_name := NULLIF(current_setting('app.order_status_actor', true), '');
    IF v_actor_name IS NULL THEN
      SELECT full_name INTO v_actor_name
      FROM public.profiles
      WHERE user_id = auth.uid();
    END IF;

    INSERT INTO public.order_events (order_id, user_id, event_type, description, metadata)
    VALUES (
      NEW.id,
      auth.uid(),
      'status_change',
      CASE
        WHEN NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed'
          THEN 'Рейс закрито'
        WHEN OLD.status = 'completed' AND NEW.status IS DISTINCT FROM 'completed'
          THEN 'Рейс відкрито знову'
        WHEN v_source = 'telegram'
          THEN 'Статус змінено через Telegram: ' || COALESCE(OLD.status, 'none') || ' → ' || NEW.status
        ELSE 'Статус змінено: ' || COALESCE(OLD.status, 'none') || ' → ' || NEW.status
      END,
      jsonb_build_object(
        'old_status', OLD.status,
        'new_status', NEW.status,
        'actor_name', v_actor_name,
        'source', v_source,
        'action', v_action,
        'telegram_chat_id', v_telegram_chat_id
      )
    );
  END IF;
  RETURN NEW;
END;
$$;