'use strict';

// Local handler that waits until the call is aborted
const watcher = () => {
  const seen = { contexts: [], reasons: [] };
  const run = async (args, context) => {
    seen.contexts.push(context);
    await new Promise((resolve) => {
      context.signal.addEventListener('abort', resolve, { once: true });
      if (args?.finish) setTimeout(resolve, args.finish);
    });
    seen.reasons.push(context.signal.reason);
    return 'finished';
  };
  return { seen, run };
};

module.exports = { watcher };
