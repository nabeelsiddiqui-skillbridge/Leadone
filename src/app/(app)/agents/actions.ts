"use server";

import { revalidatePath } from "next/cache";
import { redirect, unstable_rethrow } from "next/navigation";

import { requireCurrentWorkspace } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { getAgentTemplate, interpolateTemplate } from "@/lib/agent-templates";
import { syncElevenLabsAgent } from "@/lib/elevenlabs";
import { syncVapiAssistant } from "@/lib/vapi";
import { createKnowledgeBaseAction, createUrlDocumentAction } from "@/app/(app)/knowledge-base/actions";
import type { AgentStatus, Database } from "@/lib/supabase/database.types";

type AgentRow = Database["public"]["Tables"]["agents"]["Row"];
type AgentInsert = Database["public"]["Tables"]["agents"]["Insert"];

export interface AgentActionResult {
  error?: string;
}

/** Shape submitted by the agent form; used for both create and update. */
export interface AgentFormValues {
  name: string;
  company_name: string | null;
  agent_role: string | null;
  primary_objective: string | null;
  language: string;
  accent: string | null;
  voice: string;
  opening_greeting: string | null;
  system_prompt: string | null;
  conversation_instructions: string | null;
  qualification_questions: string[];
  objection_handling: string | null;
  closing_instructions: string | null;
  voicemail_message: string | null;
  response_length: "concise" | "balanced" | "detailed";
  creativity: number;
  interruptions_enabled: boolean;
  appointment_booking_enabled: boolean;
  call_transfer_enabled: boolean;
  transfer_phone_number: string | null;
  max_call_duration_seconds: number;
  silence_timeout_seconds: number;
  end_call_rules: string | null;
  call_direction: "outbound" | "inbound" | "both";
  voice_provider: "openai" | "elevenlabs" | "vapi";
  elevenlabs_voice_id: string | null;
}

function toAgentFields(values: AgentFormValues) {
  return {
    name: values.name,
    company_name: values.company_name || null,
    agent_role: values.agent_role || null,
    primary_objective: values.primary_objective || null,
    language: values.language,
    accent: values.accent || null,
    voice: values.voice,
    opening_greeting: values.opening_greeting || null,
    system_prompt: values.system_prompt || null,
    conversation_instructions: values.conversation_instructions || null,
    qualification_questions: values.qualification_questions,
    objection_handling: values.objection_handling || null,
    closing_instructions: values.closing_instructions || null,
    voicemail_message: values.voicemail_message || null,
    response_length: values.response_length,
    creativity: values.creativity,
    interruptions_enabled: values.interruptions_enabled,
    appointment_booking_enabled: values.appointment_booking_enabled,
    call_transfer_enabled: values.call_transfer_enabled,
    transfer_phone_number: values.transfer_phone_number || null,
    max_call_duration_seconds: values.max_call_duration_seconds,
    silence_timeout_seconds: values.silence_timeout_seconds,
    end_call_rules: values.end_call_rules || null,
    call_direction: values.call_direction,
    voice_provider: values.voice_provider,
    elevenlabs_voice_id: values.elevenlabs_voice_id || null,
  } satisfies Partial<AgentInsert>;
}

/**
 * Creates/updates the matching agent on ElevenLabs' side when this agent
 * uses that engine, and stores the synced elevenlabs_agent_id back onto the
 * row. Errors are surfaced to the form (not swallowed) since an agent whose
 * provider is 'elevenlabs' but has no elevenlabs_agent_id can't take calls.
 */
async function syncElevenLabsIfNeeded(
  supabase: Awaited<ReturnType<typeof createClient>>,
  agent: AgentRow
): Promise<AgentActionResult> {
  if (agent.voice_provider === "elevenlabs") {
    const result = await syncElevenLabsAgent(agent);
    if ("error" in result) return { error: result.error };
    if (result.agentId !== agent.elevenlabs_agent_id) {
      await supabase.from("agents").update({ elevenlabs_agent_id: result.agentId }).eq("id", agent.id);
    }
    return {};
  }

  if (agent.voice_provider === "vapi") {
    const result = await syncVapiAssistant(agent);
    if ("error" in result) return { error: result.error };
    if (result.assistantId !== agent.vapi_assistant_id) {
      await supabase.from("agents").update({ vapi_assistant_id: result.assistantId }).eq("id", agent.id);
    }
    return {};
  }

  return {};
}

export async function createAgentAction(values: AgentFormValues): Promise<AgentActionResult> {
  try {
    const { workspace } = await requireCurrentWorkspace();
    const supabase = await createClient();

    const {
      data: { user },
    } = await supabase.auth.getUser();

    const { data: agent, error } = await supabase
      .from("agents")
      .insert({
        ...toAgentFields(values),
        workspace_id: workspace.id,
        status: "draft",
        created_by: user?.id ?? null,
      })
      .select("*")
      .single();

    if (error || !agent) {
      return { error: error?.message ?? "Failed to create agent." };
    }

    const syncResult = await syncElevenLabsIfNeeded(supabase, agent);
    if (syncResult.error) return syncResult;

    revalidatePath("/agents");
    redirect(`/agents/${agent.id}`);
  } catch (err) {
    // redirect() throws by design - let that (and other framework control-flow
    // signals) pass through untouched, only turn real errors into a result the
    // form can show instead of crashing to Next's unhelpful generic error page.
    unstable_rethrow(err);
    return { error: err instanceof Error ? err.message : "Failed to create agent." };
  }
}

export async function updateAgentAction(
  agentId: string,
  values: AgentFormValues
): Promise<AgentActionResult> {
  try {
    const { workspace } = await requireCurrentWorkspace();
    const supabase = await createClient();

    const { data: agent, error } = await supabase
      .from("agents")
      .update(toAgentFields(values))
      .eq("id", agentId)
      .eq("workspace_id", workspace.id)
      .select("*")
      .single();

    if (error || !agent) {
      return { error: error?.message ?? "Failed to update agent." };
    }

    const syncResult = await syncElevenLabsIfNeeded(supabase, agent);
    if (syncResult.error) return syncResult;

    revalidatePath("/agents");
    revalidatePath(`/agents/${agentId}`);
    return {};
  } catch (err) {
    unstable_rethrow(err);
    return { error: err instanceof Error ? err.message : "Failed to update agent." };
  }
}

export async function duplicateAgentAction(agentId: string): Promise<AgentActionResult> {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const { data: original, error: fetchError } = await supabase
    .from("agents")
    .select("*")
    .eq("id", agentId)
    .eq("workspace_id", workspace.id)
    .single();

  if (fetchError || !original) {
    return { error: "Agent not found." };
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const copy: AgentInsert = {
    workspace_id: workspace.id,
    name: `${original.name} (Copy)`,
    company_name: original.company_name,
    agent_role: original.agent_role,
    persona: original.persona,
    primary_objective: original.primary_objective,
    opening_greeting: original.opening_greeting,
    system_prompt: original.system_prompt,
    conversation_instructions: original.conversation_instructions,
    qualification_questions: original.qualification_questions,
    objection_handling: original.objection_handling,
    closing_instructions: original.closing_instructions,
    voicemail_message: original.voicemail_message,
    language: original.language,
    accent: original.accent,
    voice: original.voice,
    response_length: original.response_length,
    creativity: original.creativity,
    interruptions_enabled: original.interruptions_enabled,
    appointment_booking_enabled: original.appointment_booking_enabled,
    call_transfer_enabled: original.call_transfer_enabled,
    transfer_phone_number: original.transfer_phone_number,
    max_call_duration_seconds: original.max_call_duration_seconds,
    silence_timeout_seconds: original.silence_timeout_seconds,
    end_call_rules: original.end_call_rules,
    call_direction: original.call_direction,
    status: "draft",
    created_by: user?.id ?? null,
  };

  const { error: insertError } = await supabase.from("agents").insert(copy);
  if (insertError) {
    return { error: insertError.message };
  }

  revalidatePath("/agents");
  return {};
}

export async function setAgentStatusAction(
  agentId: string,
  status: Extract<AgentStatus, "active" | "inactive">
): Promise<AgentActionResult> {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("agents")
    .update({ status })
    .eq("id", agentId)
    .eq("workspace_id", workspace.id)
    .select("id")
    .single();

  if (error || !data) {
    return { error: error?.message ?? "Failed to update agent status." };
  }

  revalidatePath("/agents");
  revalidatePath(`/agents/${agentId}`);
  return {};
}

export async function deleteAgentAction(agentId: string): Promise<AgentActionResult> {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const { data, error } = await supabase
    .from("agents")
    .delete()
    .eq("id", agentId)
    .eq("workspace_id", workspace.id)
    .select("id");

  if (error) {
    return { error: "Only workspace admins can delete agents." };
  }

  // RLS silently filters rows a non-admin can't delete rather than erroring,
  // so an empty result here means the delete was blocked, not that nothing matched.
  if (!data || data.length === 0) {
    return { error: "Only workspace admins can delete agents." };
  }

  revalidatePath("/agents");
  return {};
}

export interface ActivateTemplateInput {
  templateSlug: string;
  companyName: string;
  businessDescription: string;
  extraContext: string;
}

export interface ActivateTemplateResult extends AgentActionResult {
  agentId?: string;
}

/**
 * The "pre-built agent" fast path: turns a template + a couple of answers
 * about the business into a fully-configured, ready-to-use agent (status
 * 'active', not 'draft' - it's meant to work immediately), plus a companion
 * calling list (campaign) so it can actually start dialing once leads are
 * added. The campaign is real and uses the same infrastructure as the
 * classic wizard at /campaigns/new - it's just not surfaced as its own nav
 * section anymore.
 *
 * Does NOT redirect - it's the first step of the quick-setup wizard (see
 * QuickSetupDialog), which continues on to connect data and assign a phone
 * number in the same dialog before sending the user to the agent's page.
 */
export async function activateAgentTemplateAction(input: ActivateTemplateInput): Promise<ActivateTemplateResult> {
  const template = getAgentTemplate(input.templateSlug);
  if (!template) return { error: "Unknown agent template." };

  const companyName = input.companyName.trim();
  const businessDescription = input.businessDescription.trim();
  if (!companyName) return { error: "Company name is required." };
  if (!businessDescription) return { error: "Tell us a bit about your business first." };

  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const vars = {
    company_name: companyName,
    business_description: businessDescription,
    extra_context: input.extraContext.trim(),
  };

  const { data: agent, error: agentError } = await supabase
    .from("agents")
    .insert({
      workspace_id: workspace.id,
      name: `${template.name} - ${companyName}`,
      company_name: companyName,
      agent_role: template.agentRole,
      persona: template.persona,
      primary_objective: interpolateTemplate(template.primaryObjective, vars),
      opening_greeting: interpolateTemplate(template.openingGreeting, vars),
      system_prompt: interpolateTemplate(template.systemPrompt, vars),
      conversation_instructions: template.conversationInstructions,
      qualification_questions: template.qualificationQuestions,
      objection_handling: template.objectionHandling,
      closing_instructions: template.closingInstructions,
      voicemail_message: interpolateTemplate(template.voicemailMessage, vars),
      language: "en-US",
      voice: template.voice,
      response_length: template.responseLength,
      creativity: template.creativity,
      interruptions_enabled: template.interruptionsEnabled,
      appointment_booking_enabled: template.appointmentBookingEnabled,
      end_call_rules: template.endCallRules,
      call_direction: template.callDirection,
      status: "active",
      created_by: user?.id ?? null,
    })
    .select("id")
    .single();

  if (agentError || !agent) {
    return { error: agentError?.message ?? "Failed to create agent." };
  }

  // Companion calling list - draft until leads are actually added, same
  // sensible defaults the manual campaign wizard starts with. Skipped for
  // inbound-only templates (e.g. Receptionist): campaigns are an outbound
  // dialer, so there's nothing for one to do on an agent that only answers
  // calls on an assigned phone number instead.
  if (template.callDirection !== "inbound") {
    const { data: defaultNumber } = await supabase
      .from("phone_numbers")
      .select("id")
      .eq("workspace_id", workspace.id)
      .eq("is_default", true)
      .eq("status", "active")
      .maybeSingle();

    const { error: campaignError } = await supabase.from("campaigns").insert({
      workspace_id: workspace.id,
      agent_id: agent.id,
      phone_number_id: defaultNumber?.id ?? null,
      name: `${template.name} - ${companyName}`,
      status: "draft",
      timezone_mode: "contact_local",
      days_of_week: [1, 2, 3, 4, 5],
      calling_start_time: "09:00",
      calling_end_time: "18:00",
      daily_call_limit: 50,
      concurrency_limit: 2,
      max_attempts: 3,
      retry_no_answer_minutes: 240,
      retry_busy_minutes: 60,
      retry_failed_minutes: 120,
      voicemail_action: "leave_message",
      created_by: user?.id ?? null,
    });
    if (campaignError) {
      // The agent itself was created fine - don't fail the whole flow over
      // its companion calling list, but don't pretend it worked either.
      console.error(`Failed to create companion campaign for agent ${agent.id}:`, campaignError.message);
    }
  }

  revalidatePath("/agents");
  return { agentId: agent.id };
}

/**
 * Quick-setup's "connect your data" step: creates a knowledge base for the
 * agent (if it doesn't have one yet) and ingests each URL into it, reusing
 * the same create+ingest actions the standalone knowledge-base UI uses -
 * see src/app/(app)/knowledge-base/actions.ts.
 */
export async function quickSetupConnectWebsiteAction(
  agentId: string,
  rawUrls: string[]
): Promise<{ error?: string; message?: string; addedCount?: number }> {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const { data: agent } = await supabase
    .from("agents")
    .select("id, name")
    .eq("id", agentId)
    .eq("workspace_id", workspace.id)
    .maybeSingle();
  if (!agent) return { error: "Agent not found." };

  const urls = Array.from(new Set(rawUrls.map((u) => u.trim()).filter(Boolean))).slice(0, 5);
  if (urls.length === 0) return { error: "Add at least one page URL." };

  const kbFormData = new FormData();
  kbFormData.set("agent_id", agentId);
  kbFormData.set("name", `${agent.name} Knowledge Base`);
  kbFormData.set("description", "Added during quick setup.");
  const kbResult = await createKnowledgeBaseAction({}, kbFormData);
  if (kbResult.error || !kbResult.message) {
    return { error: kbResult.error ?? "Failed to create a knowledge base." };
  }
  const knowledgeBaseId = kbResult.message;

  const errors: string[] = [];
  let addedCount = 0;
  for (const url of urls) {
    const docFormData = new FormData();
    docFormData.set("knowledge_base_id", knowledgeBaseId);
    docFormData.set("url", url);
    const docResult = await createUrlDocumentAction({}, docFormData);
    if (docResult.error) errors.push(`${url}: ${docResult.error}`);
    else addedCount += 1;
  }

  revalidatePath(`/agents/${agentId}`);

  if (addedCount === 0) return { error: errors[0] ?? "Failed to add any pages." };
  return {
    message:
      errors.length > 0
        ? `Added ${addedCount} page(s) to the knowledge base; ${errors.length} failed.`
        : `Added ${addedCount} page(s) to the knowledge base.`,
    addedCount,
  };
}

export type { AgentRow };
