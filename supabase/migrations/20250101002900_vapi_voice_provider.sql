-- Vapi as a third voice/conversation engine option, alongside OpenAI
-- Realtime and ElevenLabs. Unlike ElevenLabs (which stays routed through
-- this app's own Twilio webhook, returning bridging TwiML), Vapi's
-- documented, supported integration imports the workspace's Twilio number
-- directly into Vapi - Twilio then calls Vapi's own infrastructure for
-- that number, bypassing this app's webhook entirely for inbound. See
-- src/lib/vapi.ts.
alter table public.integration_credentials drop constraint integration_credentials_provider_check;
alter table public.integration_credentials add constraint integration_credentials_provider_check
  check (provider in ('openai', 'twilio', 'google', 'smtp', 'webhook', 'anthropic', 'google_places', 'hunter_io', 'job_postings', 'news_funding', 'elevenlabs', 'shopify', 'vapi'));

alter table public.agents drop constraint agents_voice_provider_check;
alter table public.agents add constraint agents_voice_provider_check
  check (voice_provider in ('openai', 'elevenlabs', 'vapi'));

-- The synced assistant on Vapi's side (created/updated whenever an agent
-- with provider='vapi' is saved).
alter table public.agents add column vapi_assistant_id text;

-- Set once this number is imported into Vapi (POST /phone-number with the
-- workspace's own Twilio credentials) - Vapi then owns that number's
-- inbound call handling directly.
alter table public.phone_numbers add column vapi_phone_number_id text;

-- Vapi's own call id, for reconciling its webhook events back to this row
-- (set on create for outbound, or on first webhook event for inbound).
alter table public.calls add column vapi_call_id text;
