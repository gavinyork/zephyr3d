/**
 * Runs a function as a task of its own. Unlike timers, messages are not slowed down in hidden pages.
 *
 * @internal
 */
export function postTask(task: () => void) {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    task();
  };
  channel.port2.postMessage(null);
}
