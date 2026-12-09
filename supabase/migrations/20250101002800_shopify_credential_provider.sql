-- Shopify as a workspace-level e-commerce connector, used by the quick-setup
-- flow's "connect your store" step and the check_order_status call tool.
-- Same pattern as the earlier provider-widening migrations:
-- integration_credentials.provider has a check constraint that needs the
-- new value added.
alter table public.integration_credentials drop constraint integration_credentials_provider_check;
alter table public.integration_credentials add constraint integration_credentials_provider_check
  check (provider in ('openai', 'twilio', 'google', 'smtp', 'webhook', 'anthropic', 'google_places', 'hunter_io', 'job_postings', 'news_funding', 'elevenlabs', 'shopify'));
