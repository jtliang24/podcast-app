import type { TranscriptRef } from '../types.ts';
import type { SpeechResult, SpokenPhrase } from './speechChunks';

/** Transcript formats the player can show, by preference (lower is better). SRT has two common types. */
const FORMAT_RANK = new Map([
  ['text/vtt', 0],
  ['application/x-subrip', 1],
  ['application/srt', 1],
  ['application/json', 2],
  ['text/html', 3],
  ['text/plain', 4],
]);

/** The media type without parameters, lowercased: `Text/VTT; charset=utf-8` becomes `text/vtt`. */
export function transcriptFormat(type: string): string {
  return type.split(';')[0].trim().toLowerCase();
}

function primaryLanguage(tag: string | undefined): string | undefined {
  return tag?.split(/[-_]/)[0].trim().toLowerCase() || undefined;
}

/**
 * Picks the transcript to show: one in the reader's language first (matched on the primary subtag, so `en`
 * matches `en-US`), then by format: WebVTT, SRT, JSON, HTML, plain text. Unknown formats are never picked.
 * Ties keep feed order.
 */
export function pickTranscript(list: TranscriptRef[] | undefined, language?: string): TranscriptRef | undefined {
  const wanted = primaryLanguage(language);
  let best: TranscriptRef | undefined;
  let bestScore = Infinity;
  for (const transcript of list ?? []) {
    const rank = FORMAT_RANK.get(transcriptFormat(transcript.type));
    if (rank === undefined) continue;
    const matches = wanted !== undefined && primaryLanguage(transcript.language) === wanted;
    const score = (matches ? 0 : 10) + rank;
    if (score < bestScore) {
      best = transcript;
      bestScore = score;
    }
  }
  return best;
}

/** One piece of a transcript: a cue, or a paragraph after grouping. Times are in seconds. */
export interface Segment {
  /** A display-only interval of audio with no published cues, such as an inserted ad. */
  gap?: boolean;
  /** The download lacks this speech, so it has no playback time of its own. */
  skipped?: boolean;
  /** The timing here is only known roughly. */
  approximate?: boolean;
  /** Published start of an adjusted paragraph, used when correcting it again. */
  cueStart?: number;
  start?: number;
  end?: number;
  speaker?: string;
  text: string;
}

/** Turns an untrusted HTML string into sanitized HTML. In the app this is DOMPurify with `TRANSCRIPT_HTML_CONFIG`. */
export type HtmlSanitizer = (html: string) => string;

/**
 * The DOMPurify settings for HTML transcripts: only the tags that carry transcript structure, and no
 * attributes except `datetime` on `<time>` (DOMPurify drops event handlers, links and scripts).
 */
export const TRANSCRIPT_HTML_CONFIG = {
  ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'cite', 'time', 'span'],
  ALLOWED_ATTR: ['datetime'],
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '', rlm: '',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
};

/** Decodes character references (`&amp;`, `&#39;`, `&#x27;`...) as text, without touching the DOM. Unknown ones are kept. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return valid ? String.fromCodePoint(code) : '�';
  });
}

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

/** `HH:MM:SS.mmm`, `MM:SS.mmm` or `M:SS`, with `.` or `,` before the fraction, in seconds. */
export function parseTimestamp(value: string): number | undefined {
  const match = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,](\d+))?$/.exec(value.trim());
  if (!match) return undefined;
  const [, hours, minutes, seconds, fraction] = match;
  return Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds) + (fraction ? Number(`0.${fraction}`) : 0);
}

/** A `<time datetime>` value: a timestamp, or an ISO 8601 duration such as `PT1M2.5S`. */
function parseDatetime(value: string): number | undefined {
  const timestamp = parseTimestamp(value);
  if (timestamp !== undefined) return timestamp;
  const match = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(value.trim());
  if (!match || match[0].length <= 2) return undefined;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

const byStart = (segments: Segment[]) => segments.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));

/** Whisper windows can overlap. Keep the decoded times and order the cues for playback and seeking. */
export function speechSegments({ phrases, duration }: SpeechResult): SpokenPhrase[] {
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const segments: SpokenPhrase[] = [];
  for (const phrase of phrases) {
    const text = collapse(phrase.text);
    const start = phrase.start;
    const end = Math.min(phrase.end, duration);
    if (!text || text === '[BLANK_AUDIO]') continue;
    if (!Number.isFinite(start) || !Number.isFinite(phrase.end) || start < 0 || end <= start) continue;
    segments.push({ text, start, end });
  }
  return segments.sort((a, b) => a.start - b.start);
}

/** Cue lines longer than this are cut off: no real caption line is, and it bounds the work per line. */
export const MAX_CUE_LINE_LENGTH = 10_000;

/**
 * Removes every `open`…`close` span (as `/<[^>]*>/g` does for tags) in linear time; a regex with `[^>]*`
 * backtracks quadratically on a long line with many `<` and no `>`. An `open` with no `close` after it stays.
 */
function stripDelimited(text: string, open: string, close: string): string {
  let result = '';
  let position = 0;
  for (let start = text.indexOf(open); start >= 0; start = text.indexOf(open, position)) {
    const end = text.indexOf(close, start + open.length);
    // No `close` after this `open` means none after a later one either.
    if (end < 0) break;
    result += text.slice(position, start);
    position = end + close.length;
  }
  return result + text.slice(position);
}

/** A `<v Speaker>` or `<v.class Speaker>` tag, matched at one `<`; group 1 is the speaker. */
const VOICE_TAG = /<v(?:\.[^\s>]*)?(?:\s([^>]*))?>/y;

/**
 * The speaker named by the first `<v>` tag in a cue line, or `undefined` when there is none. `VOICE_TAG` is
 * only tried at a `<` with a `>` after it, where it matches or fails right away, so this takes linear time.
 */
function cueVoice(line: string): string | undefined {
  const last = line.lastIndexOf('>');
  for (let start = line.indexOf('<'); start >= 0 && start < last; start = line.indexOf('<', start + 1)) {
    VOICE_TAG.lastIndex = start;
    const voice = VOICE_TAG.exec(line);
    if (voice) return voice[1] ?? '';
  }
  return undefined;
}

/**
 * WebVTT (`vtt`) or SRT cues. Blocks are separated by blank lines; a block is a cue when it has a
 * `start --> end` line, so the WebVTT header, `NOTE`, `STYLE` and `REGION` blocks, cue ids, SRT counters and
 * cue settings are skipped. `<v Speaker>` (also `<v.class Speaker>`) sets the speaker; other tags, SRT
 * `{\an8}` overrides and blank cues are removed. A cue with lines from several voices becomes one segment each.
 * Lines are cut off at `MAX_CUE_LINE_LENGTH`.
 */
function parseCues(text: string, vtt: boolean): Segment[] {
  const segments: Segment[] = [];
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/);
  for (const block of blocks) {
    const lines = block.split('\n');
    if (vtt && /^(WEBVTT|NOTE|STYLE|REGION)(\s|$)/.test(lines[0].trim())) continue;
    const timing = lines.findIndex(line => line.includes('-->'));
    if (timing < 0) continue;
    const [from, rest] = lines[timing].split('-->');
    const start = parseTimestamp(from);
    const end = parseTimestamp(rest.trim().split(/\s+/)[0] ?? '');
    if (start === undefined || end === undefined) continue;
    let speaker: string | undefined;
    let current: Segment | undefined;
    for (const fullLine of lines.slice(timing + 1)) {
      const line = fullLine.slice(0, MAX_CUE_LINE_LENGTH);
      const voice = vtt ? cueVoice(line) : undefined;
      if (voice !== undefined) speaker = collapse(decodeEntities(voice)) || undefined;
      const words = collapse(decodeEntities(stripDelimited(stripDelimited(line, '<', '>'), '{\\', '}')));
      if (!words) continue;
      if (current && current.speaker === speaker) current.text += ` ${words}`;
      else {
        current = { start, end, ...(speaker ? { speaker } : {}), text: words };
        segments.push(current);
      }
    }
  }
  return byStart(segments);
}

const seconds = (value: unknown) => {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 0 ? number : undefined;
};

/** A Podcasting 2.0 JSON transcript: `{ segments: [{ speaker, startTime, endTime, body }] }`. Invalid entries are skipped. */
function parseJsonTranscript(text: string): Segment[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : (data as { segments?: unknown } | null)?.segments;
  if (!Array.isArray(list)) return [];
  const segments: Segment[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const { speaker, startTime, endTime, body } = item as Record<string, unknown>;
    const words = typeof body === 'string' ? collapse(body) : '';
    const start = seconds(startTime);
    if (!words || start === undefined) continue;
    const end = seconds(endTime);
    const name = typeof speaker === 'string' ? collapse(speaker) : '';
    segments.push({ start, ...(end !== undefined && end >= start ? { end } : {}), ...(name ? { speaker: name } : {}), text: words });
  }
  return byStart(segments);
}

/** A piece of HTML: text (a `<` that starts no tag or comment is text too), or a start or end tag. */
type HtmlToken = { text: string; tag?: undefined } | { text?: undefined; tag: string; closing: boolean; attributes: string };

const isTagNameStart = (char: string | undefined) => !!char && /[a-z]/i.test(char);
const isTagNameChar = (char: string) => /[\w-]/.test(char);

/**
 * Splits HTML into text and tags (`<name attributes>` or `</name>`), dropping comments. This is what
 * `/<!--[\s\S]*?-->|<(\/?)([a-z][\w-]*)([^>]*)>|([^<]+)|</gi` matches, but in linear time: that regex scans to
 * the end of the input at every `<` when there is no `>` (or `-->`) after it.
 */
function* htmlTokens(html: string): Generator<HtmlToken> {
  // The first `>` and `-->` at or after the last search, `-1` when there is none (and so none later either).
  let tagEnd = -2;
  let commentEnd = -2;
  const findTagEnd = (from: number) => {
    if (tagEnd !== -1 && tagEnd < from) tagEnd = html.indexOf('>', from);
    return tagEnd;
  };
  const findCommentEnd = (from: number) => {
    if (commentEnd !== -1 && commentEnd < from) commentEnd = html.indexOf('-->', from);
    return commentEnd;
  };
  // Text runs up to the next tag or comment; a `<` that starts neither stays in it.
  let textStart = 0;
  for (let open = html.indexOf('<'); open >= 0; open = html.indexOf('<', open + 1)) {
    let end = -1;
    let tag: HtmlToken | undefined;
    if (html.startsWith('<!--', open)) {
      const commentClose = findCommentEnd(open + 4);
      if (commentClose >= 0) end = commentClose + 3;
    }
    const closing = html[open + 1] === '/';
    const nameStart = closing ? open + 2 : open + 1;
    if (end < 0 && isTagNameStart(html[nameStart])) {
      let nameEnd = nameStart + 1;
      while (nameEnd < html.length && isTagNameChar(html[nameEnd])) nameEnd++;
      const tagClose = findTagEnd(nameEnd);
      if (tagClose >= 0) {
        tag = { tag: html.slice(nameStart, nameEnd), closing, attributes: html.slice(nameEnd, tagClose) };
        end = tagClose + 1;
      }
    }
    if (end < 0) continue;
    if (open > textStart) yield { text: html.slice(textStart, open) };
    if (tag) yield tag;
    textStart = end;
    open = end - 1;
  }
  if (textStart < html.length) yield { text: html.slice(textStart) };
}

/** Elements whose content is never transcript text, should any survive sanitizing. */
const DROPPED_CONTENT = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'object', 'svg', 'math', 'textarea', 'title', 'head']);

/**
 * An HTML transcript, sanitized with `sanitize` first and then read as text only: the result never contains
 * markup. Paragraphs come from `<p>` (or `<br><br>`). A `<cite>` names the speaker of what follows (a trailing
 * colon is dropped) and a `<time>` (its `datetime`, or its text, e.g. `1:02`) sets the next paragraph's start.
 * Timed paragraphs without an end get the next one's start.
 */
export function parseHtmlTranscript(html: string, sanitize: HtmlSanitizer): Segment[] {
  const clean = sanitize(html);
  const segments: Segment[] = [];
  let text = '';
  let speaker: string | undefined;
  let start: number | undefined;
  let inside: 'cite' | 'time' | undefined;
  let captured = '';
  let datetime: number | undefined;
  let dropped: { tag: string; depth: number } | undefined;
  let lastWasBreak = false;

  const flush = () => {
    const words = collapse(text);
    text = '';
    if (!words) return;
    segments.push({ ...(start !== undefined ? { start } : {}), ...(speaker ? { speaker } : {}), text: words });
    start = undefined;
  };

  for (const token of htmlTokens(clean)) {
    if (dropped) {
      if (token.tag !== undefined && token.tag.toLowerCase() === dropped.tag) dropped.depth += token.closing ? -1 : 1;
      if (dropped.depth === 0) dropped = undefined;
      continue;
    }
    if (token.text !== undefined) {
      const decoded = decodeEntities(token.text);
      if (inside) captured += decoded;
      else text += decoded;
      if (decoded.trim()) lastWasBreak = false;
      continue;
    }
    const tag = token.tag.toLowerCase();
    const { closing, attributes } = token;
    if (DROPPED_CONTENT.has(tag) && !closing && !attributes.trim().endsWith('/')) {
      dropped = { tag, depth: 1 };
    } else if (tag === 'p') {
      flush();
    } else if (tag === 'br') {
      if (lastWasBreak) flush();
      else text += ' ';
      lastWasBreak = !lastWasBreak;
      continue;
    } else if ((tag === 'cite' || tag === 'time') && !closing) {
      inside = tag;
      captured = '';
      const value = tag === 'time' ? /\bdatetime\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes) : null;
      datetime = value ? parseDatetime(decodeEntities(value[1] ?? value[2] ?? value[3])) : undefined;
    } else if (tag === inside && closing) {
      const value = collapse(captured);
      if (inside === 'cite') speaker = value.replace(/\s*:$/, '') || speaker;
      else start = datetime ?? parseTimestamp(value) ?? start;
      inside = undefined;
    }
    lastWasBreak = false;
  }
  flush();

  let next: number | undefined;
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index];
    if (segment.start === undefined) continue;
    if (next !== undefined && next >= segment.start) segment.end = next;
    next = segment.start;
  }
  return segments;
}

/** Plain text, split into paragraphs at blank lines (or at every line break when there are none). Untimed. */
function parsePlainText(text: string): Segment[] {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const parts = /\n[ \t]*\n/.test(normalized) ? normalized.split(/\n[ \t]*\n/) : normalized.split('\n');
  return parts.map(collapse).filter(Boolean).map(part => ({ text: part }));
}

/**
 * Parses a transcript file of the given media type into segments. Unknown types give none. HTML is passed
 * through `sanitizeHtml` (the app uses DOMPurify) and then reduced to text.
 */
export function parseTranscript(text: string, type: string, sanitizeHtml: HtmlSanitizer = html => html): Segment[] {
  switch (transcriptFormat(type)) {
    case 'text/vtt': return parseCues(text, true);
    case 'application/x-subrip':
    case 'application/srt': return parseCues(text, false);
    case 'application/json': return parseJsonTranscript(text);
    case 'text/html': return parseHtmlTranscript(text, sanitizeHtml);
    case 'text/plain': return parsePlainText(text);
    default: return [];
  }
}

/** Grouping limits: a new paragraph starts after a pause this long or once a paragraph would run longer. */
export const PARAGRAPH_GAP = 2;
export const PARAGRAPH_LENGTH = 30;

/**
 * Joins timed cues into readable paragraphs: consecutive cues by the same speaker (or both without one) stay
 * together while the pause between them is under 2 s and the paragraph spans at most about 30 s. Untimed
 * segments pass through unchanged and end the paragraph before them. The input is not modified.
 */
export function groupSegments(segments: readonly Segment[], breaks?: ReadonlySet<number>): Segment[] {
  const paragraphs: Segment[] = [];
  let current: Segment | undefined;
  for (const segment of segments) {
    if (segment.start === undefined) {
      paragraphs.push(segment);
      current = undefined;
      continue;
    }
    const end = segment.end ?? segment.start;
    if (
      current?.start !== undefined
      && (segment.skipped || !breaks?.has(segment.start))
      && current.speaker === segment.speaker
      && current.skipped === segment.skipped
      && current.approximate === segment.approximate
      && segment.start - (current.end ?? current.start) < PARAGRAPH_GAP
      && end - current.start <= PARAGRAPH_LENGTH
    ) {
      current.text += ` ${segment.text}`;
      current.end = Math.max(current.end ?? current.start, end);
    } else {
      current = { ...segment };
      paragraphs.push(current);
    }
  }
  return paragraphs;
}

/**
 * The paragraphs to show for a transcript file. Caption formats (WebVTT, SRT, JSON) are grouped with
 * `groupSegments`; HTML and plain text already come in paragraphs.
 */
export function transcriptParagraphs(text: string, type: string, sanitizeHtml?: HtmlSanitizer): Segment[] {
  const segments = parseTranscript(text, type, sanitizeHtml);
  return groupTranscriptCues(type) ? groupSegments(segments) : segments;
}

export function groupTranscriptCues(type: string): boolean {
  const format = transcriptFormat(type);
  return format !== 'text/html' && format !== 'text/plain';
}

export interface TimingCorrection {
  cueStart: number;
  mediaTime: number;
}

/** Audio the transcript doesn't have, in playback time. */
export interface AudioGap {
  /** The published cue that follows it. Omitted after the last cue. */
  cueStart?: number;
  start: number;
  end: number;
}

/** Cues the download doesn't have, as indexes from `from` up to but not including `to`. */
export interface SkippedCues {
  from: number;
  to: number;
}

/** Everything the alignment knows about a download's timing. */
export interface TranscriptTiming {
  corrections: readonly TimingCorrection[];
  gaps?: readonly AudioGap[];
  skipped?: readonly SkippedCues[];
  /** Playback ranges where the timing is only known roughly. */
  approximate?: readonly { start: number; end: number }[];
}

/** A manual correction replaces an automatic match at the same published time. */
export function mergeTimingCorrections(
  automatic: readonly TimingCorrection[], manual: readonly TimingCorrection[],
): TimingCorrection[] {
  const byCue = new Map<number, TimingCorrection>();
  for (const correction of automatic) byCue.set(correction.cueStart, correction);
  for (const correction of manual) byCue.set(correction.cueStart, correction);
  return [...byCue.values()].sort((a, b) => a.cueStart - b.cueStart);
}

/**
 * Apply each anchor through the cue before the next one. Work from the published cues on every pass
 * so adjusting a paragraph twice never compounds offsets. Reject the entire change if any cue would
 * move backwards or outside the audio. Cues with the same published time can share a timestamp.
 * Skipped cues take the time playback reaches next, and an anchor on one of them puts it back.
 */
export function applyTimingCorrections(
  segments: readonly Segment[], corrections: readonly TimingCorrection[], duration: number, group = true,
  skipped: readonly SkippedCues[] = [],
): Segment[] | null {
  if (!corrections.length && !skipped.length) return group ? groupSegments(segments) : [...segments];
  const limit = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
  const adjusted: Segment[] = [];
  const breaks = new Set<number>();
  let next = 0;
  let offset = 0;
  let previousCue = -1;
  let previousTime = -1;
  let restored: SkippedCues | undefined;
  for (const [i, segment] of segments.entries()) {
    const cueStart = segment.start;
    if (cueStart === undefined || !Number.isFinite(cueStart) || cueStart < 0 || cueStart < previousCue) return null;
    const anchor = corrections[next];
    const matches = anchor?.cueStart === cueStart;
    if (matches) {
      if (cueStart === previousCue) return null;
      offset = anchor.mediaTime - cueStart;
      next++;
    }
    const removed = skipped.find(range => i >= range.from && i < range.to);
    if (removed && matches) restored = removed;
    if (removed && removed !== restored) {
      adjusted.push({ ...segment, cueStart, skipped: true });
      previousCue = cueStart;
      continue;
    }
    const start = cueStart === previousCue ? previousTime : matches ? anchor.mediaTime : cueStart + offset;
    if (!Number.isFinite(start) || start < 0 || start > limit || start < previousTime) return null;
    if (start === previousTime && cueStart !== previousCue) return null;
    if (matches) breaks.add(start);
    const end = segment.end === undefined ? undefined : Math.min(limit, segment.end + offset);
    adjusted.push({ ...segment, cueStart, start, ...(end !== undefined ? { end } : {}) });
    previousCue = cueStart;
    previousTime = start;
  }
  if (next !== corrections.length) return null;
  // Keep the list sorted by time without giving missing speech a place of its own.
  let following = Number.isFinite(limit) ? limit : Math.max(0, previousTime);
  for (let i = adjusted.length - 1; i >= 0; i--) {
    if (adjusted[i].skipped) adjusted[i] = { ...adjusted[i], start: following, end: following };
    else following = adjusted[i].start!;
  }
  return group ? groupSegments(adjusted, breaks) : adjusted;
}

/**
 * The rows to show for an aligned transcript. Split at the published cue before grouping. Gaps and
 * approximate marks describe the automatic timing, so a manual correction that changes it hides them.
 */
export function displayTranscript(
  segments: readonly Segment[], automatic: TranscriptTiming, manual: readonly TimingCorrection[],
  duration: number, group: boolean,
): Segment[] | null {
  const { gaps = [], skipped = [], approximate = [] } = automatic;
  const corrections = mergeTimingCorrections(automatic.corrections, manual);
  const adjusted = applyTimingCorrections(segments, corrections, duration, false, skipped);
  const expected = manual.length ? applyTimingCorrections(segments, automatic.corrections, duration, false, skipped) : adjusted;
  if (!adjusted || !expected) return adjusted;
  const breaks = new Set(corrections.map(correction => correction.mediaTime));
  const unchanged = (i: number) => adjusted[i].skipped === expected[i].skipped
    && Math.abs(adjusted[i].start! - expected[i].start!) < 1e-6;
  const rows: Segment[] = [];
  const pending = [...gaps];
  let previous = -1;
  const insertGap = (next: number) => {
    const at = pending.findIndex(gap => gap.cueStart === (next < adjusted.length ? segments[next].start : undefined));
    if (at < 0) return;
    const [gap] = pending.splice(at, 1);
    // The player and the file can disagree on the length by a fraction of a second.
    const end = duration > 0 ? Math.min(gap.end, duration) : gap.end;
    if (end <= gap.start) return;
    if (next < adjusted.length && (!unchanged(next) || adjusted[next].start !== gap.end)) return;
    if (previous >= 0 && (!unchanged(previous) || adjusted[previous].start! >= gap.start)) return;
    rows.push({ gap: true, text: '', start: gap.start, end });
  };
  for (const [i, cue] of adjusted.entries()) {
    if (!cue.skipped) insertGap(i);
    const rough = !cue.skipped && unchanged(i) && approximate.some(range => cue.start! >= range.start && cue.start! < range.end);
    rows.push(rough ? { ...cue, approximate: true } : cue);
    if (!cue.skipped) previous = i;
  }
  insertGap(adjusted.length);
  // Group the cues between gaps separately, so a paragraph never spans one.
  if (!group) return rows;
  const paragraphs: Segment[] = [];
  let from = 0;
  for (let i = 0; i <= rows.length; i++) {
    if (i < rows.length && !rows[i].gap) continue;
    paragraphs.push(...groupSegments(rows.slice(from, i), breaks), ...rows.slice(i, i + 1));
    from = i + 1;
  }
  return paragraphs;
}

/**
 * The index of the last paragraph that started at or before `time` (paragraphs sorted by start), or -1.
 * Speech missing from the download is never playing.
 */
export function activeParagraph(paragraphs: readonly Segment[], time: number): number {
  let low = 0;
  let high = paragraphs.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((paragraphs[middle].start ?? 0) <= time) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  while (found >= 0 && paragraphs[found].skipped) found--;
  return found;
}

/** A search hit: the paragraph index and the `[start, end)` character range in its text. */
export interface TranscriptMatch {
  paragraph: number;
  start: number;
  end: number;
}

/** Every case-insensitive occurrence of `query` (trimmed) in the paragraphs, in reading order. */
export function findMatches(paragraphs: readonly Segment[], query: string): TranscriptMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const matches: TranscriptMatch[] = [];
  paragraphs.forEach(({ text, gap }, paragraph) => {
    if (gap) return;
    for (const match of text.matchAll(pattern)) {
      matches.push({ paragraph, start: match.index, end: match.index + match[0].length });
    }
  });
  return matches;
}
