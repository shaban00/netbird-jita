export type NetBirdObject = Record<string, any>;

export function unwrapList<T = NetBirdObject>(response: T[] | { items?: T[]; data?: T[]; results?: T[] }): T[] {
  if (Array.isArray(response)) return response;
  return response.items ?? response.data ?? response.results ?? [];
}
