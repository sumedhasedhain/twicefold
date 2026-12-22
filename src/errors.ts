/** The user must change something: bad flag, bad config, refused target. Exit code 3. */
export class UsageError extends Error {}

/** The run could not establish the facts a verdict needs. Never reported as a violation. */
export class Inconclusive extends Error {}
