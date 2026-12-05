import {existsSync} from 'node:fs';
import {consumerPath} from '../consumer-paths.mjs';
import {fingerprint, requireThat} from '../execution-core/data.mjs';
import {writeJson, readBounded} from '../execute/storage.mjs';
import {adoId} from '../integrations/config.mjs';
import {adoRequestFingerprint} from '../integrations/ado-client.mjs';
import {normalizeParagraphSpacing} from '../integrations/ado-html.mjs';
import {captureRequirements, requirementsClient, readStoryComments} from './sources.mjs';
import {readRequirements, readRequirementsSource, readChatReview, lockRequirements, reviewDifferences} from './index.mjs';
import {renderChatTable, renderComment, renderReviewSummary} from './review.mjs';
import {projectMentionCandidates, resolveTeamMentions, verifyCommentMentions} from './mentions.mjs';

const pendingPath = (roots, id) => consumerPath(roots, `.harness/state/requirements/${id}/comment-attempt.json`);
function readAttempt(path) {
  const attempt = readBounded(path), {fingerprint: approved, ...payload} = attempt.plan ?? {};
  requireThat(typeof approved === 'string' && approved === fingerprint(payload), 'Saved comment attempt fingerprint changed. Preserve the attempt and inspect its original approved payload before recovery.');
  return attempt;
}
function severityIconText(text) {
  return text.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (entity, value) => {
    const point = value[0].toLowerCase() === 'x' ? Number.parseInt(value.slice(1), 16) : Number(value);
    return [128308, 128309, 128992].includes(point) ? String.fromCodePoint(point) : entity;
  });
}
function attributeQuoteKey(html) {
  const tag = /<(\/?)([a-z][a-z0-9-]*)/iy;
  const attribute = /[ \t\r\n\f]+[a-z_:][a-z0-9_.:-]*(?:[ \t\r\n\f]*=[ \t\r\n\f]*("[^"]*"|'[^']*'|[^ \t\r\n\f"'`=<>]+))?/iy;
  const startEnd = /[ \t\r\n\f]*\/?>/y, endEnd = /[ \t\r\n\f]*>/y;
  let key = '', at = 0;
  while (at < html.length) {
    const open = html.indexOf('<', at);
    if (open < 0) return key + severityIconText(html.slice(at));
    key += severityIconText(html.slice(at, open)); tag.lastIndex = open;
    const head = tag.exec(html);
    // Raw text, foreign content, comments and malformed markup retain exact comparison.
    if (!head || /^(script|style|title|textarea|xmp|iframe|noembed|noframes|noscript|plaintext|svg|math)$/i.test(head[2])) return null;
    key += head[0]; at = tag.lastIndex;
    if (!head[1]) for (;;) {
      attribute.lastIndex = at; const part = attribute.exec(html);
      if (!part) break;
      let token = part[0];
      if (part[1]) {
        const value = /^["']/.test(part[1]) ? part[1].slice(1, -1) : part[1];
        if (/^[^\x00-\x20\x7f"'`=<>]+$/.test(value)) token = token.slice(0, -part[1].length) + '"' + value + '"';
      }
      key += token; at = attribute.lastIndex;
    }
    const end = head[1] ? endEnd : startEnd; end.lastIndex = at;
    const close = end.exec(html); if (!close) return null;
    key += close[0]; at = end.lastIndex;
  }
  return key;
}
function sameCommentHtml(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  if (expected === actual) return true;
  const key = normalizeParagraphSpacing(attributeQuoteKey(expected));
  return key !== null && key === normalizeParagraphSpacing(attributeQuoteKey(actual));
}
async function planFor(roots, id, options) {
  const state = readRequirements(roots, id); requireThat(state?.review?.snapshot === state.snapshot, 'Review/source binding is incomplete.');
  const source = readRequirementsSource(roots, state), draft = readChatReview(roots, state);
  requireThat(draft.version === 2, 'Assign severity and save a version-2 chat draft before posting. Previous unrated drafts remain readable.');
  requireThat(source.origin, 'Local requirements have no originating story destination; review remains local.');
  const client = requirementsClient(roots, options); await requireDestination(client, source.origin);
  const mentions = await resolveTeamMentions(client, draft.mentions), comment = renderComment(draft, state, source, mentions);
  const origin = source.origin, url = `${origin.organizationUrl}/${encodeURIComponent(origin.project)}/_workitems/edit/${origin.storyId}`;
  const payload = {version: 1, consumer: state.consumer, snapshot: state.snapshot, inventory: state.head, reviewId: state.review.reviewId, draft: state.review.revision,
    destination: origin, url, mentions, summary: renderReviewSummary(draft), comment: comment.text, table: renderChatTable(draft, state, source),
    writes: [{method: 'POST', route: `wit/workitems/${origin.storyId}/comments?format=html&api-version=7.1-preview.4`, body: {text: comment.html}}]};
  return {state, source, client, draft, plan: {...payload, fingerprint: fingerprint(payload)}};
}
async function requireDestination(client, origin) {
  const project = await client.projectIdentity();
  requireThat(client.configuration.organizationUrl === origin.organizationUrl && project.id.toLowerCase() === origin.projectId.toLowerCase(), 'Comment destination differs from the originating story project.');
}
export async function requirementsTeamMembers(roots, id, options = {}) {
  const state = readRequirements(roots, id); requireThat(state, 'Prepare requirements before resolving team members.');
  const source = readRequirementsSource(roots, state); requireThat(source.origin, 'Local requirements have no originating team directory.');
  const client = requirementsClient(roots, options); await requireDestination(client, source.origin);
  return projectMentionCandidates(client);
}
async function fresh(roots, source, options) {
  const current = await captureRequirements(roots, source.request, options);
  const relevant = value => fingerprint({
    origin: value.origin,
    parts: value.parts.map(part => part.sourceId === 'story' ? {...part, revision: null} : part),
    links: (value.links ?? []).map(link => link.sourceId === 'story' ? {...link, revision: null} : link),
    revisions: value.revisions.filter(row => row.id !== 'story'),
    omissions: value.omissions.filter(row => row.reason !== 'not-selected')
  });
  requireThat(relevant(current) === relevant(source) && !current.omissions.some(item => !['absent', 'not-selected'].includes(item.reason)), 'Requirements/discussion changed or freshness is incomplete. Refresh and reconfirm exact final text.');
}
export async function previewRequirementsComment(roots, id, options = {}) {
  const {source, plan, client} = await planFor(roots, id, options);
  await fresh(roots, source, {...options, client});
  return {mode: 'preview', ...plan, differences: reviewDifferences(roots, readRequirements(roots, id))};
}
async function reconcile(roots, id, client, attempt, selectedCommentId) {
  await requireDestination(client, attempt.plan.destination);
  let acknowledged = attempt.commentId;
  if (!acknowledged && attempt.receipt) {
    const {route, method, body} = attempt.plan.writes[0];
    const request = adoRequestFingerprint(route, method, body);
    acknowledged = client.receiptEvents(attempt.receipt).find(event => event.event === 'acknowledged' && event.operation === 'create-comment' && event.requestFingerprint === request)?.identity?.commentId;
  }
  const candidates = acknowledged ? [] : (await readStoryComments(client, attempt.plan.destination.storyId)).filter(comment => !comment.deleted && !attempt.beforeIds.includes(comment.id) && sameCommentHtml(attempt.plan.writes[0].body.text, comment.text));
  const identity = acknowledged ?? selectedCommentId;
  if (identity !== undefined) {
    const commentId = adoId(identity);
    requireThat(!attempt.beforeIds.includes(commentId) && (acknowledged || candidates.some(comment => comment.id === commentId)), 'Selected or acknowledged comment does not match the exact attempted payload and destination.');
    const after = await client.read(`wit/workitems/${attempt.plan.destination.storyId}/comments/${commentId}?api-version=7.1-preview.4`);
    requireThat(adoId(after.id ?? after.commentId) === commentId && after.workItemId === attempt.plan.destination.storyId && !after.isDeleted, 'Comment reconciliation readback mismatch in identity.');
    requireThat(sameCommentHtml(attempt.plan.writes[0].body.text, after.text), 'Comment readback does not match the approved text.');
    verifyCommentMentions(after, attempt.plan.mentions ?? []);
    const result = {mode: 'completed', fingerprint: attempt.plan.fingerprint, commentId, url: attempt.plan.url + '?discussionId=' + commentId, receipt: attempt.receipt, reconciled: true};
    writeJson(pendingPath(roots, id), {...attempt, status: 'completed', commentId, result}); return result;
  }
  // An identical new comment is only a candidate, not proof of this request's authorship.
  return {mode: 'reconciliation-required', fingerprint: attempt.plan.fingerprint, candidates: candidates.map(comment => ({commentId: comment.id, url: attempt.plan.url + '?discussionId=' + comment.id})), receipt: attempt.receipt, detail: 'No automatic replay. Resolve the attempt and, if found, identify its exact comment ID.'};
}
export async function reconcileRequirementsComment(roots, id, {commentId, ...options} = {}) {
  const release = lockRequirements(roots, id);
  try {
    const path = pendingPath(roots, id); requireThat(existsSync(path), 'No comment attempt to reconcile.');
    const attempt = readAttempt(path); if (attempt.status === 'completed') return attempt.result;
    return await reconcile(roots, id, requirementsClient(roots, options), attempt, commentId);
  } finally {release();}
}
export async function publishRequirementsComment(roots, id, {approval, ...options} = {}) {
  const release = lockRequirements(roots, id);
  try {
    // Resolve unfinished attempts first, even if the source/draft/roster has since changed.
    const path = pendingPath(roots, id), previous = existsSync(path) ? readAttempt(path) : null;
    const current = readRequirements(roots, id);
    if (previous?.status === 'completed' && previous.plan.fingerprint === approval && current?.review?.revision === previous.plan.draft
      && current.snapshot === previous.plan.snapshot && current.head === previous.plan.inventory) {
      await requireDestination(requirementsClient(roots, options), previous.plan.destination);
      return previous.result;
    }
    if (previous && previous.status !== 'completed' && previous.status !== 'not-executed') return await reconcile(roots, id, requirementsClient(roots, options), previous);
    const {source, plan, client, draft} = await planFor(roots, id, options);
    requireThat(typeof approval === 'string' && approval === plan.fingerprint, 'Explicit confirmation must match the exact preview text, destination, reviewed source and ordered writes.');
    await requireDestination(client, source.origin); await fresh(roots, source, {...options, client});
    requireThat(fingerprint(await resolveTeamMentions(client, draft.mentions)) === fingerprint(plan.mentions), 'Mention recipients changed before dispatch. Preview and reconfirm.');
    const before = await readStoryComments(client, source.origin.storyId);
    requireThat(fingerprint(before) === source.revisions.find(item => item.id === 'discussion')?.revision, 'Discussion changed immediately before dispatch; refresh and reconfirm.');
    const delivery = client.delivery('story-comment', true, plan.fingerprint);
    const attempt = {version: 1, status: 'dispatching', plan, beforeIds: before.map(comment => comment.id), receipt: delivery.receipt};
    if (previous) writeJson(consumerPath(roots, `.harness/state/requirements/${id}/comment-history/${previous.plan.fingerprint}.json`), previous);
    writeJson(path, attempt);
    try {
      const write = plan.writes[0], response = await delivery.write('create-comment', write.route, write.body, {method: 'POST', onIdentity(identity) {attempt.commentId = identity.commentId; writeJson(path, attempt);}});
      const commentId = adoId(response.id ?? response.commentId);
      requireThat(response.workItemId === source.origin.storyId && sameCommentHtml(write.body.text, response.text), 'Comment acknowledgement mismatch.');
      const after = await client.read(`wit/workitems/${source.origin.storyId}/comments/${commentId}?api-version=7.1-preview.4`);
      requireThat(adoId(after.id ?? after.commentId) === commentId && after.workItemId === source.origin.storyId && sameCommentHtml(write.body.text, after.text) && !after.isDeleted, 'Comment readback mismatch.');
      verifyCommentMentions(after, plan.mentions);
      delivery.verified({commentId}); const receipt = delivery.finish();
      const result = {mode: 'completed', fingerprint: plan.fingerprint, commentId, url: plan.url + '?discussionId=' + commentId, receipt: receipt.receipt};
      writeJson(path, {...attempt, status: 'completed', result}); return result;
    } catch (error) {
      attempt.status = error.delivery?.effect === 'not-executed' ? 'not-executed' : 'uncertain'; writeJson(path, attempt);
      return {mode: attempt.status, fingerprint: plan.fingerprint, receipt: delivery.receipt,
        ...(attempt.commentId ? {commentId: attempt.commentId, url: plan.url + '?discussionId=' + attempt.commentId} : {}),
        detail: error.delivery?.diagnostic ?? (error.code ? 'Comment readback or local receipt failed. Reconcile this attempt.' : error.message)};
    }
  } finally {release();}
}
