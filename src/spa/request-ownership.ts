/**
 * Which request currently owns a row's feedback.
 *
 * Two bind call sites need the same rule: the most recently started request
 * owns busy/error feedback, and an older one stays silent even when it was
 * addressed to the same place. `begin` issues the newest token, `owns` answers
 * for one, and `retire` invalidates every issued token so an addressed-workspace
 * change makes all in-flight answers stale.
 */
export type RequestOwnership = {
  begin: () => number;
  owns: (token: number) => boolean;
  retire: () => void;
};

export function requestOwnership(): RequestOwnership {
  let latest = 0;
  return {
    begin: () => (latest += 1),
    owns: (token) => latest === token,
    retire: () => {
      latest += 1;
    },
  };
}
