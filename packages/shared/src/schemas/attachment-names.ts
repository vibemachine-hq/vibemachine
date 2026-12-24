/** Names of attachments: the one shown and stored, and the one of the file in the workspace. No zod: the CLI uses it. */

const EXT = /\.[A-Za-z0-9]{1,8}$/;
/** Longest attachment name, in characters and in UTF-8 bytes (a file name holds 255 bytes, prefixes come on top). */
const NAME_MAX_CHARS = 120;
const NAME_MAX_BYTES = 200;

function utf8Length(ch: string): number {
  const c = ch.codePointAt(0)!;
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
}

/** `stem` + `ext` within the name limits: the end of the stem goes, never half a character. */
function fitName(stem: string, ext: string): string {
  let out = '';
  let bytes = ext.length;
  for (const ch of stem) {
    bytes += utf8Length(ch);
    if (bytes > NAME_MAX_BYTES || out.length + ch.length + ext.length > NAME_MAX_CHARS) break;
    out += ch;
  }
  return `${out}${ext}`;
}

/**
 * The name an attachment is stored and shown under: the user's own, in any script (VM-2648). Of ASCII only
 * `A-Za-z0-9 ._()+,=@-` stay, the rest and control characters become `_`; invisible format characters (direction
 * marks) go, any space is a plain one. No path, no leading dot run or dash, at most 120 characters / 200 bytes with
 * the extension kept; empty → `attachment`. A file in the workspace is called {@link attachmentPathName}.
 */
export function attachmentFileName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '').normalize('NFC');
  let out = base
    .replace(/\p{Cf}/gu, '')
    .replace(/\p{Zs}/gu, ' ')
    .replace(/[^A-Za-z0-9 ._()+,=@\-\u{80}-\u{10ffff}]|[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, '_')
    .replace(/^[^A-Za-z0-9_\u{80}-\u{10ffff}]+/u, '');
  const ext = EXT.exec(out)?.[0] ?? '';
  if (!out || /^[_ ]+$/.test(out.replace(/\.[^.]*$/, ''))) out = `attachment${EXT.exec(base)?.[0] ?? ''}`;
  else out = fitName(out.slice(0, out.length - ext.length), ext);
  return out.trimEnd();
}

/**
 * The file name of an attachment in the workspace, from its {@link attachmentFileName}: plain ASCII
 * (`ATTACHMENT_PATH`, which every node checks). Accents are dropped (`größe` → `grosse`), other scripts left
 * out; as that can make two names equal, such a name ends in a short hash of the whole one:
 * `213059-Договор 7.pdf` → `213059-7-<hash>.pdf`. The same name always gives the same file.
 */
export function attachmentPathName(name: string): string {
  if (/^[\x20-\x7e]*$/.test(name)) return name;
  const ext = EXT.exec(name)?.[0] ?? '';
  const stem = name
    .slice(0, name.length - ext.length)
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 ._()+,=@-]/g, '')
    .replace(/([ ._-]) +/g, '$1')
    .replace(/^[^A-Za-z0-9_]+|[ ._-]+$/g, '');
  // FNV-1a over the UTF-16 units: tells names apart, nothing more.
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193) >>> 0;
  return `${stem || 'attachment'}-${hash.toString(16).padStart(8, '0')}${ext}`;
}
