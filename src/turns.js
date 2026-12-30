// Collections one at a time. Asking while one is under way joins it, except for
// asking for everything while that one is after less: then another is run once it
// is over, however often it was asked for.
export function takeTurns(collect) {
  let current = null;
  let everything = false; // what the current one is after
  let next = null;

  function ask(all = false) {
    if (current) {
      if (!all || everything) return current;
      const again = () => {
        next = null;
        return ask(true);
      };
      return (next ||= current.then(again, again));
    }
    everything = all;
    current = collect(all).finally(() => (current = null));
    return current;
  }
  return { ask, current: () => current };
}
