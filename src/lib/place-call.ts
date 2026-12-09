import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/lib/supabase/database.types";
import { getTwilioClientForWorkspace } from "@/lib/twilio";
import { createVapiOutboundCall } from "@/lib/vapi";

export interface PlaceCallInput {
  workspaceId: string;
  agentId: string;
  contactId: string;
  phoneNumberId?: string;
  campaignId?: string;
}

export type PlaceCallResult =
  | { ok: true; callId: string; twilioCallSid?: string; vapiCallId?: string }
  | {
      ok: false;
      status: number;
      error: string;
      /**
       * Set when retrying later can never succeed (the contact is on the
       * DNC list, or the agent/contact was deleted) - the campaign worker
       * uses this to resolve the campaign_contacts row immediately instead
       * of leaving it "queued" for a same-error retry loop that only ever
       * exhausts after max_attempts x retry_failed_minutes of silent churn.
       * Left unset for transient failures (Twilio down, no active number,
       * missing credentials) that a retry - or an admin fixing config in
       * the meantime - can still resolve.
       */
      permanentReason?: "do_not_call" | "not_found";
    };

/**
 * Shared call-placement logic used by both the authenticated-user path
 * (POST /api/calls with a session — manual/test calls) and the campaign
 * worker path (same route, service-role client + a shared-secret header —
 * see the worker-auth branch in route.ts). Enforces Do Not Call, an active
 * phone number, and Twilio configuration before ever dialing.
 */
export async function placeCall(
  supabase: SupabaseClient<Database>,
  input: PlaceCallInput
): Promise<PlaceCallResult> {
  const { workspaceId, agentId, contactId, phoneNumberId, campaignId } = input;

  const { data: agent } = await supabase
    .from("agents")
    .select("id, status, voice_provider, vapi_assistant_id")
    .eq("id", agentId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (!agent) return { ok: false, status: 404, error: "Agent not found.", permanentReason: "not_found" };

  const { data: contact } = await supabase
    .from("contacts")
    .select("id, phone, status")
    .eq("id", contactId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (!contact) return { ok: false, status: 404, error: "Contact not found.", permanentReason: "not_found" };
  if (contact.status === "do_not_call") {
    return {
      ok: false,
      status: 409,
      error: "This contact is on the Do Not Call list.",
      permanentReason: "do_not_call",
    };
  }

  const { data: dncEntry } = await supabase
    .from("do_not_call")
    .select("id")
    .eq("workspace_id", workspaceId)
    .eq("phone", contact.phone)
    .maybeSingle();
  if (dncEntry) {
    return {
      ok: false,
      status: 409,
      error: "This phone number is on the Do Not Call list.",
      permanentReason: "do_not_call",
    };
  }

  let phoneNumberQuery = supabase
    .from("phone_numbers")
    .select("id, phone_number, status, vapi_phone_number_id")
    .eq("workspace_id", workspaceId);
  phoneNumberQuery = phoneNumberId
    ? phoneNumberQuery.eq("id", phoneNumberId)
    : phoneNumberQuery.eq("is_default", true);
  const { data: phoneNumber } = await phoneNumberQuery.maybeSingle();

  if (!phoneNumber || phoneNumber.status !== "active") {
    return { ok: false, status: 422, error: "No active phone number available to call from." };
  }

  if (agent.voice_provider === "vapi") {
    if (!agent.vapi_assistant_id) {
      return { ok: false, status: 422, error: "This agent's Vapi assistant hasn't been set up yet." };
    }
    if (!phoneNumber.vapi_phone_number_id) {
      return { ok: false, status: 422, error: "This phone number isn't connected to Vapi. Assign it to a Vapi agent first." };
    }
  }

  const { data: call, error: insertError } = await supabase
    .from("calls")
    .insert({
      workspace_id: workspaceId,
      campaign_id: campaignId ?? null,
      agent_id: agentId,
      contact_id: contactId,
      phone_number_id: phoneNumber.id,
      direction: "outbound",
      status: "queued",
    })
    .select("id")
    .single();

  if (insertError || !call) {
    return { ok: false, status: 500, error: insertError?.message ?? "Failed to create call record." };
  }

  if (agent.voice_provider === "vapi") {
    const result = await createVapiOutboundCall({
      assistantId: agent.vapi_assistant_id!,
      vapiPhoneNumberId: phoneNumber.vapi_phone_number_id!,
      toNumber: contact.phone,
      callId: call.id,
    });

    if ("error" in result) {
      await supabase.from("calls").update({ status: "failed", error_message: result.error }).eq("id", call.id);
      return { ok: false, status: 502, error: `Vapi call failed: ${result.error}` };
    }

    await supabase.from("calls").update({ vapi_call_id: result.vapiCallId, status: "initiated" }).eq("id", call.id);
    return { ok: true, callId: call.id, vapiCallId: result.vapiCallId };
  }

  const twilio = await getTwilioClientForWorkspace(workspaceId);
  if (!twilio) {
    await supabase.from("calls").update({ status: "failed", error_message: "Twilio isn't configured." }).eq("id", call.id);
    return { ok: false, status: 422, error: "Twilio isn't configured for this workspace yet." };
  }

  const baseUrl = process.env.TWILIO_WEBHOOK_BASE_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "";

  try {
    // Recording is started explicitly via the REST API from the voice
    // webhook instead (see startCallRecording in lib/twilio.ts) - not with
    // `record: true` here. That flag only applies to calls originated via
    // this same calls.create() call, so inbound calls (which never go
    // through here) got no recording at all; REST-starting it uniformly
    // from both voice webhooks, once the call is confirmed in-progress and
    // <Connect><Stream> is about to take over its media, covers both
    // directions and matches Twilio's own documented pattern for recording
    // calls that hand off to Media Streams.
    const twilioCall = await twilio.client.calls.create({
      to: contact.phone,
      from: phoneNumber.phone_number,
      url: `${baseUrl}/api/webhooks/twilio/voice?callId=${call.id}`,
      statusCallback: `${baseUrl}/api/webhooks/twilio/status?callId=${call.id}`,
      statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
      machineDetection: "DetectMessageEnd",
    });

    await supabase.from("calls").update({ twilio_call_sid: twilioCall.sid, status: "initiated" }).eq("id", call.id);

    return { ok: true, callId: call.id, twilioCallSid: twilioCall.sid };
  } catch (err) {
    await supabase
      .from("calls")
      .update({ status: "failed", error_message: (err as Error).message })
      .eq("id", call.id);
    return { ok: false, status: 502, error: `Twilio call failed: ${(err as Error).message}` };
  }
}
