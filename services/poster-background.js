const API_BASE_URL = 'https://aihorde.net/api/v2';
const CLIENT_AGENT = 'DynamicEfootballCommunity:1.0:poster';
const REQUEST_TIMEOUT_MS = 15000;
const MAX_IMAGE_BASE64_LENGTH = 15 * 1024 * 1024;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const BACKGROUND_PROMPT = [
  'Vertical portrait background only for a premium eFootball season awards poster.',
  'Cinematic football stadium at night, deep black and royal purple shadows, warm gold floodlights,',
  'subtle emerald pitch glow, soft smoke and bokeh, polished celebratory sports photography.',
  'Keep the center dark, uncluttered and readable for overlaid player cards and text.',
  'No people, no players, no logos, no words, no letters, no watermark.'
].join(' ');

function createServiceError(message, statusCode = 503) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function requestJson(fetchImpl, url, options = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      ...options,
      headers: {
        'Client-Agent': CLIENT_AGENT,
        ...(options.headers || {})
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    throw createServiceError('AI poster service is unreachable. Please try again later.');
  }

  let result;
  try {
    result = await response.json();
  } catch (error) {
    throw createServiceError('AI poster service returned an invalid response.');
  }

  if (!response.ok) {
    const statusCode = response.status === 429 ? 429 : 503;
    const providerMessage = typeof result.message === 'string'
      ? result.message.replace(/\s+/g, ' ').trim().slice(0, 240)
      : '';
    const message = response.status === 429
      ? 'AI poster generation is busy. Please wait before trying again.'
      : `AI poster generation failed because AI Horde returned HTTP ${response.status}${providerMessage ? `: ${providerMessage}` : '.'}`;
    throw createServiceError(message, statusCode);
  }

  return result;
}

async function startPosterBackgroundGeneration(fetchImpl = fetch) {
  const result = await requestJson(fetchImpl, `${API_BASE_URL}/generate/async`, {
    method: 'POST',
    headers: {
      apikey: '0000000000',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      prompt: BACKGROUND_PROMPT,
      params: {
        width: 384,
        height: 576,
        steps: 24,
        n: 1,
        sampler_name: 'k_euler_a',
        cfg_scale: 7.5
      },
      censor_nsfw: true,
      validated_backends: true,
      slow_workers: true,
      r2: false,
      shared: false
    })
  });

  if (!result.id || !REQUEST_ID_PATTERN.test(result.id)) {
    throw createServiceError('AI background service did not return a valid generation ID.');
  }

  return {
    id: result.id,
    waitTime: Number(result.wait_time) || null
  };
}

async function getPosterBackgroundGeneration(requestId, fetchImpl = fetch) {
  if (!REQUEST_ID_PATTERN.test(String(requestId || ''))) {
    throw createServiceError('Invalid AI generation ID.', 400);
  }

  const check = await requestJson(fetchImpl, `${API_BASE_URL}/generate/check/${requestId}`);
  if (check.faulted) {
    throw createServiceError('AI poster generation failed. Please try again later.');
  }
  if (check.is_possible === false) {
    throw createServiceError('No available AI workers can create this poster image right now.');
  }
  if (!check.done) {
    return {
      status: 'pending',
      waitTime: Number(check.wait_time) || null,
      queuePosition: Number(check.queue_position) || null
    };
  }

  const result = await requestJson(fetchImpl, `${API_BASE_URL}/generate/status/${requestId}`);
  const generation = result.generations && result.generations[0];
  if (!generation || generation.censored) {
    throw createServiceError('AI poster generation did not return a usable image.');
  }

  const image = String(generation.img || '').replace(/^data:image\/webp;base64,/, '');
  if (
    image.length === 0 ||
    image.length > MAX_IMAGE_BASE64_LENGTH ||
    image.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(image)
  ) {
    throw createServiceError('AI background service returned an invalid image.');
  }

  return {
    status: 'completed',
    background: `data:image/webp;base64,${image}`
  };
}

module.exports = {
  startPosterBackgroundGeneration,
  getPosterBackgroundGeneration
};
