"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Sparkles, Plus, X, Globe, Phone, Search, CheckCircle2, ArrowRight, SkipForward } from "lucide-react";

import { activateAgentTemplateAction, quickSetupConnectWebsiteAction } from "@/app/(app)/agents/actions";
import {
  listWorkspacePhoneNumbersAction,
  searchWorkspaceNumbersAction,
  purchaseAndAssignNumberAction,
  setInboundAgentAction,
  type WorkspacePhoneNumberOption,
} from "@/app/(app)/phone-numbers/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { ShopifyCredentialForm } from "@/components/integrations/shopify-credential-form";
import { getAgentTemplate } from "@/lib/agent-templates";
import type { AvailableNumber } from "@/lib/twilio";

type Step = "details" | "data" | "phone" | "done";
const STEP_ORDER: Step[] = ["details", "data", "phone", "done"];

function emptyState() {
  return {
    companyName: "",
    businessDescription: "",
    extraContext: "",
    websiteUrls: [""],
    numbers: null as WorkspacePhoneNumberOption[] | null,
    areaCode: "",
    searchResults: null as AvailableNumber[] | null,
    assignedPhone: null as string | null,
  };
}

export function QuickSetupDialog({
  templateSlug,
  open,
  onOpenChange,
}: {
  templateSlug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const template = getAgentTemplate(templateSlug);

  const [step, setStep] = useState<Step>("details");
  const [agentId, setAgentId] = useState<string | null>(null);
  const [initial] = useState(emptyState);
  const [companyName, setCompanyName] = useState(initial.companyName);
  const [businessDescription, setBusinessDescription] = useState(initial.businessDescription);
  const [extraContext, setExtraContext] = useState(initial.extraContext);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const [detailsPending, startDetails] = useTransition();

  const [websiteUrls, setWebsiteUrls] = useState<string[]>(initial.websiteUrls);
  const [dataError, setDataError] = useState<string | null>(null);
  const [dataPending, startData] = useTransition();

  const [numbers, setNumbers] = useState<WorkspacePhoneNumberOption[] | null>(initial.numbers);
  const [loadingNumbers, startLoadNumbers] = useTransition();
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [phonePending, startPhone] = useTransition();
  const [areaCode, setAreaCode] = useState(initial.areaCode);
  const [searchResults, setSearchResults] = useState<AvailableNumber[] | null>(initial.searchResults);
  const [searching, startSearch] = useTransition();
  const [buyingNumber, setBuyingNumber] = useState<string | null>(null);
  const [assignedPhone, setAssignedPhone] = useState<string | null>(initial.assignedPhone);

  useEffect(() => {
    if (step === "phone" && numbers === null) {
      startLoadNumbers(async () => {
        const result = await listWorkspacePhoneNumbersAction();
        setNumbers(result.numbers);
      });
    }
  }, [step, numbers]);

  if (!template) return null;
  const Icon = template.icon;

  function resetAndClose(next: boolean) {
    onOpenChange(next);
    if (!next) {
      setStep("details");
      setAgentId(null);
      setCompanyName("");
      setBusinessDescription("");
      setExtraContext("");
      setDetailsError(null);
      setWebsiteUrls([""]);
      setDataError(null);
      setNumbers(null);
      setPhoneError(null);
      setAreaCode("");
      setSearchResults(null);
      setAssignedPhone(null);
    }
  }

  function handleDetailsSubmit() {
    if (!companyName.trim()) {
      setDetailsError("Enter your company name.");
      return;
    }
    if (!businessDescription.trim()) {
      setDetailsError(`Answer: ${template!.setupField.label}`);
      return;
    }
    setDetailsError(null);
    startDetails(async () => {
      const result = await activateAgentTemplateAction({
        templateSlug: template!.slug,
        companyName,
        businessDescription,
        extraContext,
      });
      if (result.error || !result.agentId) {
        setDetailsError(result.error ?? "Something went wrong creating the agent.");
        return;
      }
      setAgentId(result.agentId);
      setStep("data");
    });
  }

  function handleDataContinue() {
    const urls = websiteUrls.map((u) => u.trim()).filter(Boolean);
    if (urls.length === 0 || !agentId) {
      setStep("phone");
      return;
    }
    setDataError(null);
    startData(async () => {
      const result = await quickSetupConnectWebsiteAction(agentId, urls);
      if (result.error) {
        setDataError(result.error);
        return;
      }
      toast.success(result.message ?? "Website content added.");
      setStep("phone");
    });
  }

  function handleAssignExisting(numberId: string, phoneNumber: string) {
    if (!agentId) return;
    setPhoneError(null);
    startPhone(async () => {
      const result = await setInboundAgentAction(numberId, agentId);
      if (result.error) {
        setPhoneError(result.error);
        return;
      }
      setAssignedPhone(phoneNumber);
      setStep("done");
    });
  }

  function handleSearchNumbers() {
    setPhoneError(null);
    startSearch(async () => {
      const result = await searchWorkspaceNumbersAction(areaCode);
      if (result.error) {
        setPhoneError(result.error);
        setSearchResults(null);
        return;
      }
      setSearchResults(result.numbers ?? []);
    });
  }

  function handleBuyAndAssign(number: AvailableNumber) {
    if (!agentId) return;
    setPhoneError(null);
    setBuyingNumber(number.phoneNumber);
    startPhone(async () => {
      const result = await purchaseAndAssignNumberAction(number.phoneNumber, number.friendlyName, agentId);
      setBuyingNumber(null);
      if (result.error) {
        setPhoneError(result.error);
        return;
      }
      setAssignedPhone(number.phoneNumber);
      setStep("done");
    });
  }

  function handleFinish() {
    const finalAgentId = agentId;
    resetAndClose(false);
    if (finalAgentId) router.push(`/agents/${finalAgentId}?activated=1`);
  }

  const stepIndex = STEP_ORDER.indexOf(step);
  const freeNumbers = (numbers ?? []).filter((n) => !n.agentId && n.status === "active");
  const takenNumbers = (numbers ?? []).filter((n) => n.agentId);

  return (
    <Dialog open={open} onOpenChange={resetAndClose}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-white"
              style={{ backgroundImage: `linear-gradient(135deg, ${template.accentColor}, ${template.accentColor}cc)` }}
            >
              <Icon className="size-5" />
            </span>
            <div>
              <DialogTitle>Set up your {template.name}</DialogTitle>
              <DialogDescription>
                {step === "details" && "A couple of quick questions."}
                {step === "data" && "Give it something real to work from (optional)."}
                {step === "phone" && "Put it on a number so it can answer calls."}
                {step === "done" && "It's live."}
              </DialogDescription>
            </div>
          </div>
          {step !== "done" && (
            <p className="text-xs text-muted-foreground">Step {stepIndex + 1} of 3 — no campaign, no leads screen.</p>
          )}
        </DialogHeader>

        {step === "details" && (
          <>
            <div className="grid gap-4">
              {detailsError && (
                <Alert variant="destructive">
                  <AlertDescription>{detailsError}</AlertDescription>
                </Alert>
              )}
              <div className="grid gap-2">
                <Label htmlFor="qs-company-name">Your company name</Label>
                <Input id="qs-company-name" value={companyName} onChange={(e) => setCompanyName(e.target.value)} placeholder="Acme Inc." required />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="qs-business-description">{template.setupField.label}</Label>
                <Textarea
                  id="qs-business-description"
                  value={businessDescription}
                  onChange={(e) => setBusinessDescription(e.target.value)}
                  placeholder={template.setupField.placeholder}
                  rows={3}
                  required
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="qs-extra-context">Anything else it should know? (optional)</Label>
                <Textarea
                  id="qs-extra-context"
                  value={extraContext}
                  onChange={(e) => setExtraContext(e.target.value)}
                  placeholder="Specific things to mention, avoid, or always do differently..."
                  rows={2}
                />
              </div>
            </div>
            <DialogFooter>
              <Button type="button" onClick={handleDetailsSubmit} disabled={detailsPending} style={{ backgroundColor: template.accentColor }}>
                {detailsPending ? <Loader2 className="animate-spin" /> : <ArrowRight />}
                {detailsPending ? "Creating…" : "Continue"}
              </Button>
            </DialogFooter>
          </>
        )}

        {step === "data" && (
          <>
            <div className="grid gap-5">
              {dataError && (
                <Alert variant="destructive">
                  <AlertDescription>{dataError}</AlertDescription>
                </Alert>
              )}

              <div className="grid gap-2">
                <Label className="flex items-center gap-1.5">
                  <Globe className="size-3.5" /> Your website
                </Label>
                <p className="text-xs text-muted-foreground">
                  Pages are fetched and added to this agent&apos;s knowledge base so it can answer real questions.
                </p>
                {websiteUrls.map((url, i) => (
                  <div key={i} className="flex gap-2">
                    <Input
                      value={url}
                      onChange={(e) => setWebsiteUrls((prev) => prev.map((u, j) => (j === i ? e.target.value : u)))}
                      placeholder="https://example.com/faq"
                    />
                    {websiteUrls.length > 1 && (
                      <Button type="button" variant="ghost" size="icon" onClick={() => setWebsiteUrls((prev) => prev.filter((_, j) => j !== i))}>
                        <X className="size-4" />
                      </Button>
                    )}
                  </div>
                ))}
                {websiteUrls.length < 5 && (
                  <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => setWebsiteUrls((prev) => [...prev, ""])}>
                    <Plus className="size-3.5" /> Add another page
                  </Button>
                )}
              </div>

              <div className="grid gap-2 rounded-lg border p-3">
                <Label>Sell online? Connect your store (optional)</Label>
                <p className="text-xs text-muted-foreground">
                  Lets this agent look up real order status and tracking. Applies to your whole workspace — already
                  connected? You can skip this.
                </p>
                <ShopifyCredentialForm isAdmin connectedDomain={null} accessTokenLast4={null} />
              </div>
            </div>
            <DialogFooter className="justify-between sm:justify-between">
              <Button type="button" variant="ghost" onClick={() => setStep("phone")}>
                <SkipForward /> Skip for now
              </Button>
              <Button type="button" onClick={handleDataContinue} disabled={dataPending} style={{ backgroundColor: template.accentColor }}>
                {dataPending ? <Loader2 className="animate-spin" /> : <ArrowRight />}
                {dataPending ? "Adding…" : "Continue"}
              </Button>
            </DialogFooter>
          </>
        )}

        {step === "phone" && (
          <>
            <div className="grid gap-4">
              {phoneError && (
                <Alert variant="destructive">
                  <AlertDescription>{phoneError}</AlertDescription>
                </Alert>
              )}

              {loadingNumbers && (
                <p className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" /> Loading your numbers…
                </p>
              )}

              {!loadingNumbers && freeNumbers.length > 0 && (
                <div className="grid gap-2">
                  <Label>Pick a number for it to answer</Label>
                  <RadioGroup onValueChange={(id) => {
                    const n = freeNumbers.find((x) => x.id === id);
                    if (n) handleAssignExisting(n.id, n.phoneNumber);
                  }}>
                    {freeNumbers.map((n) => (
                      <label key={n.id} className="flex items-center gap-3 rounded-md border px-3 py-2.5 text-sm hover:bg-muted/40">
                        <RadioGroupItem value={n.id} disabled={phonePending} />
                        <Phone className="size-4 text-muted-foreground" />
                        <span className="font-medium">{n.phoneNumber}</span>
                        {n.friendlyName && <span className="text-xs text-muted-foreground">{n.friendlyName}</span>}
                      </label>
                    ))}
                  </RadioGroup>
                </div>
              )}

              {!loadingNumbers && takenNumbers.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  Already in use: {takenNumbers.map((n) => `${n.phoneNumber} (${n.agentName ?? "another agent"})`).join(", ")}
                </p>
              )}

              {!loadingNumbers && (
                <div className="grid gap-2 rounded-lg border p-3">
                  <Label>Or buy a new number</Label>
                  <div className="flex items-end gap-2">
                    <div className="grid gap-1.5">
                      <Label className="text-xs text-muted-foreground">Area code</Label>
                      <Input
                        value={areaCode}
                        onChange={(e) => setAreaCode(e.target.value.replace(/\D/g, "").slice(0, 3))}
                        placeholder="415"
                        className="w-20"
                      />
                    </div>
                    <Button type="button" size="sm" onClick={handleSearchNumbers} disabled={searching || areaCode.length !== 3}>
                      <Search /> {searching ? "Searching…" : "Search"}
                    </Button>
                  </div>
                  {searchResults && searchResults.length === 0 && (
                    <p className="text-sm text-muted-foreground">No numbers found for that area code.</p>
                  )}
                  {searchResults && searchResults.length > 0 && (
                    <ul className="max-h-48 divide-y overflow-y-auto rounded-md border">
                      {searchResults.map((n) => (
                        <li key={n.phoneNumber} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                          <span className="font-medium">{n.phoneNumber}</span>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={phonePending && buyingNumber === n.phoneNumber}
                            onClick={() => handleBuyAndAssign(n)}
                          >
                            {phonePending && buyingNumber === n.phoneNumber ? "Buying…" : "Buy & assign"}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setStep("done")}>
                <SkipForward /> I&apos;ll assign a number later
              </Button>
            </DialogFooter>
          </>
        )}

        {step === "done" && (
          <>
            <div className="flex flex-col items-center gap-3 py-4 text-center">
              <CheckCircle2 className="size-12" style={{ color: template.accentColor }} />
              <p className="text-lg font-semibold">Your {template.name} is live</p>
              <p className="text-sm text-muted-foreground">
                {assignedPhone ? (
                  <>It&apos;s answering calls on {assignedPhone} now.</>
                ) : (
                  <>Assign it a phone number anytime from the agent&apos;s page to start taking calls.</>
                )}
              </p>
            </div>
            <DialogFooter>
              <Button type="button" onClick={handleFinish} style={{ backgroundColor: template.accentColor }}>
                <Sparkles /> Go to agent
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
