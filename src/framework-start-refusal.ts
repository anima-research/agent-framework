/** A start the framework refuses on purpose: one of its own files or records
 *  can't be read or holds the wrong shape, and starting on it would store
 *  over what it keeps. The message is the whole of it for the operator: what
 *  can't be read, why the framework doesn't start on it, and what makes it
 *  start again. A host prints it as a refusal, not as a crash with a trace
 *  (#1108); message and cause are as they were when these were plain Errors. */
export class FrameworkStartRefusal extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'FrameworkStartRefusal';
  }
}
