/**
 * Machine markers (`<!-- vibem-…: … -->`) the master keeps in inbox item contexts to find its own items again (budget
 * holds, limit items). They are not for people: CLI and UI render the text without them (task 318).
 */
export function hideMarkers(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
