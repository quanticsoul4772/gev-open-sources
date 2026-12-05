/**
 * Tier 2: read an operator's terms page with Claude and accept "display
 * allowed" only when the decision can be checked mechanically:
 *  - every quoted piece of evidence appears verbatim in the fetched text;
 *  - the terms apply to this data, need no click-through acceptance, and
 *    impose only obligations the app meets automatically;
 *  - two independent runs agree on every decision field;
 *  - the display decision is backed by a verbatim quote;
 *  - confidence ≥ MIN_CONFIDENCE (0.9).
 * Anything else → not accepted (the entry stays referral-only).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MODEL = 'claude-opus-5-5';
/** Bump when the prompt or schema changes: cached classifications are redone. */
export const PROMPT_VERSION = 4;
export const MIN_TEXT_CHARS = 500;
const MAX_TEXT_CHARS = 120_000;
/**
 * Obligations the app satisfies on its own (credits, licence link, UA, polite
 * polling), or clauses that ask nothing of it (disclaimers, liability limits,
 * no implied endorsement, lawful use, the provider's right to end access).
 * `no_commercial` sets commercial = false instead of blocking display.
 * `indemnify` blocks: it moves legal liability onto whoever runs the app.
 */
export const MEETABLE = new Set([
  'attribution',
  'licence_link',
  'identify_client',
  'rate_limit',
  'no_endorsement',
  'warranty_disclaimer',
  'liability_limitation',
  'comply_with_law',
  'provider_may_revoke',
  'no_commercial',
  'no_trademark_use',
  'governing_law',
  'provider_owns_data',
  'https_only',
  'data_freshness',
  'no_sublicense',
  'no_reverse_engineering',
  'no_misrepresentation',
  'personal_data',
  'keep_current',
  'no_service_disruption',
]);
/** A wrongly shown feed costs more than one left referral-only. */
export const MIN_CONFIDENCE = 0.9;

export const TERMS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'applies_to_this_data',
    'display',
    'commercial',
    'requires_acceptance',
    'attribution_text',
    'obligations',
    'evidence',
    'confidence',
  ],
  properties: {
    applies_to_this_data: { type: 'boolean' },
    display: { type: 'boolean' },
    commercial: { type: 'boolean' },
    requires_acceptance: { type: 'boolean' },
    attribution_text: { type: 'string' },
    obligations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'quote'],
        properties: {
          type: {
            type: 'string',
            enum: [
              'attribution',
              'licence_link',
              'identify_client',
              'rate_limit',
              'no_endorsement',
              'warranty_disclaimer',
              'liability_limitation',
              'comply_with_law',
              'provider_may_revoke',
              'no_commercial',
              'no_trademark_use',
              'governing_law',
              'provider_owns_data',
              'indemnify',
              'https_only',
              'data_freshness',
              'no_sublicense',
              'no_reverse_engineering',
              'no_misrepresentation',
              'personal_data',
              'keep_current',
              'no_service_disruption',
              'registration',
              'no_redistribution',
              'no_modification',
              'other',
            ],
          },
          quote: { type: 'string' },
        },
      },
    },
    evidence: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'quote'],
        properties: { field: { type: 'string' }, quote: { type: 'string' } },
      },
    },
    confidence: { type: 'number' },
  },
};

/** Visible text of an HTML page. */
/** An element hidden from readers (hidden, aria-hidden, display:none, visibility:hidden), with its content. */
const HIDDEN_ELEMENT =
  /<(\w+)\b[^>]*?(?:\shidden(?:\s|=|>)|aria-hidden\s*=\s*["']?true|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden))[^>]*>[\s\S]*?<\/\1>/gi;

/**
 * Visible text of an HTML page. Hidden elements are dropped too: a terms page
 * could otherwise carry instructions or permissions no reader sees.
 */
export function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(HIDDEN_ELEMENT, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/**
 * Sentence fingerprint of a terms page: sorted unique 32-bit hashes of its
 * sentences. Pages that differ only in a date or banner stay highly similar.
 */
export function sentenceSignature(text) {
  const hashes = new Set();
  for (const raw of String(text).split(/(?<=[.!?])\s+|\n/)) {
    const s = raw.replace(/\s+/g, ' ').trim().toLowerCase();
    if (s.length < 20) continue;
    let h = 2166136261;
    for (let i = 0; i < s.length; i += 1) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
    hashes.add(h);
  }
  return [...hashes].sort((a, b) => a - b).slice(0, 4000);
}

/** Jaccard similarity of two sentence signatures (0..1). */
export function signatureSimilarity(a = [], b = []) {
  const setB = new Set(b);
  let both = 0;
  for (const x of a) if (setB.has(x)) both += 1;
  const union = a.length + b.length - both;
  return union ? both / union : 1;
}

/**
 * Whether a cached classification must be redone: only when the text changed
 * materially (sentence similarity < 0.9) and the last run is a week old, or
 * when it is a month old. Noise (dates, banners, rotating news) never re-bills.
 */
export function needsReclassification(cached, signature, nowMs) {
  if (!cached?.at || !cached.signature || cached.version !== PROMPT_VERSION) return true;
  // An acceptance cached before both runs' confidence was kept can't be re-checked.
  if (cached.accepted && cached.min_confidence === undefined) return true;
  const ageDays = (nowMs - Date.parse(cached.at)) / 86_400_000;
  if (ageDays >= 30) return true;
  return ageDays >= 7 && signatureSimilarity(cached.signature, signature) < 0.9;
}

/** Most pages classified in one run; the rest wait for the next run. */
export const MAX_CLASSIFICATIONS_PER_RUN = 15;

const squash = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();

/** Every quote (evidence and obligations) appears in the text, whitespace-insensitive. */
export function quotesVerbatim(decision, text) {
  const haystack = squash(text);
  const quotes = [
    ...decision.evidence.map((e) => e.quote),
    ...decision.obligations.map((o) => o.quote),
  ];
  return quotes.length > 0 && quotes.every((q) => q && haystack.includes(squash(q)));
}

const DECISION_FIELDS = ['applies_to_this_data', 'display', 'commercial', 'requires_acceptance'];

/**
 * Why a cached accepted decision fails the current rules, or null if it
 * passes. Rules that need only the stored decision (no API call), so a
 * stricter rule applies on the next run, not at the next reclassification.
 */
export function recheckReason(decision, minConfidence) {
  // Both runs must clear the bar; an older cache entry recorded only run a's.
  if (minConfidence === undefined) return 'second run confidence not recorded';
  if (Math.min(minConfidence, decision.confidence) < MIN_CONFIDENCE) return `confidence below ${MIN_CONFIDENCE}`;
  const unmet = decision.obligations.find((o) => !MEETABLE.has(o.type));
  if (unmet) return `obligation ${unmet.type}`;
  if (!hasDisplayEvidence(decision)) return 'no quote for the display decision';
  return null;
}

/**
 * Accept or reject two runs' decisions against the text.
 * @returns {{accepted: boolean, reason: string}}
 */
export function judge(a, b, text) {
  for (const f of DECISION_FIELDS) if (a[f] !== b[f]) return { accepted: false, reason: `runs disagree on ${f}` };
  // Runs may label harmless clauses differently; they must agree on the blocking ones.
  const blocking = (d) =>
    [...new Set(d.obligations.map((o) => o.type).filter((t) => !MEETABLE.has(t)))].sort().join(',');
  if (blocking(a) !== blocking(b)) return { accepted: false, reason: 'runs disagree on blocking obligations' };
  for (const d of [a, b]) {
    if (!quotesVerbatim(d, text)) return { accepted: false, reason: 'quote not found in terms text' };
    if (d.confidence < MIN_CONFIDENCE) return { accepted: false, reason: `confidence below ${MIN_CONFIDENCE}` };
  }
  if (!a.applies_to_this_data) return { accepted: false, reason: 'terms do not apply to this data' };
  if (a.requires_acceptance) return { accepted: false, reason: 'requires acceptance' };
  if (!a.display) return { accepted: false, reason: 'display not allowed' };
  if (![a, b].every(hasDisplayEvidence))
    return { accepted: false, reason: 'no quote for the display decision' };
  const unmet = a.obligations.filter((o) => !MEETABLE.has(o.type));
  if (unmet.length) return { accepted: false, reason: `obligation ${unmet[0].type}` };
  return { accepted: true, reason: 'accepted', attribution_verbatim: attributionVerbatim(a, text) };
}

/** Whether a decision quotes the terms for its display decision. */
export const hasDisplayEvidence = (decision) =>
  decision.evidence.some((e) => e.field === 'display' && e.quote);

/** Whether a decision's attribution text appears in the terms text (whitespace-insensitive). */
export function attributionVerbatim(decision, text) {
  const t = squash(decision.attribution_text || '');
  return Boolean(t) && squash(text).includes(t);
}

const PROMPT = (entry, text) => `You classify the licence terms that govern a public live data feed, for an open-source map application that would fetch the feed on its server and display the positions on a map with attribution.

Feed: ${entry.name}
Provider: ${entry.provider}
Feed URL: ${entry.access.url}
Terms page: ${entry.licence.url}

Answer only from the terms text below. Rules:
- applies_to_this_data: true only if these terms govern this provider's open/real-time transit data (not just the website).
- display: true only if the terms allow a third-party application to show this data to its users.
- commercial: true only if commercial use is allowed or not restricted.
- requires_acceptance: true if use requires registering, signing, or clicking to accept an agreement first.
- obligations: every condition or clause that applies to users of the data, each with a verbatim quote, typed as precisely as possible: attribution, licence_link (link to the licence/terms), identify_client (identify the app, e.g. a User-Agent or client name), rate_limit, no_endorsement (must not imply the provider endorses the app), warranty_disclaimer, liability_limitation, comply_with_law, provider_may_revoke (provider can change or end access), no_commercial, no_trademark_use (must not use the provider's names, logos or marks), governing_law, provider_owns_data (provider keeps title or rights), indemnify, https_only, data_freshness (must not show data older than a limit), no_sublicense, no_reverse_engineering (no reverse engineering, scraping or access outside the provided interface), no_misrepresentation (must not misrepresent or distort the data or its source), personal_data (rules about personal data), keep_current (keep data up to date), no_service_disruption (must not overload or disrupt the provider's servers), registration (must register, obtain a key or sign up), no_redistribution, no_modification, other (anything else; use only when none fits).
- evidence: verbatim quotes supporting each decision field (field = the field name).
- Quotes must be copied exactly from the text, at most 300 characters each.
- confidence: 0 to 1 for the whole classification.

Terms text:
"""
${text.slice(0, MAX_TEXT_CHARS)}
"""`;

/** Replaces Claude Code's default system prompt: no agent instructions, JSON only. */
const SYSTEM_PROMPT = 'You classify licence terms. Reply only with the requested JSON.';

/**
 * One classification run, through the Claude Code CLI on the Claude
 * subscription. Tools are off: the terms text is untrusted web content.
 */
export async function classifyTerms(client, entry, text, { signal } = {}) {
  const args = [
    '-p',
    '--model', MODEL,
    '--effort', 'high',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(TERMS_SCHEMA),
    '--system-prompt', SYSTEM_PROMPT,
    '--strict-mcp-config',
    '--no-session-persistence',
    '--tools', '',
  ];
  const out = await client.run(args, PROMPT(entry, text), { signal });
  let result;
  try {
    result = JSON.parse(out);
  } catch {
    // No output text in the message: reasons end up in published state.
    throw new Error('claude returned non-JSON output');
  }
  if (result.is_error || !result.structured_output)
    throw new Error(`classification failed: ${result.subtype || 'no structured output'}`);
  return result.structured_output;
}

/**
 * The only variables the CLI gets: no API key or other auth override reaches
 * it. PATHEXT, ComSpec and the AppData folders exist only on Windows.
 */
const CLI_ENV = [
  'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP',
  'PATHEXT', 'ComSpec', 'APPDATA', 'LOCALAPPDATA',
  'CLAUDE_CODE_OAUTH_TOKEN', 'DISABLE_AUTOUPDATER',
];

/** Characters cmd.exe acts on even inside quotes: such an argument is refused. */
const CMD_META = /[%!^&|<>()\r\n]/;

/**
 * One argument quoted for a command line that cmd.exe passes to a program
 * (an npm-installed claude.cmd): Windows-style quoting, metacharacters refused.
 */
export function windowsArg(arg) {
  const s = String(arg);
  if (CMD_META.test(s)) throw new Error(`argument not safe for cmd.exe: ${s.slice(0, 40)}`);
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Kill a CLI run and everything it started: on Windows the taskkill tree
 * (it runs under cmd.exe), elsewhere its process group (it is spawned
 * detached), so a CLI the launcher started can't keep running.
 */
function killTree(child) {
  if (process.platform === 'win32') {
    const taskkill = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    taskkill.on('error', () => child.kill());
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Remove a run's temporary folder; a leftover folder is harmless, a throw here is not. */
const removeTempDir = (dir) => rmSync(dir, { recursive: true, force: true });

/** How long to wait for the output to finish after the process has exited. */
const EXIT_GRACE_MS = 1000;

/** Most a single classification may take before it is killed and retried next run. */
export const CLI_TIMEOUT_MS = 5 * 60_000;

/** The reason in a failed run's JSON output; raw stderr is never kept (it ends up in published state). */
function failureReason(out) {
  try {
    const r = JSON.parse(out);
    return [r.subtype, typeof r.result === 'string' ? r.result.slice(0, 100) : null].filter(Boolean).join(': ');
  } catch {
    return 'no JSON output';
  }
}

/**
 * A Claude Code runner on the Claude subscription (CLAUDE_CODE_OAUTH_TOKEN,
 * from `claude setup-token`), or null without one. The CLI gets only
 * CLI_ENV, so the API key is never used, and runs in an empty folder, so no
 * repository settings or hooks load. `command`/`prefix` exist for tests.
 */
export function createClient({
  command = 'claude',
  prefix = [],
  timeoutMs = CLI_TIMEOUT_MS,
  removeDir = removeTempDir,
  killer = killTree,
} = {}) {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) return null;
  const env = Object.fromEntries(CLI_ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
  return {
    run: (args, input, { signal } = {}) =>
      new Promise((resolve, reject) => {
        // Its own folder for each run: an empty working folder (no repository
        // settings or hooks) and an empty settings folder (no home-folder
        // settings, which could name an API key; no file shared between runs).
        const base = mkdtempSync(join(tmpdir(), 'gev-claude-'));
        const cwd = join(base, 'work');
        const configDir = join(base, 'config');
        mkdirSync(cwd);
        mkdirSync(configDir);
        const runEnv = { ...env, CLAUDE_CONFIG_DIR: configDir };
        const argv = [command, ...prefix, ...args];
        let child;
        try {
          child =
            process.platform === 'win32'
              ? spawn(argv.map(windowsArg).join(' '), [], { env: runEnv, cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
              : spawn(command, argv.slice(1), { env: runEnv, cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
        } catch (e) {
          try {
            removeDir(base);
          } catch {
            // A leftover temporary folder is harmless.
          }
          reject(new Error(`claude failed to start: ${e.code || e.message}`));
          return;
        }
        let out = '';
        let err = '';
        let stopped = null; // 'timeout' | 'cancelled'
        let exitCode;
        let outputEnded = false;
        let settled = false;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          try {
            removeDir(base);
          } catch {
            // On Windows a leftover process can still hold the folder; leaving it is harmless.
          }
          if (error) {
            // Stderr goes to the run log only, never into the returned reason.
            const line = err.trim().split('\n')[0];
            if (line) console.error(`licence: claude stderr: ${line.slice(0, 200)}`);
            reject(error);
          } else resolve(out);
        };
        const stop = (why) => {
          stopped = why;
          try {
            killer(child);
          } catch {
            child.kill('SIGKILL');
          }
        };
        const cancel = () => stop('cancelled');
        const timer = setTimeout(() => stop('timeout'), timeoutMs);
        if (signal?.aborted) cancel();
        else signal?.addEventListener('abort', cancel);
        const settle = () => {
          if (stopped === 'timeout') finish(new Error(`claude timed out after ${timeoutMs} ms`));
          else if (stopped === 'cancelled') finish(new Error('claude run cancelled'));
          else if (exitCode !== 0) finish(new Error(`claude exited ${exitCode}: ${failureReason(out)}`));
          else finish(null);
        };
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err.length < 2000 ? (err += d) : null));
        child.stdout.on('end', () => {
          outputEnded = true;
          if (exitCode !== undefined) settle();
        });
        // An early exit (expired token, missing CLI) breaks the pipe: the exit code reports it.
        child.stdin.on('error', () => {});
        child.on('error', (e) => finish(new Error(`claude failed to start: ${e.code || e.message}`)));
        // Settle on exit, not when the pipes close: a leftover child could hold them open.
        child.on('exit', (code) => {
          exitCode = code;
          if (outputEnded) settle();
          else setTimeout(settle, EXIT_GRACE_MS);
        });
        child.stdin.end(input);
      }),
  };
}
