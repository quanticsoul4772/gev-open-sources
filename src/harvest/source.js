/**
 * What every harvester does with something it can't read: report it in one
 * line and carry on, so one failing source neither stops the run nor touches
 * the entries already in the directory.
 */

/** Whether a value is a plain JSON object: null, arrays and strings are not. */
export const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Report a list, archive or file that can't be read, in one line: third-party
 * text (a JSON.parse error quoting the file, a fetch message) can hold
 * newlines, so runs of whitespace are collapsed.
 * @param {string} label what was skipped, e.g. `transitous` or `atlas feeds/fr.dmfr.json`
 * @param {string} reason
 */
export const warnSkipped = (label, reason) =>
  console.warn(`harvest: ${label} skipped: ${reason}`.replace(/\s+/g, ' ').trim());
