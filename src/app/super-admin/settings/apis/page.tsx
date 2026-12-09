import type { Metadata } from "next";

import { requireSuperAdmin } from "@/lib/auth";
import { createServiceRoleClient } from "@/lib/supabase/service-role";
import { PageHeader } from "@/components/shared/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CredentialForm } from "@/components/super-admin/credential-form";
import { TestConnectionButton } from "@/components/super-admin/test-connection-button";
import { SystemToggleSetting } from "@/components/super-admin/system-toggle-setting";
import { JsonSettingsForm } from "@/components/super-admin/json-settings-form";
import { FeatureFlagToggle } from "@/components/super-admin/feature-flag-toggle";
import { PricingRow } from "@/components/super-admin/pricing-row";
import {
  testOpenAiConnectionAction,
  testTwilioConnectionAction,
  testAnthropicConnectionAction,
  testElevenLabsConnectionAction,
  testVapiConnectionAction,
} from "@/app/super-admin/settings/actions";
import type { Json } from "@/lib/supabase/database.types";

export const metadata: Metadata = { title: "Super Admin | Settings · APIs" };

function asRecord(value: Json | undefined): Record<string, unknown> {
  return (value as Record<string, unknown> | undefined) ?? {};
}

export default async function SuperAdminSettingsApisPage() {
  // Defense in depth: this page reads via the service-role client (it needs
  // to see platform-scope integration_credentials, which RLS restricts to
  // super_admin anyway, but the service-role key bypasses RLS entirely) -
  // so it re-checks authorization itself rather than relying solely on the
  // layout's requireSuperAdmin() call.
  await requireSuperAdmin();
  const db = createServiceRoleClient();

  const [{ data: credentials }, { data: settings }, { data: flags }, { data: pricing }] = await Promise.all([
    db.from("integration_credentials").select("provider, key_name, last4").eq("scope", "platform").is("workspace_id", null),
    db.from("system_settings").select("key, value"),
    db.from("feature_flags").select("*").order("key"),
    db.from("pricing_settings").select("*").order("provider"),
  ]);

  const credMap = new Map((credentials ?? []).map((c) => [`${c.provider}:${c.key_name}`, c.last4]));
  const settingsMap = new Map((settings ?? []).map((s) => [s.key, s.value]));

  const registrationEnabled = settingsMap.get("registration_enabled") === true || settingsMap.get("registration_enabled") === "true";
  const maintenanceMode = settingsMap.get("maintenance_mode") === true || settingsMap.get("maintenance_mode") === "true";

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Settings → APIs"
        description="Platform-wide API credentials, system configuration, feature flags, and pricing."
      />

      <Tabs defaultValue="credentials">
        <TabsList>
          <TabsTrigger value="credentials">API Credentials</TabsTrigger>
          <TabsTrigger value="system">System</TabsTrigger>
          <TabsTrigger value="flags">Feature Flags</TabsTrigger>
          <TabsTrigger value="pricing">Pricing</TabsTrigger>
        </TabsList>

        <TabsContent value="credentials" className="mt-4 flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">OpenAI</CardTitle>
              <CardDescription>Used for Realtime voice, post-call analysis, and knowledge base embeddings.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <CredentialForm
                provider="openai"
                keyName="api_key"
                label="API Key"
                placeholder="sk-..."
                currentLast4={credMap.get("openai:api_key") ?? null}
                envFallbackConfigured={Boolean(process.env.OPENAI_API_KEY)}
              />
              <TestConnectionButton label="Validate OpenAI connection" action={testOpenAiConnectionAction} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Twilio</CardTitle>
              <CardDescription>Used for outbound calling, recordings, and Media Streams.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <CredentialForm
                provider="twilio"
                keyName="account_sid"
                label="Account SID"
                placeholder="ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                currentLast4={credMap.get("twilio:account_sid") ?? null}
                envFallbackConfigured={Boolean(process.env.TWILIO_ACCOUNT_SID)}
              />
              <CredentialForm
                provider="twilio"
                keyName="auth_token"
                label="Auth Token"
                placeholder="Your Twilio auth token"
                currentLast4={credMap.get("twilio:auth_token") ?? null}
                envFallbackConfigured={Boolean(process.env.TWILIO_AUTH_TOKEN)}
              />
              <TestConnectionButton label="Validate Twilio connection" action={testTwilioConnectionAction} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Anthropic (Claude)</CardTitle>
              <CardDescription>Used to qualify Lead Discovery leads against evidence. Separate from the OpenAI key above.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <CredentialForm
                provider="anthropic"
                keyName="api_key"
                label="API Key"
                placeholder="sk-ant-..."
                currentLast4={credMap.get("anthropic:api_key") ?? null}
                envFallbackConfigured={Boolean(process.env.ANTHROPIC_API_KEY)}
              />
              <TestConnectionButton label="Validate Anthropic connection" action={testAnthropicConnectionAction} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">ElevenLabs</CardTitle>
              <CardDescription>
                Alternate voice/conversation engine agents can use instead of OpenAI Realtime - set a key here, then pick
                &quot;ElevenLabs&quot; as the voice provider when creating or editing an agent.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <CredentialForm
                provider="elevenlabs"
                keyName="api_key"
                label="API Key"
                placeholder="sk_..."
                currentLast4={credMap.get("elevenlabs:api_key") ?? null}
                envFallbackConfigured={Boolean(process.env.ELEVENLABS_API_KEY)}
              />
              <TestConnectionButton label="Validate ElevenLabs connection" action={testElevenLabsConnectionAction} />
              <CredentialForm
                provider="elevenlabs"
                keyName="webhook_secret"
                label="Post-call webhook HMAC secret"
                placeholder="whsec_..."
                currentLast4={credMap.get("elevenlabs:webhook_secret") ?? null}
                envFallbackConfigured={Boolean(process.env.ELEVENLABS_WEBHOOK_SECRET)}
              />
              <p className="text-xs text-muted-foreground">
                Enable a &quot;Transcription&quot; post-call webhook for your workspace at{" "}
                <code className="text-xs">elevenlabs.io/app/agents/settings</code>, pointing it at{" "}
                <code className="text-xs">{(process.env.NEXT_PUBLIC_APP_URL ?? "").replace(/\/$/, "")}/api/webhooks/elevenlabs/post-call</code>
                . Paste the shared secret it gives you above so call transcripts/summaries sync back here.
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Vapi</CardTitle>
              <CardDescription>
                A third voice/conversation engine, billed through this one key (no separate OpenAI/Gemini
                subscription needed) - set a key here, then pick &quot;Vapi&quot; as the voice provider when creating
                or editing an agent. Defaults to GPT-4o mini; model/voice can be made configurable per-agent later.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <CredentialForm
                provider="vapi"
                keyName="api_key"
                label="Private API Key"
                placeholder="..."
                currentLast4={credMap.get("vapi:api_key") ?? null}
                envFallbackConfigured={Boolean(process.env.VAPI_API_KEY)}
              />
              <TestConnectionButton label="Validate Vapi connection" action={testVapiConnectionAction} />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Lead Discovery sources</CardTitle>
              <CardDescription>
                Each source is labeled &quot;Needs API key&quot; in Discover until its key is set here - never shown as live
                without one. See <code className="text-xs">/super-admin/discovery</code> for connection status and job
                monitoring.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <CredentialForm
                provider="google_places"
                keyName="api_key"
                label="Google Places API Key"
                placeholder="AIza..."
                currentLast4={credMap.get("google_places:api_key") ?? null}
                envFallbackConfigured={false}
              />
              <CredentialForm
                provider="hunter_io"
                keyName="api_key"
                label="Hunter.io API Key"
                placeholder="..."
                currentLast4={credMap.get("hunter_io:api_key") ?? null}
                envFallbackConfigured={false}
              />
              <CredentialForm
                provider="job_postings"
                keyName="api_key"
                label="Job postings provider API Key"
                placeholder="..."
                currentLast4={credMap.get("job_postings:api_key") ?? null}
                envFallbackConfigured={false}
              />
              <CredentialForm
                provider="news_funding"
                keyName="api_key"
                label="News & funding provider API Key"
                placeholder="..."
                currentLast4={credMap.get("news_funding:api_key") ?? null}
                envFallbackConfigured={false}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Google Calendar</CardTitle>
              <CardDescription>
                OAuth client credentials for appointment booking. Configured via <code className="text-xs">GOOGLE_CLIENT_ID</code>/
                <code className="text-xs">GOOGLE_CLIENT_SECRET</code> environment variables — database storage for these isn&apos;t
                needed since they identify the OAuth app itself, not a per-workspace secret.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-muted-foreground">
                {process.env.GOOGLE_CLIENT_ID ? "Configured via environment variables." : "Not configured."}
              </p>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="system" className="mt-4 flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Platform controls</CardTitle>
            </CardHeader>
            <CardContent>
              <SystemToggleSetting
                settingKey="registration_enabled"
                label="Registration enabled"
                description="Allow new users to sign up."
                value={registrationEnabled}
              />
              <SystemToggleSetting
                settingKey="maintenance_mode"
                label="Maintenance mode"
                description="Show a maintenance notice platform-wide (enforcement point ships alongside this flag)."
                value={maintenanceMode}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Default workspace limits</CardTitle>
              <CardDescription>Applied to new workspaces on signup.</CardDescription>
            </CardHeader>
            <CardContent>
              <JsonSettingsForm
                settingKey="default_limits"
                value={asRecord(settingsMap.get("default_limits"))}
                fields={[
                  { key: "agents", label: "Agents", type: "number" },
                  { key: "campaigns", label: "Campaigns", type: "number" },
                  { key: "contacts", label: "Contacts", type: "number" },
                  { key: "concurrent_calls", label: "Concurrent calls", type: "number" },
                  { key: "monthly_minutes", label: "Monthly minutes", type: "number" },
                ]}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">OpenAI defaults</CardTitle>
            </CardHeader>
            <CardContent>
              <JsonSettingsForm
                settingKey="openai_defaults"
                value={asRecord(settingsMap.get("openai_defaults"))}
                fields={[
                  { key: "realtime_model", label: "Realtime model" },
                  { key: "fallback_model", label: "Fallback model" },
                  { key: "voice", label: "Default voice" },
                ]}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Twilio defaults</CardTitle>
            </CardHeader>
            <CardContent>
              <JsonSettingsForm
                settingKey="twilio_defaults"
                value={asRecord(settingsMap.get("twilio_defaults"))}
                fields={[
                  { key: "webhook_base_url", label: "Webhook base URL" },
                  { key: "media_stream_base_url", label: "Media Stream base URL" },
                ]}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Lead Discovery limits</CardTitle>
              <CardDescription>Applied to new workspaces. Enforced by discovery actions when set above zero.</CardDescription>
            </CardHeader>
            <CardContent>
              <JsonSettingsForm
                settingKey="discovery_defaults"
                value={asRecord(settingsMap.get("discovery_defaults"))}
                fields={[
                  { key: "monthly_jobs_limit", label: "Discovery jobs / month (0 = unlimited)", type: "number" },
                  { key: "monthly_leads_limit", label: "New leads / month (0 = unlimited)", type: "number" },
                ]}
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="flags" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Feature flags</CardTitle>
              <CardDescription>Global switches. Per-plan overrides can build on top of these later.</CardDescription>
            </CardHeader>
            <CardContent>
              {(flags ?? []).map((flag) => (
                <FeatureFlagToggle key={flag.key} flagKey={flag.key} description={flag.description} enabled={flag.enabled} />
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="pricing" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Provider pricing</CardTitle>
              <CardDescription>
                Used to estimate cost in usage_records (see /super-admin for platform-wide cost). Values are USD.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Provider</TableHead>
                    <TableHead>Unit</TableHead>
                    <TableHead>Cost</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(pricing ?? []).map((row) => (
                    <PricingRow key={`${row.provider}:${row.unit}`} provider={row.provider} unit={row.unit} unitCostMicros={row.unit_cost_micros} />
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
