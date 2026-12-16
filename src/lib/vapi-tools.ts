import "server-only";
import { z } from "zod";
import OpenAI from "openai";
import { google } from "googleapis";

import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { resolveCredential } from "@/lib/credentials";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { getTwilioClientForWorkspace } from "@/lib/twilio";
import type { Database, Json } from "@/lib/supabase/database.types";

type Db = ReturnType<typeof createServiceRoleClient>;
type ContactRow = Database["public"]["Tables"]["contacts"]["Row"];

export interface VapiToolContext {
  db: Db;
  callId: string;
  workspaceId: string;
  agentId: string | null;
  contactId: string | null;
  campaignId: string | null;
}

export interface VapiToolResult {
  status: "success" | "error" | "unavailable";
  message: string;
  data?: Record<string, unknown>;
}

async function getContact(ctx: VapiToolContext): Promise<ContactRow | null> {
  if (!ctx.contactId) return null;
  const { data } = await ctx.db.from("contacts").select("*").eq("id", ctx.contactId).maybeSingle();
  return data;
}

// ---- contact.ts equivalents (services/realtime-voice/src/tools/contact.ts) ----

const updateContactSchema = z.object({
  email: z.string().email().optional(),
  company: z.string().optional(),
  job_title: z.string().optional(),
  website: z.string().optional(),
});

async function updateContact(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  if (!ctx.contactId) return { status: "error", message: "No contact attached to this call." };
  const parsed = updateContactSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const fields = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) as Partial<ContactRow>;
  if (Object.keys(fields).length === 0) return { status: "success", message: "Nothing to update." };

  const { error } = await ctx.db.from("contacts").update(fields).eq("id", ctx.contactId);
  if (error) return { status: "error", message: error.message };
  return { status: "success", message: "Contact updated." };
}

const saveNoteSchema = z.object({ note: z.string().min(1).max(2000) });

async function saveNote(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  if (!ctx.contactId) return { status: "error", message: "No contact attached to this call." };
  const parsed = saveNoteSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const { error } = await ctx.db.from("contact_notes").insert({
    contact_id: ctx.contactId,
    workspace_id: ctx.workspaceId,
    note: `[Call ${ctx.callId}] ${parsed.data.note}`,
  });
  if (error) return { status: "error", message: error.message };
  return { status: "success", message: "Note saved." };
}

const LEAD_STATUSES = [
  "connected", "qualified", "appointment_booked", "follow_up",
  "not_interested", "wrong_number", "failed",
] as const;

const updateLeadStatusSchema = z.object({
  status: z.enum(LEAD_STATUSES),
  lead_score: z.number().min(0).max(100).optional(),
});

async function updateLeadStatus(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  if (!ctx.contactId) return { status: "error", message: "No contact attached to this call." };
  const parsed = updateLeadStatusSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const fields: Partial<ContactRow> = { status: parsed.data.status };
  if (typeof parsed.data.lead_score === "number") fields.lead_score = Math.round(parsed.data.lead_score);

  const { error } = await ctx.db.from("contacts").update(fields).eq("id", ctx.contactId);
  if (error) return { status: "error", message: error.message };
  return { status: "success", message: `Lead status set to ${parsed.data.status}.` };
}

const markDoNotCallSchema = z.object({ reason: z.string().max(500).optional() });

async function markDoNotCall(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const contact = await getContact(ctx);
  if (!contact) return { status: "error", message: "No contact attached to this call." };
  const parsed = markDoNotCallSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const { error } = await ctx.db.from("do_not_call").upsert(
    {
      workspace_id: ctx.workspaceId,
      phone: contact.phone,
      reason: parsed.data.reason ?? "Requested during call",
      source_call_id: ctx.callId,
    },
    { onConflict: "workspace_id,phone" }
  );
  if (error) return { status: "error", message: error.message };
  return { status: "success", message: "Added to the Do Not Call list. This number will not be called again by campaigns." };
}

async function getContactInformation(ctx: VapiToolContext): Promise<VapiToolResult> {
  const contact = await getContact(ctx);
  if (!contact) return { status: "error", message: "No contact attached to this call." };
  return {
    status: "success",
    message: "Contact information retrieved.",
    data: {
      first_name: contact.first_name,
      last_name: contact.last_name,
      company: contact.company,
      email: contact.email,
      job_title: contact.job_title,
      custom_fields: contact.custom_fields,
    },
  };
}

// ---- scheduling.ts equivalent ----

const scheduleCallbackSchema = z.object({
  requested_for: z.string().datetime({ offset: true }).or(z.string().min(1)),
  timezone: z.string().optional(),
});

async function scheduleCallback(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const contact = await getContact(ctx);
  if (!contact) return { status: "error", message: "No contact attached to this call." };
  const parsed = scheduleCallbackSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const requestedFor = new Date(parsed.data.requested_for);
  if (Number.isNaN(requestedFor.getTime())) {
    return { status: "error", message: "requested_for must be a valid datetime." };
  }

  const { error } = await ctx.db.from("callbacks").insert({
    workspace_id: ctx.workspaceId,
    contact_id: contact.id,
    campaign_id: ctx.campaignId,
    agent_id: ctx.agentId,
    requested_for: requestedFor.toISOString(),
    timezone: parsed.data.timezone ?? contact.timezone ?? "UTC",
    created_from_call_id: ctx.callId,
  });

  if (error) return { status: "error", message: error.message };
  return { status: "success", message: `Callback scheduled for ${requestedFor.toISOString()}.` };
}

// ---- knowledgeBase.ts equivalent ----

const searchKnowledgeBaseSchema = z.object({ query: z.string().min(1).max(500) });

async function searchKnowledgeBase(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const parsed = searchKnowledgeBaseSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };
  if (!ctx.agentId) return { status: "success", message: "No agent attached to this call.", data: { results: [] } };

  const { data: links } = await ctx.db.from("agent_knowledge_bases").select("knowledge_base_id").eq("agent_id", ctx.agentId);
  const knowledgeBaseIds = (links ?? []).map((l) => l.knowledge_base_id);
  if (knowledgeBaseIds.length === 0) {
    return { status: "success", message: "No knowledge base is attached to this agent.", data: { results: [] } };
  }

  const apiKey = await resolveCredential(ctx.workspaceId, "openai", "api_key");
  if (!apiKey) return { status: "unavailable", message: "No OpenAI key is configured to search the knowledge base." };
  const openai = new OpenAI({ apiKey });

  const embeddingResponse = await openai.embeddings.create({ model: "text-embedding-3-small", input: parsed.data.query });
  const embedding = embeddingResponse.data[0]?.embedding;
  if (!embedding) return { status: "error", message: "Failed to embed the query." };

  const { data: matches, error } = await ctx.db.rpc("match_knowledge_chunks", {
    p_knowledge_base_ids: knowledgeBaseIds,
    p_query_embedding: embedding as unknown as string,
    p_match_count: 5,
  });
  if (error) return { status: "error", message: error.message };

  const results = (matches ?? []) as Array<{ content: string; similarity: number }>;
  return {
    status: "success",
    message: results.length > 0 ? `Found ${results.length} relevant passage(s).` : "No relevant knowledge base content found.",
    data: { results: results.map((r) => ({ content: r.content, relevance: r.similarity })) },
  };
}

// ---- orders.ts equivalent (Shopify) ----

interface ShopifyFulfillment {
  tracking_company?: string | null;
  tracking_number?: string | null;
  tracking_url?: string | null;
  tracking_urls?: string[];
}

interface ShopifyOrder {
  name: string;
  financial_status: string | null;
  fulfillment_status: string | null;
  created_at: string;
  total_price: string;
  currency: string;
  line_items?: Array<{ title: string; quantity: number }>;
  fulfillments?: ShopifyFulfillment[];
}

async function fetchShopifyOrders(
  shopDomain: string,
  accessToken: string,
  params: Record<string, string>
): Promise<ShopifyOrder[]> {
  const query = new URLSearchParams({ status: "any", limit: "5", ...params });
  const res = await fetch(`https://${shopDomain}/admin/api/2024-10/orders.json?${query.toString()}`, {
    headers: { "X-Shopify-Access-Token": accessToken },
  });
  if (!res.ok) throw new Error(`Shopify returned ${res.status}`);
  const data = (await res.json()) as { orders?: ShopifyOrder[] };
  return data.orders ?? [];
}

function summarizeOrder(order: ShopifyOrder): Record<string, unknown> {
  const fulfillment = order.fulfillments?.[0];
  return {
    order_number: order.name,
    placed_at: order.created_at,
    total: `${order.total_price} ${order.currency}`,
    payment_status: order.financial_status,
    fulfillment_status: order.fulfillment_status ?? "unfulfilled",
    items: order.line_items?.map((i) => `${i.quantity}x ${i.title}`) ?? [],
    tracking_number: fulfillment?.tracking_number ?? null,
    tracking_company: fulfillment?.tracking_company ?? null,
    tracking_url: fulfillment?.tracking_url ?? fulfillment?.tracking_urls?.[0] ?? null,
  };
}

const checkOrderStatusSchema = z.object({
  order_number: z.string().optional(),
  email: z.string().email().optional(),
});

async function checkOrderStatus(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const parsed = checkOrderStatusSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const [shopDomain, accessToken] = await Promise.all([
    resolveCredential(ctx.workspaceId, "shopify", "shop_domain"),
    resolveCredential(ctx.workspaceId, "shopify", "access_token"),
  ]);
  if (!shopDomain || !accessToken) {
    return {
      status: "unavailable",
      message:
        "No online store is connected for this business, so order status can't be looked up. Tell the caller you'll have someone follow up on it, and offer to take their order number and a note.",
    };
  }

  const contact = await getContact(ctx);
  const orderNumber = parsed.data.order_number?.trim();
  const email = parsed.data.email?.trim() || contact?.email || undefined;

  if (!orderNumber && !email) {
    return {
      status: "error",
      message: "Ask the caller for their order number or the email address the order was placed under, then call this again.",
    };
  }

  try {
    const orders = orderNumber
      ? await fetchShopifyOrders(shopDomain, accessToken, { name: orderNumber.startsWith("#") ? orderNumber : `#${orderNumber}` })
      : await fetchShopifyOrders(shopDomain, accessToken, { email: email! });

    if (orders.length === 0) {
      return {
        status: "success",
        message: "No matching order was found. Double-check the order number or email with the caller before assuming it doesn't exist.",
        data: { found: false },
      };
    }

    const summaries = orders.slice(0, 3).map(summarizeOrder);
    return {
      status: "success",
      message:
        summaries.length === 1
          ? "Found the order. Use these details to answer the caller - never guess shipping dates or carrier info beyond what's here."
          : `Found ${summaries.length} orders. Confirm which one with the caller (most recent first) before answering.`,
      data: { found: true, orders: summaries },
    };
  } catch (err) {
    return {
      status: "error",
      message: `Couldn't reach the store's order system: ${err instanceof Error ? err.message : "unknown error"}. Offer to have someone follow up instead of guessing.`,
    };
  }
}

// ---- calendar.ts equivalent (Google Calendar) ----

interface StoredGoogleTokens {
  access_token: string;
  refresh_token?: string;
}

async function getGoogleClient(ctx: VapiToolContext) {
  const { data: connection } = await ctx.db
    .from("calendar_connections")
    .select("*")
    .eq("workspace_id", ctx.workspaceId)
    .eq("provider", "google")
    .eq("status", "connected")
    .maybeSingle();

  if (!connection || !connection.access_token_ciphertext || !connection.token_iv) return null;

  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  const oauth2Client = new google.auth.OAuth2(clientId, clientSecret);

  let storedTokens: StoredGoogleTokens;
  try {
    storedTokens = JSON.parse(
      decryptSecret({ ciphertext: connection.access_token_ciphertext, iv: connection.token_iv })
    ) as StoredGoogleTokens;
  } catch {
    return null;
  }

  oauth2Client.setCredentials({
    access_token: storedTokens.access_token,
    refresh_token: storedTokens.refresh_token,
    expiry_date: connection.expires_at ? new Date(connection.expires_at).getTime() : undefined,
  });

  oauth2Client.on("tokens", (tokens) => {
    if (!tokens.access_token) return;
    const encrypted = encryptSecret(
      JSON.stringify({ access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? storedTokens.refresh_token })
    );
    void ctx.db
      .from("calendar_connections")
      .update({
        access_token_ciphertext: encrypted.ciphertext,
        token_iv: encrypted.iv,
        expires_at: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null,
      })
      .eq("id", connection.id);
  });

  return { oauth2Client, calendarId: connection.calendar_id ?? "primary" };
}

const checkAvailabilitySchema = z.object({
  earliest: z.string().min(1),
  latest: z.string().min(1),
  duration_minutes: z.number().min(5).max(240).optional().default(30),
});

async function checkAvailability(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const parsed = checkAvailabilitySchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const client = await getGoogleClient(ctx);
  if (!client) {
    return {
      status: "success",
      message:
        "No calendar is connected, so there's no real availability to check. Offer a time based on what the caller wants, and call book_appointment directly with it - it'll be saved and someone will confirm it.",
      data: { calendarConnected: false },
    };
  }

  const earliest = new Date(parsed.data.earliest);
  const latest = new Date(parsed.data.latest);
  if (Number.isNaN(earliest.getTime()) || Number.isNaN(latest.getTime()) || earliest >= latest) {
    return { status: "error", message: "earliest/latest must be valid, ordered datetimes." };
  }

  const calendar = google.calendar({ version: "v3", auth: client.oauth2Client });
  const freebusy = await calendar.freebusy.query({
    requestBody: { timeMin: earliest.toISOString(), timeMax: latest.toISOString(), items: [{ id: client.calendarId }] },
  });

  const busy = freebusy.data.calendars?.[client.calendarId]?.busy ?? [];
  const durationMs = parsed.data.duration_minutes * 60 * 1000;
  const slots: Array<{ start: string; end: string }> = [];

  let cursor = earliest.getTime();
  const endBound = latest.getTime();
  const busyRanges = busy
    .map((b) => ({ start: new Date(b.start ?? "").getTime(), end: new Date(b.end ?? "").getTime() }))
    .sort((a, b) => a.start - b.start);

  while (cursor + durationMs <= endBound && slots.length < 5) {
    const slotEnd = cursor + durationMs;
    const overlaps = busyRanges.some((b) => cursor < b.end && slotEnd > b.start);
    if (!overlaps) {
      slots.push({ start: new Date(cursor).toISOString(), end: new Date(slotEnd).toISOString() });
      cursor += durationMs;
    } else {
      const conflict = busyRanges.find((b) => cursor < b.end && slotEnd > b.start);
      cursor = conflict ? conflict.end : cursor + durationMs;
    }
  }

  return {
    status: "success",
    message: slots.length > 0 ? `Found ${slots.length} open slot(s).` : "No open slots in that window.",
    data: { slots },
  };
}

const bookAppointmentSchema = z.object({
  starts_at: z.string().min(1),
  ends_at: z.string().min(1),
  title: z.string().optional(),
});

async function bookAppointment(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const contact = await getContact(ctx);
  if (!contact) return { status: "error", message: "No contact attached to this call." };
  const parsed = bookAppointmentSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const startsAt = new Date(parsed.data.starts_at);
  const endsAt = new Date(parsed.data.ends_at);
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || startsAt >= endsAt) {
    return { status: "error", message: "starts_at/ends_at must be valid, ordered datetimes." };
  }

  const { data: agent } = ctx.agentId
    ? await ctx.db.from("agents").select("name").eq("id", ctx.agentId).maybeSingle()
    : { data: null };
  const contactName = [contact.first_name, contact.last_name].filter(Boolean).join(" ") || "Lead";
  const title = parsed.data.title || `${agent?.name ?? "Agent"} call with ${contactName}`;

  let externalEventId: string | null = null;
  let calendarSynced = false;
  const client = await getGoogleClient(ctx);
  if (client) {
    try {
      const calendar = google.calendar({ version: "v3", auth: client.oauth2Client });
      const event = await calendar.events.insert({
        calendarId: client.calendarId,
        requestBody: {
          summary: title,
          description: `Booked automatically by a LeadOne Vapi agent during call ${ctx.callId}.`,
          start: { dateTime: startsAt.toISOString() },
          end: { dateTime: endsAt.toISOString() },
          attendees: contact.email ? [{ email: contact.email, displayName: contactName }] : undefined,
        },
      });
      externalEventId = event.data.id ?? null;
      calendarSynced = true;
    } catch {
      // Calendar sync failed - still save the appointment itself below.
    }
  }

  const { data: appointment, error } = await ctx.db
    .from("appointments")
    .insert({
      workspace_id: ctx.workspaceId,
      contact_id: contact.id,
      campaign_id: ctx.campaignId,
      agent_id: ctx.agentId,
      call_id: ctx.callId,
      title,
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      timezone: contact.timezone ?? "UTC",
      status: "scheduled",
      external_event_id: externalEventId,
      created_from_call: true,
    })
    .select("id")
    .single();

  if (error) return { status: "error", message: `Saving the appointment failed: ${error.message}` };

  return {
    status: "success",
    message: calendarSynced
      ? "Appointment booked and confirmed on the calendar."
      : "Appointment saved. Tell the caller it's booked and someone will confirm the details shortly.",
    data: { appointment_id: appointment.id, calendar_synced: calendarSynced },
  };
}

const rescheduleSchema = z.object({
  appointment_id: z.string().uuid(),
  starts_at: z.string().min(1),
  ends_at: z.string().min(1),
});

async function rescheduleAppointment(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const parsed = rescheduleSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const { data: appointment } = await ctx.db
    .from("appointments")
    .select("*")
    .eq("id", parsed.data.appointment_id)
    .eq("workspace_id", ctx.workspaceId)
    .maybeSingle();
  if (!appointment) return { status: "error", message: "Appointment not found." };

  const client = await getGoogleClient(ctx);
  if (client && appointment.external_event_id) {
    const calendar = google.calendar({ version: "v3", auth: client.oauth2Client });
    await calendar.events
      .patch({
        calendarId: client.calendarId,
        eventId: appointment.external_event_id,
        requestBody: {
          start: { dateTime: new Date(parsed.data.starts_at).toISOString() },
          end: { dateTime: new Date(parsed.data.ends_at).toISOString() },
        },
      })
      .catch(() => {});
  }

  const { error } = await ctx.db
    .from("appointments")
    .update({
      starts_at: new Date(parsed.data.starts_at).toISOString(),
      ends_at: new Date(parsed.data.ends_at).toISOString(),
      status: "rescheduled",
    })
    .eq("id", parsed.data.appointment_id);

  if (error) return { status: "error", message: error.message };
  return { status: "success", message: "Appointment rescheduled." };
}

const cancelSchema = z.object({ appointment_id: z.string().uuid(), reason: z.string().optional() });

async function cancelAppointment(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const parsed = cancelSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const { data: appointment } = await ctx.db
    .from("appointments")
    .select("*")
    .eq("id", parsed.data.appointment_id)
    .eq("workspace_id", ctx.workspaceId)
    .maybeSingle();
  if (!appointment) return { status: "error", message: "Appointment not found." };

  const client = await getGoogleClient(ctx);
  if (client && appointment.external_event_id) {
    const calendar = google.calendar({ version: "v3", auth: client.oauth2Client });
    await calendar.events.delete({ calendarId: client.calendarId, eventId: appointment.external_event_id }).catch(() => {});
  }

  const { error } = await ctx.db
    .from("appointments")
    .update({ status: "cancelled", notes: parsed.data.reason ?? appointment.notes })
    .eq("id", parsed.data.appointment_id);

  if (error) return { status: "error", message: error.message };
  return { status: "success", message: "Appointment cancelled." };
}

// ---- messaging.ts equivalent ----

async function isFeatureEnabled(ctx: VapiToolContext, key: string): Promise<boolean> {
  const { data } = await ctx.db.from("feature_flags").select("enabled").eq("key", key).maybeSingle();
  return data?.enabled ?? false;
}

const sendSmsSchema = z.object({ message: z.string().min(1).max(1500) });

async function sendSms(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const contact = await getContact(ctx);
  if (!contact) return { status: "error", message: "No contact attached to this call." };
  const parsed = sendSmsSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  if (!(await isFeatureEnabled(ctx, "SMS"))) {
    return { status: "unavailable", message: "SMS follow-ups are disabled for this platform." };
  }

  const twilio = await getTwilioClientForWorkspace(ctx.workspaceId);
  if (!twilio) return { status: "unavailable", message: "Twilio isn't configured, can't send an SMS." };

  const { data: phoneNumber } = await ctx.db
    .from("phone_numbers")
    .select("phone_number")
    .eq("workspace_id", ctx.workspaceId)
    .eq("is_default", true)
    .maybeSingle();
  if (!phoneNumber) return { status: "unavailable", message: "No workspace phone number configured to send from." };

  try {
    await twilio.client.messages.create({ from: phoneNumber.phone_number, to: contact.phone, body: parsed.data.message });
  } catch (err) {
    return { status: "error", message: `SMS failed: ${(err as Error).message}` };
  }
  return { status: "success", message: "Text message sent." };
}

const sendEmailSchema = z.object({ subject: z.string().min(1), body: z.string().min(1) });

async function sendEmail(ctx: VapiToolContext, rawArgs: unknown): Promise<VapiToolResult> {
  const contact = await getContact(ctx);
  if (!contact) return { status: "error", message: "No contact attached to this call." };
  const parsed = sendEmailSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  if (!(await isFeatureEnabled(ctx, "EMAIL"))) {
    return { status: "unavailable", message: "Email follow-ups are disabled for this platform." };
  }
  if (!contact.email) return { status: "unavailable", message: "This contact has no email on file." };

  return { status: "unavailable", message: "Email sending isn't configured on this platform yet." };
}

// ---- Vapi tool definitions + registry ----

/**
 * Sent as `model.tools` on the Vapi assistant (see syncVapiAssistant in
 * lib/vapi.ts) - same functions services/realtime-voice/src/tools exposes
 * to the OpenAI Realtime engine, ported here since that service isn't an
 * importable package from this Next app. end_call/transfer_call are
 * deliberately not custom function tools here: Vapi ends calls on its own
 * once the model stops talking, and transfer uses Vapi's native
 * `transferCall` tool type (added separately in syncVapiAssistant) since
 * Vapi - not this app's Twilio account - owns the live call once a number
 * is imported.
 */
export const VAPI_TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "check_availability",
      description: "Check real calendar availability for booking an appointment. Always call this before offering specific times.",
      parameters: {
        type: "object",
        properties: {
          earliest: { type: "string", description: "Earliest acceptable ISO 8601 datetime, e.g. tomorrow 9am in the contact's timezone." },
          latest: { type: "string", description: "Latest acceptable ISO 8601 datetime to search within." },
          duration_minutes: { type: "number", description: "Desired meeting length in minutes.", default: 30 },
        },
        required: ["earliest", "latest"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "book_appointment",
      description: "Book a confirmed appointment at a specific time returned by check_availability. Only say a booking is confirmed after this tool returns status success.",
      parameters: {
        type: "object",
        properties: {
          starts_at: { type: "string", description: "ISO 8601 start datetime." },
          ends_at: { type: "string", description: "ISO 8601 end datetime." },
          title: { type: "string", description: "Short appointment title." },
        },
        required: ["starts_at", "ends_at"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reschedule_appointment",
      description: "Move an existing appointment booked earlier in this call to a new time.",
      parameters: {
        type: "object",
        properties: { appointment_id: { type: "string" }, starts_at: { type: "string" }, ends_at: { type: "string" } },
        required: ["appointment_id", "starts_at", "ends_at"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_appointment",
      description: "Cancel an existing appointment.",
      parameters: {
        type: "object",
        properties: { appointment_id: { type: "string" }, reason: { type: "string" } },
        required: ["appointment_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_contact",
      description: "Update the contact record with information learned during the call (email, company, job title, etc.).",
      parameters: {
        type: "object",
        properties: {
          email: { type: "string" },
          company: { type: "string" },
          job_title: { type: "string" },
          website: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_note",
      description: "Save a short note on the contact's record, e.g. a detail worth a human following up on.",
      parameters: { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
    },
  },
  {
    type: "function",
    function: {
      name: "update_lead_status",
      description: "Update the contact's lead status based on how the call is going.",
      parameters: {
        type: "object",
        properties: {
          status: { type: "string", enum: [...LEAD_STATUSES] },
          lead_score: { type: "number", description: "0-100 estimate of how good a fit this lead is." },
        },
        required: ["status"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "mark_do_not_call",
      description: "The caller asked not to be called again. Add them to the Do Not Call list immediately.",
      parameters: { type: "object", properties: { reason: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "schedule_callback",
      description: "The caller asked to be called back at a specific later time.",
      parameters: {
        type: "object",
        properties: {
          requested_for: { type: "string", description: "ISO 8601 datetime for the callback." },
          timezone: { type: "string" },
        },
        required: ["requested_for"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_sms",
      description: "Send a follow-up SMS to the contact after the call.",
      parameters: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    },
  },
  {
    type: "function",
    function: {
      name: "send_email",
      description: "Send a follow-up email to the contact after the call.",
      parameters: {
        type: "object",
        properties: { subject: { type: "string" }, body: { type: "string" } },
        required: ["subject", "body"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_contact_information",
      description: "Look up what's already known about this contact/lead.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "search_knowledge_base",
      description: "Search the business's knowledge base for facts to answer the caller's question accurately.",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    },
  },
  {
    type: "function",
    function: {
      name: "check_order_status",
      description:
        "Look up a real order's status, payment, fulfillment, and tracking info from the business's connected store. Call this whenever the caller asks about an order, shipping, or a delivery - never guess at order status.",
      parameters: {
        type: "object",
        properties: {
          order_number: { type: "string", description: "The order number the caller gives you, with or without a leading #." },
          email: { type: "string", description: "The email address the order was placed under, if no order number is given." },
        },
      },
    },
  },
] as const;

type VapiToolName = (typeof VAPI_TOOL_DEFINITIONS)[number]["function"]["name"];

const REGISTRY: Record<VapiToolName, (ctx: VapiToolContext, args: unknown) => Promise<VapiToolResult>> = {
  check_availability: checkAvailability,
  book_appointment: bookAppointment,
  reschedule_appointment: rescheduleAppointment,
  cancel_appointment: cancelAppointment,
  update_contact: updateContact,
  save_note: saveNote,
  update_lead_status: updateLeadStatus,
  mark_do_not_call: markDoNotCall,
  schedule_callback: scheduleCallback,
  send_sms: sendSms,
  send_email: sendEmail,
  get_contact_information: getContactInformation,
  search_knowledge_base: searchKnowledgeBase,
  check_order_status: checkOrderStatus,
};

/**
 * Executes one Vapi tool call, logging to call_tool_calls the same way
 * services/realtime-voice/src/tools/index.ts's executeTool does for the
 * OpenAI Realtime engine, so both engines' tool usage shows up in the same
 * place. Always returns a VapiToolResult, never throws.
 */
export async function executeVapiTool(ctx: VapiToolContext, toolName: string, rawArgs: unknown): Promise<VapiToolResult> {
  const startedAt = Date.now();
  const handler = REGISTRY[toolName as VapiToolName];

  const { data: logRow } = await ctx.db
    .from("call_tool_calls")
    .insert({
      call_id: ctx.callId,
      workspace_id: ctx.workspaceId,
      tool_name: toolName,
      arguments: (rawArgs ?? {}) as Json,
      status: "pending",
    })
    .select("id")
    .single();

  let result: VapiToolResult;
  if (!handler) {
    result = { status: "error", message: `Unknown tool: ${toolName}` };
  } else {
    try {
      result = await handler(ctx, rawArgs);
    } catch (err) {
      result = { status: "error", message: `Tool ${toolName} threw: ${(err as Error).message}` };
    }
  }

  const latencyMs = Date.now() - startedAt;
  if (logRow) {
    await ctx.db
      .from("call_tool_calls")
      .update({
        status: result.status === "success" ? "success" : "error",
        result: result as unknown as Json,
        latency_ms: latencyMs,
      })
      .eq("id", logRow.id);
  }

  return result;
}
