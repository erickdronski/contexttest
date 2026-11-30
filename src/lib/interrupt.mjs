import { stopTrialProcesses } from './utils.mjs';

// Run `work(signal)` with SIGINT and SIGTERM turned into a clean stop: the
// first signal aborts the run, stops every agent, setup, and assertion
// process group, and lets the engine remove worktrees and keep finished
// trials. A second signal exits at once.
export async function withInterrupts(work, { notify = (message) => process.stderr.write(`${message}\n`) } = {}) {
  const controller = new AbortController();
  const onSignal = (signal) => {
    if (controller.signal.aborted) {
      stopTrialProcesses({ immediate: true });
      process.exit(signal === 'SIGTERM' ? 143 : 130);
    }
    notify(`\nContextTest: ${signal} received. Stopping agents and removing worktrees; send it again to exit at once.`);
    controller.abort(signal);
    stopTrialProcesses();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    return await work(controller.signal);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}
