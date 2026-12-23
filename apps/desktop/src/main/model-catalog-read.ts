/**
 * For how long a search in the model picker is answered from the reading of the Providers the
 * picker last made. Reading them again starts each external CLI and asks it for its models, which
 * takes seconds (2.4 to 2.8 s for one CLI when measured), and a search only narrows the list: a
 * minute covers typing a name, and a picker opened again without a search always reads anew.
 */
export const MODEL_SEARCH_CATALOG_REUSE_MS = 60_000;

/**
 * What a first page is asked with. `search` names its search (the text and what it is narrowed
 * to), or is null without a text; `connections` tells one set of connections from another;
 * `built` is whether a catalog exists at all.
 */
export type ModelCatalogRead = { search: string | null; connections: string; built: boolean };

/**
 * Decides, for each first page the model picker asks for, whether the Providers are read again.
 *
 * Opening the picker and clearing the search read again, as before. A search is answered from the
 * last reading while that is under way or younger than `MODEL_SEARCH_CATALOG_REUSE_MS`, so typing
 * a name does not start one reading per pause. Two things are not typing, and read again: the same
 * search asked twice in a row (the picker opened again with its text still in the field, as after
 * signing in to a CLI), and connections other than the ones the reading was made with. Every call
 * resolves to what its reading returned (the subscriptions that are not usable).
 */
export function modelCatalogReads<Result>(
  refresh: () => Promise<Result>,
  now: () => number = Date.now,
): (request: ModelCatalogRead) => Promise<Result> {
  let last: { read: Promise<Result>; doneAt: number | null; connections: string } | null = null;
  let lastSearch: string | null = null;
  return ({ search, connections, built }) => {
    const repeated = search !== null && search === lastSearch;
    lastSearch = search;
    if (search !== null && last !== null && last.connections === connections) {
      if (last.doneAt === null) return last.read;
      if (built && !repeated && now() - last.doneAt < MODEL_SEARCH_CATALOG_REUSE_MS)
        return last.read;
    }
    const entry: NonNullable<typeof last> = { read: refresh(), doneAt: null, connections };
    last = entry;
    entry.read.then(
      () => {
        entry.doneAt = now();
      },
      () => {
        if (last === entry) last = null;
      },
    );
    return entry.read;
  };
}
