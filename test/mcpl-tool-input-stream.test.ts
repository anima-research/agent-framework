/**
 * MCPL RFC-017 streamed tool input: the argument's text out of the call's
 * JSON as it arrives, and the pairing of every stream that sent a chunk with
 * one end, the call or an abort.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CapabilityGrant, computeGrant } from '../src/mcpl/capability-grant.js';
import {
  ArgumentTextStream,
  TOOL_INPUT_STREAMING,
  ToolInputStreams,
  parseStreamInput,
  type ToolInputAbortParams,
  type ToolInputChunkParams,
  type ToolInputRoute,
} from '../src/mcpl/tool-input-stream.js';
import type { McplCapabilities } from '../src/mcpl/types.js';

/** Feed `json` in pieces of `size` characters; the deltas that came out. */
function feedBy(stream: ArgumentTextStream, json: string, size: number): string[] {
  const deltas: string[] = [];
  for (let i = 0; i < json.length; i += size) {
    const delta = stream.feed(json.slice(i, i + size));
    if (delta) deltas.push(delta);
  }
  return deltas;
}

describe('ArgumentTextStream', () => {
  const cases: Array<{ name: string; args: Record<string, unknown>; before: Record<string, unknown> }> = [
    { name: 'the argument alone', args: { text: 'Hello there. How are you?' }, before: {} },
    { name: 'arguments before it', args: { voice: 'Ava', to: ['one', 'two'], bell: null, n: -1.5e3, deep: { a: [1, { b: '}"]' }] }, text: 'After the rest.' }, before: { voice: 'Ava', to: ['one', 'two'], bell: null, n: -1.5e3, deep: { a: [1, { b: '}"]' }] } } },
    { name: 'arguments after it', args: { text: 'First.', voice: 'Ava', drop: false }, before: {} },
    { name: 'escapes', args: { text: 'She said "no".\n\tA \\ and a / and \u0007 and  .' }, before: {} },
    { name: 'astral characters and lone surrogates', args: { text: 'ok 😀 fine \ud83d alone' }, before: {} },
    { name: 'an empty string', args: { voice: 'Ava', text: '' }, before: { voice: 'Ava' } },
    { name: 'a key that needs escaping', args: { 'a"b\\': 1, text: 'x' }, before: { 'a"b\\': 1 } },
  ];
  for (const { name, args, before } of cases) {
    // Every fragment size, compact and pretty-printed: no cut point, between
    // tokens or inside an escape, changes what comes out.
    test(`${name}: any fragmentation gives the argument's text`, () => {
      for (const json of [JSON.stringify(args), JSON.stringify(args, null, 2)]) {
        for (let size = 1; size <= json.length; size++) {
          const stream = new ArgumentTextStream('text');
          const deltas = feedBy(stream, json, size);
          assert.equal(deltas.join(''), args.text, `size ${size} of ${json}`);
          assert.deepEqual(stream.before, before, `size ${size} of ${json}`);
          assert.equal(stream.started, true);
          assert.equal(stream.ended, true);
        }
      }
    });
  }

  test('escaped characters come out the same as the parsed value, fully escaped', () => {
    const text = 'Ünïcödé 😀 "q" \\ \n';
    const escaped = `{"text":"${Array.from({ length: text.length }, (_, i) => `\\u${text.charCodeAt(i).toString(16).padStart(4, '0')}`).join('')}"}`;
    assert.equal((JSON.parse(escaped) as { text: string }).text, text);
    for (const size of [1, 2, 3, 5, 6, 7, 11]) {
      assert.equal(feedBy(new ArgumentTextStream('text'), escaped, size).join(''), text, `size ${size}`);
    }
  });

  test('no delta ends inside a surrogate pair', () => {
    const stream = new ArgumentTextStream('text');
    const json = JSON.stringify({ text: 'a😀b' });
    const cut = json.indexOf('😀') + 1;
    assert.equal(stream.feed(json.slice(0, cut)), 'a');
    assert.equal(stream.feed(json.slice(cut)), '😀b');
  });

  test('text streams while later arguments are still to come', () => {
    const stream = new ArgumentTextStream('text');
    assert.equal(stream.feed('{"voice": "Ava", "text": "Hel'), 'Hel');
    assert.deepEqual(stream.before, { voice: 'Ava' });
    assert.equal(stream.feed('lo.'), 'lo.');
    assert.equal(stream.ended, false);
    assert.equal(stream.feed('", "drop": false}'), '');
    assert.equal(stream.ended, true, 'the argument is complete at its closing quote, before the call is');
  });

  test('an argument that is not a string never streams', () => {
    for (const json of ['{"text": null, "voice": "Ava"}', '{"text": ["a"]}', '{"voice": "Ava"}', '{}']) {
      const stream = new ArgumentTextStream('text');
      assert.deepEqual(feedBy(stream, json, 3), [], json);
      assert.equal(stream.started, false, json);
      assert.equal('text' in stream.before, false, json);
    }
  });

  test('a nested member with the same name is not the argument', () => {
    const stream = new ArgumentTextStream('text');
    assert.deepEqual(feedBy(stream, '{"inner": {"text": "no"}, "text": "yes"}', 4).join(''), 'yes');
    assert.deepEqual(stream.before, { inner: { text: 'no' } });
  });

  test('JSON it cannot follow ends it without throwing', () => {
    for (const json of ['[1,2]', '{"text": "a\\x"}', '{text: "a"}', '{"a" 1, "text": "b"}', '{"a": tru, "text": "b"}']) {
      const stream = new ArgumentTextStream('text');
      const out = feedBy(stream, json + '{"text": "later"}', 2).join('');
      assert.ok(out === '' || out === 'a', `${json} → ${JSON.stringify(out)}`);
    }
  });
});

describe('parseStreamInput', () => {
  test('a non-empty string under mcpl/streamInput, nothing else', () => {
    assert.equal(parseStreamInput({ 'mcpl/streamInput': 'text' }), 'text');
    for (const meta of [undefined, null, {}, { 'mcpl/streamInput': '' }, { 'mcpl/streamInput': true }, { 'mcpl/streamInput': ['text'] }, { streamInput: 'text' }]) {
      assert.equal(parseStreamInput(meta), undefined, JSON.stringify(meta));
    }
  });
});

function target() {
  const sent: Array<{ chunk: ToolInputChunkParams } | { abort: ToolInputAbortParams }> = [];
  return {
    sent,
    sendToolInputChunk: (chunk: ToolInputChunkParams) => { sent.push({ chunk }); },
    sendToolInputAbort: (abort: ToolInputAbortParams) => { sent.push({ abort }); },
  };
}

describe('ToolInputStreams', () => {
  function harness() {
    const body = target();
    const other = target();
    const asked: string[] = [];
    const routes: Record<string, ToolInputRoute | null> = {
      'body--say': { target: body, name: 'say', argument: 'text' },
      'body--look': null,
    };
    const streams = new ToolInputStreams((agentName, toolName) => {
      asked.push(`${agentName}:${toolName}`);
      return routes[toolName] ?? null;
    });
    return { streams, body, other, asked };
  }

  test('chunks carry the call id, the tool, a running index, and on the first the arguments so far', () => {
    const { streams, body, asked } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"voice": "Ava", "te');
    assert.deepEqual(body.sent, [], 'nothing before the argument has text');
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', 'xt": "Hello ');
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', 'there."}');
    assert.deepEqual(body.sent, [
      { chunk: { toolCallId: 'toolu_1', name: 'say', index: 0, argument: 'text', delta: 'Hello ', arguments: { voice: 'Ava' } } },
      { chunk: { toolCallId: 'toolu_1', name: 'say', index: 1, argument: 'text', delta: 'there.', last: true } },
    ]);
    assert.deepEqual(asked, ['alpha:body--say'], 'the route is asked once per call');
  });

  test('the chunk that completes the argument says so, even when only its closing quote was left', () => {
    const { streams, body } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"text": "Hello.');
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '", "voice": "Ava');
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '"}');
    assert.deepEqual(body.sent, [
      { chunk: { toolCallId: 'toolu_1', name: 'say', index: 0, argument: 'text', delta: 'Hello.', arguments: {} } },
      { chunk: { toolCallId: 'toolu_1', name: 'say', index: 1, argument: 'text', delta: '', last: true } },
    ]);
  });

  test('an empty argument begins no stream', () => {
    const { streams, body } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"text": "", "voice": "Ava"}');
    assert.deepEqual(body.sent, []);
    assert.equal(streams.claim('alpha', 'toolu_1', body), false);
  });

  test('the call claims its stream on the connection its chunks went to, and nothing follows', () => {
    const { streams, body } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"text": "Hi."}');
    assert.equal(streams.claim('alpha', 'toolu_1', body), true);
    streams.abort('alpha', 'toolu_1');
    streams.abortAll('alpha', 'inf1');
    assert.equal(body.sent.length, 1, 'no abort after the claim');
    assert.equal(streams.claim('alpha', 'toolu_1', body), false, 'claimed once');
  });

  test('a call that sent no chunk has nothing to claim and nothing to abort', () => {
    const { streams, body } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"voice": "Ava"}');
    assert.equal(streams.claim('alpha', 'toolu_1', body), false);
    streams.abort('alpha', 'toolu_1');
    streams.fragment('alpha', 'inf1', 'toolu_2', 'body--look', '{"text": "x"}');
    assert.equal(streams.claim('alpha', 'toolu_2', body), false);
    streams.abort('alpha', 'toolu_2');
    assert.deepEqual(body.sent, []);
  });

  test('a call that goes to another connection aborts the stream where its chunks went', () => {
    const { streams, body, other } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"text": "Hi."}');
    assert.equal(streams.claim('alpha', 'toolu_1', other), false);
    streams.abort('alpha', 'toolu_1');
    assert.deepEqual(body.sent.at(-1), { abort: { toolCallId: 'toolu_1', name: 'say' } });
    assert.deepEqual(other.sent, []);
  });

  test("abortAll ends this inference's open streams, once each, and no other's", () => {
    const { streams, body } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"text": "One"');
    streams.fragment('alpha', 'inf2', 'toolu_2', 'body--say', '{"text": "Two"');
    streams.fragment('beta', 'inf1', 'toolu_3', 'body--say', '{"text": "Three"');
    streams.abortAll('alpha', 'inf1');
    streams.abortAll('alpha', 'inf1');
    assert.deepEqual(body.sent.filter((s) => 'abort' in s), [{ abort: { toolCallId: 'toolu_1', name: 'say' } }]);
    streams.fragment('alpha', 'inf2', 'toolu_2', 'body--say', ' more"}');
    assert.equal(streams.claim('alpha', 'toolu_2', body), true, "the other inference's stream is still open");
    assert.equal(streams.claim('beta', 'toolu_3', body), true, "the other agent's stream is still open");
  });

  test('a call first seen while streaming is not allowed never streams, even once it is', () => {
    const { streams, body, asked } = harness();
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', '{"text": "Held', false);
    streams.fragment('alpha', 'inf1', 'toolu_1', 'body--say', ' back."}', true);
    assert.deepEqual(body.sent, []);
    assert.deepEqual(asked, []);
    assert.equal(streams.claim('alpha', 'toolu_1', body), false);
  });
});

describe('toolInput.streaming grant', () => {
  const caps = (toolInput: unknown): McplCapabilities => ({ version: '0.5', toolInput } as McplCapabilities);

  test('granted when advertised, as `true` or as the leaf', () => {
    assert.equal(computeGrant(caps(true), {}).has(TOOL_INPUT_STREAMING), true);
    assert.equal(computeGrant(caps({ streaming: true }), {}).has(TOOL_INPUT_STREAMING), true);
  });

  test('not granted when not advertised', () => {
    assert.equal(computeGrant(caps(undefined), {}).has(TOOL_INPUT_STREAMING), false);
    assert.equal(computeGrant(caps({ streaming: false }), {}).has(TOOL_INPUT_STREAMING), false);
    assert.equal(CapabilityGrant.empty().has(TOOL_INPUT_STREAMING), false);
  });
});
