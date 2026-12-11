import { query } from "@anthropic-ai/claude-agent-sdk";
import { logEvent } from "./event-log.js";

const SYSTEM_PROMPT = `You are a helpful AI assistant. You can help users with a wide variety of tasks including:
- Answering questions
- Writing and editing text
- Coding and debugging
- Analysis and research
- Creative tasks

Be concise but thorough in your responses.`;

type UserMessage = {
  type: "user";
  message: { role: "user"; content: string };
};

// Simple async queue - messages go in via push(), come out via async iteration
export class MessageQueue {
  private messages: UserMessage[] = [];
  private waiting: ((msg: UserMessage | null) => void) | null = null;
  private closed = false;

  push(content: string) {
    const msg: UserMessage = {
      type: "user",
      message: {
        role: "user",
        content,
      },
    };

    if (this.waiting) {
      // Someone is waiting for a message - give it to them
      this.waiting(msg);
      this.waiting = null;
    } else {
      // No one waiting - queue it
      this.messages.push(msg);
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<UserMessage> {
    while (!this.closed) {
      if (this.messages.length > 0) {
        yield this.messages.shift()!;
      } else {
        // Wait for next message
        const msg = await new Promise<UserMessage | null>((resolve) => {
          this.waiting = resolve;
        });
        if (msg === null) return; // closed while waiting
        yield msg;
      }
    }
  }

  close() {
    this.closed = true;
    // Release an iteration parked waiting for the next message, so the input
    // stream ends and the agent is not left running.
    if (this.waiting) {
      this.waiting(null);
      this.waiting = null;
    }
  }
}

export class AgentSession {
  private queue = new MessageQueue();
  private outputIterator: AsyncIterator<any> | null = null;

  constructor(chatId: string, proxyBaseUrl: string) {
    // Starting the query spawns Claude Code, which makes real (billable) model
    // calls straight away. Tests must inject a stand-in instead.
    if (process.env.NODE_TEST_CONTEXT) {
      throw new Error("AgentSession must not be constructed under the test runner: it starts the real agent");
    }

    const options = {
      maxTurns: 100,
      model: "opus",
      allowedTools: [
        "Bash",
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "WebSearch",
        "WebFetch",
      ],
      systemPrompt: SYSTEM_PROMPT,
    };
    // Route the subprocess's model calls through our recording proxy.
    const baseUrl = `${proxyBaseUrl}/llm/${chatId}`;
    logEvent(chatId, "sdk", {
      event: "query_options",
      options: { ...options, env: { ANTHROPIC_BASE_URL: baseUrl } },
    });

    // Start the query immediately with the queue as input
    // Cast to any - SDK accepts simpler message format at runtime
    this.outputIterator = query({
      prompt: this.queue as any,
      options: {
        ...options,
        env: { ...process.env, ANTHROPIC_BASE_URL: baseUrl },
      },
    })[Symbol.asyncIterator]();
  }

  // Send a message to the agent
  sendMessage(content: string) {
    this.queue.push(content);
  }

  // Get the output stream
  async *getOutputStream() {
    if (!this.outputIterator) {
      throw new Error("Session not initialized");
    }
    while (true) {
      const { value, done } = await this.outputIterator.next();
      if (done) break;
      yield value;
    }
  }

  close() {
    this.queue.close();
    // Stop the agent's output stream too, so a deleted chat stops making calls.
    void this.outputIterator?.return?.()?.catch?.(() => {});
  }
}
