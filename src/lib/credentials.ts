import "server-only";

import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { decryptSecret } from "@/lib/crypto";

export type CredentialProvider =
  | "openai" | "twilio" | "google" | "smtp" | "webhook"
  // Lead Discovery: Claude qualification, plus one provider per API-backed
  // source connector (see src/lib/discovery/sources) so each shows up in
  // the admin credentials UI the same way every other integration does.
  | "anthropic" | "google_places" | "hunter_io" | "job_postings" | "news_funding"
  // Alternate voice/conversation engine for agents - see
  // services/realtime-voice/src/elevenLabsConversation.ts.
  | "elevenlabs"
  // Workspace e-commerce connector: order lookups during live calls (see
  // services/realtime-voice/src/tools/orders.ts) and the quick-setup flow's
  // "connect your store" step.
  | "shopify"
  // Third voice/conversation engine option, platform-scoped like OpenAI and
  // ElevenLabs - one platform-level account the whole app dials through,
  // not a per-workspace bring-your-own key. See src/lib/vapi.ts.
  | "vapi";

/** process.env fallback used to bootstrap the platform before an admin sets a DB-stored key. */
const ENV_FALLBACKS: Partial<Record<`${CredentialProvider}:${string}`, string>> = {
  "openai:api_key": process.env.OPENAI_API_KEY,
  "twilio:account_sid": process.env.TWILIO_ACCOUNT_SID,
  "twilio:auth_token": process.env.TWILIO_AUTH_TOKEN,
  "google:client_id": process.env.GOOGLE_CLIENT_ID,
  "google:client_secret": process.env.GOOGLE_CLIENT_SECRET,
  "anthropic:api_key": process.env.ANTHROPIC_API_KEY,
  "elevenlabs:api_key": process.env.ELEVENLABS_API_KEY,
  "elevenlabs:webhook_secret": process.env.ELEVENLABS_WEBHOOK_SECRET,
  "vapi:api_key": process.env.VAPI_API_KEY,
  "vapi:webhook_secret": process.env.VAPI_WEBHOOK_SECRET,
};

/**
 * Resolves a provider credential with workspace override > platform default
 * > env var bootstrap, per the platform/workspace credential architecture.
 * Never returns the raw DB row — only the decrypted secret string (or the
 * env fallback), and only to server-only callers.
 */
export async function resolveCredential(
  workspaceId: string | null,
  provider: CredentialProvider,
  keyName: string
): Promise<string | null> {
  const db = createServiceRoleClient();

  if (workspaceId) {
    const { data: workspaceCred } = await db
      .from("integration_credentials")
      .select("ciphertext, iv")
      .eq("scope", "workspace")
      .eq("workspace_id", workspaceId)
      .eq("provider", provider)
      .eq("key_name", keyName)
      .maybeSingle();

    if (workspaceCred) {
      return decryptSecret({ ciphertext: workspaceCred.ciphertext, iv: workspaceCred.iv });
    }
  }

  const { data: platformCred } = await db
    .from("integration_credentials")
    .select("ciphertext, iv")
    .eq("scope", "platform")
    .is("workspace_id", null)
    .eq("provider", provider)
    .eq("key_name", keyName)
    .maybeSingle();

  if (platformCred) {
    return decryptSecret({ ciphertext: platformCred.ciphertext, iv: platformCred.iv });
  }

  return ENV_FALLBACKS[`${provider}:${keyName}`] ?? null;
}

export async function resolveTwilioCredentials(workspaceId: string) {
  const [accountSid, authToken] = await Promise.all([
    resolveCredential(workspaceId, "twilio", "account_sid"),
    resolveCredential(workspaceId, "twilio", "auth_token"),
  ]);
  if (!accountSid || !authToken) return null;
  return { accountSid, authToken };
}
