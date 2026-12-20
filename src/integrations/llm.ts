/**
 * InvokeLLM routed to any OpenAI-compatible /chat/completions endpoint (OpenAI, OpenRouter,
 * Groq, Together, a local llama.cpp or vLLM server). Base44 model names are ignored in favour
 * of LLM_MODEL. With response_json_schema the reply is parsed and returned as an object,
 * otherwise as a string, matching the SDK's Promise<string | object>.
 */
import { badRequest, HttpError } from '../http/errors.ts';

export interface LlmSettings {
  baseUrl: string;
  apiKey?: string;
  model: string;
  imageModel?: string;
  timeoutMs: number;
  /** "json_schema" (OpenAI structured outputs) or "json_object" for providers without schema support. */
  jsonMode: 'json_schema' | 'json_object';
}

type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
const IMAGE = /\.(png|jpe?g|gif|webp)(\?|$)/i;

export function buildChatRequest(s: LlmSettings, b: Record<string, unknown>): Record<string, unknown> {
  if (typeof b.prompt !== 'string' || !b.prompt.trim()) throw badRequest('prompt is required');
  if (b.prompt.length > 200_000) throw badRequest('prompt is too long');
  const files = Array.isArray(b.file_urls) ? b.file_urls.filter((u): u is string => typeof u === 'string' && /^https?:\/\//.test(u)) : [];
  const content: Part[] = [{ type: 'text', text: b.prompt }];
  for (const url of files.slice(0, 8)) {
    if (IMAGE.test(url)) content.push({ type: 'image_url', image_url: { url } });
    else content.push({ type: 'text', text: `Attached file: ${url}` });
  }
  const req: Record<string, unknown> = {
    model: s.model,
    messages: [{ role: 'user', content: content.length === 1 ? b.prompt : content }],
  };
  const schema = b.response_json_schema;
  if (schema !== undefined && schema !== null) {
    if (typeof schema !== 'object' || Array.isArray(schema)) throw badRequest('response_json_schema must be a JSON schema object');
    req.response_format =
      s.jsonMode === 'json_schema'
        ? { type: 'json_schema', json_schema: { name: 'response', schema, strict: false } }
        : { type: 'json_object' };
    if (s.jsonMode === 'json_object') {
      req.messages = [
        { role: 'system', content: `Reply with JSON only, matching this JSON schema:\n${JSON.stringify(schema)}` },
        ...(req.messages as unknown[]),
      ];
    }
  }
  return req;
}

export async function invokeLLM(s: LlmSettings, b: Record<string, unknown>): Promise<string | object> {
  const body = buildChatRequest(s, b);
  const ctrl = AbortSignal.timeout(s.timeoutMs);
  let r: Response;
  try {
    r = await fetch(`${s.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(s.apiKey ? { Authorization: `Bearer ${s.apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: ctrl,
    });
  } catch (e) {
    throw new HttpError(504, `LLM request failed: ${(e as Error).name === 'TimeoutError' ? 'timed out' : 'network error'}`, 'upstream');
  }
  if (!r.ok) throw new HttpError(502, `LLM provider error ${r.status}`, 'upstream');
  const j = (await r.json()) as { choices?: { message?: { content?: string | null } }[] };
  const text = j.choices?.[0]?.message?.content ?? '';
  if (body.response_format === undefined) return text;
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned) as object;
  } catch {
    throw new HttpError(502, 'LLM did not return valid JSON for response_json_schema', 'upstream');
  }
}
