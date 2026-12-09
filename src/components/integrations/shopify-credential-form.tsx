"use client";

import { useRef, useState, useTransition } from "react";
import { toast } from "sonner";

import { saveShopifyCredentialsAction, clearWorkspaceCredentialAction } from "@/app/(app)/integrations/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";

export function ShopifyCredentialForm({
  isAdmin,
  connectedDomain,
  accessTokenLast4,
}: {
  isAdmin: boolean;
  connectedDomain: string | null;
  accessTokenLast4: string | null;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [disconnecting, startDisconnecting] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const connected = Boolean(connectedDomain);

  function handleSubmit(formData: FormData) {
    setError(null);
    startTransition(async () => {
      const result = await saveShopifyCredentialsAction({}, formData);
      if (result.error) {
        setError(result.error);
        return;
      }
      toast.success(result.message ?? "Connected.");
      formRef.current?.reset();
    });
  }

  function handleDisconnect() {
    startDisconnecting(async () => {
      const result = await clearWorkspaceCredentialAction("shopify");
      if (result.error) toast.error(result.error);
      else toast.success(result.message ?? "Disconnected.");
    });
  }

  if (!isAdmin) {
    return (
      <p className="text-sm text-muted-foreground">
        {connected
          ? `Connected to ${connectedDomain}. Ask an owner or admin to change it.`
          : "Ask an owner or admin to connect your Shopify store."}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {connected && (
        <div className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
          <span>
            Connected to <span className="font-medium">{connectedDomain}</span>
            {accessTokenLast4 ? ` — token ending ${accessTokenLast4}` : ""}
          </span>
          <Button type="button" variant="ghost" size="sm" disabled={disconnecting} onClick={handleDisconnect}>
            {disconnecting ? "Disconnecting…" : "Disconnect"}
          </Button>
        </div>
      )}
      <form ref={formRef} action={handleSubmit} className="grid gap-3">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="grid gap-2">
          <Label htmlFor="shopify_shop_domain">Shop domain</Label>
          <Input
            id="shopify_shop_domain"
            name="shop_domain"
            placeholder={connected ? "Enter a new value to replace it" : "your-store.myshopify.com"}
            autoComplete="off"
          />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="shopify_access_token">Admin API access token</Label>
          <Input
            id="shopify_access_token"
            name="access_token"
            type="password"
            placeholder={connected ? "Enter a new value to replace it" : "shpat_..."}
            autoComplete="off"
          />
          <p className="text-xs text-muted-foreground">
            From a custom app in Shopify admin (Settings → Apps → Develop apps) with{" "}
            <code>read_orders</code> access.
          </p>
        </div>
        <Button type="submit" size="sm" disabled={pending} className="w-fit">
          {pending ? "Connecting…" : connected ? "Update connection" : "Connect store"}
        </Button>
      </form>
    </div>
  );
}
