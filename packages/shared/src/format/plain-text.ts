/**
 * Text from outside (CI logs, workflow and branch names) as plain text (VM-2838): without terminal sequences, other
 * control characters and bidi controls, which could disguise what a line says. Tabs and line feeds stay.
 */

/** OSC (titles, links; ended by BEL or ST), CSI (colours, cursor), then every other escape sequence. */
const TERMINAL =
  // eslint-disable-next-line no-control-regex -- terminal sequences start with one
  /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]?/g;
// eslint-disable-next-line no-control-regex -- the characters to remove
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export function plainText(text: string): string {
  return text.replace(TERMINAL, '').replace(CONTROL, '');
}
