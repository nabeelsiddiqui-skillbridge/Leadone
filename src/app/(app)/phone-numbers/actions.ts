"use server";

import { revalidatePath } from "next/cache";

import { requireCurrentWorkspace } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import {
  searchAvailableNumbersForWorkspace,
  purchaseNumberForWorkspace,
  type AvailableNumber,
} from "@/lib/twilio";
import { importTwilioNumberToVapi, updateVapiPhoneNumberAssistant, deleteVapiPhoneNumber } from "@/lib/vapi";

export interface ActionState {
  error?: string;
  message?: string;
}

export interface SearchNumbersResult extends ActionState {
  numbers?: AvailableNumber[];
}

function normalizePhone(raw: string) {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/[\s()-]/g, "");
  return /^\+?[1-9]\d{6,14}$/.test(stripped) ? stripped : trimmed;
}

function requireAdmin(role: string) {
  if (role !== "owner" && role !== "admin") {
    return "Only a workspace owner or admin can buy phone numbers.";
  }
  return null;
}

/** Self-service search against the workspace's own connected Twilio account (Integrations). */
export async function searchWorkspaceNumbersAction(areaCode: string): Promise<SearchNumbersResult> {
  const { workspace, role } = await requireCurrentWorkspace();
  const adminError = requireAdmin(role);
  if (adminError) return { error: adminError };

  if (!/^\d{3}$/.test(areaCode)) {
    return { error: "Enter a 3-digit US area code." };
  }

  try {
    const numbers = await searchAvailableNumbersForWorkspace(workspace.id, areaCode);
    if (numbers.length === 0) {
      return { message: "No numbers available for that area code.", numbers: [] };
    }
    return { numbers };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to search Twilio." };
  }
}

export interface PurchaseNumberResult extends ActionState {
  phoneNumberId?: string;
}

/** Self-service purchase on the workspace's own Twilio account, auto-assigned to this workspace. */
export async function purchaseWorkspaceNumberAction(
  phoneNumber: string,
  friendlyName: string
): Promise<PurchaseNumberResult> {
  const { workspace, role } = await requireCurrentWorkspace();
  const adminError = requireAdmin(role);
  if (adminError) return { error: adminError };

  const supabase = await createClient();

  let purchased: { sid: string; phoneNumber: string };
  try {
    purchased = await purchaseNumberForWorkspace(workspace.id, phoneNumber);
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Failed to purchase number from Twilio." };
  }

  const { count } = await supabase
    .from("phone_numbers")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspace.id);

  const { data: inserted, error: insertError } = await supabase
    .from("phone_numbers")
    .insert({
      workspace_id: workspace.id,
      phone_number: purchased.phoneNumber,
      friendly_name: friendlyName || null,
      twilio_sid: purchased.sid,
      country: "US",
      status: "active",
      is_default: (count ?? 0) === 0,
    })
    .select("id")
    .single();

  if (insertError || !inserted) {
    return {
      error: `Number ${purchased.phoneNumber} was purchased on Twilio (SID ${purchased.sid}) but could not be saved: ${insertError?.message}. Contact support rather than buying it again.`,
    };
  }

  revalidatePath("/phone-numbers");
  return { message: `Purchased ${purchased.phoneNumber}.`, phoneNumberId: inserted.id };
}

export interface WorkspacePhoneNumberOption {
  id: string;
  phoneNumber: string;
  friendlyName: string | null;
  agentId: string | null;
  agentName: string | null;
  status: string;
}

/** Numbers on this workspace, with whichever agent (if any) already answers them - used by the quick-setup wizard's phone number step. */
export async function listWorkspacePhoneNumbersAction(): Promise<{ numbers: WorkspacePhoneNumberOption[] }> {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const { data } = await supabase
    .from("phone_numbers")
    .select("id, phone_number, friendly_name, agent_id, status")
    .eq("workspace_id", workspace.id)
    .order("created_at", { ascending: false });

  const agentIds = Array.from(new Set((data ?? []).map((n) => n.agent_id).filter((id): id is string => Boolean(id))));
  const agentNames = new Map<string, string>();
  if (agentIds.length > 0) {
    const { data: agents } = await supabase.from("agents").select("id, name").in("id", agentIds);
    for (const a of agents ?? []) agentNames.set(a.id, a.name);
  }

  return {
    numbers: (data ?? []).map((n) => ({
      id: n.id,
      phoneNumber: n.phone_number,
      friendlyName: n.friendly_name,
      agentId: n.agent_id,
      agentName: n.agent_id ? agentNames.get(n.agent_id) ?? null : null,
      status: n.status,
    })),
  };
}

/** Buys a number on the workspace's own Twilio account and immediately points it at the given agent - the quick-setup wizard's "buy a new number" path. */
export async function purchaseAndAssignNumberAction(
  phoneNumber: string,
  friendlyName: string,
  agentId: string
): Promise<ActionState> {
  const purchaseResult = await purchaseWorkspaceNumberAction(phoneNumber, friendlyName);
  if (purchaseResult.error || !purchaseResult.phoneNumberId) {
    return { error: purchaseResult.error ?? "Failed to purchase number." };
  }

  const assignResult = await setInboundAgentAction(purchaseResult.phoneNumberId, agentId);
  if (assignResult.error) {
    return { error: `Purchased ${phoneNumber}, but couldn't assign it to the agent: ${assignResult.error}` };
  }

  return { message: `Purchased ${phoneNumber} and assigned it to your agent.` };
}

export async function addPhoneNumberAction(
  _prevState: ActionState,
  formData: FormData
): Promise<ActionState> {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const phone_number = normalizePhone(String(formData.get("phone_number") ?? ""));
  const friendly_name = String(formData.get("friendly_name") ?? "").trim() || null;
  const country = String(formData.get("country") ?? "").trim() || null;

  if (!phone_number) {
    return { error: "Phone number is required." };
  }
  if (!/^\+?[1-9]\d{6,14}$/.test(phone_number.replace(/[\s()-]/g, ""))) {
    return { error: "Enter a valid phone number in E.164 format, e.g. +14155551234." };
  }

  const { count } = await supabase
    .from("phone_numbers")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspace.id);

  const { error } = await supabase.from("phone_numbers").insert({
    workspace_id: workspace.id,
    phone_number,
    friendly_name,
    country,
    is_default: (count ?? 0) === 0,
    status: "active",
  });

  if (error) {
    return { error: error.code === "23505" ? "That number is already on this workspace." : error.message };
  }

  revalidatePath("/phone-numbers");
  return { message: "Phone number added." };
}

export async function setDefaultPhoneNumberAction(id: string) {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  await supabase.from("phone_numbers").update({ is_default: false }).eq("workspace_id", workspace.id);
  await supabase
    .from("phone_numbers")
    .update({ is_default: true })
    .eq("workspace_id", workspace.id)
    .eq("id", id);

  revalidatePath("/phone-numbers");
}

export async function togglePhoneNumberStatusAction(id: string, nextStatus: "active" | "inactive") {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  await supabase
    .from("phone_numbers")
    .update({ status: nextStatus })
    .eq("workspace_id", workspace.id)
    .eq("id", id);

  revalidatePath("/phone-numbers");
}

export async function setInboundAgentAction(id: string, agentId: string | null): Promise<ActionState> {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const { data: phoneNumber } = await supabase
    .from("phone_numbers")
    .select("id, phone_number, vapi_phone_number_id")
    .eq("workspace_id", workspace.id)
    .eq("id", id)
    .maybeSingle();
  if (!phoneNumber) return { error: "Phone number not found." };

  let agent: { id: string; call_direction: string; voice_provider: string; vapi_assistant_id: string | null } | null = null;
  if (agentId) {
    const { data } = await supabase
      .from("agents")
      .select("id, call_direction, voice_provider, vapi_assistant_id")
      .eq("id", agentId)
      .eq("workspace_id", workspace.id)
      .maybeSingle();
    if (!data) return { error: "Agent not found." };
    if (data.call_direction === "outbound") {
      return { error: "This agent is outbound-only. Set its call direction to Inbound or Both first." };
    }
    agent = data;
  }

  let vapiPhoneNumberId = phoneNumber.vapi_phone_number_id;

  if (agent?.voice_provider === "vapi") {
    if (!agent.vapi_assistant_id) {
      return { error: "This agent's Vapi assistant hasn't been set up yet. Save the agent again first." };
    }
    if (vapiPhoneNumberId) {
      const result = await updateVapiPhoneNumberAssistant(vapiPhoneNumberId, agent.vapi_assistant_id);
      if (result.error) return { error: result.error };
    } else {
      const result = await importTwilioNumberToVapi(workspace.id, phoneNumber.phone_number, agent.vapi_assistant_id);
      if ("error" in result) return { error: result.error };
      vapiPhoneNumberId = result.vapiPhoneNumberId;
    }
  } else if (vapiPhoneNumberId) {
    const result = await deleteVapiPhoneNumber(vapiPhoneNumberId);
    if (result.error) return { error: result.error };
    vapiPhoneNumberId = null;
  }

  await supabase
    .from("phone_numbers")
    .update({ agent_id: agentId, vapi_phone_number_id: vapiPhoneNumberId })
    .eq("workspace_id", workspace.id)
    .eq("id", id);

  revalidatePath("/phone-numbers");
  return {};
}

export async function removePhoneNumberAction(id: string) {
  const { workspace } = await requireCurrentWorkspace();
  const supabase = await createClient();

  const { count } = await supabase
    .from("campaigns")
    .select("id", { count: "exact", head: true })
    .eq("workspace_id", workspace.id)
    .eq("phone_number_id", id);

  if (count && count > 0) {
    return { error: `This number is used by ${count} campaign(s). Unassign it from those campaigns first.` };
  }

  await supabase.from("phone_numbers").delete().eq("workspace_id", workspace.id).eq("id", id);
  revalidatePath("/phone-numbers");
  return {};
}
