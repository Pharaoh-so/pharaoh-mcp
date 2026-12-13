/** Give the picker and local clients one typed entry point to the authorized Handoff manager. */
export {
	type HandoffManagerRequest,
	type HandoffManagerResult,
	type HandoffManagerServices,
	type HandoffManagerSession,
	runAuthorizedHandoffManager,
} from "../runtime/handoff.mjs";
