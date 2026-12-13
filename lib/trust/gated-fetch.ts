import type { CommitRequest } from "./commit";
import { authorizeCommit } from "./commit";
import type { Store } from "./contracts";
import { isSensitiveEndpoint } from "./policy";

export type GatedFetchDeps = {
  fetch: typeof fetch;
  store: Store;
  /** Current run, payment and approval, read at call time. */
  commit: () => CommitRequest;
};

export function gatedFetch(deps: GatedFetchDeps): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (isSensitiveEndpoint(method, url)) {
      const r = await authorizeCommit(deps.commit(), deps.store);
      if (!r.ok) throw new Error(`Blocked ${method} ${url}: ${r.reason}`);
    }
    return deps.fetch(input, init);
  };
}
