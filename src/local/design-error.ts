/** The error design commands throw when they stop. The snapshot can throw it without importing the projection client. */

/** A design command stopped. `code` is the process exit code and `message` is safe to print. */
export class DesignError extends Error {
	/**
	 * @param code - Process exit code
	 * @param message - Text for stderr or a tool error
	 * @param options - Optional cause
	 */
	constructor(
		readonly code: 1 | 2 | 3 | 4,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}
