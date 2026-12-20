/**
 * The vocabulary of one agent turn.
 *
 * These are OpenAI's wire shapes, deliberately — `packages/antigravity` speaks
 * the same ones (`ChatCompletionRequest`, `ChatMessage`, `OpenAIToolCall`), so
 * the API layer hands its messages straight to the loop and back with no
 * conversion step. They are declared here rather than imported because this
 * package must stay pure: the transport carries an OAuth client, a fetch and a
 * per-account queue, and none of that belongs in something whose whole purpose
 * is to be testable without them.
 */

/** A message in the transcript. `tool` answers a call by its id. */
export interface AgentMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  /** On a `tool` message, the name of the tool that produced it. */
  name?: string;
  /** On a `tool` message, the call it answers. */
  tool_call_id?: string;
  /** On an `assistant` message, what the model asked for. */
  tool_calls?: AgentToolCall[];
}

/**
 * One call the model asked for, in OpenAI's nested shape.
 *
 * Nested rather than flattened so a stored transcript, the transport's
 * `OpenAIToolCall` and this are the same object — the loop hands messages
 * straight to the provider and straight to the database with no conversion
 * step, and a conversion at either boundary is somewhere a call's id can be
 * lost.
 *
 * `arguments` is the raw JSON *string* the model produced, not a parsed
 * object. Keeping it unparsed to this point matters: a model that emits
 * malformed JSON must be answerable with "that was not valid JSON" rather than
 * crashing the turn, and the string is what goes back into the transcript
 * verbatim.
 */
export interface AgentToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  /**
   * The provider's signature for the thinking behind this call, when it sends
   * one.
   *
   * Opaque here — the loop never reads it — but it must survive the round trip
   * through this package and into the stored transcript, because Gemini 3
   * refuses a function call handed back without it. That is the same reason
   * this shape matches `OpenAIToolCall` exactly: a conversion at either
   * boundary is somewhere a field silently goes missing, and this one did.
   */
  thoughtSignature?: string;
}

/**
 * A tool as the model sees it.
 *
 * `parameters` is JSON Schema — for the lab's meta-tools that is a hand-written
 * schema, and it is deliberately not a tool manifest: Nova reads manifests as
 * data through `describe_tool` rather than being handed fifty of them
 * (docs/adr/0037).
 */
export interface AgentTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * Whether invoking this spends quota or publishes something.
   *
   * The gate is here rather than in the prompt because a model can be talked
   * out of a prompt. A spending tool is never invoked without `confirm`
   * answering true, whatever the model believes it was told.
   */
  spends?: boolean;
}

/** What the transport yields, frame by frame, as one completion streams. */
export type AgentFrame =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool_calls'; calls: AgentToolCall[] }
  | { type: 'finish'; reason: string | null };

/**
 * What the loop reports as it runs.
 *
 * `assistant_message` and `tool_message` exist so the caller can persist a
 * transcript without reconstructing one from deltas — the reconstruction is
 * where a truncated turn and a complete one stop being distinguishable.
 */
export type AgentEvent =
  | { type: 'delta'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'tool_start'; callId: string; name: string; args: unknown }
  | { type: 'tool_end'; callId: string; name: string; ok: boolean; result: unknown }
  | { type: 'declined'; callId: string; name: string }
  | { type: 'message'; message: AgentMessage }
  | { type: 'done'; status: AgentStatus };

/**
 * How a turn ended.
 *
 * `max_iterations` is not `complete`: the model was still working, and telling
 * the operator it finished would hide a loop that never converged.
 */
export type AgentStatus = 'complete' | 'stopped' | 'max_iterations';

export interface AgentDeps {
  /** One completion. Throwing is fine — the caller classifies it. */
  chat(
    messages: AgentMessage[],
    tools: AgentTool[],
    signal: AbortSignal,
  ): Promise<AsyncIterable<AgentFrame>>;

  /**
   * Run one tool. A rejection becomes an answer to the model, never a crash.
   *
   * `callId` is passed because a tool may need to put something to the operator
   * and wait — the loop stays unaware of which tools do that, and of what they
   * ask, but a gate has to be keyed on something and the call is what it
   * belongs to.
   */
  invoke(name: string, args: unknown, signal: AbortSignal, callId: string): Promise<unknown>;

  /** Asked only for a tool marked `spends`. */
  confirm(call: { callId: string; name: string; args: unknown }): Promise<boolean>;

  /**
   * Completes a call's arguments before it is confirmed and run.
   *
   * Runs ahead of `confirm` so the operator approves the arguments that will
   * actually be used — a credential the lab filled in, or a value they picked
   * from a list — rather than the model's first draft. An `error` is answered
   * to the model, like every other failure here. Optional: without it the
   * model's arguments go through as written.
   */
  prepare?(call: {
    callId: string;
    name: string;
    args: unknown;
    signal: AbortSignal;
  }): Promise<{ args: unknown } | { error: string }>;
}

export interface AgentOptions {
  /**
   * How many times the model may be asked before the turn is cut short.
   *
   * Eight is enough for find → describe → propose → repair → run and some
   * slack. The cap exists because a model that calls the same read-only tool
   * forever costs nothing per call and would never stop on its own.
   */
  maxIterations?: number;
  signal?: AbortSignal;
}
