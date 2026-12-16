import { NextResponse } from "next/server";

import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { resolveCredential } from "@/lib/credentials";
import { executeVapiTool } from "@/lib/vapi-tools";
import type { CallStatus } from "@/lib/supabase/database.types";

export const runtime = "nodejs";

interface VapiCustomer {
  number?: string;
}

interface VapiCall {
  id: string;
  phoneNumberId?: string;
  customer?: VapiCustomer;
  metadata?: { call_id?: string };
}

interface VapiTranscriptMessage {
  role?: string;
  message?: string;
}

interface VapiFunctionCall {
  name: string;
  arguments?: unknown;
}

interface VapiToolCall {
  id: string;
  type?: string;
  function?: VapiFunctionCall;
}

interface VapiMessage {
  type: string;
  call?: VapiCall;
  status?: string;
  endedReason?: string;
  summary?: string;
  transcript?: string;
  messages?: VapiTranscriptMessage[];
  recordingUrl?: string;
  cost?: number;
  durationSeconds?: number;
  durationMs?: number;
  analysis?: { summary?: string };
  toolCallList?: VapiToolCall[];
}

interface VapiWebhookBody {
  message?: VapiMessage;
}

interface CallRowRef {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  contact_id: string | null;
  campaign_id: string | null;
}

function mapVapiStatus(status: string | undefined): CallStatus | null {
  switch (status) {
    case "queued":
      return "queued";
    case "ringing":
      return "ringing";
    case "in-progress":
    case "forwarding":
      return "in_progress";
    case "ended":
      return "completed";
    default:
      return null;
  }
}

/**
 * Finds the `calls` row a Vapi event belongs to, creating one for calls Vapi
 * itself received inbound - mirrors the contact-upsert + call-insert logic
 * in voice-inbound/route.ts, since an inbound call to a Vapi-imported number
 * never passes through that route (Vapi owns the number's Twilio webhook
 * directly once imported - see importTwilioNumberToVapi in lib/vapi.ts).
 * Outbound calls already have their `calls` row created synchronously in
 * place-call.ts, tagged via the `metadata.call_id` we send Vapi on /call.
 */
async function resolveCallRow(
  db: ReturnType<typeof createServiceRoleClient>,
  call: VapiCall
): Promise<CallRowRef | null> {
  const metaCallId = call.metadata?.call_id;
  if (typeof metaCallId === "string") {
    const { data } = await db
      .from("calls")
      .select("id, workspace_id, agent_id, contact_id, campaign_id")
      .eq("id", metaCallId)
      .maybeSingle();
    if (data) return data;
  }

  const { data: existing } = await db
    .from("calls")
    .select("id, workspace_id, agent_id, contact_id, campaign_id")
    .eq("vapi_call_id", call.id)
    .maybeSingle();
  if (existing) return existing;

  if (!call.phoneNumberId) return null;

  const { data: phoneNumber } = await db
    .from("phone_numbers")
    .select("id, workspace_id, agent_id")
    .eq("vapi_phone_number_id", call.phoneNumberId)
    .maybeSingle();
  if (!phoneNumber) return null;

  const fromNumber = call.customer?.number ?? "unknown";
  const { data: existingContact } = await db
    .from("contacts")
    .select("id")
    .eq("workspace_id", phoneNumber.workspace_id)
    .eq("phone", fromNumber)
    .maybeSingle();

  let contactId = existingContact?.id ?? null;
  if (!contactId) {
    const { data: newContact } = await db
      .from("contacts")
      .insert({ workspace_id: phoneNumber.workspace_id, phone: fromNumber, status: "new" })
      .select("id")
      .single();
    contactId = newContact?.id ?? null;
  }

  const { data: newCall } = await db
    .from("calls")
    .insert({
      workspace_id: phoneNumber.workspace_id,
      agent_id: phoneNumber.agent_id,
      contact_id: contactId,
      phone_number_id: phoneNumber.id,
      vapi_call_id: call.id,
      direction: "inbound",
      status: "ringing",
    })
    .select("id, workspace_id, agent_id, contact_id, campaign_id")
    .single();

  return newCall ?? null;
}

/**
 * Vapi's server webhook - configured per-assistant (see syncVapiAssistant in
 * lib/vapi.ts) rather than once platform-wide. Handles the two message
 * types that matter for call bookkeeping: "status-update" for live
 * status/the inbound-call row, and "end-of-call-report" for final
 * duration/cost/transcript/recording once the call is over (mirrors
 * elevenlabs/post-call/route.ts's pattern).
 */
export async function POST(request: Request) {
  const secretHeader = request.headers.get("x-vapi-secret");
  const expectedSecret = await resolveCredential(null, "vapi", "webhook_secret");
  if (!expectedSecret || secretHeader !== expectedSecret) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  let body: VapiWebhookBody;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400 });
  }

  const message = body.message;
  if (!message?.call) {
    return NextResponse.json({ ok: true, ignored: message?.type ?? "unknown" });
  }

  const db = createServiceRoleClient();
  const call = await resolveCallRow(db, message.call);
  if (!call) {
    console.error(`Vapi webhook: couldn't resolve a calls row for Vapi call ${message.call.id}`);
    return NextResponse.json({ ok: true, warning: "unknown call" });
  }

  if (message.type === "status-update") {
    const status = mapVapiStatus(message.status);
    if (status && status !== "completed") {
      await db.from("calls").update({ status, vapi_call_id: message.call.id }).eq("id", call.id);
    }
    return NextResponse.json({ ok: true });
  }

  if (message.type === "end-of-call-report") {
    const durationSeconds =
      message.durationSeconds ?? (typeof message.durationMs === "number" ? Math.round(message.durationMs / 1000) : null);
    const costCents = typeof message.cost === "number" ? Math.round(message.cost * 100) : null;

    await db
      .from("calls")
      .update({
        status: "completed",
        summary: message.summary ?? message.analysis?.summary ?? null,
        duration_seconds: durationSeconds,
        cost_cents: costCents,
        recording_url: message.recordingUrl ?? null,
        error_message: message.endedReason && message.endedReason !== "assistant-ended-call" ? message.endedReason : null,
        ended_at: new Date().toISOString(),
        vapi_call_id: message.call.id,
      })
      .eq("id", call.id);

    const turns = (message.messages ?? [])
      .filter((turn): turn is { role: string; message: string } => typeof turn.message === "string" && turn.message.length > 0)
      .filter((turn) => turn.role === "assistant" || turn.role === "bot" || turn.role === "user")
      .map((turn, index) => ({
        call_id: call.id,
        workspace_id: call.workspace_id,
        turn_number: index + 1,
        speaker: turn.role === "user" ? ("caller" as const) : ("agent" as const),
        message: turn.message,
      }));

    if (turns.length > 0) {
      await db.from("call_transcripts").insert(turns);
    }

    return NextResponse.json({ ok: true });
  }

  if (message.type === "tool-calls") {
    const toolCallList = message.toolCallList ?? [];
    const results = await Promise.all(
      toolCallList.map(async (toolCall) => {
        const name = toolCall.function?.name ?? "";
        let args: unknown = toolCall.function?.arguments ?? {};
        if (typeof args === "string") {
          try {
            args = JSON.parse(args);
          } catch {
            args = {};
          }
        }

        const result = await executeVapiTool(
          {
            db,
            callId: call.id,
            workspaceId: call.workspace_id,
            agentId: call.agent_id,
            contactId: call.contact_id,
            campaignId: call.campaign_id,
          },
          name,
          args
        );

        return { toolCallId: toolCall.id, result: JSON.stringify(result) };
      })
    );

    return NextResponse.json({ results });
  }

  return NextResponse.json({ ok: true, ignored: message.type });
}
