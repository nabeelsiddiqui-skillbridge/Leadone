import "server-only";
import { randomBytes } from "node:crypto";

import { resolveCredential, resolveTwilioCredentials } from "@/lib/credentials";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { encryptSecret } from "@/lib/crypto";
import { VAPI_TOOL_DEFINITIONS } from "@/lib/vapi-tools";
import type { Database } from "@/lib/supabase/database.types";

type AgentRow = Database["public"]["Tables"]["agents"]["Row"];

const VAPI_API_BASE = "https://api.vapi.ai";

/**
 * Model/voice defaults for every Vapi-powered agent. Vapi bills whichever
 * provider is picked here at cost, through the one connected Vapi account -
 * there's no separate OpenAI/Google subscription to set up. gpt-4o-mini is
 * the pick: it's Vapi's most tested path (used throughout their own
 * quickstart docs), fast enough for real-time conversation, and
 * meaningfully cheaper than full gpt-4o - worth it given most of these
 * calls are short, scripted qualification/support conversations rather than
 * open-ended reasoning. Swapping to Gemini/Anthropic later is a one-line
 * change here, not a new integration.
 */
const DEFAULT_MODEL = { provider: "openai" as const, model: "gpt-4o-mini" };
const DEFAULT_VOICE = { provider: "openai" as const, voiceId: "alloy" };

async function getVapiApiKey(): Promise<string | null> {
  return resolveCredential(null, "vapi", "api_key");
}

/**
 * The secret Vapi sends back as the `x-vapi-secret` header on every webhook
 * event, so src/app/api/webhooks/vapi/events/route.ts can verify a request
 * actually came from Vapi. Generated once, stored as a platform credential
 * (same table/encryption every other credential uses) - there's no admin
 * UI step for this one since it's not something anyone needs to type in,
 * just something that needs to exist and match on both sides.
 */
async function ensureVapiWebhookSecret(): Promise<string> {
  const existing = await resolveCredential(null, "vapi", "webhook_secret");
  if (existing) return existing;

  const secret = randomBytes(24).toString("hex");
  const db = createServiceRoleClient();
  const { ciphertext, iv } = encryptSecret(secret);
  await db.from("integration_credentials").insert({
    scope: "platform",
    workspace_id: null,
    provider: "vapi",
    key_name: "webhook_secret",
    ciphertext,
    iv,
    last4: secret.slice(-4),
  });
  return secret;
}

function vapiWebhookUrl(): string {
  const baseUrl = process.env.TWILIO_WEBHOOK_BASE_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "";
  return `${baseUrl}/api/webhooks/vapi/events`;
}

async function vapiFetch(path: string, init: RequestInit & { apiKey: string }): Promise<Response> {
  const { apiKey, ...rest } = init;
  return fetch(`${VAPI_API_BASE}${path}`, {
    ...rest,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      ...rest.headers,
    },
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readVapiError(res: Response): Promise<string> {
  const body = await res.text();
  return `Vapi returned ${res.status}: ${body.slice(0, 300)}`;
}

/** Same combination of agent fields the realtime-voice service's own prompt builder uses, condensed into one system prompt for Vapi's model. */
function buildSystemPrompt(agent: AgentRow): string {
  const qualificationQuestions = Array.isArray(agent.qualification_questions)
    ? (agent.qualification_questions as unknown[]).filter((q): q is string => typeof q === "string")
    : [];

  const sections = [
    `You are ${agent.name}${agent.agent_role ? `, ${agent.agent_role}` : ""}${agent.company_name ? ` at ${agent.company_name}` : ""}.`,
    agent.persona ? `Persona: ${agent.persona}` : null,
    agent.primary_objective ? `Your objective on this call: ${agent.primary_objective}` : null,
    agent.system_prompt ? `Instructions from the business:\n${agent.system_prompt}` : null,
    agent.conversation_instructions ? `Conversation style notes:\n${agent.conversation_instructions}` : null,
    qualificationQuestions.length > 0
      ? `Work these questions naturally into the conversation, one at a time:\n- ${qualificationQuestions.join("\n- ")}`
      : null,
    agent.objection_handling ? `If the caller objects or pushes back:\n${agent.objection_handling}` : null,
    agent.closing_instructions ? `How to close the call:\n${agent.closing_instructions}` : null,
    agent.appointment_booking_enabled
      ? "You can book appointments. Call check_availability first - its result will tell you whether there's a real calendar to check or whether you should just offer a time the caller wants. Only confirm a booking after book_appointment succeeds."
      : "You cannot book appointments on this call. If the caller wants to schedule something, offer to have someone follow up and use schedule_callback or save_note.",
    agent.call_transfer_enabled
      ? "If the caller asks for a human, or the conversation needs one, use the transferCall tool."
      : null,
    agent.end_call_rules ? `When to end the call:\n${agent.end_call_rules}` : null,
    "Use the search_knowledge_base tool when the caller asks something factual about the business (pricing, services, policies) that you're not certain about from these instructions alone.",
    "Use the check_order_status tool whenever the caller asks about an order, a shipment, or a delivery - its result will tell you if no store is connected, in which case offer to have someone follow up instead of guessing.",
    "If the caller asks to not be called again, stop calling, or says they're not interested in ever being contacted, acknowledge them politely and call the mark_do_not_call tool - do not argue or keep pitching.",
    "Speak naturally and keep replies short - one or two sentences at a time. Never invent facts, prices, or policies you weren't given.",
  ];

  return sections.filter(Boolean).join("\n\n");
}

/**
 * Creates or updates the Vapi-side assistant backing a LeadOne agent whose
 * voice_provider is 'vapi' - mirrors src/lib/elevenlabs.ts's
 * syncElevenLabsAgent. Points the assistant's server config at this app's
 * webhook (src/app/api/webhooks/vapi/events) so call status and the
 * end-of-call report land back on the right `calls` row.
 */
export async function syncVapiAssistant(agent: AgentRow): Promise<{ assistantId: string } | { error: string }> {
  const apiKey = await getVapiApiKey();
  if (!apiKey) return { error: "No Vapi API key configured. Add one in Super Admin → Settings → APIs first." };

  const secret = await ensureVapiWebhookSecret();

  // Custom function tools (resolved back through this app's webhook - see
  // src/lib/vapi-tools.ts) plus, when enabled, Vapi's own native
  // transferCall tool - used instead of a custom function because Vapi (not
  // this app's Twilio account) owns the live call once a number is
  // imported, so only Vapi itself can actually transfer it.
  const tools: unknown[] = [...VAPI_TOOL_DEFINITIONS];
  if (agent.call_transfer_enabled && agent.transfer_phone_number) {
    tools.push({
      type: "transferCall",
      destinations: [{ type: "number", number: agent.transfer_phone_number, message: "Transferring you now." }],
    });
  }

  const body = {
    name: agent.name,
    firstMessage: agent.opening_greeting || undefined,
    model: {
      ...DEFAULT_MODEL,
      messages: [{ role: "system", content: buildSystemPrompt(agent) }],
      tools,
    },
    voice: DEFAULT_VOICE,
    server: { url: vapiWebhookUrl(), secret },
    metadata: { leadone_agent_id: agent.id },
  };

  try {
    const res = agent.vapi_assistant_id
      ? await vapiFetch(`/assistant/${agent.vapi_assistant_id}`, { method: "PATCH", apiKey, body: JSON.stringify(body) })
      : await vapiFetch(`/assistant`, { method: "POST", apiKey, body: JSON.stringify(body) });

    if (!res.ok) return { error: await readVapiError(res) };
    const data = (await res.json()) as { id: string };
    return { assistantId: data.id };
  } catch (err) {
    return { error: `Failed to sync Vapi assistant: ${errorMessage(err)}` };
  }
}

/**
 * Imports a workspace's existing Twilio number into Vapi using that
 * workspace's own Twilio credentials (already stored for calling/SMS) -
 * Vapi's documented way to take over a number's inbound handling, rather
 * than an unofficial TwiML-forwarding trick. Once imported, that number's
 * Twilio "A call comes in" webhook is owned by Vapi directly.
 */
export async function importTwilioNumberToVapi(
  workspaceId: string,
  phoneNumber: string,
  assistantId: string
): Promise<{ vapiPhoneNumberId: string } | { error: string }> {
  const apiKey = await getVapiApiKey();
  if (!apiKey) return { error: "No Vapi API key configured." };

  const twilioCreds = await resolveTwilioCredentials(workspaceId);
  if (!twilioCreds) return { error: "This workspace has no Twilio credentials configured yet." };

  try {
    const res = await vapiFetch(`/phone-number`, {
      method: "POST",
      apiKey,
      body: JSON.stringify({
        provider: "twilio",
        number: phoneNumber,
        twilioAccountSid: twilioCreds.accountSid,
        twilioAuthToken: twilioCreds.authToken,
        assistantId,
      }),
    });
    if (!res.ok) return { error: await readVapiError(res) };
    const data = (await res.json()) as { id: string };
    return { vapiPhoneNumberId: data.id };
  } catch (err) {
    return { error: `Failed to import number into Vapi: ${errorMessage(err)}` };
  }
}

export async function updateVapiPhoneNumberAssistant(
  vapiPhoneNumberId: string,
  assistantId: string
): Promise<{ error?: string }> {
  const apiKey = await getVapiApiKey();
  if (!apiKey) return { error: "No Vapi API key configured." };

  try {
    const res = await vapiFetch(`/phone-number/${vapiPhoneNumberId}`, {
      method: "PATCH",
      apiKey,
      body: JSON.stringify({ assistantId }),
    });
    if (!res.ok) return { error: await readVapiError(res) };
    return {};
  } catch (err) {
    return { error: `Failed to update Vapi phone number: ${errorMessage(err)}` };
  }
}

/** Releases a number back from Vapi - used when it's unassigned from a Vapi-powered agent, or reassigned to a non-Vapi one. */
export async function deleteVapiPhoneNumber(vapiPhoneNumberId: string): Promise<{ error?: string }> {
  const apiKey = await getVapiApiKey();
  if (!apiKey) return { error: "No Vapi API key configured." };

  try {
    const res = await vapiFetch(`/phone-number/${vapiPhoneNumberId}`, { method: "DELETE", apiKey });
    if (!res.ok && res.status !== 404) return { error: await readVapiError(res) };
    return {};
  } catch (err) {
    return { error: `Failed to release Vapi phone number: ${errorMessage(err)}` };
  }
}

export async function createVapiOutboundCall(options: {
  assistantId: string;
  vapiPhoneNumberId: string;
  toNumber: string;
  callId: string;
}): Promise<{ vapiCallId: string } | { error: string }> {
  const apiKey = await getVapiApiKey();
  if (!apiKey) return { error: "No Vapi API key configured." };

  try {
    const res = await vapiFetch(`/call`, {
      method: "POST",
      apiKey,
      body: JSON.stringify({
        assistantId: options.assistantId,
        phoneNumberId: options.vapiPhoneNumberId,
        customer: { number: options.toNumber },
        metadata: { call_id: options.callId },
      }),
    });
    if (!res.ok) return { error: await readVapiError(res) };
    const data = (await res.json()) as { id: string };
    return { vapiCallId: data.id };
  } catch (err) {
    return { error: `Failed to place Vapi call: ${errorMessage(err)}` };
  }
}

export async function testVapiConnection(): Promise<{ error?: string; message?: string }> {
  const apiKey = await getVapiApiKey();
  if (!apiKey) return { error: "No Vapi key configured (platform credential or VAPI_API_KEY env var)." };

  try {
    const res = await vapiFetch(`/assistant?limit=1`, { method: "GET", apiKey });
    if (!res.ok) return { error: await readVapiError(res) };
    return { message: "Vapi connection verified." };
  } catch (err) {
    return { error: `Could not reach Vapi: ${errorMessage(err)}` };
  }
}
