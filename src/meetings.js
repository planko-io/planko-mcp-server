/**
 * Reuniões (PL389) — pure render helpers for the read-only meeting tools, no I/O.
 *
 * Endpoints (user API key):
 *   GET /mcp-project-sync/meetings?search=&cursor=   { results: [...], nextCursor }
 *   GET /mcp-project-sync/meetings/:id               meeting + summary, suggestions[], speakers[]
 *   GET /mcp-project-sync/meetings/:id/segments      { segments: [{ part, kind, speaker, startMs, text }] }
 *
 * Times of segments and suggestions are ms on the meeting timeline (recorded time since the
 * start of the first part). Dates are shown in Planko's timezone (America/Sao_Paulo).
 */

const TIME_ZONE = 'America/Sao_Paulo';

export const MEETING_STATUS_LABELS = {
  recording: 'recording',
  paused: 'paused',
  uploading: 'uploading audio',
  processing: 'processing',
  ready: 'ready',
  short: 'too short to summarize',
  failed: 'processing failed',
};

const IN_PROGRESS = new Set(['recording', 'paused', 'uploading', 'processing']);

const DEFAULT_SPEAKERS = { me: 'Eu', others: 'Outros' };

export function statusLabel(status) {
  return MEETING_STATUS_LABELS[status] || status || 'unknown';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Meeting-timeline ms → `mm:ss`, or `h:mm:ss` from one hour on. */
export function formatClock(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

/** Recorded ms → `30 s` / `42 min` / `1 h 05 min`. */
export function formatDuration(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return '—';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin} min`;
  return `${Math.floor(totalMin / 60)} h ${pad2(totalMin % 60)} min`;
}

/** ISO date → `YYYY-MM-DD HH:MM` in America/Sao_Paulo. */
export function formatDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** key → renamed speaker name, from the meeting's `speakers[]`. */
export function speakerNames(meeting) {
  const map = new Map();
  for (const s of (meeting && meeting.speakers) || []) {
    if (s && s.key && s.name) map.set(s.key, s.name);
  }
  return map;
}

/** Renamed name, else me → Eu, others → Outros, sN → Falante N; null for mono lines. */
export function speakerLabel(key, names = new Map()) {
  if (!key) return null;
  if (names.has(key)) return names.get(key);
  if (DEFAULT_SPEAKERS[key]) return DEFAULT_SPEAKERS[key];
  const m = /^s(\d+)$/.exec(key);
  return m ? `Falante ${m[1]}` : key;
}

function linkLines(m) {
  const out = [];
  if (m.hasEvent || (m.gcal && m.gcal.eventId)) {
    out.push(`calendar event: ${(m.gcal && m.gcal.title) || 'linked'}`);
  }
  if (m.projectId) out.push(`project: ${m.projectId}`);
  return out;
}

/**
 * List page: the back returns up to 50 meetings; the tool shows `limit` of them. When it cuts,
 * the next cursor is the startedAt of the last meeting shown (the back pages by startedAt < cursor).
 */
export function renderMeetingList(res, { limit, search } = {}) {
  const all = Array.isArray(res && res.results) ? res.results : [];
  const shown = all.slice(0, limit);
  const nextCursor = all.length > shown.length ? shown[shown.length - 1].startedAt : (res && res.nextCursor) || null;
  if (!shown.length) {
    return search ? `No meetings found for "${search}".` : 'No meetings found.';
  }
  const lines = [`${shown.length} meeting${shown.length === 1 ? '' : 's'} (newest first):`, ''];
  for (const m of shown) {
    const details = [
      formatDateTime(m.startedAt),
      formatDuration(m.recordedMs),
      statusLabel(m.status),
      ...linkLines(m),
    ];
    if (m.pendingCount) details.push(`${m.pendingCount} pending suggestion${m.pendingCount === 1 ? '' : 's'}`);
    lines.push(`- ${m.title || '(untitled)'} [${m.id}]`);
    lines.push(`  ${details.join(' · ')}`);
  }
  if (nextCursor) {
    lines.push('', `More meetings available. nextCursor: ${nextCursor} (pass it as cursor to see older ones)`);
  }
  return lines.join('\n');
}

function summaryLines(m) {
  const s = m.summary;
  const points = (s && s.points) || [];
  const withYou = (s && s.withYou) || [];
  if (!points.length && !withYou.length) {
    if (IN_PROGRESS.has(m.status)) return ['No summary yet: the meeting is still being processed.'];
    if (m.status === 'short') return ['No summary: the recording was too short.'];
    if (m.status === 'failed') return ['No summary: processing failed.'];
    return ['No summary.'];
  }
  const out = points.map((p) => `- ${p}`);
  if (withYou.length) {
    if (out.length) out.push('');
    out.push('Involving you:', ...withYou.map((p) => `- ${p}`));
  }
  return out;
}

function suggestionLines(m) {
  const list = Array.isArray(m.suggestions) ? m.suggestions : [];
  if (!list.length) return ['No suggested tasks.'];
  const out = [];
  for (const s of list) {
    const p = s.payload || {};
    const extra = [];
    if (s.startMs != null) extra.push(`[${formatClock(s.startMs)}]`);
    if (p.datePlain) extra.push(`date ${p.datePlain}`);
    if (p.priority != null) extra.push(`priority ${p.priority}`);
    out.push(`- [${s.status || 'pending'}] ${p.title || '(untitled)'}${extra.length ? ` — ${extra.join(' · ')}` : ''}`);
    if (s.quote) out.push(`  "${s.quote}"`);
    if (p.description) out.push(`  ${p.description}`);
  }
  return out;
}

/** Detail of one meeting: header, summary and suggested tasks. Never the transcript. */
export function renderMeeting(m) {
  const list = Array.isArray(m.suggestions) ? m.suggestions : [];
  const pending = list.filter((s) => s.status === 'pending').length;
  const links = linkLines(m).map((l) => l.charAt(0).toUpperCase() + l.slice(1));
  return [
    `# ${m.title || '(untitled)'}`,
    '',
    `Id: ${m.id}`,
    `Date: ${formatDateTime(m.startedAt)}`,
    `Duration: ${formatDuration(m.recordedMs)}`,
    `Status: ${statusLabel(m.status)}`,
    ...links,
    '',
    '## Summary',
    '',
    ...summaryLines(m),
    '',
    `## Suggested tasks (${list.length}, ${pending} pending)`,
    '',
    ...suggestionLines(m),
    '',
    `Transcript: call planko_get_meeting_transcript with meetingId ${m.id}.`,
  ].join('\n');
}

/**
 * Final lines replace the live lines of their part (the back already drops live lines of
 * transcribed parts; this keeps it true if both come back). `kind`: final | live | mixed | none.
 */
export function selectTranscript(segments = []) {
  const finalParts = new Set(segments.filter((s) => s.kind === 'final').map((s) => s.part));
  const kept = segments
    .filter((s) => s.kind === 'final' || !finalParts.has(s.part))
    .sort((a, b) => a.startMs - b.startMs);
  const finals = kept.filter((s) => s.kind === 'final').length;
  let kind = 'none';
  if (kept.length) kind = finals === kept.length ? 'final' : finals === 0 ? 'live' : 'mixed';
  return { segments: kept, kind };
}

/**
 * Lines `[mm:ss] Speaker: text` of the window [fromMs, toMs), whole lines up to maxChars
 * (at least one line, so a continuation always advances). `nextFromMs` = start of the first
 * line left out.
 */
export function renderTranscript(meeting, segments, { fromMs = 0, toMs, maxChars = 40000 } = {}) {
  const names = speakerNames(meeting);
  const inWindow = segments.filter((s) => s.startMs >= fromMs && (toMs == null || s.startMs < toMs));
  const lines = [];
  let used = 0;
  let nextFromMs = null;
  for (const s of inWindow) {
    const who = speakerLabel(s.speaker, names);
    const line = `[${formatClock(s.startMs)}] ${who ? `${who}: ` : ''}${s.text}`;
    if (lines.length && used + line.length + 1 > maxChars) {
      nextFromMs = s.startMs;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  return { lines, truncated: nextFromMs != null, nextFromMs, total: inWindow.length };
}

const KIND_LABELS = {
  final: 'Final transcript (from the processed recording).',
  live: 'Live transcript (captured during the recording; the final transcript is not available).',
  mixed: 'Final transcript where available; live transcript for the parts not processed yet.',
};

/** Whole tool output of planko_get_meeting_transcript. */
export function renderTranscriptOutput(meeting, segmentsRes, opts = {}) {
  const raw = Array.isArray(segmentsRes && segmentsRes.segments) ? segmentsRes.segments : [];
  const { segments, kind } = selectTranscript(raw);
  const header = [`# Transcript: ${meeting.title || '(untitled)'} [${meeting.id}]`];
  header.push(`Status: ${statusLabel(meeting.status)}`);
  if (IN_PROGRESS.has(meeting.status)) {
    header.push(
      meeting.status === 'recording' || meeting.status === 'paused'
        ? 'The meeting is still recording: the transcript is partial.'
        : 'The meeting is still being processed: the final transcript may replace this one.'
    );
  }
  if (kind === 'none') {
    return [...header, '', 'No transcript lines for this meeting yet.'].join('\n');
  }
  header.push(`Kind: ${kind}. ${KIND_LABELS[kind]}`);
  const out = renderTranscript(meeting, segments, opts);
  if (opts.fromMs || opts.toMs != null) {
    header.push(
      `Window: from ${formatClock(opts.fromMs || 0)}${opts.toMs != null ? ` to ${formatClock(opts.toMs)}` : ''}.`
    );
  }
  if (!out.lines.length) {
    return [...header, '', 'No transcript lines in this window.'].join('\n');
  }
  const body = [...header, '', ...out.lines];
  if (out.truncated) {
    body.push(
      '',
      `[... truncated at ${opts.maxChars} characters: the transcript continues at ${formatClock(out.nextFromMs)}. ` +
        `Call again with fromMs: ${out.nextFromMs} to read on.]`,
      `nextFromMs: ${out.nextFromMs}`
    );
  }
  return body.join('\n');
}

/** 403 → module not available; 404 → meeting not found; else the prefixed backend message. */
export function describeMeetingError(err, prefix, meetingId) {
  if (err && err.status === 403) {
    return 'The Reuniões (meetings) module is not available for this account.';
  }
  if (err && err.status === 404) {
    return meetingId ? `Meeting ${meetingId} not found.` : `${prefix}: meetings are not available on this server (404).`;
  }
  return `${prefix}: ${err && err.message ? err.message : String(err)}`;
}
