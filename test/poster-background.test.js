const test = require('node:test');
const assert = require('node:assert/strict');
const {
  startPosterBackgroundGeneration,
  getPosterBackgroundGeneration
} = require('../services/poster-background');

const requestId = '123e4567-e89b-42d3-a456-426614174000';

test('AI background generation uses a fixed, text-free prompt and safe portrait settings', async () => {
  let request;
  const result = await startPosterBackgroundGeneration(async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      json: async () => ({ id: requestId, wait_time: 12 })
    };
  });

  const payload = JSON.parse(request.options.body);
  assert.equal(request.url, 'https://aihorde.net/api/v2/generate/async');
  assert.equal(request.options.headers.apikey, '0000000000');
  assert.equal(payload.params.width, 384);
  assert.equal(payload.params.height, 576);
  assert.equal(payload.params.n, 1);
  assert.equal(payload.censor_nsfw, true);
  assert.equal(payload.r2, false);
  assert.match(payload.prompt, /no words/i);
  assert.equal(result.id, requestId);
  assert.equal(result.waitTime, 12);
});

test('AI background errors identify the upstream HTTP status', async () => {
  await assert.rejects(
    startPosterBackgroundGeneration(async () => ({
      ok: false,
      status: 503,
      json: async () => ({})
    })),
    { statusCode: 503, message: 'AI poster generation failed because AI Horde returned HTTP 503.' }
  );
});

test('AI background errors include the provider rejection reason', async () => {
  await assert.rejects(
    startPosterBackgroundGeneration(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ message: 'A request requires kudos.' })
    })),
    { statusCode: 503, message: 'AI poster generation failed because AI Horde returned HTTP 403: A request requires kudos.' }
  );
});

test('AI background status avoids downloading image data while generation is pending', async () => {
  const requestedUrls = [];
  const result = await getPosterBackgroundGeneration(requestId, async url => {
    requestedUrls.push(url);
    return {
      ok: true,
      json: async () => ({ done: false, wait_time: 20, queue_position: 3 })
    };
  });

  assert.deepEqual(result, { status: 'pending', waitTime: 20, queuePosition: 3 });
  assert.deepEqual(requestedUrls, [`https://aihorde.net/api/v2/generate/check/${requestId}`]);
});

test('completed AI background is returned as a validated WebP data URL', async () => {
  let requestCount = 0;
  const result = await getPosterBackgroundGeneration(requestId, async () => {
    requestCount += 1;
    return {
      ok: true,
      json: async () => requestCount === 1
        ? { done: true }
        : { generations: [{ img: 'aGVsbG8=' }] }
    };
  });

  assert.equal(result.status, 'completed');
  assert.equal(result.background, 'data:image/webp;base64,aGVsbG8=');
  assert.equal(requestCount, 2);
});

test('invalid AI generation IDs are rejected before making a request', async () => {
  let requestCount = 0;

  await assert.rejects(
    getPosterBackgroundGeneration('not-an-id', async () => {
      requestCount += 1;
    }),
    { statusCode: 400, message: 'Invalid AI generation ID.' }
  );
  assert.equal(requestCount, 0);
});
