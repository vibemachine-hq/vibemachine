/** Address of an artifact's content. */

export const contentUrl = (id: string) => `/api/v1/artifacts/${encodeURIComponent(id)}/content`;
