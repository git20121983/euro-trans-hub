ALTER TABLE public.drivers
  ADD COLUMN IF NOT EXISTS telegram_chat_id text;

COMMENT ON COLUMN public.drivers.telegram_chat_id IS 'Telegram chat ID used by bot-update-status to identify the driver.';