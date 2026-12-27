/** Said when a stop or a steer reaches a conversation with no reply running. The swarm's dispatcher reads this sentence to
 * tell "already over" from a real refusal (server/orchestration/v2/dispatcher.ts), so both take it from here. */
export const NO_REPLY_RUNNING = 'No reply is running right now.';
