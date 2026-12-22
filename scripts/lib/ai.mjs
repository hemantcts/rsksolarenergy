// One call, two providers. Anthropic first; if it errors, is rate limited or times out, the same
// prompt goes to OpenAI. Either key alone is enough to keep the pipeline running.
//
// Env: ANTHROPIC_API_KEY, OPENAI_API_KEY (either or both), ANTHROPIC_MODEL, OPENAI_MODEL.

const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5';
let openaiModelName = process.env.OPENAI_MODEL;
/**
 * The OpenAI model to use. OpenAI retires model names (gpt-5 was refused from December 2026, which
 * stopped every post), so unless OPENAI_MODEL names one, this asks the account for its models and
 * takes the newest plain gpt-N or gpt-N.N, never a mini, nano or dated variant.
 */
export async function openaiModel(key = process.env.OPENAI_API_KEY) {
  if (openaiModelName) return openaiModelName;
  const res = await fetch('https://api.openai.com/v1/models', { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`OpenAI models ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const version = (id) => Number(id.match(/^gpt-(\d+(?:\.\d+)?)$/)?.[1] ?? 0);
  openaiModelName = (await res.json()).data
    .map((m) => m.id)
    .filter((id) => version(id) >= 5)
    .sort((a, b) => version(b) - version(a))[0];
  if (!openaiModelName) throw new Error('OpenAI lists no gpt-5 or later model for this key');
  return openaiModelName;
}
const TIMEOUT_MS = 180_000;
/**
 * gpt-5 thinks before it answers, and that thinking is charged against max_completion_tokens. Ask for
 * 2,000 tokens and the whole budget can go on reasoning, leaving an empty answer, so the reasoning
 * gets its own allowance on top of what the caller asked for.
 */
const REASONING_ALLOWANCE = 6000;
const reasons = (model) => /^(gpt-([5-9]|\d\d)|o[1-9])/.test(model);

async function withTimeout(promise, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await promise(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function anthropic({ system, prompt, maxTokens }) {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new Error('no ANTHROPIC_API_KEY');
  // Anthropic keys always start sk-ant-. Anything else is a wrong paste or a key for another
  // service, and calling with it just returns 401.
  if (!key.startsWith('sk-ant-')) throw new Error('ANTHROPIC_API_KEY is not an Anthropic key (it should start sk-ant-)');
  const res = await withTimeout(
    (signal) =>
      fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: ANTHROPIC_MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content: prompt }] }),
      }),
    TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const text = (json.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!text.trim()) throw new Error('Anthropic returned nothing');
  return { text, provider: `anthropic/${ANTHROPIC_MODEL}` };
}

async function openai({ system, prompt, maxTokens }) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('no OPENAI_API_KEY');
  const OPENAI_MODEL = await openaiModel(key);
  const res = await withTimeout(
    (signal) =>
      fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          max_completion_tokens: reasons(OPENAI_MODEL) ? maxTokens + REASONING_ALLOWANCE : maxTokens,
          ...(reasons(OPENAI_MODEL) ? { reasoning_effort: 'low' } : {}),
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
        }),
      }),
    TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const choice = json.choices?.[0];
  const text = choice?.message?.content ?? '';
  if (!text.trim()) {
    const spent = json.usage?.completion_tokens_details?.reasoning_tokens;
    const why = choice?.finish_reason === 'length' ? `it ran out of room${spent ? ` after ${spent} tokens of reasoning` : ''}` : `finish_reason ${choice?.finish_reason ?? 'unknown'}`;
    throw new Error(`OpenAI returned nothing: ${why}`);
  }
  return { text, provider: `openai/${OPENAI_MODEL}` };
}

/** Asks Anthropic, falls back to OpenAI, and says which one answered. */
export async function generate({ system, prompt, maxTokens = 8000, avoid = '' }) {
  const errors = [];
  // `avoid` names the provider that wrote the draft, so a review is done by the other one where
  // both keys work. If only one provider is available it reviews its own work, which is weaker.
  const order = avoid.startsWith('openai') ? [anthropic, openai] : avoid.startsWith('anthropic') ? [openai, anthropic] : [anthropic, openai];
  for (const provider of order) {
    try {
      const out = await provider({ system, prompt, maxTokens });
      if (errors.length) console.log(`First choice failed (${errors.join('; ')}), used ${out.provider}.`);
      return out;
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(`Both providers failed: ${errors.join(' | ')}`);
}
