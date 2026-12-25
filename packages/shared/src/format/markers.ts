/**
 * Machine markers (`<!-- vibem-…: … -->`) the master keeps in inbox item contexts to find its own items again (budget
 * holds, limit items). They are not for people: CLI and UI render the text without them (task 318).
 * Any other HTML comment is part of the text and stays (VM-2501).
 */
export function hideMarkers(text: string): string {
  return text
    .replace(/<!-- vibem[-:][^>\n]*-->/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The packages of a package request, as the master ends the context of its approval item (gate `package_install`).
 * Only the marker that ends the text counts: whatever stands before it can come from the requester.
 */
const PACKAGE_REQUEST = /<!-- vibem:packages ([A-Za-z0-9_.+ -]+) -->\s*$/;

export function packageRequestMarker(attrs: readonly string[]): string {
  return `<!-- vibem:packages ${attrs.join(' ')} -->`;
}

/** The packages a package approval adds; empty when the context does not end with the marker. */
export function packageRequestAttrs(context: string): string[] {
  return PACKAGE_REQUEST.exec(context)?.[1]?.split(' ').filter(Boolean) ?? [];
}

/** The context of a package approval without the master's marker. */
export function packageRequestText(context: string): string {
  return context.replace(PACKAGE_REQUEST, '').trim();
}
