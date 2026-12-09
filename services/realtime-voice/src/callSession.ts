import type WebSocket from "ws";

import { db } from "./db.js";
import { config } from "./config.js";
import { OpenAIRealtimeSession } from "./openaiRealtime.js";
import { executeTool } from "./tools/index.js";
import { buildSystemInstructions, buildOpeningGreeting, maxOutputTokensForAgent } from "./promptBuilder.js";
import { runPostCallAnalysis } from "./postCallAnalysis.js";
import type { AgentRecord, CallSessionState, ContactRecord } from "./types.js";

export interface TwilioStartMessage {
  event: "start";
  start: { streamSid: string; callSid: string; customParameters?: Record<string, string> };
}
interface TwilioMediaMessage {
  event: "media";
  media: { payload: string };
}
interface TwilioStopMessage {
  event: "stop";
}
type TwilioMessage = TwilioStartMessage | TwilioMediaMessage | TwilioStopMessage | { event: string; [k: string]: unknown };

const DEFAULT_MAX_CALL_MS = 15 * 60 * 1000;

export class CallSession {
  private twilioWs: WebSocket;
  private openai = new OpenAIRealtimeSession();
  private state: CallSessionState;
  private agent: AgentRecord;
  private contact: ContactRecord | null;
  private finalized = false;
  private maxDurationTimer: NodeJS.Timeout | null = null;
  // TEMPORARY diagnostic state for the "voice drops/misses words after
  // about a minute" report - see the gap checks in handleTwilioMessage and
  // the audioDelta handler below. Remove once the root cause is found.
  private lastInboundMediaAt: number | null = null;
  private lastOutboundDeltaAt: number | null = null;
  private maxInboundGapMs = 0;
  private maxOutboundGapMs = 0;
  private inboundFrameCount = 0;
  private outboundFrameCount = 0;
  // State for suppressing echo/noise-triggered "phantom" turns - see
  // speechStarted/speechStopped below.
  private speechStartedAt: number | null = null;
  private lastAudioDoneAt: number | null = null;

  private constructor(twilioWs: WebSocket, state: CallSessionState, agent: AgentRecord, contact: ContactRecord | null) {
    this.twilioWs = twilioWs;
    this.state = state;
    this.agent = agent;
    this.contact = contact;
  }

  static async start(
    twilioWs: WebSocket,
    callId: string,
    start: { streamSid: string; callSid: string }
  ): Promise<CallSession | null> {
    const { data: call } = await db.from("calls").select("*").eq("id", callId).maybeSingle();
    if (!call) {
      console.error(`[call ${callId}] no matching calls row, refusing connection`);
      return null;
    }

    let agent: AgentRecord | null = null;
    if (call.agent_id) {
      const { data } = await db.from("agents").select("*").eq("id", call.agent_id).maybeSingle();
      agent = data as AgentRecord | null;
    }
    if (!agent) {
      console.error(`[call ${callId}] no agent configured, refusing connection`);
      return null;
    }

    let contact: ContactRecord | null = null;
    if (call.contact_id) {
      const { data } = await db.from("contacts").select("*").eq("id", call.contact_id).maybeSingle();
      contact = data as ContactRecord | null;
    }

    const state: CallSessionState = {
      callId,
      workspaceId: call.workspace_id,
      agentId: call.agent_id,
      campaignId: call.campaign_id,
      contactId: call.contact_id,
      twilioCallSid: start.callSid,
      twilioStreamSid: start.streamSid,
      openaiSessionId: null,
      callStartedAt: Date.now(),
      currentTurn: 0,
      agentSpeaking: false,
      callerSpeaking: false,
      toolState: {},
      appointmentState: {},
      transcriptTurn: 0,
      outcome: null,
      ended: false,
      currentTurnLatency: {},
    };

    const session = new CallSession(twilioWs, state, agent, contact);
    await session.init();
    return session;
  }

  private async init() {
    this.wireTwilioEvents();
    this.wireOpenAIEvents();

    await db
      .from("calls")
      .update({
        status: "in_progress",
        twilio_call_sid: this.state.twilioCallSid,
        twilio_stream_sid: this.state.twilioStreamSid,
        started_at: new Date().toISOString(),
        answered_at: new Date().toISOString(),
      })
      .eq("id", this.state.callId);

    await this.openai.connect({
      instructions: buildSystemInstructions(this.agent, this.contact),
      voice: this.agent.voice || config.defaultVoice,
      toolsEnabled: true,
      maxOutputTokens: maxOutputTokensForAgent(this.agent),
      interruptOnSpeech: this.agent.interruptions_enabled,
    });

    const greeting = buildOpeningGreeting(this.agent, this.contact);
    if (greeting) {
      this.openai.sendGreeting(greeting);
    } else {
      this.openai.createResponse();
    }

    const maxMs = (this.agent.max_call_duration_seconds || DEFAULT_MAX_CALL_MS / 1000) * 1000;
    this.maxDurationTimer = setTimeout(() => {
      this.finalize("max_duration_reached");
    }, maxMs);
  }

  private wireTwilioEvents() {
    this.twilioWs.on("message", (raw) => this.handleTwilioMessage(raw));
    this.twilioWs.on("close", () => this.finalize(this.state.outcome ?? "caller_hung_up"));
    this.twilioWs.on("error", (err) => this.logEvent("twilio_socket_error", { message: err.message }));
  }

  private async handleTwilioMessage(raw: WebSocket.RawData) {
    let message: TwilioMessage;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }

    switch (message.event) {
      // No "start" case: Twilio sends exactly one "start" event per stream
      // connection, and it's already consumed in index.ts to resolve callId
      // (via its customParameters) before this session even exists.
      case "media": {
        // TEMPORARY: Twilio sends a media frame every ~20ms regardless of
        // who's talking, so a gap here (vs. in the outbound OpenAI->Twilio
        // delta stream) tells apart a Twilio->us problem from an OpenAI
        // output or Twilio-playback problem. See the matching check on
        // outbound audioDelta below. Remove once the voice-drop report is
        // resolved.
        const now = Date.now();
        this.inboundFrameCount += 1;
        if (this.lastInboundMediaAt !== null) {
          const gapMs = now - this.lastInboundMediaAt;
          if (gapMs > this.maxInboundGapMs) this.maxInboundGapMs = gapMs;
          if (gapMs > 100) {
            this.logEvent("inbound_audio_gap", { gapMs, msSinceCallStart: now - this.state.callStartedAt });
          }
        }
        this.lastInboundMediaAt = now;

        const payload = (message as TwilioMediaMessage).media.payload;
        this.openai.appendAudio(payload);
        break;
      }
      case "stop":
        this.finalize(this.state.outcome ?? "completed");
        break;
      default:
        break;
    }
  }

  private sendTwilioMedia(base64Audio: string) {
    if (!this.state.twilioStreamSid) return;
    this.twilioWs.send(
      JSON.stringify({ event: "media", streamSid: this.state.twilioStreamSid, media: { payload: base64Audio } })
    );
  }

  private sendTwilioClear() {
    if (!this.state.twilioStreamSid) return;
    this.twilioWs.send(JSON.stringify({ event: "clear", streamSid: this.state.twilioStreamSid }));
  }

  private wireOpenAIEvents() {
    this.openai.on("sessionCreated", (id: string) => {
      console.log(`[call ${this.state.callId}] OpenAI realtime session created: ${id}`);
      this.state.openaiSessionId = id;
      db.from("calls").update({ openai_session_id: id }).eq("id", this.state.callId).then(() => {});
    });

    this.openai.on("speechStarted", () => {
      this.state.callerSpeaking = true;
      this.speechStartedAt = Date.now();
      if (this.state.agentSpeaking && this.agent.interruptions_enabled) {
        // Barge-in: stop the model and flush whatever audio Twilio has queued.
        // TEMPORARY diagnostic logging - live reports of the agent's voice
        // "dropping mid-sentence" could be this firing on the agent's own
        // echo/background noise rather than real caller speech (this exact
        // false-positive class of bug has hit this codebase before - see the
        // VAD threshold/noise_reduction history in openaiRealtime.ts). No
        // per-event audio-pipeline logging has existed until now, so there
        // was no way to tell a false trigger from genuine barge-in after the
        // fact. Remove once the current report is resolved.
        this.logEvent("barge_in", { turn: this.state.currentTurn, msSinceCallStart: Date.now() - this.state.callStartedAt });
        this.openai.cancelResponse();
        this.sendTwilioClear();
        this.state.agentSpeaking = false;
      }
    });

    this.openai.on("speechStopped", () => {
      this.state.callerSpeaking = false;
      const now = Date.now();
      this.state.currentTurnLatency.callerSpeechEndedAt = now;

      // Server-side VAD (turn_detection.create_response, left at its
      // default of true) auto-generates a response for every detected
      // speech_started->speech_stopped cycle, including ones that aren't
      // real caller speech at all - a brief echo of the agent's own voice
      // bleeding back through the line, or line noise, right after it
      // finishes talking. That produces a real but UNPROMPTED model
      // response with no actual caller input behind it, which the model
      // fills with a plausible-sounding continuation or repeated question -
      // live report confirmed this exact pattern (repeated/back-to-back
      // agent turns, caller said "you're answering your own question"),
      // and three call_events-logged barge_in checks across multiple test
      // calls ruled out genuine mid-speech self-interruption as the cause,
      // meaning this is happening *between* turns instead, which the
      // barge-in logic above never sees (agentSpeaking is already false by
      // then, nothing to interrupt). A short burst (caller "speech" under
      // 300ms) arriving soon after the agent stopped (within 1.5s) is far
      // more consistent with echo/noise than a real reply - genuine replies
      // essentially never land in that exact window. Cancel the response
      // before it plays rather than letting the model invent one from
      // nothing. Logged either way so this can be verified against real
      // call data instead of assumed.
      const speechDurationMs = this.speechStartedAt !== null ? now - this.speechStartedAt : null;
      const msSinceAgentStopped = this.lastAudioDoneAt !== null ? now - this.lastAudioDoneAt : null;
      const looksLikeEcho =
        speechDurationMs !== null && speechDurationMs < 300 &&
        msSinceAgentStopped !== null && msSinceAgentStopped < 1500;

      if (looksLikeEcho) {
        this.logEvent("suppressed_phantom_turn", {
          speechDurationMs,
          msSinceAgentStopped,
          msSinceCallStart: now - this.state.callStartedAt,
        });
        // Mirrors the barge-in cleanup below: cancel before the model's
        // response plays, and flush anything Twilio already queued in case
        // a sliver of audio went out before the cancel took effect.
        this.openai.cancelResponse();
        this.sendTwilioClear();
        this.state.agentSpeaking = false;
      }
      this.speechStartedAt = null;
    });

    this.openai.on("firstAudioDelta", () => {
      this.state.agentSpeaking = true;
      this.lastOutboundDeltaAt = Date.now();
      if (this.state.currentTurnLatency.callerSpeechEndedAt) {
        this.state.currentTurnLatency.firstAudioAt = Date.now();
      }
    });

    this.openai.on("audioDelta", (base64: string) => {
      // TEMPORARY: a gap here, inside a single agent turn (between
      // firstAudioDelta and audioDone), while the matching inbound check
      // above stays clean, would point at OpenAI's own output stream or the
      // Railway<->OpenAI leg rather than Twilio<->Railway. See that check's
      // comment. Remove once the voice-drop report is resolved.
      const now = Date.now();
      this.outboundFrameCount += 1;
      if (this.lastOutboundDeltaAt !== null) {
        const gapMs = now - this.lastOutboundDeltaAt;
        if (gapMs > this.maxOutboundGapMs) this.maxOutboundGapMs = gapMs;
        if (gapMs > 100) {
          this.logEvent("outbound_audio_gap", { gapMs, turn: this.state.currentTurn, msSinceCallStart: now - this.state.callStartedAt });
        }
      }
      this.lastOutboundDeltaAt = now;

      this.sendTwilioMedia(base64);
    });

    this.openai.on("audioDone", () => {
      this.lastOutboundDeltaAt = null;
      this.lastAudioDoneAt = Date.now();
      this.state.agentSpeaking = false;
      this.flushTurnLatency();
    });

    this.openai.on("callerTranscript", (text: string) => {
      if (!text) return;
      void this.writeTranscript("caller", text);
    });

    this.openai.on("agentTranscript", (text: string) => {
      if (!text) return;
      void this.writeTranscript("agent", text);
    });

    this.openai.on("functionCall", async ({ callId, name, args }: { callId: string; name: string; args: unknown }) => {
      this.state.currentTurnLatency.toolStartedAt = Date.now();
      const result = await executeTool({ session: this.state, agent: this.agent, contact: this.contact }, name, args);
      this.state.currentTurnLatency.toolEndedAt = Date.now();
      this.openai.sendFunctionCallOutput(callId, result);

      if (name === "end_call" && this.state.ended) {
        this.scheduleCallEnd();
      }
    });

    this.openai.on("usage", (usage: Record<string, unknown>) => {
      // Persisted per response rather than accumulated in memory so a crash
      // never loses usage data already billed by OpenAI; the usage rollup
      // (src/lib/pricing.ts + /api/cron/rollup-usage in the Next app) sums
      // these call_events rows per workspace/day.
      this.logEvent("openai_usage", usage);
    });

    this.openai.on("error", (err: unknown) => {
      console.error(`[call ${this.state.callId}] OpenAI realtime error:`, err);
      this.logEvent("openai_error", { error: err });
    });

    this.openai.on("close", (code?: number, reason?: string) => {
      console.log(`[call ${this.state.callId}] OpenAI realtime socket closed (code=${code}, reason=${reason || "none"})`);
      this.logEvent("openai_close", { code, reason });
      if (!this.finalized) this.finalize(this.state.outcome ?? "error");
    });
  }

  private async writeTranscript(speaker: "caller" | "agent", message: string) {
    this.state.transcriptTurn += 1;
    await db.from("call_transcripts").insert({
      call_id: this.state.callId,
      workspace_id: this.state.workspaceId,
      turn_number: this.state.transcriptTurn,
      speaker,
      message,
    });
  }

  private flushTurnLatency() {
    const l = this.state.currentTurnLatency;
    if (!l.callerSpeechEndedAt) return;
    this.state.currentTurn += 1;

    const firstAudioLatencyMs = l.firstAudioAt ? l.firstAudioAt - l.callerSpeechEndedAt : null;
    const toolLatencyMs = l.toolStartedAt && l.toolEndedAt ? l.toolEndedAt - l.toolStartedAt : null;
    const totalTurnLatencyMs = firstAudioLatencyMs !== null ? firstAudioLatencyMs + (toolLatencyMs ?? 0) : null;

    void db.from("call_turns").insert({
      call_id: this.state.callId,
      turn_number: this.state.currentTurn,
      speaker: "agent",
      caller_speech_ended_at: new Date(l.callerSpeechEndedAt).toISOString(),
      first_audio_latency_ms: firstAudioLatencyMs,
      tool_latency_ms: toolLatencyMs,
      total_turn_latency_ms: totalTurnLatencyMs,
    });

    this.state.currentTurnLatency = {};
  }

  private logEvent(eventType: string, payload: Record<string, unknown>) {
    // TEMPORARY: audit found that call_events has NEVER recorded a single
    // row from this method, for any call, since this service was first
    // built - not just the recent diagnostic event types, but the original
    // openai_close/openai_error/openai_usage ones too, which fire
    // unconditionally on every call. A structurally identical fire-and-
    // forget insert elsewhere in this file (flushTurnLatency's call_turns
    // insert) works fine, and manually inserting the exact same row shape
    // via SQL also works, which rules out the table/RLS/client itself -
    // something about this specific call site silently fails or never
    // fires. Logging the outcome directly is the only way to see which,
    // since the previous fire-and-forget version swallowed everything.
    // Remove once the root cause is confirmed and fixed.
    db.from("call_events")
      .insert({
        call_id: this.state.callId,
        workspace_id: this.state.workspaceId,
        event_type: eventType,
        payload,
      })
      .then(
        ({ error }) => {
          if (error) {
            console.error(`[call ${this.state.callId}] call_events insert FAILED for ${eventType}:`, error.message, error.details, error.hint);
          } else {
            console.log(`[call ${this.state.callId}] call_events insert OK for ${eventType}`);
          }
        },
        (err) => {
          console.error(`[call ${this.state.callId}] call_events insert THREW for ${eventType}:`, err instanceof Error ? err.message : err);
        }
      );
  }

  /**
   * Ends the call only once the agent's current response has actually
   * finished sending, plus a fixed drain buffer - Twilio plays audio out
   * over the real phone line in real time, but pushing those bytes to its
   * websocket happens in a near-instant burst, so closing the connection
   * the moment we're done *sending* can still cut off the last second or
   * so of audio Twilio hasn't played yet. If the farewell is still being
   * sent when end_call fires, wait for it to finish first instead of
   * racing it.
   */
  private scheduleCallEnd() {
    const DRAIN_MS = 1500;
    const endNow = () => setTimeout(() => this.finalize(this.state.outcome ?? "completed"), DRAIN_MS);
    if (this.state.agentSpeaking) {
      this.openai.once("audioDone", endNow);
    } else {
      endNow();
    }
  }

  private async finalize(outcome: string) {
    if (this.finalized) return;
    this.finalized = true;
    if (this.maxDurationTimer) clearTimeout(this.maxDurationTimer);

    const durationSeconds = Math.round((Date.now() - this.state.callStartedAt) / 1000);

    // TEMPORARY: unconditional summary for the voice-drop diagnostic, even
    // when nothing crossed the per-event threshold above - the actual max
    // gap size and frame counts on each leg are useful either way. Remove
    // once the root cause is found.
    this.logEvent("audio_pipeline_summary", {
      durationSeconds,
      maxInboundGapMs: this.maxInboundGapMs,
      maxOutboundGapMs: this.maxOutboundGapMs,
      inboundFrameCount: this.inboundFrameCount,
      outboundFrameCount: this.outboundFrameCount,
    });

    try {
      this.openai.close();
    } catch {
      // already closed
    }
    try {
      this.twilioWs.close();
    } catch {
      // already closed
    }

    await db
      .from("calls")
      .update({
        status: "completed",
        outcome,
        duration_seconds: durationSeconds,
        ended_at: new Date().toISOString(),
      })
      .eq("id", this.state.callId);

    if (this.state.contactId) {
      await db.from("contacts").update({ last_called_at: new Date().toISOString() }).eq("id", this.state.contactId);
    }

    // Fire-and-forget: never let analysis latency delay tearing the call
    // down, and never let it throw back into this handler.
    void runPostCallAnalysis(this.state.callId);
  }
}
