import assert from 'node:assert/strict';
import test from 'node:test';
import {
  crc32, decodeEvent, encodeAudioEvent, encodeEvent, floatToPcm16, joinTranscript, pcmResampler,
  transcribeLanguage, transcriptCollector,
} from '../../web/js/components/voice-stream.js';

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
});

test('audio events use AWS event-stream framing', () => {
  const payload = new Uint8Array([1, 2, 3, 4]);
  const frame = encodeAudioEvent(payload);
  const view = new DataView(frame.buffer);
  assert.equal(view.getUint32(0), frame.length);
  assert.equal(view.getUint32(8), crc32(frame.subarray(0, 8)));
  assert.equal(view.getUint32(frame.length - 4), crc32(frame.subarray(0, frame.length - 4)));
  const decoded = decodeEvent(frame);
  assert.deepEqual(decoded.headers, {
    ':content-type': 'application/octet-stream', ':event-type': 'AudioEvent', ':message-type': 'event',
  });
  assert.deepEqual([...frame.subarray(frame.length - 8, frame.length - 4)], [1, 2, 3, 4]);
});

test('decodes Transcribe transcript and exception events', () => {
  const body = new TextEncoder().encode('{"Transcript":{"Results":[]}}');
  const event = decodeEvent(encodeEvent({ ':message-type': 'event', ':event-type': 'TranscriptEvent' }, body));
  assert.equal(event.headers[':event-type'], 'TranscriptEvent');
  assert.equal(event.body, '{"Transcript":{"Results":[]}}');
  const error = decodeEvent(encodeEvent({ ':message-type': 'exception', ':exception-type': 'BadRequestException' },
    new TextEncoder().encode('{"Message":"bad"}')));
  assert.equal(error.headers[':exception-type'], 'BadRequestException');
});

test('converts float audio to little-endian 16-bit PCM', () => {
  const view = new DataView(floatToPcm16(new Float32Array([0.5, -2, 2])).buffer);
  assert.equal(view.getInt16(0, true), Math.trunc(0.5 * 0x7FFF));
  assert.equal(view.getInt16(2, true), -0x8000);
  assert.equal(view.getInt16(4, true), 0x7FFF);
});

function resample(rate, samples, block) {
  const resampler = pcmResampler(rate);
  const parts = [];
  for (let i = 0; i < samples.length; i += block) parts.push(resampler.push(samples.subarray(i, i + block)));
  parts.push(resampler.flush());
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  const view = new DataView(bytes.buffer);
  return Array.from({ length: bytes.length / 2 }, (_, i) => view.getInt16(i * 2, true) / 0x8000);
}

function tone(rate, seconds, hz) {
  return Float32Array.from({ length: rate * seconds }, (_, i) => 0.5 * Math.sin(2 * Math.PI * hz * i / rate));
}

test('resamples microphone rates to 16 kHz without dropping samples between blocks', () => {
  for (const rate of [48000, 44100]) {
    const out = resample(rate, tone(rate, 1, 1000), 128);
    // One output per 1/16000 s of input, plus the flushed tail.
    assert.ok(Math.abs(out.length - 16000) <= 2, `${rate}: ${out.length}`);
    // The 1 kHz tone survives at the same amplitude and phase (no speed-up, no gaps).
    let worst = 0;
    for (let i = 100; i < 15900; i++) worst = Math.max(worst, Math.abs(out[i] - 0.5 * Math.sin(2 * Math.PI * 1000 * i / 16000)));
    assert.ok(worst < 0.01, `${rate}: error ${worst}`);
  }
});

test('resampler output does not depend on the capture block size', () => {
  const samples = tone(48000, 0.2, 700);
  assert.deepEqual(resample(48000, samples, 128), resample(48000, samples, 4096));
  const cd = tone(44100, 0.2, 700);
  const small = resample(44100, cd, 128);
  const large = resample(44100, cd, 4096);
  assert.equal(small.length, large.length);
  // The fractional step adds up differently per block; it may round to a neighbouring phase only.
  assert.ok(small.every((v, i) => Math.abs(v - large[i]) < 0.002));
  // The flush keeps the last samples: the tone is still there right up to the end.
  const end = resample(44100, tone(44100, 1, 1000), 128);
  for (let i = 15950; i < 16000; i++) assert.ok(Math.abs(end[i] - 0.5 * Math.sin(2 * Math.PI * 1000 * i / 16000)) < 0.02, `tail ${i}`);
  assert.deepEqual(resample(16000, samples, 128), resample(16000, samples, 999));
  assert.equal(resample(16000, samples, 128).length, samples.length);  // 16 kHz passes straight through
});

test('transcript collector keeps finals and the live partial', () => {
  const collector = transcriptCollector();
  const result = (text, partial) => JSON.stringify({ Transcript: { Results: [{ IsPartial: partial, Alternatives: [{ Transcript: text }] }] } });
  assert.equal(collector.apply(result('帮我看', true)), '帮我看');
  assert.equal(collector.apply(result('帮我看一下。', false)), '帮我看一下。');
  assert.equal(collector.apply(result('然后', true)), '帮我看一下。然后');
  assert.equal(collector.apply(result('然后跑测试。', false)), '帮我看一下。然后跑测试。');
  assert.equal(collector.apply('{}'), '帮我看一下。然后跑测试。');
});

test('collector reports when an utterance has settled', () => {
  const collector = transcriptCollector();
  const result = (text, partial) => JSON.stringify({ Transcript: { Results: [{ IsPartial: partial, Alternatives: [{ Transcript: text }] }] } });
  assert.equal(collector.settled(), false);
  collector.apply(result('先说', true));
  assert.equal(collector.settled(), false);
  collector.apply(result('先说中文。', false));
  assert.equal(collector.settled(), true);
  collector.apply(result('然后', true));
  assert.equal(collector.settled(), false);
});

test('joins Latin segments with a space and Chinese directly', () => {
  assert.equal(joinTranscript('Run the tests.', 'Then deploy.'), 'Run the tests. Then deploy.');
  assert.equal(joinTranscript('先测试。', '再部署。'), '先测试。再部署。');
  assert.equal(joinTranscript('', 'x'), 'x');
});

test('maps device locales to Transcribe language codes', () => {
  assert.equal(transcribeLanguage('zh-CN'), 'zh-CN');
  assert.equal(transcribeLanguage('zh-Hans-CN'), 'zh-CN');
  assert.equal(transcribeLanguage('zh-TW'), 'zh-TW');
  assert.equal(transcribeLanguage('en'), 'en-US');
  assert.equal(transcribeLanguage('ja'), 'ja-JP');
  assert.equal(transcribeLanguage(''), 'en-US');
});
