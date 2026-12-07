/** One event of a `text/event-stream` response. */
export interface ServerSentEvent {
  /** The `event:` field; `message` when the event names none. */
  event: string;
  /** The `data:` lines, joined with `\n`. */
  data: string;
}

/**
 * Splits the text of an event stream into events, however the text arrives in pieces.
 * Follows the parsing rules of the HTML standard ("Interpreting an event stream") for the
 * fields CodeAtlas uses: `event` and `data`. Comments, `id`, `retry` and unknown fields
 * are ignored; an event without data is not dispatched.
 */
export class EventStreamParser {
  private buffer = '';
  private eventName = '';
  private dataLines: string[] = [];
  /** A `\r` ended the last piece; a `\n` starting the next one belongs to it. */
  private pendingCarriageReturn = false;

  /** Takes the next piece of text and returns the events it completes. */
  push(text: string): ServerSentEvent[] {
    let input = text;
    if (this.pendingCarriageReturn && input.startsWith('\n')) {
      input = input.slice(1);
    }
    this.pendingCarriageReturn = false;
    this.buffer += input;

    const events: ServerSentEvent[] = [];
    // A line ends at `\r\n`, `\n` or `\r`.
    const lineEnd = /\r\n|\n|\r/g;
    let start = 0;
    let match: RegExpExecArray | null;
    while ((match = lineEnd.exec(this.buffer)) !== null) {
      if (match[0] === '\r' && match.index === this.buffer.length - 1) {
        // It may be the first half of a `\r\n` split across two pieces.
        this.pendingCarriageReturn = true;
      }
      const event = this.line(this.buffer.slice(start, match.index));
      if (event !== null) {
        events.push(event);
      }
      start = match.index + match[0].length;
    }
    this.buffer = this.buffer.slice(start);
    return events;
  }

  /**
   * The stream has ended. An event that was not finished by a blank line is dropped, as the
   * standard requires: the stream broke off in the middle of it.
   */
  end(): void {
    this.buffer = '';
    this.eventName = '';
    this.dataLines = [];
    this.pendingCarriageReturn = false;
  }

  private line(line: string): ServerSentEvent | null {
    if (line === '') {
      return this.dispatch();
    }
    if (line.startsWith(':')) {
      return null;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      this.eventName = value;
    } else if (field === 'data') {
      this.dataLines.push(value);
    }
    return null;
  }

  private dispatch(): ServerSentEvent | null {
    const event =
      this.dataLines.length === 0
        ? null
        : {
            event: this.eventName === '' ? 'message' : this.eventName,
            data: this.dataLines.join('\n'),
          };
    this.eventName = '';
    this.dataLines = [];
    return event;
  }
}

/**
 * Reads the events of a response body as they arrive. Ends when the body ends; rejects as
 * the body's reader does (an aborted request rejects with the abort's reason).
 */
export async function* readEventStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<ServerSentEvent, void, undefined> {
  const reader = body.getReader();
  // Event streams are always UTF-8. A character split across two pieces is kept until whole.
  const decoder = new TextDecoder('utf-8');
  const parser = new EventStreamParser();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        yield* parser.push(decoder.decode());
        parser.end();
        return;
      }
      yield* parser.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    if (!finished) {
      // The caller stopped reading early, or reading failed: let go of the connection.
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
