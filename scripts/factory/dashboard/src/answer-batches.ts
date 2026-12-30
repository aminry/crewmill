import { refusalLogger } from './answers.ts';
import {
  canonicalJson,
  challengeBytes,
  encodeBase64Url,
  MAX_BATCH,
  MAX_BATCH_BYTES,
  randomNonce,
  type AnswerBatch,
  type AskChallengePayload,
} from '../../passkey.ts';
import { stamp } from '../../schema.ts';
import { CHALLENGE_TTL_MS, MAX_CHALLENGES, type ApiResult } from './answers.ts';
import type { DashboardProject } from './http.ts';

/** Only this process holds unspent nonces. Workers receive trusted IPC messages. */
export class AnswerBatches {
  private readonly pending = new Map<string, AnswerBatch>();
  private readonly projects: readonly DashboardProject[];
  private readonly now: () => number;
  readonly log: ReturnType<typeof refusalLogger>;
  constructor(
    projects: readonly DashboardProject[],
    now = Date.now,
    log = refusalLogger(now),
  ) {
    this.now = now;
    this.log = log;
    this.projects = projects;
  }

  async challenge(origin: string, raw: unknown): Promise<ApiResult> {
    const refuse = (reason: string, status = 400): ApiResult => {
      this.log('/api/ask/batch/challenge', status, 'batch challenge refused');
      return { status, body: { error: reason } };
    };
    const drafts = (raw as { items?: unknown })?.items;
    if (!Array.isArray(drafts) || !drafts.length || drafts.length > MAX_BATCH)
      return refuse(`Choose between 1 and ${MAX_BATCH} answers.`);
    const items: AnswerBatch['items'] = [];
    const seen = new Set<string>();
    const nonce = randomNonce();
    // Keep the time spent building the list inside the signed lifetime.
    const expires_at = stamp(new Date(this.now() + CHALLENGE_TTL_MS));
    let credentials: string[] | undefined;
    for (const draft of drafts) {
      if (
        !draft ||
        typeof draft.project !== 'string' ||
        typeof draft.ask !== 'string' ||
        !Array.isArray(draft.options)
      )
        return refuse('Invalid draft.');

      const routes = this.projects.find((p) => p.id === draft.project)?.answers;
      if (!routes?.prepare || routes.origin !== origin)
        return refuse('Project unavailable.', 403);
      const key = JSON.stringify([draft.project, draft.ask]);
      if (seen.has(key)) return refuse('Duplicate question.');
      seen.add(key);
      // Each worker reads its own fold. Only the ordered, reviewed cards
      // may be bundled, including options in their original order.
      let result: ApiResult;
      try {
        result = await routes.prepare(draft);
      } catch {
        return refuse('Could not read a project. Try again.', 503);
      }
      if (result.status !== 200) {
        this.log('/api/ask/batch/challenge', result.status, 'draft refused');
        return {
          status: result.status,
          body: { ...result.body, index: items.length },
        };
      }
      const item = result.body.payload as AskChallengePayload;
      if (
        item.ask !== draft.ask ||
        item.origin !== origin ||
        item.instance !== draft.instance ||
        item.question !== draft.question ||
        item.issue !== draft.issue ||
        item.answer_kind !== draft.answer_kind ||
        canonicalJson(item.options) !== canonicalJson(draft.options ?? []) ||
        item.answer !== draft.answer ||
        item.answer_text !== draft.answer_text ||
        item.note !== draft.note
      ) {
        this.log('/api/ask/batch/challenge', 409, 'stale draft');
        return {
          status: 409,
          body: {
            index: items.length,
            error: 'Question or answer changed. Review it again.',
          },
        };
      }
      const ids = result.body.allowCredentials as string[];
      credentials = credentials?.filter((id) => ids.includes(id)) ?? ids;
      items.push({ ...item, project: draft.project, nonce });
    }
    if (!credentials?.length) return refuse('No common owner passkey.', 403);
    if (this.now() >= Date.parse(expires_at))
      return refuse('Challenge expired.', 410);
    for (const item of items) item.expires_at = expires_at;
    const batch: AnswerBatch = { v: 3, origin, nonce, expires_at, items };
    if (Buffer.byteLength(canonicalJson(batch)) > MAX_BATCH_BYTES)
      return refuse('The list is too long. Confirm fewer answers.', 413);
    while (this.pending.size >= MAX_CHALLENGES)
      this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(nonce, batch);
    return {
      status: 200,
      body: {
        nonce,
        challenge: encodeBase64Url(challengeBytes(batch)),
        rpId: new URL(origin).hostname,
        timeoutMs: Date.parse(expires_at) - this.now(),
        allowCredentials: credentials,
        batch,
      },
    };
  }

  async answer(origin: string, raw: unknown): Promise<ApiResult> {
    const refuse = (reason: string, status = 400): ApiResult => {
      this.log('/api/ask/batch/answer', status, 'batch response refused');
      return { status, body: { error: reason } };
    };
    const body = raw as {
      nonce: string;
      batch: AnswerBatch;
      assertion: unknown;
    };
    if (!body || typeof body.nonce !== 'string')
      return refuse('Missing challenge nonce.');
    const batch = this.pending.get(body.nonce);
    if (!batch) return refuse('Challenge unknown or already used.');
    this.pending.delete(batch.nonce);
    if (this.now() >= Date.parse(batch.expires_at))
      return refuse('Challenge expired.', 410);
    if (
      batch.origin !== origin ||
      !body.batch ||
      canonicalJson(batch) !== canonicalJson(body.batch)
    )
      return refuse('Confirmation list changed.');
    // A failed worker or a closed ask must not prevent later resolutions.
    const results = [];
    for (const [index, item] of batch.items.entries()) {
      const routes = this.projects.find((p) => p.id === item.project)?.answers;
      try {
        const result = await routes?.commit?.({
          batch,
          index,
          assertion: body.assertion,
        });
        if (result?.status !== 200)
          this.log(
            '/api/ask/batch/answer',
            result?.status ?? 503,
            'item refused',
          );
        results.push(
          result?.status === 200
            ? { ok: true }
            : {
                status: result?.status,
                error: result?.body.error ?? 'Project unavailable.',
              },
        );
      } catch {
        this.log('/api/ask/batch/answer', 503, 'worker unavailable');
        results.push({
          error: 'Could not verify the result. Refresh before retrying.',
        });
      }
    }
    return { status: 200, body: { results } };
  }
}
