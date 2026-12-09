import { z } from "zod";

import { db } from "../db.js";
import { decryptSecret } from "../crypto.js";
import type { ToolExecutionContext, ToolResult } from "../types.js";

interface ShopifyCredentials {
  shopDomain: string;
  accessToken: string;
}

interface ShopifyFulfillment {
  tracking_company?: string | null;
  tracking_number?: string | null;
  tracking_url?: string | null;
  tracking_urls?: string[];
  status?: string | null;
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

/**
 * Resolves the workspace's connected Shopify store, same credential
 * architecture as everywhere else in this service (integration_credentials,
 * workspace scope, AES-256-GCM via crypto.ts) - duplicated from the Next
 * app's resolveCredential rather than imported across the package boundary,
 * same reasoning as calendar.ts's getGoogleClient.
 */
async function getShopifyCredentials(workspaceId: string): Promise<ShopifyCredentials | null> {
  const { data: rows } = await db
    .from("integration_credentials")
    .select("key_name, ciphertext, iv")
    .eq("scope", "workspace")
    .eq("workspace_id", workspaceId)
    .eq("provider", "shopify");

  const domainRow = rows?.find((r) => r.key_name === "shop_domain");
  const tokenRow = rows?.find((r) => r.key_name === "access_token");
  if (!domainRow || !tokenRow) return null;

  try {
    return {
      shopDomain: decryptSecret(domainRow.ciphertext, domainRow.iv),
      accessToken: decryptSecret(tokenRow.ciphertext, tokenRow.iv),
    };
  } catch {
    return null;
  }
}

async function fetchShopifyOrders(
  creds: ShopifyCredentials,
  params: Record<string, string>
): Promise<ShopifyOrder[]> {
  const query = new URLSearchParams({ status: "any", limit: "5", ...params });
  const res = await fetch(`https://${creds.shopDomain}/admin/api/2024-10/orders.json?${query.toString()}`, {
    headers: { "X-Shopify-Access-Token": creds.accessToken },
  });
  if (!res.ok) {
    throw new Error(`Shopify returned ${res.status}`);
  }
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

export async function checkOrderStatus(ctx: ToolExecutionContext, rawArgs: unknown): Promise<ToolResult> {
  const parsed = checkOrderStatusSchema.safeParse(rawArgs);
  if (!parsed.success) return { status: "error", message: `Invalid arguments: ${parsed.error.message}` };

  const creds = await getShopifyCredentials(ctx.session.workspaceId);
  if (!creds) {
    return {
      status: "unavailable",
      message:
        "No online store is connected for this business, so order status can't be looked up. Tell the caller you'll have someone follow up on it, and offer to take their order number and a note.",
    };
  }

  const orderNumber = parsed.data.order_number?.trim();
  const email = parsed.data.email?.trim() || ctx.contact?.email || undefined;

  if (!orderNumber && !email) {
    return {
      status: "error",
      message: "Ask the caller for their order number or the email address the order was placed under, then call this again.",
    };
  }

  try {
    const orders = orderNumber
      ? await fetchShopifyOrders(creds, { name: orderNumber.startsWith("#") ? orderNumber : `#${orderNumber}` })
      : await fetchShopifyOrders(creds, { email: email! });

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
