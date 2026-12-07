import { describe, expect, it } from 'vitest';
import { EventStreamParser, readEventStream, type ServerSentEvent } from './sse';

/** Feeds the pieces to a fresh parser and returns every event they complete. */
function parse(...pieces: string[]): ServerSentEvent[] {
  const parser = new EventStreamParser();
  return pieces.flatMap((piece) => parser.push(piece));
}

/** A response body that delivers these byte pieces one by one. */
function bodyOf(pieces: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const piece of pieces) {
        controller.enqueue(piece);
      }
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>): Promise<ServerSentEvent[]> {
  const events: ServerSentEvent[] = [];
  for await (const event of readEventStream(body)) {
    events.push(event);
  }
  return events;
}

const STREAM =
  'event: sources\ndata: [{"ref":"S1"}]\n\n' +
  'event: delta\ndata: {"text":"Hello"}\n\n' +
  'event: done\ndata: {"messageId":"m"}\n\n';

const EXPECTED: ServerSentEvent[] = [
  { event: 'sources', data: '[{"ref":"S1"}]' },
  { event: 'delta', data: '{"text":"Hello"}' },
  { event: 'done', data: '{"messageId":"m"}' },
];

describe('EventStreamParser', () => {
  it('reads named events with their data', () => {
    expect(parse(STREAM)).toEqual(EXPECTED);
  });

  it('gives the same events however the text is cut into pieces', () => {
    // Every possible single cut, and the text one character at a time.
    for (let cut = 1; cut < STREAM.length; cut += 1) {
      expect(parse(STREAM.slice(0, cut), STREAM.slice(cut))).toEqual(EXPECTED);
    }
    expect(parse(...STREAM.split(''))).toEqual(EXPECTED);
  });

  it('dispatches an event only at the blank line that ends it', () => {
    const parser = new EventStreamParser();

    expect(parser.push('event: delta\ndata: {"text":"a"}\n')).toEqual([]);
    expect(parser.push('\n')).toEqual([{ event: 'delta', data: '{"text":"a"}' }]);
  });

  it('accepts CRLF and CR line endings, also when a CRLF is split between pieces', () => {
    expect(parse('event: delta\r\ndata: x\r\n\r\n')).toEqual([{ event: 'delta', data: 'x' }]);
    expect(parse('event: delta\rdata: x\r\r')).toEqual([{ event: 'delta', data: 'x' }]);
    expect(parse('event: delta\r', '\ndata: x\r', '\n\r', '\n')).toEqual([
      { event: 'delta', data: 'x' },
    ]);
  });

  it('joins several data lines with a line break', () => {
    expect(parse('data: first\ndata: second\n\n')).toEqual([
      { event: 'message', data: 'first\nsecond' },
    ]);
  });

  it('calls an event without a name "message" and removes one space after the colon only', () => {
    expect(parse('data:no space\n\ndata:  two spaces\n\n')).toEqual([
      { event: 'message', data: 'no space' },
      { event: 'message', data: ' two spaces' },
    ]);
  });

  it('ignores comments, unknown fields and events without data', () => {
    expect(
      parse(
        ': keep-alive\n\nid: 7\nretry: 1000\nfoo: bar\nevent: lonely\n\nevent: delta\ndata: x\n\n',
      ),
    ).toEqual([{ event: 'delta', data: 'x' }]);
  });

  it('does not let the name of one event carry over to the next', () => {
    expect(parse('event: delta\ndata: a\n\ndata: b\n\n')).toEqual([
      { event: 'delta', data: 'a' },
      { event: 'message', data: 'b' },
    ]);
  });

  it('drops an event the stream ended in the middle of', () => {
    const parser = new EventStreamParser();
    expect(parser.push('event: delta\ndata: cut off')).toEqual([]);
    parser.end();
    expect(parser.push('\n\n')).toEqual([]);
  });
});

describe('readEventStream', () => {
  it('reads the events of a response body as its bytes arrive', async () => {
    const bytes = new TextEncoder().encode(STREAM);
    const pieces = [bytes.slice(0, 10), bytes.slice(10, 47), bytes.slice(47)];

    expect(await collect(bodyOf(pieces))).toEqual(EXPECTED);
  });

  it('keeps a character whose bytes are split between two pieces whole', async () => {
    const bytes = new TextEncoder().encode('event: delta\ndata: {"text":"naïve → ✓"}\n\n');
    // Cut inside the three bytes of the arrow.
    const arrow = bytes.indexOf(0xe2);
    const pieces = [bytes.slice(0, arrow + 1), bytes.slice(arrow + 1)];

    expect(await collect(bodyOf(pieces))).toEqual([
      { event: 'delta', data: '{"text":"naïve → ✓"}' },
    ]);
  });

  it('lets go of the body when the reader stops early', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: one\n\ndata: two\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });

    for await (const event of readEventStream(body)) {
      expect(event.data).toBe('one');
      break;
    }

    expect(cancelled).toBe(true);
  });
});
