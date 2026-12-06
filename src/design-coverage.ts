import type { DesignContext } from "../runtime/design-contract.mjs";

/** Extensions for which designAnalysisV1 proves source and token references. */
export const designFile = /\.(?:css|[cm]?[jt]sx?)$/i;
export const nonProduction =
	/(?:^|\/)(?:tests?|__tests__|__mocks__|__fixtures__|fixtures?|examples?|stories|e2e|benchmarks?|node_modules|vendor|dist|build|generated|coverage)(?:\/|$)|\.(?:test|spec|stories|d|min)\.[a-z]+$/i;

/** Keep fixture evidence available when explicitly examining a fixture. */
export function manualDesignEvidence(target: string, response: DesignContext) {
	if (!designFile.test(target))
		return {
			kind: "context" as const,
			facts: [] as DesignContext["facts"],
			partial: true,
			coverage: {
				status: "unsupported-target" as const,
				reason: "The installed analyzer does not analyze this file type.",
			},
		};
	if (nonProduction.test(target)) return response;
	const facts = response.facts.filter(
		(f) =>
			!nonProduction.test(f.file) && (!f.declaration || !nonProduction.test(f.declaration.file)),
	);
	return {
		...response,
		facts,
		partial: response.partial || facts.length !== response.facts.length,
	};
}
